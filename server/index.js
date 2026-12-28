// sortviral-mcp: a local MCP server (stdio) that forwards tool calls to the SortViral Chrome extension over
// ws://127.0.0.1. The extension loads and scores posts in the user's own browser. This side only adds the
// connection check, the minimum views and score filters, and several transcripts in one call.
// There is no pairing code for any build (founder, 2026-12-04 for the store extension; 2026-12-21 for unpacked
// and test builds too, after a hidden automation Chrome's test build grabbed the bridge and showed its code
// off-screen). What keeps it safe: the bridge listens on 127.0.0.1 only, ws.js refuses every origin that is not a
// chrome-extension:// one (web pages can't connect), and no tool posts, likes or follows (two edit the Watchlist).
import { readFileSync } from 'node:fs';
import { listen } from './ws.js';
import { TOOLS, TOOL_NAMES, INSTRUCTIONS, PROMPTS } from './tools.js';

// package.json is the one place to bump: a new version there on main is published to npm by
// .github/workflows/sortviral-mcp-publish.yml.
const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
// Every AI chat or Claude Code session starts its own bridge, so a busy computer runs many at once. The extension
// tries every port in this range; keep it in step with PORTS in the extension's sortviral/background.js.
export const PORTS = Array.from({ length: 40 }, (_, i) => Number(process.env.SORTVIRAL_MCP_PORT || 47821) + i); // the env is for tests
const CALL_TIMEOUT = 10 * 60e3;
const log = (...a) => process.stderr.write(`[sortviral-mcp] ${a.join(' ')}\n`);

// ---- the extension link ----
// Every Chrome (browser or profile) running SortViral connects here, and each has its own Watchlist. One is used,
// the rest wait. `who` says which Chrome a connection is, in words the user can recognise.
const GRACE = Number(process.env.SORTVIRAL_MCP_GRACE_MS || 10e3);
let ext = null, seq = 0, bound = false;
const greeting = new Set(), waiting = new Set(); // connected but no hello yet | said hello, not in use
let last = null, told = null, grace = null; // who was in use last | who the last saved-data answer named | waiting for `last` to return
const pending = new Map();
// Calls that never reached the extension, by reason. Handed over when it connects; nothing is sent anywhere from here.
let missed = {};
const miss = code => { missed[code] = (missed[code] || 0) + 1; };

function failPending(message) { for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error(message)); pending.delete(id); } }

let unnamed = 0;
function whoIs(conn, msg) {
  const who = { id: msg.id || null, version: msg.version || null, origin: conn.origin, agent: conn.agent, browser: msg.browser || null };
  // Extensions before 0.1.43 send no id. One that comes back after a drop looks the same, so it counts as the same Chrome.
  if (!who.id) who.id = last && !ext && last.origin === who.origin && last.agent === who.agent ? last.id : `unnamed-${++unnamed}`;
  return who;
}
export function label({ browser, agent, version }) {
  const old = /Chrome\/(\d+)/.exec(agent || '')?.[1];
  const parts = [browser?.name || `Chrome${old ? ` ${old}` : ''}`];
  if (Number.isInteger(browser?.creators)) parts.push(browser.creators ? `Watchlist of ${browser.creators} (${browser.first.map(h => '@' + h).join(', ')}${browser.creators > browser.first.length ? ', …' : ''})` : 'empty Watchlist');
  parts.push(`SortViral ${version || 'unknown version'}`);
  return parts.join(', ');
}

