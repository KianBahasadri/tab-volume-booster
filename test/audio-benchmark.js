'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const reportOnly = process.argv.includes('--report');
const jsonOutput = process.argv.includes('--json');

// Empirical quality guardrails and efficacy thresholds enforced in CI.
// Updated as the DSP algorithms improve so regressions fail immediately.
const THRESHOLDS = {
  auto: {
    // Efficacy (perceived loudness & dynamic recovery)
    minQuietLectureLufs: -12.2,
    minNormalPodcastLufs: -12.2,
    minPlosivePodcastLufs: -14.5,
    minLoudMusicLufs: -8.8,
    minDynamicRecoveryLufs: -21.5,
    maxCrossSourceSpreadDb: 6.2,
    // Quality guardrails (anti-clipping, anti-distortion, anti-pumping, dynamic range)
    maxSteadyPeakDb: 0.0,
    maxClippedPct: 0.05,
    maxSineQuietThdPct: 0.5,
    maxSineLoudThdPct: 0.5,
    maxNoisyPauseDb: -34.0,
    maxBurstOvershootMs: 40,
    minDynamicRangeDb: 12.0,
  },
  auto_norm: {
    // Efficacy (maximum loud mode with warm soft-clipping + tight cross-source consistency)
    minQuietLectureLufs: -8.3,
    minNormalPodcastLufs: -9.2,
    minPlosivePodcastLufs: -8.5,
    minLoudMusicLufs: -6.8,
    minDynamicPostQuietLufs: -8.3,
    maxCrossSourceSpreadDb: 3.0,
    maxDynamicRangeDb: 4.5,
    // Quality guardrails (warm saturation allowed, zero digital clipping, clean pauses)
    maxSteadyPeakDb: -0.1,
    maxClippedPct: 0.0,
    maxSineQuietThdPct: 5.5,
    maxSineLoudThdPct: 5.5,
    maxNoisyPauseDb: -23.0,
    maxBurstOvershootMs: 10,
  },
  manual_norm_100: {
    // Efficacy (comfortable, consistent normalized loudness at 100%)
    minQuietLectureLufs: -15.5,
    minNormalPodcastLufs: -16.8,
    minPlosivePodcastLufs: -16.5,
    maxLoudMusicLufs: -13.0,
    maxCrossSourceSpreadDb: 2.5,
    maxDynamicRangeDb: 3.0,
    // Quality guardrails
    maxSteadyPeakDb: -0.2,
    maxClippedPct: 0.0,
    maxSineQuietThdPct: 0.2,
    maxSineLoudThdPct: 0.2,
    maxNoisyPauseDb: -39.0,
  },
};

