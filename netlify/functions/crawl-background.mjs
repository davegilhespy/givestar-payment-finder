import { kick, workerAllowed } from '../../lib/auth.mjs';
import { db } from '../../lib/db.mjs';
import { createFetcher } from '../../lib/fetcher.mjs';
import { braveLookup, braveSearch } from '../../lib/search.mjs';
import { runWorker, workWaiting } from '../../lib/worker.mjs';
// Works for up to 12 of the 15 minutes allowed, then hands over to a fresh copy of itself.
export default async (req) => {
  if (!workerAllowed(req)) return new Response('No', { status: 403 });
  const n = await runWorker(db, { get: createFetcher(), search: braveSearch(process.env.BRAVE_SEARCH_KEY), lookup: braveLookup(process.env.BRAVE_SEARCH_KEY) });
  console.log(`searched ${n} charities`);
  if (await workWaiting(db.q)) await kick('crawl-background');
  return new Response('ok');
};
