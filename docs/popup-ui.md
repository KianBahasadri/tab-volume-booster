# Popup UI

Controls are rendered in Firefox's native toolbar `action` popup (`popup.html` + `popup.js`), avoiding page-injected DOM overlays and CSS conflicts.

## Opening and Shortcut

- Clicking the toolbar icon or pressing **Alt+Shift+V** (`commands._execute_action` in `manifest.json`) opens `popup.html`.
- Pressing **Escape** closes the popup natively.
- On open, `popup.js` queries the active tab, fetches its current `{ level, auto }` via `{ type: 'get-level', tabId }`, sends `{ type: 'query-status' }` to all frames in that tab, and focuses the slider (or the Auto button when Auto has disabled the slider).

## Styling and Controls

- `popup.html` sets `color-scheme: light dark` and uses CSS `light-dark()` tokens for background, text, border, accent, button, and status colors so the UI follows the browser's theme automatically.
- Controls:
  - Range slider (`#level`, `0`–`600`, step `5`, syncing `aria-valuetext`) paired with `<output id="value">` (`tabular-nums`).
  - **Auto** toggle button (`#auto`, `aria-pressed`), shared by the toolbar popup and any pinned sidebar that loads `popup.html`.
  - **Reset** button (`#reset`), disabled when `auto === false && level === 100` or on unavailable pages, returning the tab to manual `100%` with Auto off.
  - Live status region (`<span id="status" role="status">`).
- While Auto is on, the manual slider is disabled and retains its saved value, the readout shows `Auto`, and Reset stays enabled even at manual `100%`.
- Toggling Auto off re-enables the slider at the preserved manual value and sends the full `{ level, auto }` state to `background.js`. Slider `input` and Reset `click` also send `{ type: 'set-state', tabId, level, auto }`.
- On restricted pages (`about:*`, `addons.mozilla.org`, or no active tab), the slider, Auto toggle, and Reset are all disabled and the status shows `Unavailable on this page.`

## State Sync

`popup.js` listens for `{ type: 'state-changed', tabId, level, auto }` broadcasts from `background.js` and re-renders only when `tabId` matches `activeTabId`. It also re-syncs from `tabs.onActivated` for the same window and `tabs.onUpdated` whenever the active tab reports a `loading` or `complete` status transition, clearing stale per-frame statuses on each switch.

## Multi-Frame Status Aggregation

`popup.js` listens for `{ type: 'frame-status' }` messages matching `activeTabId`, stores each frame's latest report in `frameStatuses` keyed by `sender.frameId`, and computes a single status string in priority order:

| Priority | Condition | Message |
| --- | --- | --- |
| 1 | `query-status` rejected (restricted page such as `about:*` or `addons.mozilla.org`) | `Unavailable on this page.` (also disables slider, Auto, and Reset) |
| 2 | Any frame has `restrictedAfterRouting` | `A player switched to restricted audio. Reload the page to restore native playback.` |
| 3 | Sum of `playing` across all frames is `0` | `Start audio or video to hear the adjustment.` |
| 4 | Sum of `compatible` across all frames is `0` | `Audio from this player is unavailable to the extension.` |
| 5 | `(auto || currentLevel !== 100)` and any frame has `suspended` | `Click the player to enable audio processing.` |
| 6 | Otherwise | `""` (empty) |
