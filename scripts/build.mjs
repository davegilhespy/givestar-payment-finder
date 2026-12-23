import { cp, mkdir, writeFile } from 'node:fs/promises';
import { mfaRequired } from '../lib/auth.mjs';
await mkdir('public/vendor', { recursive: true });
await cp('node_modules/@supabase/supabase-js/dist/umd/supabase.js', 'public/vendor/supabase.js');
await cp('node_modules/papaparse/papaparse.min.js', 'public/vendor/papaparse.js');
await cp('lib/names.mjs', 'public/vendor/names.js');       // the browser and server must tidy names the same way
for (const w of [400, 500, 600]) await cp(`node_modules/@fontsource/poppins/files/poppins-latin-${w}-normal.woff2`, `public/vendor/poppins-${w}.woff2`);
// Both values are safe to publish. The database address and worker secret never reach the browser.
await writeFile('public/config.json', JSON.stringify({ url: process.env.SUPABASE_URL || '', anonKey: process.env.SUPABASE_ANON_KEY || '', mfa: mfaRequired() }));
