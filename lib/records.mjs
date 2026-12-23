import { bestSimilarity, NAME_MATCH, nameKey } from './names.mjs';
import { readNumber } from './intake.mjs';

export const REUSE_DAYS = 90;                 // a search result younger than this is reused, not repeated
const J = JSON.stringify;
const UK = ['CCEW', 'OSCR', 'CCNI'];
const idKey = (r, n, s) => `${r}:${n}:${s || 0}`;
const chunk = function* (l, n = 1000) { for (let i = 0; i < l.length; i += n) yield l.slice(i, i + n); };

// ---------- reading a statement report ----------
const COLS = {
  id: ['statement id'], type: ['statement type'], name: ['charity name', 'charity'],
  number: ['charity number', 'charity #', 'charity no', 'registered charity number', 'charity registration number'],
  at: ['created', 'paid', 'paid at', 'date'], status: ['status'], ref: ['charity ref'], ours: ['givestar ref'],
  currency: ['payout currency', 'currency'], amount: ['transfer amount'], method: ['payout method'],
};
const bare = (s) => s.replace(/^(STMT-|GS[-/])/i, '');

// How a line was paid, from its two references.
export function readPayment({ ref, ours, currency, method, status }) {
  const a = String(ref || '').trim(), b = String(ours || '').trim();
  if (/fail|cancel|return|revers|void|reject|refund/i.test(status || '')) return { read_as: 'review', reason: `The statement status is "${status}"` };
  if (currency && currency !== 'GBP') return { read_as: 'not_uk', reason: `Paid in ${currency}` };
  if (/goodstack/i.test(method || '')) return { read_as: 'not_uk', reason: 'Paid through GoodStack' };
  const web = b.match(/^paid via (?:the )?website\b(.*)$/i);
  if (web) {
    const rest = web[1].replace(/\bsite\b/i, '').trim(), x = rest.match(/^\(?\s*x\s*(\d+)\s*\)?$/i);
    if (!rest || x) return { read_as: 'website', parts: x ? Number(x[1]) : 1 };
    return { read_as: 'review', reason: `The reference has an extra note: "${rest}". It may have been paid through another organisation` };
  }
  if (a && a.toUpperCase() === b.toUpperCase()) return { read_as: 'bank', parts: 1 };
  if (a && b && bare(a) && bare(a).toUpperCase() === bare(b).toUpperCase()) return { read_as: 'bank', parts: 1 };   // STMT-NOV2026-9 and GS-NOV2026-9
  return { read_as: 'review', reason: 'The two references do not match and it does not say paid via website' };
}

export function readStatement(rows) {
  const head = (rows[0] || []).map((h) => String(h || '').replace(/^\uFEFF/, '').trim().toLowerCase());
  const c = Object.fromEntries(Object.entries(COLS).map(([k, n]) => [k, head.findIndex((h) => n.includes(h))]));
  const missing = ['id', 'name', 'ref', 'ours'].filter((k) => c[k] < 0);
  if (missing.length) throw new Error(`This does not look like a statement report. Missing: ${missing.map((k) => COLS[k][0]).join(', ')}.`);
  const seen = new Set(), lines = [];
  rows.slice(1).forEach((r, i) => {
    if (!r.some((v) => String(v || '').trim())) return;
    const g = (k) => (c[k] < 0 ? null : String(r[c[k]] ?? '').trim() || null);
    if (!g('id') || !g('name')) throw new Error(`Line ${i + 2} has no ${g('id') ? 'charity name' : 'statement ID'}.`);
    if (seen.has(g('id'))) throw new Error(`Statement ${g('id')} is in this file twice.`);
    seen.add(g('id'));
    const at = g('at'), when = at && new Date(/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(at) ? `${at.replace(' ', 'T')}:00Z` : at);
    const amount = Number((g('amount') || '').replace(/[£$€,\s]/g, ''));
    lines.push({ statement_id: g('id'), line_no: i + 2, statement_type: g('type'), charity_name: g('name'), number_supplied: g('number'),
      paid_at: when && !Number.isNaN(+when) ? when.toISOString() : null, status: g('status'), charity_ref: g('ref'), givestar_ref: g('ours'),
      currency: g('currency'), amount: Number.isFinite(amount) ? amount : null, payout_method: g('method'), parts: 1, reason: null,
      ...readPayment({ ref: g('ref'), ours: g('ours'), currency: g('currency'), method: g('method'), status: g('status') }) });
  });
  if (!lines.length) throw new Error('The statement report has no lines.');
  const byRef = Map.groupBy(lines, (l) => (l.charity_ref || '').toUpperCase());
  const repeated = [...byRef].filter(([k, g]) => k && g.length > 1).map(([k, g]) => ({ ref: k, charities: g.map((l) => l.charity_name) }));
  return { lines, has_numbers: c.number >= 0, repeated };
}