function use(conn) {
  clearTimeout(grace); grace = null;
  waiting.delete(conn);
  ext = conn; last = conn.who;
  conn.send({ type: 'ready', version: VERSION, ...(Object.keys(missed).length ? { missed } : {}) }); missed = {};
  log(`extension connected (${conn.origin})`);
}
// A test browser (Chrome for Testing, headless) gives way to the user's own Chrome, but never in the middle of a call.
function yieldToUser() {
  if (!ext?.who.browser?.test || pending.size) return;
  const own = [...waiting].find(c => !c.who.browser?.test);
  if (!own) return;
  const test = ext;
  waiting.add(test); test.send({ type: 'busy' });
  use(own);
}
function admit(conn) {
  // The same Chrome again, before its old connection was seen to close.
  for (const old of [ext, ...waiting]) if (old && old !== conn && old.who.id === conn.who.id) { if (old === ext) { ext = null; failPending('SortViral reconnected while working on this. Ask again.'); } waiting.delete(old); old.close(); }
  if (!ext && (!grace || conn.who.id === last.id)) return use(conn);
  waiting.add(conn); conn.send({ type: 'busy' });
  yieldToUser();
}
function onClient(conn) {
  // One Chrome at a time. The one in use keeps the bridge; a newcomer is told it's busy and waits.
  greeting.add(conn);
  if (ext) conn.send({ type: 'busy' });
  conn.on('message', msg => {
    // Older extensions send a pairing token with hello; it is ignored. Any extension origin is ready at once.
    if (msg.type === 'hello' && greeting.delete(conn)) { conn.who = whoIs(conn, msg); admit(conn); return; }
    if (!conn.who) return;
    if (msg.browser) conn.who.browser = msg.browser; // its Watchlist changed
    if (msg.type === 'result' && conn === ext && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.timer);
      msg.error ? p.reject(Object.assign(new Error(msg.error.message || 'Failed'), { code: msg.error.code })) : p.resolve(msg.result);
      yieldToUser();
    }
  });
  conn.on('close', () => {
    greeting.delete(conn); waiting.delete(conn);
    if (ext !== conn) return;
    if (pending.size) miss('disconnected');
    ext = null;
    failPending('SortViral disconnected (Chrome closed or the AI connection was turned off).');
    // An extension update or a short drop: give the same Chrome a moment to return before using another one.
    grace = setTimeout(() => { grace = null; const next = [...waiting].sort((a, b) => !!a.who.browser?.test - !!b.who.browser?.test)[0]; if (next) use(next); }, GRACE);
    grace.unref();
  });
}

// What the user has saved lives in one Chrome, so these answers say which one, and warn when it may be the wrong one.
const isWatchlist = u => String(u).trim().toLowerCase() === 'watchlist';
const usesSaved = (tool, args) => /^(list_watchlist|add_to_watchlist|remove_from_watchlist|check_connection)$/.test(tool) || (tool === 'find_formats' && isWatchlist(args.url)) || (tool === 'find_outliers' && [].concat(args.creators || []).some(isWatchlist));
function whichChrome(who) {
  const others = [...waiting].filter(c => c.who.id !== who.id).map(c => c.who), warn = [];
  if (told && told.id !== who.id) warn.push(`The connection moved to another Chrome. Earlier answers came from: ${label(told)}. Each Chrome has its own Watchlist, so anything saved before is in that one.`);
  // A test browser waiting behind the user's own Chrome is no reason to worry them.
  if (others.some(o => !!o.browser?.test === !!who.browser?.test)) warn.push('More than one Chrome is running SortViral, and each has its own Watchlist. Tell the user which one was used. If it is the wrong one, they turn off "Ask your AI" from its SortViral toolbar icon, wait a few seconds and ask again.');
  told = who;
  return { using: label(who), ...(others.length ? { also_open: others.map(label) } : {}), ...(warn.length ? { warning: warn.join(' ') } : {}) };
}

