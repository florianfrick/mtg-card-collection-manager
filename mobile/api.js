// On-device HTTP API for the Android app: the same `/api/*` endpoints the pages
// already call, answered locally instead of by the Express server. The pages
// are unchanged — native-boot.js installs a fetch interceptor that routes
// `/api/*` here, and these handlers reuse the server's shared JS modules
// (src/identify.js, src/scryfall.js, src/economics.js, src/completion.js) so
// card matching, pricing and the sell plan behave identically.
import { identifyWords } from '../src/identify.js';
import { namedFuzzy, printingsOf, knownSets, allSets, pricesForIds } from '../src/scryfall.js';
import { completionFrom } from '../src/completion.js';
import {
  PLATFORMS, DEFAULT_SETTINGS,
  loadSettings, saveSettings, plan, insights,
  tcgplayerCsv, buylistCsv, plainList,
} from '../src/economics.js';
import * as store from './store.js';

const MAX_OCR_DIM = 1920; // same frame cap as public/camera.js

const json = (status, body) => ({ status, json: body });
const err = (status, message) => ({ status, json: { error: String(message) } });

/** Map a manual POST body onto a collection row (mirrors entryFromBody in src/index.js). */
function entryFromBody(b = {}) {
  const foil = b.foil === true || b.foil === 1;
  return {
    scryfall_id: b.scryfall_id,
    name: b.name,
    set_name: b.set_name,
    set_code: b.set_code,
    collector_number: b.collector_number,
    rarity: b.rarity ?? null,
    image_url: b.image_url,
    tcgplayer_id: b.tcgplayer_id ?? null,
    foil,
    condition: b.condition ?? undefined,
    price_usd: foil
      ? (b.prices?.usd_foil ?? b.price_usd ?? null)
      : (b.prices?.usd ?? b.price_usd ?? null),
  };
}

/**
 * Store the most likely candidate and report what happened.
 *
 * The mobile scanner adds the best guess even when its per-printing likelihood
 * is low (e.g. OCR read the title but not the tiny set/number line): the user
 * fixes the version with the picker on the session card. A scan never adds a
 * duplicate — if any copy of that printing is already in the collection (any
 * finish or grade) the scan is a no-op and the UI keeps its current state.
 */
export function autoAdd(candidates, { foil = false, condition = undefined } = {}) {
  const candidate = candidates?.[0] ?? null;
  if (!candidate) return { added: false, candidate: null, reason: 'no-match' };
  const likelihood = candidate.likelihood ?? 0;
  if (store.hasPrinting(candidate.scryfall_id)) {
    return { added: false, candidate, likelihood, reason: 'duplicate' };
  }
  try {
    const { entry, newCopy, addedCopies } = store.addEntry(entryFromBody({ ...candidate, foil, condition }));
    return { added: true, newCopy, addedCopies, candidate, likelihood, entry, foil: !!foil, condition: entry?.condition ?? null };
  } catch (e) {
    return { added: false, candidate, likelihood, reason: 'error', message: String(e?.message || e) };
  }
}

/**
 * Visual printing check — placeholder.
 *
 * When OCR read the card name but not the set/number line, the top candidate is
 * only a guess among that card's printings. This is where a local image check
 * (e.g. comparing the card's art / collector-number crop against Scryfall's
 * images) will re-rank, confirm or reject that guess before it is auto-added.
 * Deferred: for now it returns the candidates unchanged, so the best guess is
 * added and the session card's version picker lets the user correct it.
 */
async function visuallyCheckPrinting(candidates, _image, _context = {}) {
  return candidates;
}

// ---- Image -> OCR words (ML Kit via the native plugin) ----------------------

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('could not decode the image'));
    img.src = src;
  });
}

/** Normalize an upload/photo to a <=1920px JPEG the native OCR can decode. */
async function prepareImage(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl) throw new Error('image must be a base64 string or data URL');
  const src = dataUrl.startsWith('data:') ? dataUrl : `data:image/jpeg;base64,${dataUrl}`;
  const img = await loadImage(src);
  const sw = img.naturalWidth || img.width;
  const sh = img.naturalHeight || img.height;
  const scale = Math.min(1, MAX_OCR_DIM / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  // A camera frame is already a <=1920px JPEG: re-encoding it would only lose
  // detail the footer text needs.
  if (scale === 1 && /^data:image\/jpe?g/i.test(src)) return { jpeg: src, width: w, height: h };
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(img, 0, 0, w, h);
  return { jpeg: canvas.toDataURL('image/jpeg', 0.9), width: w, height: h };
}

