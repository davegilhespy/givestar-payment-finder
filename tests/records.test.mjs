import test from 'node:test'; import assert from 'node:assert/strict'; import { strToU8, zipSync } from 'fflate';
import { createApi } from '../lib/api.mjs'; import { HttpError } from '../lib/auth.mjs'; import { readPayment, readStatement } from '../lib/records.mjs';
import { loadCcew } from '../lib/register.mjs'; import { braveLookup } from '../lib/search.mjs'; import { nameKey } from '../lib/names.mjs'; import { runWorker } from '../lib/worker.mjs'; import { testDb } from './helpers.mjs';

const HEAD = ['Statement ID', 'Statement Type', 'Charity Name', 'Created', 'Status', 'Charity Ref', 'GiveStar Ref', 'Payout Currency', 'Transfer Amount', 'Payout Method'];
let n = 0; const line = (name, a, b, x = {}) => [x.id || `INV${++n}`, 'Donation Payout', name, x.at || '2026-12-14 10:23', x.status || 'Created', a, b, x.cur || 'GBP', '99.71', x.method || 'Not Set'];
const LIST = ['KYC', 'Charity', 'Charity #', 'Payout Method', 'Transactions', 'P/O Currency', 'P/O Transfer'];
const setup = async () => {
  const db = await testDb(), kicks = [];
  const handle = createApi({ db, kick: async (k) => { kicks.push(k); }, authenticate: async (req, q) => { const { rows } = await q('select email, role from app_users where email=$1', [req.headers.get('x-user')]); if (!rows[0]) throw new HttpError(403, 'no'); return rows[0]; } });
  const call = async (user, path, body) => { const r = await handle(new Request(`http://x/api/${path}`, { method: body ? 'POST' : 'GET', headers: { 'x-user': `${user}@example.test` }, body: body && JSON.stringify(body) })); return { status: r.status, data: r.headers.get('content-type').includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) }; };
  const list = async (name, rows, extra = {}) => (await call('checker', 'runs', { file_name: name, rows: [LIST, ...rows.map(([c, num, amt = '50']) => ['No', c, num, 'Not Set', '1', 'GBP', amt])], ...extra })).data.id;
  const reg = (entries) => call('admin', 'register/CCEW/import', { entries: entries.map((e) => ({ suffix: 0, other_names: [], registered: true, website: null, income: 50000, ...e })) });
  const payee = async (id, name) => (await call('checker', `runs/${id}/payees?find=${encodeURIComponent(name)}`)).data.rows[0];
  const rec = async (name) => (await call('checker', `charities?find=${encodeURIComponent(name)}`)).data.rows[0];
  return { db, kicks, call, list, reg, payee, rec };
};

test('how a payment reference is read', () => {
  const r = (ref, ours, x = {}) => readPayment({ ref, ours, currency: 'GBP', method: 'Not Set', status: 'Created', ...x });
  assert.equal(r('GS-NOV2026-660', 'GS-NOV2026-660').read_as, 'bank'); assert.equal(r('\tGS-NOV2026-637', 'paid via website').read_as, 'website');
  assert.equal(r('STMT-NOV2026--437', 'GS-NOV2026--437').read_as, 'bank'); assert.equal(r('STMT-NOB-Dec 26-36', 'GS/NOB-Dec 26-36').read_as, 'bank');
  assert.deepEqual(r('A', 'paid via website (x2)'), { read_as: 'website', parts: 2 }); assert.equal(r('A', 'paid via website site (x 2)').parts, 2);
  assert.equal(r('A', 'paid via website (CRY)').read_as, 'review'); assert.equal(r('GS-1', 'GS-2').read_as, 'review'); assert.equal(r('', '').read_as, 'review');
  assert.equal(r('A', 'A', { currency: 'USD' }).read_as, 'not_uk'); assert.equal(r('A', 'A', { method: 'GoodStack' }).read_as, 'not_uk'); assert.equal(r('A', 'A', { status: 'Returned' }).read_as, 'review');
  assert.throws(() => readStatement([['Charity', 'Charity #'], ['A', '1']]), /does not look like a statement/);
  assert.equal(nameKey('The Friends Of The Milestone School'), nameKey('Friends of Milestone School')); assert.notEqual(nameKey('The Wilder Foundation'), nameKey('The Wilder Foundation CIC'));
});

