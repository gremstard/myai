// Used by the automated check: connect to the screen like a browser does,
// get a picture, then type into the window that is open there.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const { WebSocket } = createRequire('/opt/myai/server/')('ws');

const home = process.env.HOME;
const ca = readFileSync(`${home}/.local/share/myai/certs/ca.crt`);
const token = /\tmyai\t(\S+)/.exec(readFileSync(`${home}/jar`, 'utf8'))[1];
const agent = JSON.parse(readFileSync(`${home}/.config/myai/client.json`, 'utf8')).token;
const open = (cookie, origin) => new WebSocket('wss://localhost/api/screen/connect', { ca, headers: { ...(cookie && { Cookie: `myai=${cookie}` }), ...(origin && { Origin: origin }) } });
const refused = (...args) => new Promise((resolve, reject) => {
  const ws = open(...args);
  ws.on('unexpected-response', (_, res) => { resolve(res.statusCode); ws.terminate(); });
  ws.on('open', () => reject(new Error('It let us in.')));
  ws.on('error', () => {});
});
assert.equal(await refused(null, 'https://localhost'), 401, 'not signed in');
assert.equal(await refused(agent, 'https://localhost'), 401, 'the Claude password');
assert.equal(await refused(token, 'https://evil.example'), 403, 'another site');
assert.equal(await refused(token), 403, 'no origin');

const ws = open(token, 'https://localhost');
let data = Buffer.alloc(0), wake;
ws.on('message', (d) => { data = Buffer.concat([data, d]); wake?.(); });
ws.on('close', (code, why) => { if (code !== 1005) { console.error('Closed', code, String(why)); process.exit(1); } });
setTimeout(() => { console.error('Timed out'); process.exit(1); }, 20_000).unref();
const read = async (n) => {
  while (data.length < n) await new Promise((r) => { wake = r; });
  const out = data.subarray(0, n);
  data = data.subarray(n);
  return out;
};
const version = String(await read(12));
assert.match(version, /^RFB 003\.008/);
ws.send(version);
const types = await read((await read(1))[0]);
assert.ok(types.includes(1));
ws.send(Buffer.from([1]));
assert.equal((await read(4)).readUInt32BE(), 0);
ws.send(Buffer.from([1]));
const init = await read(24);
const width = init.readUInt16BE(0), height = init.readUInt16BE(2), depth = init[4] / 8;
assert.deepEqual([width, height], [800, 600]);
await read(init.readUInt32BE(20));

ws.send(Buffer.from([2, 0, 0, 1, 0, 0, 0, 0])); // plain pixels only
ws.send(Buffer.from([3, 0, 0, 0, 0, 0, width >> 8, width & 255, height >> 8, height & 255]));
const head = await read(4);
assert.equal(head[0], 0);
const colours = new Set();
for (let i = head.readUInt16BE(2); i > 0; i -= 1) {
  const rect = await read(12);
  assert.equal(rect.readInt32BE(8), 0);
  const pixels = await read(rect.readUInt16BE(4) * rect.readUInt16BE(6) * depth);
  for (let p = 0; p < pixels.length; p += depth) colours.add(pixels.readUInt32LE(p) & 0xffffff);
}
assert.ok(colours.size > 1, 'the picture is not blank');

ws.send(Buffer.from([5, 0, 0, 60, 0, 60])); // point at the window
await new Promise((r) => { setTimeout(r, 300); });
for (const key of [...'hello pc'].map((c) => c.charCodeAt(0)).concat(0xff0d)) {
  for (const down of [1, 0]) { const m = Buffer.from([4, down, 0, 0, 0, 0, 0, 0]); m.writeUInt32BE(key, 4); ws.send(m); }
}
await new Promise((r) => { setTimeout(r, 1500); });
ws.close();
console.log(`Saw a ${width}x${height} screen with ${colours.size} colours, and typed on it.`);
