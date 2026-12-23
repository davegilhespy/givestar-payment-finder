import { explain, tidyAddress, tidyCertificate } from '../lib/db.mjs';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import test from 'node:test'; import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { findBankDetails, readHtml, hasCharityNumber, tooComplex } from '../lib/extract.mjs';
import { readNumber, intake } from '../lib/intake.mjs';
import { similarity } from '../lib/names.mjs';
import { createFetcher, isPublic, parseRobots, robotsAllow } from '../lib/fetcher.mjs';
import { streamZipJson } from '../lib/register.mjs';
import { checkClaims } from '../lib/auth.mjs';

const pair = (t) => findBankDetails(t).map((b) => `${b.sort_code}/${b.account_number}`);
test('reads the layouts real charities use', () => {
  const bhf = findBankDetails('Account Name: Barclays BHF West No 4 Account\nAccount Number: 90845388\nSort Code: 20-03-53\nplease note, we cannot accept Gifts in Wills');
  assert.equal(bhf[0].sort_code, '200353'); assert.equal(bhf[0].account_name, 'Barclays BHF West No 4 Account');
  assert.deepEqual(pair('Account number: 50507393\nSort code: 20 57 30'), ['205730/50507393']);
  assert.equal(findBankDetails('Name of organisation: The Royal National Institute for Deaf People\nAccount number: 01796505\nSort code: 30-00-02')[0].account_name, 'The Royal National Institute for Deaf People');
  assert.deepEqual(pair('Sort code 400516 A/C No. 3101 7691'), ['400516/31017691']);
  assert.deepEqual(pair('England\nAccount number: 10824968\nSort code: 20-03-53\nVAT Reg No: 626921824\nScotland\nAccount number: 00833080\nSort code: 80-09-15'), ['200353/10824968', '800915/00833080']);
  assert.deepEqual(pair('IBAN GB29 NWBK 6016 1331 9268 19'), ['601613/31926819']);
});
test('ignores blank forms, phone numbers, dates and examples', () => {
  assert.deepEqual(pair('Bank or Building Society\naccount number\n\nBranch sort code\n\nSignature:\nDate: 01/02/2026 Tel 01604 611860'), []);
  assert.deepEqual(pair('Call 0207 1234 5678 by 12-10-26. Charity number 12345678'), []);
  assert.deepEqual(pair('Sort code: 12-34-56 Account number: 12345678'), []);
  assert.deepEqual(pair('Sort code 20-00-00' + ' filler'.repeat(60) + ' account number 55779911'), []);
});
test('reads numbers from every regulator', () => {
  const f = (s) => { const r = readNumber(s); return [r.body, r.number, r.suffix]; };
  assert.deepEqual(f('SCO17036'), ['OSCR', 'SC017036', 0]); assert.deepEqual(f('NI108253'), ['CCNI', '108253', 0]);
  assert.deepEqual(f(' 1160316-16'), ['CCEW', '1160316', 16]); assert.deepEqual(f('20084363'), ['irish_charity', '20084363', 0]);
  assert.equal(f('1115439 + 1082798')[0], 'unknown'); assert.equal(f('000000')[0], 'unknown'); assert.equal(f('102274')[0], 'CCNI');
});
test('names', () => {
  assert.ok(similarity("Alzheimer's Society", 'ALZHEIMERS SOCIETY') === 1); assert.ok(similarity('Multiple Sclerosis Society', 'MULTIPLE SCLEROSIS SOCIETY') === 1);
  assert.ok(similarity('Palestine Aid', 'The Larne Community Trust') < 0.6); assert.ok(similarity('Barclays BHF West No 4 Account', 'British Heart Foundation') < 0.6);
});
test('payment links are sorted into own site and third party', () => {
  const r = readHtml(`<title>Donate</title><a href="https://www.justgiving.com/acme">JustGiving</a><a href="https://www.justgiving.com/fundraising/jo">Jo</a><a href="https://donate.stripe.com/abc">Card</a><a href="https://www.paypal.com/uk/home">x</a><a href="https://www.paypal.com/donate/?hosted_button_id=A1">PayPal</a><form><input name="amount"></form>`, 'https://acme.org.uk/donate');
  assert.deepEqual(r.payments.map((p) => `${p.kind}:${p.provider}${p.individual ? ':person' : ''}`), ['third_party:JustGiving', 'third_party:JustGiving:person', 'own_link:Stripe', 'third_party:PayPal', 'own_link:Own website form']);
});
test('charity number on page', () => { assert.ok(hasCharityNumber('Registered Charity No. 1139257 (England)', '1139257')); assert.ok(hasCharityNumber('charity SCO38731', 'SC038731')); assert.ok(!hasCharityNumber('Tel 011392571', '1139257')); });
test('internal addresses are refused', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1', '::1', '::ffff:10.0.0.1', 'fd00::1']) assert.ok(!isPublic(ip), ip);
  assert.ok(isPublic('1.1.1.1'));
  const get = createFetcher({ gapMs: 0 });
  await assert.rejects(get('http://169.254.169.254/latest'), /not allowed/); await assert.rejects(get('http://localhost/'), /EBLOCKED/); await assert.rejects(get('http://2130706433/'), /not allowed/);
});
test('robots rules', () => { const r = parseRobots('User-agent: *\nDisallow: /private\nAllow: /private/ok\n\nUser-agent: BadBot\nDisallow: /'); assert.ok(robotsAllow(r, '/donate')); assert.ok(!robotsAllow(r, '/private/x')); assert.ok(robotsAllow(r, '/private/ok')); });
test('register file streams, even with awkward text', async () => {
  const objs = Array.from({ length: 3000 }, (_, i) => ({ n: i, t: 'He said "}{" \\ \n café ' + i }));
  const z = zipSync({ 'a.json': strToU8('\uFEFF' + JSON.stringify(objs)) }), out = [];
  await streamZipJson((async function* () { for (let i = 0; i < z.length; i += 777) yield z.subarray(i, i + 777); })(), (o) => out.push(o));
  assert.deepEqual(out, objs);
});
test('two-factor and 24-hour limit', () => {
  const now = 1e9; assert.doesNotThrow(() => checkClaims({ aal: 'aal2', amr: [{ timestamp: now - 60 }] }, now));
  assert.throws(() => checkClaims({ aal: 'aal1', amr: [{ timestamp: now }] }, now), /Two-factor/); assert.throws(() => checkClaims({ aal: 'aal2', amr: [{ timestamp: now - 90000 }, { timestamp: now }] }, now), /ended/);
});
test('a plain two-column file works', () => { const l = intake([['Charity name', 'Charity number'], ['A', '1139257']]); assert.equal(l[0].intake, 'ready'); });
test('hostile pages are refused and the worst allowed page is still quick', () => {
  assert.ok(tooComplex('<div>'.repeat(5000))); assert.ok(tooComplex('<b></b>'.repeat(40000)));
  const t = Date.now(); for (const h of ['<div>'.repeat(790) + 'x', '<div>a</div>'.repeat(29000), '<p>'.repeat(59000)]) { assert.ok(!tooComplex(h)); readHtml(h, 'https://a.org.uk/'); }
  assert.ok(Date.now() - t < 15000, `${Date.now() - t}ms`);
});

