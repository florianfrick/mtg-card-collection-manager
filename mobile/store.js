// On-device data store for the Android app. Same rows and contracts as the
// server's SQLite database (src/db.js), kept in memory as one JSON state and
// persisted to IndexedDB (so the collection survives app restarts, with no
// native database plugin).
//
// Everything here is synchronous except initStore()/persist(): handlers in
// mobile/api.js await persist() after a mutation, exactly like the server's
// synchronous SQLite writes would block until committed.
import { CONDITION_CODES, DEFAULT_CONDITION, normalizeCondition } from '../src/condition.js';

const IDB_NAME = 'mtg-collection-manager';
const IDB_STORE = 'state';
const IDB_KEY = 'state';

const blankState = () => ({
  nextCollectionId: 1,
  cards: {}, // scryfall_id -> identity + cached prices
  collection: [], // { id, scryfall_id, quantity, added_at, price_at_add, foil, condition }
  price_snapshot: [], // { scryfall_id, day, price_usd, price_usd_foil }
  setting: {}, // key -> JSON value
  meta: { lastSnapshotDay: null },
});

let state = blankState();
let dbp = null;

/** Wipe the in-memory state (unit tests only; does not touch IndexedDB). */
export function resetStore() {
  state = blankState();
}

const isoDay = () => new Date().toISOString().slice(0, 10);

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('could not open local storage'));
  });
}

