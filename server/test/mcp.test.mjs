import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeFrame, decodeFrames, allowedOrigin } from '../ws.js';

const EXT = 'chrome-extension://' + 'a'.repeat(32);

// Its own ports, so a real Chrome on this computer never joins a test.
function server(dir) {
  const p = spawn(process.execPath, [new URL('../bin/sortviral-mcp.js', import.meta.url).pathname], { env: { SORTVIRAL_MCP_PORT: '52821', ...process.env, SORTVIRAL_MCP_DIR: dir } });
  let out = '', err = '';
  const waiters = [];
  p.stdout.on('data', d => { out += d; let i; while ((i = out.indexOf('\n')) >= 0) { const line = out.slice(0, i); out = out.slice(i + 1); const m = JSON.parse(line); const w = waiters.findIndex(x => x.id === m.id); if (w >= 0) waiters.splice(w, 1)[0].resolve(m); } });
  p.stderr.on('data', d => { err += d; });
  let n = 0;
  return {
    proc: p, log: () => err,
    rpc(method, params) { const id = ++n; p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); return new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error(`no answer to ${method} within 5 s; bridge log: ${err.slice(-300)}`)), 5000); waiters.push({ id, resolve: m => { clearTimeout(t); resolve(m); } }); }); },
    ready: () => new Promise((r, j) => { const end = Date.now() + 5000; const t = setInterval(() => { const m = err.match(/listening on 127\.0\.0\.1:(\d+)/); if (m) { clearInterval(t); r(+m[1]); } else if (Date.now() > end) { clearInterval(t); j(new Error('bridge did not start: ' + err.slice(-300))); } }, 20); })
  };
}

function connect(port, origin) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: origin, 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' } });
    // `head`: bytes that arrived with the handshake (the bridge's "busy" often does). Dropping them made the test hang.
    req.on('upgrade', (res, socket, head) => {
      let buf = Buffer.alloc(0); const queue = [], waiting = [];
      const onData = c => { buf = Buffer.concat([buf, c]); const { frames, rest } = decodeFrames(buf); buf = Buffer.from(rest); for (const f of frames) { if (f.opcode !== 1) continue; const m = JSON.parse(f.payload); waiting.length ? waiting.shift()(m) : queue.push(m); } };
      socket.on('data', onData);
      if (head?.length) onData(head);
      resolve({ send: o => socket.write(encodeFrame(JSON.stringify(o))), next: (label = 'a message') => queue.length ? Promise.resolve(queue.shift()) : new Promise((r, j) => { const t = setTimeout(() => j(new Error(`no ${label} from the bridge within 5 s`)), 5000); waiting.push(m => { clearTimeout(t); r(m); }); }), close: () => socket.destroy() });
    });
    req.on('response', res => reject(new Error('HTTP ' + res.statusCode)));
    req.on('error', reject);
    req.end();
  });
}

test('only Chrome extension origins may connect', () => {
  assert.equal(allowedOrigin(EXT), true);
  assert.equal(allowedOrigin('https://evil.example'), false);
  assert.equal(allowedOrigin(undefined), false);
});

test('frames round-trip, including long ones', () => {
  const long = 'x'.repeat(70000);
  const { frames } = decodeFrames(Buffer.concat([encodeFrame('hi'), encodeFrame(long)]));
  assert.deepEqual(frames.map(f => f.payload.toString()), ['hi', long]);
});