async function runOcr(dataUrl) {
  const { jpeg, width, height } = await prepareImage(dataUrl);
  const native = globalThis.Capacitor?.Plugins?.MtgNative;
  if (!native?.recognizeText) throw new Error('on-device OCR is unavailable (MtgNative plugin missing)');
  const started = performance.now();
  const res = await native.recognizeText({ image: jpeg });
  const elapsed = Math.round(performance.now() - started);
  const words = (res?.words || []).map((w) => ({
    text: String(w.text ?? ''),
    conf: Number(w.conf ?? 100),
    x0: Number(w.x0 ?? 0),
    y0: Number(w.y0 ?? 0),
    x1: Number(w.x1 ?? 0),
    y1: Number(w.y1 ?? 0),
  }));
  return {
    jpeg,
    words,
    ms: res?.ms ?? elapsed,
    ocrSize: { width: Number(res?.width) || width, height: Number(res?.height) || height },
  };
}

/** Visual check (currently a pass-through) followed by the best-guess add. */
async function autoAddForScan(candidates, image, opts) {
  const ranked = await visuallyCheckPrinting(candidates, image, opts);
  return autoAdd(ranked, opts);
}

async function handleDetect(body = {}) {
  const { jpeg, words, ms, ocrSize } = await runOcr(body.image);
  const sets = await knownSets();
  const ignoreCues = typeof body.ignoreCues === 'string' ? body.ignoreCues : '';
  const id = await identifyWords(words, sets, { ignoreKey: ignoreCues, ms });

  const seen = new Set();
  const candidates = [];
  for (const c of [id.top, ...id.printings]) {
    if (!c || seen.has(c.scryfall_id)) continue;
    seen.add(c.scryfall_id);
    candidates.push(c);
  }
  candidates.sort((a, b) => (b.likelihood ?? 0) - (a.likelihood ?? 0));
  const shortlist = candidates.slice(0, 20);

  const foil = body.foil === true || body.foil === 1;
  const condition = typeof body.condition === 'string' ? body.condition : undefined;
  const autoAdded = body.autoAdd !== true ? null
    : id.unchanged ? { added: false, candidate: null, reason: 'same-card' }
    : await autoAddForScan(shortlist, jpeg, { foil, condition });
  if (autoAdded?.added) await store.persist();

  return {
    text: id.text,
    parsed: id.parsed,
    candidates: shortlist,
    // Every printing of the recognized card (for the version dropdown on the
    // session card); `candidates` stays the shortlist for the older UIs.
    versions: candidates,
    top: id.top,
    identified: id.identified,
    unchanged: id.unchanged,
    autoAdded,
    croppedImage: jpeg,
    words,
    ms: id.ms,
    ocrSize,
    // No footer-text-size estimate yet on device; the UI treats null as "no
    // warning" rather than telling the user to move closer on a good read.
    legibility: null,
  };
}

// ---- Economics & exports -----------------------------------------------------

function economicsFor() {
  const settings = loadSettings();
  const p = plan(store.listEntries(), settings);
  return { settings, plan: p, insights: insights(p) };
}

const EXPORTS = {
  tcgplayer: { name: 'tcgplayer-inventory', ext: 'csv', type: 'text/csv', bucket: 'list', build: tcgplayerCsv },
  buylist: { name: 'buylist-order', ext: 'csv', type: 'text/csv', bucket: 'box', build: buylistCsv },
  list: { name: 'buylist-list', ext: 'txt', type: 'text/plain', bucket: 'box', build: plainList },
};

function handleExport(query) {
  const format = String(query.get('format') ?? 'tcgplayer').toLowerCase();
  const spec = EXPORTS[format];
  if (!spec) return err(400, `format must be one of ${Object.keys(EXPORTS).join(', ')}`);
  const bucket = String(query.get('bucket') ?? spec.bucket).toLowerCase();
  if (bucket !== 'list' && bucket !== 'box') return err(400, 'bucket must be "list" or "box"');
  const { plan: p } = economicsFor();
  const built = spec.build(p.buckets[bucket].cards);
  const body = built.csv ?? built.text ?? '';
  const stamp = new Date().toISOString().slice(0, 10);
  return {
    status: 200,
    text: body,
    headers: {
      'Content-Type': `${spec.type}; charset=utf-8`,
      'Content-Disposition': `attachment; filename="${spec.name}-${stamp}.${spec.ext}"`,
      ...(built.skipped ? { 'X-Skipped-Rows': String(built.skipped) } : {}),
    },
    filename: `${spec.name}-${stamp}.${spec.ext}`,
    mime: spec.type,
  };
}

// ---- Router -------------------------------------------------------------------

/**
 * Handle one `/api/*` request locally. Returns { status, json | text, headers? }.
 * `body` is the parsed JSON body, if any.
 */