/** Load the persisted state (call once before any other function). */
export async function initStore() {
  dbp = await idbOpen();
  const raw = await new Promise((resolve, reject) => {
    const tx = dbp.transaction(IDB_STORE, 'readonly');
    const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
  let stored = null;
  try {
    stored = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    stored = null; // a corrupt blob starts a fresh collection instead of crashing boot
  }
  state = { ...blankState(), ...(stored || {}) };
  state.cards ||= {};
  state.collection ||= [];
  state.price_snapshot ||= [];
  state.setting ||= {};
  state.meta ||= { lastSnapshotDay: null };
  state.nextCollectionId ||= state.collection.reduce((m, r) => Math.max(m, r.id || 0), 0) + 1;
  return state;
}

/** Write the whole state blob to IndexedDB. */
export function persist() {
  if (!dbp) return Promise.resolve();
  const snapshot = JSON.stringify(state);
  return new Promise((resolve, reject) => {
    const tx = dbp.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(snapshot, IDB_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('local storage write aborted'));
  });
}

// ---- Cards & prices ---------------------------------------------------------

function upsertCard(e) {
  const prev = state.cards[e.scryfall_id] || { scryfall_id: e.scryfall_id };
  const num = e.collector_number == null || e.collector_number === '' ? null : String(e.collector_number);
  const tcg = Number.isFinite(Number(e.tcgplayer_id)) && e.tcgplayer_id !== null && e.tcgplayer_id !== ''
    ? Number(e.tcgplayer_id) : null;
  state.cards[e.scryfall_id] = {
    ...prev,
    scryfall_id: e.scryfall_id,
    name: e.name ?? prev.name ?? '',
    set_name: e.set_name ?? prev.set_name ?? null,
    set_code: e.set_code ?? prev.set_code ?? null,
    collector_number: num ?? prev.collector_number ?? null,
    rarity: e.rarity ?? prev.rarity ?? null,
    image_url: e.image_url ?? prev.image_url ?? null,
    tcgplayer_id: tcg ?? prev.tcgplayer_id ?? null,
    current_price_usd: prev.current_price_usd ?? null,
    current_price_foil_usd: prev.current_price_foil_usd ?? null,
  };
  return state.cards[e.scryfall_id];
}

function findSnapshot(scryfallId, day) {
  return state.price_snapshot.find((p) => p.scryfall_id === scryfallId && p.day === day) || null;
}

/** Upsert one card's price for a day and refresh its cached current price. */
function recordPriceAt(scryfallId, priceUsd, day, priceUsdFoil = null) {
  let row = findSnapshot(scryfallId, day);
  if (!row) {
    row = { scryfall_id: scryfallId, day, price_usd: null, price_usd_foil: null };
    state.price_snapshot.push(row);
  }
  if (priceUsd != null) row.price_usd = priceUsd;
  if (priceUsdFoil != null) row.price_usd_foil = priceUsdFoil;
  const card = state.cards[scryfallId];
  if (card) {
    const now = new Date().toISOString();
    if (priceUsd != null) { card.current_price_usd = priceUsd; card.price_updated_at = now; }
    if (priceUsdFoil != null) { card.current_price_foil_usd = priceUsdFoil; card.price_foil_updated_at = now; }
  }
}

/**
 * Record today's prices for many cards — the daily snapshot job.
 * `rows` = [{ scryfall_id, price_usd, price_usd_foil, rarity?, tcgplayer_id? }].
 */
export function recordPrices(rows) {
  const day = isoDay();
  let written = 0;
  for (const r of rows) {
    const card = state.cards[r.scryfall_id];
    if (!card) continue;
    if (r.rarity && !card.rarity) card.rarity = r.rarity;
    if (Number.isFinite(Number(r.tcgplayer_id)) && r.tcgplayer_id != null && card.tcgplayer_id == null) {
      card.tcgplayer_id = Number(r.tcgplayer_id);
    }
    if (r.price_usd == null && r.price_usd_foil == null) continue;
    recordPriceAt(r.scryfall_id, r.price_usd ?? null, day, r.price_usd_foil ?? null);
    written++;
  }
  if (written) state.meta.lastSnapshotDay = day;
  return written;
}

/** Distinct Scryfall ids across the collection — what to snapshot. */
export function cardsToSnapshot() {
  return [...new Set(state.collection.map((r) => r.scryfall_id))];
}

/** The most recent day any snapshot was recorded, or null. */
export function lastSnapshotDay() {
  let max = null;
  for (const p of state.price_snapshot) if (!max || p.day > max) max = p.day;
  return max ?? state.meta.lastSnapshotDay ?? null;
}

/** The price series for one card, oldest first. Both finishes included. */
export function priceHistory(scryfallId) {
  return state.price_snapshot
    .filter((p) => p.scryfall_id === scryfallId)
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((p) => ({ day: p.day, price_usd: p.price_usd ?? null, price_usd_foil: p.price_usd_foil ?? null }));
}

/**
 * The collection's total market value per day, quantity-weighted; each row is
 * valued at its own finish's price (foil rows fall back to the non-foil series
 * for days before foil tracking existed). Same shape as db.js portfolioHistory().
 */
export function portfolioHistory() {
  const byDay = new Map();
  for (const p of state.price_snapshot) {
    const rows = state.collection.filter((r) => r.scryfall_id === p.scryfall_id);
    if (!rows.length) continue;
    let agg = byDay.get(p.day);
    if (!agg) { agg = { day: p.day, total_usd: 0, cards: 0 }; byDay.set(p.day, agg); }
    for (const r of rows) {
      const price = r.foil ? (p.price_usd_foil ?? p.price_usd) : p.price_usd;
      if (price != null) agg.total_usd += price * r.quantity;
      agg.cards += r.quantity;
    }
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

// ---- Collection -------------------------------------------------------------

/** The flattened row shape the pages expect (matches ENTRY_SELECT in db.js). */
function entryView(row) {
  if (!row) return null;
  const c = state.cards[row.scryfall_id] || {};
  const foil = row.foil ? 1 : 0;
  return {
    id: row.id,
    scryfall_id: row.scryfall_id,
    name: c.name ?? null,
    set_name: c.set_name ?? null,
    set_code: c.set_code ?? null,
    rarity: c.rarity ?? null,
    collector_number: c.collector_number ?? null,
    image_url: c.image_url ?? null,
    tcgplayer_id: c.tcgplayer_id ?? null,
    price_usd: foil
      ? (c.current_price_foil_usd ?? row.price_at_add ?? null)
      : (c.current_price_usd ?? row.price_at_add ?? null),
    price_at_add: row.price_at_add ?? null,
    current_price_usd: c.current_price_usd ?? null,
    current_price_foil_usd: c.current_price_foil_usd ?? null,
    quantity: row.quantity,
    foil,
    condition: row.condition,
    added_at: row.added_at,
  };
}

function findRow(id) {
  return state.collection.find((r) => r.id === Number(id)) || null;
}

function findEntry(scryfallId, foil = 0, condition = DEFAULT_CONDITION) {
  const row = state.collection.find(
    (r) => r.scryfall_id === scryfallId && r.foil === foil && r.condition === condition
  );
  return entryView(row);
}

/**
 * Add copies of a printing (upsert on printing + finish + grade).
 * Returns { changes, newCopy, addedCopies, entry } like db.addEntry().
 */
export function addEntry(e, copies = 1) {
  if (!e?.scryfall_id) throw new Error('scryfall_id is required');
  const n = Math.max(1, Math.floor(Number(copies) || 1));
  const foil = e.foil ? 1 : 0;
  const condition = e.condition == null ? DEFAULT_CONDITION : normalizeCondition(e.condition);
  if (!condition) throw new Error(`condition must be one of ${CONDITION_CODES.join(', ')}`);
  upsertCard(e);
  const day = isoDay();
  // Seed today's point so a fresh card has a series without waiting for the
  // price snapshot — the price belongs to whichever finish was added.
  if (e.price_usd != null) {
    if (foil) recordPriceAt(e.scryfall_id, null, day, e.price_usd);
    else recordPriceAt(e.scryfall_id, e.price_usd, day);
  }
  let row = state.collection.find(
    (r) => r.scryfall_id === e.scryfall_id && r.foil === foil && r.condition === condition
  );
  const existed = !!row;
  if (row) {
    row.quantity += n;
  } else {
    row = {
      id: state.nextCollectionId++,
      scryfall_id: e.scryfall_id,
      quantity: n,
      added_at: new Date().toISOString(),
      price_at_add: e.price_usd ?? null,
      foil,
      condition,
    };
    state.collection.push(row);
  }
  return { changes: 1, newCopy: !existed, addedCopies: n, entry: entryView(row) };
}

/** Move a row onto another finish/grade, merging with a row already owned. */
function moveEntryTo(id, { foil, condition }) {
  const row = findRow(id);
  if (!row) return null;
  const target = { foil: foil ?? row.foil, condition: condition ?? row.condition };
  if (target.foil === row.foil && target.condition === row.condition) return entryView(row);
  const other = state.collection.find(
    (r) => r.id !== row.id && r.scryfall_id === row.scryfall_id && r.foil === target.foil && r.condition === target.condition
  );
  if (other) {
    other.quantity += row.quantity;
    if (row.added_at < other.added_at) other.added_at = row.added_at;
    state.collection.splice(state.collection.indexOf(row), 1);
    return entryView(other);
  }
  row.foil = target.foil;
  row.condition = target.condition;
  return entryView(row);
}

/** Flip a row between foil and non-foil (merging into a row of that finish). */
export function setEntryFoil(id, foil) {
  return moveEntryTo(id, { foil: foil ? 1 : 0 });
}

/** Re-grade a row (NM -> LP etc.), merging into a row of that grade. */
export function setEntryCondition(id, condition) {
  const code = normalizeCondition(condition);
  if (!code) throw new Error(`condition must be one of ${CONDITION_CODES.join(', ')}`);
  return moveEntryTo(id, { condition: code });
}

/** Is any copy of this printing (any finish or grade) already in the collection? */
export function hasPrinting(scryfallId) {
  return state.collection.some((r) => r.scryfall_id === scryfallId);
}

export function entryExists(id) {
  return !!findRow(id);
}

export function listEntries() {
  return state.collection.slice().sort((a, b) => b.id - a.id).map(entryView);
}

/** Per-set totals: distinct printings owned, copies, and current value. */
export function setOwnership() {
  const groups = new Map();
  for (const r of state.collection) {
    const c = state.cards[r.scryfall_id];
    if (!c?.set_code) continue;
    const code = String(c.set_code).toLowerCase();
    let g = groups.get(code);
    if (!g) { g = { code, numbers: new Set(), copies: 0, value: 0 }; groups.set(code, g); }
    if (c.collector_number != null) g.numbers.add(c.collector_number);
    g.copies += r.quantity;
    const price = r.foil
      ? (c.current_price_foil_usd ?? c.current_price_usd ?? 0)
      : (c.current_price_usd ?? 0);
    g.value += price * r.quantity;
  }
  return [...groups.values()].map((g) => ({
    code: g.code, owned: g.numbers.size, copies: g.copies, value: g.value,
  }));
}

export function removeEntry(id) {
  const i = state.collection.findIndex((r) => r.id === Number(id));
  if (i < 0) return { changes: 0 };
  state.collection.splice(i, 1);
  pruneOrphanCards();
  return { changes: 1 };
}

export function incrementEntry(id, n = 1) {
  const inc = Math.max(1, Math.floor(Number(n) || 1));
  const row = findRow(id);
  if (!row) return null;
  row.quantity += inc;
  return entryView(row);
}

export function decrementEntry(id, n = 1) {
  const dec = Math.max(1, Math.floor(Number(n) || 1));
  const row = findRow(id);
  if (!row) return null;
  if (row.quantity - dec <= 0) {
    state.collection.splice(state.collection.indexOf(row), 1);
    pruneOrphanCards();
    return null;
  }
  row.quantity -= dec;
  return entryView(row);
}

export function setEntryQuantity(id, qty) {
  const blank = qty === null || qty === undefined || (typeof qty === 'string' && qty.trim() === '');
  const n = blank ? NaN : Number(qty);
  if (!Number.isFinite(n)) throw new Error('quantity must be a number');
  const q = Math.floor(n);
  const row = findRow(id);
  if (q <= 0) {
    if (row) state.collection.splice(state.collection.indexOf(row), 1);
    pruneOrphanCards();
    return null;
  }
  if (!row) return null;
  row.quantity = q;
  return entryView(row);
}

/** Drop cached card rows no collection row points at any more. */
function pruneOrphanCards() {
  const used = new Set(state.collection.map((r) => r.scryfall_id));
  for (const id of Object.keys(state.cards)) {
    if (!used.has(id)) delete state.cards[id];
  }
}

// ---- Settings ---------------------------------------------------------------

export function getSetting(key, fallback = null) {
  if (!(key in state.setting)) return fallback;
  return state.setting[key] ?? fallback;
}

export function setSetting(key, value) {
  state.setting[key] = value;
  return value;
}
