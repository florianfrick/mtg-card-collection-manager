// Android backend startup, imported by /boot.js inside the Capacitor app.
// Loads the persisted collection into memory and returns the local `/api/*`
// handler; the remaining setup (camera permission wrapper, export downloads,
// daily price refresh) is wired here before the returned handler goes live.
import { initStore, getSetting, setSetting } from './store.js';
import { configureSettingsStore } from '../src/economics.js';
import { handleApi, refreshPricesIfStale } from './api.js';

export async function startNativeBackend() {
  await initStore();
  configureSettingsStore({ getSetting, setSetting });
  patchCameraPermission();
  installDownloadBridge();
  schedulePriceRefresh();
  return handleApi;
}

const native = () => globalThis.Capacitor?.Plugins?.MtgNative ?? null;

// ---- Camera permission -------------------------------------------------------
// WebView getUserMedia needs the Android runtime permission granted first; the
// enable-camera button stays the user's explicit action, this just chains the
// system prompt in front of the stream request.
function patchCameraPermission() {
  if (!navigator.mediaDevices?.getUserMedia) return;
  const realGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    const plugin = native();
    if (plugin?.ensureCameraPermission) {
      const res = await plugin.ensureCameraPermission();
      if (!res?.granted) throw new Error('camera permission denied');
    }
    return realGum(constraints);
  };
}

// ---- Export downloads --------------------------------------------------------
// sell.html downloads by navigating to /api/economics/export (a plain browser
// GET + attachment). A WebView cannot save that itself, so the click is caught
// in the capture phase, fetched through the local API and written into the
// phone's Downloads folder by the native plugin.
function toast(msg) {
  let el = document.getElementById('native-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'native-toast';
    el.style.cssText =
      'position:fixed;left:50%;bottom:22px;transform:translateX(-50%);max-width:88%;z-index:9999;' +
      'background:#2b2520;color:#fff;padding:10px 16px;border-radius:10px;font:14px/1.4 system-ui,sans-serif;' +
      'box-shadow:0 6px 24px rgba(0,0,0,.28);transition:opacity .25s;text-align:center;';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.style.opacity = '1';
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.style.opacity = '0'; }, 3200);
}

async function downloadExport(format, bucket) {
  const res = await fetch(`/api/economics/export?format=${encodeURIComponent(format)}&bucket=${encodeURIComponent(bucket)}`);
  if (!res.ok) {
    let msg = `export failed (${res.status})`;
    try { msg = (await res.json()).error || msg; } catch { /* not JSON */ }
    throw new Error(msg);
  }
  const text = await res.text();
  const cd = res.headers.get('Content-Disposition') || '';
  const m = /filename="([^"]+)"/.exec(cd);
  const name = m ? m[1] : `mtg-export-${Date.now()}.txt`;
  const plugin = native();
  if (!plugin?.saveDownload) throw new Error('file saving is unavailable');
  const saved = await plugin.saveDownload({
    name,
    mime: name.endsWith('.csv') ? 'text/csv' : 'text/plain',
    text,
  });
  toast(`Saved ${saved?.path || name}`);
}

function installDownloadBridge() {
  document.addEventListener('click', (e) => {
    const btn = e.target?.closest?.('.bucket-dl');
    if (!btn) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    downloadExport(btn.dataset.format, btn.dataset.bucket)
      .catch((err) => alert('Download failed: ' + (err?.message || err)));
  }, true);
}

// ---- Daily price snapshot ----------------------------------------------------
// Fire and forget: the pages render cached prices immediately; a stale day is
// refreshed in the background (the server does the same 10s after boot).
function schedulePriceRefresh() {
  setTimeout(() => {
    refreshPricesIfStale()
      .then((r) => { if (r?.cards) window.dispatchEvent(new CustomEvent('mtg-prices-updated', { detail: r })); })
      .catch((err) => console.warn('price refresh failed:', err));
  }, 1500);
}
