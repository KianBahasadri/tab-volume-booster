# Popup UI

Controls render in Firefox's native toolbar `action` popup and in the `sidebar_action` panel. Both entry points load the same `popup.html` + `popup.js`, avoiding page-injected DOM overlays and CSS conflicts.

## Opening and Shortcut

- Clicking the toolbar icon or pressing **Alt+Shift+V** (`commands._execute_action` in `manifest.json`) opens the toolbar popup.
- The sidebar is opened from the toolbar popup's **Pin** button or Firefox's sidebar menu; it is not opened at install (`open_at_install: false`).
- Pressing **Escape** closes the toolbar popup natively.
- On open, `popup.js` queries the active tab, fetches its current level via `{ type: 'get-level', tabId }`, sends `{ type: 'query-status' }` to all frames in that tab, and focuses the range slider.

## Sidebar and Pin/Unpin

- `popup.js` treats a page as the sidebar when `browser.extension.getViews({ type: 'sidebar' }).includes(window)`. It adds `body.sidebar`, which replaces the popup's fixed `288px` width with fluid width so resizing the sidebar looks native.
- In toolbar mode the button reads **Pin**; its click handler calls `browser.sidebarAction.open()` synchronously to preserve Firefox's user-gesture requirement, then `window.close()`.
- In sidebar mode the button reads **Unpin** and its click handler calls `browser.sidebarAction.close()` directly.
- The sidebar records its own `windowId` from the initially active tab. `tabs.onActivated` switches the panel only for that window, so active tabs in other windows do not hijack it.
- `tabs.onUpdated` reattaches the active tab on `loading` and `complete`, covering reloads and navigation to or from restricted pages.
- `attachTab(tabId)` increments a monotonic attach sequence, disconnects all previous frame meter ports, clears frame status/peak state, and resets the meter immediately. Async `get-level` and `query-status` results are ignored unless their sequence is still current, so rapid tab switches cannot apply stale responses to the newly active tab.
- Open views also listen for `{ type: 'level-changed', tabId, level }` from `background.js`, keeping the slider in sync when the level changes in another popup/sidebar.

## Styling and Controls

- `popup.html` sets `color-scheme: light dark` and uses CSS `light-dark()` tokens for background, text, border, accent, button, meter track, and status colors so the UI follows the browser's theme automatically.
- Controls:
  - Range slider (`#level`, `0`–`600`, step `5`, syncing `aria-valuetext`) paired with `<output id="value">` (`tabular-nums`).
  - **Reset** button (`#reset`), disabled at `100%` or on unavailable pages, returning the tab to `100%`.
  - **Pin** / **Unpin** button (`#pin`).
  - Live status region (`<span id="status" role="status">`).
  - Audio level meter (`#meter`, `role="meter"`) with `#meter-fill`, `#meter-peak`, and `#clip`.
- Slider `input` and Reset `click` update the popup immediately and send `{ type: 'set-level', tabId, level }` to `background.js`.

## Audio Level Meter

- The bar maps `-60 dBFS` to `0 dBFS` using `20 * Math.log10(peak)`, clamped to the visible range.
- The fill is a fixed green → yellow (`-12 dBFS`, 80%) → red (`-3 dBFS`, 95%) gradient revealed with `clip-path: inset(...)`, so color thresholds never shift with the current level.
- The peak-hold marker snaps to a new maximum, holds for `900 ms`, then decays smoothly. `CLIP` appears whenever the aggregate peak is `>= 1.0` (`0 dBFS`) and clears after `1200 ms`.
- Meter smoothing/decay and clip expiry run through `requestAnimationFrame` only while level, peak, or clip state is non-idle.
- After each `frame-status` report, `popup.js` connects to that frame with `browser.tabs.connect(activeTabId, { frameId, name: 'meter' })`. It stores the latest `peak` per `frameId` and displays `Math.max` across frames, so clipping in any frame triggers `CLIP`.
- A frame port's `onDisconnect` removes that frame's peak and status entry. Tab switches and reloads disconnect every port and clear the meter state immediately.

## Multi-Frame Status Aggregation

`popup.js` listens for `{ type: 'frame-status' }` messages matching `activeTabId`, stores each frame's latest report in `frameStatuses` keyed by `sender.frameId`, and computes a single status string in priority order:

| Priority | Condition | Message |
| --- | --- | --- |
| 1 | `query-status` rejected (restricted page such as `about:*` or `addons.mozilla.org`) | `Unavailable on this page.` (also disables slider and Reset) |
| 2 | Any frame has `restrictedAfterRouting` | `A player switched to restricted audio. Reload the page to restore native playback.` |
| 3 | Sum of `playing` across all frames is `0` | `Start audio or video to hear the adjustment.` |
| 4 | Sum of `compatible` across all frames is `0` | `Audio from this player is unavailable to the extension.` |
| 5 | `currentLevel === 100`, `metered === 0`, and `unroutedCors > 0` | `Adjust volume to meter cross-origin audio.` |
| 6 | `currentLevel === 100`, `metered === 0`, and any frame has `suspended` | `Click the player to enable live metering.` |
| 7 | `currentLevel !== 100` and any frame has `suspended` | `Click the player to enable audio processing.` |
| 8 | Otherwise | `""` (empty) |

Setting a level below `100` starts observation; an idle tab at `100%` remains unobserved until it is boosted or an open popup/sidebar sends `query-status`.
