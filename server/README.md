# sortviral-mcp

TikTok, Instagram and YouTube MCP server. Use [SortViral](https://sortviral.com) from Claude Desktop, Claude Code, Cursor, Windsurf or any app that runs local MCP servers. Ask "find the outliers on @mrbeast's TikTok from the last 90 days" and SortViral loads and scores the page in your own Chrome, signed in as you.

This package passes messages between your AI app and the SortViral Chrome extension over `ws://127.0.0.1` (ports 47821–47860, one per AI chat). It has no dependencies and sends nothing to any server.

## Setup

Install SortViral in Chrome, then ask your AI app: "Add the SortViral MCP (npx -y sortviral-mcp)". Or add it yourself:

```json
{ "mcpServers": { "sortviral": { "command": "npx", "args": ["-y", "sortviral-mcp"] } } }
```

Claude Code: `claude mcp add sortviral -- npx -y sortviral-mcp`

That's it: Chrome must be open, and SortViral connects with no code.

## Tools

`sort_page`, `find_outliers` (profile links or `["watchlist"]`), `list_watchlist`, `add_to_watchlist`, `remove_from_watchlist`, `check_connection`, `get_post`, `get_transcript` (one video, or up to 20 with `urls`), `get_my_post_insights` (the owner's private insights for their own TikTok, Instagram, YouTube or Facebook post: retention curve, average watch time, full-watch rate or stayed-to-watch, new followers; read from the insights page they can already open), `find_formats`, `search`, `similar_accounts` (accounts like an Instagram or TikTok creator, each measured for recent reach). The Formats method (group posts by hook and filming style, rank by median outlier score) comes with the server's instructions and as the `find_formats` prompt. `sort_page`, `find_outliers` and `search` take `min_views` and `min_outlier`.

Prompts (slash commands in Claude and Cursor): `find_formats`, `creator_recap`, `find_hooks`, `find_topics`, `what_to_make_next`. They compare winners with weak posts and give the post count behind every pattern.

Several Chromes or profiles? Each has its own Watchlist, and SortViral uses one at a time. Answers about the Watchlist name the Chrome they used and warn when another one is open. To use a different one, turn off "Ask your AI" from the SortViral toolbar icon in the others.

Nothing is posted, liked or followed; the only thing it can change is your own Watchlist. Requests run one at a time at the same pace as the extension.

No pairing code, for any build of the extension. The bridge listens on 127.0.0.1 only, and only Chrome extensions can connect to it (web pages are refused by origin).
