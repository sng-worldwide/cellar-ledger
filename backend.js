/* Cellar Ledger backend: Supabase sign-in, storage, label photos and the Claude server function.
   Exposes window.CL for the app script in index.html. */
(() => {
  const cfg = window.CELLAR_CONFIG || {};
  const ready = cfg.supabaseUrl && cfg.supabaseKey && !/YOUR-/.test(cfg.supabaseUrl + cfg.supabaseKey);
  const sb = ready ? window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  }) : null;
  let uid = null, pending = 0;

  const err = (code, msg) => Object.assign(new Error(msg || code), { code });
  const netCode = (e) => (e && /fetch|network|Failed to/i.test(String(e.message || e)) ? 'unavailable' : 'failed');

  /* ---------- records: same shape as the old collection/doc API ---------- */
  function collection(kind) {
    return {
      doc(id) {
        return {
          async set(obj) {
            pending++;
            try {
              const { error } = await sb.from('items').upsert({ user_id: uid, kind, id, data: obj, updated_at: new Date().toISOString() });
              if (error) throw err(netCode(error), error.message);
            } finally { pending--; }
          },
          async delete() {
            pending++;
            try {
              const { error } = await sb.from('items').delete().match({ user_id: uid, kind, id });
              if (error) throw err(netCode(error), error.message);
            } finally { pending--; }
          },
          async get() {
            const { data, error } = await sb.from('items').select('data').match({ user_id: uid, kind, id }).maybeSingle();
            if (error) throw err(netCode(error), error.message);
            return { exists: !!data, data: () => (data ? data.data : undefined) };
          },
        };
      },
    };
  }
  const db = { collection: (path) => collection(String(path).split('/').pop()) };

  async function loadAll() {
    const out = { cellars: [], bottles: [], settings: [] };
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from('items').select('kind,id,data').range(from, from + 999);
      if (error) throw err(netCode(error), error.message);
      for (const r of data) if (out[r.kind]) out[r.kind].push({ ...r.data, id: r.id });
      if (data.length < 1000) break;
    }
    return out;
  }

  /* ---------- label photos ---------- */
  const urlCache = new Map();
  const assets = {
    async upload(blob) {
      const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg';
      const path = `${uid}/${crypto.randomUUID()}.${ext}`;
      const { error } = await sb.storage.from('labels').upload(path, blob, { contentType: blob.type || 'image/jpeg', upsert: false });
      if (error) throw err('failed', error.message);
      return { id: path };
    },
    async delete(id) {
      urlCache.delete(id);
      await sb.storage.from('labels').remove([id]);
    },
    async url(id) {
      const c = urlCache.get(id);
      if (c && c.exp > Date.now()) return c.url;
      const { data, error } = await sb.storage.from('labels').createSignedUrl(id, 3600);
      if (error) return '';
      urlCache.set(id, { url: data.signedUrl, exp: Date.now() + 3000 * 1000 });
      return data.signedUrl;
    },
  };
  // Any <img data-photo="..."> added to the page gets a signed URL for its private photo.
  function hydrate(root) {
    (root.querySelectorAll ? root.querySelectorAll('img[data-photo]:not([src])') : []).forEach(async (img) => {
      img.setAttribute('src', '');
      const u = await assets.url(img.dataset.photo);
      if (u) img.src = u; else img.remove();
    });
  }
  new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => n.nodeType === 1 && hydrate(n.parentNode || n))))
    .observe(document.documentElement, { childList: true, subtree: true });

  /* ---------- downloads ---------- */
  const downloads = {
    async save({ filename, data, type }) {
      const blob = data instanceof Blob ? data : new Blob([data], { type: type || 'text/csv;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = filename;
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    },
  };

  /* ---------- Claude, through the server function ---------- */
  const blobToB64 = (blob) => new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res({ media_type: blob.type || 'image/jpeg', data: String(r.result).split(',')[1] });
    r.onerror = () => rej(err('bad_image'));
    r.readAsDataURL(blob);
  });
  const sample = {
    async limits() { return { images: true, webSearch: true }; },
    async json(input, opts = {}) {
      const body = { tier: opts.modelTier === 'quick' ? 'quick' : 'default', webSearch: !!opts.webSearch };
      if (Array.isArray(input)) body.messages = input.map((m) => ({ role: m.role, content: String(m.content) }));
      else body.prompt = String(input);
      if (opts.images && opts.images.length) body.images = await Promise.all(opts.images.map(blobToB64));
      const { data, error } = await sb.functions.invoke('claude', { body });
      if (error) {
        let code = 'failed';
        try { const j = await error.context.json(); if (j && j.code) code = j.code; } catch (e) {
          if (error.name === 'FunctionsFetchError') code = 'unavailable';
        }
        if (code === 'daily_limit') code = 'rate_limited';
        throw err(code);
      }
      if (!data || !('result' in data)) throw err('invalid_json');
      return data.result;
    },
  };

  /* ---------- sign-in screen ---------- */
  const css = `
  .gate{position:fixed;inset:0;z-index:50;background:var(--bg);display:flex;align-items:center;justify-content:center;padding:24px}
  .gate .box{width:min(380px,100%)}
  .gate img{width:64px;height:64px;border-radius:14px;display:block;margin:0 0 18px}
  .gate h1{font-size:22px;color:var(--wine2);letter-spacing:.06em;margin-bottom:6px}
  .gate p{color:var(--mute);font-size:14px;margin:0 0 16px}
  .gate form{display:grid;grid-template-columns:1fr;gap:12px;margin:0}
  .gate .msg{min-height:20px;font-size:13px;color:var(--bad);margin:2px 0 0}
  .gate .msg.ok{color:var(--ok)}
  .gate .alt{margin-top:14px;font-size:14px;color:var(--mute)}`;
  function gate(html) {
    let g = document.getElementById('gate');
    if (!g) {
      const st = document.createElement('style'); st.textContent = css; document.head.append(st);
      g = document.createElement('div'); g.id = 'gate'; g.className = 'gate'; document.body.append(g);
    }
    g.innerHTML = `<div class="box"><img src="apple-touch-icon.png" alt=""><h1>CELLAR LEDGER</h1>${html}</div>`;
    return g;
  }
  function closeGate() { const g = document.getElementById('gate'); if (g) g.remove(); }

  function signInForm(mode, note) {
    const up = mode === 'up';
    const g = gate(`<p>${up ? 'Create your account. Use the email that was invited.' : 'Sign in to your cellar.'}</p>
      <form id="gf" autocomplete="on">
        <label>Email<input id="ge" type="email" autocomplete="email" required></label>
        <label>Password<input id="gp" type="password" autocomplete="${up ? 'new-password' : 'current-password'}" minlength="8" required></label>
        <button class="primary" type="submit">${up ? 'Create account' : 'Sign in'}</button>
        <p class="msg" id="gm"></p>
      </form>
      <div class="alt">${up ? 'Already have an account?' : 'New here?'} <button class="link" id="gs">${up ? 'Sign in' : 'Create an account'}</button>
      ${up ? '' : ' · <button class="link" id="gr">Forgot password</button>'}</div>`);
    if (note) { g.querySelector('#gm').textContent = note; g.querySelector('#gm').className = 'msg ok'; }
    g.querySelector('#gs').onclick = () => signInForm(up ? 'in' : 'up');
    const gr = g.querySelector('#gr');
    if (gr) gr.onclick = async () => {
      const email = g.querySelector('#ge').value.trim(), m = g.querySelector('#gm');
      if (!email) { m.className = 'msg'; m.textContent = 'Type your email first.'; return; }
      const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
      m.className = error ? 'msg' : 'msg ok';
      m.textContent = error ? error.message : 'If that email has an account, a reset link is on its way.';
    };
    g.querySelector('#gf').onsubmit = async (e) => {
      e.preventDefault();
      const email = g.querySelector('#ge').value.trim().toLowerCase(), password = g.querySelector('#gp').value, m = g.querySelector('#gm');
      const btn = g.querySelector('button[type=submit]'); btn.disabled = true; m.className = 'msg'; m.textContent = '';
      const { data, error } = up ? await sb.auth.signUp({ email, password }) : await sb.auth.signInWithPassword({ email, password });
      btn.disabled = false;
      if (error) { m.textContent = error.message; return; }
      if (up && !data.session) { signInForm('in', 'Check your email to confirm your account, then sign in.'); }
    };
  }

  function newPasswordForm() {
    const g = gate(`<p>Choose a new password.</p><form id="gf"><label>New password<input id="gp" type="password" autocomplete="new-password" minlength="8" required></label><button class="primary" type="submit">Save password</button><p class="msg" id="gm"></p></form>`);
    g.querySelector('#gf').onsubmit = async (e) => {
      e.preventDefault();
      const { error } = await sb.auth.updateUser({ password: g.querySelector('#gp').value });
      if (error) g.querySelector('#gm').textContent = error.message; else location.reload();
    };
  }

  async function signOut() { await sb.auth.signOut(); location.reload(); }

  // Resolves once someone invited is signed in.
  function start() {
    if (!sb) {
      gate('<p>This copy of Cellar Ledger is not connected to its database yet. Fill in config.js with your Supabase project URL and publishable key.</p>');
      return new Promise(() => {});
    }
    return new Promise((resolve) => {
      let done = false, recovering = false;
      const check = async (session) => {
        if (done || recovering) return;
        if (!session) { signInForm('in'); return; }
        const { data, error } = await sb.rpc('is_invited');
        if (error) { gate(`<p>Could not reach the cellar: ${error.message}</p><button class="ghost" onclick="location.reload()">Try again</button>`); return; }
        if (!data) {
          const g = gate(`<p>You're signed in as <b>${session.user.email.replace(/[<>&"]/g, '')}</b>, but this email hasn't been invited yet. Ask the person who shared the app to add it, then sign in again.</p><button class="ghost" id="go">Sign out</button>`);
          g.querySelector('#go').onclick = signOut; return;
        }
        done = true; uid = session.user.id; closeGate();
        resolve({ user: session.user });
      };
      sb.auth.onAuthStateChange((ev, session) => {
        if (ev === 'PASSWORD_RECOVERY') { recovering = true; newPasswordForm(); return; }
        if (ev === 'SIGNED_OUT') { if (done) location.reload(); else signInForm('in'); return; }
        if (ev === 'INITIAL_SESSION' || ev === 'SIGNED_IN') setTimeout(() => check(session), 0);
      });
    });
  }

  window.CL = { sb, start, db, loadAll, assets, downloads, sample, signOut, busy: () => pending > 0 };
})();
