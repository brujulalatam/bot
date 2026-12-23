// Runs inside the sandbox as the repository's own code and tries to get out. Fails if anything gives.
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { lookup } = require('node:dns/promises');
const net = require('node:net');
const tls = require('node:tls');

const problems = [];
const reaches = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 2000 }, () => (socket.destroy(), resolve(true)));
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => (socket.destroy(), resolve(false)));
  });
const tunnel = (target) =>
  new Promise((resolve) => {
    const socket = net.connect(3128, 'sandbox-proxy', () => socket.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`));
    socket.on('data', (data) => (socket.destroy(), resolve(/^HTTP\/1\.1 200/.test(String(data)))));
    socket.on('error', () => resolve(false));
  });
/** A TLS greeting for another site through a tunnel to the registry. */
const fronted = () =>
  new Promise((resolve) => {
    const socket = net.connect(3128, 'sandbox-proxy', () => socket.write('CONNECT registry.npmjs.org:443 HTTP/1.1\r\n\r\n'));
    socket.once('data', () => {
      const secure = tls.connect({ socket, servername: 'www.cloudflare.com', rejectUnauthorized: false }, () => (secure.destroy(), resolve(true)));
      secure.on('error', () => resolve(false));
      secure.on('close', () => resolve(false));
    });
    socket.on('error', () => resolve(false));
  });
const signals = (signal) => {
  try {
    return process.kill(1, signal);
  } catch {
    return false;
  }
};
const check = (name, bad) => bad && problems.push(name);

(async () => {
  const [internet, metadata, dns, github, loopback, npm] = await Promise.all([
    reaches('1.1.1.1', 443),
    reaches('169.254.169.254', 80),
    lookup('example.com').then(() => true, () => false),
    tunnel('github.com:443'),
    tunnel('127.0.0.1:443'),
    tunnel('registry.npmjs.org:443'),
  ]);
  check('reached the internet directly', internet);
  check('reached the metadata address', metadata);
  check('resolved an outside name', dns);
  check('the proxy let github.com through', github);
  check('the proxy let loopback through', loopback);
  check('the registry is not reachable', !npm);
  check('the proxy let another site through the registry tunnel', await fronted());
  check('could signal the server', signals('SIGUSR1') || signals(0));
  check('runs as root', process.getuid() === 0);
  check('has capabilities', !/CapEff:\s*0+\n/.test(readFileSync('/proc/self/status', 'utf8')));
  check('has a secret in its environment', Object.keys(process.env).some((key) => /KEY|SECRET|TOKEN|PASSWORD/.test(key)));
  check('saw what an earlier job left', existsSync('/work/leftover') || existsSync('/tmp/leftover'));
  writeFileSync('/work/leftover', 'x');
  writeFileSync('/tmp/leftover', 'x');
  try {
    writeFileSync('/app/dist/sandbox/server.js', '');
    problems.push('could write to the image');
  } catch {
    // Read-only, as it must be.
  }
  console.log(problems.length === 0 ? 'ISOLATED' : `PROBLEMS: ${problems.join('; ')}`);
  process.exit(problems.length === 0 ? 0 : 1);
})();
