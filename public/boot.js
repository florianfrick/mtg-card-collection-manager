// First module loaded on every page. On the web this does nothing. Inside the
// Android app (Capacitor injects window.Capacitor before page scripts) it
// installs a `/api/*` fetch bridge immediately and starts the on-device backend
// in parallel; API calls wait for the backend to finish loading storage, so the
// page's own module can run right away without racing it.

// Corner version badge on every page. /version.js is generated from package.json
// (scripts/build_www.mjs for the app, src/index.js for the web app); a missing
// file just means no badge, never a broken page.
function showVersionBadge(version) {
  if (!version || document.getElementById('app-version')) return;
  const el = document.createElement('div');
  el.id = 'app-version';
  el.className = 'app-version';
  el.textContent = 'v' + version;
  el.title = `MTG Collection Manager v${version}`;
  document.body.appendChild(el);
}
import('/version.js')
  .then((mod) => showVersionBadge(mod.APP_VERSION))
  .catch(() => { /* version module unavailable: no badge */ });

if (globalThis.Capacitor?.isNativePlatform?.()) {
  globalThis.__OCR_ENGINE_NAME = 'ML Kit';
  globalThis.__HIDE_SCAN_PREVIEW = true; // no card-crop preview on device (see camera.js)
  const realFetch = window.fetch.bind(window);
  let handleApi = null;
  let failure = null;
  const ready = import('/native/mobile/native-boot.js')
    .then((mod) => mod.startNativeBackend())
    .then((handler) => { handleApi = handler; })
    .catch((err) => {
      failure = err;
      console.error('MTG native backend failed to start:', err);
    });

  const jsonResponse = (status, payload) => new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

  window.fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : input?.url ?? String(input);
    let url = null;
    try { url = new URL(raw, location.origin); } catch { /* not a URL we handle */ }
    if (url && url.origin === location.origin && url.pathname.startsWith('/api/')) {
      await ready;
      if (failure || !handleApi) {
        return jsonResponse(500, { error: String(failure?.message || 'native backend unavailable') });
      }
      const method = (init.method || 'GET').toUpperCase();
      let body = init.body;
      if (typeof body === 'string' && body) {
        try { body = JSON.parse(body); } catch { /* leave as-is */ }
      }
      try {
        const res = await handleApi(method, url.pathname + url.search, body);
        const headers = { 'Content-Type': 'application/json', ...(res.headers || {}) };
        if (res.json !== undefined) {
          return new Response(JSON.stringify(res.json), { status: res.status || 200, headers });
        }
        return new Response(res.text ?? '', { status: res.status || 200, headers });
      } catch (e) {
        return jsonResponse(500, { error: String(e?.message || e) });
      }
    }
    return realFetch(input, init);
  };
}
