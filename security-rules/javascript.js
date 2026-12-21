const { exec, execFile } = require('child_process');
const cp = require('child_process');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

function handler(req, res, db, el) {
  // ruleid: lyzard.js.child-process-injection
  exec('ls ' + req.query.dir);
  // ok: lyzard.js.child-process-injection
  exec('ls -la');
  // ruleid: lyzard.js.spawn-with-shell
  cp.spawn('git', [req.body.ref], { shell: true });
  // ok: lyzard.js.spawn-with-shell
  cp.spawn('git', ['status'], { cwd: '/tmp' });
  // ruleid: lyzard.js.dynamic-code-evaluation
  const value = eval(userCode);
  // ok: lyzard.js.dynamic-code-evaluation
  setTimeout(() => done(), 10);
  // ruleid: lyzard.js.sql-built-from-strings
  db.query("SELECT * FROM users WHERE id = '" + id + "'");
  // ruleid: lyzard.js.sql-built-from-strings
  db.query(`DELETE FROM sessions WHERE user = ${userId}`);
  // ok: lyzard.js.sql-built-from-strings
  db.query('SELECT * FROM users WHERE id = $1', [id]);
  // ok: lyzard.js.sql-built-from-strings
  cache.get('user:' + id);
  // ruleid: lyzard.js.html-injection-sink
  el.innerHTML = message;
  // ok: lyzard.js.html-injection-sink
  el.innerHTML = '<b>static</b>';
  // ruleid: lyzard.js.tls-verification-disabled
  https.request({ host: 'x', rejectUnauthorized: false });
  // ruleid: lyzard.js.cors-any-origin-with-credentials
  app.use(cors({ origin: true, credentials: true }));
  // ok: lyzard.js.cors-any-origin-with-credentials
  app.use(cors({ origin: 'https://app.example.com', credentials: true }));
  // ruleid: lyzard.js.jwt-unsafe-algorithm
  jwt.sign(payload, key, { algorithm: 'none' });
  // ruleid: lyzard.js.jwt-decode-as-verification
  const user = jwt.decode(token);
  // ruleid: lyzard.js.weak-cipher-or-hash
  crypto.createHash('md5');
  // ok: lyzard.js.weak-cipher-or-hash
  crypto.createHash('sha256');
  // ruleid: lyzard.js.insecure-randomness-for-secrets
  const resetToken = Math.random().toString(36).slice(2);
  // ok: lyzard.js.insecure-randomness-for-secrets
  const jitter = Math.random() * 100;
  // ruleid: lyzard.js.insecure-cookie
  res.cookie('sid', sid, { httpOnly: false });
  // ruleid: lyzard.js.unsafe-deserialization
  require('node-serialize').unserialize(req.body.data);
  // ruleid: lyzard.js.request-data-to-dangerous-sink
  res.redirect(req.query.next);
  // ok: lyzard.js.request-data-to-dangerous-sink
  res.redirect('/home');
}
