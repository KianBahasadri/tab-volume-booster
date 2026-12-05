(() => {
  'use strict';

  const normalLevel = 100;
  const maxLevel = 600;
  const noiseFloorDb = -45;
  const noiseFloor = 10 ** (noiseFloorDb / 20);
  const autoSampleMs = 25;
  const autoPeakHoldSeconds = 1.5;
  const autoReleaseDbPerSecond = 4;
  const autoDeadbandDb = 0.5;
  const autoAttackSeconds = 0.015;
  const autoReleaseSeconds = 0.2;
  const autoSnapRms = 0.72;
  const autoImmediateSnapRms = 2.4;
  const autoOvershootSmoothing = 0.16;
  const autoMaxCrest = 1.55;
  const autoTargetPeak = 0.92;
  const autoMinGain = 0.25;
  const autoMaxGain = 20;
  const normalizeDeadbandDb = 0.8;
  const normalizeDbAlpha = 0.08;
  const normalizeAttackSeconds = 0.015;
  const normalizeReleaseSeconds = 0.5;
  const manualNormalizeTargetDb = -18.5;
  const autoNormalizeTargetDb = -8.5;
  const manualNormalizeMinGain = 0.2;
  const manualNormalizeMaxGain = 14;
  const autoNormalizeMinGain = 0.2;
  const autoNormalizeMaxGain = 24;
  const autoMakeupGain = 1.85;
  const maxSoftClipDrive = 1.25;
  const maxSoftClipKnee = 0.78;
  const maxSoftClipCeiling = 0.97;
  const meterSampleMs = 35;
  const mediaEvents = ['playing', 'loadeddata', 'pause', 'ended', 'emptied', 'encrypted'];
  const tracked = new WeakSet();
  const playerRefs = new Set();
  const playerCleanup = new FinalizationRegistry((ref) => playerRefs.delete(ref));
  const meterPorts = new Set();
  const watchedRoots = new WeakSet();
  const routed = new WeakSet();
  const unavailable = new WeakSet();
  const encrypted = new WeakSet();
  const corsAttempted = new WeakMap();
  const reloading = new WeakSet();

  let level = normalLevel;
  let auto = false;
  let normalize = false;
  let audioContext;
  let inputAnalyser;
  let loudnessSamples;
  let normalizer;
  let compressor;
  let gain;
  let limiter;
  let shaper;
  let outputAnalyser;
  let meterSamples;
  let normalizerGain = 1;
  let normLevelDb = null;
  let trackedPeak = 0;
  let trackedPeakAt = 0;
  let lastAutoSampleAt = 0;
  let hotFrames = 0;
  let autoInitialized = false;
  let loudnessTimer = 0;
  let meterTimer = 0;
  let meterSettled = true;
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
    const wasConnected = player.isConnected;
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
        if (wasConnected && !player.isConnected) return true;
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
    loudnessSamples = new Float32Array(inputAnalyser.fftSize);

    normalizer = audioContext.createGain();
    normalizer.gain.value = 1;
    normalizerGain = 1;

    compressor = audioContext.createDynamicsCompressor();
    gain = audioContext.createGain();
    gain.gain.value = gainTarget();

    limiter = audioContext.createDynamicsCompressor();
    limiter.threshold.value = -2.5;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0;
    limiter.release.value = 0.04;

    shaper = audioContext.createWaveShaper();
    shaper.oversample = '2x';
    applyDynamics();

    outputAnalyser = audioContext.createAnalyser();
    outputAnalyser.fftSize = 2048;
    meterSamples = new Float32Array(outputAnalyser.fftSize);

    inputAnalyser.connect(normalizer);
    normalizer.connect(compressor);
    compressor.connect(gain);
    gain.connect(limiter);
    limiter.connect(shaper);
    shaper.connect(outputAnalyser);
    outputAnalyser.connect(audioContext.destination);
    audioContext.addEventListener('statechange', () => refreshPlayers());
    if (auto && !normalize) resetAutoTracker();
    resumeAudio();
  }

  function resumeAudio() {
    if (
      (auto || normalize || level !== normalLevel || meterPorts.size > 0) &&
      audioContext?.state === 'suspended'
    ) {
      audioContext.resume().catch(() => refreshPlayers());
    }
  }

  function gainTarget() {
    if (auto) return normalize ? autoMakeupGain : 1;
    return level / normalLevel;
  }

  function buildSoftClipCurve(drive, knee, ceiling) {
    const size = 2048;
    const curve = new Float32Array(size);
    const headroom = ceiling - knee;
    for (let i = 0; i < size; i += 1) {
      const x = ((i * 2) / (size - 1) - 1) * drive;
      const ax = Math.abs(x);
      if (ax <= knee) {
        curve[i] = x;
      } else {
        curve[i] = Math.sign(x) * (knee + headroom * Math.tanh((ax - knee) / headroom));
      }
    }
    return curve;
  }

  let softClipCurve;

  function applyDynamics() {
    if (compressor) {
      const heavy = auto && normalize;
      compressor.threshold.value = normalize ? (heavy ? -14 : -12) : 0;
      compressor.knee.value = normalize ? 8 : 0;
      compressor.ratio.value = normalize ? (heavy ? 5 : 4) : 1;
      compressor.attack.value = normalize ? (heavy ? 0.003 : 0.005) : 0.003;
      compressor.release.value = normalize ? (heavy ? 0.12 : 0.16) : 0.1;
    }
    if (limiter) {
      limiter.threshold.value = auto && normalize ? -0.5 : -2.5;
    }
    if (shaper) {
      if (auto && normalize) {
        softClipCurve ??= buildSoftClipCurve(
          maxSoftClipDrive,
          maxSoftClipKnee,
          maxSoftClipCeiling,
        );
        shaper.curve = softClipCurve;
      } else {
        shaper.curve = null;
      }
    }
  }

  function resetAutoTracker() {
    autoInitialized = false;
    trackedPeak = 0;
    trackedPeakAt = 0;
    lastAutoSampleAt = 0;
    hotFrames = 0;
    normLevelDb = null;
  }

  function applyMode(wasAuto, wasNormalize) {
    applyDynamics();
    if (!gain || !normalizer) return;

    if (auto && !normalize && (!wasAuto || wasNormalize)) resetAutoTracker();
    else if (normalize && (!wasNormalize || wasAuto !== auto)) normLevelDb = null;

    const now = audioContext.currentTime;
    const target = gainTarget();
    gain.gain.cancelScheduledValues(now);
    if (target === 0) gain.gain.setValueAtTime(0, now);
    else gain.gain.setTargetAtTime(target, now, 0.01);

    if (!auto && !normalize) {
      normalizerGain = 1;
      normalizer.gain.cancelScheduledValues(now);
      normalizer.gain.setTargetAtTime(1, now, 0.01);
    } else if (!auto && normalize && level === 0) {
      normalizerGain = 1;
      normalizer.gain.cancelScheduledValues(now);
      normalizer.gain.setValueAtTime(1, now);
    }
  }

  function hasPlayingRoutedPlayer() {
    for (const ref of playerRefs) {
      const player = ref.deref();
      if (!player) {
        playerRefs.delete(ref);
        continue;
      }
      if (!routed.has(player)) continue;
      if (player.paused || player.ended) continue;
      if (player.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) continue;
      return true;
    }
    return false;
  }

  function loudnessEnabled() {
    if (auto) return true;
    return normalize && level !== 0;
  }

  function sampleAutoPeak(inputPeak, inputRms) {
    const now = audioContext.currentTime;
    if (inputPeak < noiseFloor) {
      lastAutoSampleAt = now;
      return;
    }

    const effectivePeak = Math.min(inputPeak, inputRms * autoMaxCrest);
    const predictedRms = inputRms * normalizerGain;
    hotFrames = predictedRms > autoSnapRms ? hotFrames + 1 : 0;

    if (!autoInitialized) {
      autoInitialized = true;
      trackedPeak = effectivePeak;
      trackedPeakAt = now;
      lastAutoSampleAt = now;
    } else {
      const elapsed = Math.max(0, now - lastAutoSampleAt);
      if (effectivePeak > trackedPeak) {
        if (predictedRms > autoImmediateSnapRms || hotFrames >= 2) {
          trackedPeak = effectivePeak;
        } else {
          trackedPeak += (effectivePeak - trackedPeak) * autoOvershootSmoothing;
        }
        trackedPeakAt = now;
      } else if (now - trackedPeakAt >= autoPeakHoldSeconds) {
        // Hold peaks briefly, then release smoothly so quiet passages recover without pumping.
        const release = 10 ** (-(autoReleaseDbPerSecond * elapsed) / 20);
        trackedPeak = Math.max(effectivePeak, trackedPeak * release);
      }
      lastAutoSampleAt = now;
    }

    const desired = Math.min(autoMaxGain, Math.max(autoMinGain, autoTargetPeak / trackedPeak));
    const errorDb = 20 * Math.log10(desired / normalizerGain);
    if (Math.abs(errorDb) <= autoDeadbandDb) return;

    const timeConstant =
      desired < normalizerGain ? autoAttackSeconds : autoReleaseSeconds;
    normalizerGain = desired;
    normalizer.gain.cancelScheduledValues(now);
    normalizer.gain.setTargetAtTime(desired, now, timeConstant);
  }

  function sampleNormalizeRms(rms) {
    const instDb = 20 * Math.log10(rms);
    if (!Number.isFinite(instDb) || instDb < noiseFloorDb) return;

    const targetDb = auto ? autoNormalizeTargetDb : manualNormalizeTargetDb;
    const instErrorDb = targetDb - (instDb + 20 * Math.log10(normalizerGain));
    if (normLevelDb === null || instErrorDb < -6) {
      normLevelDb = instDb;
    } else {
      normLevelDb += (instDb - normLevelDb) * normalizeDbAlpha;
    }

    const errorDb = targetDb - (normLevelDb + 20 * Math.log10(normalizerGain));
    if (Math.abs(errorDb) <= normalizeDeadbandDb) return;

    const minGain = auto ? autoNormalizeMinGain : manualNormalizeMinGain;
    const maxGain = auto ? autoNormalizeMaxGain : manualNormalizeMaxGain;
    const desired = Math.min(maxGain, Math.max(minGain, normalizerGain * 10 ** (errorDb / 20)));
    if (desired === normalizerGain) return;

    const timeConstant =
      desired < normalizerGain ? normalizeAttackSeconds : normalizeReleaseSeconds;
    normalizerGain = desired;
    const now = audioContext.currentTime;
    normalizer.gain.cancelScheduledValues(now);
    normalizer.gain.setTargetAtTime(desired, now, timeConstant);
  }

  function sampleLoudness() {
    if (
      !loudnessEnabled() ||
      !inputAnalyser ||
      audioContext?.state !== 'running' ||
      !hasPlayingRoutedPlayer()
    ) {
      syncLoudnessTimer();
      return;
    }

    inputAnalyser.getFloatTimeDomainData(loudnessSamples);
    let inputPeak = 0;
    let sum = 0;
    for (const sample of loudnessSamples) {
      const value = Math.abs(sample);
      if (value > inputPeak) inputPeak = value;
      sum += sample * sample;
    }
    const inputRms = Math.sqrt(sum / loudnessSamples.length);
    if (auto && !normalize) {
      sampleAutoPeak(inputPeak, inputRms);
      return;
    }

    sampleNormalizeRms(inputRms);
  }

  function syncLoudnessTimer() {
    const shouldRun =
      loudnessEnabled() && audioContext?.state === 'running' && hasPlayingRoutedPlayer();
    if (shouldRun && !loudnessTimer) {
      if (auto && !normalize && autoInitialized) {
        // Do not count paused/suspended time as audible release time.
        const now = audioContext.currentTime;
        lastAutoSampleAt = now;
        trackedPeakAt = now;
      }
      loudnessTimer = setInterval(sampleLoudness, autoSampleMs);
    } else if (!shouldRun && loudnessTimer) {
      clearInterval(loudnessTimer);
      loudnessTimer = 0;
    }
  }

  function postMeter(peak) {
    for (const port of meterPorts) {
      try {
        port.postMessage({ peak });
      } catch {
        // A disconnecting port is removed by its onDisconnect listener.
      }
    }
  }

  function sampleMeter() {
    if (!outputAnalyser || !hasPlayingRoutedPlayer()) {
      syncMeterTimer();
      return;
    }

    outputAnalyser.getFloatTimeDomainData(meterSamples);
    let peak = 0;
    for (const sample of meterSamples) {
      const value = Math.abs(sample);
      if (value > peak) peak = value;
    }
    if (peak === 0 && meterSettled) return;
    meterSettled = peak === 0;
    postMeter(peak);
  }

  function syncMeterTimer() {
    const shouldRun =
      meterPorts.size > 0 &&
      audioContext?.state === 'running' &&
      hasPlayingRoutedPlayer();

    if (shouldRun) {
      if (!meterTimer) meterTimer = setInterval(sampleMeter, meterSampleMs);
      return;
    }

    if (meterTimer) {
      clearInterval(meterTimer);
      meterTimer = 0;
    }
    if (meterPorts.size > 0 && !meterSettled) {
      postMeter(0);
      meterSettled = true;
    }
  }

  function refreshPlayers(forceReport = false) {
    const active = auto || normalize || level !== normalLevel;
    const metering = meterPorts.size > 0;
    let playing = 0;
    let compatible = 0;
    let metered = 0;
    let unroutedCors = 0;
    let routablePlaying = 0;
    let restrictedAfterRouting = false;

    for (const ref of playerRefs) {
      const player = ref.deref();
      if (!player) {
        playerRefs.delete(ref);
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
        else unroutedCors += 1;
        compatible += 1;
        continue;
      }
      if (!canRoute(player)) {
        restrictedAfterRouting ||= routed.has(player);
        continue;
      }

      routablePlaying += 1;
      if ((active || metering) && !routed.has(player)) {
        if (!audioContext) startAudio();
        if (audioContext.state === 'running') route(player);
      }
      if (!unavailable.has(player)) compatible += 1;
      if (routed.has(player) && audioContext?.state === 'running') metered += 1;
    }

    syncLoudnessTimer();
    syncMeterTimer();

    const suspended =
      compatible > 0 &&
      (active || metering) &&
      (active || routablePlaying > 0) &&
      audioContext?.state !== 'running';
    const statusKey = `${playing}:${compatible}:${metered}:${unroutedCors}:${restrictedAfterRouting}:${suspended}`;
    if (!forceReport && statusKey === lastStatusKey) return;
    lastStatusKey = statusKey;

    if (forceReport || watchedRoots.has(document)) {
      browser.runtime
        .sendMessage({
          type: 'frame-status',
          playing,
          compatible,
          metered,
          unroutedCors,
          restrictedAfterRouting,
          suspended,
        })
        .catch(() => {});
    }
  }

  function trackPlayer(player) {
    if (tracked.has(player)) return;
    tracked.add(player);
    const ref = new WeakRef(player);
    playerRefs.add(ref);
    playerCleanup.register(player, ref);
    for (const type of mediaEvents) player.addEventListener(type, onMediaEvent);
  }

  function hookMediaPlay() {
    if (typeof exportFunction !== 'function') return;
    try {
      const pageProto = window.wrappedJSObject?.HTMLMediaElement?.prototype;
      const origPlay = pageProto?.play;
      if (typeof origPlay !== 'function') return;

      exportFunction(
        function play() {
          const isMedia = this instanceof HTMLMediaElement;
          if (isMedia) trackPlayer(this);
          const result = origPlay.call(this);
          if (isMedia && watchedRoots.has(document)) refreshPlayers();
          return result;
        },
        pageProto,
        { defineAs: 'play' }
      );
    } catch {
      // Ignore restricted or non-HTML frames where the prototype cannot be wrapped.
    }
  }

  function onMediaEvent(event) {
    const player = event.target;
    if (!(player instanceof HTMLMediaElement)) return;

    if (event.type === 'encrypted') encrypted.add(player);
    if (event.type === 'emptied') {
      encrypted.delete(player);
      resetAutoTracker();
    }
    trackPlayer(player);
    if (watchedRoots.has(document)) refreshPlayers();
  }

  function watchRoot(root) {
    watchedRoots.add(root);
    for (const type of mediaEvents) root.addEventListener(type, onMediaEvent, true);
    documentObserver.observe(root, { childList: true, subtree: true });
    findPlayers(root);
  }

  function findPlayers(root) {
    function inspect(element) {
      if (element instanceof HTMLMediaElement) trackPlayer(element);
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
      if (change.removedNodes.length && playerRefs.size) elementsChanged = true;
    }
    if (elementsChanged) refreshPlayers();
  });

  function applyState(value, autoValue, normalizeValue) {
    if (!Number.isInteger(value) || value < 0 || value > maxLevel) return;
    if (typeof autoValue !== 'boolean' || typeof normalizeValue !== 'boolean') return;
    if (level === value && auto === autoValue && normalize === normalizeValue) return;

    const wasAuto = auto;
    const wasNormalize = normalize;
    level = value;
    auto = autoValue;
    normalize = normalizeValue;

    if (
      (auto || normalize || level !== normalLevel) &&
      !watchedRoots.has(document)
    ) {
      watchRoot(document);
    }

    applyMode(wasAuto, wasNormalize);
    resumeAudio();
    refreshPlayers(true);
  }

  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== 'meter') return;

    meterPorts.add(port);
    meterSettled = true;
    if (!watchedRoots.has(document)) watchRoot(document);
    else findPlayers(document);
    refreshPlayers(true);
    syncMeterTimer();

    port.onDisconnect.addListener(() => {
      meterPorts.delete(port);
      if (meterPorts.size === 0) {
        if (meterTimer) {
          clearInterval(meterTimer);
          meterTimer = 0;
        }
        meterSettled = true;
      } else {
        syncMeterTimer();
      }
    });
  });

  browser.runtime.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object') return;

    if (message.type === 'state-changed') {
      applyState(message.level, message.auto, message.normalize);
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
          if (response) applyState(response.level, response.auto, response.normalize);
        })
        .catch(() => {});
    }
  });

  hookMediaPlay();

  browser.runtime
    .sendMessage({ type: 'get-level' })
    .then((response) => {
      if (response) applyState(response.level, response.auto, response.normalize);
    })
    .catch(() => {});
})();
