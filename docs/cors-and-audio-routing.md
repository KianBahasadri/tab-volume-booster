# CORS Handling and Audio Routing

Each frame's `content.js` discovers `HTMLMediaElement` nodes locally and routes them through a per-frame `AudioContext`, pre-gain analyser, manual `GainNode`, post-gain loudness `GainNode`, limiter, and output analyser, while `background.js` enables CORS on cross-origin `media` responses for boosted and Auto-enabled tabs.

## Cross-Origin Media Header Injection (`background.js`)

`browser.webRequest.onHeadersReceived` listens with `['blocking', 'responseHeaders']` strictly on `{ urls: ['http://*/*', 'https://*/*'], types: ['media'] }`:

- If the event page has not finished hydrating from `storage.session` (`!hydrated`), it returns `ready.then(() => handleHeaders(details))`; once hydrated, `handleHeaders` runs synchronously.
- Ignores non-tab requests (`tabId < 0`), null/unparseable origins, and same-origin requests (`requestOrigin === mediaOrigin`, where `requestOrigin` comes from `details.originUrl || details.documentUrl`).
- **Always on cross-origin `media`:** Calls `ensureVaryOrigin(headers)` so Firefox keys non-CORS and CORS cache entries separately. Without `Vary: Origin`, a video initially cached without CORS headers before boosting would fail from cache when reloaded with `crossOrigin`.
- **When the tab is active (`levels.has(details.tabId)` or `autoTabs.has(details.tabId)`) or has been boosted since its last navigation (`corsTabs.has(details.tabId)`):** Sets `Access-Control-Allow-Origin: <requestOrigin>` and `Access-Control-Allow-Credentials: true`. Fresh, never-boosted tabs never receive modified CORS headers.
- `corsTabs` is a `Set<tabId>` persisted in `storage.session` alongside `tabLevels` and `autoTabs`. Every non-`100` `set-state` and every Auto-on action adds the tab; Reset and Auto-off deliberately keep it there, so videos already reloaded with `crossOrigin = 'use-credentials'` keep receiving CORS headers for later range and seek requests. A top-frame state fetch at `auto === false` and `level === 100` deletes it so a fresh navigation in an inactive tab is never modified.

## In-Place `crossOrigin` Reload (`content.js`)

`needsCorsReload(player)` returns `true` for a connected, eligible, unrouted cross-origin element (`url.protocol !== 'data:' && url.origin !== location.origin`) whose `crossOrigin === null` and whose current `currentSrc` has not already been attempted (`corsAttempted`, a `WeakMap<HTMLMediaElement, string>`).

- While the tab is inactive (`auto === false && level === 100`), `refreshPlayers()` counts `needsCorsReload(player)` elements as compatible without reloading them, even when a popup or sidebar is metering the tab. Those players are reported as `unroutedCors` instead, so opening the meter can never call `enableCors()` or `player.load()` at unity.
- Once active (`auto || level !== 100`), `enableCors(player)` records `currentSrc` in `corsAttempted`, snapshots `currentTime`, `playbackRate`, playing state, `currentSrc`, and the `preload` attribute, and adds the player to `reloading`. If `preload === 'none'`, it temporarily sets `preload = 'metadata'` so `player.load()` can reach `loadedmetadata`. `refreshPlayers()` keeps counting reloading players as active but does not route or re-reload them.
- It sets `player.crossOrigin = 'use-credentials'`, calls `player.load()`, and listens for `loadedmetadata` plus capture-phase `error` (source child errors do not bubble).
- `restorePlayback()` is shared by the CORS reload and the `error` rollback. It aborts if the element disconnects or `currentSrc` changes, re-applies `playbackRate`, and listens across `loadedmetadata`, `durationchange`, `loadeddata`, `canplay`, and `progress` for a seekable range covering the saved position. `canplay` makes a final clamped seek attempt; streams with a non-finite `duration` are treated as live and are not seeked.
- A seek settles on `seeked` or when the position is within one second of the target; a short `canplay`/`playing` fallback prevents an unseekable reload from hanging. Only then is playback state applied: `player.play()` when previously playing, otherwise an explicit `player.pause()` so `<video autoplay>` cannot resume it. At that point `reloading` is cleared and status refreshed so the restored player can be routed immediately.
- On the first `canplay`/`playing` after seeking, if the target is past one second and a site script has reset `currentTime` below one second, the saved position is re-applied once. A short retry window then removes temporary listeners and restores the original `preload` attribute.
- On `error`: marks `unavailable.add(player)`, removes the `crossorigin` attribute, reloads, and reuses `restorePlayback()` so native playback resumes at the saved position without another CORS attempt.

## Player Discovery and Lazy Activation

- `players` (`Set`), `watchedRoots` (`WeakSet`), `routed` (`WeakSet`), `unavailable` (`WeakSet`), `encrypted` (`WeakSet`), `corsAttempted` (`WeakMap`), and `reloading` (`WeakSet`) track frame-local state.
- Nothing is observed on idle tabs (`auto === false && level === 100`) until `applyState` receives an active state, `query-status` arrives from the popup/sidebar, or a `meter` port connects. A port connection watches/rescans the root and forces a status report so existing players are discovered immediately.
- `watchRoot(root)` attaches capture-phase listeners for `playing`, `loadeddata`, `pause`, `ended`, `emptied`, and `encrypted`, starts `MutationObserver` (`{ childList: true, subtree: true }`), and runs `findPlayers(root)`.
- `findPlayers(root)` traverses `root.querySelectorAll('*')`, records `HTMLMediaElement` instances, and recursively watches open `element.shadowRoot` trees.

## Web Audio Graph, Loudness Normalization, and Limiting

