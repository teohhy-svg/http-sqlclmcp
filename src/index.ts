import { randomUUID } from 'node:crypto';
import process from 'node:process';

import type { Request, Response } from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  CompleteRequestSchema,
  CompleteResultSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  LoggingMessageNotificationSchema,
  McpError,
  PromptListChangedNotificationSchema,
  ReadResourceRequestSchema,
  ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  SetLevelRequestSchema,
  SubscribeRequestSchema,
  ToolListChangedNotificationSchema,
  UnsubscribeRequestSchema,
  isInitializeRequest
} from '@modelcontextprotocol/sdk/types.js';

type ProxySession = {
  id?: string;
  createdAt: number;
  lastSeenAt: number;
  server: Server;
  downstream: StreamableHTTPServerTransport;
  upstream: Client;
  upstreamTransport: StdioClientTransport;
  closed: boolean;
};

type Config = {
  host: string;
  port: number;
  mcpPath: string;
  sqlclCommand: string;
  sqlclArgs: string[];
  sqlclCwd?: string;
  sqlclEnv: Record<string, string>;
  sessionTtlMs: number;
};

const sessions = new Map<string, ProxySession>();

const config = readConfig();
const app = createMcpExpressApp({ host: config.host });

app.get('/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    sessions: sessions.size,
    sqlclCommand: config.sqlclCommand,
    mcpPath: config.mcpPath
  });
});

app.post(config.mcpPath, async (req: Request, res: Response) => {
  const sessionId = getSessionId(req);

  try {
    if (sessionId) {
      const session = getSession(sessionId, res);
      if (!session) {
        return;
      }

      touch(session);
      await session.downstream.handleRequest(req, res, req.body);
      return;
    }

    if (!isInitializeRequest(req.body)) {
      res.status(400).json(jsonRpcError(ErrorCode.InvalidRequest, 'Missing MCP session ID. Send initialize first.'));
      return;
    }

    const session = await createProxySession();
    await session.downstream.handleRequest(req, res, req.body);
  } catch (error) {
    await handleRouteError('POST', error, res);
  }
});

app.get(config.mcpPath, async (req: Request, res: Response) => {
  const session = getSession(getSessionId(req), res);
  if (!session) {
    return;
  }

  try {
    touch(session);
    await session.downstream.handleRequest(req, res);
  } catch (error) {
    await handleRouteError('GET', error, res);
  }
});

app.delete(config.mcpPath, async (req: Request, res: Response) => {
  const session = getSession(getSessionId(req), res);
  if (!session) {
    return;
  }

  try {
    touch(session);
    await session.downstream.handleRequest(req, res);
  } catch (error) {
    await handleRouteError('DELETE', error, res);
  } finally {
    await closeSession(session, 'client requested session termination');
  }
});

const listener = app.listen(config.port, config.host, () => {
  console.log(`SQLcl Streamable HTTP MCP proxy listening at http://${config.host}:${config.port}${config.mcpPath}`);
  console.log(`Launching SQLcl with: ${config.sqlclCommand} ${config.sqlclArgs.join(' ')}`);
});

listener.on('error', error => {
  console.error('Failed to start HTTP server:', error);
  process.exit(1);
});

setInterval(() => {
  const now = Date.now();

  for (const session of sessions.values()) {
    if (now - session.lastSeenAt > config.sessionTtlMs) {
      void closeSession(session, `idle for more than ${config.sessionTtlMs}ms`);
    }
  }
}, Math.min(config.sessionTtlMs, 60_000)).unref();

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

async function createProxySession(): Promise<ProxySession> {
  const upstreamTransport = new StdioClientTransport({
    command: config.sqlclCommand,
    args: config.sqlclArgs,
    cwd: config.sqlclCwd,
    env: { ...stringEnv(process.env), ...config.sqlclEnv },
    stderr: 'inherit'
  });

  const upstream = new Client(
    { name: 'sqlcl-streamable-http-proxy', version: '0.1.0' },
    {
      capabilities: {}
    }
  );

  await upstream.connect(upstreamTransport);

  const upstreamCapabilities = upstream.getServerCapabilities() ?? {};
  const server = new Server(
    upstream.getServerVersion() ?? { name: 'sqlcl', version: 'unknown' },
    {
      capabilities: upstreamCapabilities,
      instructions: upstream.getInstructions()
    }
  );

  const session: ProxySession = {
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    server,
    downstream: new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: sessionId => {
        session.id = sessionId;
        sessions.set(sessionId, session);
        console.log(`Initialized MCP session ${sessionId}`);
      }
    }),
    upstream,
    upstreamTransport,
    closed: false
  };

  session.downstream.onclose = () => {
    void closeSession(session, 'transport closed');
  };

  registerProxyHandlers(session);
  registerUpstreamNotificationHandlers(session);

  await server.connect(session.downstream);
  return session;
}

