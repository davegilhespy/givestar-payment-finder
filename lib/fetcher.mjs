import dns from 'node:dns';
import { createHash } from 'node:crypto';
import { Agent, fetch } from 'undici';
import ipaddr from 'ipaddr.js';

const BOT = 'payment-finder';
// The contact shown to website owners is chosen by givestar: set CRAWLER_CONTACT in Netlify.
const userAgent = () => `${BOT}/0.1${process.env.CRAWLER_CONTACT ? ` (+${process.env.CRAWLER_CONTACT})` : ''}`;

export function isPublic(ip) {
  try { return ipaddr.process(ip).range() === 'unicast'; } catch { return false; }
}
// Checked at the moment of connection, so a site cannot point us at an internal address.
function publicLookup(host, opts, cb) {
  dns.lookup(host, { ...opts, all: true }, (err, list) => {
    if (err) return cb(err);
    const ok = list.filter((a) => isPublic(a.address));
    if (!ok.length) return cb(Object.assign(new Error('Address is not public'), { code: 'EBLOCKED' }));
    return opts.all ? cb(null, ok) : cb(null, ok[0].address, ok[0].family);
  });
}

export class FetchError extends Error { constructor(kind, msg) { super(msg); this.kind = kind; } }   // kind: blocked | unreachable | skipped

export function createFetcher({ allowPrivate = false, timeoutMs = 12000, gapMs = 700 } = {}) {
  const agent = new Agent({ connect: allowPrivate ? { timeout: 8000 } : { timeout: 8000, lookup: publicLookup }, headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
  const robots = new Map(), last = new Map();

  async function raw(url, { maxBytes, accept }) {
    let current = url;
    for (let hop = 0; hop < 6; hop++) {
      const u = new URL(current);
      if (!/^https?:$/.test(u.protocol)) throw new FetchError('skipped', 'Not a web address');
      const host = u.hostname.replace(/^\[|\]$/g, '');
      if (!allowPrivate && (ipaddr.isValid(host) || (u.port && !['80', '443'].includes(u.port)))) throw new FetchError('skipped', 'Address not allowed');
      const wait = (last.get(u.host) || 0) + gapMs - Date.now();
      last.set(u.host, Date.now() + Math.max(0, wait));
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      let res;
      try {
        res = await fetch(current, { dispatcher: agent, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': userAgent(), accept, 'accept-language': 'en-GB,en' } });
      } catch (e) { throw new FetchError('unreachable', e.cause?.code || e.cause?.message || e.name); }
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
        await res.body?.cancel();
        try { current = new URL(res.headers.get('location'), current).href; } catch { throw new FetchError('unreachable', 'Bad redirect'); }
        continue;
      }
      const chunks = []; let size = 0;
      try {
        for await (const ch of res.body || []) { size += ch.length; if (size > maxBytes) throw new FetchError('skipped', 'File too large'); chunks.push(ch); }
      } catch (e) { throw e instanceof FetchError ? e : new FetchError('unreachable', 'Connection dropped'); }
      return { url: current, status: res.status, type: (res.headers.get('content-type') || '').toLowerCase(), body: Buffer.concat(chunks) };
    }
    throw new FetchError('unreachable', 'Too many redirects');
  }

  async function rules(origin) {
    if (!robots.has(origin)) robots.set(origin, (async () => {
      try {
        const r = await raw(`${origin}/robots.txt`, { maxBytes: 500_000, accept: 'text/plain' });
        return r.status === 200 && !r.type.includes('html') ? parseRobots(r.body.toString('utf8')) : [];
      } catch { return []; }
    })());
    return robots.get(origin);
  }

  return async function get(url) {
    const u = new URL(url);
    if (!robotsAllow(await rules(u.origin), u.pathname + u.search)) throw new FetchError('blocked', 'The site asks robots not to read this page');
    const r = await raw(url, { maxBytes: 8_000_000, accept: 'text/html,application/pdf;q=0.9' });
    if ([401, 403, 429, 503].includes(r.status)) throw new FetchError('blocked', `HTTP ${r.status}`);
    if (r.status >= 400) throw new FetchError('unreachable', `HTTP ${r.status}`);
    if (r.type.includes('html') && r.body.length > 3_000_000) throw new FetchError('skipped', 'Page too large');
    return { ...r, sha256: createHash('sha256').update(r.body).digest('hex') };
  };
}

export function parseRobots(txt) {
  const groups = []; let g = null, open = false;
  for (const line of txt.split(/\r?\n/)) {
    const m = line.replace(/#.*/, '').match(/^\s*([a-z-]+)\s*:\s*(.*?)\s*$/i); if (!m) continue;
    const k = m[1].toLowerCase();
    if (k === 'user-agent') { if (!open) { g = { agents: [], rules: [] }; groups.push(g); open = true; } g.agents.push(m[2].toLowerCase()); }
    else if (g && (k === 'allow' || k === 'disallow')) { open = false; if (m[2]) g.rules.push({ allow: k === 'allow', path: m[2] }); }
    else open = false;
  }
  const mine = groups.filter((x) => x.agents.some((a) => a && a !== '*' && BOT.includes(a)));
  return (mine.length ? mine : groups.filter((x) => x.agents.includes('*'))).flatMap((x) => x.rules);
}
export function robotsAllow(rules, path) {
  let best = { len: -1, allow: true };
  for (const r of rules) {
    const re = new RegExp('^' + r.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\\\$$/, '$'));
    if (re.test(path) && (r.path.length > best.len || (r.path.length === best.len && r.allow))) best = { len: r.path.length, allow: r.allow };
  }
  return best.allow;
}