function buildBrowserHarnessScript(contentSource) {
  const instrumentedContent = contentSource.replace(
    /\}\)\(\);\s*$/,
    () =>
      [
        'globalThis.__content = {',
        '  applyState, trackPlayer, sampleLoudness,',
        '  get audioContext() { return audioContext; },',
        '  get inputAnalyser() { return inputAnalyser; },',
        '  get outputAnalyser() { return outputAnalyser; },',
        '  get normalizer() { return normalizer; },',
        '  get compressor() { return compressor; },',
        '  get gain() { return gain; },',
        '  get limiter() { return limiter; },',
        '  get normalizerGain() { return normalizerGain; },',
        '};',
        '})();',
        '',
      ].join('\n'),
  );

  return `
const SAMPLE_RATE = 48000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function dbToLinear(db) {
  return 10 ** (db / 20);
}

function linearToDb(x) {
  return x > 1e-12 ? 20 * Math.log10(x) : -120;
}

function rmsOf(buf, start = 0, end = buf.length) {
  let sum = 0;
  const n = Math.max(1, end - start);
  for (let i = start; i < end; i++) {
    const s = buf[i];
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

function peakOf(buf, start = 0, end = buf.length) {
  let p = 0;
  for (let i = start; i < end; i++) {
    const a = Math.abs(buf[i]);
    if (a > p) p = a;
  }
  return p;
}

function scaleToRms(buf, targetDb, maskFn) {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < buf.length; i++) {
    if (!maskFn || maskFn(i / SAMPLE_RATE)) {
      sum += buf[i] * buf[i];
      count += 1;
    }
  }
  const current = Math.sqrt(sum / Math.max(1, count));
  const scale = current > 1e-12 ? dbToLinear(targetDb) / current : 0;
  for (let i = 0; i < buf.length; i++) buf[i] *= scale;
  return buf;
}

// Synthesize speech-like harmonic + formant voice with natural syllabic envelope and plosives.
function makeSpeechSignal(durationSec, targetRmsDb, seed, options = {}) {
  const rand = mulberry32(seed);
  const n = Math.floor(durationSec * SAMPLE_RATE);
  const out = new Float32Array(n);
  const pausePeriod = options.pausePeriod || 0;
  const pauseDuty = options.pauseDuty || 0.78;
  const roomNoiseDb = options.roomNoiseDb ?? -120;
  const plosiveStrength = options.plosiveStrength ?? 2.4;

  let phase1 = 0;
  let phase2 = 0;
  let phase3 = 0;
  let pink0 = 0, pink1 = 0, pink2 = 0;

  const isTalking = (t) => !pausePeriod || (t % pausePeriod) < pausePeriod * pauseDuty;

  // Deterministic syllable pulse timings
  const plosives = [];
  if (options.explicitPlosives) {
    for (const p of options.explicitPlosives) plosives.push(p);
  } else {
    for (let t = 0.25; t < durationSec - 0.1; t += 0.35 + rand() * 0.45) {
      if (isTalking(t)) plosives.push({ t, amp: plosiveStrength * (0.7 + rand() * 0.6) });
    }
  }

  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const talking = isTalking(t);
    // Smooth phrase fade (20 ms)
    let phraseEnv = talking ? 1 : 0;
    if (pausePeriod) {
      const mod = t % pausePeriod;
      const talkLen = pausePeriod * pauseDuty;
      if (mod < 0.02) phraseEnv = mod / 0.02;
      else if (mod > talkLen - 0.02 && mod < talkLen) phraseEnv = (talkLen - mod) / 0.02;
      else if (mod >= talkLen) phraseEnv = 0;
    }

    // Syllabic modulation (~3.6 Hz + 1.9 Hz)
    const syll = 0.35 + 0.65 * Math.pow(0.5 + 0.5 * Math.sin(2 * Math.PI * 3.6 * t + 0.7 * Math.sin(2 * Math.PI * 1.1 * t)), 1.6);
    const f0 = 145 + 30 * Math.sin(2 * Math.PI * 0.65 * t) + 12 * Math.sin(2 * Math.PI * 1.7 * t);
    phase1 += (2 * Math.PI * f0) / SAMPLE_RATE;
    phase2 += (2 * Math.PI * (f0 * 3.1)) / SAMPLE_RATE;
    phase3 += (2 * Math.PI * (f0 * 6.4)) / SAMPLE_RATE;

    // Harmonic speech spectrum + gentle breath noise
    const white = rand() * 2 - 1;
    const voice =
      0.55 * Math.sin(phase1) +
      0.35 * Math.sin(2 * phase1 + 0.4) +
      0.28 * Math.sin(phase2) +
      0.16 * Math.sin(phase3) +
      0.08 * white;

    out[i] = voice * syll * phraseEnv;
  }

  scaleToRms(out, targetRmsDb, isTalking);

  // Add brief plosive/consonant bursts (realistic high crest factor)
  const baseRms = dbToLinear(targetRmsDb);
  for (const p of plosives) {
    const startIdx = Math.floor(p.t * SAMPLE_RATE);
    const len = Math.floor((p.dur || 0.018) * SAMPLE_RATE);
    const peakAmp = p.absDb !== undefined ? dbToLinear(p.absDb) : baseRms * p.amp;
    const burst = new Float32Array(len);
    let maxVal = 0;
    for (let k = 0; k < len; k++) {
      const env = Math.sin((Math.PI * k) / len) * Math.exp((-3 * k) / len);
      const tone = Math.sin((2 * Math.PI * 320 * k) / SAMPLE_RATE) * 0.75 + (rand() * 2 - 1) * 0.25;
      burst[k] = env * tone;
      if (Math.abs(burst[k]) > maxVal) maxVal = Math.abs(burst[k]);
    }
    const norm = maxVal > 1e-9 ? peakAmp / maxVal : 0;
    for (let k = 0; k < len && startIdx + k < n; k++) {
      out[startIdx + k] += burst[k] * norm;
    }
  }

  // Add subtle pink-ish room tone if requested
  if (roomNoiseDb > -110) {
    const noiseBuf = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const w = rand() * 2 - 1;
      pink0 = 0.997 * pink0 + w * 0.029;
      pink1 = 0.985 * pink1 + w * 0.032;
      pink2 = 0.950 * pink2 + w * 0.048;
      noiseBuf[i] = pink0 + pink1 + pink2 + w * 0.02;
    }
    scaleToRms(noiseBuf, roomNoiseDb);
    for (let i = 0; i < n; i++) out[i] += noiseBuf[i];
  }

  return out;
}

function makeLoudMusic(durationSec, seed) {
  const rand = mulberry32(seed);
  const n = Math.floor(durationSec * SAMPLE_RATE);
  const out = new Float32Array(n);
  const freqs = [110, 164.8, 220, 329.6, 440, 659.2, 880, 1320, 2640];
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    let s = 0;
    for (let k = 0; k < freqs.length; k++) {
      s += (1 / (k + 1.2)) * Math.sin(2 * Math.PI * freqs[k] * t + k * 0.9);
    }
    // 120 BPM kick/snare pulse
    const beat = (t * 2) % 1;
    const kick = Math.exp(-beat * 28) * Math.sin(2 * Math.PI * (55 + 90 * Math.exp(-beat * 35)) * beat);
    s += 0.9 * kick + 0.05 * (rand() * 2 - 1);
    out[i] = s;
  }
  scaleToRms(out, -9.0);
  // Soft-clip peaks right around -0.5 dBFS like a mastered track
  const ceil = dbToLinear(-0.5);
  for (let i = 0; i < n; i++) {
    out[i] = ceil * Math.tanh(out[i] / ceil);
  }
  return out;
}

function makeDynamicMovie(seed) {
  // 0..3s quiet whisper (-34 dBFS), 3..5s loud burst (-6 dBFS), 5..10s quiet whisper (-34 dBFS)
  const quiet = makeSpeechSignal(10, -34, seed, { plosiveStrength: 2.0 });
  const burst = makeLoudMusic(2.0, seed + 17);
  scaleToRms(burst, -6.5);
  const ceil = dbToLinear(-1.0);
  for (let i = 0; i < burst.length; i++) {
    const t = i / SAMPLE_RATE;
    let env = 1;
    if (t < 0.02) env = t / 0.02;
    else if (t > 1.98) env = (2.0 - t) / 0.02;
    burst[i] = ceil * Math.tanh((burst[i] * env) / ceil);
  }
  const start = 3 * SAMPLE_RATE;
  for (let i = 0; i < burst.length; i++) quiet[start + i] = burst[i];
  return quiet;
}

function makeSine(durationSec, freq, rmsDb) {
  const n = Math.floor(durationSec * SAMPLE_RATE);
  const out = new Float32Array(n);
  const amp = dbToLinear(rmsDb) * Math.SQRT2;
  for (let i = 0; i < n; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freq * i) / SAMPLE_RATE);
  }
  return out;
}

// Exact ITU-R BS.1770-4 K-weighting at 48 kHz + gated integrated LUFS.
function applyBiquad(samples, b0, b1, b2, a1, a2) {
  const out = new Float32Array(samples.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x0 = samples[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    out[i] = y0;
    x2 = x1; x1 = x0;
    y2 = y1; y1 = y0;
  }
  return out;
}

function computeLufs(samples, startSec = 0, endSec = samples.length / SAMPLE_RATE) {
  const s0 = Math.max(0, Math.floor(startSec * SAMPLE_RATE));
  const s1 = Math.min(samples.length, Math.floor(endSec * SAMPLE_RATE));
  const slice = samples.subarray(s0, s1);
  // Stage 1: pre-filter high shelf (48 kHz BS.1770-4)
  const k1 = applyBiquad(
    slice,
    1.53512485958697, -2.69169618940638, 1.19839281085285,
    -1.69065929318241, 0.73248077421585,
  );
  // Stage 2: RLB high-pass (48 kHz BS.1770-4)
  const k2 = applyBiquad(
    k1,
    1.0, -2.0, 1.0,
    -1.99004745483398, 0.99007225036621,
  );
  const blockLen = Math.floor(0.4 * SAMPLE_RATE);
  const hop = Math.floor(0.1 * SAMPLE_RATE);
  const energies = [];
  for (let i = 0; i + blockLen <= k2.length; i += hop) {
    let sum = 0;
    for (let j = 0; j < blockLen; j++) {
      const v = k2[i + j];
      sum += v * v;
    }
    energies.push(sum / blockLen);
  }
  if (!energies.length) return -120;
  // Absolute gate at -70 LUFS
  const absKept = energies.filter((e) => -0.691 + 10 * Math.log10(Math.max(e, 1e-12)) > -70);
  if (!absKept.length) return -120;
  const absMean = absKept.reduce((a, b) => a + b, 0) / absKept.length;
  const relGate = -0.691 + 10 * Math.log10(Math.max(absMean, 1e-12)) - 10;
  const relKept = absKept.filter((e) => -0.691 + 10 * Math.log10(Math.max(e, 1e-12)) > relGate);
  if (!relKept.length) return -120;
  const finalMean = relKept.reduce((a, b) => a + b, 0) / relKept.length;
  return -0.691 + 10 * Math.log10(Math.max(finalMean, 1e-12));
}

// Exact harmonic distortion (THD %) via Goertzel/DFT on integer number of 1 kHz cycles.
function computeThdPct(samples, freq = 1000, startSec = 2.0, endSec = 3.8) {
  const s0 = Math.floor(startSec * SAMPLE_RATE);
  const s1 = Math.floor(endSec * SAMPLE_RATE);
  const n = s1 - s0;
  const magAt = (f) => {
    let re = 0, im = 0;
    const w = (2 * Math.PI * f) / SAMPLE_RATE;
    for (let i = 0; i < n; i++) {
      const v = samples[s0 + i];
      re += v * Math.cos(w * i);
      im += v * Math.sin(w * i);
    }
    return Math.hypot(re, im);
  };
  const h1 = magAt(freq);
  if (h1 < 1e-9) return 0;
  let harmSq = 0;
  for (let k = 2; k <= 10; k++) {
    const hk = magAt(freq * k);
    harmSq += hk * hk;
  }
  return (Math.sqrt(harmSq) / h1) * 100;
}

function buildFixtures() {
  return [
    {
      name: 'quiet_lecture',
      samples: makeSpeechSignal(8, -36, 101, { plosiveStrength: 2.2 }),
    },
    {
      name: 'normal_podcast',
      samples: makeSpeechSignal(8, -20, 202, { pausePeriod: 1.95, pauseDuty: 0.82, roomNoiseDb: -58, plosiveStrength: 2.6 }),
    },
    {
      name: 'plosive_podcast',
      samples: makeSpeechSignal(8, -28, 303, {
        explicitPlosives: [
          { t: 1.0, dur: 0.025, absDb: -2.0 },
          { t: 4.5, dur: 0.025, absDb: -2.0 },
        ],
      }),
    },
    {
      name: 'loud_music',
      samples: makeLoudMusic(6, 404),
    },
    {
      name: 'dynamic_movie',
      samples: makeDynamicMovie(505),
    },
    {
      name: 'noisy_speech',
      samples: makeSpeechSignal(8, -24, 606, { pausePeriod: 3.0, pauseDuty: 0.5, roomNoiseDb: -54, plosiveStrength: 2.2 }),
    },
    {
      name: 'sine_quiet',
      samples: makeSine(4, 1000, -26),
      isSine: true,
    },
    {
      name: 'sine_loud',
      samples: makeSine(4, 1000, -6),
      isSine: true,
    },
  ];
}

async function runSingle(fixture, mode) {
  const input = fixture.samples;
  const durationSec = input.length / SAMPLE_RATE;

  // Prepare an isolated execution environment for the real content.js
  const oac = new OfflineAudioContext(1, input.length, SAMPLE_RATE);
  const audioBuffer = oac.createBuffer(1, input.length, SAMPLE_RATE);
  audioBuffer.getChannelData(0).set(input);
  const bufferSource = oac.createBufferSource();
  bufferSource.buffer = audioBuffer;
  bufferSource.start(0);

  let simTime = 0;
  let scheduledCallback = null;
  let scheduledMs = 40;

  // Wrap OfflineAudioContext with virtual currentTime & deterministic inputAnalyser window.
  const wrappedCtx = {
    get state() { return 'running'; },
    get currentTime() { return simTime; },
    get destination() { return oac.destination; },
    addEventListener() {},
    resume() { return Promise.resolve(); },
    createMediaElementSource() { return bufferSource; },
    createGain() { return oac.createGain(); },
    createDynamicsCompressor() { return oac.createDynamicsCompressor(); },
    createWaveShaper() { return oac.createWaveShaper(); },
    createAnalyser() {
      const node = oac.createAnalyser();
      const origGet = node.getFloatTimeDomainData.bind(node);
      node.getFloatTimeDomainData = (target) => {
        // Fill target with the exact last target.length input samples ending at simTime
        const endIdx = Math.floor(simTime * SAMPLE_RATE);
        const startIdx = endIdx - target.length;
        for (let i = 0; i < target.length; i++) {
          const idx = startIdx + i;
          target[i] = idx >= 0 && idx < input.length ? input[idx] : 0;
        }
      };
      node._origGet = origGet;
      return node;
    },
  };

  // Run content.js cleanly in a Function scope with mocked browser/AudioContext/timers.
  const fakeBrowser = {
    runtime: {
      onConnect: { addListener() {} },
      onMessage: { addListener() {} },
      sendMessage() { return Promise.resolve(null); },
    },
  };

  const fakePlayer = document.createElement('audio');
  Object.defineProperty(fakePlayer, 'currentSrc', { value: location.origin + '/fixture.wav' });
  Object.defineProperty(fakePlayer, 'paused', { value: false });
  Object.defineProperty(fakePlayer, 'ended', { value: false });
  Object.defineProperty(fakePlayer, 'readyState', { value: 4 });
  Object.defineProperty(fakePlayer, 'mozAudioCaptured', { value: false });

  const origAC = window.AudioContext;
  const origSetInterval = window.setInterval;
  const origClearInterval = window.clearInterval;
  const origBrowser = window.browser;
  const origExportFunction = window.exportFunction;
  delete globalThis.__content;

  window.AudioContext = function () { return wrappedCtx; };
  window.setInterval = (fn, ms) => { scheduledCallback = fn; scheduledMs = ms; return 1; };
  window.clearInterval = () => { scheduledCallback = null; };
  window.browser = fakeBrowser;
  window.exportFunction = undefined;

  try {
    (0, eval)(${JSON.stringify(instrumentedContent)});
    const content = globalThis.__content;
    content.trackPlayer(fakePlayer);
    content.applyState(mode.level, mode.auto, mode.normalize);

    if (scheduledCallback) {
      const stepSec = scheduledMs / 1000;
      for (let step = 1; step * stepSec <= durationSec; step++) {
        simTime = step * stepSec;
        scheduledCallback();
      }
    }
  } finally {
    window.AudioContext = origAC;
    window.setInterval = origSetInterval;
    window.clearInterval = origClearInterval;
    window.browser = origBrowser;
    window.exportFunction = origExportFunction;
    delete globalThis.__content;
  }

  let output;
  if (!mode.auto && !mode.normalize && mode.level === 100) {
    // Unity bypass (content.js intentionally does not create an AudioContext)
    output = input;
  } else {
    const rendered = await oac.startRendering();
    output = rendered.getChannelData(0);
  }

  // Compute objective audio metrics on the rendered PCM buffer (skip first 0.5s settling)
  const settle = Math.min(0.5, durationSec * 0.2);
  const settleIdx = Math.floor(settle * SAMPLE_RATE);
  const lufs = computeLufs(output, settle, durationSec);
  const inputLufs = computeLufs(input, settle, durationSec);
  const peak = peakOf(output, settleIdx, output.length);
  const peakDb = linearToDb(peak);

  let clipped = 0;
  for (let i = settleIdx; i < output.length; i++) {
    if (Math.abs(output[i]) >= 0.99) clipped += 1;
  }
  const clippedPct = (clipped / Math.max(1, output.length - settleIdx)) * 100;

  const metrics = {
    inputLufs: Number(inputLufs.toFixed(2)),
    lufs: Number(lufs.toFixed(2)),
    gainDb: Number((lufs - inputLufs).toFixed(2)),
    peakDb: Number(peakDb.toFixed(2)),
    clippedPct: Number(clippedPct.toFixed(4)),
  };

  if (fixture.isSine) {
    metrics.thdPct = Number(computeThdPct(output, 1000, 2.0, 3.8).toFixed(3));
  }

  if (fixture.name === 'noisy_speech') {
    // Pause windows: 1.6..2.9s and 4.6..5.9s (avoiding 100ms phrase edge transitions)
    let sum = 0;
    let cnt = 0;
    for (const [a, b] of [[1.6, 2.9], [4.6, 5.9]]) {
      const i0 = Math.floor(a * SAMPLE_RATE);
      const i1 = Math.floor(b * SAMPLE_RATE);
      for (let i = i0; i < i1; i++) {
        sum += output[i] * output[i];
        cnt += 1;
      }
    }
    metrics.pauseNoiseDb = Number(linearToDb(Math.sqrt(sum / Math.max(1, cnt))).toFixed(2));
  }

  if (fixture.name === 'dynamic_movie') {
    const preQuietLufs = computeLufs(output, 0.5, 2.9);
    const burstLufs = computeLufs(output, 3.1, 4.9);
    const postQuietLufs = computeLufs(output, 7.0, 9.9);
    // Count ms during burst (3.0..5.0s) where 5ms block peak exceeds -0.2 dBFS
    const block = Math.floor(0.005 * SAMPLE_RATE);
    const thresh = dbToLinear(-0.2);
    let overshootBlocks = 0;
    for (let i = 3 * SAMPLE_RATE; i + block <= 5 * SAMPLE_RATE; i += block) {
      if (peakOf(output, i, i + block) > thresh) overshootBlocks += 1;
    }
    metrics.preQuietLufs = Number(preQuietLufs.toFixed(2));
    metrics.burstLufs = Number(burstLufs.toFixed(2));
    metrics.postQuietLufs = Number(postQuietLufs.toFixed(2));
    metrics.dynamicRangeDb = Number((burstLufs - postQuietLufs).toFixed(2));
    metrics.burstOvershootMs = overshootBlocks * 5;
  }

  return metrics;
}

window.__runAudioBenchmark = async function () {
  const fixtures = buildFixtures();
  const modes = [
    { id: 'manual_100', level: 100, auto: false, normalize: false },
    { id: 'auto', level: 100, auto: true, normalize: false },
    { id: 'auto_norm', level: 100, auto: true, normalize: true },
    { id: 'manual_norm_100', level: 100, auto: false, normalize: true },
  ];

  const report = {};
  for (const mode of modes) {
    report[mode.id] = {};
    for (const fixture of fixtures) {
      report[mode.id][fixture.name] = await runSingle(fixture, mode);
    }
  }
  return report;
};
`;
}

