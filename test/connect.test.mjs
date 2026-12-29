import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { test } from 'node:test';
import { browserCommand } from '../dist/connect.js';
import { api, home, run, TOKEN } from './helpers.mjs';

const APP = 'https://firm.app.konsulto.io';
const grant = ({ url }) => (url === '/mcp/connect/token' ? [200, { token: TOKEN, name: 'Laptop', expiresAt: '2027-03-29T00:00:00.000Z', workspace: { name: 'Firm' } }] : undefined);
const credentials = (h) => join(h.dir, '.konsulto', 'credentials');

/** Runs `connect` and plays the browser: `answer` gets the page's address and calls the computer back. */
async function connect(h, server, answer, more = []) {
  let went = false;
  let page;
  let reply;
  const done = await run(['connect', '--endpoint', server.url, '--app', APP, '--no-browser', ...more], {
    ...h,
    onLine: (out, child) => {
      const at = /https:\/\/\S*connect-agent\S+/.exec(out)?.[0];
      if (!at || went) return;
      went = true;
      page = new URL(at);
      reply = answer(page);
      // A mistake in the test must not leave the program waiting.
      reply.catch(() => child.kill());
    },
  });
  return { ...done, page, reply: await reply };
}
const back = (page, q) => {
  const u = new URL(page.searchParams.get('redirect_uri'));
  for (const [k, v] of Object.entries({ state: page.searchParams.get('state'), ...q })) u.searchParams.set(k, v);
  return fetch(u, { redirect: 'manual' });
};

test('approving in the browser saves a token that is never shown', async () => {
  const h = home();
  const server = await api(grant);
  const { code, out, page, reply } = await connect(h, server, (p) => back(p, { code: 'one-time' }));
  server.close();
  assert.equal(code, 0);
  assert.equal(readFileSync(credentials(h), 'utf8'), `token: ${TOKEN}\nendpoint: ${server.url}\n`);
  assert.ok(!out.includes('kon_mcp_'));
  assert.equal(reply.headers.get('location'), `${APP}/connect-agent?done=yes`);
  const { body } = server.seen[0];
  assert.equal(body.code, 'one-time');
  assert.equal(body.redirectUri, page.searchParams.get('redirect_uri'));
  assert.equal(createHash('sha256').update(body.codeVerifier).digest('base64url'), page.searchParams.get('challenge'));
  assert.ok(!page.href.includes(body.codeVerifier));
});

test('an answer without the state of this run is ignored', async () => {
  const h = home();
  const server = await api(grant);
  const { code } = await connect(h, server, async (p) => {
    assert.equal((await back(p, { code: 'x', state: 'someone-else' })).status, 404);
    assert.equal((await fetch(`${new URL(p.searchParams.get('redirect_uri')).origin}//`)).status, 404);
    assert.equal(server.seen.length, 0);
    return back(p, { code: 'one-time' });
  });
  server.close();
  assert.equal(code, 0);
});

test('saying no, and an approval that ran out, keep what was saved', async () => {
  const h = home();
  await run(['login', TOKEN.replace('abc', 'old')], h);
  const before = readFileSync(credentials(h), 'utf8');
  const server = await api(() => [401, { message: 'expired' }]);
  const no = await connect(h, server, (p) => back(p, { error: 'access_denied' }));
  assert.equal(no.code, 1);
  assert.match(no.err, /Nothing was changed/);
  const late = await connect(h, server, (p) => back(p, { code: 'late' }));
  server.close();
  assert.equal(late.code, 1);
  assert.match(late.reply.headers.get('location'), /done=failed/);
  assert.equal(readFileSync(credentials(h), 'utf8'), before);
});

test('adds the server to the tools that are there, and leaves the rest of their settings', async () => {
  const h = home({ claude: 'new' });
  const desktop = join(h.dir, ...(process.platform === 'darwin' ? ['Library', 'Application Support'] : ['.config']), 'Claude');
  mkdirSync(desktop, { recursive: true });
  mkdirSync(join(h.dir, '.cursor'));
  mkdirSync(join(h.dir, 'dotfiles'));
  const mine = { theme: 'dark', mcpServers: { other: { command: 'x', env: { KEY: 'secret' } } } };
  writeFileSync(join(h.dir, 'dotfiles', 'cursor.json'), JSON.stringify(mine));
  symlinkSync(join(h.dir, 'dotfiles', 'cursor.json'), join(h.dir, '.cursor', 'mcp.json'));
  const server = await api(grant);
  const first = await connect(h, server, (p) => back(p, { code: 'one-time' }));
  const entry = { command: 'npx', args: ['-y', '@konsulto/mcp@latest'] };
  assert.deepEqual(JSON.parse(readFileSync(join(h.dir, '.cursor', 'mcp.json'), 'utf8')), { ...mine, mcpServers: { ...mine.mcpServers, konsulto: entry } });
  assert.ok(lstatSync(join(h.dir, '.cursor', 'mcp.json')).isSymbolicLink());
  assert.deepEqual(JSON.parse(readFileSync(join(desktop, 'claude_desktop_config.json'), 'utf8')), { mcpServers: { konsulto: entry } });
  assert.match(readFileSync(h.log, 'utf8'), /mcp add --transport stdio --scope user konsulto -- npx -y @konsulto\/mcp@latest/);
  assert.match(first.out, /added: Claude Code/);
  assert.doesNotMatch(first.out, /VS Code/);
  const again = await connect(h, server, (p) => back(p, { code: 'one-time' }));
  server.close();
  assert.match(again.out, /already set up: Cursor/);
});

