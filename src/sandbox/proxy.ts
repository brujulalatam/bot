import { createServer } from 'node:http';
import { connect } from 'node:net';
import { requestedHost } from '@/sandbox/tls';

/**
 * The sandbox's only way out: HTTPS tunnels to the package registries in `SANDBOX_ALLOWED_HOSTS` and
 * nothing else, so the code of a pull request cannot reach the server's other services or send what it
 * reads to a host of its choice. The host is checked twice: in the tunnel request, and in the TLS greeting,
 * which a shared CDN would otherwise use to reach another site behind the same address.
 */
const PORT = Number(process.env.SANDBOX_PROXY_PORT ?? 3128);
const ALLOWED = new Set(
  (process.env.SANDBOX_ALLOWED_HOSTS || 'registry.npmjs.org,binaries.prisma.sh')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean),
);

/** How long a client may take to send its TLS greeting (at most one 16 KB record). */
const GREETING_MS = 10_000;

const server = createServer((_request, response) => response.writeHead(403).end('only HTTPS tunnels to the allowed hosts\n'));

server.on('connect', (request, client, head) => {
  client.on('error', () => client.destroy());
  const [host = '', port = ''] = (request.url ?? '').toLowerCase().split(':');
  if (port !== '443' || !ALLOWED.has(host)) {
    console.log(`refused ${JSON.stringify(request.url)}`);
    client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  let greeting = head;
  const timer = setTimeout(() => client.destroy(), GREETING_MS);
  client.on('close', () => clearTimeout(timer));
  const open = (): void => {
    const upstream = connect(443, host, () => {
      upstream.write(greeting);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
  };
  const read = (chunk: Buffer): void => {
    greeting = Buffer.concat([greeting, chunk]);
    const asked = requestedHost(greeting);
    if (asked === 'incomplete') return;
    client.off('data', read);
    client.pause();
    clearTimeout(timer);
    if (asked === host) return open();
    console.log(`refused a tunnel to ${host} that asked for ${JSON.stringify(asked)}`);
    client.destroy();
  };
  client.on('data', read);
  client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
});

server.listen(PORT, () => console.log(`sandbox proxy on port ${PORT}, allowing ${[...ALLOWED].join(', ')}`));
process.on('SIGTERM', () => process.exit(0));
