# SQLcl Streamable HTTP MCP Proxy

This project exposes Oracle SQLcl's stdio MCP server (`sql -mcp`) through the modern MCP Streamable HTTP transport.

Oracle's SQLcl MCP server is normally configured as a local stdio command:

```json
{
  "mcpServers": {
    "sqlcl": {
      "command": "PATH/bin/sql",
      "args": ["-mcp"]
    }
  }
}
```

This proxy keeps that SQLcl process model, but starts one SQLcl child process for each Streamable HTTP MCP session and forwards tools, resources, prompts, completions, and common notifications.

## Setup

```bash
npm install
npm run build
```

Set the SQLcl executable path if `sql` is not on `PATH`:

```bash
export SQLCL_COMMAND=/Users/teohhy/Downloads/sqlcl/bin/sql
export SQLCL_ARGS=-mcp
```

Run the proxy:

```bash
npm start
```

Or use the local convenience script:

```bash
npm run start:sqlcl
```

The Streamable HTTP endpoint defaults to:

```text
http://127.0.0.1:3000/mcp
```

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | HTTP bind host. |
| `PORT` | `3000` | HTTP port. |
| `MCP_PATH` | `/mcp` | MCP Streamable HTTP route. |
| `SQLCL_COMMAND` | `sql` | SQLcl executable. Use an absolute path for reliability. |
| `SQLCL_ARGS` | `-mcp` | Arguments passed to SQLcl. |
| `SQLCL_CWD` | unset | Optional working directory for SQLcl. |
| `SQLCL_ENV_JSON` | unset | Optional JSON object of extra environment variables for SQLcl. |
| `SESSION_TTL_MS` | `3600000` | Idle session cleanup window in milliseconds. |

## Client Configuration

Use Streamable HTTP in clients that support it:

```json
{
  "mcpServers": {
    "sqlcl-http": {
      "url": "http://127.0.0.1:3000/mcp"
    }
  }
}
```

## Notes

- Each MCP session owns a separate SQLcl `-mcp` process.
- SQLcl itself still uses your saved/named SQLcl connections and wallet configuration.
- Keep the service bound to localhost unless you add authentication and network controls.
# http-sqlclmcp
