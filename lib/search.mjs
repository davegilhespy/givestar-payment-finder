// Optional. Used only when the register lists no website. Needs BRAVE_SEARCH_KEY.
import { createHash } from 'node:crypto';
import { getDomain } from 'tldts';
import { classifyLink, hasCharityNumber } from './extract.mjs';
const NOT_OWN_SITE = /charitycommission|gov\.uk|oscr\.org|opencharities|charitylens|charitybase|facebook|instagram|twitter|(^|\.)x\.com|linkedin|youtube|wikipedia|justgiving|enthuse|gofundme|yell\.com|givestar/i;

export function braveSearch(key) {
  if (!key) return null;
  return async (payee) => {
    const q = `"${payee.name}" charity ${payee.number}`;
    const r = await fetch(`https://api.search.brave.com/res/v1/web/search?country=GB&count=10&q=${encodeURIComponent(q)}`,
      { headers: { 'X-Subscription-Token': key, accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`Web search failed: HTTP ${r.status}`);
    const list = (await r.json()).web?.results || [];
    const shows = (x) => Number(hasCharityNumber(`${x.title} ${x.description}`, payee.number));
    // Best guesses only. The crawler then insists on seeing the charity number on the site itself.
    return [...new Set(list.filter((x) => !NOT_OWN_SITE.test(new URL(x.url).hostname)).sort((a, b) => shows(b) - shows(a)).map((x) => new URL(x.url).origin))].slice(0, 3);
  };
}

const ask = async (key, q) => {
  const r = await fetch(`https://api.search.brave.com/res/v1/web/search?country=GB&count=10&q=${encodeURIComponent(q)}`, { headers: { 'X-Subscription-Token': key, accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`Web search failed: HTTP ${r.status}`);
  return (await r.json()).web?.results || [];
};
// Many charities put bank details on a contact, membership or checkout page that nothing links to from Donate.
export function braveLookup(key, run = ask) {
  if (!key) return null;
  return {
    bankPages: async (domain) => [...new Set((await run(key, `site:${domain} "sort code" "account number"`)).map((x) => x.url).filter((u) => { try { return getDomain(new URL(u).hostname) === domain; } catch { return false; } }))].slice(0, 3),
    // A platform page counts only if the search result itself shows this charity's number.
    platforms: async (p) => {
      const out = new Map();
      for (const x of await run(key, `"${p.number}" "${p.name}" (site:justgiving.com OR site:giveasyoulive.com OR site:enthuse.com OR site:cafonline.org)`)) {
        const evidence = `${x.title} ${x.description || ''}`.replace(/<[^>]+>/g, ''); let c;
        try { c = classifyLink(x.url); } catch { continue; }
        if (!c || c.kind !== 'third_party' || c.individual || /\/(campaigns?|remember|teams?|find-charities)\//i.test(x.url) || !hasCharityNumber(evidence, p.number) || out.has(c.provider)) continue;
        out.set(c.provider, { ...c, link_url: x.url, source_url: x.url, evidence: evidence.slice(0, 400), page_sha256: createHash('sha256').update(evidence).digest('hex') });
      }
      return [...out.values()];
    },
  };
}
