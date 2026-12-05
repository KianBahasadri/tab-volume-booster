# Extension Architecture

The Firefox extension lives directly at the repository root so `manifest.json` can be loaded without a build step or external dependencies.

## Files

| File | Role |
| --- | --- |
| `manifest.json` | Firefox Manifest V3 definition (`strict_min_version: "142.0"`, `homepage_url`, `data_collection_permissions.required: ["none"]`, self-hosted `update_url` pointing at GitHub Releases `updates.json`, plus a `sidebar_action` that loads the same `popup.html` panel without opening at install). |
| `background.js` | MV3 event page storing per-tab manual, Auto, and Normalize state, updating the toolbar badge, routing messages, injecting CORS headers on cross-origin media, and resolving cached update status. |
| `content.js` | Content script injected into all HTTP(S) frames (`all_frames: true`, `run_at: "document_start"`) to discover players, route Web Audio, apply Auto/Normalize processing, and stream output meter peaks to connected popup/sidebar ports. |
| `popup.html` / `popup.js` | Native `action` popup and `sidebar_action` panel with manual, Auto, and Normalize controls, Pin/Unpin, a live output meter, a multi-frame status and peak aggregator, and a version/update/GitHub footer. |
| `icon.svg` | Toolbar and add-on icon. |
| `sign.sh` | Local self-signing helper that opens an existing `web-ext-artifacts/*-<version>.xpi` in Firefox if the current `manifest.json` version is already signed; otherwise loads/prompts AMO credentials into gitignored `.env`, stages the 6 extension files in a temp directory, runs `npx web-ext sign --channel=unlisted`, and opens the signed `.xpi` in Firefox. |
| `.github/workflows/release.yml` | GitHub Actions workflow triggered when `manifest.json` changes on `main` (or `workflow_dispatch`). Skips if release `v<version>` already exists; otherwise lints, signs via AMO (`--channel=unlisted` using `WEB_EXT_API_KEY` / `WEB_EXT_API_SECRET` repo secrets), generates `updates.json` with SHA-256 `update_hash`, and publishes `tab-volume-booster-<version>.xpi` + `updates.json` to a GitHub Release so Firefox auto-updates via `update_url`. |

## Permissions

- `permissions`: `storage` (for `browser.storage.session`), `webRequest`, and `webRequestBlocking` (supported by Firefox in MV3 for `onHeadersReceived` header modification).
- `host_permissions`: `http://*/*`, `https://*/*` (granted at install time in Firefox ≥ 127; needed for `content_scripts` and `webRequest` interception).
- The `tabs` permission is intentionally omitted: `tabs.query({ active: true, currentWindow: true })`, `tabs.get()`, `tabs.sendMessage()`, `tabs.connect()`, `tabs.onRemoved`, `tabs.onActivated`, and `tabs.onUpdated` do not require it (`host_permissions` already grants `tab.url` on HTTP(S) origins).
- `sidebar_action` adds no permission. The panel loads `popup.html` itself; `popup.js` detects the sidebar view via `browser.extension.getViews({ type: 'sidebar' })` and switches to fluid width and an **Unpin** label.

## Per-Tab and Per-Site State Persistence

`background.js` keeps active per-tab state in memory (`levels` `Map<tabId, number>`, `autoTabs` `Set<tabId>`, `normalizeTabs` `Set<tabId>`, `corsTabs` `Set<tabId>`, and `tabOrigins` `Map<tabId, string>`) mirrored to `browser.storage.session`, plus persistent per-origin preferences (`siteStates` `Map<origin, { level, auto, normalize }>`) stored in `browser.storage.local` under `siteStates`.

- On event-page startup, `ready` hydrates both session state and `siteStates` once and flips `hydrated = true`.
- A tab is actively processed when `autoTabs.has(tabId) || normalizeTabs.has(tabId) || levels.has(tabId)`. Turning Auto or Normalize on also marks the tab for CORS handling.
- Every `set-state` on an HTTP(S) tab also saves `{ level, auto, normalize }` for that tab's origin in `siteStates` (persisted to `browser.storage.local`). Resetting to `{ level: 100, auto: false, normalize: false }` deletes that origin's saved entry.
- When a top frame (`sender.frameId === 0`) requests `get-level` on a new tab or after navigating to a different origin, `background.js` loads that origin's saved preference from `siteStates` (or defaults to `100%` off) and updates the tab badge and `corsTabs` accordingly. Navigating within the same origin preserves the tab's current state.
- `tabs.onRemoved` deletes the closed tab's session entries (`levels`, `autoTabs`, `normalizeTabs`, `corsTabs`, `tabOrigins`) without removing saved `siteStates`.
- `updateBadge(tabId, level, auto, normalize)` displays `AUTO` on a `#2456a3` badge when Auto is on, `${level}%` for a non-default manual level, `NORM` at manual `100%` with Normalize on, and clears the badge only when Auto and Normalize are off at manual `100%`.