// ---------- one record per charity ----------
async function book(q) {
  const { rows } = await q('select id, regulator, number, suffix, name_keys from charities');
  const byNumber = new Map(), byName = new Map();
  const add = (c) => { if (c.number) byNumber.set(idKey(c.regulator, c.number, c.suffix), c); for (const k of c.name_keys) byName.set(k, (byName.get(k) || new Set()).add(c)); };
  rows.forEach(add);
  return { byNumber, byName, add, named: (k) => [...(byName.get(k) || [])] };
}
const create = async (q, list) => { for (const part of chunk(list)) await q(`insert into charities(id,name,name_keys,regulator,number,suffix,number_from)
  select id,name,array(select jsonb_array_elements_text(name_keys)),regulator,number,coalesce(suffix,0),number_from
  from jsonb_to_recordset($1::jsonb) as x(id uuid,name text,name_keys jsonb,regulator text,number text,suffix int,number_from text)`, [J(part)]); };
const setNumbers = async (q, list) => { for (const part of chunk(list)) await q(`update charities c set regulator=x.regulator, number=x.number, suffix=coalesce(x.suffix,0), number_from=x.number_from
  from jsonb_to_recordset($1::jsonb) as x(id uuid,regulator text,number text,suffix int,number_from text) where c.id=x.id and c.number is null`, [J(part)]); };
const addNames = async (q, list) => { for (const part of chunk(list)) await q(`update charities c set name_keys = array(select distinct unnest(c.name_keys || x.k)) from
  (select (e->>'id')::uuid as id, array_agg(e->>'key') as k from jsonb_array_elements($1::jsonb) e group by 1) x where c.id=x.id and not c.name_keys @> x.k`, [J(part)]); };

