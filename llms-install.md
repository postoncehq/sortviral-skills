# Installing the SortViral MCP server (for AI agents)

SortViral is a local MCP server (stdio) run with `npx`. It talks to the free SortViral Chrome extension on the same computer, which loads and scores the posts in the user's own Chrome.

- Command: `npx -y sortviral-mcp@1.1.3`
- Transport: stdio
- Needs: Node.js 18+, and Chrome open with the SortViral extension: https://chromewebstore.google.com/detail/dpeebhlgjdcgmeceoajfipifboiglfgj
- Auth: none. No API key or account.

## Cline, Claude Desktop, Cursor, Windsurf

Add this under `mcpServers` in the app's MCP settings, then restart the app:

```json
{
  "mcpServers": {
    "sortviral": { "command": "npx", "args": ["-y", "sortviral-mcp@1.1.3"] }
  }
}
```

## Claude Code

```bash
claude mcp add sortviral -- npx -y sortviral-mcp@1.1.3
```

## Check that it works

Call `list_watchlist`. If it answers "SortViral is not connected", the extension isn't installed or Chrome is closed: give the user the install link from that answer, then try again. A working call returns the user's Watchlist (often empty at first).