function summarizeMode(modeReport) {
  const sources = ['quiet_lecture', 'normal_podcast', 'plosive_podcast', 'loud_music'];
  const lufsValues = sources.map((name) => modeReport[name].lufs);
  const steadyNames = Object.keys(modeReport).filter((name) => name !== 'dynamic_movie');
  const maxPeakDb = Math.max(...Object.values(modeReport).map((m) => m.peakDb));
  const maxSteadyPeakDb = Math.max(...steadyNames.map((name) => modeReport[name].peakDb));
  const maxClippedPct = Math.max(...Object.values(modeReport).map((m) => m.clippedPct));
  return {
    crossSourceSpreadDb: Number((Math.max(...lufsValues) - Math.min(...lufsValues)).toFixed(2)),
    maxPeakDb: Number(maxPeakDb.toFixed(2)),
    maxSteadyPeakDb: Number(maxSteadyPeakDb.toFixed(2)),
    maxClippedPct: Number(maxClippedPct.toFixed(4)),
  };
}

function evaluateThresholds(report) {
  const failures = [];
  const checkMin = (mode, label, actual, min) => {
    if (actual < min) failures.push(`${mode}.${label}: ${actual} < min ${min}`);
  };
  const checkMax = (mode, label, actual, max) => {
    if (actual > max) failures.push(`${mode}.${label}: ${actual} > max ${max}`);
  };

  for (const [modeId, rules] of Object.entries(THRESHOLDS)) {
    const m = report[modeId];
    const s = summarizeMode(m);
    if (rules.minQuietLectureLufs !== undefined) checkMin(modeId, 'quiet_lecture.lufs', m.quiet_lecture.lufs, rules.minQuietLectureLufs);
    if (rules.minNormalPodcastLufs !== undefined) checkMin(modeId, 'normal_podcast.lufs', m.normal_podcast.lufs, rules.minNormalPodcastLufs);
    if (rules.minPlosivePodcastLufs !== undefined) checkMin(modeId, 'plosive_podcast.lufs', m.plosive_podcast.lufs, rules.minPlosivePodcastLufs);
    if (rules.minLoudMusicLufs !== undefined) checkMin(modeId, 'loud_music.lufs', m.loud_music.lufs, rules.minLoudMusicLufs);
    if (rules.maxLoudMusicLufs !== undefined) checkMax(modeId, 'loud_music.lufs', m.loud_music.lufs, rules.maxLoudMusicLufs);
    if (rules.minDynamicRecoveryLufs !== undefined) checkMin(modeId, 'dynamic_movie.postQuietLufs', m.dynamic_movie.postQuietLufs, rules.minDynamicRecoveryLufs);
    if (rules.minDynamicPostQuietLufs !== undefined) checkMin(modeId, 'dynamic_movie.postQuietLufs', m.dynamic_movie.postQuietLufs, rules.minDynamicPostQuietLufs);
    if (rules.maxCrossSourceSpreadDb !== undefined) checkMax(modeId, 'crossSourceSpreadDb', s.crossSourceSpreadDb, rules.maxCrossSourceSpreadDb);
    if (rules.minDynamicRangeDb !== undefined) checkMin(modeId, 'dynamic_movie.dynamicRangeDb', m.dynamic_movie.dynamicRangeDb, rules.minDynamicRangeDb);
    if (rules.maxDynamicRangeDb !== undefined) checkMax(modeId, 'dynamic_movie.dynamicRangeDb', m.dynamic_movie.dynamicRangeDb, rules.maxDynamicRangeDb);
    if (rules.maxPeakDb !== undefined) checkMax(modeId, 'maxPeakDb', s.maxPeakDb, rules.maxPeakDb);
    if (rules.maxSteadyPeakDb !== undefined) checkMax(modeId, 'maxSteadyPeakDb', s.maxSteadyPeakDb, rules.maxSteadyPeakDb);
    if (rules.maxClippedPct !== undefined) checkMax(modeId, 'maxClippedPct', s.maxClippedPct, rules.maxClippedPct);
    if (rules.maxSineQuietThdPct !== undefined) checkMax(modeId, 'sine_quiet.thdPct', m.sine_quiet.thdPct, rules.maxSineQuietThdPct);
    if (rules.maxSineLoudThdPct !== undefined) checkMax(modeId, 'sine_loud.thdPct', m.sine_loud.thdPct, rules.maxSineLoudThdPct);
    if (rules.maxNoisyPauseDb !== undefined) checkMax(modeId, 'noisy_speech.pauseNoiseDb', m.noisy_speech.pauseNoiseDb, rules.maxNoisyPauseDb);
    if (rules.maxBurstOvershootMs !== undefined) checkMax(modeId, 'dynamic_movie.burstOvershootMs', m.dynamic_movie.burstOvershootMs, rules.maxBurstOvershootMs);
  }
  return failures;
}

