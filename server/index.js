// sortviral-mcp: a local MCP server (stdio) that forwards tool calls to the SortViral Chrome extension over
// ws://127.0.0.1. It only passes messages; the extension loads and scores posts in the user's own browser.
// There is no pairing code for any build (founder, 2026-12-04 for the store extension; 2026-12-21 for unpacked
// and test builds too, after a hidden automation Chrome's test build grabbed the bridge and showed its code
// off-screen). What keeps it safe: the bridge listens on 127.0.0.1 only, ws.js refuses every origin that is not a
// chrome-extension:// one (web pages can't connect), and every tool is read-only.
import { readFileSync } from 'node:fs';
import { listen } from './ws.js';
import { TOOLS, TOOL_NAMES, INSTRUCTIONS, PROMPTS } from './tools.js';

// package.json is the one place to bump: a new version there on main is published to npm by
// .github/workflows/sortviral-mcp-publish.yml.
const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
// Every AI chat or Claude Code session starts its own bridge, so a busy computer runs many at once. The extension
// tries every port in this range; keep it in step with PORTS in the extension's sortviral/background.js.
export const PORTS = Array.from({ length: 40 }, (_, i) => 47821 + i);
const CALL_TIMEOUT = 10 * 60e3;
const log = (...a) => process.stderr.write(`[sortviral-mcp] ${a.join(' ')}\n`);

// ---- the extension link ----
let ext = null, ready = false, seq = 0, bound = false;
const pending = new Map();

function failPending(message) { for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error(message)); pending.delete(id); } }
function onClient(conn) {
  // One Chrome at a time. A connected one keeps the bridge (another Chrome window or profile would otherwise knock
  // it off every few seconds); the newcomer is told it's busy. One that never said hello is replaced.
  if (ext && ready) { conn.send({ type: 'busy' }); setTimeout(() => conn.close(), 100); return; }
  if (ext) { ext.close(); failPending('SortViral reconnected while working on this. Ask again.'); }
  ext = conn; ready = false;
  conn.on('message', msg => {
    // Older extensions send a pairing token with hello; it is ignored. Any extension origin is ready at once.
    if (msg.type === 'hello') { ready = true; conn.send({ type: 'ready', version: VERSION }); log(`extension connected (${conn.origin})`); }
    else if (msg.type === 'result' && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.timer);
      msg.error ? p.reject(Object.assign(new Error(msg.error.message || 'Failed'), { code: msg.error.code })) : p.resolve(msg.result);
    }
  });
  conn.on('close', () => {
    if (ext !== conn) return;
    ext = null; ready = false;
    failPending('SortViral disconnected (Chrome closed or the AI connection was turned off).');
  });
}

export function notReady() {
  if (!bound) return `SortViral can't open its connection: ${PORTS.length} other AI chats are already running SortViral on this computer. Quit and reopen your AI app (or close older chats and Claude Code sessions), then ask again.`;
  if (!ext) return 'SortViral is not connected. It needs the free SortViral Chrome extension: install it from https://chromewebstore.google.com/detail/dpeebhlgjdcgmeceoajfipifboiglfgj?utm_source=mcp and keep Chrome open. Already installed? Open Chrome; if it still does not connect, turn on "Ask your AI" from the SortViral toolbar icon.';
  if (!ready) return 'SortViral is still connecting. Ask again in a few seconds.';
  return null;
}

function callExtension(tool, args) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('SortViral took longer than 10 minutes. Try a smaller page or a limit.')); }, CALL_TIMEOUT);
    pending.set(id, { resolve, reject, timer });
    ext.send({ type: 'call', id, tool, args });
  });
}

// ---- MCP over stdio (JSON-RPC 2.0, one message per line) ----
const out = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const reply = (id, result) => out({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => out({ jsonrpc: '2.0', id, error: { code, message } });

export async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params?.protocolVersion || '2025-06-18',
      capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
      serverInfo: { name: 'sortviral', title: 'SortViral', version: VERSION },
      instructions: INSTRUCTIONS
    });
  }
  if (method === 'ping') return reply(id, {});
  if (method === 'prompts/list') return reply(id, { prompts: PROMPTS.map(({ name, title, description, arguments: a }) => ({ name, title, description, arguments: a })) });
  if (method === 'prompts/get') {
    const p = PROMPTS.find(x => x.name === params?.name);
    if (!p) return fail(id, -32602, `Unknown prompt: ${params?.name}`);
    return reply(id, { description: p.description, messages: [{ role: 'user', content: { type: 'text', text: p.text(params.arguments || {}) } }] });
  }
  if (method === 'tools/list') return reply(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const name = params?.name;
    if (!TOOL_NAMES.has(name)) return fail(id, -32602, `Unknown tool: ${name}`);
    const wait = notReady();
    if (wait) return reply(id, { content: [{ type: 'text', text: wait }], isError: true });
    try {
      const result = await callExtension(name, params.arguments || {});
      return reply(id, { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }], ...(result && typeof result === 'object' ? { structuredContent: Array.isArray(result) ? { items: result } : result } : {}) });
    } catch (e) {
      return reply(id, { content: [{ type: 'text', text: e.message }], isError: true });
    }
  }
  if (id !== undefined && id !== null) return fail(id, -32601, `Method not found: ${method}`);
}

export async function main() {
  // All ports taken: keep trying, so this chat connects as soon as an older one closes.
  const bind = async () => {
    for (const port of PORTS) {
      try { await listen(port, onClient); bound = true; log(`listening on 127.0.0.1:${port}`); return; } catch (e) { if (e.code !== 'EADDRINUSE') throw e; }
    }
    log(`ports ${PORTS[0]}-${PORTS.at(-1)} are busy; close older AI chats that use SortViral`);
    setTimeout(() => bind().catch(e => log(e.message)), 10e3).unref();
  };
  await bind();
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { fail(null, -32700, 'Parse error'); continue; }
      handle(msg).catch(e => msg.id != null && fail(msg.id, -32603, e.message));
    }
  });
  process.stdin.on('end', () => process.exit(0));
  // A ping keeps the extension's service worker awake while an AI app is open.
  setInterval(() => ext?.send({ type: 'ping' }), 20e3).unref();
}

