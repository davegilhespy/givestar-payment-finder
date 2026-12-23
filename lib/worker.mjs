import { crawlPayee } from './crawl.mjs';

async function save(db, p, r) {
  await db.tx(async (q) => {
    // A person's decisions survive a repeat search. Only untouched candidates are replaced.
    await q(`delete from findings where payee_id=$1 and status='candidate'`, [p.id]);
    const { rows: kept } = await q('select sort_code, account_number, link_url from findings where payee_id=$1', [p.id]);
    const known = new Set(kept.map((k) => (k.sort_code ? k.sort_code + k.account_number : k.link_url)));
    for (const f of r.findings) {
      if (known.has(f.kind === 'bank' ? f.sort_code + f.account_number : f.link_url)) continue;
      await q(`insert into findings(payee_id,kind,provider,sort_code,account_number,account_name,link_url,source_url,evidence,page_sha256,confidence,flags)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [p.id, f.kind, f.provider || null, f.sort_code || null, f.account_number || null, f.account_name || null, f.link_url || null, f.source_url, f.evidence.replaceAll('\u0000', ''), f.page_sha256, f.confidence, f.flags]);
    }
    await q(`update payees set crawl='done', outcome=$2, website=$3, website_source=$4, crawl_log=$5, finished_at=now(), locked_at=null, last_error=null where id=$1`,
      [p.id, r.outcome, r.website, r.website_source, JSON.stringify(r.log)]);
  });
}

export async function runWorker(db, { get, search, lookup, concurrency = 20, stopAt = Date.now() + 12 * 60_000 }) {
  let done = 0;
  const lane = async () => {
    while (Date.now() < stopAt) {
      const { rows: s } = await db.q(`select value from settings where key='crawl_paused'`);
      if (s[0]?.value === true) return;
      const { rows: [p] } = await db.q('select * from claim_payees(1)');
      if (!p) return;
      try {
        const { rows: [entry] } = await db.q('select * from register_entries where regulator=$1 and number=$2 and suffix=$3', [p.body, p.number, p.suffix]);
        await save(db, p, await crawlPayee(p, entry, { get, search, lookup }));
        done++;
      } catch (e) {
        console.error('payee failed', p.id, e.message);
        await db.q(`update payees set crawl = case when attempts >= 3 then 'failed' else 'queued' end, next_attempt_at = now() + attempts * interval '5 minutes', locked_at=null, last_error=$2 where id=$1`, [p.id, String(e.message).slice(0, 300)]);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, lane));
  return done;
}
export const workWaiting = async (q) => (await q(`select exists(select 1 from payees where (crawl='queued' and (next_attempt_at is null or next_attempt_at<=now())) or (crawl='running' and locked_at < now() - interval '10 minutes' and attempts < 3))
  and (select value from settings where key='crawl_paused') <> 'true'::jsonb as yes`)).rows[0].yes;
