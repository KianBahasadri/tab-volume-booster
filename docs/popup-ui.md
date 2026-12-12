# Popup UI

Controls are rendered in Firefox's native toolbar `action` popup and in the `sidebar_action` panel (`popup.html` + `popup.js`), avoiding page-injected DOM overlays and CSS conflicts. Both surfaces load the same page and stay in sync through `background.js` broadcasts.

## Opening and Shortcut

- Clicking the toolbar icon or pressing **Alt+Shift+V** (`commands._execute_action` in `manifest.json`) opens the toolbar popup.
- The **Pin** button in the popup calls `browser.sidebarAction.open()` synchronously inside the click handler, then closes the popup. In the sidebar the same button reads **Unpin** and calls `browser.sidebarAction.close()`.
- `popup.js` detects the sidebar with `browser.extension.getViews({ type: 'sidebar' })?.includes(window)`. The sidebar uses fluid width (`body.sidebar`), while the toolbar popup keeps its fixed `288px` width.
- Pressing **Escape** closes the toolbar popup natively.
- On open, `popup.js` queries the active tab, fetches its current `{ level, auto, normalize }` via `{ type: 'get-level', tabId }`, sends `{ type: 'query-status' }` to all frames in that tab, and focuses the slider when enabled (leaving no button focused on open when Auto has hidden and disabled the slider).

## Styling and Controls

- `popup.html` sets `color-scheme: light dark` and uses CSS `light-dark()` tokens for background, text, border, accent, button, and status colors so the UI follows the browser's theme automatically.
- Controls:
  - Range slider (`#level`, `0`–`600`, step `5`, syncing `aria-valuetext`) paired with `<output id="value">` (`tabular-nums`).
  - **Auto** toggle (`#auto`) and adjacent **Normalize** toggle (`#normalize`), both `aria-pressed` buttons sharing the accent pressed style, with descriptive tooltips.
  - **Reset** button (`#reset`), disabled when `!auto && !normalize && level === 100` or on unavailable pages, returning the tab to `{ level: 100, auto: false, normalize: false }`.
  - **Pin / Unpin** button (`#pin`), right-aligned in the wrapping controls row and always enabled, including on restricted pages.
  - Live status region (`<div id="status" role="status">`) on its own full-width line below the controls. It collapses when empty via `#status:empty { display: none }`.
  - Bottom-right footer with the installed version, update-status icon, and GitHub repository link.
- The controls row wraps cleanly so the fixed `288px` popup and the narrow `220px` sidebar stay readable; Pin/Unpin stays pushed to the right.
- While Auto is on, the manual slider is hidden (`hidden` attribute plus `disabled`) and retains its saved value, the readout shows `Auto`, and Reset stays enabled. Normalize can be toggled independently; with Normalize on and Auto off, the manual slider stays visible and enabled.
- Toggling Auto or Normalize sends the full `{ level, auto, normalize }` state to `background.js`. Slider `input` and Reset `click` also send `{ type: 'set-state', tabId, level, auto, normalize }`.
- On restricted pages (`about:*`, `addons.mozilla.org`, or no active tab), the slider, Auto, Normalize, and Reset are all disabled and the status shows `Unavailable on this page.` Pin/Unpin and the footer remain usable.

## Version Footer and Update Status

- The footer sits at the bottom right of both the `288px` toolbar popup and the fluid sidebar. It is rendered from `browser.runtime.getManifest()`: `homepage_url` supplies the GitHub and `releases/latest` links, while `version` supplies the `v<version>` readout. The version text appears synchronously on load.
- `popup.js` sends `{ type: 'get-update-status' }` once from `init()`, never from per-tab `syncTab()`, because update status is extension-wide.
- Footer states:
  - `up-to-date`: green check icon, muted version text, `title="Up to date (vX.Y.Z)"`, not a link.
  - `update-available`: amber update icon, accent version text, `title="Update available: vX.Y.Z"`, and the version control links to `${homepage_url}/releases/latest` in a new tab.
  - `checking` / `unknown`: neutral icon with `title="Checking for updates…"` or `"Could not check for updates"`, never green and never a link.
- The GitHub icon is an inline SVG link to `homepage_url` with `aria-label="GitHub repository"` and `title="View on GitHub"`. All footer updates use DOM properties and static inline SVGs; no remote markup or external assets.
- Both footer links use `target="_blank" rel="noopener noreferrer"`. The footer has no disabled state, so it remains clickable on restricted pages.

## Audio Level Meter

- The meter is a horizontal bar over `-60 dBFS` to `0 dBFS`, driven by per-frame peak reports relayed from the content script. `popup.js` maps amplitude with `20 * log10(peak)` and reveals a fixed green → yellow → red gradient using `clip-path: inset(...)`, with yellow at `-12 dBFS` (80%) and red at `-3 dBFS` (95%). The gradient never shifts with level.
- A peak-hold marker follows the latest peak for about `850 ms`, then decays smoothly. A latched `CLIP` label appears whenever the combined peak is `>= 1.0` (`0 dBFS`) and clears after `1.5 s` without another clip.
- `requestAnimationFrame` smoothing and decay run only while the meter, peak marker, or clip state is non-idle; silence and closed surfaces leave no animation loop running.
- Each frame reporting `frame-status` gets one meter port (`browser.tabs.connect(tabId, { frameId, name: 'meter' })`). The popup keeps the latest peak per frame and combines them with `Math.max`, so any clipping frame raises the shared clip indicator. A disconnected frame drops its status, peak, and port immediately.

## State Sync

`popup.js` listens for `{ type: 'state-changed', tabId, level, auto, normalize }` broadcasts from `background.js` and re-renders only when `tabId` matches `activeTabId`. It also re-syncs from `tabs.onActivated` for the same window and `tabs.onUpdated` whenever the active tab reports a `loading` or `complete` status transition. Every re-sync increments `syncId`, disconnects the previous meter ports, clears frame statuses and peaks, cancels the animation frame, resets the meter visuals, and ignores stale async responses.

## Multi-Frame Status Aggregation

`popup.js` listens for `{ type: 'frame-status' }` messages matching `activeTabId`, stores each frame's latest report in `frameStatuses` keyed by `sender.frameId`, and computes a single status string in priority order:

| Priority | Condition | Message |
| --- | --- | --- |
| 1 | `query-status` rejected (restricted page such as `about:*` or `addons.mozilla.org`) | `Unavailable on this page.` (also disables slider, Auto, Normalize, and Reset) |
| 2 | Any frame has `restrictedAfterRouting` | `A player switched to restricted audio. Reload the page to restore native playback.` |
| 3 | Sum of `playing` across all frames is `0` | `Start audio or video to hear the adjustment.` |
| 4 | Sum of `compatible` across all frames is `0` | `Audio from this player is unavailable to the extension.` |
| 5 | Active (`auto || normalize || currentLevel !== 100`) and any frame has `suspended` | `Click the player to enable audio processing.` |
| 6 | Inactive (`!auto && !normalize && currentLevel === 100`), sum of `metered` is `0`, any frame has `suspended` | `Click the player to enable live metering.` |
| 7 | Inactive, `metered === 0`, sum of `unroutedCors > 0` | `Adjust volume to meter cross-origin audio.` |
| 8 | Otherwise | `""` (empty) |