test('two months: verified charities are not searched again and keep their details', async () => {
  const { db, kicks, call, list, reg, payee, rec } = await setup();
  const all = [['Alpha Care', '1000001'], ['Beta Help', '1000002'], ['Gamma Aid', '1000003'], ['Delta Club', '1000004'], ['Big One', '1000005', '9000']];
  const nov = await list('nov.csv', all, { auto_search_max: 2000 });
  assert.deepEqual(kicks, ['register-background']);
  const sites = { 1000001: 'https://a.test/', 1000002: 'https://b.test/', 1000003: 'https://c.test/', 1000004: 'https://d.test/' };
  await reg(all.map(([name, number]) => ({ number, name, website: sites[number] || null })));
  assert.equal((await payee(nov, 'Big One')).stage, 'not_searched', 'over the limit, so left for a person'); assert.equal((await payee(nov, 'Alpha Care')).stage, 'searching');
  const reads = []; const pg = (b) => ({ type: 'text/html', status: 200, sha256: 'x', body: Buffer.from(`<body>${b}<p>${'Words about us. '.repeat(20)}`) });
  const pages = { 'a.test': '<p>Account name: Alpha Care</p><p>Sort code 20-03-53</p><p>Account number 90845388</p>', 'b.test': '<a href="https://www.justgiving.com/betahelp">Give</a>', 'c.test': '<a href="https://www.justgiving.com/gamma">JG</a><a href="https://gamma.enthuse.com/donate">Enthuse</a>', 'd.test': '' };
  const get = async (u) => { reads.push(u); return { url: u, ...pg(pages[new URL(u).hostname] || '') }; };
  assert.equal(await runWorker(db, { get, search: null, concurrency: 1 }), 4);

  // The bank details on Alpha's site were never checked, so a bank payment must not turn them into stored details.
  const soon = new Date(Date.now() + 3600_000).toISOString().slice(0, 16).replace('T', ' ');
  const st = [HEAD, line('Alpha Care', 'STMT-NOV2026--1', 'GS-NOV2026--1', { at: soon }), line('Beta Help', 'GS-2', 'paid via website', { at: soon }), line('The Gamma Aid Ltd', 'GS-3', 'paid via website (x2)', { at: soon }), line('Never Listed Trust', 'GS-4', 'GS-4', { at: soon }), line('Carli Fund', 'GS-5', 'paid via website (CRY)', { at: soon }), line('US Body', 'GS-6', 'GS-6', { cur: 'USD', at: soon })];
  const up = await call('checker', 'statements', { file_name: 's.csv', rows: st }); assert.equal(up.status, 201);
  assert.equal((await rec('Alpha')).flag, 'verified_needs_details'); assert.equal((await rec('Beta')).flag, 'verified'); assert.equal((await rec('Beta')).link_url, 'https://www.justgiving.com/betahelp');
  assert.equal((await rec('Gamma')).flag, 'verified_needs_details', 'two pages on file, so it cannot know which was used'); assert.equal((await rec('Delta')).flag, 'not_verified');
  assert.equal((await rec('Never Listed')).number, null); assert.equal(await rec('Carli'), undefined); assert.equal(await rec('US Body'), undefined);
  // The same file again changes nothing.
  await call('checker', 'statements', { file_name: 's.csv', rows: st }); assert.equal((await rec('Beta')).times_paid, 1);
  const sum = (await call('viewer', `statements/${up.data.id}`)).data; assert.equal(sum.counts.reduce((a, c) => a + c.lines, 0), 6); assert.equal(sum.review.length, 1);

  // Bank details take two people. A page takes one.
  const A = (await rec('Alpha')).id, d = (await call('checker', `charities/${A}`)).data;
  await call('checker', `charities/${A}/route`, { finding_id: d.options[0].id, note: 'Same as our bank payee list' });
  assert.equal((await rec('Alpha')).flag, 'verified_needs_details', 'one person is not enough');
  const r1 = (await call('checker', `charities/${A}`)).data.routes[0].id;
  assert.equal((await call('checker', `routes/${r1}/approve`, {})).status, 403); assert.equal((await call('approver', `routes/${r1}/approve`, {})).status, 200); assert.equal((await rec('Alpha')).flag, 'verified');
  const G = (await rec('Gamma')).id;
  assert.equal((await call('checker', `charities/${G}/route`, { link_url: 'http://gamma.enthuse.com/donate', note: 'x' })).status, 400); assert.equal((await call('checker', `charities/${G}/route`, { link_url: 'javascript:alert(1)', note: 'x' })).status, 400);
  assert.equal((await call('checker', `charities/${G}/route`, { link_url: 'https://gamma.enthuse.com/donate', note: 'Card receipt' })).status, 200); assert.equal((await rec('Gamma')).provider, 'Enthuse');
  await call('approver', `charities/${A}/route`, { kind: 'bank', sort_code: '11-22-33', account_number: '12345679', account_name: 'Alpha', note: 'new bank' });
  const own = (await call('approver', `charities/${A}`)).data.routes.find((r) => r.status === 'proposed'); assert.match((await call('approver', `routes/${own.id}/approve`, {})).data.error, /different person/);
  assert.equal((await rec('Alpha')).account_number, '••••5388', 'the old details stay in use until the new ones are approved');

  // December
  reads.length = 0;
  const dec = await list('dec.csv', [...all.slice(0, 4), ['Never Listed Trust', '1000009'], ['New Here', '1000010']], { auto_search_max: 2000 });
  await reg([...all, ['Never Listed Trust', '1000009'], ['New Here', '1000010']].map(([name, number]) => ({ number, name, registered: number !== '1000003', website: sites[number] || null })));
  assert.equal((await payee(dec, 'Alpha')).stage, 'verified'); assert.equal((await payee(dec, 'Alpha')).account_number, '••••5388'); assert.equal((await payee(dec, 'Beta')).stage, 'verified');
  assert.equal((await payee(dec, 'Gamma')).stage, 'register_problem', 'removed from the register, so the flag does not let it through');
  assert.equal((await rec('Never Listed')).number, '1000009', 'the record took its number from the list'); assert.equal((await payee(dec, 'Never Listed')).stage, 'searching');
  assert.equal((await payee(dec, 'Delta')).stage, 'nothing_usable', 'last month\'s result is reused');
  assert.equal(await runWorker(db, { get, search: null, concurrency: 1 }), 2, 'only the two never searched'); assert.equal(reads.filter((u) => /a\.test|b\.test|c\.test|d\.test/.test(u)).length, 0);
  assert.equal((await call('checker', `runs/${dec}/search`, { limit: 100 })).data.queued, 0);
  const book = (await call('checker', `runs/${dec}/export/workbook`)).data; assert.equal(book.subarray(0, 2).toString(), 'PK');
  const s = (await call('viewer', `runs/${dec}`)).data.stages; assert.equal(s.reduce((a, x) => a + x.lines, 0), 6);

  // A returned payment removes the flag, and the tool does not put the same page back.
  const B = (await rec('Beta')).id; assert.equal((await call('checker', `charities/${B}/unverify`, {})).status, 400); await call('checker', `charities/${B}/unverify`, { note: 'Payment returned' });
  assert.equal((await rec('Beta')).flag, 'not_verified');
  const later = new Date(Date.now() + 7200_000).toISOString().slice(0, 16).replace('T', ' ');
  await call('checker', 'statements', { file_name: 't.csv', rows: [HEAD, line('Beta Help', 'GS-9', 'paid via website', { at: later })] }); assert.equal((await rec('Beta')).flag, 'verified_needs_details');

  // A person settles the line it could not read.
  const L = sum.review[0].statement_id; assert.equal((await call('checker', `statement-lines/${L}/settle`, { read_as: 'website', number: 'abc', note: 'x' })).status, 409);
  await call('checker', `statement-lines/${L}/settle`, { read_as: 'website', number: '1000020', note: 'Paid to CRY for Carli Fund' }); assert.equal((await rec('Carli')).number, '1000020');
  assert.equal((await call('viewer', `charities/${A}/route`, { note: 'x' })).status, 403);
  await assert.rejects(db.q(`update charity_routes set approved_by=added_by where kind='bank' and status='active'`), /check/);
});

