// Generates the app's brand assets (no dependencies): the Android adaptive /
// legacy launcher icons and splash screens, plus build/icon.png for the README.
//   node scripts/make_icon.mjs
// Design: a cream playing card with a lightning bolt on a crimson tile.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---- Tiny PNG encoder (RGBA8, filter 0) --------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- Vector-ish drawing with supersampling -----------------------------------
const BOLT = [
  [0.18, -0.95], [-0.55, 0.02], [-0.12, 0.02], [-0.35, 0.95],
  [0.5, -0.15], [0.05, -0.15], [0.42, -0.95],
];

function inPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function inRoundRect(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - (hw - r);
  const qy = Math.abs(y - cy) - (hh - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) <= r;
}

const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

/**
 * Sample the icon at normalised point (u, v) in [-1, 1]^2.
 * mode: 'tile' (rounded-square background), 'round' (circular background),
 *       'foreground' (transparent background, content shrunk into the adaptive
 *       icon's safe zone), or 'none' for sampling without a backdrop.
 */
function sampleIcon(u, v, mode = 'tile') {
  if (mode === 'tile') {
    if (!inRoundRect(u, v, 0, 0, 1, 1, 0.43)) return null;
  } else if (mode === 'round') {
    if (u * u + v * v > 0.98 * 0.98) return null;
  }

  // Adaptive foreground sits inside the centre ~61% safe zone.
  const s = mode === 'foreground' ? 0.66 : 1;
  const x = u / s;
  const y = v / s;

  let col = null;
  const bgTop = [194, 70, 47];
  const bgBot = [142, 42, 31];
  const tileGrad = (yy) => mix(bgTop, bgBot, Math.min(1, Math.max(0, (yy + 1) / 2)));

  if (mode === 'tile' || mode === 'round') col = tileGrad(v);
  if (mode === 'none') col = [251, 247, 242];

  // Card geometry: tilted -8 degrees.
  const a = (-8 * Math.PI) / 180;
  const dx = x - 0.02, dy = y - 0.02;
  const cx = dx * Math.cos(-a) - dy * Math.sin(-a);
  const cy = dx * Math.sin(-a) + dy * Math.cos(-a);

  // Drop shadow behind the card (on the coloured tile only).
  if ((mode === 'tile' || mode === 'round') && inRoundRect(x, y, 0.06, 0.085, 0.4, 0.55, 0.1)) {
    col = col.map((c) => c * 0.72);
  }

  // The card itself.
  const cardR = 0.095;
  if (inRoundRect(cx, cy, 0, 0, 0.39, 0.54, cardR)) {
    const border = !inRoundRect(cx, cy, 0, 0, 0.355, 0.505, cardR - 0.025);
    col = border ? [112, 32, 23] : [250, 244, 233];
    // Lightning bolt centred on the card.
    if (!border) {
      const bx = cx / 0.27;
      const by = (cy + 0.01) / 0.36;
      if (inPoly(bx, by, BOLT)) {
        col = mix([224, 102, 58], [166, 43, 31], Math.min(1, Math.max(0, (by + 1) / 2)));
      }
    }
  }
  return col;
}

/** Render an RGBA buffer of the icon at width x height on a background colour. */
function render(width, height, { mode = 'tile', bg = null, iconSize = null, offsetY = 0 } = {}) {
  const rgba = Buffer.alloc(width * height * 4);
  const SS = 3;
  const minDim = Math.min(width, height);
  const size = iconSize ?? minDim; // icon box in pixels
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const fx = px + (sx + 0.5) / SS;
          const fy = py + (sy + 0.5) / SS;
          const u = ((fx - width / 2) / (size / 2));
          const v = ((fy - height / 2 - offsetY) / (size / 2));
          let c = null;
          if (Math.abs(u) <= 1.04 && Math.abs(v) <= 1.04) c = sampleIcon(u, v, mode);
          if (c == null) c = bg;
          if (c == null) continue; // transparent
          r += c[0]; g += c[1]; b += c[2]; a += 255;
        }
      }
      const n = SS * SS;
      const i = (py * width + px) * 4;
      const covered = a / 255; // number of sub-samples that had a colour
      rgba[i] = Math.round(covered ? r / covered : 0);
      rgba[i + 1] = Math.round(covered ? g / covered : 0);
      rgba[i + 2] = Math.round(covered ? b / covered : 0);
      rgba[i + 3] = Math.round((a / n));
    }
  }
  return rgba;
}

function writeIcon(path, width, height, opts) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, encodePng(width, height, render(width, height, opts)));
}

// ---- Outputs ------------------------------------------------------------------
// Brand source image for docs/README.
writeIcon(join(root, 'build', 'icon.png'), 512, 512, { mode: 'tile' });

// Android launcher icons.
const densities = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
const res = join(root, 'android', 'app', 'src', 'main', 'res');
for (const [d, scale] of Object.entries(densities)) {
  const dir = join(res, `mipmap-${d}`);
  const legacy = Math.round(48 * scale);
  const fg = Math.round(108 * scale);
  writeIcon(join(dir, 'ic_launcher.png'), legacy, legacy, { mode: 'tile' });
  writeIcon(join(dir, 'ic_launcher_round.png'), legacy, legacy, { mode: 'round' });
  // Adaptive foreground: transparent canvas with the card graphic in the safe zone.
  writeIcon(join(dir, 'ic_launcher_foreground.png'), fg, fg, { mode: 'foreground' });
}

// Splash screens (same dimensions as the Capacitor template files they replace).
const CREAM = [251, 247, 242];
const splashes = {
  'drawable/splash.png': [480, 320],
  'drawable-land-hdpi/splash.png': [800, 480],
  'drawable-land-mdpi/splash.png': [480, 320],
  'drawable-land-xhdpi/splash.png': [1280, 720],
  'drawable-land-xxhdpi/splash.png': [1600, 960],
  'drawable-land-xxxhdpi/splash.png': [1920, 1280],
  'drawable-port-hdpi/splash.png': [480, 800],
  'drawable-port-mdpi/splash.png': [320, 480],
  'drawable-port-xhdpi/splash.png': [720, 1280],
  'drawable-port-xxhdpi/splash.png': [960, 1600],
  'drawable-port-xxxhdpi/splash.png': [1280, 1920],
};
for (const [rel, [w, h]] of Object.entries(splashes)) {
  writeIcon(join(res, rel), w, h, { mode: 'tile', bg: CREAM, iconSize: Math.min(w, h) * 0.30 });
}

// Adaptive-icon backdrop colour (matches the tile's base crimson).
writeFileSync(
  join(res, 'values', 'ic_launcher_background.xml'),
  `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#A23322</color>\n</resources>\n`
);

console.log('icons + splash screens written');
