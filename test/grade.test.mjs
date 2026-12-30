// Impact and likelihood give the severity: an agent cannot store another one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BIN, TOKEN, api, home } from './helpers.mjs';

const ID = '6b335ca6058844713ccf3989';
const AUDIT = '6b335ca6058844713ccf3991';

async function konsulto(work) {
  const h = home();
  const server = await api(({ method, body }) => (method === 'GET' ? undefined : [200, { _id: ID, auditId: AUDIT, title: 'Self XSS', status: 'open', ...body }]));
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN], env: { ...h.env, KONSULTO_TOKEN: TOKEN, KONSULTO_ENDPOINT: server.url }, cwd: h.dir }));
  const call = async (name, args) => {
    const said = await client.callTool({ name: `konsulto_${name}`, arguments: args });
    const text = said.content[0].text;
    return said.isError ? { error: text } : { data: JSON.parse(text) };
  };
  const writes = () => server.seen.filter((c) => c.method !== 'GET');
  try {
    await work({ compose: (args) => call('compose_finding', { audit: AUDIT, title: 'Self XSS', sections: { description: 'x' }, ...args }), update: (patch) => call('update_finding', { findingId: ID, patch }), writes });
  } finally {
    await client.close();
    server.close();
  }
}

test('low + low as "low" is refused, with what it is and what low takes', () =>
  konsulto(async ({ compose, update, writes }) => {
    const wrong = { severity: 'low', impactLevel: 'low', likelihood: 'low' };
    for (const { error } of [await compose(wrong), await update(wrong)]) {
      assert.match(error, /impactLevel low \+ likelihood low is informative, not low/);
      assert.match(error, /low is impactLevel low \+ likelihood medium, or impactLevel medium \+ likelihood low/);
    }
    assert.equal(writes().length, 0);
  }));

test('the severity is worked out from the two', () =>
  konsulto(async ({ compose, update, writes }) => {
    const { data } = await compose({ impactLevel: 'high', likelihood: 'medium' });
    assert.deepEqual([data.finding.severity, data.finding.impactLevel, data.finding.likelihood], ['high', 'high', 'medium']);
    await update({ impactLevel: 'low', likelihood: 'low', title: 'New' });
    assert.equal(writes()[0].body.severity, 'high');
    assert.deepEqual(writes()[1].body, { title: 'New', severity: 'informative', impactLevel: 'low', likelihood: 'low' });
  }));

test('a severity or one of the two is not enough, and a template is', () =>
  konsulto(async ({ compose, update, writes }) => {
    assert.match((await update({ severity: 'critical' })).error, /critical is impactLevel high \+ likelihood high/);
    assert.match((await update({ likelihood: 'low' })).error, /together/);
    assert.match((await compose({})).error, /Pass impactLevel and likelihood/);
    assert.equal(writes().length, 0);
    assert.ok((await compose({ templateId: ID })).data);
    assert.ok((await update({ title: 'Only the name' })).data);
    assert.deepEqual(writes()[1].body, { title: 'Only the name' });
  }));
