# Popup UI

Controls are rendered in Firefox's native toolbar `action` popup and in the `sidebar_action` panel (`popup.html` + `popup.js`), avoiding page-injected DOM overlays and CSS conflicts. Both surfaces load the same page and stay in sync through `background.js` broadcasts.

## Opening and Shortcut

- Clicking the toolbar icon or pressing **Alt+Shift+V** (`commands._execute_action` in `manifest.json`) opens the toolbar popup.
- The **Pin** button in the popup calls `browser.sidebarAction.open()` synchronously inside the click handler, then closes the popup. In the sidebar the same button reads **Unpin** and calls `browser.sidebarAction.close()`.
- `popup.js` detects the sidebar with `browser.extension.getViews({ type: 'sidebar' })?.includes(window)`. The sidebar uses fluid width (`body.sidebar`), while the toolbar popup keeps its fixed `288px` width.
- Pressing **Escape** closes the toolbar popup natively.
- On open, `popup.js` queries the active tab, fetches its current `{ level, auto }` via `{ type: 'get-level', tabId }`, sends `{ type: 'query-status' }` to all frames in that tab, and focuses the slider (or the Auto button when Auto has disabled the slider).

## Styling and Controls

- `popup.html` sets `color-scheme: light dark` and uses CSS `light-dark()` tokens for background, text, border, accent, button, and status colors so the UI follows the browser's theme automatically.
- Controls:
  - Range slider (`#level`, `0`–`600`, step `5`, syncing `aria-valuetext`) paired with `<output id="value">` (`tabular-nums`).
  - **Auto** toggle button (`#auto`, `aria-pressed`), shared by the toolbar popup and the sidebar.
  - **Reset** button (`#reset`), disabled when `auto === false && level === 100` or on unavailable pages, returning the tab to manual `100%` with Auto off.
  - **Pin / Unpin** button (`#pin`), always enabled, including on restricted pages.
  - Live status region (`<span id="status" role="status">`).
- While Auto is on, the manual slider is disabled and retains its saved value, the readout shows `Auto`, and Reset stays enabled even at manual `100%`.
- Toggling Auto off re-enables the slider at the preserved manual value and sends the full `{ level, auto }` state to `background.js`. Slider `input` and Reset `click` also send `{ type: 'set-state', tabId, level, auto }`.
- On restricted pages (`about:*`, `addons.mozilla.org`, or no active tab), the slider, Auto toggle, and Reset are all disabled and the status shows `Unavailable on this page.` Pin/Unpin remains usable.

## Audio Level Meter

- The meter is a horizontal bar over `-60 dBFS` to `0 dBFS`, driven by per-frame peak reports relayed from the content script. `popup.js` maps amplitude with `20 * log10(peak)` and reveals a fixed green → yellow → red gradient using `clip-path: inset(...)`, with yellow at `-12 dBFS` (80%) and red at `-3 dBFS` (95%). The gradient never shifts with level.
- A peak-hold marker follows the latest peak for about `850 ms`, then decays smoothly. A latched `CLIP` label appears whenever the combined peak is `>= 1.0` (`0 dBFS`) and clears after `1.5 s` without another clip.
- `requestAnimationFrame` smoothing and decay run only while the meter, peak marker, or clip state is non-idle; silence and closed surfaces leave no animation loop running.
- Each frame reporting `frame-status` gets one meter port (`browser.tabs.connect(tabId, { frameId, name: 'meter' })`). The popup keeps the latest peak per frame and combines them with `Math.max`, so any clipping frame raises the shared clip indicator. A disconnected frame drops its status, peak, and port immediately.

## State Sync

`popup.js` listens for `{ type: 'state-changed', tabId, level, auto }` broadcasts from `background.js` and re-renders only when `tabId` matches `activeTabId`. It also re-syncs from `tabs.onActivated` for the same window and `tabs.onUpdated` whenever the active tab reports a `loading` or `complete` status transition. Every re-sync increments `syncId`, disconnects the previous meter ports, clears frame statuses and peaks, cancels the animation frame, resets the meter visuals, and ignores stale async responses.

## Multi-Frame Status Aggregation

`popup.js` listens for `{ type: 'frame-status' }` messages matching `activeTabId`, stores each frame's latest report in `frameStatuses` keyed by `sender.frameId`, and computes a single status string in priority order:

| Priority | Condition | Message |
| --- | --- | --- |
| 1 | `query-status` rejected (restricted page such as `about:*` or `addons.mozilla.org`) | `Unavailable on this page.` (also disables slider, Auto, and Reset) |
| 2 | Any frame has `restrictedAfterRouting` | `A player switched to restricted audio. Reload the page to restore native playback.` |
| 3 | Sum of `playing` across all frames is `0` | `Start audio or video to hear the adjustment.` |
| 4 | Sum of `compatible` across all frames is `0` | `Audio from this player is unavailable to the extension.` |
| 5 | `(auto || currentLevel !== 100)` and any frame has `suspended` | `Click the player to enable audio processing.` |
| 6 | Unboosted (`!auto && currentLevel === 100`), sum of `metered` is `0`, any frame has `suspended` | `Click the player to enable live metering.` |
| 7 | Unboosted, `metered === 0`, sum of `unroutedCors > 0` | `Adjust volume to meter cross-origin audio.` |
| 8 | Otherwise | `""` (empty) |
