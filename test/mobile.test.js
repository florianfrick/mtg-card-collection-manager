// Unit tests for the Android app's on-device backend (mobile/store.js and
// mobile/api.js). No Android needed: the store mutators are pure in-memory JS
// (IndexedDB is only touched by initStore/persist, skipped here) and the local
// /api handlers reuse the same shared modules as the server.
import test from 'node:test';
import assert from 'node:assert/strict';

import * as store from '../mobile/store.js';
import { handleApi, autoAdd } from '../mobile/api.js';
import { configureSettingsStore, DEFAULT_SETTINGS } from '../src/economics.js';

configureSettingsStore({ getSetting: store.getSetting, setSetting: store.setSetting });
test.beforeEach(() => store.resetStore());

/** One candidate/card row in the shape the pages POST to /api/collection. */
const card = (over = {}) => ({
  scryfall_id: 'scry-1',
  name: 'Lightning Bolt',
  set_name: 'Foundations',
  set_code: 'fdn',
  collector_number: '199',
  rarity: 'common',
  image_url: 'https://example.test/card.jpg',
  tcgplayer_id: 42,
  price_usd: 2.5,
  foil: false,
  condition: 'NM',
  ...over,
});

const token = (over = {}) => card({ scryfall_id: 'scry-2', name: 'Opt', collector_number: '50', price_usd: 5, ...over });

test('adding copies: upsert on printing + finish + grade, duplicates live in quantity', () => {
  const first = store.addEntry(card(), 2);
  assert.equal(first.newCopy, true);
  assert.equal(first.addedCopies, 2);
  assert.equal(first.entry.quantity, 2);
  assert.equal(first.entry.foil, 0);
  assert.equal(first.entry.price_usd, 2.5);

  const again = store.addEntry(card());
  assert.equal(again.newCopy, false);
  assert.equal(again.entry.quantity, 3);
  assert.equal(again.entry.id, first.entry.id);

  const foil = store.addEntry(card({ foil: true, price_usd: 9 }));
  assert.notEqual(foil.entry.id, first.entry.id);
  assert.equal(foil.entry.foil, 1);
  assert.equal(foil.entry.price_usd, 9);

  const lp = store.addEntry(card({ condition: 'LP' }));
  assert.equal(lp.entry.condition, 'LP');

  assert.equal(store.listEntries().length, 3);
  assert.throws(() => store.addEntry(card({ condition: 'MINT' })), /condition must be one of/);
  assert.throws(() => store.addEntry({ name: 'no id' }), /scryfall_id is required/);
});

test('foil flip and re-grade move the row and merge into a row of the target kind', () => {
  const nm = store.addEntry(card(), 2).entry;
  const foil = store.addEntry(card({ foil: true, price_usd: 9 }), 1).entry;

  const mergedFoil = store.setEntryFoil(nm.id, true);
  assert.equal(mergedFoil.id, foil.id, 'survives as the existing foil row');
  assert.equal(mergedFoil.foil, 1);
  assert.equal(mergedFoil.quantity, 3);
  assert.equal(store.listEntries().length, 1);

  const back = store.setEntryFoil(foil.id, false);
  assert.equal(back.foil, 0);
  assert.equal(back.quantity, 3);

  store.resetStore();
  const nearMint = store.addEntry(card(), 1).entry;
  const lp = store.addEntry(card({ condition: 'LP' }), 2).entry;
  const regraded = store.setEntryCondition(nearMint.id, 'LP');
  assert.equal(regraded.id, lp.id);
  assert.equal(regraded.condition, 'LP');
  assert.equal(regraded.quantity, 3);
  assert.throws(() => store.setEntryCondition(lp.id, 'MINT'), /condition must be one of/);
  assert.equal(store.setEntryFoil(999999, true), null);
});

test('increment, decrement, exact quantity, removal, and validation', () => {
  const row = store.addEntry(card(), 2).entry;

  assert.equal(store.incrementEntry(row.id, 2).quantity, 4);
  assert.equal(store.decrementEntry(row.id, 3).quantity, 1);
  assert.equal(store.decrementEntry(row.id, 1), null);
  assert.equal(store.listEntries().length, 0);
  assert.equal(store.incrementEntry(row.id, 1), null);
  assert.equal(store.decrementEntry(row.id, 1), null);

  const second = store.addEntry(card(), 1).entry;
  assert.throws(() => store.setEntryQuantity(second.id, ''), /quantity must be a number/);
  assert.throws(() => store.setEntryQuantity(second.id, undefined), /quantity must be a number/);
  assert.equal(store.setEntryQuantity(second.id, 5).quantity, 5);
  assert.equal(store.setEntryQuantity(second.id, 0), null);
  assert.equal(store.listEntries().length, 0);

  // A fresh row's seeded price series and orphan-card pruning still work.
  store.addEntry(token(), 1);
  const third = store.addEntry(token(), 1).entry;
  assert.equal(store.removeEntry(third.id).changes, 1);
  assert.equal(store.removeEntry(third.id).changes, 0);
});

