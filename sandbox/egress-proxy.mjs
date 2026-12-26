// forge egress proxy: the only way out of a sandbox network.
// Allows HTTPS CONNECT to host:port pairs in ALLOW, nothing else. Resolves the
// host itself and refuses addresses in BLOCK (private, loopback, link-local /
// cloud metadata, ...) plus internal IPv6, so DNS tricks can't reach them.
// Logs every decision as one JSON line tagged with the ticket and stage.
import http from 'node:http';
import net from 'node:net';
import { Resolver } from 'node:dns/promises';

// Resolve with public DNS directly. Docker's embedded DNS stops forwarding once a
// container is attached to an internal network, and a fixed resolver also means
// the sandbox can't influence what the proxy resolves.
const resolver = new Resolver({ timeout: 3000, tries: 2 });
resolver.setServers((process.env.DNS ?? '1.1.1.1,8.8.8.8').split(','));

const ALLOW = new Set((process.env.ALLOW ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
const TAGS = { ticket: process.env.TICKET ?? '-', stage: process.env.STAGE ?? '-' };
const log = (o) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...TAGS, ...o }));

const toInt = (ip) => ip.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
const BLOCK = (process.env.BLOCK ?? '').split(',').filter(Boolean).map((c) => {
  const [base, bits] = c.split('/');
  const mask = Number(bits) === 0 ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0;
  return { net: toInt(base) & mask, mask };
});
if (BLOCK.length === 0) { console.error('BLOCK is empty; refusing to start'); process.exit(1); }
function v4Blocked(ip) {
  const n = toInt(ip);
  return BLOCK.some((b) => ((n & b.mask) >>> 0) === b.net);
}
export function isBlockedAddress(ip) {
  if (net.isIPv4(ip)) return v4Blocked(ip);
  const x = ip.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
  if (mapped) return v4Blocked(mapped[1]);
  return x === '::' || x === '::1' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe8') || x.startsWith('fe9') ||
    x.startsWith('fea') || x.startsWith('feb') || x.startsWith('ff');
}

const deny = (sock, target, reason) => {
  log({ decision: 'deny', target, reason });
  sock.end('HTTP/1.1 403 Forbidden\r\nX-Forge-Policy: ' + reason + '\r\n\r\n');
};

// Only CONNECT tunnels are allowed; any other proxied request (plain HTTP, or a
// client that sends "GET https://..." to the proxy) is refused.
const server = http.createServer((req, res) => {
  log({ decision: 'deny', target: req.url, reason: 'not-a-connect-tunnel' });
  res.writeHead(403, { 'X-Forge-Policy': 'not-a-connect-tunnel' });
  res.end('forge egress policy: only HTTPS to allowlisted hosts\n');
});

server.on('connect', async (req, sock, head) => {
  sock.on('error', () => {});
  const target = String(req.url ?? '').toLowerCase();
  const i = target.lastIndexOf(':');
  const host = target.slice(0, i).replace(/^\[|\]$/g, '');
  const port = Number(target.slice(i + 1));
  if (!host || !Number.isInteger(port)) return deny(sock, target, 'bad-target');
  if (!ALLOW.has(`${host}:${port}`)) return deny(sock, target, 'not-allowlisted');
  let addrs;
  if (net.isIP(host)) addrs = [host];
  else { try { addrs = await resolver.resolve4(host); } catch { return deny(sock, target, 'dns-failed'); } }
  const ok = addrs.filter((a) => !isBlockedAddress(a));
  if (ok.length === 0) return deny(sock, target, 'resolves-to-internal-address');
  let up = 0, down = 0;
  const upstream = net.connect(port, ok[0], () => {
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(sock);
    sock.pipe(upstream);
  });
  upstream.on('data', (d) => (down += d.length));
  sock.on('data', (d) => (up += d.length));
  upstream.on('error', () => sock.destroy());
  upstream.on('close', () => { log({ decision: 'allow', target, ip: ok[0], bytesUp: up, bytesDown: down }); sock.destroy(); });
});

server.listen(3128, () => log({ event: 'listening', allow: [...ALLOW] }));
