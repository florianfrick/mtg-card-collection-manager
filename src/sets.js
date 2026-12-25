// Set completion: how much of each set a collection holds.
//
// The numerator comes from the collection itself (`card.set_code` +
// `card.collector_number`, which the exact-printing lookup already relies on);
// the denominator comes from Scryfall's set list: `printed_size` (the number
// printed on the cards — "143/280"), falling back to `card_count` for the older
// sets that do not carry it. Nothing new is stored, so this works on
// collections built before the feature existed.
//
// Owning extra treatments whose collector numbers run past the printed size
// (surge foils, "124s") can push the raw count above the total, so the
// percentage is clamped — the raw numbers are reported as they are.
import { setOwnership } from './db.js';
import { allSets } from './scryfall.js';
import { completionFrom } from './completion.js';

/**
 * One entry per set the collection touches, best progress first; see
 * completionFrom in src/completion.js for the shape and ordering.
 */
export async function setCompletion() {
  const owned = setOwnership();
  if (!owned.length) return completionFrom(owned, null);
  const catalog = await allSets();
  return completionFrom(owned, catalog);
}