test('initialize, tools, an unpacked build connecting with no code, and a forwarded call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'svmcp-'));
  const s = server(dir);
  try {
    const port = await s.ready();
    const init = await s.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'sortviral');
    const list = await s.rpc('tools/list', {});
    assert.ok(list.result.tools.some(t => t.name === 'sort_page'));
    const before = await s.rpc('tools/call', { name: 'list_watchlist', arguments: {} });
    assert.equal(before.result.isError, true);
    assert.match(before.result.content[0].text, /not connected/);

    await assert.rejects(connect(port, 'https://evil.example'), /403/);
    // EXT is not the store ID: an unpacked test build is ready at once, with no pairing step.
    const ws = await connect(port, EXT);
    ws.send({ type: 'hello', version: 'test' });
    assert.equal((await ws.next('ready (unpacked)')).type, 'ready');

    const call = s.rpc('tools/call', { name: 'list_watchlist', arguments: {} });
    const req = await ws.next('call');
    assert.equal(req.tool, 'list_watchlist');
    ws.send({ type: 'result', id: req.id, result: { creators: [] } });
    const res = await call;
    assert.deepEqual(res.result.structuredContent, { creators: [], chrome: { using: 'Chrome, SortViral test' } });
    assert.doesNotMatch(s.log(), /pairing/);

    // A second Chrome (another window or profile) is told the bridge is busy; the first keeps working.
    const other = await connect(port, EXT);
    assert.equal((await other.next('busy')).type, 'busy');
    other.close();

    // An older extension still sends a saved pairing token with hello: it is ignored and the build connects.
    ws.close();
    await new Promise(r => setTimeout(r, 200)); // the bridge sees the close
    const ws2 = await connect(port, EXT);
    ws2.send({ type: 'hello', token: 'stale-token' });
    assert.equal((await ws2.next('ready (old extension)')).type, 'ready');
    ws2.close();
  } finally { s.proc.kill(); }
});

test('the store SortViral connects with no code too; Formats comes as instructions and a prompt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'svmcp-'));
  const s = server(dir);
  let ws;
  try {
    const port = await s.ready();
    const init = await s.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.match(init.result.instructions, /MEDIAN outlier score/);
    const prompts = await s.rpc('prompts/list', {});
    assert.equal(prompts.result.prompts[0].name, 'find_formats');
    const got = await s.rpc('prompts/get', { name: 'find_formats', arguments: { url: 'https://www.tiktok.com/@khaby.lame' } });
    assert.match(got.result.messages[0].content.text, /khaby\.lame[\s\S]*find_formats/);
    ws = await connect(port, 'chrome-extension://dpeebhlgjdcgmeceoajfipifboiglfgj');
    ws.send({ type: 'hello', version: 'test' });
    assert.equal((await ws.next('ready (store)')).type, 'ready');
  } finally { ws?.close(); s.proc.kill(); }
});

test('calls made while no extension is connected are counted and handed over once', async () => {
  const s = server(await mkdtemp(join(tmpdir(), 'svmcp-')));
  try {
    const port = await s.ready();
    for (let i = 0; i < 2; i++) assert.equal((await s.rpc('tools/call', { name: 'list_watchlist', arguments: {} })).result.isError, true);
    const ws = await connect(port, EXT);
    ws.send({ type: 'hello', version: 'test' });
    assert.deepEqual((await ws.next('ready')).missed, { not_connected: 2 });
    ws.close();
    await new Promise(r => setTimeout(r, 200));
    const again = await connect(port, EXT);
    again.send({ type: 'hello', version: 'test' });
    assert.equal((await again.next('ready')).missed, undefined);
    again.close();
  } finally { s.proc.kill(); }
});

async function connected() {
  const s = server(await mkdtemp(join(tmpdir(), 'svmcp-')));
  const ws = await connect(await s.ready(), EXT);
  ws.send({ type: 'hello', version: '0.1.41' });
  await ws.next('ready');
  return { s, ws, answer: async (check, body) => { const m = await ws.next('call'); check(m); ws.send({ type: 'result', id: m.id, ...body }); } };
}

test('check_connection answers without the extension, and with its version once connected', async () => {
  const s = server(await mkdtemp(join(tmpdir(), 'svmcp-')));
  try {
    const port = await s.ready();
    const off = (await s.rpc('tools/call', { name: 'check_connection', arguments: {} })).result;
    assert.equal(off.isError, undefined);
    assert.equal(off.structuredContent.connected, false);
    assert.match(off.structuredContent.problem, /not connected/);
    const ws = await connect(port, EXT);
    ws.send({ type: 'hello', version: '0.1.41' });
    await ws.next('ready');
    const on = (await s.rpc('tools/call', { name: 'check_connection' })).result.structuredContent;
    assert.equal(on.connected, true);
    assert.equal(on.extension_version, '0.1.41');
    ws.close();
  } finally { s.proc.kill(); }
});