// Joins each line of a new list to its stored record, then reuses what is already known about it.
export async function linkRun(db, runId) {
  await db.tx(async (q) => {
    await q('lock table charities in share row exclusive mode');
    const { rows } = await q(`select id,name,body,number,suffix from payees where run_id=$1 and number is not null and body in ('CCEW','OSCR','CCNI') and intake='ready' order by line_no`, [runId]);
    const b = await book(q), numbersFor = new Map();
    for (const p of rows) { const k = nameKey(p.name); numbersFor.set(k, (numbersFor.get(k) || new Set()).add(idKey(p.body, p.number, p.suffix))); }
    const fresh = [], numbered = [], names = [], links = [];
    for (const p of rows) {
      const key = nameKey(p.name); let c = b.byNumber.get(idKey(p.body, p.number, p.suffix));
      if (!c) {
        // A record from a statement with no number takes it from the list, if only one charity on either side has that name.
        const same = b.named(key), open = same.filter((x) => !x.number);
        if (open.length === 1 && same.length === 1 && numbersFor.get(key).size === 1) {
          c = open[0]; Object.assign(c, { regulator: p.body, number: p.number, suffix: p.suffix });
          numbered.push({ ...c, number_from: 'payout_list' }); b.byNumber.set(idKey(p.body, p.number, p.suffix), c);
        } else {
          c = { id: crypto.randomUUID(), name: p.name, name_keys: key ? [key] : [], regulator: p.body, number: p.number, suffix: p.suffix, number_from: 'payout_list' };
          fresh.push(c); b.add(c);
        }
      } else if (key && !c.name_keys.includes(key)) { c.name_keys.push(key); names.push({ id: c.id, key }); }
      links.push({ id: p.id, charity_id: c.id });
    }
    // Lines with KYC = Yes are on givestar's own system. They are only remembered, so a later statement does not ask about them.
    const { rows: ownLines } = await q(`select name,body,number,suffix from payees where run_id=$1 and intake='own_system'`, [runId]), own = new Set();
    for (const p of ownLines) {
      const key = nameKey(p.name), uk = p.number && UK.includes(p.body); let c = uk ? b.byNumber.get(idKey(p.body, p.number, p.suffix)) : null;
      if (!c) { const same = b.named(key); if (same.length === 1 && (!uk || !same[0].number)) c = same[0]; }
      if (!c) { c = { id: crypto.randomUUID(), name: p.name, name_keys: key ? [key] : [], regulator: uk ? p.body : null, number: uk ? p.number : null, suffix: uk ? p.suffix : 0, number_from: uk ? 'payout_list' : null }; fresh.push(c); b.add(c); }
      else if (uk && !c.number) { Object.assign(c, { regulator: p.body, number: p.number, suffix: p.suffix }); numbered.push({ ...c, number_from: 'payout_list' }); b.byNumber.set(idKey(p.body, p.number, p.suffix), c); }
      own.add(c.id);
    }
    await create(q, fresh); await setNumbers(q, numbered); await addNames(q, names);
    await q('update charities set own_system=true where id = any($1) and not own_system', [[...own]]);
    await q('update charities set own_system=false where id = any($1) and own_system', [[...new Set(links.map((l) => l.charity_id))].filter((x) => !own.has(x))]);
    for (const part of chunk(links)) await q('update payees p set charity_id=x.charity_id from jsonb_to_recordset($1::jsonb) as x(id uuid, charity_id uuid) where p.id=x.id', [J(part)]);
    await q('update charities c set kyc_done=true from payees p where p.run_id=$1 and p.charity_id=c.id and p.kyc_done and not c.kyc_done', [runId]);
    await q('update payees p set kyc_done=true from charities c where p.run_id=$1 and p.charity_id=c.id and c.kyc_done and not p.kyc_done', [runId]);
    // Last month's search results come across, with any checks, approvals and rejections people made.
    await q(`update payees p set crawl='done', outcome=o.outcome, website=o.website, website_source=o.website_source, crawl_log=o.crawl_log, finished_at=o.finished_at, reused_from=o.id
      from (select distinct on (n.id) n.id as new_id, o.* from payees n join payees o on o.charity_id=n.charity_id and o.run_id<>n.run_id
        where n.run_id=$1 and n.crawl='not_queued' and o.crawl='done' and o.finished_at > now() - make_interval(days => $2) order by n.id, o.finished_at desc) o where p.id=o.new_id`, [runId, REUSE_DAYS]);
    await q(`insert into findings(payee_id,kind,provider,sort_code,account_number,account_name,link_url,source_url,evidence,page_sha256,found_at,confidence,flags,status,cop_result,confirmed_with_charity,check_note,checked_by,checked_at,approved_by,approved_at,rejected_by,rejected_at)
      select p.id,f.kind,f.provider,f.sort_code,f.account_number,f.account_name,f.link_url,f.source_url,f.evidence,f.page_sha256,f.found_at,f.confidence,f.flags,f.status,f.cop_result,f.confirmed_with_charity,f.check_note,f.checked_by,f.checked_at,f.approved_by,f.approved_at,f.rejected_by,f.rejected_at
      from payees p join findings f on f.payee_id=p.reused_from where p.run_id=$1`, [runId]);
  });
}

// Starts the search for lists that asked for it. Verified charities are never searched again.
export async function queueAuto(db) {
  const { rows } = await db.q(`update payees p set crawl='queued', attempts=0, next_attempt_at=null from payout_runs r
    where r.id=p.run_id and r.auto_search_max is not null and p.amount <= r.auto_search_max and p.intake='ready' and p.match in ('matched','confirmed_by_person') and p.crawl='not_queued'
      and not exists (select 1 from charity_status c where c.id=p.charity_id and c.flag='verified') returning p.id`);
  return rows.length;
}