## Message Flow

| Message | Sender → Receiver | Behavior |
| --- | --- | --- |
| `{ type: 'get-level', tabId? }` | `popup.js` or `content.js` → `background.js` | Returns `{ level, auto, normalize }` for `message.tabId` or `sender.tab.id` (defaults to `{ level: 100, auto: false, normalize: false }`). A top-frame request clears `corsTabs` only when both toggles are off at manual `100%`. |
| `{ type: 'set-state', tabId, level, auto, normalize }` | `popup.js` → `background.js` | Updates manual, Auto, and Normalize state synchronously, persists to `storage.session`, updates the badge, and broadcasts `{ type: 'state-changed', level, auto, normalize }` when any value changed. |
| `{ type: 'state-changed', level, auto, normalize }` / `{ type: 'state-changed', tabId, level, auto, normalize }` | `background.js` → all frames in the tab / open extension views | Sent through `tabs.sendMessage` for content scripts and `runtime.sendMessage` for the popup and any pinned sidebar, keeping every surface in sync. |
| `{ type: 'query-status' }` | `popup.js` → all frames via `tabs.sendMessage` | Starts observation if needed, rescans players, forces a `frame-status` report, and replies `{ ok: true }`. |
| `{ type: 'get-update-status' }` | `popup.js` → `background.js` | Returns `{ version, status, latestVersion }` from the cached `update_url` check, where `status` is `up-to-date`, `update-available`, or `unknown`. |
| `{ type: 'frame-status', playing, compatible, metered, unroutedCors, restrictedAfterRouting, suspended }` | `content.js` → `popup.js` via `runtime.sendMessage` | Delivers per-frame player counts and flags so the popup can aggregate status across all frames. `metered` counts playing routed players with a running `AudioContext`; `unroutedCors` counts cross-origin non-CORS players left untouched at manual `100%`. |
| `meter` port (`browser.tabs.connect(tabId, { frameId, name: 'meter' })`) | `popup.js` → `content.js` | Opened per reporting frame while the popup/sidebar is visible. The content script replies with `{ peak }` messages sampled from the post-limiter output analyser and stops its interval when the last port disconnects. |

On `pageshow` with `event.persisted === true` (bfcache restore), `content.js` re-queries `get-level` and applies `level`, `auto`, and `normalize`.

## Update Status Check

`background.js` reads `version`, `homepage_url`, `browser_specific_settings.gecko.id`, and `browser_specific_settings.gecko.update_url` from `browser.runtime.getManifest()`. The only external request the extension makes is a single read-only `GET` of that `update_url` (`updates.json` published by `.github/workflows/release.yml`) using the existing `https://*/*` host permission, `cache: 'no-cache'`, and a 5-second abort timeout. No telemetry, analytics, or other endpoints are involved, so `data_collection_permissions.required: ["none"]` remains accurate.

- The response is parsed at `addons[gecko.id].updates`; malformed entries are skipped and the highest valid version wins via numeric dotted comparison (`compareVersions`, so `2.10.0 > 2.2.0` and `2.2 === 2.2.0`).
- `compareVersions(manifest.version, latestVersion)` decides `update-available` versus `up-to-date`, so unreleased development builds ahead of the latest published release report `up-to-date`.
- Successful results are cached in `browser.storage.session` under `updateStatus` for 1 hour; failures are cached for a 5-minute cooldown. Concurrent requests share one in-flight promise.
- Cached `latestVersion` is always compared against the live `manifest.version`, so installing a newer build immediately clears an outdated `update-available` state without waiting for the TTL.
- A missing `update_url`, network/HTTP/JSON failure, or no valid versions returns `{ status: 'unknown', latestVersion: null }`; the extension never claims `up-to-date` or `update-available` when it could not verify.
- `browser.runtime.onUpdateAvailable` is intentionally not registered: attaching that listener defers Firefox's automatic add-on updates until the next browser restart.
