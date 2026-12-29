import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BIN, TOKEN, api, home } from './helpers.mjs';

const ID = '6b335ca6058844713ccf3989';
const PICTURE = '6b335ca6058844713ccf3990';
const AUDIT = '6b335ca6058844713ccf3991';
const STATUSES = [
  { key: 'closed', semantic: 'resolved', order: 4 },
  { key: 'open', semantic: 'active', order: 1 },
  { key: 'old', semantic: 'mitigated', order: 0, archived: true },
  { key: 'mitigated', semantic: 'mitigated', order: 3 },
];
const first = { trigger: 'retest', round: 1, outcome: 'not_fixed', reason: 'Still there', from: 'high', to: 'high', at: '2026-12-01' };

/** A Konsulto with one finding; `keeps: false` is one that drops the round. */
async function konsulto({ finding = {}, keeps = true, picture = [200, {}], scopes } = {}, work) {
  const h = home();
  const f = { _id: ID, auditId: AUDIT, title: 'XSS', severity: 'high', status: 'open', statusSemantic: 'active', severityHistory: [], ...finding };
  const server = await api(({ method, url, body }) => {
    if (url === '/finding-statuses') return [200, STATUSES];
    if (url.startsWith(`/audits/${AUDIT}/scopes`)) return [200, scopes];
    if (url === `/findings/${ID}/evidence`) return picture;
    if (url === `/findings/${ID}` && method === 'PUT') {
      const round = f.severityHistory.length + 1;
      if (keeps) f.severityHistory = [...f.severityHistory, { trigger: 'retest', round, outcome: body.retestOutcome }];
      return [200, f];
    }
    if (url === `/findings/${ID}`) return [200, f];
    return undefined;
  });
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN], env: { ...h.env, KONSULTO_TOKEN: TOKEN, KONSULTO_ENDPOINT: server.url }, cwd: h.dir }));
  const call = async (name, args) => {
    const said = await client.callTool({ name: `konsulto_${name}`, arguments: args });
    const text = said.content[0].text;
    return { error: said.isError ? text : undefined, data: said.isError ? undefined : JSON.parse(text) };
  };
  try {
    await work({ retest: (args) => call('record_retest', { findingId: ID, seen: 'Encoded now', ...args }), call, writes: () => server.seen.filter((c) => c.method !== 'GET') });
  } finally {
    await client.close();
    server.close();
  }
}

test('shows what it will record, and writes nothing', () =>
  konsulto({ finding: { severityHistory: [first] } }, async ({ retest, writes }) => {
    const { data } = await retest({ result: 'fixed' });
    assert.deepEqual([data.recorded, data.round, data.status], [false, 2, { from: 'open', to: 'closed' }]);
    assert.equal(data.earlierRounds[0].seen, 'Still there');
    assert.equal(writes().length, 0);
  }));

test('records the round after a yes, once', () =>
  konsulto({}, async ({ retest, writes }) => {
    const { data } = await retest({ result: 'fixed', confirmRound: 1 });
    assert.equal(data.recorded, true);
    assert.deepEqual(writes().map((c) => c.body), [{ retestOutcome: 'fixed', severityChangeReason: 'Encoded now', status: 'closed' }]);
    const again = await retest({ result: 'fixed', confirmRound: 1 });
    assert.match(again.error, /Nothing was recorded: the next round of this finding is 2/);
    assert.equal(writes().length, 1);
  }));

test('partly fixed mitigates and keeps what remains; not fixed opens again what was closed', async () => {
  await konsulto({}, async ({ retest, writes }) => {
    await retest({ result: 'partially_fixed', severityLeft: 'low', confirmRound: 1 });
    assert.deepEqual(writes()[0].body, { retestOutcome: 'partially_fixed', severityChangeReason: 'Encoded now', status: 'mitigated', severity: 'low' });
  });
  await konsulto({ finding: { status: 'closed', statusSemantic: 'resolved' } }, async ({ retest }) => {
    assert.equal((await retest({ result: 'not_fixed' })).data.status.to, 'open');
  });
  await konsulto({ finding: { status: 'accepted', statusSemantic: 'accepted' } }, async ({ retest }) => {
    assert.equal((await retest({ result: 'not_fixed' })).data.status.to, 'accepted');
    assert.match((await retest({ result: 'fixed', severityLeft: 'low' })).error, /only for partially_fixed/);
  });
});

test('a picture that fails does not hide that the round is recorded', () =>
  konsulto({ picture: [409, { message: 'Dana is writing there' }] }, async ({ retest }) => {
    const { data } = await retest({ result: 'fixed', confirmRound: 1, evidence: [{ evidenceId: PICTURE }] });
    assert.deepEqual([data.recorded, data.imagesAdded], [true, 0]);
    assert.match(data.imagesFailed[0].reason, /Dana is writing/);
    assert.match(data.note, /do not record it again/);
  }));

test('a Konsulto that does not keep the round is not reported as a success', () =>
  konsulto({ keeps: false }, async ({ retest }) => {
    assert.match((await retest({ result: 'fixed', confirmRound: 1 })).error, /did not keep the retest round/);
  }));

test('a finding is read with its retests, and a scope with its names', () =>
  konsulto(
    { finding: { severityHistory: [{ trigger: 'manual', from: 'low', to: 'high' }, { ...first, byAgent: true }] }, scopes: { data: [{ _id: PICTURE, label: 'Web', assets: ['app.test'], exclusions: ['/admin'] }], pagination: { total: 101 } } },
    async ({ call }) => {
      const { finding } = (await call('get_finding', { findingId: ID })).data;
      assert.deepEqual(finding.retests, [{ round: 1, result: 'not_fixed', seen: 'Still there', at: '2026-12-01', byAgent: true }]);
      const scope = (await call('list_scope', { audit: AUDIT })).data;
      assert.deepEqual(scope.scopes[0], { id: PICTURE, name: 'Web', assets: ['app.test'], exclusions: ['/admin'] });
      assert.match(scope.incomplete, /1 of 101/);
    },
  ));
