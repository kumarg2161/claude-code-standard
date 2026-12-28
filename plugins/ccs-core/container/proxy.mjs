// The runner's only way out. It sits on a network with no route elsewhere; this forwards to listed hosts only.
import http from 'node:http';
import net from 'node:net';

const allowed = (process.env.CCS_ALLOW_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const ok = host => allowed.some(a => (a.startsWith('*.') ? host.endsWith(a.slice(1)) : host === a));
const deny = what => console.log(`denied ${what}`);

const server = http.createServer((req, res) => { // plain http
  let url; try { url = new URL(req.url); } catch { res.writeHead(400).end(); return; }
  if (!ok(url.hostname.toLowerCase()) || (url.port || '80') !== '80') { deny(url.host); res.writeHead(403).end('host not allowed\n'); return; }
  const out = http.request(url, { method: req.method, headers: req.headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  out.on('error', () => res.writeHead(502).end()); req.pipe(out);
});
server.on('connect', (req, client, head) => { // https
  const [host, port] = req.url.split(':');
  client.on('error', () => {});
  if (!ok(host.toLowerCase()) || port !== '443') { deny(req.url); client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
  const up = net.connect(443, host, () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.write(head); up.pipe(client); client.pipe(up); });
  up.on('error', () => client.destroy()); client.on('close', () => up.destroy());
});
server.listen(Number(process.env.CCS_PROXY_PORT || 3128));
