import test from 'node:test'; import assert from 'node:assert/strict';
import { createApi } from '../lib/api.mjs'; import { HttpError } from '../lib/auth.mjs'; import { createFetcher } from '../lib/fetcher.mjs';
import { runWorker } from '../lib/worker.mjs'; import { site, testDb } from './helpers.mjs';

const db = await testDb(); const kicks = [];
const handle = createApi({ db, kick: async (n) => { kicks.push(n); }, authenticate: async (req, q) => { const { rows } = await q('select email, role from app_users where email=$1', [req.headers.get('x-user')]); if (!rows[0]) throw new HttpError(403, 'no'); return rows[0]; } });
const call = async (user, path, body) => { const r = await handle(new Request(`http://x/api/${path}`, { method: body ? 'POST' : 'GET', headers: { 'x-user': `${user}@example.test` }, body: body && JSON.stringify(body) })); const t = await r.text(); return { status: r.status, data: r.headers.get('content-type').includes('json') ? JSON.parse(t) : t }; };
const page = (b) => `<html><head><title>x</title></head><body>${b}<p>${'Some text about our work. '.repeat(12)}</p></body></html>`;

test('whole journey', async (t) => {
  const good = await site({ '/': page('<a href="/support/donate">Donate</a> Registered charity 1000001'), '/support/donate': page('<p>Account name: Alpha Care</p><p>Sort code: <b>20-03-53</b></p><p>Account number: 90845388</p><a href="https://www.justgiving.com/alphacare">JG</a>') });
  const link = await site({ '/': page('<a href="/donate">Donate</a> charity 1000002'), '/donate': page('<form><input name="amount"></form>') });
  const blocked = await site({ '/': { status: 403 } });
  const shy = await site({ '/robots.txt': 'User-agent: *\nDisallow: /', '/': page('Sort code 20-03-53 account number 90845388') });
  const empty = await site({ '/': '<body><div id=root></div><script src=a.js></script></body>' });
  t.after(() => [good, link, blocked, shy, empty].forEach((s) => s.close()));
  const names = ['Alpha Care', 'Beta Help', 'Gamma Aid', 'Delta Club', 'Epsilon Arts', 'Zeta Music', '=HYPERLINK("x")', 'Removed Relief'];
  const rows = [['KYC', 'Charity', 'Charity #', 'Payout Method', 'Transactions', 'P/O Currency', 'P/O Transfer', '', '', ''], ...names.map((n, i) => ['No', n, String(1000001 + i), 'Not Set', '1', 'GBP', String(100 - i), '', '', '']), ['No', 'GS Test 9', 'AAAA', '', '1', 'GBP', '1', '', '', '']];
  assert.equal((await call('viewer', 'runs', { rows })).status, 403);
  const { data: { id } } = await call('checker', 'runs', { file_name: 'a.csv', rows });
  assert.equal((await call('checker', 'runs', { file_name: 'b.csv', rows })).status, 409);
  const sites = [good.url, link.url, blocked.url, shy.url, empty.url, null, null, null];
  const entries = names.map((n, i) => ({ number: String(1000001 + i), suffix: 0, name: i === 6 ? 'Totally Different' : n, other_names: [], registered: i !== 7, website: sites[i], income: 100 }));
  assert.equal((await call('admin', 'register/CCEW/import', { entries })).data.kept, 8);
  assert.equal((await call('checker', `runs/${id}/search`, { limit: 100 })).data.queued, 6);
  assert.deepEqual(kicks, ['crawl-background']);
  assert.equal(await runWorker(db, { get: createFetcher({ allowPrivate: true, gapMs: 0 }), search: null, concurrency: 3 }), 6);
  const list = (await call('checker', `runs/${id}/payees`)).data.rows, by = Object.fromEntries(list.map((r) => [r.name, r]));
  assert.deepEqual(names.slice(0, 6).map((n) => by[n].outcome), ['bank_details', 'own_site_link', 'site_blocked', 'site_blocked', 'site_needs_browser', 'no_website']);
  assert.equal(by['=HYPERLINK("x")'].stage, 'register_problem'); assert.equal(by['Removed Relief'].match, 'removed'); assert.equal(by['GS Test 9'].stage, 'left_out');
  assert.equal(by['Alpha Care'].account_number, '••••5388');
  const { data: d } = await call('checker', `payees/${by['Alpha Care'].id}`), bank = d.findings.find((f) => f.kind === 'bank');
  assert.equal(bank.confidence, 95); assert.equal(d.findings.length, 2);
  assert.equal((await call('viewer', `payees/${by['Alpha Care'].id}`)).data.findings[0].evidence, '');
  // the controls
  const F = `findings/${bank.id}`;
  assert.match((await call('approver', `${F}/approve`, {})).data.error, /first person/);
  assert.match((await call('checker', `${F}/check`, { note: 'x' })).data.error, /Confirmation of Payee/);
  await call('approver', `${F}/check`, { cop: 'match', confirmed: true, note: 'Rang the office' });
  assert.match((await call('approver', `${F}/approve`, {})).data.error, /different person/);
  await call('checker', `${F}/check`, { cop: 'no_match', confirmed: true, note: 'n' }); assert.match((await call('approver', `${F}/approve`, {})).data.error, /did not match/);
  await call('checker', `${F}/check`, { cop: 'match', confirmed: false, note: 'n' }); assert.match((await call('approver', `${F}/approve`, {})).data.error, /confirmed with the charity/);
  await call('checker', `${F}/check`, { cop: 'match', confirmed: true, note: 'Rang the office' });
  assert.equal((await call('checker', `${F}/approve`, {})).status, 403); assert.equal((await call('approver', `${F}/approve`, {})).status, 200);
  assert.equal((await call('approver', `runs/${id}/export/pay`)).data.trim().split('\r\n').length, 1, 'nothing is payable before KYC');
  await call('checker', `payees/${by['Alpha Care'].id}/kyc`, { note: 'ref 1' });
  assert.match((await call('approver', `runs/${id}/export/pay`)).data, /Alpha Care,1000001,100\.00,GBP,Bank transfer,20-03-53,90845388/);
  assert.match((await call('checker', `runs/${id}/export/all`)).data, /"'=HYPERLINK/);
  // links stay off until compliance agrees
  const lf = (await call('checker', `payees/${by['Beta Help'].id}`)).data.findings[0];
  await call('checker', `findings/${lf.id}/check`, { confirmed: true, note: 'ok' }); assert.match((await call('approver', `findings/${lf.id}/approve`, {})).data.error, /switched off/);
  await call('admin', 'settings', { key: 'allow_link_payments', value: true }); assert.equal((await call('approver', `findings/${lf.id}/approve`, {})).status, 200);
  // a repeat search keeps decisions
  await call('checker', `payees/${by['Alpha Care'].id}/search-again`, {}); await runWorker(db, { get: createFetcher({ allowPrivate: true, gapMs: 0 }), search: null, concurrency: 1 });
  assert.equal((await call('checker', `payees/${by['Alpha Care'].id}`)).data.findings.filter((f) => f.kind === 'bank').length, 1);
  await assert.rejects(db.q('delete from audit_log'), /cannot be changed/);
  const s = (await call('viewer', `runs/${id}`)).data.stages; assert.equal(s.reduce((a, x) => a + x.lines, 0), 9);
});

test('errors retry then stop; two workers never share a job', async () => {
  await db.q(`update payees set crawl='queued', attempts=0, next_attempt_at=null where match='matched'`);
  const seen = []; const get = async (u) => { seen.push(u); throw new Error('boom'); };
  for (let i = 0; i < 4; i++) { await Promise.all([1, 2].map(() => runWorker(db, { get, search: async () => { throw new Error('search down'); }, concurrency: 4 }))); await db.q('update payees set next_attempt_at=null'); }
  const { rows } = await db.q(`select crawl, attempts, last_error from payees where match='matched'`); assert.ok(rows.every((r) => r.crawl === 'failed' && r.attempts === 3 && r.last_error));
});