function printReport(report) {
  for (const [modeId, fixtures] of Object.entries(report)) {
    const summary = summarizeMode(fixtures);
    console.log(`\n=== MODE: ${modeId} (spread=${summary.crossSourceSpreadDb} dB, maxPeak=${summary.maxPeakDb} dBFS, maxClip=${summary.maxClippedPct}%) ===`);
    console.log(
      'fixture'.padEnd(18),
      'inLUFS'.padStart(8),
      'outLUFS'.padStart(8),
      'gain'.padStart(7),
      'peak'.padStart(7),
      'clip%'.padStart(7),
      'extra',
    );
    for (const [name, m] of Object.entries(fixtures)) {
      const extra = [];
      if (m.thdPct !== undefined) extra.push(`THD=${m.thdPct}%`);
      if (m.pauseNoiseDb !== undefined) extra.push(`pauseNoise=${m.pauseNoiseDb}dB`);
      if (m.dynamicRangeDb !== undefined) {
        extra.push(`pre=${m.preQuietLufs} burst=${m.burstLufs} post=${m.postQuietLufs} DR=${m.dynamicRangeDb}dB ovr=${m.burstOvershootMs}ms`);
      }
      console.log(
        name.padEnd(18),
        String(m.inputLufs).padStart(8),
        String(m.lufs).padStart(8),
        `${m.gainDb >= 0 ? '+' : ''}${m.gainDb}`.padStart(7),
        String(m.peakDb).padStart(7),
        String(m.clippedPct).padStart(7),
        extra.join(' '),
      );
    }
  }
}