test('the authenticator step is on unless REQUIRE_MFA is exactly no', () => {
  const now = 1e9, one = { aal: 'aal1', amr: [{ timestamp: now - 60 }] };
  try {
    for (const v of ['', 'yes', 'false', 'nope']) { process.env.REQUIRE_MFA = v; assert.throws(() => checkClaims(one, now), /Two-factor/); }
    process.env.REQUIRE_MFA = ' No '; assert.doesNotThrow(() => checkClaims(one, now));
    assert.throws(() => checkClaims({ aal: 'aal1', amr: [{ timestamp: now - 90000 }] }, now), /ended/);
  } finally { delete process.env.REQUIRE_MFA; }
});

test('a badly pasted certificate is repaired and setting errors never show the password', () => {
  const good = execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', '/dev/null', '-days', '2', '-subj', '/CN=t'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  for (const v of [good, good.replace(/\n/g, ' '), good.replace(/\n/g, ''), good.replace(/\n/g, '\\n'), good.replace(/\n/g, '\r\n'), `"${good}"`, good + good]) assert.doesNotThrow(() => tls.createSecureContext({ ca: tidyCertificate(v) }));
  assert.equal(tidyCertificate(good.replace(/\n/g, ' ')).trim(), good.trim());
  for (const v of ['', 'x', good.replace(/-----.*?-----/g, ''), good.slice(0, 500)]) assert.throws(() => tidyCertificate(v), /DATABASE_CA/);
  const at = (p, h = 'aws-0-eu-west-1.pooler.supabase.com:6543') => `postgresql://postgres.abc:${p}@${h}/postgres`;
  assert.equal(tidyAddress(` "${at('s3cret')}?sslmode=require" `), at('s3cret'));
  for (const v of [at('s3c#ret'), at('s3c/ret'), at('s3c%ret'), at('[s3cret]'), at('[YOUR-PASSWORD]'), at('s3cret', 'db.abc.supabase.co:5432'), 'https://abc.supabase.co', '']) assert.throws(() => tidyAddress(v), (e) => /DATABASE_URL/.test(explain(e)) && !/s3c/.test(JSON.stringify(e, Object.getOwnPropertyNames(e))));
  assert.match(explain({ code: '28P01' }), /password/); assert.match(explain({ code: '42P01' }), /schema\.sql/); assert.equal(explain(new Error('other')), null);
});
