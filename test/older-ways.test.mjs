// What people already have on their computers must go on working: a token saved
// with `login`, in any of its forms, or in the environment, and an AI tool that
// runs the package with no arguments.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { api, BIN, home, run, TOKEN } from './helpers.mjs';

const saved = (h) => readFileSync(join(h.dir, '.konsulto', 'credentials'), 'utf8');
const me = ({ url }) => (url === '/users/profile' ? [200, { username: 'dana', tenantFeatures: { mcp: { enabled: true } }, resolvedPermissions: ['mcp:use'] }] : undefined);

test('login with the token in the command', async () => {
  const h = home();
  const { code } = await run(['login', TOKEN, '--endpoint', 'https://firm.api.konsulto.io'], h);
  assert.equal(code, 0);
  assert.equal(saved(h), `token: ${TOKEN}\nendpoint: https://firm.api.konsulto.io\n`);
  assert.equal(statSync(join(h.dir, '.konsulto', 'credentials')).mode & 0o777, 0o600);
  assert.equal(statSync(join(h.dir, '.konsulto')).mode & 0o777, 0o700);
});

test('login with the token on stdin, and the default address left out', async () => {
  const h = home();
  const { code } = await run(['login', '--endpoint', 'https://api.konsulto.io'], { ...h, input: `${TOKEN}\n` });
  assert.equal(code, 0);
  assert.equal(saved(h), `token: ${TOKEN}\n`);
});

test('login does not replace a saved token without --force', async () => {
  const h = home();
  await run(['login', TOKEN], h);
  const other = TOKEN.replace('abc', 'xyz');
  assert.equal((await run(['login', other], h)).code, 1);
  assert.match(saved(h), new RegExp(TOKEN));
  assert.equal((await run(['login', other, '--force'], h)).code, 0);
  assert.match(saved(h), new RegExp(other));
});

test('login refuses a key of the firm and an address that is not https', async () => {
  const h = home();
  assert.equal((await run(['login', 'kon_live_abcdefghijklmnop'], h)).code, 1);
  assert.equal((await run(['login', TOKEN, '--endpoint', 'http://evil.test'], h)).code, 1);
});

for (const [name, prepare] of [
  [
    'a saved file',
    (h, url) => {
      mkdirSync(join(h.dir, '.konsulto'), { mode: 0o700 });
      writeFileSync(join(h.dir, '.konsulto', 'credentials'), `token: ${TOKEN}\nendpoint: ${url}\n`, { mode: 0o600 });
      return h.env;
    },
  ],
  ['the environment', (h, url) => ({ ...h.env, KONSULTO_TOKEN: TOKEN, KONSULTO_ENDPOINT: url })],
]) {
  test(`an AI tool that runs the package with no arguments, token from ${name}`, async () => {
    const h = home();
    const server = await api(me);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN], env: prepare(h, server.url), cwd: h.dir }));
    try {
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === 'konsulto_compose_finding'));
      const said = await client.callTool({ name: 'konsulto_whoami', arguments: {} });
      assert.ok(!said.isError, JSON.stringify(said));
      assert.equal(server.seen[0].auth, `Bearer ${TOKEN}`);
    } finally {
      await client.close();
      server.close();
    }
  });
}

test('doctor and whoami with a saved token', async () => {
  const h = home();
  const server = await api(me);
  await run(['login', TOKEN, '--endpoint', server.url], h);
  const doctor = await run(['doctor'], h);
  assert.equal(doctor.code, 0, doctor.err);
  assert.match((await run(['whoami'], h)).out, /dana/);
  server.close();
});
