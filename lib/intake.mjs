import { bestSimilarity, NAME_MATCH } from './names.mjs';

const looksLikeNumber = (s) => /^(SC[0O]?\d{5,6}|NIC?\d{6}|\d{6,7})$/i.test(s.trim());

export function readNumber(raw) {
  const s = String(raw || '').trim().toUpperCase();
  const flags = [];
  const out = (body, number, suffix = 0) => ({ body, number, suffix, flags });
  let m;
  if ((m = s.match(/^SC([0O]?)(\d{5,6})$/))) {
    if (m[1] === 'O') flags.push('number_letter_o_corrected');
    return out('OSCR', 'SC' + m[2].padStart(6, '0'));
  }
  if ((m = s.match(/^NIC?(\d{6})$/))) return out('CCNI', m[1]);
  if (/^10\d{4}$/.test(s)) { flags.push('assumed_northern_ireland'); return out('CCNI', s); }
  if (/^([2-9]\d{5}|1\d{6})$/.test(s)) return out('CCEW', s);
  if ((m = s.match(/^([2-9]\d{5}|1\d{6})-(\d{1,3})$/))) return out('CCEW', m[1], Number(m[2]));
  if (/^20\d{6}$/.test(s)) return out('irish_charity', s);
  if (/^CASC/.test(s)) return out('casc', s);
  if (/^(\d{8}|IP\d{5}R|RS\d{6})$/.test(s)) return out('company_or_mutual', s);
  if (/^(ABN|UKR)/.test(s)) return out('overseas', s);
  if (/\d{6,7}\D+\d{6,7}/.test(s)) flags.push('two_numbers_in_one_cell');
  return out('unknown', null);
}

const HEADERS = {
  kyc: ['kyc'], name: ['charity', 'charity name', 'name'],
  number: ['charity #', 'charity number', 'charity no', 'number'],
  method: ['payout method'], currency: ['p/o currency', 'currency'],
  amount: ['p/o transfer', 'amount', 'payout'],
};

// Takes raw CSV rows (arrays, header first). Returns one record for every non-empty line; none is dropped.
export function intake(rows) {
  const head = rows[0].map((h) => String(h || '').replace(/^\uFEFF/, '').trim().toLowerCase());
  const col = {};
  for (const [k, names] of Object.entries(HEADERS)) col[k] = head.findIndex((h) => names.includes(h));
  if (col.name < 0 || col.number < 0) throw new Error('The file needs a charity name column and a charity number column.');
  const list = [];
  rows.slice(1).forEach((r, i) => {
    if (!r.some((c) => String(c || '').trim())) return;
    let name = String(r[col.name] || '').trim(), numberRaw = String(r[col.number] || '').trim();
    const flags = [];
    if (looksLikeNumber(name) && !/\d{5}/.test(numberRaw)) { [name, numberRaw] = [numberRaw, name]; flags.push('name_and_number_were_swapped'); }
    const num = readNumber(numberRaw);
    flags.push(...num.flags);
    const amountText = col.amount < 0 ? '0' : String(r[col.amount] || '').replace(/[£,\s]/g, '');
    const amount = Number(amountText);
    if (!Number.isFinite(amount)) throw new Error(`Line ${i + 2}: "${r[col.amount]}" is not an amount.`);
    const unlabelled = r.filter((c, j) => !head[j] && String(c || '').trim()).join(' | ') || null;
    if (unlabelled) flags.push('unlabelled_values_in_file');
    const onOwnSystem = /^(yes|y|true|1)$/i.test(String(r[col.kyc] || '').trim());
    let state = 'ready';
    if (/^gs test\b/i.test(name) || /^givestar\s*\d+$/i.test(name)) state = 'test_row';
    else if (/do not use|\(duplicate\)/i.test(name)) state = 'marked_do_not_use';
    else if (onOwnSystem) state = 'own_system';                 // KYC = Yes: paid from givestar's own system, so not for this tool
    else if (col.amount >= 0 && amount <= 0) state = 'nothing_to_pay';
    else if (num.body === 'unknown') state = 'number_invalid';
    else if (!['CCEW', 'OSCR', 'CCNI'].includes(num.body)) state = 'not_on_uk_charity_register';
    list.push({
      line_no: i + 2, name, number_supplied: numberRaw, number: num.number, suffix: num.suffix, body: num.body,
      kyc_done: onOwnSystem,
      payout_method: String(r[col.method] || '').trim() || null, amount,
      currency: String(r[col.currency] || 'GBP').trim() || 'GBP', unlabelled_values: unlabelled, intake: state, flags,
    });
  });
  const byNumber = Map.groupBy(list.filter((p) => p.number), (p) => `${p.body}:${p.number}:${p.suffix}`);
  for (const g of byNumber.values()) if (g.length > 1) for (const p of g) p.flags.push('number_used_more_than_once');
  const byName = Map.groupBy(list, (p) => p.name.toLowerCase());
  for (const g of byName.values()) if (new Set(g.map((p) => p.number)).size > 1) for (const p of g) p.flags.push('same_name_different_number');
  return list;
}

export function matchToRegister(payee, entry) {
  if (!entry) return { match: 'not_found', flags: [] };
  const flags = [];
  if (entry.income != null && Number(payee.amount) >= 1000 && Number(payee.amount) > 0.25 * Number(entry.income)) flags.push('large_against_charity_income');
  if (!entry.registered) return { match: 'removed', flags };
  if (entry.insolvency) return { match: 'insolvent', flags };
  return { match: bestSimilarity(payee.name, [entry.name, ...entry.other_names]) >= NAME_MATCH ? 'matched' : 'name_mismatch', flags };
}
