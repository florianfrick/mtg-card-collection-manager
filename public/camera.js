// Camera mode: hold one card at a time in front of the camera and each new
// card is read, added to the collection, and shown as a card in the session
// stack below the scanner. The scanner controls above the stack never move:
// the stack is a fixed-height scroll area, newest card on top.
//
// Rate limiting, most important first:
//   1. the backend skips every lookup while `ignoreCues` still matches the frame
//      (a stationary card = one OCR pass, zero Scryfall requests),
//   2. Scryfall lookups are memoized per process (src/scryfall.js),
//   3. frames are sequential, so a slow OCR pass can never stack requests,
//   4. the pace is slow enough for someone swapping cards by hand.
import { $, api, escapeHtml } from './shared.js';

const DEFAULT_PACE_MS = 1500;
// Frames are downscaled to this before upload, so it must not be below the card
// size the OCR needs: the collector number is ~1.4% of the card's width, so
// throwing away pixels here throws away the cues.
const MAX_FRAME_DIM = 1920;
const STACK_MAX = 40; // session cards kept in the UI/stack
const FINISHES = ['nonfoil', 'foil'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shortLabel = (c) =>
  `${c?.name ?? 'Card'} · ${String(c?.set_code ?? '').toUpperCase()} #${c?.collector_number ?? '?'}`;
const stamp = () => new Date().toLocaleTimeString();

const is404 = (e) => {
  const m = String(e?.message || e);
  return m.includes('404') || /not found/i.test(m);
};

/** USD price for a finish (foil falls back to the non-foil price, as before). */
function priceOf(card, finish) {
  const p = card?.prices || {};
  return finish === 'foil' ? (p.usd_foil ?? p.usd ?? null) : (p.usd ?? null);
}

/**
 * Wire the camera UI up. `onChange` runs after every add/remove so the page can
 * refresh whatever else it shows about the collection.
 */
export function createCamera({ onChange = () => {} } = {}) {
  const el = {
    toggle: $('#cam-toggle'),
    stopBtn: $('#cam-stop'),
    condition: $('#camcondition'),
    reread: $('#cam-reread'),
    video: $('#video'),
    placeholder: $('#cam-placeholder'),
    crop: $('#crop'),
    cropwrap: $('#cropwrap'),
    cues: $('#cues'),
    status: $('#cam-status'),
    stack: $('#cam-stack'),
  };
  if (!el.toggle || !el.stack) return null; // the markup is not on this page

  let stream = null;
  let running = false;
  let token = 0; // bumped on pause/release so a stale loop stops
  let handledKey = ''; // parsed.key of the card currently acted on

  // Session stack, newest first. One item per printing:
  //   { key, card, condition, versions, at, busy,
  //     rows: { nonfoil: { id, quantity } | null, foil: { id, quantity } | null } }
  // `rows` mirrors the collection entries this session card owns.
  const session = [];

  function setStatus(msg, kind = '') {
    if (el.status.textContent !== msg) el.status.textContent = msg;
    if (el.status.className !== kind) el.status.className = kind;
  }

  // ---- camera + scan loop ---------------------------------------------------

  /** Sync the preview, placeholder and the single Start/Pause + Stop controls. */
  function updateControls() {
    el.toggle.textContent = !stream ? '📷 Start scanning' : running ? '⏸ Pause' : '▶ Resume';
    el.stopBtn.hidden = !stream;
    el.video.hidden = !stream;
    el.placeholder.hidden = !!stream;
    if (!stream && el.cropwrap) {
      el.cropwrap.hidden = true;
      el.cues.hidden = true;
      el.crop.hidden = true;
    }
  }

  async function enableCamera() {
    if (stream) return true;
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('no camera API available on this device');
      }
      // Permission is only asked here, never automatically: pressing the start
      // button is the "user permission" gate for the whole page. Resolution is
      // the single biggest lever on photo detection — `ideal` (not `exact`) so
      // a camera that cannot do this size still opens.
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1440 } },
      });
      el.video.srcObject = stream;
      await el.video.play();
      updateControls();
      return true;
    } catch (e) {
      stream = null;
      setStatus('⚠️ Could not use the camera: ' + e.message, 'warn');
      updateControls();
      return false;
    }
  }

  const frameCanvas = document.createElement('canvas');

  function grabFrame() {
    const sw = el.video.videoWidth;
    const sh = el.video.videoHeight;
    if (!sw || !sh) return null; // stream not ready yet
    const scale = Math.min(1, MAX_FRAME_DIM / Math.max(sw, sh));
    frameCanvas.width = Math.round(sw * scale);
    frameCanvas.height = Math.round(sh * scale);
    frameCanvas.getContext('2d').drawImage(el.video, 0, 0, frameCanvas.width, frameCanvas.height);
    return frameCanvas.toDataURL('image/jpeg', 0.85);
  }

  /**
   * One tap starts everything: opens the camera (permission prompt the first
   * time) and enters the scan loop. Pressing it again while running pauses.
   */
  async function start() {
    if (running) return;
    if (!stream) {
      el.toggle.disabled = true;
      const ok = await enableCamera();
      el.toggle.disabled = false;
      if (!ok) return;
    }
    running = true;
    const mine = ++token;
    updateControls();
    setStatus('Scanning — hold one card in front of the camera.');
    while (running && mine === token) {
      const t0 = Date.now();
      try {
        await scanOnce();
      } catch (e) {
        setStatus('⚠️ ' + e.message, 'warn');
      }
      // Absorb the rest of the pace, so frames never queue up behind a slow OCR.
      await sleep(Math.max(150, DEFAULT_PACE_MS - (Date.now() - t0)));
    }
  }

  /** Toggle button: start/resume when idle or paused, pause while scanning. */
  function toggle() {
    if (running) pause();
    else start();
  }

  function pause() {
    running = false;
    token++;
    updateControls();
    setStatus('Paused — camera stays on.');
  }

  async function scanOnce() {
    const image = grabFrame();
    if (!image) return;
    const r = await api('/api/detect', {
      method: 'POST',
      // autoAdd stores the best guess; ignoreCues tells the backend which card
      // cues we already acted on, so an unchanged frame resolves (and adds)
      // nothing. Scans always add a non-foil copy — the session card below has
      // a "Switch to foil" button and separate foil/nonfoil copy controls.
      body: JSON.stringify({
        image,
        autoAdd: true,
        ignoreCues: handledKey,
        foil: false,
        condition: el.condition?.value ?? 'NM',
      }),
    });
    showFrame(r);
    handleResult(r);
  }

  // ---- what OCR saw (server-side crop preview only; hidden on device) -------

  function showFrame(r) {
    // The Android app's OCR reads the whole frame (no server-side card crop),
    // so its "crop" preview would just duplicate the live video: skip it there.
    if (!el.cropwrap || !r.croppedImage || globalThis.__HIDE_SCAN_PREVIEW) {
      if (el.cropwrap) { el.cropwrap.hidden = true; el.crop.hidden = true; el.cues.hidden = true; }
      return;
    }
    const same = el.crop.src === r.croppedImage;
    el.cropwrap.hidden = false;
    el.crop.hidden = false;
    el.crop.onload = () => paintCues(r);
    el.crop.src = r.croppedImage;
    if (same) paintCues(r); // identical frame: onload will not fire again
  }

  /** The crop OCR saw, with the cue boxes detection used (name/set/number). */
  function paintCues(r) {
    if (!r.ocrSize || !el.crop.clientWidth) { el.cues.hidden = true; return; }
    const W = el.crop.clientWidth;
    const H = el.crop.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    el.cues.hidden = false;
    el.cues.width = Math.round(W * dpr);
    el.cues.height = Math.round(H * dpr);
    el.cues.style.width = W + 'px';
    el.cues.style.height = H + 'px';
    const ctx = el.cues.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const sx = W / r.ocrSize.width;
    const sy = H / r.ocrSize.height;
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,255,255,0.65)';
    for (const w of r.words || []) {
      ctx.strokeRect(w.x0 * sx + 0.5, w.y0 * sy + 0.5,
        Math.max(1, (w.x1 - w.x0) * sx), Math.max(1, (w.y1 - w.y0) * sy));
    }
    const kindColor = { name: '#2563eb', set: '#9333ea', number: '#ea580c' };
    ctx.lineWidth = 2;
    for (const m of r.parsed?.marks || []) {
      ctx.strokeStyle = kindColor[m.kind] || '#111';
      ctx.strokeRect(m.x0 * sx, m.y0 * sy, (m.x1 - m.x0) * sx, (m.y1 - m.y0) * sy);
    }
  }

  // ---- one frame -> collection ----------------------------------------------
  // The rule is "add it if the backend stored a new card". Duplicates are
  // refused server-side (store.hasPrinting): the same printing already in the
  // collection leaves the UI and the collection untouched.

  function handleResult(r) {
    const key = r.parsed?.key || '';
    if (!key) {
      // Nothing legible: empty tray, or a card not framed yet. Treat it as "the
      // previous card left", so re-placing even the same card is new.
      handledKey = '';
      if (running) setStatus('Waiting for a card…');
      return;
    }
    const a = r.autoAdded || {};
    if (a.reason === 'same-card' || r.unchanged) {
      // Same cues as the previous frame: no lookup, no add, no UI or status
      // change at all — the card keeps its "Added" / "Already in collection"
      // message while it sits under the camera.
      return;
    }
    if (a.reason === 'duplicate') {
      handledKey = key; // don't re-resolve these cues on every single frame
      setStatus(`Already in your collection: ${shortLabel(a.candidate)}`);
      return;
    }
    if (a.added && a.entry) {
      handledKey = key;
      const added = addSessionItem({ card: a.candidate, entry: a.entry, response: r });
      if (added) setStatus(`✅ Added: ${shortLabel(a.candidate)}`);
      return;
    }
    handledKey = key;
    if (a.reason === 'low-likelihood') {
      const id = r.identified;
      setStatus(
        id?.name
          ? `Read "${id.name}" but not sure which version — tap Re-read.`
          : 'Not sure about this card — tap Re-read, or move it away and back.',
        'warn'
      );
    } else if (a.reason === 'no-match' || !a.reason) {
      setStatus('Could not read this card — move it closer or tap Re-read.', 'warn');
    } else {
      setStatus('⚠️ ' + (a.message || 'detection failed'), 'warn');
    }
  }

  /** All printings of the recognized card, for the version dropdown. */
  function versionsForResponse(r, card) {
    const list = Array.isArray(r.versions) && r.versions.length
      ? r.versions
      : Array.isArray(r.candidates) ? r.candidates : [];
    const out = [];
    const seen = new Set();
    for (const c of [card, ...list]) {
      if (!c?.scryfall_id || seen.has(c.scryfall_id)) continue;
      seen.add(c.scryfall_id);
      out.push(c);
    }
    return out;
  }

  // ---- session stack --------------------------------------------------------

  /** Record an entry response on the item's finish row. */
  function setRow(item, entry) {
    if (!entry?.id) return;
    const finish = entry.foil ? 'foil' : 'nonfoil';
    item.rows[finish] = { id: entry.id, quantity: entry.quantity ?? 1 };
  }

  function addSessionItem({ card, entry, response }) {
    if (!card?.scryfall_id || !entry) return false;
    // Defensive: the stack keeps one row per printing.
    if (session.some((s) => s.key === card.scryfall_id)) return false;
    const item = {
      key: card.scryfall_id,
      card,
      condition: entry.condition ?? el.condition?.value ?? 'NM',
      versions: versionsForResponse(response, card),
      at: stamp(),
      busy: false,
      rows: { nonfoil: null, foil: null },
    };
    setRow(item, entry);
    session.unshift(item);
    if (session.length > STACK_MAX) session.length = STACK_MAX;
    renderStack({ toTop: true });
    onChange();
    return true;
  }

  function removeSessionItem(item) {
    const i = session.indexOf(item);
    if (i >= 0) session.splice(i, 1);
  }

  /** Re-render the stack, keeping the scroll position unless a card was added. */
  function renderStack({ toTop = false } = {}) {
    const top = toTop ? 0 : el.stack.scrollTop;
    el.stack.innerHTML = '';
    if (!session.length) {
      const p = document.createElement('p');
      p.className = 'scan-empty';
      p.textContent = 'Scanned cards will appear here.';
      el.stack.appendChild(p);
    } else {
      for (const item of session) el.stack.appendChild(itemEl(item));
    }
    el.stack.scrollTop = top;
  }

  function versionLabel(v) {
    const set = String(v.set_code ?? '').toUpperCase();
    return `${set} #${v.collector_number ?? '?'} · ${v.set_name ?? ''}`.trim();
  }

  function selectVersions(item) {
    const list = item.versions.some((v) => v.scryfall_id === item.key)
      ? [...item.versions]
      : [item.card, ...item.versions];
    return list.sort((a, b) =>
      String(a.set_name ?? '').localeCompare(String(b.set_name ?? ''))
      || String(a.collector_number ?? '').localeCompare(String(b.collector_number ?? ''), undefined, { numeric: true }));
  }

  /** One session card: details, prices, finish counts, version picker, delete. */
  function itemEl(item) {
    const c = item.card;
    const d = document.createElement('div');
    d.className = 'scan-item' + (item === session[0] ? ' top' : '');
    d.dataset.key = item.key;

    const finishRow = (finish) => {
      const qty = item.rows[finish]?.quantity ?? 0;
      const price = priceOf(c, finish);
      const name = finish === 'foil' ? '✨ Foil' : 'Nonfoil';
      return (
        `<div class="finish-row${qty ? '' : ' zero'}" data-finish="${finish}">` +
        `<span class="finish-name">${name}</span>` +
        `<span class="finish-qty">` +
        `<button type="button" class="step dec" data-finish="${finish}"${qty > 0 ? '' : ' disabled'} aria-label="Remove one ${finish} copy">−</button>` +
        `<span class="qty" aria-label="${qty} ${finish} copies">${qty}</span>` +
        `<button type="button" class="step addmore" data-finish="${finish}" aria-label="Add one ${finish} copy">+</button>` +
        `</span>` +
        `<span class="finish-price">USD ${escapeHtml(price ?? '—')}</span>` +
        `</div>`
      );
    };

    const options = selectVersions(item).map((v) =>
      `<option value="${escapeHtml(v.scryfall_id)}"${v.scryfall_id === item.key ? ' selected' : ''}>` +
      `${escapeHtml(versionLabel(v))}</option>`).join('');
    const img = c.image_url
      ? `<img class="thumb" src="${escapeHtml(c.image_url)}" alt="" loading="lazy" />` : '';
    const switchLabel = item.rows.nonfoil ? 'Switch to foil' : 'Switch to nonfoil';
    const canSwitch = !!(item.rows.nonfoil || item.rows.foil);

    d.innerHTML =
      `<div class="scan-item-head">${img}` +
      `<div class="scan-item-info"><strong>${escapeHtml(c.name)}</strong>` +
      `<span class="cand-sub">${escapeHtml(c.set_name ?? '')} · #${escapeHtml(c.collector_number ?? '?')}</span>` +
      `</div></div>` +
      `<div class="scan-finishes">${finishRow('nonfoil')}${finishRow('foil')}</div>` +
      `<div class="scan-item-actions">` +
      `<select class="version-select" aria-label="Change card version">${options}</select>` +
      `<div class="scan-item-buttons">` +
      `<button type="button" class="switch-finish"${canSwitch ? '' : ' disabled'}>${switchLabel}</button>` +
      `<button type="button" class="remove-btn">Delete</button>` +
      `</div></div>`;

    d.querySelectorAll('.step').forEach((btn) => {
      btn.addEventListener('click', () => {
        const finish = btn.dataset.finish;
        if (btn.classList.contains('dec')) decrementCopy(item, finish);
        else addCopy(item, finish);
      });
    });
    d.querySelector('.switch-finish').addEventListener('click', () => switchFinish(item));
    d.querySelector('.remove-btn').addEventListener('click', () => deleteItem(item));
    d.querySelector('.version-select').addEventListener('change', (e) => {
      const card = item.versions.find((v) => v.scryfall_id === e.target.value);
      if (card && card.scryfall_id !== item.key) changeVersion(item, card);
      else e.target.value = item.key;
    });
    return d;
  }

  // ---- item actions ---------------------------------------------------------

  function copyStatus(item, finish) {
    const qty = item.rows[finish]?.quantity ?? 0;
    return `${item.card.name}: ${qty} ${finish} ${qty === 1 ? 'copy' : 'copies'}.`;
  }

  /** +1 copy of a finish; creates that finish's row on first use. */
  async function addCopy(item, finish) {
    if (item.busy) return;
    item.busy = true;
    try {
      const row = item.rows[finish];
      const res = row?.id
        ? await api('/api/collection/' + row.id, { method: 'PATCH', body: JSON.stringify({ copies: 1 }) })
        : await api('/api/collection', {
          method: 'POST',
          body: JSON.stringify({ ...item.card, foil: finish === 'foil', condition: item.condition, copies: 1 }),
        });
      if (!res?.entry) throw new Error('could not add a copy');
      setRow(item, res.entry);
      renderStack();
      onChange();
      setStatus(copyStatus(item, finish));
    } catch (e) {
      setStatus('⚠️ Add failed: ' + (e?.message || e), 'warn');
    } finally {
      item.busy = false;
    }
  }

  /** −1 copy of a finish; the last copy removes the row (and an empty card). */
  async function decrementCopy(item, finish) {
    const row = item.rows[finish];
    if (item.busy || !row?.id) return;
    item.busy = true;
    try {
      try {
        const res = await api('/api/collection/' + row.id + '/decrement', {
          method: 'POST', body: JSON.stringify({ n: 1 }),
        });
        if (!res?.entry) item.rows[finish] = null;
        else setRow(item, res.entry);
      } catch (e) {
        if (!is404(e)) throw e;
        item.rows[finish] = null; // already gone
      }
      if (!item.rows.nonfoil && !item.rows.foil) {
        removeSessionItem(item);
        renderStack();
        onChange();
        setStatus(`Removed ${shortLabel(item.card)} from your collection.`);
        return;
      }
      renderStack();
      onChange();
      setStatus(copyStatus(item, finish));
    } catch (e) {
      setStatus('⚠️ Update failed: ' + (e?.message || e), 'warn');
    } finally {
      item.busy = false;
    }
  }

  /**
   * Convert the non-foil copies to foil (merging with any foil copies already
   * on the card), or the foil copies back to non-foil when there are no
   * non-foil copies left.
   */
  async function switchFinish(item) {
    const from = item.rows.nonfoil ? 'nonfoil' : item.rows.foil ? 'foil' : null;
    if (item.busy || !from) return;
    const target = from === 'nonfoil' ? 'foil' : 'nonfoil';
    const row = item.rows[from];
    item.busy = true;
    try {
      let entry = null;
      try {
        const res = await api('/api/collection/' + row.id + '/foil', {
          method: 'POST', body: JSON.stringify({ foil: target === 'foil' }),
        });
        entry = res?.entry ?? null;
      } catch (e) {
        if (!is404(e)) throw e;
      }
      item.rows[from] = null;
      if (entry) {
        setRow(item, entry);
      } else if (!item.rows.nonfoil && !item.rows.foil) {
        removeSessionItem(item);
        renderStack();
        onChange();
        setStatus(`Removed ${shortLabel(item.card)} from your collection.`);
        return;
      }
      renderStack();
      onChange();
      setStatus(`${item.card.name}: switched to ${target}.`);
    } catch (e) {
      setStatus('⚠️ Switch failed: ' + (e?.message || e), 'warn');
    } finally {
      item.busy = false;
    }
  }

  /** Delete every finish of this session card from the collection. */
  async function deleteItem(item) {
    if (item.busy) return;
    item.busy = true;
    let changed = false;
    try {
      for (const finish of FINISHES) {
        const row = item.rows[finish];
        if (!row?.id) continue;
        try {
          await api('/api/collection/' + row.id, { method: 'DELETE' });
        } catch (e) {
          if (!is404(e)) throw e;
        }
        item.rows[finish] = null;
        changed = true;
      }
      removeSessionItem(item);
      renderStack();
      onChange();
      setStatus(`Removed ${shortLabel(item.card)} from your collection.`);
    } catch (e) {
      if (changed) { renderStack(); onChange(); }
      setStatus('⚠️ Delete failed: ' + (e?.message || e), 'warn');
    } finally {
      item.busy = false;
    }
  }

  /**
   * Swap this session card to another printing of the same card: create/merge
   * rows for the new printing, then drop the old ones. If the stack already
   * holds the target printing, merge into that card instead of duplicating it.
   */
  async function changeVersion(item, newCard) {
    if (item.busy || !newCard || newCard.scryfall_id === item.key) return;
    item.busy = true;
    const oldRows = { ...item.rows };
    try {
      const newRows = { nonfoil: null, foil: null };
      // Add the new printing first: a failure here leaves the old row intact.
      for (const finish of FINISHES) {
        const row = oldRows[finish];
        if (!row?.id || !row.quantity) continue;
        const res = await api('/api/collection', {
          method: 'POST',
          body: JSON.stringify({ ...newCard, foil: finish === 'foil', condition: item.condition, copies: row.quantity }),
        });
        if (!res?.entry) throw new Error('could not add the new version');
        newRows[finish] = { id: res.entry.id, quantity: res.entry.quantity };
      }
      // ...then remove the printing that was replaced.
      for (const finish of FINISHES) {
        const row = oldRows[finish];
        if (!row?.id) continue;
        try {
          await api('/api/collection/' + row.id, { method: 'DELETE' });
        } catch (e) {
          if (!is404(e)) throw e;
        }
      }
      item.card = newCard;
      item.key = newCard.scryfall_id;
      item.rows = newRows;
      const other = session.find((s) => s !== item && s.key === newCard.scryfall_id);
      if (other) {
        for (const finish of FINISHES) {
          if (newRows[finish]) other.rows[finish] = { ...newRows[finish] };
        }
        removeSessionItem(item);
      }
      renderStack();
      onChange();
      setStatus(`Changed to ${shortLabel(newCard)}.`);
    } catch (e) {
      setStatus('⚠️ Change failed: ' + (e?.message || e), 'warn');
    } finally {
      item.busy = false;
    }
  }

  /** Forget the handled card, so the next frame is resolved from scratch. */
  function reread() {
    handledKey = '';
    setStatus('Re-reading this card…');
  }

  /**
   * Stop scanning and release the camera (and its recording indicator).
   * The session stack stays, so the cards added this session remain visible.
   */
  function release() {
    running = false;
    token++;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    el.video.srcObject = null;
    handledKey = '';
    if (el.cropwrap) {
      el.cropwrap.hidden = true;
      el.cues.hidden = true;
      el.crop.hidden = true;
    }
    updateControls();
    setStatus('Camera is off.');
  }

  // ---- wiring ---------------------------------------------------------------

  el.toggle.addEventListener('click', toggle);
  el.stopBtn.addEventListener('click', release);
  el.reread?.addEventListener('click', reread);
  window.addEventListener('beforeunload', release);
  updateControls();
  renderStack();

  return { start, stop: pause, release };
}
