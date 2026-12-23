import { explain } from './db.mjs';
import { createHash } from 'node:crypto';
import { HttpError } from './auth.mjs';
import { classifyLink } from './extract.mjs';
import { intake } from './intake.mjs';
import { importDetails, importStatement, linkRun, resolveLine } from './records.mjs';
import { rematch, saveEntries } from './register.mjs';
import { workWaiting } from './worker.mjs';
import { workbook } from './workbook.mjs';

// Every payee is in exactly one stage, so the stages always add up to the file total.
export const STAGE = `case
  when p.intake in ('test_row','marked_do_not_use','nothing_to_pay') then 'left_out'
  when p.intake = 'own_system' then 'own_system'
  when p.intake in ('number_invalid','not_on_uk_charity_register') then 'number_problem'
  when p.match = 'not_checked' then 'waiting_for_register'
  when p.match in ('name_mismatch','not_found','removed','insolvent') then 'register_problem'
  when (select cs.flag from charity_status cs where cs.id=p.charity_id) = 'verified' then 'verified'
  when exists (select 1 from findings f where f.payee_id=p.id and f.status='approved') then case when p.kyc_done then 'ready_to_pay' else 'approved_needs_kyc' end
  when exists (select 1 from findings f where f.payee_id=p.id and f.status='checked') then 'waiting_for_approval'
  when p.crawl in ('queued','running') then 'searching'
  when (select cs.flag from charity_status cs where cs.id=p.charity_id) = 'verified_needs_details' then 'verified_needs_details'
  when p.crawl = 'not_queued' then 'not_searched'
  when p.crawl = 'failed' then 'search_failed'
  when exists (select 1 from findings f where f.payee_id=p.id and f.status='candidate' and f.kind='bank') then 'bank_details_found'
  when exists (select 1 from findings f where f.payee_id=p.id and f.status='candidate' and f.kind='own_link') then 'own_site_link_found'
  when exists (select 1 from findings f where f.payee_id=p.id and f.status='candidate') then 'third_party_link_found'
  else 'nothing_usable' end`;

