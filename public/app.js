import { ensureSignedIn, signOut, token } from './auth.js';
import { nameKey } from './vendor/names.js';

const $ = (s, r = document) => r.querySelector(s), main = $('#main'), dlg = $('#detail');
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const gbp = (n) => Number(n || 0).toLocaleString('en-GB', { style: 'currency', currency: 'GBP' });
const when = (d) => new Date(d).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const safeLink = (u) => (/^https?:\/\//i.test(u || '') ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(u)}</a>` : esc(u));
let busy = false, me, runId, stage = null, find = '', page = 0, timer;

const STAGES = [
  ['verified', 'Verified, details stored'], ['verified_needs_details', 'Paid before, details needed'], ['ready_to_pay', 'Ready to pay'], ['approved_needs_kyc', 'Approved, KYC still needed'], ['waiting_for_approval', 'Checked, needs second approval'],
  ['bank_details_found', 'Bank details found'], ['own_site_link_found', 'Payment link on own site'], ['third_party_link_found', 'Third-party page only'], ['nothing_usable', 'Nothing usable found'],
  ['searching', 'Searching now'], ['not_searched', 'Not searched yet'], ['search_failed', 'Search failed'],
  ['own_system', 'On our own system (KYC yes), ignored'], ['waiting_for_register', 'Waiting for register check'], ['register_problem', 'Register problem'], ['number_problem', 'Charity number problem'], ['left_out', 'Left out (tests, zero or negative, do not use)'],
];
const WORDS = {
  matched: 'Matches the register', name_mismatch: 'Name differs from the register', removed: 'Removed from the register', insolvent: 'Insolvent or in administration', not_found: 'Number not on the register', not_checked: 'Not checked yet', confirmed_by_person: 'Match confirmed by a person',
  number_invalid: 'Not a valid charity number', not_on_uk_charity_register: 'Not a UK charity register number', test_row: 'Test row', marked_do_not_use: 'Marked do not use or duplicate', own_system: 'On our own system, ignored', nothing_to_pay: 'Zero or negative amount',
  bank_details: 'Bank details found', own_site_link: 'Payment link found', third_party_link: 'Third-party page found', nothing_found: 'Site read, nothing found', no_website: 'No website found', site_unreachable: 'Website down', site_blocked: 'Website blocks automated reading', site_needs_browser: 'Website needs a full browser',
  verified: 'Verified', not_verified: 'Not verified', active: 'In use', proposed: 'Waiting for second approval', retired: 'No longer used', paid_on_statement: 'Paid on a statement',
  match: 'Match', close_match: 'Close match', no_match: 'No match', unavailable: 'Unavailable',
};
const words = (k) => WORDS[k] || String(k || '').replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase());
const flags = (l) => (l || []).map((f) => `<span class="flag">${esc(words(f))}</span>`).join('');
const can = (r) => ['viewer', 'checker', 'approver', 'admin'].indexOf(me.role) >= ['viewer', 'checker', 'approver', 'admin'].indexOf(r);

