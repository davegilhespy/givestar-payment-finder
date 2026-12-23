// Password plus authenticator app, unless REQUIRE_MFA is "no" in Netlify. The session lives in this tab only and ends when the browser closes.
const cfg = await (await fetch('/config.json')).json();
if (!cfg.url) throw new Error('SUPABASE_URL is not set in Netlify.');
const sb = window.supabase.createClient(cfg.url, cfg.anonKey, { auth: { storage: window.sessionStorage, persistSession: true, autoRefreshToken: true } });

export const token = async () => (await sb.auth.getSession()).data.session?.access_token || null;
export const signOut = async () => { await sb.auth.signOut(); location.reload(); };

export async function ensureSignedIn(root) {
  for (;;) {
    const { data: { session } } = await sb.auth.getSession();
    if (!session) { await passwordForm(root); continue; }
    if (cfg.mfa === false) return;
    const { data } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
    if (data?.currentLevel === 'aal2') return;
    await codeForm(root);
  }
}
const form = (root, html, onSubmit) => new Promise((done) => {
  root.innerHTML = `<form class="login panel">${html}<p class="bad" role="alert"></p></form>`;
  const f = root.querySelector('form'); f.querySelector('input')?.focus();
  f.onsubmit = async (e) => { e.preventDefault(); const b = f.querySelector('button'); b.disabled = true; const err = await onSubmit(new FormData(f)); b.disabled = false; if (err) f.querySelector('.bad').textContent = err; else done(); };
});
const passwordForm = (root) => form(root, `<h1>Sign in</h1><label class="field">Email<input name="email" type="email" autocomplete="username" required></label><label class="field">Password<input name="password" type="password" autocomplete="current-password" required></label><button class="main">Sign in</button>`,
  async (d) => ((await sb.auth.signInWithPassword({ email: d.get('email'), password: d.get('password') })).error ? 'The email or password is not right.' : null));

async function codeForm(root) {
  const { data: list } = await sb.auth.mfa.listFactors();
  let factorId = list?.totp?.[0]?.id, setup = '';
  if (!factorId) {
    for (const f of list?.all || []) if (f.status === 'unverified') await sb.auth.mfa.unenroll({ factorId: f.id });
    const { data, error } = await sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Payment finder' });
    if (error) throw error;
    factorId = data.id;
    setup = `<p>Scan this with your authenticator app, then type the 6-digit code.</p><img alt="QR code for your authenticator app" width="200" height="200" src="${encodeURI(data.totp.qr_code).replace(/#/g, '%23').replace(/"/g, '&quot;')}"><p class="muted">Can't scan it? Type this key instead: ${data.totp.secret}</p>`;
  }
  await form(root, `<h1>${setup ? 'Set up two-factor sign-in' : 'Enter your code'}</h1>${setup}<label class="field">6-digit code<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" required></label><button class="main">Continue</button>`,
    async (d) => ((await sb.auth.mfa.challengeAndVerify({ factorId, code: d.get('code') })).error ? 'That code did not work. Try the next one.' : null));
}