function registerProxyHandlers(session: ProxySession): void {
  const { server, upstream } = session;

  server.setRequestHandler(ListToolsRequestSchema, request => upstream.listTools(request.params));
  server.setRequestHandler(CallToolRequestSchema, request => upstream.callTool(request.params));

  server.setRequestHandler(ListResourcesRequestSchema, request => upstream.listResources(request.params));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, request => upstream.listResourceTemplates(request.params));
  server.setRequestHandler(ReadResourceRequestSchema, request => upstream.readResource(request.params));
  server.setRequestHandler(SubscribeRequestSchema, request => upstream.subscribeResource(request.params));
  server.setRequestHandler(UnsubscribeRequestSchema, request => upstream.unsubscribeResource(request.params));

  server.setRequestHandler(ListPromptsRequestSchema, request => upstream.listPrompts(request.params));
  server.setRequestHandler(GetPromptRequestSchema, request => upstream.getPrompt(request.params));

  server.setRequestHandler(CompleteRequestSchema, request =>
    upstream.request({ method: 'completion/complete', params: request.params }, CompleteResultSchema)
  );

  server.setRequestHandler(SetLevelRequestSchema, request => upstream.setLoggingLevel(request.params.level));
}

function registerUpstreamNotificationHandlers(session: ProxySession): void {
  const { server, upstream } = session;

  upstream.setNotificationHandler(LoggingMessageNotificationSchema, notification =>
    server.sendLoggingMessage(notification.params, session.id)
  );

  upstream.setNotificationHandler(ResourceUpdatedNotificationSchema, notification =>
    server.sendResourceUpdated(notification.params)
  );

  upstream.setNotificationHandler(ResourceListChangedNotificationSchema, () => server.sendResourceListChanged());
  upstream.setNotificationHandler(ToolListChangedNotificationSchema, () => server.sendToolListChanged());
  upstream.setNotificationHandler(PromptListChangedNotificationSchema, () => server.sendPromptListChanged());
}

function getSession(id: string | undefined, res: Response): ProxySession | undefined {
  if (!id) {
    res.status(400).json(jsonRpcError(ErrorCode.InvalidRequest, 'Missing MCP session ID.'));
    return undefined;
  }

  const session = sessions.get(id);
  if (!session || session.closed) {
    res.status(404).json(jsonRpcError(ErrorCode.InvalidRequest, `Unknown MCP session ID: ${id}`));
    return undefined;
  }

  return session;
}

function getSessionId(req: Request): string | undefined {
  const value = req.headers['mcp-session-id'];
  return Array.isArray(value) ? value[0] : value;
}

function touch(session: ProxySession): void {
  session.lastSeenAt = Date.now();
}

async function closeSession(session: ProxySession, reason: string): Promise<void> {
  if (session.closed) {
    return;
  }

  session.closed = true;

  if (session.id) {
    sessions.delete(session.id);
  }

  console.log(`Closing MCP session ${session.id ?? '<uninitialized>'}: ${reason}`);

  await Promise.allSettled([session.server.close(), session.upstream.close(), session.downstream.close()]);
}

async function handleRouteError(method: string, error: unknown, res: Response): Promise<void> {
  console.error(`Error handling ${method} ${config.mcpPath}:`, error);

  if (res.headersSent) {
    res.end();
    return;
  }

  const mcpError =
    error instanceof McpError
      ? jsonRpcError(error.code, error.message, error.data)
      : jsonRpcError(ErrorCode.InternalError, error instanceof Error ? error.message : String(error));

  res.status(500).json(mcpError);
}

async function shutdown(signal: string): Promise<void> {
  console.log(`Received ${signal}; shutting down.`);

  listener.close();
  await Promise.allSettled([...sessions.values()].map(session => closeSession(session, signal)));

  process.exit(0);
}

function jsonRpcError(code: number, message: string, data?: unknown): { jsonrpc: '2.0'; error: { code: number; message: string; data?: unknown }; id: null } {
  return {
    jsonrpc: '2.0',
    error: {
      code,
      message,
      ...(data === undefined ? {} : { data })
    },
    id: null
  };
}

function readConfig(): Config {
  return {
    host: process.env.HOST ?? '127.0.0.1',
    port: readIntegerEnv('PORT', 3000),
    mcpPath: normalizePath(process.env.MCP_PATH ?? '/mcp'),
    sqlclCommand: process.env.SQLCL_COMMAND ?? 'sql',
    sqlclArgs: splitArgs(process.env.SQLCL_ARGS ?? '-mcp'),
    sqlclCwd: process.env.SQLCL_CWD,
    sqlclEnv: readEnvJson(),
    sessionTtlMs: readIntegerEnv('SESSION_TTL_MS', 60 * 60 * 1000)
  };
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

function readIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }

  return parsed;
}

function normalizePath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return '/mcp';
  }

  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function splitArgs(value: string): string[] {
  const trimmed = value.trim();
  return trimmed ? trimmed.split(/\s+/) : [];
}

function readEnvJson(): Record<string, string> {
  const raw = process.env.SQLCL_ENV_JSON;
  if (!raw) {
    return {};
  }

  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('SQLCL_ENV_JSON must be a JSON object.');
  }

  return Object.fromEntries(
    Object.entries(parsed).map(([key, value]) => {
      if (typeof value !== 'string') {
        throw new Error(`SQLCL_ENV_JSON.${key} must be a string.`);
      }

      return [key, value];
    })
  );
}