export function notReady() {
  if (!bound) return `SortViral can't open its connection: ${PORTS.length} other AI chats are already running SortViral on this computer. Quit and reopen your AI app (or close older chats and Claude Code sessions), then ask again.`;
  if (!ext && grace && waiting.size) return 'The Chrome that SortViral was using just disconnected. Another one takes over in a few seconds. Ask again then.';
  if (!ext && greeting.size) return 'SortViral is still connecting. Ask again in a few seconds.';
  if (!ext) return 'SortViral is not connected. It needs the free SortViral Chrome extension: install it from https://chromewebstore.google.com/detail/dpeebhlgjdcgmeceoajfipifboiglfgj?utm_source=mcp and keep Chrome open. Already installed? Open Chrome; if it still does not connect, turn on "Ask your AI" from the SortViral toolbar icon.';
  return null;
}

function callExtension(tool, args) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); miss('call_timeout'); reject(new Error('SortViral took longer than 10 minutes. Try a smaller page or a limit.')); yieldToUser(); }, CALL_TIMEOUT);
    pending.set(id, { resolve, reject, timer });
    ext.send({ type: 'call', id, tool, args });
  });
}

// ---- done here, on top of the extension's answers ----
// Minimum views and score: ask the extension for everything it returns, filter, then cut to the asked limit.
// Works with every installed extension version.
const FILTERED = { sort_page: 50, search: 50, find_outliers: 20 };
async function withMinimums(tool, { min_views, min_outlier, ...args }) {
  const max = 500, limit = Math.min(max, args.limit || FILTERED[tool]);
  const r = await callExtension(tool, { ...args, limit: max });
  const key = Array.isArray(r?.posts) ? 'posts' : Array.isArray(r?.top) ? 'top' : null;
  if (!key) return r;
  const hits = r[key].filter(p => (min_views == null || p.views >= min_views) && (min_outlier == null || p.outlier?.score >= min_outlier));
  return { ...r, filter: { ...(min_views != null ? { min_views } : {}), ...(min_outlier != null ? { min_outlier } : {}), checked: r[key].length, matched: hits.length,
    ...(r[key].length === max ? { note: `Only the first ${max} posts in this sort order were checked.` } : {}) }, [key]: hits.slice(0, limit) };
}

// The extension answers find_formats on the Watchlist with the best-scoring posts only. Comparing winners with weak
// posts needs both ends, so ask for all of them and keep half from each.
async function watchlistFormats(args) {
  const limit = Math.max(2, Math.min(500, args.limit || 100));
  const r = await callExtension('find_formats', { ...args, limit: 5000 });
  const scored = (r?.posts || []).filter(p => p.outlier?.score != null);
  if (scored.length <= limit) return r;
  const top = Math.ceil(limit / 2);
  return { ...r, sample: `The ${top} strongest and ${limit - top} weakest of ${scored.length} scored posts.`, posts: [...scored.slice(0, top), ...scored.slice(top - limit)] };
}

