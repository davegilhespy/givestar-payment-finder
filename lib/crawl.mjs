import { getDomain } from 'tldts';
import { extractText, getDocumentProxy } from 'unpdf';
import { findBankDetails, hasCharityNumber, rankLinks, readHtml, score, tooComplex } from './extract.mjs';
import { FetchError } from './fetcher.mjs';

const MAX_PAGES = 10, MAX_PDFS = 2;
export const tidyUrl = (w) => { const s = String(w || '').trim(); if (!s || /@/.test(s) || /^(n\/?a|none)$/i.test(s)) return null; try { return new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).href; } catch { return null; } };
const siteKey = (url) => { const h = new URL(url).hostname; return getDomain(h) || h; };

async function readSite(start, payee, get, extra = []) {
  const log = [], pages = [], todo = [{ href: start, score: 999 }, ...extra.map((href) => ({ href, score: 120 }))], seen = new Set();
  let site = siteKey(start), moved = false, pdfs = 0, firstError = null;
  while (todo.length && log.length < MAX_PAGES) {
    const { href } = todo.shift();
    if (seen.has(href)) continue; seen.add(href);
    if (/\.pdf(\?|$)/i.test(href) && pdfs >= MAX_PDFS) continue;
    let r;
    try { r = await get(href); } catch (e) {
      if (!(e instanceof FetchError)) throw e;
      log.push({ url: href, result: e.message }); firstError ??= e;
      if (href === start && start.startsWith('https:') && e.kind === 'unreachable') todo.push({ href: start.replace('https:', 'http:'), score: 998 });
      continue;
    }
    if (r.url !== href && seen.has(r.url)) { log.push({ url: href, result: 'Same page as one already read' }); continue; }
    seen.add(r.url);
    if (!pages.length && siteKey(r.url) !== site) { moved = true; site = siteKey(r.url); }
    else if (siteKey(r.url) !== site) { log.push({ url: href, result: 'Redirected off the site' }); continue; }
    if (r.type.includes('pdf')) {
      pdfs++;
      try { const { text } = await extractText(await getDocumentProxy(new Uint8Array(r.body)), { mergePages: true }); pages.push({ url: r.url, sha256: r.sha256, text, payments: [], pdf: true }); log.push({ url: r.url, result: 'Read (PDF)' }); }
      catch { log.push({ url: r.url, result: 'PDF could not be read' }); }
      continue;
    }
    if (!r.type.includes('html')) { log.push({ url: r.url, result: 'Not a web page' }); continue; }
    const html = r.body.toString('utf8');
    if (tooComplex(html)) { log.push({ url: r.url, result: 'Page is too complex to read safely' }); continue; }
    const p = readHtml(html, r.url);
    pages.push({ url: r.url, sha256: r.sha256, ...p });
    log.push({ url: r.url, result: p.looksEmpty ? 'Page needs a full browser' : 'Read' });
    const next = rankLinks(p.links, site);
    if (pages.length === 1 && !next.some((l) => l.score >= 60)) for (const g of ['/donate', '/contact']) next.push({ href: new URL(g, r.url).href, score: 30 });
    for (const l of next) if (!seen.has(l.href) && !todo.some((t) => t.href === l.href)) todo.push(l);
    todo.sort((a, b) => b.score - a.score);
  }
  return { log, pages, moved, firstError, numberOnSite: pages.some((p) => hasCharityNumber(p.text, payee.number)) };
}

// Returns { outcome, website, website_source, log, findings }. An ordinary bad website is an outcome, not an error.
// lookup is optional: it asks a web search for pages on the site that show a sort code, and for the charity's own page on a giving platform.
export async function crawlPayee(payee, entry, { get, search, lookup }) {
  const platforms = lookup ? await lookup.platforms(payee).catch(() => []) : [];
  let start = tidyUrl(entry?.website), source = start ? 'register' : null, res = null, log = [];
  if (start) { res = await readSite(start, payee, get, lookup ? await lookup.bankPages(siteKey(start)).catch(() => []) : []); log = res.log; }
  else if (search) {
    for (const s of await search(payee)) {
      const t = await readSite(s, payee, get); log.push(...t.log);
      if (t.numberOnSite) { res = t; start = s; source = 'search'; break; }
      log.push({ url: s, result: 'Ignored: charity number not on this site' });
    }
  }
  const outside = platforms.map((f) => ({ ...f, ...score(f, { names: [], numberOnSite: true }) }));       // the charity number was seen with the link
  if (!res) return { outcome: outside.length ? 'third_party_link' : 'no_website', website: null, website_source: null, log, findings: outside };
  const base = { website: start, website_source: source, log };
  if (!res.pages.length) return { ...base, outcome: res.firstError?.kind === 'blocked' ? 'site_blocked' : 'site_unreachable', findings: outside };

  const names = [payee.name, entry?.name, ...(entry?.other_names || [])], found = new Map();
  for (const p of res.pages) {
    for (const b of findBankDetails(p.text)) { const k = b.sort_code + b.account_number; if (!found.has(k)) found.set(k, { kind: 'bank', ...b, from_pdf: !!p.pdf, source_url: p.url, page_sha256: p.sha256 }); }
    for (const l of p.payments) { const k = /paypal/i.test(l.link_url) ? l.link_url : l.link_url.replace(/[?#].*$/, ''); if (!found.has(k)) found.set(k, { ...l, source_url: p.url, page_sha256: p.sha256 }); }
  }
  const list = [...found.values()], bankCount = list.filter((f) => f.kind === 'bank').length;
  const findings = list.map((f) => ({ ...f, ...score(f, { names, bankCount, numberOnSite: res.numberOnSite, movedDomain: res.moved, websiteSource: source }) }));
  for (const o of outside) if (!findings.some((f) => f.provider === o.provider)) findings.push(o);
  const has = (k) => findings.some((f) => f.kind === k);
  const outcome = has('bank') ? 'bank_details' : has('own_link') ? 'own_site_link' : has('third_party') ? 'third_party_link'
    : res.pages.every((p) => p.looksEmpty) ? 'site_needs_browser' : 'nothing_found';
  return { ...base, outcome, findings };
}
