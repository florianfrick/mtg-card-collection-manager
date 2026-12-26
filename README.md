<h1 align="center">MTG Collection Manager</h1>
<p align="center">
  <img src="build/icon.png" width="112" alt="MTG Collection Manager icon" />
</p>
<p align="center">
  Scan a Magic: The Gathering card with your phone → identify the exact Scryfall printing → add it to your collection with its market price, grade and finish.<br/>
  Runs as a standalone <strong>Android app</strong> (on-device OCR, no PC needed) or as a local <strong>web app / Docker container</strong>.
</p>

<p align="center">
  <a href="https://github.com/florianfrick/mtg-card-collection-manager/releases/latest"><img alt="Download APK" src="https://img.shields.io/badge/Download-Android%20APK-c85a34?style=for-the-badge&logo=android&logoColor=white" /></a>
</p>

## Screenshots

| Add cards | Collection | Card zoom | Sell plan |
| --- | --- | --- | --- |
| <img src="docs/screenshots/android-home.png" width="220" alt="Add cards screen" /> | <img src="docs/screenshots/android-collection.png" width="220" alt="Collection screen" /> | <img src="docs/screenshots/android-card-zoom.png" width="220" alt="Card zoom with price history" /> | <img src="docs/screenshots/android-sell-plan.png" width="220" alt="Sell plan screen" /> |

## Download for Android