test('price snapshots: quantity-weighted portfolio, foil column, daily refresh coalesces', () => {
  store.addEntry(card(), 2); // 2 x $10 non-foil
  store.addEntry(card({ foil: true, price_usd: 25 }), 1); // 1 x $25 foil
  store.recordPrices([
    { scryfall_id: 'scry-1', price_usd: 12, price_usd_foil: 30, rarity: 'rare', tcgplayer_id: 77 },
  ]);
  // Same-day updates coalesce rather than adding a second point.
  const day = new Date().toISOString().slice(0, 10);
  assert.equal(store.lastSnapshotDay(), day);
  const series = store.priceHistory('scry-1');
  assert.equal(series.length, 1);
  assert.equal(series[0].price_usd, 12); // seeded 10, then today's snapshot 12
  assert.equal(series[0].price_usd_foil, 30);

  const portfolio = store.portfolioHistory();
  assert.equal(portfolio.length, 1);
  assert.equal(portfolio[0].day, day);
  assert.equal(portfolio[0].cards, 3);
  assert.equal(portfolio[0].total_usd, 2 * 12 + 30);
  assert.equal(store.cardsToSnapshot().join(','), 'scry-1');
});

test('set ownership groups distinct printings, copies and value per set', () => {
  store.addEntry(card({ set_code: 'fdn', collector_number: '1', price_usd: 10 }), 2);
  store.addEntry(card({ set_code: 'fdn', collector_number: '2', name: 'Opt', scryfall_id: 'scry-2', price_usd: 5 }), 1);
  store.addEntry(card({ set_code: 'woe', collector_number: '7', name: 'Cut Down', scryfall_id: 'scry-3', price_usd: 3 }), 1);
  store.addEntry(card({ foil: true, set_code: 'fdn', collector_number: '1', price_usd: 20 }), 1);

  const owned = store.setOwnership().sort((a, b) => a.code.localeCompare(b.code));
  assert.equal(owned.length, 2);
  const fdn = owned.find((o) => o.code === 'fdn');
  const woe = owned.find((o) => o.code === 'woe');
  assert.equal(fdn.owned, 2, 'foil copy of the same printing is not a second printing');
  assert.equal(fdn.copies, 4);
  assert.equal(fdn.value, 10 * 2 + 5 + 20);
  assert.equal(woe.owned, 1);
  assert.equal(woe.copies, 1);
  assert.equal(woe.value, 3);
});

test('scanner auto-add takes the best guess even at low likelihood, and refuses duplicates', () => {
  const guess = { ...card(), prices: { usd: 2.5, usd_foil: 9 }, likelihood: 0.04 };
  const first = autoAdd([guess], { condition: 'NM' });
  assert.equal(first.added, true);
  assert.equal(first.newCopy, true);
  assert.equal(first.entry.quantity, 1);
  assert.equal(first.entry.foil, 0);
  assert.equal(first.entry.price_usd, 2.5);
  assert.equal(store.listEntries().length, 1);
  assert.equal(store.hasPrinting('scry-1'), true);

  // Same printing scanned again (any likelihood, finish or grade): refused, nothing changes.
  const again = autoAdd([{ ...guess, likelihood: 0.9 }], { foil: true, condition: 'LP' });
  assert.equal(again.added, false);
  assert.equal(again.reason, 'duplicate');
  assert.deepEqual(again.candidate.scryfall_id, 'scry-1');
  assert.equal(store.listEntries().length, 1);
  assert.equal(store.listEntries()[0].quantity, 1);

  // A different printing is still added normally; no candidates is a no-match.
  const other = autoAdd([{ ...card({ scryfall_id: 'scry-9', collector_number: '300' }), prices: { usd: 1 } }], {});
  assert.equal(other.added, true);
  assert.equal(store.listEntries().length, 2);
  const none = autoAdd([], {});
  assert.equal(none.added, false);
  assert.equal(none.reason, 'no-match');
});

