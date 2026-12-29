import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// KONSULTO_TEST_BIN runs the same tests on another build, such as a published one.
export const BIN = process.env.KONSULTO_TEST_BIN ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
export const TOKEN = 'kon_mcp_abcdefghijklmnopqrstuvwxyz123456';

/** An empty home, with a `claude` of its own: `installed` says whether it is there and what it was asked. */
export function home({ claude } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'konsulto-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'claude.log');
  if (claude) {
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho "$*" >> "${log}"\ncase "$*" in "mcp get"*) exit ${claude === 'has' ? 0 : 1};; "mcp add"*) exit ${claude === 'broken' ? 1 : 0};; esac\n`);
    chmodSync(join(bin, 'claude'), 0o755);
  }
  const env = { HOME: dir, PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), XDG_CONFIG_HOME: join(dir, '.config') };
  return { dir, log, env };
}

export function run(args, { env, input, onLine } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, cwd: env.HOME });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d;
      onLine?.(out, child);
    });
    child.stderr.on('data', (d) => (err += d));
    if (input !== undefined) child.stdin.end(input);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

export async function api(handler, { knows = true } = {}) {
  const seen = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const call = { method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : undefined };
    // `connect` first asks whether the server knows it, with an empty request.
    const asking = call.url === '/mcp/connect/token' && !call.body?.code;
    if (!asking) seen.push(call);
    const [status, data] = (asking && knows ? [400, {}] : handler(call)) ?? [404, { message: 'Not found' }];
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() };
}
