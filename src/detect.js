import { prepareScan, intoPreviewSpace } from './ocr.js';
import { ppocrWords, ppocrStatus } from './ppocr.js';
import { knownSets } from './scryfall.js';
import { identifyWords } from './identify.js';

/**
 * Full detection pipeline: OCR -> parse cues -> resolve to a printing -> score
 * the candidate printings so the UI can show how sure we are.
 *
 * The matching/scoring half lives in src/identify.js (pure JS) so the Android
 * app can run the exact same logic on device with its own OCR engine; this file
 * is the server's half: image preparation (src/ocr.js) and the PP-OCR sidecar.
 *
 * opts.ignoreKey: a `parsed.key` the caller has already handled (camera mode).
 * When OCR reads those same cues again nothing about the card changed, so
 * resolution is skipped and `unchanged` comes back true with an empty
 * top/printings — this is what keeps a camera polling one stationary card from
 * re-hitting Scryfall (see src/index.js).
 *
 * PP-OCR (PaddleOCR) is the only OCR engine: it reads the uploaded bytes as-is
 * (no preprocessing, see src/ocr.js) and a missing Python environment is a hard
 * failure — `detectCard` throws `ppocrStatus()`'s reason instead of degrading.
 *
 * Returns:
 *   text      OCR text with art/noise rows filtered out (what the UI shows)
 *   parsed    { setCode, collectorNumber, nameCandidates, rows, marks, key }
 *   top       the best-guess printing, carrying a `likelihood` (0..1), or null
 *   printings every other printing of the matched name (for the confirm step),
 *             each also carrying a `likelihood`
 *   identified { name, confidence, printings } — which *card* was recognized
 *             and how sure we are of that, kept apart from the per-printing
 *             `likelihood` above (a photo gives us the card, not the printing)
 *   preview   colour JPEG (Buffer) of the cropped card, for the UI
 *   words     every recognized word with its box (preview space) and confidence
 *   ms        how long PP-OCR took on this image
 *   ocrSize   { width, height } of the card preview (scales the boxes)
 *   legibility { textPx, minTextPx, ok } — height of the card's footer text in
 *             source pixels. `ok: false` means the cues are too small in the
 *             image to be readable, so a miss here is a framing problem, not a
 *             matching one (see measureLegibility in src/ocr.js)
 *   unchanged true when the cues matched `ignoreKey`, so nothing was resolved
 */
export async function detectCard(imageBuffer, { ignoreKey = '' } = {}) {
  const prep = await prepareScan(imageBuffer);
  const sets = await knownSets();
  // One OCR pass over the image exactly as uploaded; the word boxes come back in
  // the original's coordinates, so they are moved onto the card preview (and
  // parsed there, which is the space the cue bands are relative to). The sidecar
  // answers one request at a time, so concurrent /api/detect calls are
  // serialized for free (see src/ppocr.js).
  const read = await ppocrWords(prep.buffer);
  if (!read) {
    // The only engine, so this is fatal — the caller (route/CLI) reports it.
    const reason = ppocrStatus().reason || 'PP-OCR is unavailable';
    throw new Error(reason.includes('tools/ppocr/setup.md') ? reason : `${reason} (see tools/ppocr/setup.md)`);
  }
  const words = intoPreviewSpace(read.words, prep.origin);
  const identified = await identifyWords(words, sets, { ignoreKey, ms: read.ms ?? null });

  return {
    text: identified.text,
    parsed: identified.parsed,
    top: identified.top,
    printings: identified.printings,
    identified: identified.identified,
    preview: prep.preview,
    words,
    ms: identified.ms,
    ocrSize: prep.ocrSize,
    legibility: prep.legibility,
    unchanged: identified.unchanged,
  };
}