function toast(t) { const e = $('#toast'); e.textContent = t; e.className = 'on'; clearTimeout(e.t); e.t = setTimeout(() => { e.className = ''; }, 6000); }
async function api(path, body) {
  const r = await fetch(`/api/${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${await token()}`, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  if (r.status === 401) { await signOut(); return null; }
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Something went wrong.');
  return r.headers.get('content-type').includes('json') ? r.json() : r;
}
async function save(path) {
  const r = await api(path), a = document.createElement('a'); if (!r) return;
  a.href = URL.createObjectURL(await r.blob()); a.download = r.headers.get('content-disposition').match(/"(.+)"/)[1]; a.click(); URL.revokeObjectURL(a.href);
}
const act = (fn) => async (e) => { e?.preventDefault?.(); const b = e?.submitter || e?.currentTarget; if (b?.tagName === 'BUTTON') b.disabled = true; try { await fn(e); } catch (x) { toast(x.message); } finally { if (b?.tagName === 'BUTTON') b.disabled = false; } };
const parse = (file, opts) => new Promise((ok, no) => window.Papa.parse(file, { skipEmptyLines: false, error: no, complete: ok, ...opts }));

const day = (d) => (d ? new Date(d).toLocaleDateString('en-GB', { dateStyle: 'medium' }) : '');
const count = (n, w) => `${num(n)} ${w}${Number(n) === 1 ? '' : 's'}`;
const num = (n) => Number(n || 0).toLocaleString('en-GB');
const flagTag = (f) => `<span class="tag ${esc(f)}">${{ verified: 'Verified', verified_needs_details: 'Verified, details needed', own_system: 'On our own system', paid_not_listed: 'Paid, not on a list yet' }[f] || 'Not verified'}</span>`;
const sort6 = (s) => (s?.length === 6 ? s.replace(/(..)(..)(..)/, '$1-$2-$3') : s);
const payBy = (r) => (r.kind === 'bank' ? `Bank ${esc(sort6(r.sort_code))} ${esc(r.account_number)}` : r.kind ? `${esc(r.provider || 'Payment page')}<br>${safeLink(r.link_url)}` : '');
function tab(name) { clearInterval(timer); runId = null; document.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-current', b.dataset.tab === name ? 'page' : 'false')); }

async function home() {
  tab('home');
  const runs = await api('runs');
  main.innerHTML = `<h1>Payout lists</h1><p class="muted">Upload this month's payout report. Verified charities get their stored details. Only the rest are searched. This tool never sends money.</p>
    ${can('checker') ? '<form class="panel row" id="up"><input type="file" name="file" accept=".csv,text/csv" aria-label="Payout report CSV" required><label class="row"><input type="checkbox" name="auto" checked> Search automatically up to £</label><input type="number" name="max" value="2000" min="1" aria-label="Largest amount to search for"><button class="main">Upload list</button></form>' : ''}
    ${runs.length ? `<div class="scroll"><table><thead><tr><th>File</th><th>Uploaded</th><th>By</th><th class="num">Lines</th><th class="num">Total</th></tr></thead><tbody>${runs.map((r) => `<tr><td><button class="link" data-run="${r.id}">${esc(r.file_name)}</button></td><td>${when(r.created_at)}</td><td>${esc(r.uploaded_by)}</td><td class="num">${r.lines.toLocaleString('en-GB')}</td><td class="num">${gbp(r.total)}</td></tr>`).join('')}</tbody></table></div>` : '<p>No files yet.</p>'}`;
  main.querySelectorAll('[data-run]').forEach((b) => { b.onclick = act(() => openRun(b.dataset.run)); });
  const up = $('#up'); if (up) up.onsubmit = act(async () => {
    const file = up.file.files[0], { data } = await parse(file);
    const { id } = await api('runs', { file_name: file.name, rows: data, auto_search_max: up.auto.checked ? Number(up.max.value) : null }); await openRun(id);
  });
}

async function openRun(id) { tab('home'); runId = id; stage = null; find = ''; page = 0; await drawRun(); clearInterval(timer); timer = setInterval(() => { if (runId && busy && !dlg.open && !document.hidden && !main.contains(document.activeElement?.closest?.('input'))) drawRun().catch(() => {}); }, 8000); }

async function drawRun() {
  const [{ run, stages, loads, settings }, list] = await Promise.all([api(`runs/${runId}`), api(`runs/${runId}/payees?page=${page}${stage ? `&stage=${stage}` : ''}${find ? `&find=${encodeURIComponent(find)}` : ''}`)]);
  const by = Object.fromEntries(stages.map((s) => [s.stage, s])), total = stages.reduce((a, s) => ({ n: a.n + s.lines, v: a.v + Number(s.amount) }), { n: 0, v: 0 });
  const load = (r, label) => { const l = loads.find((x) => x.regulator === r); return `<li>${label}: ${!l ? 'not loaded' : l.state === 'done' ? `${l.rows_kept.toLocaleString('en-GB')} of your charities found, ${when(l.updated_at)}` : l.state === 'failed' ? `<span class="bad">failed: ${esc(l.detail)}</span>` : 'loading…'}</li>`; };
  const waiting = by.not_searched?.lines || 0, open = $('details', main)?.open, lim = $('#lim')?.value || 100, max = $('#max')?.value ?? run.auto_search_max ?? 2000;
  busy = !!by.searching || loads.some((l) => l.state === 'running');
  main.innerHTML = `<button class="link" id="back">All files</button><h1>${esc(run.file_name)}</h1><p class="muted">${total.n.toLocaleString('en-GB')} lines, ${gbp(total.v)} in total${run.auto_search_max ? `. Searching automatically up to ${gbp(run.auto_search_max)}` : ''}</p>
  <div class="stages" role="group" aria-label="Filter by stage">${STAGES.filter(([k]) => by[k]).map(([k, l]) => `<button data-stage="${k}" aria-pressed="${stage === k}"><b>${by[k].lines.toLocaleString('en-GB')}</b><i>${gbp(by[k].amount)}</i><span>${l}</span></button>`).join('')}</div>
  ${can('checker') ? `<div class="panel"><div class="row"><h3>Search</h3><label>Largest <input id="lim" type="number" min="1" max="20000" value="${esc(lim)}"></label><label>up to £<input id="max" type="number" min="1" value="${esc(Number(max) || '')}" placeholder="no limit"></label><button class="main" id="go" ${waiting ? '' : 'disabled'}>Search for ways to pay</button>
    ${can('admin') ? `<button id="pause">${settings.crawl_paused ? 'Resume searching' : 'Pause searching'}</button>` : ''}<span class="muted">${waiting.toLocaleString('en-GB')} matched and not searched yet</span></div>
    <p class="row"><button data-x="workbook">Download payment routes (Excel)</button><span class="muted">Every way to pay each charity, in fallback order</span></p>
    <details ${open || !loads.length ? 'open' : ''}><summary>Registers and downloads</summary><ul class="plain">${load('CCEW', 'England and Wales')}${load('OSCR', 'Scotland')}${load('CCNI', 'Northern Ireland')}</ul>
      <div class="row"><button id="ccew">Load England and Wales register</button>${can('admin') ? '<label>Or a register CSV for <select id="reg"><option value="OSCR">Scotland</option><option value="CCNI">Northern Ireland</option><option value="CCEW">England and Wales</option></select></label><input type="file" id="regfile" accept=".csv" aria-label="Register CSV">' : ''}</div>
      <p class="row"><button data-x="all">Download all results</button><button data-x="contact">Download charities to contact</button>${can('approver') ? '<button data-x="pay">Download ready to pay</button>' : ''}</p>
      ${can('admin') ? `<label class="row"><input type="checkbox" id="links" ${settings.allow_link_payments ? 'checked' : ''}> Compliance has agreed that payment links can be approved</label>` : ''}</details></div>` : ''}
  <form class="row" id="find"><input name="q" type="search" value="${esc(find)}" placeholder="Name or number" aria-label="Find a charity"><button>Find</button>${stage || find ? '<button type="button" id="clear">Show all</button>' : ''}</form>
  <div class="scroll"><table><thead><tr><th>Charity</th><th>Number</th><th class="num">Amount</th><th>Register</th><th>Best way found</th><th class="num">Score</th><th>KYC</th></tr></thead><tbody>
  ${list.rows.map((r) => `<tr><td><button class="link" data-id="${r.id}">${esc(r.name || '(no name)')}</button>${r.register_name && r.match === 'name_mismatch' ? `<br><span class="muted">Register: ${esc(r.register_name)}</span>` : ''}<br>${flags(r.flags)}</td><td>${esc(r.number || r.number_supplied)}</td><td class="num">${gbp(r.amount)}</td><td>${esc(words(r.intake === 'ready' ? r.match : r.intake))}</td>
    <td>${r.stage === 'verified' ? `${flagTag('verified')} ` : r.stage === 'verified_needs_details' ? `${flagTag('verified_needs_details')} ` : ''}${r.kind === 'bank' ? `Bank ${r.sort_code} ${r.account_number}` : r.kind ? esc(r.provider) : esc(['queued', 'running'].includes(r.crawl) ? 'Searching…' : r.outcome ? words(r.outcome) : '')}</td><td class="num">${r.confidence ?? ''}</td><td>${r.kyc_done ? '<span class="good">Done</span>' : 'No'}</td></tr>`).join('') || '<tr><td colspan="7">Nothing here.</td></tr>'}</tbody></table></div>
  <p class="row"><button id="prev" ${page ? '' : 'disabled'}>Previous</button><span>${list.total ? `${page * 50 + 1} to ${Math.min(list.total, page * 50 + 50)} of ${list.total.toLocaleString('en-GB')}` : ''}</span><button id="next" ${(page + 1) * 50 < list.total ? '' : 'disabled'}>Next</button></p>`;

  const on = (id, fn, ev = 'onclick') => { const e = $(id); if (e) e[ev] = act(fn); };
  on('#back', home); on('#prev', () => { page--; return drawRun(); }); on('#next', () => { page++; return drawRun(); });
  on('#clear', () => { stage = null; find = ''; page = 0; return drawRun(); });
  on('#find', (e) => { find = e.target.q.value.trim(); page = 0; return drawRun(); }, 'onsubmit');
  main.querySelectorAll('[data-stage]').forEach((b) => { b.onclick = act(() => { stage = stage === b.dataset.stage ? null : b.dataset.stage; page = 0; return drawRun(); }); });
  main.querySelectorAll('[data-id]').forEach((b) => { b.onclick = act(() => detail(b.dataset.id)); });
  on('#go', async () => { const { queued } = await api(`runs/${runId}/search`, { limit: Number($('#lim').value), max_amount: Number($('#max').value) || null }); toast(queued ? `Searching ${queued} charities, largest amounts first.` : 'Nothing to search. Every matching charity is verified or already searched.'); await drawRun(); });
  on('#pause', async () => { await api('settings', { key: 'crawl_paused', value: !settings.crawl_paused }); await drawRun(); });
  on('#ccew', async () => { await api('register/CCEW/refresh', {}); toast('Loading the register. This can take a few minutes.'); busy = true; });
  on('#regfile', async (e) => { const n = await importRegister($('#reg').value, e.target.files[0]); toast(`${n} of your charities found in that register.`); await drawRun(); }, 'onchange');
  on('#links', async (e) => { await api('settings', { key: 'allow_link_payments', value: e.target.checked }); }, 'onchange');
  main.querySelectorAll('[data-x]').forEach((b) => { b.onclick = act(() => save(`runs/${runId}/export/${b.dataset.x}`)); });
}

async function importRegister(reg, file) {
  const ask = await api(`register/${reg}/needed`), need = new Set(ask.numbers), names = new Set(ask.names);
  const pick = (row, names) => { for (const n of names) if (row[n]?.trim()) return row[n].trim(); return null; };
  const entries = [];
  await parse(file, { header: true, skipEmptyLines: true, transformHeader: (h) => h.replace(/^\uFEFF/, '').trim().toLowerCase().replaceAll('_', ' '), step: ({ data: r }) => {
    let number = pick(r, ['charity number', 'reg charity number', 'registered charity number', 'number']) || '';
    number = reg === 'OSCR' ? `SC${number.replace(/\D/g, '').padStart(6, '0')}` : number.replace(/\D/g, '');
    const suffix = Number(pick(r, ['sub charity number', 'linked charity number', 'suffix'])) || 0;
    const nm = [pick(r, ['charity name', 'name']), pick(r, ['known as', 'other names', 'working name'])];
    if (!need.has(number) && !nm.some((x) => x && names.has(nameKey(x)))) return;
    const status = pick(r, ['charity status', 'status', 'charity registration status']);
    entries.push({ number, suffix, name: pick(r, ['charity name', 'name']), other_names: [pick(r, ['known as', 'other names', 'working name'])].filter(Boolean), registered: !/remov|ceas|deregist/i.test(status || ''), status_text: status,
      website: pick(r, ['website', 'charity contact web']), email: pick(r, ['email', 'charity contact email']), phone: pick(r, ['telephone', 'phone', 'charity contact phone']), income: Number((pick(r, ['most recent year income', 'total income', 'latest income', 'income']) || '').replace(/[£,]/g, '')) || null });
  } });
  return (await api(`register/${reg}/import`, { entries })).kept;
}

async function detail(id) {
  const { payee: p, findings, history } = await api(`payees/${id}`), r = p.register;
  const finding = (f) => `<section class="finding ${f.status}"><div class="row"><h3>${f.kind === 'bank' ? 'Bank details' : f.kind === 'own_link' ? `Payment link: ${esc(f.provider)}` : `Third party: ${esc(f.provider)}`}</h3><span class="muted">Score ${f.confidence}</span><span class="${f.status === 'approved' ? 'good' : f.status === 'rejected' ? 'bad' : ''}">${esc(words(f.status))}</span></div>
    ${f.kind === 'bank' ? `<p class="bank">${esc(f.sort_code.length === 6 ? f.sort_code.replace(/(..)(..)(..)/, '$1-$2-$3') : f.sort_code)} &nbsp; ${esc(f.account_number)}</p><p>Account name: ${f.account_name ? esc(f.account_name) : 'not shown on the page'}</p>` : `<p>${safeLink(f.link_url)}</p>`}
    ${flags(f.flags)}${f.evidence ? `<blockquote>${esc(f.evidence)}</blockquote>` : ''}<p class="muted">Found on ${safeLink(f.source_url)}, ${when(f.found_at)}</p>
    ${f.checked_by ? `<p>Checked by ${esc(f.checked_by)}: ${f.cop_result ? `name check ${esc(words(f.cop_result).toLowerCase())}, ` : ''}${f.confirmed_with_charity ? 'confirmed with the charity' : 'not confirmed with the charity'}. ${esc(f.check_note)}</p>` : ''}
    ${can('checker') && f.status === 'candidate' ? `<form data-check="${f.id}">${f.kind === 'bank' ? '<label class="field">Confirmation of Payee result<select name="cop" required><option value="">Choose…</option><option value="match">Match</option><option value="close_match">Close match</option><option value="no_match">No match</option><option value="unavailable">Unavailable</option></select></label>' : ''}
      <label class="row"><input type="checkbox" name="confirmed"> Confirmed with the charity, using contact details from the register</label><label class="field">What you checked and who you spoke to<textarea name="note" rows="2" required></textarea></label><button class="main">Save check</button></form>` : ''}
    ${can('approver') && f.status === 'checked' ? `<button class="main" data-approve="${f.id}" ${f.checked_by === me.email ? 'disabled' : ''}>Approve</button> ${f.checked_by === me.email ? '<span class="muted">Someone else must approve what you checked</span>' : ''}` : ''}
    ${can('checker') && f.status !== 'rejected' ? `<details><summary>Reject</summary><form data-reject="${f.id}"><label class="field">Why<input name="note" required></label><button>Reject</button></form></details>` : ''}</section>`;
  dlg.innerHTML = `<form method="dialog"><button>Close</button></form><h1>${esc(p.name)}</h1><p>${esc(p.number || p.number_supplied)}, line ${p.line_no}, <strong>${gbp(p.amount)}</strong></p><p>${flagTag(p.flag)} ${p.charity_id ? `<button class="link" id="torec">Open the stored record</button>` : ''}</p>${flags(p.flags)}
    ${p.unlabelled_values ? `<p>Extra values on this line of your file, with no heading: <strong>${esc(p.unlabelled_values)}</strong>. Not used by the tool.</p>` : ''}
    <h2>Register</h2><p>${esc(words(p.intake === 'ready' ? p.match : p.intake))}${p.match_note ? `: ${esc(p.match_note)}` : ''}</p>${r ? `<p>${esc(r.name)}${r.other_names.length ? ` (also ${esc(r.other_names.join(', '))})` : ''}<br>${[r.email, r.phone].filter(Boolean).map(esc).join(', ')}<br>${safeLink(p.website || r.website)}${r.income != null ? `<br>Latest income ${gbp(r.income)}` : ''}</p>` : ''}
    ${can('checker') && p.match === 'name_mismatch' ? '<form data-act="confirm-match"><label class="field">How do you know this is the same charity?<input name="note" required></label><button>Confirm match</button></form>' : ''}
    <h2>Ways to pay</h2>${findings.map(finding).join('') || `<p>${esc(p.outcome ? words(p.outcome) : 'Not searched yet.')}</p>`}
    ${can('checker') && !p.kyc_done ? '<h2>KYC</h2><form data-act="kyc"><label class="field">KYC is not done. Reference for the completed check<input name="note" required></label><button>Mark KYC done</button></form>' : ''}
    <h2>Pages read</h2><ul class="plain">${p.crawl_log.map((l) => `<li>${safeLink(l.url)}<br><span class="muted">${esc(l.result)}</span></li>`).join('') || '<li>None</li>'}</ul>${p.last_error ? `<p class="bad">${esc(p.last_error)}</p>` : ''}
    ${can('checker') && p.crawl !== 'not_queued' ? '<form data-act="search-again"><button>Search again</button></form>' : ''}
    <h2>History</h2><ul class="plain">${history.map((h) => `<li>${when(h.at)}: ${esc(words(h.action))}, ${esc(h.who)}${h.detail.note ? `<br><span class="muted">${esc(h.detail.note)}</span>` : ''}</li>`).join('') || '<li>None</li>'}</ul>`;
  const again = async () => { await detail(id); await drawRun(); };
  dlg.querySelectorAll('[data-check]').forEach((f) => { f.onsubmit = act(async () => { await api(`findings/${f.dataset.check}/check`, { cop: f.cop?.value, confirmed: f.confirmed.checked, note: f.note.value }); await again(); }); });
  dlg.querySelectorAll('[data-reject]').forEach((f) => { f.onsubmit = act(async () => { await api(`findings/${f.dataset.reject}/reject`, { note: f.note.value }); await again(); }); });
  dlg.querySelectorAll('[data-approve]').forEach((b) => { b.onclick = act(async () => { await api(`findings/${b.dataset.approve}/approve`, {}); await again(); }); });
  dlg.querySelectorAll('[data-act]').forEach((f) => { f.onsubmit = act(async () => { await api(`payees/${id}/${f.dataset.act}`, { note: f.note?.value }); await again(); }); });
  if ($('#torec', dlg)) $('#torec', dlg).onclick = act(() => record(p.charity_id));
  if (!dlg.open) dlg.showModal();
}

// ---------- statements ----------
async function statements() {
  tab('statements');
  const list = await api('statements');
  main.innerHTML = `<h1>Statements</h1><p class="muted">After the payments are made, upload the statement report. Charities paid through a website or by bank transfer are marked verified.</p>
    ${can('checker') ? '<form class="panel row" id="up"><input type="file" name="file" accept=".csv,text/csv" aria-label="Statement report CSV" required><button class="main">Upload statement</button></form>' : ''}
    ${list.length ? `<div class="scroll"><table><thead><tr><th>File</th><th>Uploaded</th><th>By</th><th class="num">Lines</th><th class="num">New lines</th><th class="num">To settle</th></tr></thead><tbody>${list.map((s) => `<tr><td><button class="link" data-s="${s.id}">${esc(s.file_name)}</button></td><td>${when(s.created_at)}</td><td>${esc(s.uploaded_by)}</td><td class="num">${num(s.lines)}</td><td class="num">${num(s.new_lines)}</td><td class="num">${num(s.to_settle)}</td></tr>`).join('')}</tbody></table></div>` : '<p>No statements yet.</p>'}`;
  main.querySelectorAll('[data-s]').forEach((b) => { b.onclick = act(() => statement(b.dataset.s)); });
  const up = $('#up'); if (up) up.onsubmit = act(async () => {
    const file = up.file.files[0], { data } = await parse(file); const { id } = await api('statements', { file_name: file.name, rows: data }); await statement(id);
  });
}

async function statement(id) {
  tab('statements');
  const { upload: u, counts, flagged, review, repeated } = await api(`statements/${id}`), c = Object.fromEntries(counts.map((x) => [x.read_as, x])), f = Object.fromEntries(flagged.map((x) => [x.flag, x]));
  const noNumber = flagged.reduce((a, x) => a + x.no_number, 0), box = (k, l) => (c[k] ? `<div><b>${num(c[k].lines)}</b><i>${c[k].amount != null ? gbp(c[k].amount) : ''}</i><span>${l}</span></div>` : '');
  main.innerHTML = `<button class="link" id="back">All statements</button><h1>${esc(u.file_name)}</h1><p class="muted">${num(u.lines)} lines${u.new_lines < u.lines ? `, of which ${num(u.lines - u.new_lines)} were already on an earlier upload` : ''}</p>
    <div class="stages">${box('bank', 'Paid by bank transfer')}${box('website', 'Paid via website')}${box('review', 'To settle by hand')}${box('not_uk', 'Overseas or GoodStack, not used')}${box('dismissed', 'Dismissed')}</div>
    <div class="panel"><h3>Charities on this statement</h3><p>${flagTag('verified')} ${num(f.verified?.n)} with stored details. Not searched again.</p><p>${flagTag('verified_needs_details')} ${num(f.verified_needs_details?.n)} paid, but the statement does not say which account or page was used. ${f.verified_needs_details ? '<button class="link" id="need">Add the details</button>' : ''}</p>
      ${f.own_system ? `<p>${flagTag('own_system')} ${num(f.own_system.n)} ignored.</p>` : ''}${f.paid_not_listed ? `<p>${flagTag('paid_not_listed')} ${num(f.paid_not_listed.n)} have never been on a list for this tool. Nothing to do. If one appears on a later list, it is recognised as paid before.</p>` : ''}
      ${noNumber ? `<p class="muted">${num(noNumber)} have no charity number yet${u.has_numbers ? '' : ', because the export does not include it'}. They are matched by name against the register and each new list.</p>` : ''}</div>
    ${review.length ? `<h2>To settle by hand</h2>${review.map((r) => `<section class="finding"><h3>${esc(r.charity_name)}</h3><p>${r.amount != null ? gbp(r.amount) : ''}, ${esc(r.statement_id)}. References: ${esc(r.charity_ref)} and ${esc(r.givestar_ref)}</p><p>${esc(r.reason)}</p>
      ${can('checker') ? `<form class="row" data-settle="${esc(r.statement_id)}"><select name="as" aria-label="How it was paid" required><option value="">How was it paid?</option><option value="bank">Bank transfer</option><option value="website">Website</option><option value="dismissed">Do not use this line</option></select><input name="number" placeholder="Charity number paid" aria-label="Charity number paid" value="${esc(r.number_supplied || '')}"><input name="note" placeholder="How you know" aria-label="How you know" required><button>Save</button></form>` : ''}</section>`).join('')}` : ''}
    ${repeated.length ? `<h2>References used for more than one charity</h2><p class="muted">Worth correcting in the platform. It does not affect the verified flags.</p><ul class="plain">${repeated.map((r) => `<li><strong>${esc(r.ref)}</strong>: ${esc(r.charities.join(', '))}</li>`).join('')}</ul>` : ''}`;
  $('#back').onclick = act(statements); if ($('#need')) $('#need').onclick = act(() => { rf = 'verified_needs_details'; rq = ''; rp = 0; return records(); });
  main.querySelectorAll('[data-settle]').forEach((x) => { x.onsubmit = act(async () => { await api(`statement-lines/${encodeURIComponent(x.dataset.settle)}/settle`, { read_as: x.as.value, number: x.number.value, note: x.note.value }); await statement(id); }); });
}

// ---------- charity records ----------
let rf = null, rq = '', rp = 0;
async function records() {
  tab('records');
  const [d, waiting] = await Promise.all([api(`charities?page=${rp}${rf ? `&flag=${rf}` : ''}${rq ? `&find=${encodeURIComponent(rq)}` : ''}`), api('details')]);
  main.innerHTML = `<h1>Charity records</h1><p class="muted">One permanent record per charity, kept from month to month.</p>
    <div class="stages" role="group" aria-label="Filter by flag">${[['verified', 'Verified, details stored'], ['verified_needs_details', 'Verified, details needed'], ['not_verified', 'Not verified'], ['paid_not_listed', 'Paid, not on a list yet'], ['own_system', 'On our own system, ignored']].filter(([k]) => d.counts[k] || rf === k || k.startsWith('verified')).map(([k, l]) => `<button data-f="${k}" aria-pressed="${rf === k}"><b>${num(d.counts[k])}</b><i></i><span>${l}</span></button>`).join('')}</div>
    ${can('checker') ? `<div class="panel"><div class="row"><h3>Add details in bulk</h3><button id="needed">Download charities needing details</button><input type="file" id="det" accept=".csv,text/csv" aria-label="Completed details CSV"></div><p class="muted">Fill in the account or payment page used, then upload it here. Format the sort code and account number columns as text so leading zeros are kept.</p><div id="detout"></div></div>` : ''}
    ${waiting.map((w) => `<div class="panel row"><span><strong>Bank details waiting for approval: ${num(w.n)}.</strong> ${esc(w.note)}, by ${esc(w.added_by)}, ${when(w.added_at)}</span>${can('approver') ? `<button class="main" data-batch="${w.batch}" ${w.added_by === me.email ? 'disabled' : ''}>Approve all ${num(w.n)}</button>${w.added_by === me.email ? '<span class="muted">Someone else must approve these</span>' : ''}` : ''}</div>`).join('')}
    <form class="row" id="find"><input name="q" type="search" value="${esc(rq)}" placeholder="Name or number" aria-label="Find a charity"><button>Find</button></form>
    <div class="scroll"><table><thead><tr><th>Charity</th><th>Number</th><th>Flag</th><th>Stored details</th><th>Last paid</th><th class="num">Times paid</th></tr></thead><tbody>${d.rows.map((r) => `<tr><td><button class="link" data-c="${r.id}">${esc(r.name)}</button></td><td>${esc(r.number || 'Not known yet')}</td><td>${flagTag(r.flag)}${r.waiting ? '<br><span class="muted">Bank details waiting for approval</span>' : ''}</td><td>${payBy(r)}</td><td>${day(r.last_paid_at)}<br><span class="muted">${esc(r.last_ref)}</span></td><td class="num">${num(r.times_paid)}</td></tr>`).join('') || '<tr><td colspan="6">Nothing here.</td></tr>'}</tbody></table></div>
    <p class="row"><button id="prev" ${rp ? '' : 'disabled'}>Previous</button><span>${d.total ? `${rp * 50 + 1} to ${Math.min(d.total, rp * 50 + 50)} of ${num(d.total)}` : ''}</span><button id="next" ${(rp + 1) * 50 < d.total ? '' : 'disabled'}>Next</button></p>`;
  main.querySelectorAll('[data-f]').forEach((b) => { b.onclick = act(() => { rf = rf === b.dataset.f ? null : b.dataset.f; rp = 0; return records(); }); });
  main.querySelectorAll('[data-c]').forEach((b) => { b.onclick = act(() => record(b.dataset.c)); });
  $('#find').onsubmit = act(async (e) => { rq = e.target.q.value.trim(); rp = 0; await records(); });
  main.querySelectorAll('[data-batch]').forEach((b) => { b.onclick = act(async () => { const { approved } = await api(`details/${b.dataset.batch}/approve`, {}); toast(`${approved} bank details approved.`); await records(); }); });
  if ($('#needed')) $('#needed').onclick = act(() => save('details/needed'));
  if ($('#det')) $('#det').onchange = act(async (e) => {
    const file = e.target.files[0], { data } = await parse(file), o = await api('details', { file_name: file.name, rows: data }); await records();
    $('#detout').innerHTML = `<p><strong>Bank details sent for approval: ${num(o.bank)}. Payment pages stored: ${num(o.pages)}${o.same ? `. Already stored: ${num(o.same)}` : ''}.</strong></p>${o.problems.length ? `<p class="bad">${count(o.problems.length, 'line')} not used:</p><ul class="plain">${o.problems.slice(0, 200).map((p) => `<li>Line ${p.line}, ${esc(p.name)}: ${esc(p.why)}</li>`).join('')}</ul>` : ''}`;
  });
  $('#prev').onclick = act(() => { rp--; return records(); }); $('#next').onclick = act(() => { rp++; return records(); });
}

async function record(id) {
  const { charity: c, routes, options, paid, history } = await api(`charities/${id}`), r = c.register, how = [c.bank_verified_at && `bank transfer, last ${day(c.bank_verified_at)}`, c.web_verified_at && `website, last ${day(c.web_verified_at)}`].filter(Boolean).join('; ');
  const show = (x) => (x.kind === 'bank' ? `<p class="bank">${esc(sort6(x.sort_code))} &nbsp; ${esc(x.account_number)}</p><p>Account name: ${esc(x.account_name || 'not shown')}</p>` : `<p><strong>${esc(x.provider || 'Payment page')}</strong><br>${safeLink(x.link_url)}</p>`);
  const why = '<label class="field">How you know these were the details used<input name="note" required></label>';
  dlg.innerHTML = `<form method="dialog"><button>Close</button></form><h1>${esc(c.name)}</h1><p>${esc(c.number || 'Charity number not known yet')} ${flagTag(c.flag)}</p>
    ${how ? `<p>Paid by ${esc(how)}. Paid ${num(c.times_paid)} ${c.times_paid === 1 ? 'time' : 'times'}.</p>` : '<p>No payment seen on a statement.</p>'}${c.flag_removed_note ? `<p class="bad">Flag removed ${day(c.flag_removed_at)}: ${esc(c.flag_removed_note)}</p>` : ''}
    ${r && (!r.registered || r.insolvency) ? `<p class="bad">${esc(r.insolvency || 'Removed from the register')}. Do not pay.</p>` : ''}
    <h2>Stored details</h2>${routes.map((x) => `<section class="finding ${x.status === 'retired' ? 'rejected' : ''}"><div class="row"><span class="${x.status === 'active' ? 'good' : ''}">${esc(words(x.status))}</span>${x.id === c.route_id ? '<span class="muted">Used for payment</span>' : ''}</div>${show(x)}<p class="muted">${x.added_by === 'statement' ? 'Stored automatically: the only page on file when it was paid' : `Added by ${esc(x.added_by)}`}${x.approved_by ? `, approved by ${esc(x.approved_by)}` : ''}${x.note ? `. ${esc(x.note)}` : ''}</p>
      ${x.status === 'proposed' && can('approver') ? `<button class="main" data-ok="${x.id}" ${x.added_by === me.email ? 'disabled' : ''}>Approve</button> ${x.added_by === me.email ? '<span class="muted">Someone else must approve bank details you added</span>' : ''}` : ''}</section>`).join('') || '<p>None yet.</p>'}
    ${can('checker') ? `${options.length ? `<h2>Found by the search</h2>${options.map((o) => `<section class="finding">${show(o)}${flags(o.flags)}<p class="muted">Found on ${safeLink(o.source_url)}</p><details><summary>These are the details we used</summary><form data-use="${o.id}">${why}<button>Store</button></form></details></section>`).join('')}` : ''}
    <details><summary>Add bank details</summary><form data-new="bank"><label class="field">Account name<input name="account_name" required></label><label class="field">Sort code<input name="sort_code" inputmode="numeric" required></label><label class="field">Account number<input name="account_number" inputmode="numeric" required></label>${why}<button>Send for approval</button></form></details>
    <details><summary>Add a payment page</summary><form data-new="link"><label class="field">Page address<input name="link_url" type="url" placeholder="https://" required></label>${why}<button>Store</button></form></details>
    ${c.bank_verified_at || c.web_verified_at ? '<details><summary>Remove the verified flag</summary><form id="unv"><label class="field">Why, for example the payment was returned<input name="note" required></label><button>Remove flag</button></form></details>' : ''}` : ''}
    <h2>Payments seen</h2><ul class="plain">${paid.map((p) => `<li>${day(p.paid_at)}: ${gbp(p.amount)}, ${p.read_as === 'bank' ? 'bank transfer' : 'website'}${p.statement_type === 'GiftAid' ? ', Gift Aid' : ''}<br><span class="muted">${esc(p.statement_id)}, ${esc(p.charity_ref)}</span></li>`).join('') || '<li>None</li>'}</ul>
    <h2>History</h2><ul class="plain">${history.map((h) => `<li>${when(h.at)}: ${esc(words(h.action))}, ${esc(h.who)}${h.detail.note ? `<br><span class="muted">${esc(h.detail.note)}</span>` : ''}</li>`).join('') || '<li>None</li>'}</ul>`;
  const again = async () => { await record(id); if (runId) await drawRun(); else if ($('[data-f]')) await records(); };
  dlg.querySelectorAll('[data-ok]').forEach((b) => { b.onclick = act(async () => { await api(`routes/${b.dataset.ok}/approve`, {}); await again(); }); });
  dlg.querySelectorAll('[data-use]').forEach((f) => { f.onsubmit = act(async () => { await api(`charities/${id}/route`, { finding_id: f.dataset.use, note: f.note.value }); await again(); }); });
  dlg.querySelectorAll('[data-new]').forEach((f) => { f.onsubmit = act(async () => { await api(`charities/${id}/route`, { kind: f.dataset.new, ...Object.fromEntries(new FormData(f)) }); await again(); }); });
  if ($('#unv', dlg)) $('#unv', dlg).onsubmit = act(async (e) => { await api(`charities/${id}/unverify`, { note: e.target.note.value }); await again(); });
  dlg.scrollTop = 0; if (!dlg.open) dlg.showModal();
}


try {
  await ensureSignedIn(main); me = await api('me');
  $('#nav').innerHTML = `<button class="tab" data-tab="home">Payout lists</button><button class="tab" data-tab="statements">Statements</button><button class="tab" data-tab="records">Charity records</button><span class="muted">${esc(me.email)}</span><button id="out">Sign out</button>`; $('#out').onclick = signOut;
  const go = { home, statements, records: () => { rf = null; rq = ''; rp = 0; return records(); } }; document.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = act(() => go[b.dataset.tab]()); });
  await home();
} catch (e) { main.innerHTML = `<p class="bad">${esc(e.message)}</p>`; }
