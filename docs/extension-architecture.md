# Extension Architecture

The Firefox extension lives directly at the repository root so `manifest.json` can be loaded without a build step or external dependencies.

## Files

| File | Role |
| --- | --- |
| `manifest.json` | Firefox Manifest V3 definition (`strict_min_version: "142.0"`, `data_collection_permissions.required: ["none"]`, self-hosted `update_url` pointing at GitHub Releases `updates.json`). The `action` popup and `sidebar_action` panel share `popup.html`. |
| `background.js` | MV3 event page storing per-tab volume levels, updating the toolbar badge, routing messages, broadcasting level changes, and injecting CORS headers on cross-origin media. |
| `content.js` | Content script injected into all HTTP(S) frames (`all_frames: true`, `run_at: "document_idle"`) to discover players, route Web Audio, and serve meter ports. |
| `popup.html` / `popup.js` | Native `action` popup and `sidebar_action` panel UI, plus multi-frame status and meter aggregation. |
| `icon.svg` | Toolbar and add-on icon. |
| `sign.sh` | Local self-signing helper that opens an existing `web-ext-artifacts/*-<version>.xpi` in Firefox if the current `manifest.json` version is already signed; otherwise loads/prompts AMO credentials into gitignored `.env`, stages the 6 extension files in a temp directory, runs `npx web-ext sign --channel=unlisted`, and opens the signed `.xpi` in Firefox. |
| `.github/workflows/release.yml` | GitHub Actions workflow triggered when `manifest.json` changes on `main` (or `workflow_dispatch`). Skips if release `v<version>` already exists; otherwise lints, signs via AMO (`--channel=unlisted` using `WEB_EXT_API_KEY` / `WEB_EXT_API_SECRET` repo secrets), generates `updates.json` with SHA-256 `update_hash`, and publishes `tab-volume-booster-<version>.xpi` + `updates.json` to a GitHub Release so Firefox auto-updates via `update_url`. |

## Permissions

- `permissions`: `storage` (for `browser.storage.session`), `webRequest`, and `webRequestBlocking` (supported by Firefox in MV3 for `onHeadersReceived` header modification).
- `host_permissions`: `http://*/*`, `https://*/*` (granted at install time in Firefox ≥ 127; needed for `content_scripts` and `webRequest` interception).
- The `tabs` permission is intentionally omitted: `tabs.query({ active: true, currentWindow: true })`, `tabs.sendMessage()`, `tabs.connect()`, `tabs.onActivated`, `tabs.onUpdated`, and `tabs.onRemoved` do not require it because the extension never reads tab URLs or titles.

## Sidebar Entry Point

`manifest.json` declares `sidebar_action` with `default_panel: "popup.html"`, the same 16/32 `icon.svg` icons as the toolbar action, `default_title: "Tab Volume Booster"`, and `open_at_install: false`. The sidebar adds no permissions. Pin/Unpin behavior and sidebar tab tracking are described in [popup-ui.md](popup-ui.md).

## Per-Tab State and Event Page Persistence

`background.js` keeps non-default tab levels (`level !== 100`, integer `0`–`600`) in an in-memory `Map<tabId, number>` mirrored to `browser.storage.session` under `tabLevels`. It also keeps the `corsTabs` set of tabs boosted since their last navigation so CORS header injection survives Reset; see [cors-and-audio-routing.md](cors-and-audio-routing.md).

- On event-page startup, `ready` hydrates `levels` and `corsTabs` once from `browser.storage.session` and flips `hydrated = true`.
- `tabs.onRemoved` deletes the closed tab's entries from both `levels` and `corsTabs` and persists the updated state.
- `updateBadge(tabId, value)` displays `${value}%` on a `#2456a3` badge when boosted and clears the badge at `100%`. When the top frame (`sender.frameId === 0`) requests `get-level` after navigation, the badge is re-applied if the tab is boosted, or `corsTabs` is cleared at `100%`.

## Message Flow

| Message | Sender → Receiver | Behavior |
| --- | --- | --- |
| `{ type: 'get-level', tabId? }` | `popup.js` or `content.js` → `background.js` | Returns `{ level }` for `message.tabId` or `sender.tab.id` (defaults to `100`). |
| `{ type: 'set-level', tabId, level }` | `popup.js` → `background.js` | Updates `levels` synchronously, persists to `storage.session`, updates the badge, broadcasts `{ type: 'set-level', level }` to all frames in `tabId` via `tabs.sendMessage`, and broadcasts `{ type: 'level-changed', tabId, level }` to extension views via `runtime.sendMessage`. |
| `{ type: 'query-status' }` | `popup.js` → all frames via `tabs.sendMessage` | Starts observation if needed, rescans players, forces a `frame-status` report, and replies `{ ok: true }`. |
| `{ type: 'frame-status', playing, compatible, metered, unroutedCors, restrictedAfterRouting, suspended }` | `content.js` → `popup.js` via `runtime.sendMessage` | Delivers per-frame player counts and flags so the popup can aggregate status across all frames. |
| `{ type: 'level-changed', tabId, level }` | `background.js` → toolbar popup/sidebar via `runtime.sendMessage` | Keeps any open extension view's slider in sync when the level changes in another view. |

On `pageshow` with `event.persisted === true` (bfcache restore), `content.js` re-queries `get-level` from `background.js`.