export async function handleApi(method, rawPath, body) {
  const url = new URL(rawPath, 'https://localhost');
  const path = url.pathname;
  const m = method.toUpperCase();
  const seg = path.split('/').filter(Boolean); // ['api', ...]

  try {
    // ---- detection / search ----
    if (path === '/api/detect' && m === 'POST') return json(200, await handleDetect(body || {}));

    if (path === '/api/printings' && m === 'GET') {
      const name = (url.searchParams.get('name') || '').trim();
      if (!name) return json(200, { printings: [] });
      const card = await namedFuzzy(name);
      const printings = card ? await printingsOf(card.name) : [];
      return json(200, { printings });
    }

    // ---- collection ----
    if (path === '/api/collection' && m === 'GET') return json(200, store.listEntries());

    if (path === '/api/collection' && m === 'POST') {
      try {
        const res = store.addEntry(entryFromBody(body || {}), body?.copies ?? 1);
        await store.persist();
        return json(200, res);
      } catch (e) {
        return err(400, e?.message || e);
      }
    }

    if (seg[1] === 'collection' && seg[2] && !seg[3]) {
      const id = seg[2];
      if (m === 'DELETE') {
        const res = store.removeEntry(id);
        if (!res.changes) return err(404, 'not found');
        await store.persist();
        return json(200, { changes: res.changes });
      }
      if (m === 'PATCH') {
        const n = Math.max(1, Math.floor(Number(body?.copies ?? 1) || 1));
        const entry = store.incrementEntry(id, n);
        if (!entry) return err(404, 'not found');
        await store.persist();
        return json(200, { entry, addedCopies: n });
      }
      if (m === 'PUT') {
        if (!store.entryExists(id)) return err(404, 'not found');
        try {
          const entry = store.setEntryQuantity(id, body?.quantity);
          await store.persist();
          return json(200, { entry, removed: !entry });
        } catch (e) {
          return err(400, e?.message || e);
        }
      }
    }

    if (seg[1] === 'collection' && seg[2] && seg[3] && !seg[4]) {
      const id = seg[2];
      if (seg[3] === 'decrement' && m === 'POST') {
        if (!store.entryExists(id)) return err(404, 'not found');
        try {
          const entry = store.decrementEntry(id, body?.n ?? 1);
          await store.persist();
          return json(200, { entry, removed: !entry });
        } catch (e) {
          return err(400, e?.message || e);
        }
      }
      if (seg[3] === 'foil' && m === 'POST') {
        if (!store.entryExists(id)) return err(404, 'not found');
        try {
          const entry = store.setEntryFoil(id, body?.foil === true || body?.foil === 1);
          await store.persist();
          return json(200, { entry });
        } catch (e) {
          return err(400, e?.message || e);
        }
      }
      if (seg[3] === 'condition' && m === 'POST') {
        if (!store.entryExists(id)) return err(404, 'not found');
        try {
          const entry = store.setEntryCondition(id, body?.condition);
          await store.persist();
          return json(200, { entry });
        } catch (e) {
          return err(400, e?.message || e);
        }
      }
    }

    // ---- prices ----
    if (path === '/api/prices/portfolio' && m === 'GET') return json(200, store.portfolioHistory());
    if (seg[1] === 'prices' && seg[2] && !seg[3] && m === 'GET') {
      return json(200, store.priceHistory(decodeURIComponent(seg[2])));
    }

    // ---- sets ----
    if (path === '/api/sets' && m === 'GET') {
      const owned = store.setOwnership();
      if (!owned.length) return json(200, completionFrom(owned, null));
      const catalog = await allSets();
      return json(200, completionFrom(owned, catalog));
    }

    // ---- economics ----
    if (path === '/api/economics' && m === 'GET') {
      return json(200, { ...economicsFor(), platforms: PLATFORMS, defaults: DEFAULT_SETTINGS });
    }
    if (path === '/api/economics/settings' && m === 'PUT') {
      try {
        const settings = saveSettings(body ?? {});
        await store.persist();
        const p = plan(store.listEntries(), settings);
        return json(200, { settings, plan: p, insights: insights(p) });
      } catch (e) {
        return err(400, e?.message || e);
      }
    }
    if (path === '/api/economics/export' && m === 'GET') return handleExport(url.searchParams);
  } catch (e) {
    return err(500, e?.message || e);
  }
  return err(404, 'not found');
}

// The `/api/*` fetch bridge that calls handleApi() lives in public/boot.js so
// it is installed before the page's own module script runs.

/**
 * Bring today's prices into the collection when the last snapshot is older
 * than today: the Android counterpart of src/prices.js's daily snapshot.
 */
export async function refreshPricesIfStale() {
  const day = new Date().toISOString().slice(0, 10);
  if (store.lastSnapshotDay() === day) return { skipped: true };
  const ids = store.cardsToSnapshot();
  if (!ids.length) return { skipped: true };
  const prices = await pricesForIds(ids);
  const rows = ids.map((id) => ({
    scryfall_id: id,
    price_usd: prices.get(id)?.usd ?? null,
    price_usd_foil: prices.get(id)?.usd_foil ?? null,
    rarity: prices.get(id)?.rarity ?? null,
    tcgplayer_id: prices.get(id)?.tcgplayer_id ?? null,
  }));
  store.recordPrices(rows);
  await store.persist();
  return { cards: ids.length };
}