const LEVEL = { viewer: 0, checker: 1, approver: 2, admin: 3 };
const need = (user, role) => { if (LEVEL[user.role] < LEVEL[role]) throw new HttpError(403, `This needs the ${role} role.`); };
const uuid = (s) => { if (!/^[0-9a-f-]{36}$/i.test(s || '')) throw new HttpError(404, 'Not found'); return s; };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const mask = (f) => f && ({ ...f, sort_code: f.sort_code && `${f.sort_code.slice(0, 2)}-••-••`, account_number: f.account_number && `••••${f.account_number.slice(4)}` });
// Stops a charity name such as =HYPERLINK(...) being run as a formula when the file is opened.
const cell = (v) => { let s = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`; return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };
const csv = (name, head, rows) => new Response('\uFEFF' + [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n'), { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' } });

// For a verified charity the stored details come first. Otherwise it is the best thing the search found.
const BEST = `left join lateral (
  select kind,provider,sort_code,account_number,account_name,link_url,source_url,null::int as confidence,'verified' as status,'{}'::text[] as flags,approved_by,approved_at from charity_routes where p.stage='verified' and id=(select cs.route_id from charity_status cs where cs.id=p.charity_id)
  union all select * from (select kind,provider,sort_code,account_number,account_name,link_url,source_url,confidence,status,flags,approved_by,approved_at from findings f where p.stage<>'verified' and f.payee_id=p.id and f.status<>'rejected'
  order by array_position(array['approved','checked','candidate'], f.status), array_position(array['bank','own_link','third_party'], f.kind), f.confidence desc limit 1) z) b on true`;
const sort6 = (s) => s?.replace(/(..)(..)(..)/, '$1-$2-$3');
const FLAG = { verified: 'Verified', verified_needs_details: 'Verified, details needed', not_verified: 'Not verified', paid_not_listed: 'Not verified', own_system: 'On our own system' };
const STAGE_NAME = { verified: 'Verified: pay with stored details', verified_needs_details: 'Paid before: add the details used', ready_to_pay: 'Approved', approved_needs_kyc: 'Approved, KYC needed', register_problem: 'Do not pay yet', number_problem: 'Charity number problem', left_out: 'Left out', bank_details_found: 'Bank details found, not checked', own_site_link_found: 'Own payment page, not checked', third_party_link_found: 'Third-party page, not checked', waiting_for_approval: 'Checked, needs second approval', nothing_usable: 'Contact them' };
const words = (s) => { const t = String(s || '').replaceAll('_', ' '); return t && t[0].toUpperCase() + t.slice(1); };

export function createApi({ db, authenticate, kick }) {
  const recordAudit = (who, action, charity_id, detail = {}) => audit(who, action, { detail: { charity_id, ...detail } });
  const audit = (who, action, x = {}) => db.q('insert into audit_log(who,action,run_id,payee_id,finding_id,detail) values ($1,$2,$3,$4,$5,$6)', [who, action, x.run || null, x.payee || null, x.finding || null, JSON.stringify(x.detail || {})]);

  const routes = [
    ['GET', /^me$/, 'viewer', async ({ user }) => json(user)],

    ['GET', /^runs$/, 'viewer', async () => json((await db.q(`select r.*, count(p.id)::int as lines, coalesce(sum(p.amount),0) as total from payout_runs r left join payees p on p.run_id=r.id group by r.id order by r.created_at desc`)).rows)],

    ['POST', /^runs$/, 'checker', async ({ user, body }) => {
      if (!Array.isArray(body.rows) || body.rows.length < 2 || body.rows.length > 20001) throw new HttpError(400, 'The file needs between 1 and 20,000 lines.');
      let list; try { list = intake(body.rows); } catch (e) { throw new HttpError(400, e.message); }
      const hash = createHash('sha256').update(JSON.stringify(body.rows)).digest('hex');
      if ((await db.q('select 1 from payout_runs where file_sha256=$1', [hash])).rows.length) throw new HttpError(409, 'This file has already been uploaded.');
      const max = body.auto_search_max == null ? null : Number(body.auto_search_max);
      if (max != null && !(max > 0 && max < 1e9)) throw new HttpError(400, 'Enter the largest amount to search for.');
      const id = await db.tx(async (q) => {
        const { rows: [run] } = await q('insert into payout_runs(file_name,file_sha256,uploaded_by,auto_search_max) values ($1,$2,$3,$4) returning id', [String(body.file_name || 'upload.csv').slice(0, 200), hash, user.email, max]);
        for (let i = 0; i < list.length; i += 500) await q(`insert into payees(run_id,line_no,name,number_supplied,number,suffix,body,kyc_done,payout_method,amount,currency,unlabelled_values,intake,flags)
          select $1,line_no,name,number_supplied,number,suffix,body,kyc_done,payout_method,amount,currency,unlabelled_values,intake,array(select jsonb_array_elements_text(flags))
          from jsonb_to_recordset($2::jsonb) as x(line_no int,name text,number_supplied text,number text,suffix int,body text,kyc_done boolean,payout_method text,amount numeric,currency text,unlabelled_values text,intake text,flags jsonb)`, [run.id, JSON.stringify(list.slice(i, i + 500))]);
        await q('insert into audit_log(who,action,run_id,detail) values ($1,$2,$3,$4)', [user.email, 'file_uploaded', run.id, JSON.stringify({ lines: list.length })]);
        return run.id;
      });
      await linkRun(db, id);
      for (const r of ['CCEW', 'OSCR', 'CCNI']) await rematch(db, r, false);
      if (max != null) await kick('register-background');       // fresh register first, then the search starts itself
      return json({ id }, 201);
    }],

    ['GET', /^runs\/([^/]+)$/, 'viewer', async ({ m }) => {
      const id = uuid(m[1]);
      const { rows: [run] } = await db.q('select * from payout_runs where id=$1', [id]);
      if (!run) throw new HttpError(404, 'Not found');
      const stages = (await db.q(`select ${STAGE} as stage, count(*)::int as lines, sum(p.amount) as amount from payees p where p.run_id=$1 group by 1`, [id])).rows;
      const loads = (await db.q('select * from register_loads')).rows;
      const settings = Object.fromEntries((await db.q('select key,value from settings')).rows.map((s) => [s.key, s.value]));
      return json({ run, stages, loads, settings });
    }],

    ['GET', /^runs\/([^/]+)\/payees$/, 'viewer', async ({ m, url }) => {
      const stage = url.searchParams.get('stage') || null, find = (url.searchParams.get('find') || '').trim() || null, page = Math.max(0, Number(url.searchParams.get('page')) || 0);
      const { rows } = await db.q(`with x as (select p.*, ${STAGE} as stage from payees p where p.run_id=$1)
        select p.id,p.line_no,p.name,p.register_name,p.number,p.number_supplied,p.body,p.amount,p.kyc_done,p.intake,p.match,p.flags,p.crawl,p.outcome,p.stage, count(*) over()::int as total,
          b.kind,b.provider,b.sort_code,b.account_number,b.confidence,b.status as finding_status
        from x p ${BEST} where ($2::text is null or p.stage=$2) and ($3::text is null or p.name ilike '%'||$3||'%' or p.number_supplied ilike '%'||$3||'%')
        order by p.amount desc, p.line_no limit 50 offset $4`, [uuid(m[1]), stage, find && find.replace(/[%_\\]/g, '\\$&'), page * 50]);
      return json({ total: rows[0]?.total || 0, rows: rows.map(mask) });
    }],

    ['POST', /^runs\/([^/]+)\/search$/, 'checker', async ({ m, user, body }) => {
      const limit = Math.min(20000, Math.max(1, Math.floor(Number(body.limit)) || 100)), max = Number(body.max_amount) > 0 ? Number(body.max_amount) : null;
      const { rowCount, rows } = await db.q(`update payees set crawl='queued', attempts=0, next_attempt_at=null, last_error=null where id in (
        select id from payees where run_id=$1 and intake='ready' and match in ('matched','confirmed_by_person') and crawl='not_queued' and ($3::numeric is null or amount <= $3)
          and not exists (select 1 from charity_status c where c.id=payees.charity_id and c.flag='verified') order by amount desc, line_no limit $2) returning id`, [uuid(m[1]), limit, max]);
      const n = rowCount ?? rows.length;
      await audit(user.email, 'search_started', { run: m[1], detail: { queued: n, max_amount: max } });
      if (n) await kick('crawl-background');
      return json({ queued: n });
    }],

    ['GET', /^payees\/([^/]+)$/, 'viewer', async ({ m, user }) => {
      const id = uuid(m[1]);
      const { rows: [p] } = await db.q(`select p.*, ${STAGE} as stage, to_jsonb(r) as register, (select cs.flag from charity_status cs where cs.id=p.charity_id) as flag from payees p left join register_entries r on r.regulator=p.body and r.number=p.number and r.suffix=p.suffix where p.id=$1`, [id]);
      if (!p) throw new HttpError(404, 'Not found');
      let findings = (await db.q(`select * from findings where payee_id=$1 order by status='rejected', array_position(array['bank','own_link','third_party'],kind), confidence desc`, [id])).rows;
      const history = (await db.q('select at,who,action,detail from audit_log where payee_id=$1 order by id desc limit 50', [id])).rows;
      if (user.role === 'viewer') { findings = findings.map((f) => ({ ...mask(f), evidence: f.kind === 'bank' ? '' : f.evidence })); p.unlabelled_values = p.unlabelled_values && 'Hidden'; }
      else if (findings.some((f) => f.kind === 'bank')) await audit(user.email, 'bank_details_viewed', { payee: id });
      return json({ payee: p, findings, history });
    }],

    ['POST', /^payees\/([^/]+)\/(confirm-match|kyc|search-again)$/, 'checker', async ({ m, user, body }) => {
      const id = uuid(m[1]), note = String(body.note || '').trim();
      if (m[2] !== 'search-again' && !note) throw new HttpError(400, 'Add a note saying how you know.');
      const sql = {
        'confirm-match': [`update payees set match='confirmed_by_person', match_note=$2 where id=$1 and intake='ready' and match='name_mismatch' returning id`, [id, note]],
        kyc: [`update payees set kyc_done=true where id=$1 and not kyc_done returning id`, [id]],
        'search-again': [`update payees set crawl='queued', attempts=0, next_attempt_at=null where id=$1 and intake='ready' and match in ('matched','confirmed_by_person') and crawl not in ('queued','running') returning id`, [id]],
      }[m[2]];
      if (!(await db.q(...sql)).rows.length) throw new HttpError(409, 'That is not possible for this charity right now.');
      if (m[2] === 'confirm-match') await db.q('update charities set match_confirmed=true where id=(select charity_id from payees where id=$1)', [id]);
      if (m[2] === 'kyc') await db.q('update charities set kyc_done=true where id=(select charity_id from payees where id=$1)', [id]);
      await audit(user.email, { 'confirm-match': 'match_confirmed', kyc: 'kyc_marked_done', 'search-again': 'searched_again' }[m[2]], { payee: id, detail: { note } });
      if (m[2] === 'search-again') await kick('crawl-background');
      return json({ ok: true });
    }],

    ['POST', /^findings\/([^/]+)\/check$/, 'checker', async ({ m, user, body }) => { await db.q('select check_finding($1,$2,$3,$4,$5)', [uuid(m[1]), user.email, body.cop || null, body.confirmed === true, String(body.note || '')]); return json({ ok: true }); }],
    ['POST', /^findings\/([^/]+)\/approve$/, 'approver', async ({ m, user }) => { await db.q('select approve_finding($1,$2)', [uuid(m[1]), user.email]); return json({ ok: true }); }],
    ['POST', /^findings\/([^/]+)\/reject$/, 'checker', async ({ m, user, body }) => {
      const note = String(body.note || '').trim(); if (!note) throw new HttpError(400, 'Say why you are rejecting it.');
      const { rows: [cur] } = await db.q('select status from findings where id=$1', [uuid(m[1])]);
      if (cur?.status === 'approved') need(user, 'approver');
      const { rows: [f] } = await db.q(`update findings set status='rejected', rejected_by=$2, rejected_at=now() where id=$1 and status<>'rejected' returning payee_id`, [m[1], user.email]);
      if (!f) throw new HttpError(409, 'Already rejected.');
      await audit(user.email, 'finding_rejected', { payee: f.payee_id, finding: m[1], detail: { note, was: cur.status } });
      return json({ ok: true });
    }],

    ['GET', /^register\/([A-Z]+)\/needed$/, 'checker', async ({ m }) => json({ numbers: (await db.q('select number from payees where body=$1 and number is not null union select number from charities where regulator=$1', [m[1]])).rows.map((r) => r.number),
      names: (await db.q('select distinct unnest(name_keys) as k from charities where number is null')).rows.map((r) => r.k) })],
    ['POST', /^register\/CCEW\/refresh$/, 'checker', async ({ user }) => { await audit(user.email, 'register_refresh_started'); await kick('register-background'); return json({ ok: true }, 202); }],
    ['POST', /^register\/(CCEW|OSCR|CCNI)\/import$/, 'admin', async ({ m, user, body }) => {
      const list = (body.entries || []).filter((e) => e.number && e.name).slice(0, 20000);
      if (!list.length) throw new HttpError(400, 'None of your charities were in that file. Check you chose the right register.');
      await saveEntries(db, m[1], list); await audit(user.email, 'register_file_imported', { detail: { regulator: m[1], kept: list.length } });
      if (await workWaiting(db.q)) await kick('crawl-background');
      return json({ kept: list.length });
    }],

    ['POST', /^settings$/, 'admin', async ({ user, body }) => {
      if (!['crawl_paused', 'allow_link_payments'].includes(body.key) || typeof body.value !== 'boolean') throw new HttpError(400, 'Unknown setting');
      await db.q('update settings set value=$2, updated_by=$3, updated_at=now() where key=$1', [body.key, JSON.stringify(body.value), user.email]);
      await audit(user.email, 'setting_changed', { detail: body });
      if (body.key === 'crawl_paused' && !body.value) await kick('crawl-background');
      return json({ ok: true });
    }],

    ['GET', /^runs\/([^/]+)\/export\/(all|contact|pay)$/, 'checker', async ({ m, user }) => {
      const id = uuid(m[1]);
      if (m[2] === 'pay') need(user, 'approver');
      const { rows } = await db.q(`with x as (select p.*, ${STAGE} as stage from payees p where p.run_id=$1 and p.intake<>'own_system')
        select p.*, r.email, r.phone, b.kind, b.provider, b.sort_code, b.account_number, b.account_name, b.link_url, b.source_url, b.confidence, b.flags as finding_flags, b.approved_by, b.approved_at
        from x p left join register_entries r on r.regulator=p.body and r.number=p.number and r.suffix=p.suffix ${BEST} order by p.amount desc, p.line_no`, [id]);
      await audit(user.email, 'exported', { run: id, detail: { type: m[2] } });
      if (m[2] === 'pay') return csv('ready-to-pay.csv', ['Line', 'Charity', 'Charity number', 'Amount', 'Currency', 'Pay by', 'Sort code', 'Account number', 'Account name', 'Link', 'Approved by', 'Approved at'],
        rows.filter((r) => r.stage === 'ready_to_pay' || (r.stage === 'verified' && r.kyc_done)).map((r) => [r.line_no, r.register_name || r.name, r.number, r.amount, r.currency, r.kind === 'bank' ? 'Bank transfer' : r.provider, r.sort_code?.replace(/(..)(..)(..)/, '$1-$2-$3'), r.account_number, r.account_name, r.link_url, r.approved_by || 'Verified by an earlier payment', r.approved_at ? new Date(r.approved_at).toISOString() : '']));
      if (m[2] === 'contact') return csv('charities-to-contact.csv', ['Line', 'Charity', 'Charity number', 'Amount', 'Search result', 'Register email', 'Register phone', 'Website'],
        rows.filter((r) => ['nothing_usable', 'own_site_link_found', 'third_party_link_found'].includes(r.stage)).map((r) => [r.line_no, r.register_name || r.name, r.number, r.amount, r.outcome, r.email, r.phone, r.website]));
      return csv('all-results.csv', ['Line', 'Charity', 'Register name', 'Number in file', 'Number used', 'Amount', 'KYC done', 'Stage', 'File check', 'Register check', 'Search result', 'Best way found', 'Provider', 'Sort code', 'Account number', 'Link', 'Found on', 'Confidence', 'Points to check'],
        rows.map(mask).map((r) => [r.line_no, r.name, r.register_name, r.number_supplied, r.number, r.amount, r.kyc_done ? 'Yes' : 'No', r.stage, r.intake, r.match, r.outcome, r.kind, r.provider, r.sort_code, r.account_number, r.link_url, r.source_url, r.confidence, [...r.flags, ...(r.finding_flags || [])].join('; ')]));
    }],
    // The two-sheet record: one row per charity, then one row per way to pay in fallback order.
    ['GET', /^runs\/([^/]+)\/export\/workbook$/, 'checker', async ({ m, user }) => {
      const id = uuid(m[1]);
      const { rows } = await db.q(`with x as (select p.*, ${STAGE} as stage from payees p where p.run_id=$1 and p.intake<>'own_system')
        select p.*, r.email, r.phone, r.insolvency, cs.flag, cs.route_id, cs.last_paid_at, cs.last_ref, cs.times_paid from x p left join charity_status cs on cs.id=p.charity_id
        left join register_entries r on r.regulator=p.body and r.number=p.number and r.suffix=p.suffix order by p.amount desc, p.line_no`, [id]);
      const found = Map.groupBy((await db.q(`select f.* from findings f join payees p on p.id=f.payee_id where p.run_id=$1 and f.status<>'rejected' order by array_position(array['approved','checked','candidate'],f.status), array_position(array['bank','own_link','third_party'],f.kind), f.confidence desc`, [id])).rows, (f) => f.payee_id);
      const stored = Map.groupBy((await db.q(`select * from charity_routes where status='active' and charity_id in (select charity_id from payees where run_id=$1)`, [id])).rows, (r) => r.charity_id);
      const one = [], all = [];
      for (const p of rows) {
        const hold = ['register_problem', 'number_problem', 'left_out'].includes(p.stage), same = (a, b) => (a.kind === 'bank' ? b.kind === 'bank' && a.sort_code === b.sort_code && a.account_number === b.account_number : a.link_url === b.link_url);
        const mine = hold ? [] : [...(stored.get(p.charity_id) || [])].sort((a, b) => (b.id === p.route_id) - (a.id === p.route_id)).map((r) => ({ ...r, how: p.flag === 'verified' && r.id === p.route_id ? 'Verified by payment' : 'Stored details' }));
        const others = hold ? [] : (found.get(p.id) || []).filter((f) => !mine.some((r) => same(r, f))).map((f) => ({ ...f, how: f.status === 'approved' ? 'Approved by two people' : f.status === 'checked' ? 'Checked by one person' : 'Found by search, not checked' }));
        const ways = [...mine, ...others], bank = ways.find((w) => w.kind === 'bank'), own = ways.find((w) => w.kind === 'own_link'), third = ways.filter((w) => w.kind === 'third_party');
        const warn = [hold ? words(p.intake === 'ready' ? p.insolvency || p.match : p.intake) : '', ...(p.flags || []).map(words)].filter(Boolean).join('; ');
        const best = ways[0];
        one.push([p.register_name || p.name, Number(p.amount), FLAG[p.flag] || FLAG.not_verified, STAGE_NAME[p.stage] || words(p.stage), best ? (best.kind === 'bank' ? 'Bank transfer' : best.provider || 'Payment page') : '', sort6(bank?.sort_code), bank?.account_number, bank?.account_name, bank?.source_url, own?.link_url, third[0]?.link_url, third[1]?.link_url, warn,
          p.last_paid_at ? new Date(p.last_paid_at).toISOString().slice(0, 10) : '', p.last_ref, p.kyc_done ? 'Yes' : 'No', p.email, p.phone, ways.length, p.number || p.number_supplied, p.line_no]);
        let k = 0; const row = (method, w, how, note) => all.push([p.register_name || p.name, p.number || p.number_supplied, Number(p.amount), ++k, method, w?.provider || (w?.kind === 'bank' ? 'Bank' : ''), sort6(w?.sort_code), w?.account_number, w?.account_name, w?.link_url || w?.source_url, how, note, p.line_no]);
        if (hold) { row('None: do not pay yet', null, '', warn); continue; }
        for (const w of ways) row({ bank: 'Bank transfer', own_link: 'Own payment page', third_party: 'Third-party page' }[w.kind], w, w.how, w.flags ? w.flags.map(words).join('; ') : w.note);
        if (p.email || p.phone) row('Contact the charity', null, 'Register', [p.email, p.phone].filter(Boolean).join(', '));
        if (!k) row('Contact the charity', null, '', 'No email or phone on the register');
      }
      await audit(user.email, 'exported', { run: id, detail: { type: 'workbook' } });
      const file = workbook([
        { name: 'Charities', rows: one, head: [['Charity', 36], ['Amount', 12, 'money'], ['Verified flag', 22], ['Stage', 34], ['Best route', 18], ['Sort code', 11], ['Account number', 15], ['Account name', 28], ['Where the bank details were found', 40], ['Own payment page', 40], ['Third-party page 1', 40], ['Third-party page 2', 40], ['Warning', 40], ['Last paid', 12], ['Last reference', 20], ['KYC done', 10], ['Register email', 30], ['Register phone', 16], ['Ways to pay', 11], ['Charity number', 14], ['Line in your file', 10]] },
        { name: 'All methods', rows: all, head: [['Charity', 36], ['Charity number', 14], ['Amount', 12, 'money'], ['Fallback order', 10], ['Method', 22], ['Provider', 20], ['Sort code', 11], ['Account number', 15], ['Account name', 28], ['Link', 46], ['How sure', 28], ['Notes', 44], ['Line in your file', 10]] },
      ]);
      return new Response(file, { headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-disposition': 'attachment; filename="payment-routes.xlsx"', 'cache-control': 'no-store' } });
    }],

    // ---------- statements ----------
    ['GET', /^statements$/, 'viewer', async () => json((await db.q(`select u.*, (select count(*)::int from statement_lines l where l.upload_id=u.id and l.read_as='review') as to_settle from statement_uploads u order by created_at desc`)).rows)],
    ['POST', /^statements$/, 'checker', async ({ user, body }) => {
      if (!Array.isArray(body.rows) || body.rows.length < 2 || body.rows.length > 20001) throw new HttpError(400, 'The file needs between 1 and 20,000 lines.');
      let out; try { out = await importStatement(db, { file_name: body.file_name, rows: body.rows, who: user.email }); } catch (e) { if (e.code) throw e; throw new HttpError(400, e.message); }
      return json(out, 201);
    }],
    ['GET', /^statements\/([^/]+)$/, 'viewer', async ({ m }) => {
      const id = uuid(m[1]), { rows: [upload] } = await db.q('select * from statement_uploads where id=$1', [id]);
      if (!upload) throw new HttpError(404, 'Not found');
      const counts = (await db.q(`select read_as, count(*)::int as lines, sum(amount) filter (where currency='GBP') as amount from statement_lines where upload_id=$1 group by 1`, [id])).rows;
      const flagged = (await db.q(`select flag, count(*)::int as n, count(*) filter (where number is null)::int as no_number from charity_status where id in (select charity_id from statement_lines where upload_id=$1) group by 1`, [id])).rows;
      const review = (await db.q(`select statement_id,line_no,charity_name,number_supplied,amount,currency,charity_ref,givestar_ref,payout_method,reason from statement_lines where upload_id=$1 and read_as='review' order by line_no`, [id])).rows;
      const repeated = (await db.q(`select charity_ref as ref, array_agg(charity_name order by line_no) as charities from statement_lines where upload_id=$1 and charity_ref is not null group by 1 having count(*)>1 order by 1`, [id])).rows;
      return json({ upload, counts, flagged, review, repeated });
    }],
    ['POST', /^statement-lines\/([^/]+)\/settle$/, 'checker', async ({ m, user, body }) => {
      const note = String(body.note || '').trim();
      if (!['bank', 'website', 'dismissed'].includes(body.read_as)) throw new HttpError(400, 'Choose how it was paid.');
      if (!note) throw new HttpError(400, 'Add a note saying how you know.');
      await resolveLine(db, decodeURIComponent(m[1]), { who: user.email, read_as: body.read_as, number: body.number, note });
      return json({ ok: true });
    }],

    // ---------- stored charity records ----------
    ['GET', /^charities$/, 'viewer', async ({ url }) => {
      const flag = url.searchParams.get('flag') || null, find = (url.searchParams.get('find') || '').trim() || null, page = Math.max(0, Number(url.searchParams.get('page')) || 0);
      const { rows } = await db.q(`select c.id,c.name,c.number,c.regulator,c.flag,c.bank_verified_at,c.web_verified_at,c.last_paid_at,c.last_ref,c.times_paid,c.kyc_done,r.kind,r.provider,r.sort_code,r.account_number,r.link_url, count(*) over()::int as total,
          exists(select 1 from charity_routes w where w.charity_id=c.id and w.status='proposed') as waiting
        from charity_status c left join charity_routes r on r.id=c.route_id where ($1::text is null or c.flag=$1) and ($2::text is null or c.name ilike '%'||$2||'%' or c.number ilike '%'||$2||'%')
        order by c.last_paid_at desc nulls last, c.name limit 50 offset $3`, [flag, find && find.replace(/[%_\\]/g, '\\$&'), page * 50]);
      const counts = Object.fromEntries((await db.q('select flag, count(*)::int as n from charity_status group by 1')).rows.map((r) => [r.flag, r.n]));
      return json({ counts, total: rows[0]?.total || 0, rows: rows.map(mask) });
    }],
    ['GET', /^charities\/([^/]+)$/, 'viewer', async ({ m, user }) => {
      const id = uuid(m[1]), { rows: [c] } = await db.q('select c.*, to_jsonb(r) as register from charity_status c left join register_entries r on r.regulator=c.regulator and r.number=c.number and r.suffix=c.suffix where c.id=$1', [id]);
      if (!c) throw new HttpError(404, 'Not found');
      let routes = (await db.q(`select * from charity_routes where charity_id=$1 order by array_position(array['active','proposed','retired'],status), added_at desc`, [id])).rows;
      let options = (await db.q(`select distinct on (coalesce(f.sort_code||f.account_number,f.link_url)) f.id,f.kind,f.provider,f.sort_code,f.account_number,f.account_name,f.link_url,f.source_url,f.found_at,f.confidence,f.flags,f.status from findings f join payees p on p.id=f.payee_id
        where p.charity_id=$1 and f.status<>'rejected' and not exists (select 1 from charity_routes r where r.charity_id=$1 and r.status in ('active','proposed') and (r.link_url=f.link_url or (r.sort_code=f.sort_code and r.account_number=f.account_number))) order by coalesce(f.sort_code||f.account_number,f.link_url), f.found_at desc`, [id])).rows;
      const paid = (await db.q('select statement_id,statement_type,paid_at,amount,currency,charity_ref,givestar_ref,payout_method,read_as from statement_lines where charity_id=$1 order by paid_at desc nulls last limit 24', [id])).rows;
      const history = (await db.q(`select at,who,action,detail from audit_log where detail->>'charity_id'=$1 order by id desc limit 50`, [id])).rows;
      if (user.role === 'viewer') { routes = routes.map(mask); options = options.map(mask); }
      else if ([...routes, ...options].some((r) => r.kind === 'bank')) await recordAudit(user.email, 'bank_details_viewed', id);
      return json({ charity: c, routes, options, paid, history });
    }],
    ['POST', /^charities\/([^/]+)\/route$/, 'checker', async ({ m, user, body }) => {
      const id = uuid(m[1]), note = String(body.note || '').trim();
      if (!note) throw new HttpError(400, 'Add a note saying how you know these are the details that were used.');
      let r;
      if (body.finding_id) {
        r = (await db.q('select f.* from findings f join payees p on p.id=f.payee_id where f.id=$1 and p.charity_id=$2', [uuid(body.finding_id), id])).rows[0];
        if (!r) throw new HttpError(404, 'Not found');
      } else if (body.kind === 'bank') {
        const sort_code = String(body.sort_code || '').replace(/\D/g, ''), account_number = String(body.account_number || '').replace(/\s/g, '');
        if (sort_code.length !== 6 || !/^\d{8}$/.test(account_number)) throw new HttpError(400, 'Enter a 6-digit sort code and an 8-digit account number.');
        if (!String(body.account_name || '').trim()) throw new HttpError(400, 'Enter the account name.');
        r = { kind: 'bank', sort_code, account_number, account_name: String(body.account_name).trim().slice(0, 140) };
      } else {
        let u; try { u = new URL(String(body.link_url || '').trim()); } catch { /* checked below */ }
        if (!u || u.protocol !== 'https:' || u.username) throw new HttpError(400, 'Enter the full address of the payment page, starting https://');
        const c = classifyLink(u.href); r = { kind: c?.kind || 'own_link', provider: c?.provider || 'Own website form', link_url: u.href };
      }
      await db.tx(async (q) => {
        if (!(await q('select 1 from charities where id=$1 for update', [id])).rows.length) throw new HttpError(404, 'Not found');
        await q(`update charity_routes set status='retired' where charity_id=$1 and status=$2 and (kind='bank')=$3`, [id, r.kind === 'bank' ? 'proposed' : 'active', r.kind === 'bank']);
        await q(`insert into charity_routes(charity_id,kind,provider,sort_code,account_number,account_name,link_url,source_url,origin,status,note,added_by) values ($1,$2,$3,$4,$5,$6,$7,$8,'person',$9,$10,$11)`,
          [id, r.kind, r.provider || null, r.sort_code || null, r.account_number || null, r.account_name || null, r.link_url || null, r.source_url || null, r.kind === 'bank' ? 'proposed' : 'active', note, user.email]);
        await q('insert into audit_log(who,action,detail) values ($1,$2,$3)', [user.email, r.kind === 'bank' ? 'bank_details_proposed' : 'payment_page_stored', JSON.stringify({ charity_id: id, note })]);
      });
      return json({ ok: true });
    }],
    ['POST', /^details$/, 'checker', async ({ user, body }) => {
      if (!Array.isArray(body.rows) || body.rows.length < 2 || body.rows.length > 20001) throw new HttpError(400, 'The file needs between 1 and 20,000 lines.');
      try { return json(await importDetails(db, { rows: body.rows, who: user.email, file_name: body.file_name, classify: classifyLink }), 201); } catch (e) { if (e.code) throw e; throw new HttpError(400, e.message); }
    }],
    ['GET', /^details$/, 'viewer', async () => json((await db.q(`select batch, min(note) as note, min(added_by) as added_by, min(added_at) as added_at, count(*)::int as n from charity_routes where status='proposed' and batch is not null group by batch order by 4 desc`)).rows)],
    ['POST', /^details\/([^/]+)\/approve$/, 'approver', async ({ m, user }) => json({ approved: (await db.q('select approve_batch($1,$2) as n', [uuid(m[1]), user.email])).rows[0].n })],
    // The charities still missing details, in the layout the import expects.
    ['GET', /^details\/needed$/, 'checker', async ({ user }) => {
      const { rows } = await db.q(`select name,number,bank_verified_at,last_ref,last_paid_at from charity_status where flag='verified_needs_details' order by bank_verified_at is null, name`);
      await audit(user.email, 'exported', { detail: { type: 'details_needed' } });
      return csv('details-needed.csv', ['Charity Name', 'Charity Number', 'Paid by', 'Last reference', 'Last paid', 'Account Name', 'Sort Code', 'Account Number', 'Payment page'], rows.map((r) => [r.name, r.number, r.bank_verified_at ? 'Bank transfer' : 'Website', r.last_ref, r.last_paid_at ? new Date(r.last_paid_at).toISOString().slice(0, 10) : '', '', '', '', '']));
    }],
    ['POST', /^routes\/([^/]+)\/approve$/, 'approver', async ({ m, user }) => { await db.q('select approve_route($1,$2)', [uuid(m[1]), user.email]); return json({ ok: true }); }],
    ['POST', /^charities\/([^/]+)\/unverify$/, 'checker', async ({ m, user, body }) => {
      const id = uuid(m[1]), note = String(body.note || '').trim(); if (!note) throw new HttpError(400, 'Say why, for example the payment was returned.');
      const done = await db.tx(async (q) => {
        const { rows } = await q('update charities set bank_verified_at=null, web_verified_at=null, flag_removed_at=now(), flag_removed_note=$2 where id=$1 and (bank_verified_at is not null or web_verified_at is not null) returning id', [id, note]);
        if (rows.length) await q(`update charity_routes set status='retired' where charity_id=$1 and status<>'retired'`, [id]);
        return rows.length;
      });
      if (!done) throw new HttpError(409, 'This charity is not verified.');
      await recordAudit(user.email, 'verified_flag_removed', id, { note });
      return json({ ok: true });
    }],
  ];

  return async function handle(req) {
    try {
      const url = new URL(req.url), path = url.pathname.replace(/^\/api\//, '');
      const user = await authenticate(req, db.q);
      for (const [method, re, role, fn] of routes) {
        const m = path.match(re); if (!m || method !== req.method) continue;
        need(user, role);
        const body = method === 'POST' ? await req.json().catch(() => ({})) : null;
        return await fn({ m, user, url, body });
      }
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      if (e.code === 'P0001') return json({ error: e.message }, 409);      // a rule in the database said no
      const setup = explain(e); console.error(setup || e);
      return json({ error: setup || 'Something went wrong. Please try again.' }, 500);
    }
  };
}