test('local API: collection CRUD, validation statuses, economics and exports', async () => {
  const call = (method, path, body) => handleApi(method, path, body);

  let res = await call('POST', '/api/collection', card());
  assert.equal(res.status, 200);
  assert.equal(res.json.entry.quantity, 1);
  const id = res.json.entry.id;
  assert.equal((await call('GET', '/api/collection')).json.length, 1);

  res = await call('PATCH', `/api/collection/${id}`, { copies: 2 });
  assert.equal(res.json.entry.quantity, 3);
  assert.equal(res.json.addedCopies, 2);

  res = await call('POST', `/api/collection/${id}/decrement`, { n: 1 });
  assert.equal(res.json.entry.quantity, 2);
  assert.equal(res.json.removed, false);

  res = await call('POST', `/api/collection/${id}/condition`, { condition: 'MP' });
  assert.equal(res.json.entry.condition, 'MP');

  res = await call('POST', `/api/collection/${id}/foil`, { foil: true });
  assert.equal(res.json.entry.foil, 1);

  res = await call('PUT', `/api/collection/${id}`, { quantity: 5 });
  assert.equal(res.json.entry.quantity, 5);
  assert.equal((await call('PUT', `/api/collection/${id}`, { quantity: 'x' })).status, 400);
  assert.equal((await call('PUT', `/api/collection/${id}`, {})).status, 400);
  assert.equal((await call('POST', `/api/collection/${id}/condition`, { condition: 'MINT' })).status, 400);
  assert.equal((await call('POST', '/api/collection/999999/decrement', { n: 1 })).status, 404);
  assert.equal((await call('DELETE', '/api/collection/999999')).status, 404);
  assert.equal((await call('GET', '/api/nope')).status, 404);

  // Undo the foil flip and grade so the economics snapshot is predictable.
  await call('POST', `/api/collection/${id}/foil`, { foil: false });
  await call('POST', `/api/collection/${id}/condition`, { condition: 'NM' });
  store.setEntryQuantity(id, 1);
  store.resetStore();

  // Three cards: two listable (one without a TCGplayer id) and one cheap box card.
  await call('POST', '/api/collection', token({ price_usd: 20, tcgplayer_id: 42 }));
  await call('POST', '/api/collection', card({ scryfall_id: 'scry-3', name: 'Counterspell', price_usd: 30, tcgplayer_id: null }));
  await call('POST', '/api/collection', card({ scryfall_id: 'scry-4', name: 'Llanowar Elves', price_usd: 2, tcgplayer_id: 99 }));

  res = await call('GET', '/api/economics');
  assert.equal(res.status, 200);
  assert.equal(res.json.settings.postage, DEFAULT_SETTINGS.postage);
  assert.equal(res.json.platforms.tcgplayer.label, 'TCGplayer');
  assert.equal(res.json.plan.totals.rows, 3);
  assert.equal(res.json.plan.totals.market, 52);
  assert.equal(res.json.plan.buckets.list.count, 2);
  assert.equal(res.json.plan.buckets.box.count, 1);
  assert.ok(res.json.insights.length > 0);

  res = await call('PUT', '/api/economics/settings', { postage: 2.5 });
  assert.equal(res.status, 200);
  assert.equal(res.json.settings.postage, 2.5);
  assert.equal(store.getSetting('economics').postage, 2.5);
  assert.equal((await call('PUT', '/api/economics/settings', { postage: 'free' })).status, 400);

  res = await call('GET', '/api/economics/export?format=buylist&bucket=box');
  assert.equal(res.status, 200);
  assert.match(res.text, /^Quantity,Name,Set Code/);
  assert.match(res.text, /Llanowar Elves/);
  assert.match(res.headers['Content-Disposition'], /buylist-order-\d{4}-\d{2}-\d{2}\.csv/);

  res = await call('GET', '/api/economics/export?format=tcgplayer&bucket=list');
  assert.equal(res.status, 200);
  assert.match(res.text, /^TCGplayer Id,Product Line/);
  assert.equal(res.headers['X-Skipped-Rows'], '1', 'the card without a TCGplayer id is reported, not silently dropped');
  assert.doesNotMatch(res.text, /Counterspell/, 'rows without a TCGplayer id are skipped, not exported');
  assert.match(res.text, /^42,Magic: The Gathering,Foundations,Opt,50,/m);

  res = await call('GET', '/api/economics/export?format=list&bucket=box');
  assert.match(res.text, /^1 Llanowar Elves \[FDN\] 199\r\n$/);

  assert.equal((await call('GET', '/api/economics/export?format=nope')).status, 400);
  assert.equal((await call('GET', '/api/economics/export?format=buylist&bucket=all')).status, 400);

  // Empty-state endpoints need no network.
  assert.deepEqual((await call('GET', '/api/printings?name=')).json, { printings: [] });
  store.resetStore();
  assert.deepEqual((await call('GET', '/api/sets')).json.summary, { sets: 0, complete: 0, cards: 0, value: 0 });
});
