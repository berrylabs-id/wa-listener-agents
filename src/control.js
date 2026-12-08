import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { config } from './config.js';

export const CONTROL_SOCKET = join(config.dataDir, 'control.sock');
const MAX_REQUEST_BYTES = 64 * 1024;

/**
 * A Unix socket inside data/ (mode 700), so only Berry's Mac user can reach it.
 * It exists because a second Baileys connection with the same login would kick
 * this one off: sending has to go through the socket that is already open.
 * One JSON line in, one JSON line out.
 */
export function startControl(handlers) {
  if (existsSync(CONTROL_SOCKET)) unlinkSync(CONTROL_SOCKET);
  const server = createServer((conn) => {
    let buf = '';
    let done = false;
    conn.setEncoding('utf8');
    conn.on('data', async (chunk) => {
      if (done) return;
      buf += chunk;
      if (buf.length > MAX_REQUEST_BYTES) {
        done = true;
        return conn.end(JSON.stringify({ ok: false, error: 'request too large' }) + '\n');
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      done = true;
      let reply;
      try {
        const req = JSON.parse(buf.slice(0, nl));
        const handler = handlers[req.cmd];
        reply = handler ? await handler(req) : { ok: false, error: `unknown cmd: ${req.cmd}` };
      } catch (e) {
        reply = { ok: false, error: e.message };
      }
      conn.end(JSON.stringify(reply) + '\n');
    });
    conn.on('error', () => {});
  });
  server.listen(CONTROL_SOCKET, () => chmodSync(CONTROL_SOCKET, 0o600));
  return server;
}