test('when the statement has charity numbers they are used', async () => {
  const { call, list, rec, db } = await setup(); await list('a.csv', [['Same Name', '1000001'], ['Same Name', '1000002']]);
  const H = [...HEAD, 'Charity Number'];
  const r = await call('checker', 'statements', { file_name: 's.csv', rows: [HEAD, line('Same Name', 'A', 'A')] }); assert.match((await call('viewer', `statements/${r.data.id}`)).data.review[0].reason, /More than one charity/);
  await call('checker', 'statements', { file_name: 't.csv', rows: [H, [...line('Same Name', 'B', 'B'), '1000002'], [...line('Renamed Since', 'C', 'paid via website'), '1000001']] });
  const { rows } = await db.q('select number, bank_verified_at is not null as bank, web_verified_at is not null as web from charities order by number');
  assert.deepEqual(rows, [{ number: '1000001', bank: false, web: true }, { number: '1000002', bank: true, web: false }]);
  await call('checker', 'statements', { file_name: 'u.csv', rows: [HEAD, line('Renamed Since', 'D', 'D')] }); assert.equal((await rec('1000001')).times_paid, 2, 'the new name is remembered');
});

test('the register gives numbers to name-only records and shows insolvency', async () => {
  const { db, call, list, payee, rec } = await setup();
  await call('checker', 'statements', { file_name: 's.csv', rows: [HEAD, line('Known As This', 'A', 'A'), line('Twin Trust', 'B', 'B'), line('Joined Up', 'C', 'C')] });
  const id = await list('a.csv', [['Sinking Fund', '1000001'], ['Joined Up Charity Group', '1000004']]);
  const row = (number, name, x = {}) => ({ registered_charity_number: number, linked_charity_number: 0, charity_name: name, charity_registration_status: 'Registered', charity_in_administration: false, charity_insolvent: false, latest_income: 1e6, ...x });
  const main = [row(1000001, 'SINKING FUND', { charity_in_administration: true }), row(1000002, 'FORMAL NAME'), row(1000003, 'TWIN TRUST'), row(1000005, 'TWIN TRUST'), row(1000004, 'JOINED UP CHARITY GROUP'), ...Array.from({ length: 1000 }, (_, i) => row(2000000 + i, `F${i}`))];
  const others = [{ registered_charity_number: 1000002, linked_charity_number: 0, charity_name: 'Known As This' }, { registered_charity_number: 1000004, linked_charity_number: 0, charity_name: 'JOINED UP' }];
  await loadCcew(db, { open: async (f) => [zipSync({ 'x.json': strToU8(JSON.stringify(f === 'charity' ? main : others)) })] });
  assert.equal((await rec('Known As This')).number, '1000002'); assert.equal((await rec('Twin')).number, null, 'two charities have that name');
  assert.equal(await rec('1000004').then((r) => r.flag), 'verified_needs_details'); assert.equal((await db.q(`select count(*)::int as n from charities where 'joinedup'=any(name_keys)`)).rows[0].n, 1, 'the two records became one');
  const p = await payee(id, 'Sinking'); assert.equal(p.match, 'insolvent'); assert.equal(p.stage, 'register_problem');
});

