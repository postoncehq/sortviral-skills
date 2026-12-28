// A minimal WebSocket server (RFC 6455) for one local client: the SortViral extension's service worker.
// Text frames only, no extensions. Kept dependency-free so `npx sortviral-mcp` installs nothing else.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// Only Chrome extensions may connect: a web page's Origin is http(s)://…, so a site can't reach the bridge.
export const allowedOrigin = origin => /^chrome-extension:\/\/[a-p]{32}$/.test(String(origin || ''));

export function encodeFrame(text, opcode = 0x1) {
  const data = Buffer.from(text);
  const len = data.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len])
    : len < 65536 ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 255])
      : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(len)); return b; })()]);
  return Buffer.concat([head, data]);
}

// Parses as many complete frames as `buf` holds. Returns { frames: [{ opcode, fin, payload }], rest }.
export function decodeFrames(buf) {
  const frames = [];
  let off = 0;
  while (buf.length - off >= 2) {
    const b0 = buf[off], b1 = buf[off + 1];
    let len = b1 & 127, pos = off + 2;
    if (len === 126) { if (buf.length - pos < 2) break; len = buf.readUInt16BE(pos); pos += 2; }
    else if (len === 127) { if (buf.length - pos < 8) break; len = Number(buf.readBigUInt64BE(pos)); pos += 8; }
    const masked = !!(b1 & 128);
    if (masked) { if (buf.length - pos < 4) break; }
    const mask = masked ? buf.subarray(pos, pos + 4) : null;
    if (masked) pos += 4;
    if (buf.length - pos < len) break;
    const payload = Buffer.from(buf.subarray(pos, pos + len));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    frames.push({ fin: !!(b0 & 128), opcode: b0 & 15, payload });
    off = pos + len;
  }
  return { frames, rest: buf.subarray(off) };
}

// Starts listening on 127.0.0.1:port. onClient(conn) gets { send(obj), close(), on('message'|'close', fn) }.
export function listen(port, onClient) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => { res.writeHead(426, { 'content-type': 'text/plain' }); res.end('SortViral MCP bridge. Connect from the SortViral extension.\n'); });
    server.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      if (!key || !allowedOrigin(req.headers.origin) || req.headers.upgrade?.toLowerCase() !== 'websocket') {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const accept = createHash('sha1').update(key + GUID).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.setNoDelay(true);
      const handlers = { message: [], close: [] };
      let buf = Buffer.alloc(0), parts = [], closed = false;
      const conn = {
        origin: req.headers.origin, agent: req.headers['user-agent'],
        send(obj) { if (!closed) socket.write(encodeFrame(JSON.stringify(obj))); },
        close() { if (closed) return; closed = true; try { socket.write(encodeFrame('', 0x8)); } catch { /* gone */ } socket.end(); },
        on(ev, fn) { handlers[ev].push(fn); }
      };
      const gone = () => { if (closed === 'done') return; closed = 'done'; handlers.close.forEach(fn => fn()); };
      socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        const { frames, rest } = decodeFrames(buf);
        buf = Buffer.from(rest);
        for (const f of frames) {
          if (f.opcode === 0x8) { conn.close(); return gone(); }
          if (f.opcode === 0x9) { socket.write(encodeFrame(f.payload.toString(), 0xA)); continue; }
          if (f.opcode === 0xA) continue;
          parts.push(f.payload);
          if (!f.fin) continue;
          const text = Buffer.concat(parts).toString('utf8'); parts = [];
          let msg; try { msg = JSON.parse(text); } catch { continue; }
          handlers.message.forEach(fn => fn(msg));
        }
      });
      // Upgraded sockets are half-open in Node: without this, a client that drops (Chrome stopping the extension's
      // service worker) is never noticed and the bridge keeps a dead connection.
      socket.on('end', () => { try { socket.end(); } catch { /* gone */ } gone(); });
      socket.on('close', gone);
      socket.on('error', gone);
      onClient(conn);
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server); });
  });
}