// ---------- statement upload ----------
async function record(q, lines) {                       // lines already joined to a charity: update the flags
  const by = new Map();
  for (const l of lines) {
    if (!l.charity_id || !['bank', 'website'].includes(l.read_as)) continue;
    const at = l.paid_at || new Date().toISOString(), x = by.get(l.charity_id) || { id: l.charity_id, n: 0, last: '' };
    x.n++; if (l.read_as === 'bank' && at > (x.bank || '')) x.bank = at; if (l.read_as === 'website' && at > (x.web || '')) x.web = at;
    if (at >= x.last) { x.last = at; x.ref = l.charity_ref; } by.set(l.charity_id, x);
  }
  for (const part of chunk([...by.values()])) await q(`update charities c set times_paid=c.times_paid+x.n,
      last_ref=case when c.last_paid_at is null or x.last >= c.last_paid_at then x.ref else c.last_ref end, last_paid_at=greatest(c.last_paid_at,x.last),
      bank_verified_at=case when x.bank is not null and (c.flag_removed_at is null or x.bank > c.flag_removed_at) then greatest(c.bank_verified_at,x.bank) else c.bank_verified_at end,
      web_verified_at=case when x.web is not null and (c.flag_removed_at is null or x.web > c.flag_removed_at) then greatest(c.web_verified_at,x.web) else c.web_verified_at end
    from jsonb_to_recordset($1::jsonb) as x(id uuid,n int,bank timestamptz,web timestamptz,last timestamptz,ref text) where c.id=x.id`, [J(part)]);
  const ids = [...by.keys()]; if (ids.length) await attachKnown(q, ids);
  return ids;
}

// A statement says HOW a charity was paid, never WHICH account or page. Details are attached only where there is no doubt:
// bank details two people had already approved, or a page that was the only one on file when the payment was made.
// Details that were retired, for example after a returned payment, are never attached again by the tool.
async function attachKnown(q, ids) {
  await q(`insert into charity_routes(charity_id,kind,sort_code,account_number,account_name,source_url,origin,status,added_by,approved_by,approved_at)
    select distinct on (c.id) c.id,'bank',f.sort_code,f.account_number,f.account_name,f.source_url,'approved_finding','active',f.checked_by,f.approved_by,f.approved_at
    from charities c join payees p on p.charity_id=c.id join findings f on f.payee_id=p.id and f.kind='bank' and f.status='approved' and f.approved_at <= c.bank_verified_at + interval '1 day'
    where c.id = any($1) and not exists (select 1 from charity_routes r where r.charity_id=c.id and r.kind='bank' and (r.status in ('active','proposed') or (r.sort_code=f.sort_code and r.account_number=f.account_number))) order by c.id, f.approved_at desc`, [ids]);
  await q(`insert into charity_routes(charity_id,kind,provider,link_url,source_url,origin,status,added_by)
    select c.id,min(f.kind),min(f.provider),min(f.link_url),min(f.source_url),'only_link_on_file','active','statement'
    from charities c join payees p on p.charity_id=c.id join findings f on f.payee_id=p.id and f.kind<>'bank' and f.status<>'rejected' and not f.flags && array['may_be_one_persons_page','site_redirects_to_another_domain'] and f.found_at <= c.web_verified_at + interval '1 day'
    where c.id = any($1) and not exists (select 1 from charity_routes r where r.charity_id=c.id and r.kind<>'bank' and (r.status='active' or r.link_url=f.link_url))
    group by c.id having count(distinct f.link_url)=1`, [ids]);
}