test('web lookups keep only pages on the site or showing the charity number', async () => {
  const l = braveLookup('k', async (_, q) => (q.startsWith('site:') ? [{ url: 'https://www.a.org.uk/contact' }, { url: 'https://evil.test/a' }] : [
    { url: 'https://www.justgiving.com/charity/a', title: 'A', description: 'Charity Registration No. <b>1000001</b>' }, { url: 'https://www.justgiving.com/page/bob', title: 'Bob', description: 'RCN 1000001' }, { url: 'https://www.justgiving.com/charity/z', title: 'Z', description: 'RCN 1000009' }]));
  assert.deepEqual(await l.bankPages('a.org.uk'), ['https://www.a.org.uk/contact']); assert.deepEqual((await l.platforms({ name: 'A', number: '1000001' })).map((x) => x.link_url), ['https://www.justgiving.com/charity/a']);
});

test('details already held can be imported, and a second person approves the file', async () => {
  const { call, list, rec, db } = await setup(); await list('a.csv', [['Alpha Care', '1000001'], ['Beta Help', '1000002'], ['Gamma Aid', '1000003'], ['Delta Club', '1000004']]);
  await call('checker', 'statements', { file_name: 's.csv', rows: [HEAD, line('Alpha Care', 'A', 'A'), line('Beta Help', 'B', 'paid via website'), line('Name Only', 'C', 'C')] });
  assert.match((await call('checker', 'details/needed')).data.toString(), /Alpha Care,1000001,Bank transfer/);
  const rows = [['Charity Name', 'Charity Number', 'Account Name', 'Sort Code', 'Account Number', 'Payment page'], ['Alpha Care', '1000001', 'Alpha', '08-92-99', '01234567', ''], ['Beta Help', '', '', '', '', 'https://www.justgiving.com/betahelp'], ['Name Only', '', 'NO', '20-00-00', '1234567', ''],
    ['Nobody', '', 'x', '20-00-00', '12345679', ''], ['Gamma Aid', '1000004', 'x', '20-00-00', '12345679', ''], ['Gamma Aid', '1999999', 'x', '20-00-00', '12345679', '']];
  const o = (await call('approver', 'details', { file_name: 'payees.csv', rows })).data;
  assert.deepEqual([o.bank, o.pages], [1, 1]); assert.match(o.problems[0].why, /leading zero/); assert.match(o.problems[1].why, /No stored record/); assert.match(o.problems[2].why, /different charities/); assert.match(o.problems[3].why, /different charities/);
  assert.equal((await rec('Alpha')).flag, 'verified_needs_details'); assert.equal((await rec('Beta')).flag, 'verified');
  assert.match((await call('approver', `details/${o.batch}/approve`, {})).data.error, /different person/); assert.equal((await rec('Alpha')).flag, 'verified_needs_details');
  assert.equal((await call('admin', `details/${o.batch}/approve`, {})).data.approved, 1); assert.equal((await rec('Alpha')).flag, 'verified');
  assert.equal((await rec('Delta')).flag, 'not_verified', 'stored details alone do not verify a charity');
  assert.equal((await call('checker', 'details', { file_name: 'payees.csv', rows: rows.slice(0, 3) })).data.same, 2);
  assert.equal((await db.q(`select account_number from charity_routes where kind='bank' and status='active' order by 1`)).rows[0].account_number, '01234567');
});