Grab the latest `mtg-collection-manager-<version>.apk` from the
[**Releases page**](https://github.com/florianfrick/mtg-card-collection-manager/releases/latest)
and open it on your phone (allow installing from unknown sources once). Android 6.0+.

- **Everything runs on the phone.** Card text is read by the bundled ML Kit OCR
  model, matching/collection/economics run in the app's WebView, and the
  collection is stored locally (IndexedDB). No account, no server to run on your PC.
- **Scan right away:** live camera scanning (rear camera), photo upload, or name
  search. An internet connection is needed for Scryfall lookups and prices — the
  OCR models themselves are bundled and work offline.
- **Exports** (TCGplayer inventory CSV, buylist order CSV, paste-a-list) are saved
  to `Downloads/MTG Collection Manager/` on the phone.
- The release APK is signed with a debug key unless you configure your own
  signing key (see [Releasing](#releasing)); Android may show a Play Protect
  warning for sideloaded apps.

## How it works

1. An image goes to an OCR engine:
   - **Android:** on-device ML Kit text recognition via the `MtgNative` Capacitor
     plugin (`android/.../MtgNativePlugin.java`).
   - **Web / Docker:** the PP-OCR sidecar (PaddleOCR, local via ONNX Runtime).
2. The card name, set code, and collector number are parsed from the OCR text
   (`src/matcher.js`).
3. Scryfall resolves the exact printing; above a confidence threshold it is
   auto-added, otherwise candidates are offered to pick from (`src/identify.js`).
4. Prices (USD/EUR) come from Scryfall, with a daily snapshot for history.

Both platforms share the same JS logic (`src/matcher.js`, `src/identify.js`,
`src/scryfall.js`, `src/economics.js`, `src/completion.js`). The web server keeps
its SQLite database (`src/db.js`); the Android app ships a small on-device
counterpart (`mobile/store.js` + `mobile/api.js`) that answers the same `/api/*`
calls locally, so the three pages in `public/` are identical on both.

Foil copies are marked by hand (a toggle at add time, or later from the
collection); each finish is its own row with its own price. There are no
accounts: the app serves one collection, the one on the device.

Every copy also carries a **grade** (NM / LP / MP / HP / DMG), set when you add
it and editable later. The sell plan page turns that into a plan: what each card
nets if you list it yourself versus dropping it in one box, and the files to act
on it (see [Sell plan](#sell-plan)).

## Pages

| Page | What it does |
| --- | --- |
| `/` | Add cards: **camera** (hold cards one at a time), **image upload**, or **name search**. Camera mode used to be a separate page and now lives in the first section here. |
| `/collection.html` | Gallery with filters, set completion, collection value over time, and a zoom view per card (price trend, copy count, foil count, grade). |
| `/sell.html` | The sell plan: what the collection nets per route, the cards worth listing, editable assumptions, and the export files. |

All three share one shell: the page's own work in a wide left column, and a rail
on the right holding one small card per page you are **not** on. Each card
carries a number or two from the page it points at — the collection's size and
market value, the sell plan's two piles — so the link says what is behind it
before you click. The rail is sticky (a 272-card gallery scrolls a long way),
and below 760px it stacks under the content while the header pills take over the
navigation. (On the phone the layout is the stacked one.)

## Android app

The Android app is a Capacitor shell around the same `public/` pages:

| Piece | Where |
| --- | --- |
| Web pages + styles + camera | `public/` |
| Shared matching / Scryfall / economics logic | `src/matcher.js`, `src/identify.js`, `src/scryfall.js`, `src/economics.js`, `src/completion.js` |
| On-device API (`/api/*` handlers, fetch bridge, price refresh) | `mobile/api.js`, `public/boot.js`, `mobile/native-boot.js` |
| On-device collection storage (IndexedDB) | `mobile/store.js` |
| Native OCR + downloads plugin (ML Kit, MediaStore) | `android/app/src/main/java/com/florianfrick/mtgmanager/MtgNativePlugin.java` |
| Capacitor project | `android/`, `capacitor.config.json` |

`npm run build:www` assembles `www/` (the pages plus the browser-safe `src/`
modules and `mobile/` backend); `npx cap sync android` copies that into the
Android project. In the WebView, `public/boot.js` intercepts `/api/*` fetches
and routes them to `mobile/api.js`; the daily price snapshot runs on app start
when the stored snapshot is stale. Exports use the native `saveDownload` method, which writes
into `Downloads/MTG Collection Manager/`.

The launcher icon and splash screens are generated by `npm run icon`
(`scripts/make_icon.mjs` — no dependencies).

### Build the APK locally

Requirements: Node 22+, JDK 21, Android SDK with platform 35 and build-tools
35.0.0 (`ANDROID_HOME` set).

```powershell
npm install
npm run android:sync          # build www/ + copy into android/
cd android
.\gradlew.bat assembleRelease # -> app\build\outputs\apk\release\app-release.apk
# or: .\gradlew.bat assembleDebug
adb install -r app\build\outputs\apk\release\app-release.apk
```

On macOS/Linux use `./gradlew assembleRelease`. `npm run android:sync` also
works from IDEs — just open `android/` in Android Studio after running it.

## Releasing

The [`Android` workflow](.github/workflows/android.yml) builds the release APK
on every push/PR and uploads it as an artifact. Pushing a version tag publishes
a GitHub Release with the APK attached. `package.json` is the single source of
truth for the version: the APK filename, the Android `versionName`
(`MAJOR.MINOR.PATCH`) / `versionCode` (`MAJOR*10000 + MINOR*100 + PATCH`) and
the in-app `v<version>` badge in the bottom-right corner all follow it.

From a clean `main` branch (all changes committed):

```powershell
npm version patch                        # or: minor / major / an explicit 0.2.0
git push origin main --follow-tags
```

`npm version` bumps `package.json` + `package-lock.json`, creates a commit and
the annotated tag `v<version>`; `git push origin main --follow-tags` pushes both
and triggers the workflow, which builds `mtg-collection-manager-<version>.apk`
and creates the release with generated release notes. If you tag by hand, keep
the tag equal to `v` + the `package.json` version:
`git tag v0.2.0 && git push origin main v0.2.0`.

**Signing (optional but recommended for real releases).** Without secrets the
release APK falls back to the debug signing key, which is fine for sideloading
but cannot be updated over an install signed with a different key. To sign with
your own key, create one and add four repository secrets
(*Settings → Secrets and variables → Actions*):

```powershell
keytool -genkeypair -v -keystore release.jks -alias mtg -keyalg RSA -keysize 2048 -validity 10000
[Convert]::ToBase64String([IO.File]::ReadAllBytes("release.jks")) > release.jks.b64
```

| Secret | Value |
| --- | --- |
| `MTG_KEYSTORE_BASE64` | contents of `release.jks.b64` |
| `MTG_KEYSTORE_PASSWORD` | keystore password |
| `MTG_KEY_ALIAS` | `mtg` |
| `MTG_KEY_PASSWORD` | key password |

Keep `release.jks` and its passwords out of the repository (and back them up —
losing the key means future updates need a new install).

## Setup (web app)

Requires Node.js >= 22 and a Python environment for the OCR sidecar (there is no
fallback engine — detection cannot run without it).

```powershell
npm install

py -m venv tools\ppocr\venv
tools\ppocr\venv\Scripts\python.exe -m pip install rapidocr onnxruntime

npm start   # http://localhost:3000
```

## Docker

The same two runtimes in one image: Node for the app, Python for the OCR
sidecar. They stay in one container because they are one process tree — the app
spawns `scripts/ppocr_sidecar.py` and talks to it over stdin/stdout.

```bash
docker compose up -d --build     # http://localhost:3000
docker compose logs -f app
```

The database lives in the `mtg-data` volume at `/data/mtg.db`, so rebuilding the
image never touches the collection. The published port comes from `.env` (copy
`.env.example`).

**Bringing an existing collection across.** The container starts with an empty
database; copy yours in, then fix ownership (the app runs as uid 1000, and a
copied file lands as root):

```bash
docker compose up -d
docker compose cp data/mtg.db app:/data/mtg.db
docker compose exec -u root app chown node:node /data/mtg.db
docker compose restart app
```

To keep the database on the host instead of in a volume, swap the volume line in
`docker-compose.yml` for `- ./data:/data` — that directory must be writable by
uid 1000.

Notes that matter in a container:

- `PPOCR_PYTHON=/opt/ppocr/venv/bin/python` is set in the image; the code's
  default path is the Windows layout (`tools/ppocr/venv/Scripts/python.exe`).
- `GET /healthz` is the probe: one cheap read of the collection, no writes. It
  answers `{"ok":true,"ocr":false}` when the OCR engine is missing — the
  collection still works, only scanning does not.
- `SIGTERM` closes the HTTP server, the database and the OCR child, so
  `docker stop` is clean. Give it the 15s in `stop_grace_period`.
- Behind a reverse proxy, forward the original `Host` header
  (`proxy_set_header Host $host` in nginx). Cross-origin writes are refused by
  comparing the `Origin` host to `Host`, so a rewritten `Host` turns every save
  into a 403.
- The image is a few hundred MB (ONNX Runtime, OpenCV, the OCR models), and the
  OCR models ship inside the `rapidocr` wheel — nothing is downloaded at
  runtime. Tests are not in the image; run `npm test` on the host.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Run the web app (`http://localhost:3000`) |
| `npm run android:sync` | Build `www/` and sync it into the Capacitor Android project |
| `npm run build:www` | Assemble `www/` (pages + shared modules + on-device backend) |
| `npm run icon` | Regenerate the launcher icons and splash screens |
| `npm test` | Unit tests (cue parser, storage contract, Scryfall wrapper, economics) — no server or Python needed |
| `npm run smoke [-- image]` | API smoke test against a running server (uses the first image in `card scans/` by default) |
| `npm run detect -- <image>` | Run detection on a single file from the CLI |
| `npm run mass [-- --reset]` | Batch-add every image in `card scans/` and write `mass_upload_results.md` |
| `npm run snapshot` | One-shot price snapshot (for cron/Task Scheduler) |
| `npm run backup` | Hot backup of the database to `data/backups/` (keeps the newest 14) |
| `npm run gc [-- --dry-run]` | Report cards nobody owns; `--orphans` drops them and their price history |

## Sell plan

`/sell.html` answers a narrower question than "what is this worth": **what
should I do with each card, and what does each route actually pay?** It is its
own page rather than a section on the gallery because it is a different job —
the gallery is for finding a card, this is for deciding what to do with it.

The retail benchmark is already stored — Scryfall's `usd` *is* the TCGplayer
market price — so the comparison needs no credentials and no network. Each card
is valued three ways:

| Route | What it nets | Certainty |
| --- | --- | --- |
| List individually | market − grade haircut − undercut − commission − payment fee − postage | only if it sells |
| One box to a buylist | market × grade × buylist rate | certain, one shipment |
| Neither | below the wholesale floor — postage costs more than the card | — |

Cards are bucketed (`list`, `box`, `ignore`), and the `list` bucket is cut at a
capacity the user sets. Effort is per batch, not per card, so "list all 600" is
never the answer: the cards with the biggest retail-over-wholesale gain get the
envelopes, the rest go in the box.

Every figure is an estimate and the page says so. Commission and per-order fees
are published rates; postage, the undercut, the buylist rate and the five grade
multipliers are assumptions — all editable under **Assumptions** and stored per
in the `setting` table (server) or the local store (Android).

### The files it produces

`GET /api/economics/export?format=…&bucket=…` (on Android, the buttons save the
same files to `Downloads/MTG Collection Manager/`)

| Format | Bucket | What it is |
| --- | --- | --- |
| `tcgplayer` | list | Seller-portal inventory CSV, keyed on the TCGplayer product id (stored from Scryfall; rows without one are skipped and counted in `X-Skipped-Rows`) |
| `buylist` | box | Spreadsheet of what to send: quantity, set, number, grade, finish, expected payout |
| `list` | box | Paste-a-list text (`4 Lightning Bolt [2XM] 129`) for a buylist's bulk tool |

Deliberately **not** automated: no posting, no seller credentials. The app
prepares the file and the user reviews it before uploading — an automatic upload
with a stale price or a guessed grade is how a bad listing gets published at
scale.

### Grades

`NM`, `LP`, `MP`, `HP`, `DMG` (TCGplayer's scale). A grade is part of a row's
identity alongside the finish, so an NM and an LP copy of one printing are
separate rows with their own value. Set it when adding a card (the picker next to
the foil toggle) or change it later from the card's zoom view. Rows that predate
the column are near mint, which is what their stored market price already
describes.

## Set completion

`GET /api/sets` pairs each set in your collection with Scryfall's **printed
size** (`printed_size`, the number on the cards — "143 / 280"), so completion is
measured against the same number printed on the card. The collection page shows
one row per set; clicking a row filters the gallery to that set. Sets with no
Scryfall data still report their owned count, just without a total.

## Price history

Scryfall exposes only current prices, so the app records one snapshot per day
after boot (server) or on app start when stale (Android). The collection page
draws the total value per day once there are two days of snapshots; a card's
zoom view charts its own series.

## Configuration (web server)

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `MTG_DB` | `data/mtg.db` | Database file |
| `MTG_AUTO_ADD_MIN` | `0.5` | Min likelihood to auto-add a scan |
| `PPOCR_PYTHON` | `tools/ppocr/venv/Scripts/python.exe` | Sidecar interpreter |
| `PPOCR_TIMEOUT` | `180000` | Sidecar response timeout (ms) |
| `PPOCR_DEBUG` | off | Forward the sidecar's stderr (model logs) to the console |
| `MTG_SETS_RETRY_MS` | `300000` | How long to wait before retrying a failed Scryfall set list |
| `MTG_BACKUP_DIR` | `data/backups` | Where `npm run backup` writes |

See `tools/ppocr/setup.md` for OCR sidecar details. The Android app needs no
configuration — its collection lives in the app's private storage and is removed
when the app is uninstalled.

## Layout

```
src/            express app, storage, OCR pipeline, Scryfall client, shared
                matching/identify logic, economics (what each route nets),
                grades, set completion
public/         the three pages + shared.js (helpers) + camera.js + boot.js
mobile/         Android on-device backend: local /api handlers, IndexedDB
                store, native boot (camera permission, exports, price refresh)
android/        Capacitor Android project (Gradle, ML Kit plugin, icons)
scripts/        CLI: detect, mass upload, smoke, snapshot, backup, gc, OCR
                sidecar, build_www, make_icon
test/           node:test suites (matcher, db, scryfall, economics)
card scans/     the sample corpus used by `npm run mass` and the smoke test
docs/           screenshots used in this README
build/          generated brand icon
```
