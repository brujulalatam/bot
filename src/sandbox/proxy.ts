import { createServer } from 'node:http';
import { connect } from 'node:net';

/**
 * The sandbox's only way out: HTTPS tunnels to the package registries in `SANDBOX_ALLOWED_HOSTS` and
 * nothing else, so the code of a pull request cannot reach the server's other services or send what it
 * reads to a host of its choice.
 */
const PORT = Number(process.env.SANDBOX_PROXY_PORT ?? 3128);
const ALLOWED = new Set(
  (process.env.SANDBOX_ALLOWED_HOSTS || 'registry.npmjs.org,binaries.prisma.sh')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean),
);

const server = createServer((_request, response) => response.writeHead(403).end('only HTTPS tunnels to the allowed hosts\n'));

server.on('connect', (request, client, head) => {
  client.on('error', () => client.destroy());
  const [host = '', port = ''] = (request.url ?? '').toLowerCase().split(':');
  if (port !== '443' || !ALLOWED.has(host)) {
    console.log(`refused ${JSON.stringify(request.url)}`);
    client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  const upstream = connect(443, host, () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on('error', () => client.destroy());
  client.on('close', () => upstream.destroy());
});

server.listen(PORT, () => console.log(`sandbox proxy on port ${PORT}, allowing ${[...ALLOWED].join(', ')}`));
process.on('SIGTERM', () => process.exit(0));