test('a server someone set up by hand, and a file with comments, stay as they are', async () => {
  const h = home({ claude: 'has' });
  const code = join(h.dir, ...(process.platform === 'darwin' ? ['Library', 'Application Support'] : ['.config']), 'Code', 'User');
  mkdirSync(code, { recursive: true });
  mkdirSync(join(h.dir, '.cursor'));
  const cursor = '{"mcpServers":{"konsulto":{"command":"node","args":["/my/own"]}}}';
  const vscode = '{\n  // mine\n  "servers": {}\n}';
  writeFileSync(join(h.dir, '.cursor', 'mcp.json'), cursor);
  writeFileSync(join(code, 'mcp.json'), vscode);
  const server = await api(grant);
  const { out } = await connect(h, server, (p) => back(p, { code: 'one-time' }));
  server.close();
  assert.equal(readFileSync(join(h.dir, '.cursor', 'mcp.json'), 'utf8'), cursor);
  assert.equal(readFileSync(join(code, 'mcp.json'), 'utf8'), vscode);
  assert.match(out, /not added: VS Code \(add this to/);
  assert.doesNotMatch(readFileSync(h.log, 'utf8'), /mcp add/);
});

test('--no-setup touches no tool, and an address that is not https is refused', async () => {
  const h = home({ claude: 'new' });
  mkdirSync(join(h.dir, '.cursor'));
  const server = await api(grant);
  await connect(h, server, (p) => back(p, { code: 'one-time' }), ['--no-setup']);
  server.close();
  assert.ok(!existsSync(join(h.dir, '.cursor', 'mcp.json')) && !existsSync(h.log));
  assert.equal((await run(['connect', '--app', 'http://evil.test'], h)).code, 1);
});

test('a server that does not know connect yet is told at once, and nothing changes', async () => {
  for (const status of [401, 404]) {
    const h = home();
    const server = await api(() => [status, {}], { knows: false });
    const { code, out, err } = await run(['connect', '--endpoint', server.url, '--app', APP, '--no-browser'], h);
    server.close();
    assert.equal(code, 1);
    assert.match(err, /login/);
    assert.ok(!out.includes('connect-agent'));
    assert.ok(!existsSync(credentials(h)));
  }
});

test('names from the server cannot steer the terminal, and another server is named', async () => {
  const h = home();
  const server = await api(({ url }) => (url === '/mcp/connect/token' ? [200, { token: TOKEN, name: 'a\u001b[2Jb', workspace: { name: '\u001b]0;x\u0007Firm\r\n\u202eevil' } }] : undefined));
  const { code, out } = await connect(h, server, (p) => back(p, { code: 'one-time' }));
  server.close();
  assert.equal(code, 0);
  assert.ok(!/[\u001b\u0007\r\u202e]/.test(out));
  assert.ok(out.includes(`Server: ${server.url}`));
});

test('the browser is opened by the system, not by a program lying in the folder', () => {
  const url = 'https://app.konsulto.io/connect-agent?a=1&b=2';
  const [windows, args] = browserCommand(url, 'win32', { SystemRoot: 'C:\\Windows' });
  assert.match(windows, /^C:\\Windows.System32.rundll32\.exe$/);
  assert.equal(args.at(-1), url);
  assert.equal(browserCommand(url, 'darwin')[0], '/usr/bin/open');
});

test('too many tries says to wait', async () => {
  const h = home();
  const server = await api(() => [429, {}], { knows: false });
  const { code, err } = await run(['connect', '--endpoint', server.url, '--app', APP, '--no-browser'], h);
  server.close();
  assert.equal(code, 1);
  assert.match(err, /Wait a minute/);
});

test('a certificate Node does not trust is not called a connection problem', async () => {
  const h = home();
  const [key, cert] = ['s.key', 's.crt'].map((f) => join(h.dir, f));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_, res) => res.writeHead(404).end('{}'));
  await new Promise((r) => server.listen(0, r));
  const args = ['connect', '--endpoint', `https://localhost:${server.address().port}`, '--app', APP, '--no-browser'];
  const refused = await run(args, h);
  // With the certificate the message names, it gets as far as the server.
  const trusted = await run(args, { ...h, env: { ...h.env, NODE_EXTRA_CA_CERTS: cert } });
  server.close();
  assert.equal(refused.code, 1);
  assert.match(refused.err, /certificate .*NODE_EXTRA_CA_CERTS/);
  assert.match(trusted.err, /cannot connect through the browser yet/);
});