test('KYC = Yes lines are on our own system and are ignored throughout', async () => {
  const { db, kicks, call, reg, rec } = await setup(); const L = (k, c, num, a = '50') => [k, c, num, 'Not Set', '1', 'GBP', a];
  await call('checker', 'statements', { file_name: 'old.csv', rows: [HEAD, line('Own Two', 'O', 'O'), line('Out There', 'P', 'P')] }); assert.equal((await rec('Out There')).flag, 'paid_not_listed');
  const { data: { id } } = await call('checker', 'runs', { file_name: 'a.csv', auto_search_max: 2000, rows: [LIST, L('Yes', 'Own One', '1000001', '900'), L('yes', 'Own Two', '1000002', '-5'), L('Y', 'Own CIC', '12345678'), L('No', 'Ours To Find', '1000003'), L('', 'Blank Kyc', '1000004'), L('No', 'Out There', '1000005')] });
  await reg(['1000001', '1000002', '1000003', '1000004', '1000005'].map((number) => ({ number, name: { 1000001: 'Own One', 1000002: 'Own Two', 1000003: 'Ours To Find', 1000004: 'Blank Kyc', 1000005: 'Out There' }[number] })));
  const s = Object.fromEntries((await call('viewer', `runs/${id}`)).data.stages.map((x) => [x.stage, x])); assert.equal(s.own_system.lines, 3); assert.equal(Object.values(s).reduce((a, x) => a + x.lines, 0), 6);
  assert.equal((await db.q(`select count(*)::int as n from payees where intake='own_system' and crawl<>'not_queued'`)).rows[0].n, 0); assert.equal(s.searching.lines, 3);
  await call('checker', 'statements', { file_name: 's.csv', rows: [HEAD, line('Own One', 'A', 'A'), line('Own CIC', 'B', 'B'), line('Ours To Find', 'C', 'C'), line('Stranger', 'D', 'D')] });
  assert.deepEqual([(await rec('Own One')).flag, (await rec('Own Two')).flag, (await rec('Own CIC')).flag, (await rec('Ours To Find')).flag, (await rec('Stranger')).flag, (await rec('Out There')).flag], ['own_system', 'own_system', 'own_system', 'verified_needs_details', 'paid_not_listed', 'verified_needs_details']);
  const need = (await call('checker', 'details/needed')).data.toString(); assert.ok(need.includes('Ours To Find') && !/Own|Stranger/.test(need));
  const all = (await call('checker', `runs/${id}/export/all`)).data.toString(); assert.ok(all.includes('Ours To Find') && !all.includes('Own One'));
  await call('checker', 'runs', { file_name: 'b.csv', rows: [LIST, L('No', 'Own One', '1000001')] }); assert.equal((await rec('Own One')).flag, 'verified_needs_details', 'if it leaves our system it comes back into the tool');
});
