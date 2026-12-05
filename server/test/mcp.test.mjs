import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeFrame, decodeFrames, allowedOrigin } from '../ws.js';

const EXT = 'chrome-extension://' + 'a'.repeat(32);

function server(dir) {
  const p = spawn(process.execPath, [new URL('../bin/sortviral-mcp.js', import.meta.url).pathname], { env: { ...process.env, SORTVIRAL_MCP_DIR: dir } });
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

test('initialize, tools, pairing and a forwarded call', async () => {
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
    const ws = await connect(port, EXT);
    ws.send({ type: 'hello', version: 'test' });
    const pair = await ws.next('pair');
    assert.equal(pair.type, 'pair');
    const waiting = await s.rpc('tools/call', { name: 'list_watchlist', arguments: {} });
    assert.match(waiting.result.content[0].text, new RegExp(pair.code));
    ws.send({ type: 'approve', code: '0000' === pair.code ? '1111' : '0000' });
    assert.equal((await ws.next('wrong code')).wrong, true);
    ws.send({ type: 'approve', code: pair.code });
    const paired = await ws.next('paired');
    assert.equal(paired.type, 'paired');

    const call = s.rpc('tools/call', { name: 'list_watchlist', arguments: {} });
    const req = await ws.next('call');
    assert.equal(req.tool, 'list_watchlist');
    ws.send({ type: 'result', id: req.id, result: { creators: [] } });
    const res = await call;
    assert.deepEqual(res.result.structuredContent, { creators: [] });

    // A second Chrome (another window or profile) is told the bridge is busy; the first keeps working.
    const other = await connect(port, EXT);
    assert.equal((await other.next('busy')).type, 'busy');
    other.close();

    // A test build reconnecting with the saved token skips pairing.
    ws.close();
    await new Promise(r => setTimeout(r, 200)); // the bridge sees the close
    const ws2 = await connect(port, EXT);
    ws2.send({ type: 'hello', token: paired.token });
    assert.equal((await ws2.next('ready (token)')).type, 'ready');
    ws2.close();
  } finally { s.proc.kill(); }
});

test('the store SortViral connects with no code; Formats comes as instructions and a prompt', async () => {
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
