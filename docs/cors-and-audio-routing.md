# CORS Handling and Audio Routing

Each frame's `content.js` discovers `HTMLMediaElement` nodes locally and routes them through a per-frame `AudioContext`, `GainNode`, and post-gain `AnalyserNode`, while `background.js` enables CORS on cross-origin `media` responses for boosted and previously boosted tabs.

## Cross-Origin Media Header Injection (`background.js`)

`browser.webRequest.onHeadersReceived` listens with `['blocking', 'responseHeaders']` strictly on `{ urls: ['http://*/*', 'https://*/*'], types: ['media'] }`:

- If the event page has not finished hydrating from `storage.session` (`!hydrated`), it returns `ready.then(() => handleHeaders(details))`; once hydrated, `handleHeaders` runs synchronously.
- Ignores non-tab requests (`tabId < 0`), null/unparseable origins, and same-origin requests (`requestOrigin === mediaOrigin`, where `requestOrigin` comes from `details.originUrl || details.documentUrl`).
- **Always on cross-origin `media`:** Calls `ensureVaryOrigin(headers)` so Firefox keys non-CORS and CORS cache entries separately. Without `Vary: Origin`, a video initially cached without CORS headers before boosting would fail from cache when reloaded with `crossOrigin`.
- **When the tab is boosted (`levels.has(details.tabId)`) or has been boosted since its last navigation (`corsTabs.has(details.tabId)`):** Sets `Access-Control-Allow-Origin: <requestOrigin>` and `Access-Control-Allow-Credentials: true`. Fresh, never-boosted tabs never receive modified CORS headers.
- `corsTabs` is a `Set<tabId>` persisted in `storage.session` alongside `tabLevels`. Every non-`100` `set-level` adds the tab; Reset (`100`) deliberately keeps it there, so videos already reloaded with `crossOrigin = 'use-credentials'` keep receiving CORS headers for later range and seek requests. `tabs.onRemoved` deletes the entry, and a top-frame `get-level` at `100` deletes it so a fresh navigation in an unboosted tab is never modified.

## In-Place `crossOrigin` Reload (`content.js`)

`needsCorsReload(player)` returns `true` for a connected, eligible, unrouted cross-origin element (`url.protocol !== 'data:' && url.origin !== location.origin`) whose `crossOrigin === null` and whose current `currentSrc` has not already been attempted (`corsAttempted`, a `WeakMap<HTMLMediaElement, string>`).

- While `level === 100`, `refreshPlayers()` counts `needsCorsReload(player)` elements as compatible and as `unroutedCors` without reloading them. This remains true when meter ports are connected: opening the popup or pinning the sidebar must never call `enableCors(player)` or `player.load()` for a cross-origin non-CORS player at `100%`.
- Once `level !== 100`, `enableCors(player)` records `currentSrc` in `corsAttempted`, snapshots `currentTime`, `playbackRate`, playing state, `currentSrc`, and the `preload` attribute, and adds the player to `reloading`. If `preload === 'none'`, it temporarily sets `preload = 'metadata'` so `player.load()` can reach `loadedmetadata`. `refreshPlayers()` keeps counting reloading players as active but does not route or re-reload them.
- It sets `player.crossOrigin = 'use-credentials'`, calls `player.load()`, and listens for `loadedmetadata` plus capture-phase `error` (source child errors do not bubble).
- `restorePlayback()` is shared by the CORS reload and the `error` rollback. It aborts if the element disconnects or `currentSrc` changes, re-applies `playbackRate`, and listens across `loadedmetadata`, `durationchange`, `loadeddata`, `canplay`, and `progress` for a seekable range covering the saved position. `canplay` makes a final clamped seek attempt; streams with a non-finite `duration` are treated as live and are not seeked.
- A seek settles on `seeked` or when the position is within one second of the target; a short `canplay`/`playing` fallback prevents an unseekable reload from hanging. Only then is playback state applied: `player.play()` when previously playing, otherwise an explicit `player.pause()` so `<video autoplay>` cannot resume it. At that point `reloading` is cleared and status refreshed so the restored player can be routed immediately.
- On the first `canplay`/`playing` after seeking, if the target is past one second and a site script has reset `currentTime` below one second, the saved position is re-applied once. A short retry window then removes temporary listeners and restores the original `preload` attribute.
- On `error`: marks `unavailable.add(player)`, removes the `crossorigin` attribute, reloads, and reuses `restorePlayback()` so native playback resumes at the saved position without another CORS attempt.