test('minimum views and score filter every post, then cut to the limit', async () => {
  const { s, ws, answer } = await connected();
  try {
    const posts = [{ url: 'a', views: 9e4, outlier: { score: 4 } }, { url: 'b', views: 9e4, outlier: { score: 3 } }, { url: 'c', views: 100, outlier: { score: 9 } }, { url: 'd', views: 9e4, outlier: { score: 1 } }, { url: 'e', outlier: { score: 9 } }];
    const call = s.rpc('tools/call', { name: 'sort_page', arguments: { url: 'x', limit: 1, min_views: 25000, min_outlier: 2 } });
    await answer(m => assert.deepEqual(m.args, { url: 'x', limit: 500 }), { result: { loaded: 5, posts } });
    const r = (await call).result.structuredContent;
    assert.deepEqual(r.posts.map(p => p.url), ['a']);
    assert.deepEqual(r.filter, { min_views: 25000, min_outlier: 2, checked: 5, matched: 2 });
    const top = s.rpc('tools/call', { name: 'find_outliers', arguments: { creators: ['watchlist'], min_outlier: 3 } });
    await answer(m => assert.equal(m.args.min_outlier, undefined), { result: { top: posts } });
    assert.deepEqual((await top).result.structuredContent.top.map(p => p.url), ['a', 'b', 'c', 'e']);
    // No minimums: the call goes through untouched.
    const plain = s.rpc('tools/call', { name: 'sort_page', arguments: { url: 'x', limit: 1 } });
    await answer(m => assert.equal(m.args.limit, 1), { result: { posts } });
    assert.equal((await plain).result.structuredContent.filter, undefined);
  } finally { ws.close(); s.proc.kill(); }
});

test('several transcripts: one at a time, skipped ones named, a slowed-down site left alone', async () => {
  process.env.SORTVIRAL_MCP_PAUSE = '0';
  const { s, ws, answer } = await connected();
  try {
    const tt = n => `https://www.tiktok.com/@a/video/${n}`, yt = 'https://youtu.be/abcdefghijk';
    const call = s.rpc('tools/call', { name: 'get_transcript', arguments: { urls: [tt(1), tt(1), 'https://www.instagram.com/reel/x/', tt(2), tt(3), yt] } });
    await answer(m => assert.equal(m.args.url, tt(1)), { result: { url: tt(1), text: 'x'.repeat(5000) } });
    await answer(m => assert.equal(m.args.url, tt(2)), { error: { message: 'The site asked SortViral to slow down.' } });
    await answer(m => assert.equal(m.args.url, yt), { result: { url: yt, text: 'hi' } });
    const r = (await call).result.structuredContent;
    assert.equal(r.asked, 5);
    assert.deepEqual(r.transcripts.map(t => [t.url, t.text.length, !!t.cut]), [[tt(1), 4000, true], [yt, 2, false]]);
    assert.deepEqual(r.skipped.map(x => x.url), ['https://www.instagram.com/reel/x/', tt(2), tt(3)]);
    const many = await s.rpc('tools/call', { name: 'get_transcript', arguments: { urls: Array.from({ length: 21 }, (_, i) => tt(i)) } });
    assert.equal(many.result.isError, true);
    const one = s.rpc('tools/call', { name: 'get_transcript', arguments: { url: yt } });
    await answer(m => assert.deepEqual(m.args, { url: yt }), { result: { url: yt, text: 'y'.repeat(5000) } });
    assert.equal((await one).result.structuredContent.text.length, 5000);
  } finally { delete process.env.SORTVIRAL_MCP_PAUSE; ws.close(); s.proc.kill(); }
});

test('an extension too old to remove from the Watchlist says what to do', async () => {
  const { s, ws, answer } = await connected();
  try {
    const call = s.rpc('tools/call', { name: 'remove_from_watchlist', arguments: { url: 'https://www.tiktok.com/@a' } });
    await answer(m => assert.equal(m.tool, 'remove_from_watchlist'), { error: { message: 'Unknown tool' } });
    assert.match((await call).result.content[0].text, /0\.1\.41.*too old[\s\S]*press ×/);
  } finally { ws.close(); s.proc.kill(); }
});

