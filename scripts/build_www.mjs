// Assemble the Capacitor web bundle in www/:
//   www/          the existing pages + assets (public/)
//   www/native/   browser-safe shared modules from src/ + the on-device backend
//                 from mobile/ (the Android app's local API, storage, ML Kit bridge)
//
// The Express app does not use www/; it serves public/ directly. Capacitor's
// `cap sync android` copies www/ into the Android project's assets.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'www');

rmSync(out, { recursive: true, force: true });
// Layout mirrors the repository (native/src/*, native/mobile/*) so the mobile
// modules can import the shared src modules with the same relative paths in
// both places — `mobile/store.js` imports '../src/condition.js' everywhere.
mkdirSync(join(out, 'native', 'src'), { recursive: true });
mkdirSync(join(out, 'native', 'mobile'), { recursive: true });

// 1) The web pages (HTML/CSS/JS assets) as the server ships them.
cpSync(join(root, 'public'), out, { recursive: true });

// 2) Shared src modules that are pure JS (no Node APIs).
const shared = [
  'matcher.js',
  'condition.js',
  'util.js',
  'scryfall.js',
  'identify.js',
  'economics.js',
  'completion.js',
];
for (const file of shared) {
  const src = join(root, 'src', file);
  if (!existsSync(src)) throw new Error(`missing shared module: src/${file}`);
  cpSync(src, join(out, 'native', 'src', file));
}

// 3) The Android-only backend (storage, local API, boot script).
const mobileDir = join(root, 'mobile');
const mobileFiles = readdirSync(mobileDir).filter((f) => f.endsWith('.js'));
for (const file of mobileFiles) {
  cpSync(join(mobileDir, file), join(out, 'native', 'mobile', file));
}

// Write the app version module from package.json (the single source of truth).
// Pages load it as /version.js for the corner version badge in boot.js.
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
writeFileSync(join(out, 'version.js'), `export const APP_VERSION = ${JSON.stringify(pkg.version)};\n`);

console.log(`www/ built: ${shared.length} shared modules + ${mobileFiles.length} native modules (v${pkg.version})`);
