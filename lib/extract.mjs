import * as cheerio from 'cheerio';
import { getDomain } from 'tldts';
import { bestSimilarity, NAME_MATCH } from './names.mjs';

export function pageText($) {
  $('script,style,noscript,template,svg').remove();
  $('br').replaceWith('\n');
  $('p,div,li,tr,h1,h2,h3,h4,h5,h6,dt,dd,section,article,table,ul,ol,address').each((_, e) => { $(e).prepend('\n').append('\n'); });
  $('td,th,span,strong,b,label').each((_, e) => { $(e).append(' '); });
  return $('body').text().replace(/[ \t\u00a0\u200b]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n').trim();
}

const SORT = /sort\s*[- ]?\s*code[^0-9]{0,40}?(\d{2})\s?[-–—.\/ ]?\s?(\d{2})\s?[-–—.\/ ]?\s?(\d{2})(?!\d)/gi;
const ACCT = /(?:a\/c|acc(?:oun)?t)\.?\s*(?:no\b|num(?:ber)?\b|#)?\.?[^0-9A-Za-z]{0,20}(\d{4}\s?\d{4}|\d{2}\s\d{2}\s\d{2}\s\d{2})(?!\d)/gi;
const NAME = /(?:account|a\/c|acc(?:oun)?t)\s*(?:holder(?:'s)?\s*)?name\s*(?:is)?\s*[:\-–]?\s*\n?\s*([^\n]{3,90})|name of (?:organisation|account)\s*[:\-–]?\s*\n?\s*([^\n]{3,90})|(?:payee|payable to)\s*[:\-–]\s*([^\n]{3,90})/gi;
const IBAN = /\bGB\d{2}\s?[A-Z]{4}\s?(?:\d\s?){14}(?!\d)/g;
const OTHER_USE = /\b(membership|subscription|subs\b|hall hire|room hire|invoice|legac(?:y|ies)|gifts? in wills?|lottery|shop|tickets?|school fees|rent\b)/i;
const PERSON = /\b(mr|mrs|ms|miss|dr|rev)\.?\s+[a-z]/i;

function ibanOk(s) {
  const t = s.slice(4) + s.slice(0, 4); let r = 0;
  for (const ch of t) for (const d of /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55)) r = (r * 10 + Number(d)) % 97;
  return r === 1;
}

// Both a labelled sort code and a labelled account number are needed, close together.
export function findBankDetails(text) {
  const sorts = [...text.matchAll(SORT)].map((m) => ({ at: m.index, end: m.index + m[0].length, v: m[1] + m[2] + m[3] }));
  const accts = [...text.matchAll(ACCT)].map((m) => ({ at: m.index, end: m.index + m[0].length, v: m[1].replace(/\s/g, '') }));
  const names = [...text.matchAll(NAME)].map((m) => ({ at: m.index, v: (m[1] || m[2] || m[3]).split(/\s+(?:sort code|account n|a\/c n)/i)[0].replace(/[.,;:\s]+$/, '').trim() }));
  const found = new Map();
  const add = (sort_code, account_number, account_name, from, to) => {
    if (/^0+$/.test(account_number) || sort_code === '000000' || /^(12345678|11111111)$/.test(account_number)) return;
    const key = sort_code + account_number;
    if (found.has(key)) return;
    const around = text.slice(Math.max(0, from - 200), to + 120);
    found.set(key, { sort_code, account_number, account_name, evidence: text.slice(Math.max(0, from - 120), to + 60).trim(), other_use: OTHER_USE.test(around) });
  };
  const used = new Set();
  for (const s of sorts) {
    let best = null;
    accts.forEach((a, i) => {
      const gap = a.at > s.at ? a.at - s.end : s.at - a.end;
      if (gap <= 220 && !used.has(i) && (!best || gap < best.gap)) best = { a, i, gap };
    });
    if (!best) continue;
    used.add(best.i);
    const from = Math.min(s.at, best.a.at), to = Math.max(s.end, best.a.end);
    const nm = names.filter((n) => n.at > from - 220 && n.at < to + 120).sort((p, q) => Math.abs(p.at - from) - Math.abs(q.at - from))[0];
    add(s.v, best.a.v, nm?.v || null, Math.min(from, nm?.at ?? from), to);
  }
  for (const m of text.matchAll(IBAN)) {
    const s = m[0].replace(/\s/g, '');
    if (ibanOk(s)) add(s.slice(8, 14), s.slice(14, 22), null, m.index, m.index + m[0].length);
  }
  return [...found.values()];
}

const THIRD = {
  'justgiving.com': 'JustGiving', 'enthuse.com': 'Enthuse', 'paypal.com': 'PayPal', 'paypal.me': 'PayPal', 'cafonline.org': 'CAF Donate',
  'gofundme.com': 'GoFundMe', 'donorbox.org': 'Donorbox', 'peoplesfundraising.com': "People's Fundraising", 'totalgiving.co.uk': 'TotalGiving',
  'wonderful.org': 'Wonderful', 'localgiving.org': 'Localgiving', 'give.net': 'Stewardship', 'stewardship.org.uk': 'Stewardship',
  'crowdfunder.co.uk': 'Crowdfunder', 'charitycheckout.co.uk': 'Charity Checkout', 'goldengiving.com': 'Golden Giving', 'givengain.com': 'GivenGain',
  'giveasyoulive.com': 'Give as you Live', 'givewheel.com': 'GiveWheel', 'churchsuite.com': 'ChurchSuite', 'easydonate.org': 'Easy Donate',
  'launchgood.com': 'LaunchGood', 'givebrite.com': 'GiveBrite', 'biggive.org': 'Big Give', 'kindlink.com': 'KindLink', 'givealittle.co': 'Give A Little',
};
const PROCESSOR = { 'stripe.com': 'Stripe', 'gocardless.com': 'GoCardless', 'sumup.com': 'SumUp', 'sumup.link': 'SumUp', 'square.link': 'Square', 'zettle.com': 'Zettle' };
const NOT_PAYMENT = /\/(login|signin|about|help|privacy|terms|cookies?|legal|blog)\b|^https?:\/\/(www\.)?[^/]+\/?$/i;

export function classifyLink(url) {
  const host = new URL(url).hostname, domain = getDomain(host) || host;
  if (THIRD[domain]) {
    const own = host !== domain && host !== `www.${domain}`;      // for example mycharity.enthuse.com
    if (!own && NOT_PAYMENT.test(url)) return null;
    if (domain === 'paypal.com' && !/donat|cgi-bin|fundraiser|ncp|paypalme/i.test(url)) return null;
    if (domain === 'justgiving.com' && /\/(fundraising|page|crowdfunding|team)\//i.test(url)) return { kind: 'third_party', provider: THIRD[domain], individual: true };
    return { kind: 'third_party', provider: THIRD[domain] };
  }
  if ((PROCESSOR[domain] && /^(buy|donate|book|checkout|pay)\./.test(host)) || domain === 'sumup.link' || domain === 'square.link')
    return { kind: 'own_link', provider: PROCESSOR[domain] };
  return null;
}

const DONATE = /donat|\bgive\b|giving|support[- ]us/i;

// A page built to jam the parser (extreme nesting or tag count) is refused before it is parsed.
const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr|p|li|td|th|tr|option|path|use|circle|rect|g)$/i;
export function tooComplex(html) {
  let depth = 0, tags = 0;
  for (const m of html.matchAll(/<(\/?)([a-z][a-z0-9]*)/gi)) {
    if (++tags > 60_000) return true;
    if (VOID.test(m[2])) continue;
    depth = m[1] ? Math.max(0, depth - 1) : depth + 1;
    if (depth > 800) return true;
  }
  return false;
}

export function readHtml(html, url) {
  const $ = cheerio.load(html);
  const base = $('base[href]').attr('href'); let root = url;
  try { if (base) root = new URL(base, url).href; } catch { /* bad base tag: use the page address */ }
  const links = [], payments = [];
  const abs = (h) => { try { const u = new URL(h, root); u.hash = ''; return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; } };
  $('a[href],form[action],iframe[src]').each((_, e) => {
    const el = $(e), href = abs(el.attr('href') || el.attr('action') || el.attr('src'));
    if (!href) return;
    const text = (el.text() || el.attr('title') || el.attr('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (e.name === 'a') links.push({ href, text });
    const c = classifyLink(href);
    if (c) payments.push({ ...c, link_url: href, evidence: text || `${e.name} on the page` });
  });
  const scripts = $('script[src]').map((_, e) => $(e).attr('src')).get().join(' ');
  const embed = /js\.stripe\.com|paypal\.com\/sdk|donorbox|raisenow|fundraiseup|donorfy|gocardless|braintree|worldpay|opayo|givewp/i.test(scripts);
  const amountField = $('form input[name*="amount" i], form input[id*="amount" i], form input[name*="donation" i], form .give-btn').length > 0;
  if ((DONATE.test(new URL(url).pathname) || new URL(url).hostname.startsWith('donate.')) && (embed || amountField))
    payments.push({ kind: 'own_link', provider: 'Own website form', link_url: url, evidence: $('title').text().trim().slice(0, 120) || 'Donation form' });
  const scriptCount = $('script').length;
  const text = pageText($);
  return { text, links, payments, looksEmpty: text.length < 200 && scriptCount > 0 };
}

export function hasCharityNumber(text, number) {
  if (number.startsWith('SC')) return new RegExp(`SC\\s?[0O]?\\s?${number.replace(/^SC0?/, '')}(?!\\d)`, 'i').test(text);
  const n = number.length === 7 ? `${number[0]}[ ,]?${number.slice(1, 4)}[ ,]?${number.slice(4)}` : `${number.slice(0, 3)}[ ,]?${number.slice(3)}`;
  return new RegExp(`(?<!\\d)${n}(?!\\d)`).test(text);
}

const decodeSafe = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
const PICK = [[/bank[- ]?transfer|bacs|bank[- ]details/i, 100], [/pay(ing)?[- ]?in|send[- ]?(us[- ])?money/i, 90], [/other[- ]ways|ways[- ]to[- ](give|donate|help|pay)/i, 85],
  [/donat/i, 80], [/\bgive\b|giving/i, 60], [/support[- ]us|get[- ]involved|how[- ](you[- ]can[- ])?help/i, 50], [/fundrais/i, 45], [/gift[- ]?aid|standing[- ]order/i, 40], [/contact/i, 35], [/about/i, 10]];
export function rankLinks(links, siteDomain) {
  const seen = new Map();
  for (const l of links) {
    const u = new URL(l.href);
    if ((getDomain(u.hostname) || u.hostname) !== siteDomain || /\.(jpe?g|png|gif|webp|svg|zip|docx?|xlsx?|mp4|ics)(\?|$)/i.test(l.href)) continue;
    if (/\/(cart|basket|checkout|wp-login|login|product|event)s?\b/i.test(l.href)) continue;
    const path = decodeSafe(u.pathname);
    const s = Math.max(0, ...PICK.filter(([re]) => re.test(l.text) || re.test(path)).map(([, v]) => v));
    if (s && s > (seen.get(l.href) || 0)) seen.set(l.href, s);
  }
  return [...seen].map(([href, score]) => ({ href, score })).sort((a, b) => b.score - a.score);
}

// Points, so a person can see why something scored as it did. The score orders the review; it never approves anything.
export function score(finding, ctx) {
  const flags = []; let c;
  if (finding.kind === 'bank') {
    c = 45;
    if (finding.account_name) {
      if (bestSimilarity(finding.account_name, ctx.names) >= NAME_MATCH) c += 25;
      else { flags.push('account_name_differs'); c -= 5; }
      if (PERSON.test(finding.account_name)) { flags.push('may_be_personal_account'); c -= 30; }
    } else flags.push('no_account_name_shown');
    if (finding.other_use) { flags.push('may_be_for_another_purpose'); c -= 15; }
    if (ctx.bankCount > 1) { flags.push('several_accounts_published'); c -= 10; }
    if (finding.from_pdf) { flags.push('from_a_pdf_may_be_old'); c -= 10; }
  } else {
    c = finding.kind === 'own_link' ? 55 : 45;
    if (finding.individual) { flags.push('may_be_one_persons_page'); c -= 30; }
    if (finding.provider === 'PayPal' && /fundraiser/i.test(finding.link_url)) { flags.push('may_pay_paypal_giving_fund'); c -= 20; }
  }
  if (ctx.numberOnSite) c += 25; else { flags.push('charity_number_not_on_site'); c -= 15; }
  if (finding.source_url.startsWith('https:')) c += 5; else flags.push('page_not_secure');
  if (ctx.movedDomain) { flags.push('site_redirects_to_another_domain'); c -= 15; }
  if (ctx.websiteSource === 'search') flags.push('website_found_by_search');
  return { confidence: Math.max(0, Math.min(100, c)), flags };
}