test('every prompt fills in its page, and the store manifest lists every tool and prompt', async () => {
  const { TOOLS, PROMPTS } = await import('../tools.js');
  for (const p of PROMPTS) { assert.match(p.text({ url: 'https://www.tiktok.com/@khaby.lame' }), /khaby\.lame[\s\S]*find_formats/); assert.match(p.text({}), /find_formats/); }
  const { readFileSync } = await import('node:fs');
  const m = JSON.parse(readFileSync(new URL('../mcpb/manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(m.tools.map(t => t.name).sort(), TOOLS.map(t => t.name).sort());
  assert.deepEqual(m.prompts.map(p => p.name), PROMPTS.map(p => p.name));
});

test('formats on the Watchlist return weak posts too, not only the winners', async () => {
  const { s, ws, answer } = await connected();
  try {
    const posts = [9, 8, 7, 6, 5, 4, 0.3, 0.2].map(score => ({ outlier: { score } })).concat([{ url: 'too new to score' }]);
    const call = s.rpc('tools/call', { name: 'find_formats', arguments: { url: 'watchlist', limit: 4 } });
    await answer(m => assert.deepEqual(m.args, { url: 'watchlist', limit: 5000 }), { result: { posts } });
    const r = (await call).result.structuredContent;
    assert.deepEqual(r.posts.map(p => p.outlier.score), [9, 8, 0.3, 0.2]);
    assert.match(r.sample, /2 strongest and 2 weakest of 8/);
  } finally { ws.close(); s.proc.kill(); }
});

test('a slow batch of transcripts returns what it has and names the rest', async () => {
  Object.assign(process.env, { SORTVIRAL_MCP_PAUSE: '0', SORTVIRAL_MCP_BATCH_MS: '50' });
  const { s, ws, answer } = await connected();
  try {
    const urls = ['https://youtu.be/aaaaaaaaaaa', 'https://youtu.be/bbbbbbbbbbb'];
    const call = s.rpc('tools/call', { name: 'get_transcript', arguments: { urls } });
    await new Promise(r => setTimeout(r, 100));
    await answer(() => {}, { result: { url: urls[0], text: 'hi' } });
    const r = (await call).result.structuredContent;
    assert.equal(r.transcripts.length, 1);
    assert.match(r.skipped[0].reason, /Ask for this one again/);
  } finally { delete process.env.SORTVIRAL_MCP_PAUSE; delete process.env.SORTVIRAL_MCP_BATCH_MS; ws.close(); s.proc.kill(); }
});

const OWN = { id: 'own', version: '0.1.43', browser: { name: 'Google Chrome 158 on macOS', test: false, creators: 53, first: ['a', 'b', 'c'] } };
const WORK = { id: 'work', version: '0.1.43', browser: { name: 'Google Chrome 158 on macOS', test: false, creators: 0, first: [] } };
const TEST = { id: 'test', version: '0.1.43', browser: { name: 'Test browser (Chromium) 153 on macOS', test: true, creators: 0, first: [] } };
async function chromes() {
  process.env.SORTVIRAL_MCP_GRACE_MS = '300';
  const s = server(await mkdtemp(join(tmpdir(), 'svmcp-')));
  delete process.env.SORTVIRAL_MCP_GRACE_MS;
  const port = await s.ready(), open = [];
  const until = async (ws, type) => { for (;;) { const m = await ws.next(type); if (m.type === type) return m; } };
  return {
    s, until,
    join: async (hello, type) => { const ws = await connect(port, EXT); open.push(ws); ws.send({ type: 'hello', ...hello }); await until(ws, type); return ws; },
    // One tool call, answered by the Chrome that should get it.
    ask: async (ws, name = 'add_to_watchlist', body = { result: { watchlist_size: 1 } }) => { const r = s.rpc('tools/call', { name, arguments: { url: 'x' } }); const m = await until(ws, 'call'); ws.send({ type: 'result', id: m.id, ...body }); return (await r).result; },
    end: () => { open.forEach(w => w.close()); s.proc.kill(); }
  };
}

test('two Chromes: every saved-data answer names the one used and warns about the other', async () => {
  const c = await chromes();
  try {
    const work = await c.join(WORK, 'ready');
    const alone = (await c.ask(work)).structuredContent.chrome;
    assert.match(alone.using, /Google Chrome 158 on macOS, empty Watchlist/);
    assert.equal(alone.warning, undefined);
    await c.join(OWN, 'busy');
    for (const name of ['add_to_watchlist', 'remove_from_watchlist', 'list_watchlist']) {
      const r = await c.ask(work, name);
      assert.match(r.structuredContent.chrome.using, /empty Watchlist/);
      assert.match(r.structuredContent.chrome.also_open[0], /Watchlist of 53 \(@a, @b, @c, …\)/);
      assert.match(r.structuredContent.chrome.warning, /More than one Chrome/);
      assert.match(r.content[0].text, /More than one Chrome/); // clients that read only the text see it too
    }
    const check = (await c.s.rpc('tools/call', { name: 'check_connection' })).result.structuredContent;
    assert.match(check.chrome.warning, /More than one Chrome/);
    // "Not on the Watchlist" may only mean the wrong Chrome, so errors say which one too.
    const err = await c.ask(work, 'remove_from_watchlist', { error: { message: 'That creator isn\'t on the Watchlist.' } });
    assert.equal(err.isError, true);
    assert.match(err.content[0].text, /empty Watchlist[\s\S]*More than one Chrome/);
    // Nothing saved is involved: no extra words.
    assert.equal((await c.ask(work, 'get_post')).structuredContent.chrome, undefined);
  } finally { c.end(); }
});

test('the Chrome in use closes: the waiting one takes over, and the next answer says so once', async () => {
  const c = await chromes();
  try {
    const work = await c.join(WORK, 'ready');
    await c.ask(work);
    const own = await c.join(OWN, 'busy');
    work.close();
    await c.until(own, 'ready');
    assert.match((await c.ask(own)).structuredContent.chrome.warning, /moved to another Chrome\. Earlier answers came from: .*empty Watchlist/);
    assert.equal((await c.ask(own)).structuredContent.chrome.warning, undefined);
  } finally { c.end(); }
});

test('a short drop does not move the connection to the waiting Chrome', async () => {
  const c = await chromes();
  try {
    const own = await c.join(OWN, 'ready');
    await c.ask(own);
    await c.join(WORK, 'busy');
    own.close();
    await new Promise(r => setTimeout(r, 50));
    const back = await c.join(OWN, 'ready');
    assert.doesNotMatch((await c.ask(back)).structuredContent.chrome.warning, /moved/);
  } finally { c.end(); }
});

test('a test browser gives way to the user\'s own Chrome, after the call it is working on', async () => {
  const c = await chromes();
  try {
    const auto = await c.join(TEST, 'ready');
    const call = c.s.rpc('tools/call', { name: 'add_to_watchlist', arguments: { url: 'x' } });
    const m = await c.until(auto, 'call');
    const own = await c.join(OWN, 'busy');
    auto.send({ type: 'result', id: m.id, result: { watchlist_size: 1 } });
    assert.match((await call).result.structuredContent.chrome.using, /Test browser/);
    await c.until(own, 'ready');
    const next = (await c.ask(own)).structuredContent.chrome;
    assert.match(next.using, /Watchlist of 53/);
    assert.match(next.warning, /moved.*Test browser/);
    // Only the test browser is waiting now: listed, but no warning.
    const later = (await c.ask(own)).structuredContent.chrome;
    assert.equal(later.also_open.length, 1);
    assert.equal(later.warning, undefined);
  } finally { c.end(); }
});

test('two Chromes with an older extension, which sends no name or id, still warn', async () => {
  const c = await chromes();
  try {
    const one = await c.join({ version: '0.1.41' }, 'ready');
    const two = await c.join({ version: '0.1.41' }, 'busy');
    assert.match((await c.ask(one)).structuredContent.chrome.warning, /More than one Chrome/);
    one.close();
    await c.until(two, 'ready');
    assert.match((await c.ask(two)).structuredContent.chrome.warning, /moved/);
  } finally { c.end(); }
});