export async function importStatement(db, { file_name, rows, who }) {
  const { lines, has_numbers, repeated } = readStatement(rows);
  const id = await db.tx(async (q) => {
    await q('lock table charities, statement_lines in share row exclusive mode');
    const known = new Set((await q('select statement_id from statement_lines where statement_id = any($1)', [lines.map((l) => l.statement_id)])).rows.map((r) => r.statement_id));
    const add = lines.filter((l) => !known.has(l.statement_id));
    const { rows: [up] } = await q('insert into statement_uploads(file_name,uploaded_by,lines,new_lines,has_numbers) values ($1,$2,$3,$4,$5) returning id', [String(file_name || 'statement.csv').slice(0, 200), who, lines.length, add.length, has_numbers]);
    const b = await book(q), fresh = [], numbered = [], names = [];
    const { rows: reg } = await q('select regulator,number,suffix,name,other_names from register_entries where registered');
    const regName = new Map(); for (const r of reg) for (const n of new Set([r.name, ...r.other_names].map(nameKey))) if (n) regName.set(n, (regName.get(n) || new Map()).set(idKey(r.regulator, r.number, r.suffix), r));
    for (const l of add) {
      if (!['bank', 'website'].includes(l.read_as)) continue;
      const key = nameKey(l.charity_name), num = l.number_supplied ? readNumber(l.number_supplied) : null;
      let c = null;
      if (num?.number && UK.includes(num.body)) {
        c = b.byNumber.get(idKey(num.body, num.number, num.suffix));
        if (!c) {
          const same = b.named(key);
          if (same.length === 1 && !same[0].number) { c = same[0]; Object.assign(c, { regulator: num.body, number: num.number, suffix: num.suffix }); numbered.push({ ...c, number_from: 'statement' }); b.byNumber.set(idKey(num.body, num.number, num.suffix), c); }
          else { c = { id: crypto.randomUUID(), name: l.charity_name, name_keys: [key], regulator: num.body, number: num.number, suffix: num.suffix, number_from: 'statement' }; fresh.push(c); b.add(c); }
        }
      } else {
        const same = b.named(key), hits = [...(regName.get(key)?.values() || [])];
        if (same.length > 1 || (!same.length && hits.length > 1)) { l.reason = `More than one charity is called this (paid by ${l.read_as === 'bank' ? 'bank transfer' : 'website'}). Choose which one`; l.read_as = 'review'; continue; }
        c = same[0] || null;
        if (!c && hits.length === 1) {
          const h = hits[0]; c = b.byNumber.get(idKey(h.regulator, h.number, h.suffix));
          if (!c) { c = { id: crypto.randomUUID(), name: l.charity_name, name_keys: [key], regulator: h.regulator, number: h.number, suffix: h.suffix, number_from: 'register_name' }; fresh.push(c); b.add(c); }
        }
        if (!c) { c = { id: crypto.randomUUID(), name: l.charity_name, name_keys: [key], regulator: null, number: null, suffix: 0, number_from: null }; fresh.push(c); b.add(c); }
      }
      if (key && !c.name_keys.includes(key)) { c.name_keys.push(key); names.push({ id: c.id, key }); }
      l.charity_id = c.id;
    }
    await create(q, fresh); await setNumbers(q, numbered); await addNames(q, names);
    for (const part of chunk(add)) await q(`insert into statement_lines(statement_id,upload_id,line_no,statement_type,charity_name,number_supplied,paid_at,status,charity_ref,givestar_ref,currency,amount,payout_method,read_as,reason,parts,charity_id)
      select statement_id,$1,line_no,statement_type,charity_name,number_supplied,paid_at,status,charity_ref,givestar_ref,currency,amount,payout_method,read_as,reason,coalesce(parts,1),charity_id
      from jsonb_to_recordset($2::jsonb) as x(statement_id text,line_no int,statement_type text,charity_name text,number_supplied text,paid_at timestamptz,status text,charity_ref text,givestar_ref text,currency text,amount numeric,payout_method text,read_as text,reason text,parts int,charity_id uuid)`, [up.id, J(part)]);
    const ids = await record(q, add);
    await q(`insert into audit_log(who,action,detail) values ($1,'statement_uploaded',$2)`, [who, J({ upload_id: up.id, file_name, lines: lines.length, new_lines: add.length })]);
    if (ids.length) await q(`insert into audit_log(who,action,detail) select $1,'paid_on_statement',jsonb_build_object('charity_id',x,'upload_id',$2::text) from unnest($3::uuid[]) x`, [who, up.id, ids]);
    return up.id;
  });
  return { id, repeated };
}

// A person settles a line the tool could not read.
export async function resolveLine(db, sid, { who, read_as, number, note }) {
  await db.tx(async (q) => {
    await q('lock table charities in share row exclusive mode');
    const { rows: [l] } = await q(`select * from statement_lines where statement_id=$1 and read_as='review' for update`, [sid]);
    if (!l) throw Object.assign(new Error('This line has already been settled.'), { code: 'P0001' });
    let cid = null;
    if (read_as !== 'dismissed') {
      const n = readNumber(number); if (!UK.includes(n.body)) throw Object.assign(new Error('Enter a valid UK charity number.'), { code: 'P0001' });
      const key = nameKey(l.charity_name);
      const { rows: [c] } = await q('select id from charities where regulator=$1 and number=$2 and suffix=$3', [n.body, n.number, n.suffix]);
      cid = c?.id || (await q(`insert into charities(name,name_keys,regulator,number,suffix,number_from) values ($1,$2,$3,$4,$5,'person') returning id`, [l.charity_name, [key], n.body, n.number, n.suffix])).rows[0].id;
    }
    await q('update statement_lines set read_as=$2, charity_id=$3, decided_by=$4, decided_note=$5 where statement_id=$1', [sid, read_as, cid, who, note]);
    if (cid) await record(q, [{ ...l, read_as, charity_id: cid, paid_at: l.paid_at && new Date(l.paid_at).toISOString() }]);
    await q(`insert into audit_log(who,action,detail) values ($1,'statement_line_settled',$2)`, [who, J({ charity_id: cid, statement_id: sid, read_as, note })]);
  });
}

