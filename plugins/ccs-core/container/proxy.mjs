// The runner's only way out. It sits on a network with no route elsewhere; this forwards to listed hosts only.
import http from 'node:http';
import net from 'node:net';
import { isMain } from '../bin/lib/proc.mjs';

const allowed = (process.env.CCS_ALLOW_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const ok = host => allowed.some(a => (a.startsWith('*.') ? host.endsWith(a.slice(1)) : host === a));
const denied = new Set();
const deny = what => { denied.add(what); console.log(`denied ${what}`); };

const server = http.createServer((req, res) => { // plain http
  if (req.url === '/_ccs/denied') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([...denied].slice(0, 50))); return; }
  let url; try { url = new URL(req.url); } catch { res.writeHead(400).end(); return; }
  if (!ok(url.hostname.toLowerCase()) || (url.port || '80') !== '80') { deny(url.host); res.writeHead(403).end('host not allowed\n'); return; }
  const out = http.request(url, { method: req.method, headers: req.headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  out.on('error', () => res.writeHead(502).end()); req.pipe(out);
});
// The server name in a TLS ClientHello: null when there is none, undefined while more bytes are needed.
export function serverName(b) {
  if (b.length < 5) return undefined;
  if (b[0] !== 22) return null;
  const end = 5 + b.readUInt16BE(3);
  if (b.length < end) return undefined;
  try {
    let p = 5 + 4 + 2 + 32;                       // record, handshake header, version, random
    p += 1 + b[p];                                 // session id
    p += 2 + b.readUInt16BE(p);                    // cipher suites
    p += 1 + b[p];                                 // compression
    const stop = p + 2 + b.readUInt16BE(p); p += 2;
    while (p + 4 <= stop) {
      const type = b.readUInt16BE(p), len = b.readUInt16BE(p + 2); p += 4;
      if (type === 0) return b.toString('latin1', p + 5, p + 5 + b.readUInt16BE(p + 3));
      p += len;
    }
  } catch { /* malformed, or split over records */ }
  return null;
}

server.on('connect', (req, client, head) => { // https
  const [host, port] = req.url.split(':');
  client.on('error', () => {});
  if (!ok(host.toLowerCase()) || port !== '443') { deny(req.url); client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
  // The CONNECT line is only a claim. Shared CDNs serve whatever name TLS asks for, so check that name before dialling.
  let buf = head;
  const read = chunk => {
    buf = Buffer.concat([buf, chunk]);
    const name = serverName(buf);
    if (name === undefined && buf.length < 65536) return;
    client.removeListener('data', read); client.pause();
    if (name?.toLowerCase() !== host.toLowerCase()) { deny(`${req.url} (TLS asked for ${name || 'no name'})`); client.destroy(); return; }
    const up = net.connect(443, host, () => { up.write(buf); up.pipe(client); client.pipe(up); });
    up.on('error', () => client.destroy()); client.on('close', () => up.destroy());
  };
  client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  client.on('data', read);
  if (head.length) read(Buffer.alloc(0));
});
if (isMain(import.meta.url)) server.listen(Number(process.env.CCS_PROXY_PORT || 3128));