async function main() {
  const contentSource = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  const harnessJs = buildBrowserHarnessScript(contentSource);
  const html = `<!doctype html><html><head><meta charset="utf-8"><script src="/harness.js"></script></head><body>benchmark</body></html>`;

  const server = http.createServer((req, res) => {
    if (req.url === '/harness.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(harnessJs);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-audio-bench-'));

  let ff;
  let ws;
  try {
    ff = spawn(
      'firefox',
      ['--headless', '--no-remote', '--profile', tmpProfile, '--remote-debugging-port', '0'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const wsUrl = await new Promise((resolve, reject) => {
      let out = '';
      const onData = (chunk) => {
        out += chunk.toString();
        const match = out.match(/ws:\/\/[^\s]+/);
        if (match) resolve(`${match[0]}/session`);
      };
      ff.on('error', (err) => reject(new Error(`Failed to launch firefox: ${err.message}`)));
      ff.on('exit', (code) => {
        if (!out.includes('ws://')) reject(new Error(`Firefox exited early (${code}):\n${out}`));
      });
      ff.stdout.on('data', onData);
      ff.stderr.on('data', onData);
      setTimeout(() => reject(new Error(`Firefox startup timeout:\n${out}`)), 20000);
    });

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });

    let nextId = 0;
    const bidi = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++nextId;
        const onMsg = (ev) => {
          const msg = JSON.parse(ev.data);
          if (msg.id !== id) return;
          ws.removeEventListener('message', onMsg);
          if (msg.type === 'error') reject(new Error(`${method}: ${msg.error} - ${msg.message}`));
          else resolve(msg.result);
        };
        ws.addEventListener('message', onMsg);
        ws.send(JSON.stringify({ id, method, params }));
      });

    await bidi('session.new', { capabilities: {} });
    const tree = await bidi('browsingContext.getTree');
    const ctx = tree.contexts[0].context;
    await bidi('browsingContext.navigate', { context: ctx, url: baseUrl, wait: 'complete' });

    const evalRes = await bidi('script.evaluate', {
      target: { context: ctx },
      awaitPromise: true,
      expression: 'window.__runAudioBenchmark().then((r) => JSON.stringify(r))',
    });

    if (evalRes.type === 'exception') {
      throw new Error(`Browser benchmark exception: ${evalRes.exceptionDetails.text}`);
    }

    const report = JSON.parse(evalRes.result.value);
    if (jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printReport(report);
    }

    if (!reportOnly) {
      const failures = evaluateThresholds(report);
      if (failures.length) {
        console.error('\nAudio benchmark threshold failures:');
        for (const f of failures) console.error(`  FAIL: ${f}`);
        process.exitCode = 1;
      } else {
        console.log('\nAll audio benchmark quality guardrails and efficacy thresholds PASSED.');
      }
    }
  } finally {
    ws?.close();
    ff?.kill();
    server.close();
    fs.rmSync(tmpProfile, { recursive: true, force: true });
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