// The same charity turned up twice, once with only a name. Everything known moves to the record with the number.
async function merge(q, from, to) {
  await q('update statement_lines set charity_id=$2 where charity_id=$1', [from, to]);
  await q(`update charity_routes r set charity_id=$2, status=case when r.status='active' and exists(select 1 from charity_routes o where o.charity_id=$2 and o.status='active' and (o.kind='bank')=(r.kind='bank')) then 'retired' else r.status end where r.charity_id=$1`, [from, to]);
  await q(`update charities t set times_paid=t.times_paid+f.times_paid, last_ref=case when t.last_paid_at is null or f.last_paid_at>t.last_paid_at then f.last_ref else t.last_ref end, last_paid_at=greatest(t.last_paid_at,f.last_paid_at),
    bank_verified_at=greatest(t.bank_verified_at,f.bank_verified_at), web_verified_at=greatest(t.web_verified_at,f.web_verified_at), kyc_done=t.kyc_done or f.kyc_done,
    name_keys=array(select distinct unnest(t.name_keys||f.name_keys)) from charities f where t.id=$2 and f.id=$1`, [from, to]);
  await q('delete from charities where id=$1', [from]);
  await q(`insert into audit_log(who,action,detail) values ('register','records_joined',$1)`, [J({ charity_id: to, joined_from: from })]);
  await attachKnown(q, [to]);
}

// After a register load: gives a number to records that only have a name, if exactly one registered charity has that name.
export async function numberFromRegister(db) {
  return db.tx(async (q) => {
    await q('lock table charities in share row exclusive mode');
    const { rows: open } = await q('select id, name_keys from charities where number is null'); if (!open.length) return 0;
    const { rows: reg } = await q('select regulator,number,suffix,name,other_names from register_entries where registered and suffix=0');
    const byKey = new Map(); for (const r of reg) for (const k of new Set([r.name, ...r.other_names].map(nameKey))) if (k) byKey.set(k, (byKey.get(k) || new Map()).set(idKey(r.regulator, r.number, r.suffix), r));
    const taken = new Map((await q('select id,regulator,number,suffix from charities where number is not null')).rows.map((r) => [idKey(r.regulator, r.number, r.suffix), r.id])), out = [];
    for (const c of open) {
      const hits = new Map(c.name_keys.flatMap((k) => [...(byKey.get(k) || [])])); if (hits.size !== 1) continue;
      const [[k, r]] = hits; if (taken.has(k)) { await merge(q, c.id, taken.get(k)); continue; }
      taken.set(k, c.id);
      out.push({ id: c.id, regulator: r.regulator, number: r.number, suffix: r.suffix, number_from: 'register_name' });
    }
    await setNumbers(q, out); return out.length;
  });
}

// ---------- importing details you already hold ----------
const DET = { name: ['charity name', 'charity', 'payee', 'payee name', 'name'], number: COLS.number, sort: ['sort code', 'sortcode'], acct: ['account number', 'account no', 'account'], holder: ['account name', 'account holder', 'beneficiary name'], link: ['payment page', 'payment link', 'link', 'url'] };

