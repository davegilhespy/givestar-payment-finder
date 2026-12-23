import { Unzip, UnzipInflate } from 'fflate';
import { matchToRegister } from './intake.mjs';
import { nameKey } from './names.mjs';
import { numberFromRegister, queueAuto } from './records.mjs';

const BASE = process.env.CCEW_EXTRACT_BASE || 'https://ccewuksprdoneregsadata1.blob.core.windows.net/data/json';

// Splits a very large JSON array into objects as it arrives, so the whole file is never held in memory.
export function objectSplitter(onObject) {
  let buf = '', depth = 0, inStr = false, esc = false, start = -1, i = 0;
  return (chunk) => {
    buf += chunk;
    for (; i < buf.length; i++) {
      const c = buf.charCodeAt(i);
      if (inStr) { if (esc) esc = false; else if (c === 92) esc = true; else if (c === 34) inStr = false; continue; }
      if (c === 34) inStr = true;
      else if (c === 123) { if (depth++ === 0) start = i; }
      else if (c === 125 && --depth === 0) { onObject(JSON.parse(buf.slice(start, i + 1))); start = -1; }
    }
    if (start < 0) { buf = ''; i = 0; } else if (start > 0) { buf = buf.slice(start); i -= start; start = 0; }
  };
}

export async function streamZipJson(body, onObject) {
  const dec = new TextDecoder(); const split = objectSplitter(onObject); let failure = null, n = 0;
  const unzip = new Unzip((f) => { f.ondata = (err, data, final) => { if (err) failure = err; else split(dec.decode(data, { stream: !final })); }; f.start(); });
  unzip.register(UnzipInflate);
  for await (const chunk of body) { n += chunk.length; unzip.push(new Uint8Array(chunk)); if (failure) throw failure; }
  unzip.push(new Uint8Array(0), true);
  if (failure) throw failure;
  return n;
}

const getZip = async (name) => { const r = await fetch(`${BASE}/publicextract.${name}.zip`); if (!r.ok) throw new Error(`Charity Commission download failed: ${name}, HTTP ${r.status}`); return r.body; };

const yes = (v) => v === true || /^(true|1|yes|t)$/i.test(String(v ?? ''));
// Keeps charities that appear in an uploaded list, and those whose name matches a stored record that has no number yet.
export async function loadCcew(db, { open = getZip } = {}) {
  await setLoad(db.q, 'CCEW', 'running', null, 'Reading the Charity Commission register');
  try {
    const { rows } = await db.q(`select distinct number, suffix from payees where body='CCEW' and intake<>'own_system'`);
    const stored = (await db.q(`select number, suffix from charities where regulator='CCEW' and not own_system`)).rows;
    const want = new Set([...rows, ...stored].map((r) => `${r.number}-${r.suffix}`)), keep = new Map();
    const names = new Set((await db.q('select distinct unnest(name_keys) as k from charities where number is null and not own_system')).rows.map((r) => r.k));
    if (names.size) await streamZipJson(await open('charity_other_names'), (o) => { if (!o.linked_charity_number && names.has(nameKey(o.charity_name))) want.add(`${o.registered_charity_number}-0`); });
    let seen = 0;
    await streamZipJson(await open('charity'), (o) => {
      seen++;
      const k = `${o.registered_charity_number}-${o.linked_charity_number || 0}`; if (!want.has(k) && !(names.size && !o.linked_charity_number && names.has(nameKey(o.charity_name)))) return;
      keep.set(k, { number: String(o.registered_charity_number), suffix: o.linked_charity_number || 0, name: o.charity_name, other_names: [], registered: /^registered$/i.test(o.charity_registration_status || ''),
        status_text: o.charity_registration_status, website: o.charity_contact_web, email: o.charity_contact_email, phone: o.charity_contact_phone, income: o.latest_income,
        insolvency: yes(o.charity_in_administration) ? 'In administration' : yes(o.charity_insolvent) ? 'Insolvent' : null });
    });
    if (seen < 1000) throw new Error(`The register file looks incomplete (${seen} charities)`);
    await streamZipJson(await open('charity_other_names'), (o) => { keep.get(`${o.registered_charity_number}-${o.linked_charity_number || 0}`)?.other_names.push(o.charity_name); });
    await saveEntries(db, 'CCEW', [...keep.values()]);
    return keep.size;
  } catch (e) { await setLoad(db.q, 'CCEW', 'failed', null, e.message); throw e; }
}

const setLoad = (q, regulator, state, kept, detail) => q(`insert into register_loads(regulator,state,rows_kept,detail) values ($1,$2,$3,$4)
  on conflict (regulator) do update set state=$2, rows_kept=$3, detail=$4, updated_at=now()`, [regulator, state, kept, detail]);

export async function saveEntries(db, regulator, list) {
  for (let i = 0; i < list.length; i += 500) await db.q(`insert into register_entries(regulator,number,suffix,name,other_names,registered,status_text,website,email,phone,income,insolvency)
    select $1, number, coalesce(suffix,0), name, array(select jsonb_array_elements_text(coalesce(other_names,'[]'))), registered, status_text, website, email, phone, income, insolvency
    from jsonb_to_recordset($2::jsonb) as x(number text, suffix int, name text, other_names jsonb, registered boolean, status_text text, website text, email text, phone text, income numeric, insolvency text)
    on conflict (regulator,number,suffix) do update set name=excluded.name, other_names=excluded.other_names, registered=excluded.registered, status_text=excluded.status_text,
      website=excluded.website, email=excluded.email, phone=excluded.phone, income=excluded.income, insolvency=excluded.insolvency, loaded_at=now()`, [regulator, JSON.stringify(list.slice(i, i + 500))]);
  await numberFromRegister(db);
  await rematch(db, regulator, true);
  await queueAuto(db);
  await setLoad(db.q, regulator, 'done', list.length, null);
}

// complete=true means the whole register was just read, so a charity that is missing really is missing.
export async function rematch(db, regulator, complete) {
  const { rows } = await db.q(`select p.id, p.name as payee_name, p.amount, p.flags, p.match as was, c.match_confirmed, r.name, r.other_names, r.registered, r.income, r.insolvency
    from payees p left join register_entries r on r.regulator=p.body and r.number=p.number and r.suffix=p.suffix
    left join charities c on c.id=p.charity_id where p.body=$1 and p.intake='ready'`, [regulator]);
  const out = [];
  for (const r of rows) {
    if (!r.name && !complete) continue;
    const m = matchToRegister({ name: r.payee_name, amount: r.amount }, r.name ? r : null);
    // A person's confirmation settles a different name. It never hides a removal or an insolvency.
    if (m.match === 'name_mismatch' && (r.was === 'confirmed_by_person' || r.match_confirmed)) m.match = 'confirmed_by_person';
    const flags = [...new Set([...r.flags.filter((f) => f !== 'large_against_charity_income'), ...m.flags])];
    out.push({ id: r.id, match: m.match, register_name: r.name, flags });
  }
  for (let i = 0; i < out.length; i += 1000) await db.q(`update payees p set match=x.match, register_name=x.register_name, flags=array(select jsonb_array_elements_text(x.flags))
    from jsonb_to_recordset($1::jsonb) as x(id uuid, match text, register_name text, flags jsonb) where p.id=x.id`, [JSON.stringify(out.slice(i, i + 1000))]);
}