- `canRoute(player)` allows elements with no `mediaKeys`, not in `encrypted`/`unavailable`, empty `sinkId`, and either `srcObject instanceof MediaStream` or a `currentSrc` that is `data:`, same-origin (including same-origin `blob:` MSE URLs), or `crossOrigin !== null`.
- `startAudio()` lazily creates one `AudioContext` per frame with a pre-gain `AnalyserNode` (`inputAnalyser`, `fftSize = 2048`), a manual `GainNode`, a post-gain loudness `GainNode` (`normalizer`), a `DynamicsCompressorNode` limiter, and an output `AnalyserNode` (`outputAnalyser`, `fftSize = 2048`). The graph is `createMediaElementSource → inputAnalyser → gain → normalizer → limiter → outputAnalyser → audioContext.destination`, with one compressor and exactly two analysers.
- The built-in limiter is a clean peak guard: `threshold = -2 dB`, `knee = 0`, `ratio = 20`, `attack = 3 ms`, `release = 100 ms`, so boosted transients are caught after both gain stages.
- `resumeAudio()` resumes a suspended `AudioContext` while `auto || level !== 100 || meterPorts.size > 0`, both on `startAudio()` and on any trusted capture-phase `pointerup` or non-repeat `keydown` in the frame.
- `route(player)` checks `player.mozAudioCaptured` first (Firefox can otherwise allow a duplicate silent source node), then connects `audioContext.createMediaElementSource(player).connect(inputAnalyser)` and records `routed.add(player)` or `unavailable.add(player)` on failure.
- Routing and lazy `AudioContext` creation are enabled by `active || metering`, where `metering` means at least one popup/sidebar `meter` port is connected. Players are only routed once `audioContext.state === 'running'`; a frame whose only playing media is cross-origin and non-CORS never creates a context or reports `suspended` at manual `100%`.
- `applyState(level, auto)` validates both values, starts observation and routing when either is active, and reports `suspended` while active with a non-running context. Manual `0%` sets `gain.gain.setValueAtTime(0, now)` and resets `normalizer.gain` to `1` for strict silence. Manual `100%` ramps both gain stages to `1` and stops the loudness timer for transparent unity passthrough. Other manual levels ramp `gain` to `level / 100` in `0.01 s` and clamp `normalizer` immediately so `gain * normalizer` stays at or below `6.0×`.
- Auto mode keeps `gain` at `1.0` and drives only `normalizer` toward `-16 dBFS` across `[0.25, 6.0]`. Entering Auto hands over the current effective gain (`previousLevel / 100 * normalizerGain`, clamped to `[0.25, 6.0]`); leaving Auto divides that effective gain back across the new manual gain when the normalizer window allows it. Neither handoff reloads a player.
- The shared loudness controller samples `inputAnalyser.getFloatTimeDomainData()` before the manual gain, so it stays feedforward and cannot fight the limiter. Updates are gated below `-45 dBFS` pre-gain, so quiet pauses and boosted background hiss never pump gain upward.
- Manual normalization targets `clamp(-16 + 0.5 * gainDb, -36, -6)` dBFS, where `gainDb = 20 * log10(level / 100)`. Scaling the target with the slider keeps higher manual levels louder, while a bounded normalizer window (`0.25×` attenuation to `2.5×` lift, further capped by `6.0× / manualGain`) strongly reduces quiet-vs-loud swings.
- Both modes use a `±1.5 dB` deadband, a fast `0.1 s` attack when the signal is above target, a slow `0.9 s` release when it is below target, and `normalizer.gain.setTargetAtTime(...)` for smooth transitions.
- The 75 ms loudness interval runs only while `auto || (level !== 100 && level !== 0)`, the context is running, and at least one routed player is playing. Opening the meter at manual `100%` or `0%` does not start it.

## Output Metering

- With at least one `meter` port open, a 35 ms interval reads `outputAnalyser.getFloatTimeDomainData()` into one reused `Float32Array` per frame, computes `peak = max(abs(sample))`, and broadcasts `{ peak }` to every connected port. Values are deliberately unclamped so `peak >= 1.0` still identifies `0 dBFS` clipping.
- The interval runs only while ports exist, the context is running, and a routed player is playing. Pausing, ending, or suspending posts one final `{ peak: 0 }` if the last report was not already silent, then clears the interval. Repeated zero samples are suppressed.
- When the last port disconnects, the interval is cleared immediately. Ports are tracked in a frame-local `meterPorts` set so multiple popup/sidebar surfaces can share one sampler.
- `refreshPlayers()` reports `metered` (playing routed players with a running context) and `unroutedCors` alongside the existing `playing`, `compatible`, `restrictedAfterRouting`, and `suspended` counts; these fields also participate in status deduplication.

## Remaining Browser Limitations

- **DRM / EME streams** (`player.mediaKeys` or `encrypted` event) cannot be accessed by Web Audio.
- **Closed shadow roots** (`element.shadowRoot === null`) are invisible to content scripts.
- **Players already routed through Web Audio** are skipped (`mozAudioCaptured` or `createMediaElementSource` error).
- **Cross-origin non-CORS media at manual `100%`:** It stays on native playback with no `crossOrigin` reload, so it cannot be routed for live metering; the popup shows `Adjust volume to meter cross-origin audio.` Boosting the tab or enabling Auto performs the usual CORS reload and restore.
- **Pre-install cached media:** If a tab loaded cross-origin media before the extension was active (so `Vary: Origin` was not cached), the initial `enableCors` reload can hit a stale non-CORS cache entry and fall back to native playback; reloading the page fixes it.
- **Irreversible routing:** Once connected to `AudioContext`, an element stays routed until page reload. If a player reuses a routed element for a restricted source, `restrictedAfterRouting` instructs the user to reload.