// Bank details arrive as proposed, for a second person. Lines that cannot be placed are reported, never guessed.
export async function importDetails(db, { rows, who, file_name, classify }) {
  const head = (rows[0] || []).map((h) => String(h || '').replace(/^\uFEFF/, '').trim().toLowerCase()), c = Object.fromEntries(Object.entries(DET).map(([k, n]) => [k, head.findIndex((h) => n.includes(h))]));
  if (c.name < 0 && c.number < 0) throw new Error('The file needs a charity name or charity number column.');
  if ((c.sort < 0 || c.acct < 0) && c.link < 0) throw new Error('The file needs sort code and account number columns, or a payment page column.');
  const batch = crypto.randomUUID(), problems = [], add = [], seen = new Set();
  return db.tx(async (q) => {
    await q('lock table charities in share row exclusive mode');
    const b = await book(q), have = Map.groupBy((await q(`select charity_id,kind,sort_code,account_number,link_url from charity_routes where status in ('active','proposed')`)).rows, (r) => r.charity_id);
    let same = 0;
    rows.slice(1).forEach((r, i) => {
      if (!r.some((v) => String(v || '').trim())) return;
      const g = (k) => (c[k] < 0 ? '' : String(r[c[k]] ?? '').trim()), bad = (why) => problems.push({ line: i + 2, name: g('name') || g('number'), why });
      const num = g('number') ? readNumber(g('number')) : null; let hit = num?.number ? b.byNumber.get(idKey(num.body, num.number, num.suffix)) : null;
      if (hit && g('name') && !hit.name_keys.includes(nameKey(g('name'))) && !(b.named(nameKey(g('name'))).length === 0 && bestSimilarity(g('name'), [hit.name]) >= NAME_MATCH)) return bad('The name and number belong to different charities');
      if (!hit && g('name')) { const l = b.named(nameKey(g('name'))); if (l.length > 1) return bad('More than one charity has this name'); hit = l[0]; if (hit && num?.number && hit.number && idKey(num.body, num.number, num.suffix) !== idKey(hit.regulator, hit.number, hit.suffix)) return bad('The name and number belong to different charities'); }
      if (!hit) return bad('No stored record for this charity');
      const old = have.get(hit.id) || [];
      if (g('sort') || g('acct')) {
        const sort = g('sort').replace(/\D/g, ''), acct = g('acct').replace(/\s/g, '');
        if (sort.length !== 6 || !/^\d{8}$/.test(acct)) return bad(/^\d{1,7}$/.test(acct) || sort.length === 5 ? 'A leading zero may have been lost. Sort codes need 6 digits and account numbers 8' : 'The sort code or account number is not valid');
        if (!g('holder')) return bad('No account name');
        if (seen.has(hit.id)) return bad('This charity is in the file twice'); seen.add(hit.id);
        if (old.some((o) => o.kind === 'bank' && o.sort_code === sort && o.account_number === acct)) same++;
        else add.push({ charity_id: hit.id, kind: 'bank', sort_code: sort, account_number: acct, account_name: g('holder').slice(0, 140), status: 'proposed' });
      }
      if (g('link')) {
        let u; try { u = new URL(g('link')); } catch { /* below */ }
        if (!u || u.protocol !== 'https:' || u.username) return bad('The payment page must start https://');
        if (seen.has(`${hit.id}L`)) return bad('This charity is in the file twice'); seen.add(`${hit.id}L`);
        if (old.some((o) => o.link_url === u.href)) same++;
        else { const k = classify(u.href); add.push({ charity_id: hit.id, kind: k?.kind || 'own_link', provider: k?.provider || 'Own website form', link_url: u.href, status: 'active' }); }
      }
      if (!g('sort') && !g('acct') && !g('link')) bad('No details on this line');
    });
    for (const part of chunk(add)) {
      await q(`update charity_routes r set status='retired' from jsonb_to_recordset($1::jsonb) as x(charity_id uuid,kind text,status text) where r.charity_id=x.charity_id and r.status=x.status and (r.kind='bank')=(x.kind='bank')`, [J(part)]);
      await q(`insert into charity_routes(charity_id,kind,provider,sort_code,account_number,account_name,link_url,origin,status,note,batch,added_by)
        select charity_id,kind,provider,sort_code,account_number,account_name,link_url,'person',status,$2,$3,$4 from jsonb_to_recordset($1::jsonb) as x(charity_id uuid,kind text,provider text,sort_code text,account_number text,account_name text,link_url text,status text)`, [J(part), `Imported from ${String(file_name || 'a file').slice(0, 120)}`, batch, who]);
    }
    const out = { batch, bank: add.filter((a) => a.kind === 'bank').length, pages: add.filter((a) => a.kind !== 'bank').length, same, problems };
    await q(`insert into audit_log(who,action,detail) values ($1,'details_imported',$2)`, [who, J({ ...out, problems: problems.length, file_name })]);
    return out;
  });
}