// Several transcripts: one at a time with a pause, like a person opening videos. Once a site asks SortViral to
// slow down, the rest of that site's videos are skipped, never tried one after another.
// AI apps give up on a call after a few minutes, so a slow batch returns what it has and names the rest.
const MAX_TRANSCRIPTS = 20, BATCH_CHARS = 4000, BATCH_MS = Number(process.env.SORTVIRAL_MCP_BATCH_MS || 180e3);
const pause = ms => new Promise(r => setTimeout(r, ms * Number(process.env.SORTVIRAL_MCP_PAUSE ?? 1)));
const siteOf = url => { try { const h = new URL(url).hostname; return /(^|\.)tiktok\.com$/.test(h) ? 'tiktok' : /(^|\.)(youtube\.com|youtu\.be)$/.test(h) ? 'youtube' : null; } catch { return null; } };
const creatorOf = url => url.match(/tiktok\.com\/@([^/?#]+)/i)?.[1]?.toLowerCase() || null;
async function transcripts(urls) {
  const list = [...new Set(urls.map(u => String(u).trim()).filter(Boolean))];
  if (!list.length) throw new Error('Give one video link as url, or up to 20 as urls.');
  if (list.length > MAX_TRANSCRIPTS) throw new Error(`That's ${list.length} videos. Send up to ${MAX_TRANSCRIPTS} at a time.`);
  const done = [], skipped = [], halted = new Set();
  const started = Date.now();
  let last = null;
  for (const url of list) {
    const site = siteOf(url);
    if (!site) { skipped.push({ url, reason: 'Only TikTok and YouTube publish captions on the web.' }); continue; }
    if (halted.has(site)) { skipped.push({ url, reason: 'Skipped: the site asked SortViral to slow down.' }); continue; }
    if (Date.now() - started > BATCH_MS) { skipped.push({ url, reason: 'Out of time for one call. Ask for this one again.' }); continue; }
    // A new TikTok creator means loading their profile, so it waits longer than another video by the same one.
    if (last) await pause(site === 'tiktok' && creatorOf(url) !== creatorOf(last) ? 4000 + Math.random() * 6000 : 1500 + Math.random() * 2000);
    last = url;
    try {
      const r = await callExtension('get_transcript', { url });
      const long = typeof r.text === 'string' && r.text.length > BATCH_CHARS;
      done.push(long ? { ...r, text: r.text.slice(0, BATCH_CHARS), cut: 'Long transcript, start only. Ask for this video alone to get all of it.' } : r);
    } catch (e) {
      skipped.push({ url, reason: e.message });
      if (!ext) { for (const u of list.slice(list.indexOf(url) + 1)) skipped.push({ url: u, reason: 'Skipped: SortViral disconnected.' }); break; }
      if (/slow down|daily limit/.test(e.message)) halted.add(site);
    }
  }
  return { asked: list.length, transcripts: done, skipped };
}

function connection() {
  const problem = notReady();
  return problem ? { connected: false, connector_version: VERSION, problem }
    : { connected: true, connector_version: VERSION, extension_version: ext.who.version, note: 'Chrome is open and SortViral is ready.', chrome: whichChrome(ext.who) };
}

async function run(tool, args) {
  const version = ext.who.version;
  if (tool === 'get_transcript' && Array.isArray(args.urls)) return transcripts([...(args.url ? [args.url] : []), ...args.urls]);
  if (tool === 'find_formats' && isWatchlist(args.url)) return watchlistFormats(args);
  if (FILTERED[tool] && (args.min_views != null || args.min_outlier != null)) return withMinimums(tool, args);
  try { return await callExtension(tool, args); } catch (e) {
    // The store updates extensions over a day or so, after this package.
    if (e.message === 'Unknown tool') throw new Error(`The SortViral extension in Chrome (${version || 'unknown version'}) is too old for ${tool}. Chrome updates it by itself, usually within a day.${tool === 'remove_from_watchlist' ? ' Until then, remove the creator in the SortViral bar: open Watchlist and press × next to the name.' : ''}`);
    throw e;
  }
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
    if (name === 'check_connection') { const c = connection(); return reply(id, { content: [{ type: 'text', text: JSON.stringify(c, null, 2) }], structuredContent: c }); }
    const wait = notReady();
    if (wait) miss(!bound ? 'ports_busy' : grace && waiting.size || greeting.size ? 'connecting' : 'not_connected');
    if (wait) return reply(id, { content: [{ type: 'text', text: wait }], isError: true });
    const args = params.arguments || {}, saved = usesSaved(name, args), { who } = ext;
    try {
      let result = await run(name, args);
      if (saved && result && typeof result === 'object') result = { ...result, chrome: whichChrome(who) };
      return reply(id, { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }], ...(result && typeof result === 'object' ? { structuredContent: Array.isArray(result) ? { items: result } : result } : {}) });
    } catch (e) {
      return reply(id, { content: [{ type: 'text', text: e.message + (saved ? `\n\nChrome: ${JSON.stringify(whichChrome(who), null, 2)}` : '') }], isError: true });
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
  setInterval(() => { for (const c of [ext, ...waiting]) c?.send({ type: 'ping' }); }, 20e3).unref();
}

