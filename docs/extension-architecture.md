# Extension Architecture

The Firefox extension lives directly at the repository root so `manifest.json` can be loaded without a build step or external dependencies.

## Files

| File | Role |
| --- | --- |
| `manifest.json` | Firefox Manifest V3 definition (`strict_min_version: "142.0"`, `data_collection_permissions.required: ["none"]`, self-hosted `update_url` pointing at GitHub Releases `updates.json`, plus a `sidebar_action` that loads the same `popup.html` panel without opening at install). |
| `background.js` | MV3 event page storing per-tab manual and Auto state, updating the toolbar badge, routing messages, and injecting CORS headers on cross-origin media. |
| `content.js` | Content script injected into all HTTP(S) frames (`all_frames: true`, `run_at: "document_idle"`) to discover players, route Web Audio, apply Auto gain, and stream output meter peaks to connected popup/sidebar ports. |
| `popup.html` / `popup.js` | Native `action` popup and `sidebar_action` panel with manual and Auto controls, Pin/Unpin, a live output meter, and a multi-frame status and peak aggregator. |
| `icon.svg` | Toolbar and add-on icon. |
| `sign.sh` | Local self-signing helper that opens an existing `web-ext-artifacts/*-<version>.xpi` in Firefox if the current `manifest.json` version is already signed; otherwise loads/prompts AMO credentials into gitignored `.env`, stages the 6 extension files in a temp directory, runs `npx web-ext sign --channel=unlisted`, and opens the signed `.xpi` in Firefox. |
| `.github/workflows/release.yml` | GitHub Actions workflow triggered when `manifest.json` changes on `main` (or `workflow_dispatch`). Skips if release `v<version>` already exists; otherwise lints, signs via AMO (`--channel=unlisted` using `WEB_EXT_API_KEY` / `WEB_EXT_API_SECRET` repo secrets), generates `updates.json` with SHA-256 `update_hash`, and publishes `tab-volume-booster-<version>.xpi` + `updates.json` to a GitHub Release so Firefox auto-updates via `update_url`. |

## Permissions

- `permissions`: `storage` (for `browser.storage.session`), `webRequest`, and `webRequestBlocking` (supported by Firefox in MV3 for `onHeadersReceived` header modification).
- `host_permissions`: `http://*/*`, `https://*/*` (granted at install time in Firefox ≥ 127; needed for `content_scripts` and `webRequest` interception).
- The `tabs` permission is intentionally omitted: `tabs.query({ active: true, currentWindow: true })`, `tabs.sendMessage()`, `tabs.connect()`, `tabs.onRemoved`, `tabs.onActivated`, and `tabs.onUpdated` do not require it because the extension never reads tab URLs or titles.
- `sidebar_action` adds no permission. The panel loads `popup.html` itself; `popup.js` detects the sidebar view via `browser.extension.getViews({ type: 'sidebar' })` and switches to fluid width and an **Unpin** label.

## Per-Tab State and Event Page Persistence

`background.js` keeps non-default manual levels (`level !== 100`, integer `0`–`600`) in an in-memory `Map<tabId, number>` and Auto-enabled tabs in a `Set<tabId>`. It mirrors them to `browser.storage.session` under `tabLevels` and `autoTabs`, alongside the `corsTabs` set used for cross-origin header injection; see [cors-and-audio-routing.md](cors-and-audio-routing.md).

- On event-page startup, `ready` hydrates `levels`, `autoTabs`, and `corsTabs` once from `browser.storage.session` and flips `hydrated = true`.
- A tab is actively processed when `autoTabs.has(tabId) || levels.has(tabId)`. Turning Auto on also marks the tab for CORS handling.
- `tabs.onRemoved` deletes the closed tab's entries from `levels`, `autoTabs`, and `corsTabs`, then persists the updated state.
- `updateBadge(tabId, level, auto)` displays `AUTO` on a `#2456a3` badge when Auto is on, `${level}%` for a non-default manual level, and clears the badge at manual `100%`. When the top frame (`sender.frameId === 0`) requests state after navigation, the badge is re-applied for any active tab.

## Message Flow

| Message | Sender → Receiver | Behavior |
| --- | --- | --- |
| `{ type: 'get-level', tabId? }` | `popup.js` or `content.js` → `background.js` | Returns `{ level, auto }` for `message.tabId` or `sender.tab.id` (defaults to `{ level: 100, auto: false }`). |
| `{ type: 'set-state', tabId, level, auto }` | `popup.js` → `background.js` | Updates manual and Auto state synchronously, persists to `storage.session`, updates the badge, and broadcasts `{ type: 'state-changed', level, auto }` when either value changed. |
| `{ type: 'state-changed', level, auto }` / `{ type: 'state-changed', tabId, level, auto }` | `background.js` → all frames in the tab / open extension views | Sent through `tabs.sendMessage` for content scripts and `runtime.sendMessage` for the popup and any pinned sidebar, keeping every surface in sync. |
| `{ type: 'query-status' }` | `popup.js` → all frames via `tabs.sendMessage` | Starts observation if needed, rescans players, forces a `frame-status` report, and replies `{ ok: true }`. |
| `{ type: 'frame-status', playing, compatible, metered, unroutedCors, restrictedAfterRouting, suspended }` | `content.js` → `popup.js` via `runtime.sendMessage` | Delivers per-frame player counts and flags so the popup can aggregate status across all frames. `metered` counts playing routed players with a running `AudioContext`; `unroutedCors` counts cross-origin non-CORS players left untouched at manual `100%`. |
| `meter` port (`browser.tabs.connect(tabId, { frameId, name: 'meter' })`) | `popup.js` → `content.js` | Opened per reporting frame while the popup/sidebar is visible. The content script replies with `{ peak }` messages sampled from the post-limiter output analyser and stops its interval when the last port disconnects. |

On `pageshow` with `event.persisted === true` (bfcache restore), `content.js` re-queries `get-level` and applies both `level` and `auto`.
