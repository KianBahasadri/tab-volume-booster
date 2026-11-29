(() => {
  'use strict';

  const normalLevel = 100;
  const maxLevel = 600;
  const autoTargetDb = -16;
  const autoNoiseFloorDb = -45;
  const autoDeadbandDb = 1.5;
  const autoMinGain = 0.25;
  const autoMaxGain = maxLevel / normalLevel;
  const autoAttackSeconds = 0.1;
  const autoReleaseSeconds = 0.9;
  const autoSampleMs = 75;
  const mediaEvents = ['playing', 'loadeddata', 'pause', 'ended', 'emptied', 'encrypted'];
  const players = new Set();
  const watchedRoots = new WeakSet();
  const routed = new WeakSet();
  const unavailable = new WeakSet();
  const encrypted = new WeakSet();
  const corsAttempted = new WeakMap();
  const reloading = new WeakSet();

  let level = normalLevel;
  let auto = false;
  let audioContext;
  let inputAnalyser;
  let autoSamples;
  let gain;
  let limiter;
  let autoGain = 1;
  let autoTimer = 0;
  let lastStatusKey = '';

  function canRoute(player) {
    if (player.mediaKeys || encrypted.has(player) || player.sinkId || unavailable.has(player)) {
      return false;
    }

    if (player.srcObject instanceof MediaStream) return true;
    if (!player.currentSrc) return false;

    try {
      const url = new URL(player.currentSrc);
      return url.protocol === 'data:' || url.origin === location.origin || player.crossOrigin !== null;
    } catch {
      return false;
    }
  }

  function needsCorsReload(player) {
    if (
      player.mediaKeys ||
      encrypted.has(player) ||
      player.sinkId ||
      unavailable.has(player) ||
      routed.has(player) ||
      player.crossOrigin !== null ||
      player.srcObject instanceof MediaStream ||
      !player.currentSrc ||
      corsAttempted.get(player) === player.currentSrc
    ) {
      return false;
    }

    try {
      const url = new URL(player.currentSrc);
      return url.protocol !== 'data:' && url.origin !== location.origin;
    } catch {
      return false;
    }
  }

  function enableCors(player) {
    reloading.add(player);
    corsAttempted.set(player, player.currentSrc);
    const savedTime = player.currentTime;
    const savedRate = player.playbackRate;
    const wasPlaying = !player.paused && !player.ended;
    const originalSrc = player.currentSrc;
    const originalPreload = player.getAttribute('preload');
    const restoreEvents = ['loadedmetadata', 'durationchange', 'loadeddata', 'canplay', 'progress', 'seeked', 'playing'];

    function stopLoadListeners() {
      player.removeEventListener('loadedmetadata', onLoaded);
      player.removeEventListener('error', onError, true);
    }

    function restorePlayback() {
      let targetTime = null;
      let seekApplied = false;
      let seekSettled = false;
      let stateApplied = false;
      let retried = false;
      let safetyTimer = 0;
      let finishTimer = 0;
      let finished = false;
      let reloadingCleared = false;

      function clearReloading() {
        if (reloadingCleared) return;
        reloadingCleared = true;
        reloading.delete(player);
        refreshPlayers();
      }

      function cleanup() {
        if (finished) return;
        finished = true;
        for (const type of restoreEvents) player.removeEventListener(type, onRestore);
        clearTimeout(safetyTimer);
        clearTimeout(finishTimer);
        if (originalPreload === null) player.removeAttribute('preload');
        else player.setAttribute('preload', originalPreload);
        clearReloading();
      }

      function isStale() {
        if (!player.isConnected) return true;
        return player.currentSrc !== originalSrc;
      }

      function resolveTarget(clamp) {
        if (!Number.isFinite(savedTime) || savedTime <= 0) return 0;
        if (!Number.isFinite(player.duration)) return 0;

        const ranges = player.seekable;
        for (let i = 0; i < ranges.length; i += 1) {
          if (savedTime >= ranges.start(i) && savedTime <= ranges.end(i)) return savedTime;
        }
        if (!clamp) return null;
        if (!ranges.length) return savedTime;
        return Math.min(Math.max(savedTime, ranges.start(0)), ranges.end(ranges.length - 1));
      }

      function applyPlaybackState() {
        if (stateApplied) return;
        stateApplied = true;
        player.playbackRate = savedRate;
        if (wasPlaying) player.play().catch(() => {});
        else player.pause();
        // The seek has settled, so the reloaded player can be routed while the short retry window stays open.
        clearReloading();
        clearTimeout(finishTimer);
        finishTimer = setTimeout(cleanup, 1000);
      }

      function attemptSeek() {
        seekApplied = true;
        try {
          player.currentTime = targetTime;
        } catch {
          // Ignore seek errors on live or unseekable streams.
          seekSettled = true;
          applyPlaybackState();
          return;
        }
        if (Math.abs(player.currentTime - targetTime) < 1) {
          seekSettled = true;
          applyPlaybackState();
        }
      }

      function scheduleSettleFallback() {
        clearTimeout(safetyTimer);
        safetyTimer = setTimeout(() => {
          if (isStale()) {
            cleanup();
            return;
          }
          seekSettled = true;
          applyPlaybackState();
        }, 750);
      }

      function onRestore(event) {
        if (isStale()) {
          cleanup();
          return;
        }

        player.playbackRate = savedRate;

        if (
          !retried &&
          seekApplied &&
          targetTime > 1 &&
          player.currentTime < 1 &&
          (event.type === 'canplay' || event.type === 'playing')
        ) {
          retried = true;
          seekApplied = false;
          seekSettled = false;
          stateApplied = false;
          clearTimeout(finishTimer);
        }

        if (targetTime === null) {
          const target = resolveTarget(event.type === 'canplay');
          if (target !== null) targetTime = target;
        }

        if (targetTime !== null && !seekSettled) {
          if (targetTime <= 0) {
            seekSettled = true;
            applyPlaybackState();
          } else if (event.type === 'seeked' || Math.abs(player.currentTime - targetTime) < 1) {
            seekSettled = true;
            applyPlaybackState();
          } else {
            if (!seekApplied || event.type === 'canplay') attemptSeek();
            if (!seekSettled && (event.type === 'canplay' || event.type === 'playing')) {
              scheduleSettleFallback();
            }
          }
        }
      }

      for (const type of restoreEvents) player.addEventListener(type, onRestore);
      if (player.readyState >= HTMLMediaElement.HAVE_METADATA) onRestore({ type: 'loadedmetadata' });
    }

    function onLoaded() {
      stopLoadListeners();
      restorePlayback();
    }

    function onError() {
      stopLoadListeners();
      unavailable.add(player);
      player.removeAttribute('crossorigin');
      player.load();
      restorePlayback();
      refreshPlayers();
    }

    if (player.preload === 'none') player.preload = 'metadata';
    player.addEventListener('loadedmetadata', onLoaded);
    player.addEventListener('error', onError, true);
    player.crossOrigin = 'use-credentials';
    player.load();
  }

  function route(player) {
    // Firefox can allow another source node on a player already routed through Web Audio.
    if (player.mozAudioCaptured) {
      unavailable.add(player);
      return;
    }

    try {
      audioContext.createMediaElementSource(player).connect(inputAnalyser);
      routed.add(player);
    } catch {
      // Encrypted media and players with an existing source node can reject the connection.
      unavailable.add(player);
    }
  }

  function startAudio() {
    audioContext = new AudioContext();
    inputAnalyser = audioContext.createAnalyser();
    inputAnalyser.fftSize = 2048;
    autoSamples = new Float32Array(inputAnalyser.fftSize);

    gain = audioContext.createGain();
    gain.gain.value = auto ? autoGain : level / normalLevel;

    limiter = audioContext.createDynamicsCompressor();
    limiter.threshold.value = -2;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.1;

    inputAnalyser.connect(gain);
    gain.connect(limiter);
    limiter.connect(audioContext.destination);
    audioContext.addEventListener('statechange', () => refreshPlayers());
    resumeAudio();
  }

  function resumeAudio() {
    if ((auto || level !== normalLevel) && audioContext?.state === 'suspended') {
      audioContext.resume().catch(() => refreshPlayers());
    }
  }

  function applyManualGain() {
    if (!gain) return;
    const now = audioContext.currentTime;
    const value = level / normalLevel;
    gain.gain.cancelScheduledValues(now);
    if (value === 0) gain.gain.setValueAtTime(0, now);
    else gain.gain.setTargetAtTime(value, now, 0.01);
  }

  function engageAutoGain() {
    if (!gain) return;
    autoGain = Math.min(autoMaxGain, Math.max(autoMinGain, gain.gain.value));
    const now = audioContext.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setTargetAtTime(autoGain, now, 0.01);
  }

  function hasPlayingRoutedPlayer() {
    for (const player of players) {
      if (!routed.has(player)) continue;
      if (player.paused || player.ended) continue;
      if (player.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) continue;
      return true;
    }
    return false;
  }

  function sampleAutoGain() {
    if (
      !auto ||
      !inputAnalyser ||
      audioContext?.state !== 'running' ||
      !hasPlayingRoutedPlayer()
    ) {
      syncAutoTimer();
      return;
    }

    inputAnalyser.getFloatTimeDomainData(autoSamples);
    let sum = 0;
    for (const sample of autoSamples) sum += sample * sample;
    const rms = Math.sqrt(sum / autoSamples.length);
    const rmsDb = 20 * Math.log10(rms);
    if (!Number.isFinite(rmsDb) || rmsDb < autoNoiseFloorDb) return;

    const errorDb = autoTargetDb - (rmsDb + 20 * Math.log10(autoGain));
    if (Math.abs(errorDb) <= autoDeadbandDb) return;

    const desired = Math.min(
      autoMaxGain,
      Math.max(autoMinGain, autoGain * 10 ** (errorDb / 20)),
    );
    if (desired === autoGain) return;

    const timeConstant = desired < autoGain ? autoAttackSeconds : autoReleaseSeconds;
    autoGain = desired;
    const now = audioContext.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setTargetAtTime(desired, now, timeConstant);
  }

  function syncAutoTimer() {
    const shouldRun = auto && audioContext?.state === 'running' && hasPlayingRoutedPlayer();
    if (shouldRun && !autoTimer) {
      autoTimer = setInterval(sampleAutoGain, autoSampleMs);
    } else if (!shouldRun && autoTimer) {
      clearInterval(autoTimer);
      autoTimer = 0;
    }
  }

  function refreshPlayers(forceReport = false) {
    const active = auto || level !== normalLevel;
    let playing = 0;
    let compatible = 0;
    let restrictedAfterRouting = false;

    for (const player of players) {
      if (!player.isConnected) {
        players.delete(player);
        continue;
      }
      if (reloading.has(player)) {
        playing += 1;
        compatible += 1;
        continue;
      }
      if (player.paused || player.ended || player.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        continue;
      }

      playing += 1;
      if (needsCorsReload(player)) {
        if (active) enableCors(player);
        compatible += 1;
        continue;
      }
      if (!canRoute(player)) {
        restrictedAfterRouting ||= routed.has(player);
        continue;
      }
      if (active && !routed.has(player)) {
        if (!audioContext) startAudio();
        if (audioContext.state === 'running') route(player);
      }
      if (!unavailable.has(player)) compatible += 1;
    }

    syncAutoTimer();

    const suspended = compatible > 0 && active && audioContext?.state !== 'running';
    const statusKey = `${playing}:${compatible}:${restrictedAfterRouting}:${suspended}`;
    if (!forceReport && statusKey === lastStatusKey) return;
    lastStatusKey = statusKey;

    if (forceReport || watchedRoots.has(document)) {
      browser.runtime
        .sendMessage({
          type: 'frame-status',
          playing,
          compatible,
          restrictedAfterRouting,
          suspended,
        })
        .catch(() => {});
    }
  }

  function onMediaEvent(event) {
    const player = event.target;
    if (!(player instanceof HTMLMediaElement)) return;

    if (event.type === 'encrypted') encrypted.add(player);
    if (event.type === 'emptied') encrypted.delete(player);
    players.add(player);
    refreshPlayers();
  }

  function watchRoot(root) {
    watchedRoots.add(root);
    for (const type of mediaEvents) root.addEventListener(type, onMediaEvent, true);
    documentObserver.observe(root, { childList: true, subtree: true });
    findPlayers(root);
  }

  function findPlayers(root) {
    function inspect(element) {
      if (element instanceof HTMLMediaElement) players.add(element);
      const shadow = element.shadowRoot;
      if (shadow && !watchedRoots.has(shadow)) watchRoot(shadow);
    }

    if (root instanceof Element) inspect(root);
    for (const element of root.querySelectorAll('*')) inspect(element);
  }

  const documentObserver = new MutationObserver((changes) => {
    let elementsChanged = false;
    for (const change of changes) {
      for (const node of change.addedNodes) {
        if (node instanceof Element && node.isConnected) {
          findPlayers(node);
          elementsChanged = true;
        }
      }
      if (change.removedNodes.length && players.size) elementsChanged = true;
    }
    if (elementsChanged) refreshPlayers();
  });

  function applyState(value, autoValue) {
    if (!Number.isInteger(value) || value < 0 || value > maxLevel) return;
    if (typeof autoValue !== 'boolean') return;
    if (level === value && auto === autoValue) return;

    const wasAuto = auto;
    level = value;
    auto = autoValue;

    if ((auto || level !== normalLevel) && !watchedRoots.has(document)) watchRoot(document);

    if (auto) {
      if (!wasAuto) engageAutoGain();
    } else {
      if (autoTimer) {
        clearInterval(autoTimer);
        autoTimer = 0;
      }
      autoGain = Math.min(autoMaxGain, Math.max(autoMinGain, level / normalLevel));
      applyManualGain();
    }

    resumeAudio();
    refreshPlayers(true);
  }

  browser.runtime.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object') return;

    if (message.type === 'state-changed') {
      applyState(message.level, message.auto);
      return;
    }

    if (message.type === 'query-status') {
      if (!watchedRoots.has(document)) watchRoot(document);
      else findPlayers(document);
      refreshPlayers(true);
      return Promise.resolve({ ok: true });
    }
  });

  window.addEventListener('pointerup', (event) => {
    if (event.isTrusted) resumeAudio();
  }, true);

  window.addEventListener('keydown', (event) => {
    if (event.isTrusted && !event.repeat) resumeAudio();
  }, true);

  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      browser.runtime
        .sendMessage({ type: 'get-level' })
        .then((response) => {
          if (response) applyState(response.level, response.auto);
        })
        .catch(() => {});
    }
  });

  browser.runtime
    .sendMessage({ type: 'get-level' })
    .then((response) => {
      if (response) applyState(response.level, response.auto);
    })
    .catch(() => {});
})();