## Player Discovery and Lazy Activation

- `players` (`Set`), `watchedRoots` (`WeakSet`), `routed` (`WeakSet`), `unavailable` (`WeakSet`), `encrypted` (`WeakSet`), `corsAttempted` (`WeakMap`), and `reloading` (`WeakSet`) track frame-local state.
- Nothing is observed on idle tabs at `100%` until either `applyLevel` receives a non-`100` level or `query-status` arrives from the popup.
- `watchRoot(root)` attaches capture-phase listeners for `playing`, `loadeddata`, `pause`, `ended`, `emptied`, and `encrypted`, starts `MutationObserver` (`{ childList: true, subtree: true }`), and runs `findPlayers(root)`.
- `findPlayers(root)` traverses `root.querySelectorAll('*')`, records `HTMLMediaElement` instances, and recursively watches open `element.shadowRoot` trees.

## Meter Ports and Zero-Reload Routing

- `browser.runtime.onConnect` accepts ports named `meter`, tracks them in a `Set`, and on connection ensures `watchRoot(document)`, `findPlayers(document)`, and `refreshPlayers(true)` have run. An existing suspended context is offered a resume.
- While at least one meter port is connected, already-routable players (`canRoute(player)`) are routed even at `100%`, but only when `audioContext.state === 'running'`. This is what meters a same-origin, `blob:`, `data:`, `MediaStream`, or CORS-enabled player without reloading it or changing its `currentTime`.
- `refreshPlayers()` reports `metered` (active routed players) and `unroutedCors` (active cross-origin non-CORS players at `100%`) in `frame-status`. When only `unroutedCors` players exist at `100%`, they stay completely untouched and the popup shows the adjust-volume hint.
- Sampling uses `analyser.getFloatTimeDomainData()` into one reused `Float32Array(2048)` every `33 ms`. It posts `{ peak }` where `peak` is `max(|sample|)` to every connected meter port. After a non-zero sample drops to silence, exactly one `{ peak: 0 }` is sent; repeated zeros are suppressed.
- Disconnecting the last meter port clears the sampling interval immediately. Closing the popup or sidebar therefore stops all metering timers.

## Web Audio Graph and Gain Smoothing

- `canRoute(player)` allows elements with no `mediaKeys`, not in `encrypted`/`unavailable`, empty `sinkId`, and either `srcObject instanceof MediaStream` or a `currentSrc` that is `data:`, same-origin (including same-origin `blob:` MSE URLs), or `crossOrigin !== null`.
- `startAudio()` lazily creates one `AudioContext`, `GainNode`, and `AnalyserNode` per frame. The graph is `gain → analyser → destination`; `analyser.fftSize = 2048`, and `gain.gain.value = level / 100`. It listens for `statechange`.
- `resumeAudio()` resumes a suspended `AudioContext` when the tab is boosted or metering is active, on `startAudio()`, and on any trusted capture-phase `pointerup` or non-repeat `keydown` in the frame.
- `applyLevel(value)` ramps gain via `gain.gain.cancelScheduledValues(now)` + `gain.gain.setTargetAtTime(level / 100, now, 0.01)`.
- `route(player)` checks `player.mozAudioCaptured` first (Firefox can otherwise allow a duplicate silent source node), then connects `audioContext.createMediaElementSource(player).connect(gain)` and records `routed.add(player)` or `unavailable.add(player)` on failure.

## Remaining Browser Limitations

- **DRM / EME streams** (`player.mediaKeys` or `encrypted` event) cannot be accessed by Web Audio.
- **Closed shadow roots** (`element.shadowRoot === null`) are invisible to content scripts.
- **Players already routed through Web Audio** are skipped (`mozAudioCaptured` or `createMediaElementSource` error).
- **Pre-install cached media:** If a tab loaded cross-origin media before the extension was active (so `Vary: Origin` was not cached), the initial `enableCors` reload can hit a stale non-CORS cache entry and fall back to native playback; reloading the page fixes it.
- **Irreversible routing:** Once connected to `AudioContext`, an element stays routed until page reload. If a player reuses a routed element for a restricted source, `restrictedAfterRouting` instructs the user to reload.
