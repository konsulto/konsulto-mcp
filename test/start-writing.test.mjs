import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BIN, TOKEN, api, home } from './helpers.mjs';

const FINDING = '6b335ca6058844713ccf3989';

async function ask(answer, args) {
  const h = home();
  const server = await api((call) => (call.url.includes('/agent/writing') ? answer : [200, {}]));
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN], env: { ...h.env, KONSULTO_TOKEN: TOKEN, KONSULTO_ENDPOINT: server.url }, cwd: h.dir }));
  try {
    const said = await client.callTool({ name: 'konsulto_start_writing', arguments: { findingId: FINDING, ...args } });
    return { said, text: said.content[0].text, calls: server.seen.filter((c) => c.url.includes('/agent/writing')) };
  } finally {
    await client.close();
    server.close();
  }
}

test('says which section it writes', async () => {
  const { text, calls } = await ask([200, { held: true, section: 'impact', seconds: 90 }], { section: ' Impact ' });
  assert.deepEqual([calls[0].method, calls[0].url, calls[0].body], ['POST', `/findings/${FINDING}/agent/writing`, { section: 'impact' }]);
  assert.match(text, /"held": ?true/);
});

test('gives it back', async () => {
  const { calls } = await ask([204, undefined], { done: true });
  assert.equal(calls[0].method, 'DELETE');
});

test('a refusal says who is writing there', async () => {
  const { said, text } = await ask([409, { message: 'Dana is writing in "Impact" right now.' }], { section: 'impact' });
  assert.ok(said.isError);
  assert.match(text, /Dana is writing/);
});

test('a Konsulto that does not know it yet does not stop the agent, and a missing finding does', async () => {
  const older = await ask([404, { message: `Cannot POST /findings/${FINDING}/agent/writing` }], { section: 'impact' });
  assert.ok(!older.said.isError);
  assert.match(older.text, /"held": ?false/);
  const gone = await ask([404, { message: 'Finding not found' }], { section: 'impact' });
  assert.ok(gone.said.isError);
});
