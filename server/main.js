import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createApp } from './app.js';
import { dataDir } from './paths.js';

const certs = join(dataDir, 'certs');
const secure = process.env.MYAI_INSECURE !== '1';
const port = Number(process.env.MYAI_PORT || 443);
const httpPort = Number(process.env.MYAI_HTTP_PORT || 80);
const name = process.env.MYAI_NAME || 'myai.local';

if (secure && !existsSync(join(certs, 'server.crt'))) {
  console.error(`No certificate in ${certs}. Run install.sh first.`);
  process.exit(1);
}

const tls = secure ? { key: readFileSync(join(certs, 'server.key')), cert: readFileSync(join(certs, 'server.crt')) } : undefined;
// Websites shown from this PC each get one of these. The installer opens them in the firewall.
const first = Number(process.env.MYAI_SITE_PORT || 8401);
const app = createApp({ dataDir, query, secure, tls, workspace: process.env.MYAI_WORKSPACE, sitePorts: Array.from({ length: 8 }, (_, i) => first + i), ownPorts: [port, httpPort] });
if (!app.auth.hasPassword('user')) console.warn('No password is set. Run: myai set-password user');

const servers = [];
if (secure) {
  servers.push(https.createServer(tls, app.handler).on('upgrade', app.upgrade).listen(port));
  // Plain HTTP only redirects, and hands out the public certificate.
  servers.push(http.createServer((req, res) => {
    if (req.url === '/ca.crt') {
      res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="myai-ca.crt"' });
      return res.end(readFileSync(join(certs, 'ca.crt')));
    }
    res.writeHead(307, { Location: `https://${name}${port === 443 ? '' : `:${port}`}/` });
    res.end();
  }).listen(httpPort));
} else {
  // For development only: this computer only, no encryption.
  servers.push(http.createServer(app.handler).on('upgrade', app.upgrade).listen(port, '127.0.0.1'));
}
for (const server of servers) {
  server.requestTimeout = 0; // Big uploads can take longer than the 5 minute default.
  server.on('error', (err) => { console.error(err.message); process.exit(1); });
}
console.log(`MyAI is running at ${secure ? `https://${name}` : 'http://localhost'}${port === (secure ? 443 : 80) ? '' : `:${port}`}`);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    app.close();
    for (const server of servers) server.close();
    setTimeout(() => process.exit(0), 500);
  });
}
