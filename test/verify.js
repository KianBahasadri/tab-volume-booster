'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

class FakeTimeRanges {
  constructor(ranges = []) {
    this.ranges = ranges;
  }

  get length() {
    return this.ranges.length;
  }

  start(index) {
    return this.ranges[index][0];
  }

  end(index) {
    return this.ranges[index][1];
  }
}

class FakeEventTarget {
  constructor() {
    this.listeners = [];
  }

  addEventListener(type, listener, options) {
    const capture = options === true || options?.capture === true;
    this.listeners.push({ type, listener, capture, once: options?.once === true });
  }

  removeEventListener(type, listener, options) {
    const capture = options === true || options?.capture === true;
    this.listeners = this.listeners.filter(
      (entry) => !(entry.type === type && entry.listener === listener && entry.capture === capture),
    );
  }

  dispatchEvent(event) {
    event.target ??= this;
    const pathNodes = [];
    for (let node = this; node; node = node.parentNode ?? null) pathNodes.push(node);

    const invoke = (node, capture) => {
      for (const entry of [...node.listeners]) {
        if (entry.type !== event.type || entry.capture !== capture) continue;
        if (entry.once) node.removeEventListener(entry.type, entry.listener, entry.capture);
        entry.listener.call(node, event);
      }
    };

    for (let i = pathNodes.length - 1; i > 0; i -= 1) invoke(pathNodes[i], true);
    invoke(this, true);
    invoke(this, false);
    if (event.bubbles !== false) {
      for (let i = 1; i < pathNodes.length; i += 1) invoke(pathNodes[i], false);
    }
    return true;
  }
}

class FakeMediaElement extends FakeEventTarget {
  constructor(url, options = {}) {
    super();
    this.currentSrc = url;
    this.currentTime = options.time ?? 0;
    this.duration = options.duration ?? 60;
    this.playbackRate = options.rate ?? 1;
    this.paused = options.paused ?? false;
    this.ended = false;
    this.autoplay = options.autoplay ?? false;
    this.readyState = 2;
    this.attributes = new Map();
    this.preload = 'metadata';
    this.seekable = new FakeTimeRanges(options.seekable ?? [[0, this.duration]]);
    this.isConnected = true;
    this.srcObject = null;
    this.mediaKeys = null;
    this.sinkId = '';
    this.mozAudioCaptured = false;
    this.crossOrigin = null;
    this.loadCalls = 0;
    this.playCalls = 0;
    this.pauseCalls = 0;
    this.currentTimeSets = [];

    if (options.preload !== undefined) this.setAttribute('preload', options.preload);
  }

  get preload() {
    return this.attributes.get('preload') ?? 'metadata';
  }

  set preload(value) {
    this.attributes.set('preload', String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'crossorigin') this.crossOrigin = null;
  }

  load() {
    this.loadCalls += 1;
    this.currentTime = 0;
    this.readyState = 0;
    this.paused = true;
    this.seekable = new FakeTimeRanges();
  }

  play() {
    this.playCalls += 1;
    this.paused = false;
    return Promise.resolve();
  }

  pause() {
    this.pauseCalls += 1;
    this.paused = true;
  }
}

class FakeTimers {
  constructor() {
    this.nextId = 1;
    this.timeouts = new Map();
    this.intervals = new Map();
  }

  setTimeout(callback) {
    const id = this.nextId;
    this.nextId += 1;
    this.timeouts.set(id, callback);
    return id;
  }

  clearTimeout(id) {
    this.timeouts.delete(id);
  }

  setInterval(callback) {
    const id = this.nextId;
    this.nextId += 1;
    this.intervals.set(id, callback);
    return id;
  }

  clearInterval(id) {
    this.intervals.delete(id);
  }

  runAll() {
    while (this.timeouts.size) {
      const [id, callback] = this.timeouts.entries().next().value;
      this.timeouts.delete(id);
      callback();
    }
  }

  tick() {
    for (const callback of [...this.intervals.values()]) callback();
  }

  intervalCount() {
    return this.intervals.size;
  }
}

class FakeMutationObserver {
  observe() {}

  disconnect() {}
}

class FakePort {
  constructor(name = 'meter') {
    this.name = name;
    this.messages = [];
    this.messageListeners = [];
    this.disconnectListeners = [];
    this.disconnected = false;
    this.onMessage = {
      addListener: (listener) => this.messageListeners.push(listener),
    };
    this.onDisconnect = {
      addListener: (listener) => this.disconnectListeners.push(listener),
    };
  }

  postMessage(message) {
    if (this.disconnected) throw new Error('port disconnected');
    this.messages.push(message);
  }

  emitMessage(message) {
    for (const listener of this.messageListeners) listener(message);
  }

  disconnect() {
    if (this.disconnected) return;
    this.disconnected = true;
    for (const listener of this.disconnectListeners) listener();
  }
}

class FakeAudioParam {
  constructor(value) {
    this.value = value;
    this.events = [];
  }

  setValueAtTime(value, time) {
    this.value = value;
    this.events.push({ type: 'setValueAtTime', value, time });
  }

  setTargetAtTime(value, time, constant) {
    this.value = value;
    this.events.push({ type: 'setTargetAtTime', value, time, constant });
  }

  cancelScheduledValues(time) {
    this.events.push({ type: 'cancelScheduledValues', time });
  }
}

class FakeAudioNode {
  constructor(context, type) {
    this.context = context;
    this.type = type;
    this.connections = [];
  }

  connect(node) {
    this.connections.push(node);
    return node;
  }
}

class FakeAnalyserNode extends FakeAudioNode {
  constructor(context) {
    super(context, 'analyser');
    this.fftSize = 2048;
    this.samples = new Float32Array(0);
  }

  getFloatTimeDomainData(array) {
    array.fill(0);
    array.set(this.samples.subarray(0, array.length));
  }
}

class FakeGainNode extends FakeAudioNode {
  constructor(context) {
    super(context, 'gain');
    this.gain = new FakeAudioParam(1);
  }
}

class FakeCompressorNode extends FakeAudioNode {
  constructor(context) {
    super(context, 'compressor');
    this.threshold = new FakeAudioParam(-24);
    this.knee = new FakeAudioParam(30);
    this.ratio = new FakeAudioParam(12);
    this.attack = new FakeAudioParam(0.003);
    this.release = new FakeAudioParam(0.25);
  }
}

class FakeWaveShaperNode extends FakeAudioNode {
  constructor(context) {
    super(context, 'shaper');
    this.curve = null;
    this.oversample = 'none';
  }
}

class FakeAudioContext extends FakeEventTarget {
  constructor() {
    super();
    this.state = 'running';
    this.currentTime = 0;
    this.destination = new FakeAudioNode(this, 'destination');
    this.nodes = [];
  }

  createAnalyser() {
    const node = new FakeAnalyserNode(this);
    this.nodes.push(node);
    return node;
  }

  createGain() {
    const node = new FakeGainNode(this);
    this.nodes.push(node);
    return node;
  }

  createDynamicsCompressor() {
    const node = new FakeCompressorNode(this);
    this.nodes.push(node);
    return node;
  }

  createWaveShaper() {
    const node = new FakeWaveShaperNode(this);
    this.nodes.push(node);
    return node;
  }

  createMediaElementSource(player) {
    const node = new FakeAudioNode(this, 'source');
    node.player = player;
    this.nodes.push(node);
    return node;
  }

  resume() {
    this.state = 'running';
    this.dispatchEvent({ type: 'statechange', bubbles: false });
    return Promise.resolve();
  }
}

function setAnalyserDb(analyser, db) {
  const amplitude = 10 ** (db / 20);
  const samples = new Float32Array(analyser.fftSize);
  samples.fill(amplitude);
  analyser.samples = samples;
}

function lastTargetEvent(gain) {
  return gain.gain.events.filter((event) => event.type === 'setTargetAtTime').at(-1);
}

function loadContent(state = { level: 100, auto: false, normalize: false }) {
  const timers = new FakeTimers();
  const listeners = {};
  const sent = [];
  const document = Object.assign(new FakeEventTarget(), {
    querySelectorAll: () => [],
  });
  const window = Object.assign(new FakeEventTarget(), {});

  const context = vm.createContext({
    URL,
    HTMLMediaElement: FakeMediaElement,
    MediaStream: class MediaStream {},
    Element: class Element {},
    MutationObserver: FakeMutationObserver,
    AudioContext: FakeAudioContext,
    document,
    window,
    location: { origin: 'https://site.example' },
    setTimeout: timers.setTimeout.bind(timers),
    clearTimeout: timers.clearTimeout.bind(timers),
    setInterval: timers.setInterval.bind(timers),
    clearInterval: timers.clearInterval.bind(timers),
    browser: {
      runtime: {
        onConnect: {
          addListener(listener) {
            listeners.connect = listener;
          },
        },
        onMessage: {
          addListener(listener) {
            listeners.message = listener;
          },
        },
        sendMessage(message) {
          sent.push({ ...message });
          return Promise.resolve({ ...state });
        },
      },
    },
  });
  context.HTMLMediaElement.HAVE_METADATA = 1;
  context.HTMLMediaElement.HAVE_CURRENT_DATA = 2;

  const source = fs
    .readFileSync(path.join(root, 'content.js'), 'utf8')
    .replace(
      /\}\)\(\);\s*$/,
      () =>
        [
          'globalThis.__content = {',
          '  enableCors, refreshPlayers, trackPlayer, playerRefs, reloading, unavailable, routed,',
          '  applyState, route, startAudio, sampleLoudness, syncLoudnessTimer,',
          '  sampleMeter, syncMeterTimer, resumeAudio, hasPlayingRoutedPlayer, resetAutoTracker,',
          '  get auto() { return auto; },',
          '  get normalize() { return normalize; },',
          '  get normalizerGain() { return normalizerGain; },',
          '  get trackedPeak() { return trackedPeak; },',
          '  get autoInitialized() { return autoInitialized; },',
          '  get loudnessTimer() { return loudnessTimer; },',
          '  get meterTimer() { return meterTimer; },',
          '  get meterSettled() { return meterSettled; },',
          '  get meterPorts() { return meterPorts; },',
          '  get audioContext() { return audioContext; },',
          '  get inputAnalyser() { return inputAnalyser; },',
          '  get outputAnalyser() { return outputAnalyser; },',
          '  get normalizer() { return normalizer; },',
          '  get compressor() { return compressor; },',
          '  get gain() { return gain; },',
          '  get limiter() { return limiter; },',
          '  get shaper() { return shaper; },',
          '  get level() { return level; },',
          '};',
          '})();',
          '',
        ].join('\n'),
    );
  vm.runInContext(source, context, { filename: 'content.js' });

  const content = context.__content;
  content.connectMeterPort = (name = 'meter') => {
    const port = new FakePort(name);
    listeners.connect?.(port);
    return port;
  };

  return { content, timers, sent, document };
}

function addPlayingPlayer(content, url = 'https://site.example/video.mp4', options = {}) {
  const player = new FakeMediaElement(url, {
    time: options.time ?? 10,
    duration: options.duration ?? 60,
    paused: false,
    ...options,
  });
  content.trackPlayer(player);
  return player;
}

function mediaEvent(player, type) {
  player.dispatchEvent({ type, bubbles: false });
}

function measurement(levelValue, autoValue, normalizeValue, inputDb) {
  const { content } = loadContent();
  addPlayingPlayer(content);
  content.applyState(levelValue, autoValue, normalizeValue);
  setAnalyserDb(content.inputAnalyser, inputDb);
  content.sampleLoudness();
  const effective = content.gain.gain.value * content.normalizer.gain.value;
  return {
    content,
    effective,
    outputDb: inputDb + 20 * Math.log10(effective),
  };
}

const tests = [];
function test(name, callback) {
  tests.push({ name, callback });
}

test('content routes through analyser, normalizer, compressor, gain, limiter, shaper, and output analyser', () => {
  const { content } = loadContent();
  const player = addPlayingPlayer(content);

  content.applyState(100, true, false);

  const context = content.audioContext;
  const source = context.nodes.find((node) => node.type === 'source');
  const analyser = content.inputAnalyser;
  const normalizer = content.normalizer;
  const compressor = content.compressor;
  const gain = content.gain;
  const limiter = content.limiter;
  const shaper = content.shaper;
  const outputAnalyser = content.outputAnalyser;

  assert.equal(source.player, player);
  assert.deepEqual(source.connections, [analyser]);
  assert.deepEqual(analyser.connections, [normalizer]);
  assert.deepEqual(normalizer.connections, [compressor]);
  assert.deepEqual(compressor.connections, [gain]);
  assert.deepEqual(gain.connections, [limiter]);
  assert.deepEqual(limiter.connections, [shaper]);
  assert.deepEqual(shaper.connections, [outputAnalyser]);
  assert.deepEqual(outputAnalyser.connections, [context.destination]);
  assert.equal(context.nodes.filter((node) => node.type === 'analyser').length, 2);
  assert.equal(context.nodes.filter((node) => node.type === 'compressor').length, 2);
  assert.equal(context.nodes.filter((node) => node.type === 'shaper').length, 1);
  assert.equal(shaper.oversample, '2x');
  assert.equal(shaper.curve, null);
  assert.equal(analyser.fftSize, 2048);
  assert.equal(outputAnalyser.fftSize, 2048);
  assert.equal(limiter.threshold.value, -2.5);
  assert.equal(limiter.knee.value, 0);
  assert.equal(limiter.ratio.value, 20);
  assert.equal(limiter.attack.value, 0);
  assert.equal(limiter.release.value, 0.04);
  assert.equal(compressor.threshold.value, 0);
  assert.equal(compressor.knee.value, 0);
  assert.equal(compressor.ratio.value, 1);
  assert.equal(content.routed.has(player), true);
  assert.notEqual(content.loudnessTimer, 0);
});

test('content bypasses the compressor when Normalize is off and activates shaper only in Auto + Normalize', () => {
  const { content } = loadContent();
  addPlayingPlayer(content);

  content.applyState(100, false, false);
  assert.equal(content.audioContext, undefined);

  content.applyState(100, false, true);
  const compressor = content.compressor;
  assert.equal(compressor.threshold.value, -12);
  assert.equal(compressor.knee.value, 8);
  assert.equal(compressor.ratio.value, 4);
  assert.equal(compressor.attack.value, 0.005);
  assert.equal(compressor.release.value, 0.16);
  assert.equal(content.limiter.threshold.value, -2.5);
  assert.equal(content.shaper.curve, null);

  content.applyState(100, false, false);
  assert.equal(compressor.threshold.value, 0);
  assert.equal(compressor.knee.value, 0);
  assert.equal(compressor.ratio.value, 1);
  assert.equal(content.shaper.curve, null);

  content.applyState(100, true, true);
  assert.equal(compressor.threshold.value, -14);
  assert.equal(compressor.ratio.value, 5);
  assert.equal(content.limiter.threshold.value, -0.5);
  assert.equal(content.gain.gain.value, 1.85);
  assert.ok(ArrayBuffer.isView(content.shaper.curve) && content.shaper.curve.length === 2048);

  content.applyState(100, true, false);
  assert.equal(compressor.ratio.value, 1);
  assert.equal(content.limiter.threshold.value, -2.5);
  assert.equal(content.shaper.curve, null);
  assert.equal(content.gain.gain.value, 1);
});

test('content output meter reports unclamped float peaks and detects clipping', () => {
  const { content } = loadContent();
  addPlayingPlayer(content);
  content.applyState(100, true, false);
  const port = content.connectMeterPort();

  const samples = new Float32Array(content.outputAnalyser.fftSize);
  samples.fill(1.25);
  content.outputAnalyser.samples = samples;
  content.sampleMeter();
  assert.equal(port.messages.at(-1).peak, 1.25);

  samples.fill(-0.5);
  content.outputAnalyser.samples = samples;
  content.sampleMeter();
  assert.equal(port.messages.at(-1).peak, 0.5);

  assert.equal(content.outputAnalyser.fftSize, 2048);
});

test('content meter timer runs only while ports and playback are live', () => {
  const { content, timers } = loadContent();
  const player = addPlayingPlayer(content);
  content.applyState(100, false, false);

  content.connectMeterPort('other');
  assert.equal(content.meterPorts.size, 0);

  const port = content.connectMeterPort();
  assert.equal(content.meterPorts.size, 1);
  assert.notEqual(content.meterTimer, 0);

  const samples = new Float32Array(content.outputAnalyser.fftSize);
  samples.fill(0.75);
  content.outputAnalyser.samples = samples;
  timers.tick();
  assert.equal(port.messages.at(-1).peak, 0.75);

  samples.fill(0);
  content.outputAnalyser.samples = samples;
  timers.tick();
  assert.equal(port.messages.at(-1).peak, 0);
  const messageCount = port.messages.length;
  timers.tick();
  assert.equal(port.messages.length, messageCount);

  samples.fill(0.6);
  content.outputAnalyser.samples = samples;
  timers.tick();
  assert.ok(Math.abs(port.messages.at(-1).peak - 0.6) < 1e-6);
  player.paused = true;
  content.refreshPlayers(true);
  assert.equal(content.meterTimer, 0);
  assert.equal(port.messages.at(-1).peak, 0);

  const stoppedCount = port.messages.length;
  content.syncMeterTimer();
  assert.equal(port.messages.length, stoppedCount);

  player.paused = false;
  content.refreshPlayers(true);
  assert.notEqual(content.meterTimer, 0);
  port.disconnect();
  assert.equal(content.meterPorts.size, 0);
  assert.equal(content.meterTimer, 0);
  assert.equal(timers.intervalCount(), 0);
});

test('content meters same-origin playback at manual 100% without reloading or loudness polling', () => {
  const { content, timers, sent } = loadContent();
  const player = addPlayingPlayer(content, 'https://site.example/video.mp4', { time: 42 });
  content.applyState(100, false, false);
  assert.equal(content.audioContext, undefined);

  content.connectMeterPort();
  assert.ok(content.audioContext);
  assert.equal(content.audioContext.state, 'running');
  assert.equal(content.routed.has(player), true);
  assert.notEqual(content.meterTimer, 0);
  assert.equal(content.loudnessTimer, 0);
  assert.equal(timers.intervalCount(), 1);
  assert.equal(player.loadCalls, 0);
  assert.equal(player.currentTime, 42);
  assert.equal(player.playCalls, 0);

  const status = sent.filter((message) => message.type === 'frame-status').at(-1);
  assert.equal(status.metered, 1);
  assert.equal(status.unroutedCors, 0);
  assert.equal(status.suspended, false);

  content.audioContext.state = 'suspended';
  content.resumeAudio();
  assert.equal(content.audioContext.state, 'running');
});

test('content leaves cross-origin non-CORS media untouched at manual 100% while metering', () => {
  const { content, timers, sent } = loadContent();
  const player = addPlayingPlayer(content, 'https://cdn.example/video.mp4', { time: 42 });
  content.applyState(100, false, false);

  content.connectMeterPort();
  assert.equal(player.loadCalls, 0);
  assert.equal(player.crossOrigin, null);
  assert.equal(player.currentTime, 42);
  assert.equal(content.audioContext, undefined);
  assert.equal(content.loudnessTimer, 0);
  assert.equal(content.meterTimer, 0);
  assert.equal(timers.intervalCount(), 0);

  const status = sent.filter((message) => message.type === 'frame-status').at(-1);
  assert.equal(status.playing, 1);
  assert.equal(status.compatible, 1);
  assert.equal(status.metered, 0);
  assert.equal(status.unroutedCors, 1);
  assert.equal(status.suspended, false);
});

test('content Auto peak maximizer boosts quiet audio immediately and caps at 20x', () => {
  const { content } = loadContent();
  const player = addPlayingPlayer(content);
  content.applyState(100, true, false);
  assert.ok(content.loudnessTimer);
  assert.equal(player.paused, false);

  setAnalyserDb(content.inputAnalyser, -40);
  content.sampleLoudness();
  assert.equal(content.autoInitialized, true);
  assert.ok(Math.abs(content.trackedPeak - 0.01) < 1e-9);
  assert.equal(content.normalizerGain, 20);
  assert.equal(content.normalizer.gain.value, 20);
  assert.equal(content.gain.gain.value, 1);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.2);

  const tracked = content.trackedPeak;
  const eventCount = content.normalizer.gain.events.length;
  setAnalyserDb(content.inputAnalyser, -60);
  content.sampleLoudness();
  assert.equal(content.trackedPeak, tracked);
  assert.equal(content.normalizerGain, 20);
  assert.equal(content.normalizer.gain.events.length, eventCount);
});

test('content Auto maximizer attacks loud bursts fast and preserves wide dynamic range', () => {
  const { content } = loadContent();
  addPlayingPlayer(content);
  content.applyState(100, true, false);

  setAnalyserDb(content.inputAnalyser, -40);
  content.sampleLoudness();
  assert.equal(content.normalizerGain, 20);

  content.audioContext.currentTime = 0.025;
  setAnalyserDb(content.inputAnalyser, -6);
  content.sampleLoudness();
  const loudPeak = 10 ** (-6 / 20);
  assert.ok(Math.abs(content.trackedPeak - loudPeak) < 1e-6);
  assert.ok(Math.abs(content.normalizerGain - 0.92 / loudPeak) < 1e-6);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.015);
  const loudOutput = loudPeak * content.normalizerGain;
  assert.ok(Math.abs(loudOutput - 0.92) < 1e-6);

  content.audioContext.currentTime = 0.05;
  setAnalyserDb(content.inputAnalyser, -40);
  content.sampleLoudness();
  const quietOutput = 0.01 * content.normalizerGain;
  assert.ok(Math.abs(content.normalizerGain - 0.92 / loudPeak) < 1e-6);
  assert.ok(
    quietOutput < loudOutput / 20,
    `quiet output ${quietOutput} should stay far below ${loudOutput}`,
  );

  content.audioContext.currentTime = 4;
  setAnalyserDb(content.inputAnalyser, -40);
  content.sampleLoudness();
  assert.ok(content.normalizerGain > 4);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.2);
});

test('content Auto peak tracker smooths micro-overshoots, snaps loud jumps, and holds peaks', () => {
  const { content } = loadContent();
  addPlayingPlayer(content);
  content.applyState(100, true, false);

  content.audioContext.currentTime = 0.025;
  setAnalyserDb(content.inputAnalyser, -20);
  content.sampleLoudness();
  assert.ok(Math.abs(content.normalizerGain - 9.2) < 1e-5);

  const basePeak = content.trackedPeak;
  content.audioContext.currentTime = 0.05;
  setAnalyserDb(content.inputAnalyser, -19);
  content.sampleLoudness();
  const microPeak = 10 ** (-19 / 20);
  assert.ok(content.trackedPeak > basePeak);
  assert.ok(content.trackedPeak < microPeak);

  content.audioContext.currentTime = 0.075;
  setAnalyserDb(content.inputAnalyser, -6);
  content.sampleLoudness();
  assert.ok(Math.abs(content.trackedPeak - 10 ** (-6 / 20)) < 1e-6);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.015);

  const heldPeak = content.trackedPeak;
  content.audioContext.currentTime = 1.4;
  setAnalyserDb(content.inputAnalyser, -40);
  content.sampleLoudness();
  assert.equal(content.trackedPeak, heldPeak);

  content.audioContext.currentTime = 1.7;
  content.sampleLoudness();
  assert.ok(content.trackedPeak < heldPeak);
  assert.ok(content.trackedPeak > heldPeak * 0.85);

  content.audioContext.currentTime = 10;
  content.sampleLoudness();
  assert.equal(content.normalizerGain, 20);
});

test('content Auto tracker resets on emptied media and fresh Auto engagement', () => {
  const { content, document } = loadContent();
  const player = addPlayingPlayer(content);
  player.parentNode = document;
  content.applyState(100, true, false);

  setAnalyserDb(content.inputAnalyser, -12);
  content.sampleLoudness();
  assert.equal(content.autoInitialized, true);
  assert.ok(content.trackedPeak > 0);

  mediaEvent(player, 'emptied');
  assert.equal(content.autoInitialized, false);
  assert.equal(content.trackedPeak, 0);

  setAnalyserDb(content.inputAnalyser, -40);
  content.sampleLoudness();
  assert.equal(content.autoInitialized, true);
  assert.equal(content.normalizerGain, 20);

  content.applyState(100, false, false);
  content.applyState(100, true, false);
  assert.equal(content.autoInitialized, false);
  assert.equal(content.trackedPeak, 0);
});

test('content Auto peak release ignores paused gaps', () => {
  const { content } = loadContent();
  const player = addPlayingPlayer(content);
  content.applyState(100, true, false);

  setAnalyserDb(content.inputAnalyser, -20);
  content.sampleLoudness();
  const heldPeak = content.trackedPeak;
  assert.ok(Math.abs(heldPeak - 0.1) < 1e-6);

  player.paused = true;
  content.audioContext.currentTime = 30;
  content.refreshPlayers(true);
  assert.equal(content.loudnessTimer, 0);

  player.paused = false;
  content.refreshPlayers(true);
  assert.notEqual(content.loudnessTimer, 0);

  setAnalyserDb(content.inputAnalyser, -40);
  content.sampleLoudness();
  assert.ok(Math.abs(content.trackedPeak - heldPeak) < 1e-6);
});

test('content loudness polling runs only while playing and a controller is active', () => {
  const { content, timers } = loadContent();
  const player = addPlayingPlayer(content);

  content.applyState(100, true, false);
  assert.notEqual(content.loudnessTimer, 0);
  assert.equal(timers.intervalCount(), 1);

  player.paused = true;
  content.refreshPlayers(true);
  assert.equal(content.loudnessTimer, 0);
  assert.equal(timers.intervalCount(), 0);

  player.paused = false;
  content.refreshPlayers(true);
  assert.notEqual(content.loudnessTimer, 0);
  assert.equal(timers.intervalCount(), 1);

  content.audioContext.state = 'suspended';
  content.refreshPlayers(true);
  assert.equal(content.loudnessTimer, 0);
  assert.equal(timers.intervalCount(), 0);

  content.audioContext.state = 'running';
  content.refreshPlayers(true);
  assert.notEqual(content.loudnessTimer, 0);

  content.applyState(100, false, true);
  assert.notEqual(content.loudnessTimer, 0);

  content.applyState(100, false, false);
  assert.equal(content.loudnessTimer, 0);
  assert.equal(timers.intervalCount(), 0);
});

test('content Manual mode is transparent at 100% and boosts without compression', () => {
  const { content, timers } = loadContent();
  addPlayingPlayer(content);

  content.applyState(100, false, false);
  assert.equal(content.audioContext, undefined);

  content.applyState(250, false, false);
  assert.equal(content.gain.gain.value, 2.5);
  assert.equal(content.normalizer.gain.value, 1);
  assert.equal(content.compressor.ratio.value, 1);
  assert.equal(content.loudnessTimer, 0);

  const normalizerEvents = content.normalizer.gain.events.length;
  setAnalyserDb(content.inputAnalyser, -30);
  content.sampleLoudness();
  assert.equal(content.normalizerGain, 1);
  assert.equal(content.normalizer.gain.events.length, normalizerEvents);
  assert.ok(Math.abs(content.gain.gain.value * content.normalizer.gain.value - 2.5) < 1e-9);
  assert.equal(timers.intervalCount(), 0);

  content.applyState(0, false, false);
  assert.equal(content.gain.gain.value, 0);
  assert.equal(content.gain.gain.events.at(-1).type, 'setValueAtTime');
  assert.equal(content.normalizer.gain.value, 1);
  assert.equal(content.loudnessTimer, 0);
  assert.equal(timers.intervalCount(), 0);
});

test('content Manual + Normalize equalizes quiet and loud audio and keeps levels distinct', () => {
  const { content } = loadContent();
  addPlayingPlayer(content);
  content.applyState(100, false, true);
  assert.equal(content.compressor.ratio.value, 4);
  assert.notEqual(content.loudnessTimer, 0);

  setAnalyserDb(content.inputAnalyser, -36);
  content.sampleLoudness();
  assert.ok(Math.abs(content.normalizerGain - 10 ** (17.5 / 20)) < 1e-5);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.5);
  const quietOutputDb = -36 + 20 * Math.log10(content.normalizerGain);

  setAnalyserDb(content.inputAnalyser, -6);
  content.sampleLoudness();
  assert.ok(Math.abs(content.normalizerGain - 10 ** (-12.5 / 20)) < 1e-5);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.015);
  const loudOutputDb = -6 + 20 * Math.log10(content.normalizerGain);

  assert.ok(
    Math.abs(quietOutputDb - loudOutputDb) < 1,
    `quiet ${quietOutputDb.toFixed(2)} dBFS and loud ${loudOutputDb.toFixed(2)} dBFS`,
  );
  assert.ok(Math.abs(loudOutputDb + 18.5) < 0.1);

  const outputs = [200, 400, 600].map(
    (levelValue) => measurement(levelValue, false, true, -20).outputDb,
  );
  assert.ok(outputs[0] < outputs[1], `200% output ${outputs[0]} should be below 400%`);
  assert.ok(outputs[1] < outputs[2], `400% output ${outputs[1]} should be below 600%`);
});

test('content Manual + Normalize gates below -45 dBFS and keeps 0% strict silence', () => {
  const { content, timers } = loadContent();
  addPlayingPlayer(content);
  content.applyState(200, false, true);

  setAnalyserDb(content.inputAnalyser, -10);
  content.sampleLoudness();
  assert.ok(content.normalizerGain < 1);

  const eventCount = content.normalizer.gain.events.length;
  setAnalyserDb(content.inputAnalyser, -60);
  content.sampleLoudness();
  assert.equal(content.normalizer.gain.events.length, eventCount);

  content.applyState(0, false, true);
  assert.equal(content.gain.gain.value, 0);
  assert.equal(content.gain.gain.events.at(-1).type, 'setValueAtTime');
  assert.equal(content.normalizer.gain.value, 1);
  assert.equal(content.loudnessTimer, 0);
  assert.equal(timers.intervalCount(), 0);
});

test('content Auto + Normalize targets -8.5 dBFS and applies 1.85x makeup gain with soft clipper', () => {
  const { content } = loadContent();
  addPlayingPlayer(content);
  content.applyState(100, true, true);
  assert.equal(content.gain.gain.value, 1.85);
  assert.equal(content.compressor.ratio.value, 5);
  assert.ok(ArrayBuffer.isView(content.shaper.curve) && content.shaper.curve.length === 2048);
  assert.notEqual(content.loudnessTimer, 0);

  setAnalyserDb(content.inputAnalyser, -36);
  content.sampleLoudness();
  assert.ok(Math.abs(content.normalizerGain - 10 ** (27.5 / 20)) < 1e-4);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.5);

  setAnalyserDb(content.inputAnalyser, -6);
  content.sampleLoudness();
  assert.ok(Math.abs(content.normalizerGain - 10 ** (-2.5 / 20)) < 1e-5);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.015);
  const preCompressorDb = -6 + 20 * Math.log10(content.normalizerGain);
  assert.ok(Math.abs(preCompressorDb + 8.5) < 0.1);
  assert.equal(content.gain.gain.value, 1.85);
});

test('content leaves 0% silent in every mode and 100% inactive without Normalize', () => {
  for (const normalize of [false, true]) {
    const { content, timers } = loadContent();
    addPlayingPlayer(content);
    content.applyState(0, false, normalize);

    assert.equal(content.gain.gain.value, 0);
    assert.equal(content.normalizer.gain.value, 1);
    assert.equal(content.loudnessTimer, 0);
    assert.equal(timers.intervalCount(), 0);

    const gainEvents = content.gain.gain.events.length;
    setAnalyserDb(content.inputAnalyser, -6);
    content.sampleLoudness();
    assert.equal(content.gain.gain.value, 0);
    assert.equal(content.gain.gain.events.length, gainEvents);
  }

  const { content, timers } = loadContent();
  addPlayingPlayer(content);
  content.applyState(100, false, false);
  assert.equal(content.audioContext, undefined);
  assert.equal(content.loudnessTimer, 0);
  assert.equal(timers.intervalCount(), 0);
});

test('content 100% + Normalize activates routing, CORS, and suspended reporting', () => {
  const sameOrigin = loadContent();
  const player = addPlayingPlayer(sameOrigin.content);
  sameOrigin.content.applyState(100, false, true);
  assert.ok(sameOrigin.content.audioContext);
  assert.equal(sameOrigin.content.routed.has(player), true);
  assert.notEqual(sameOrigin.content.loudnessTimer, 0);

  const crossOrigin = loadContent();
  const remote = addPlayingPlayer(crossOrigin.content, 'https://cdn.example/video.mp4', {
    time: 30,
  });
  crossOrigin.content.applyState(100, false, true);
  assert.equal(remote.loadCalls, 1);
  assert.equal(remote.crossOrigin, 'use-credentials');
  assert.equal(crossOrigin.content.reloading.has(remote), true);

  const suspended = loadContent();
  addPlayingPlayer(suspended.content);
  suspended.content.applyState(100, false, true);
  suspended.content.audioContext.state = 'suspended';
  suspended.content.refreshPlayers(true);
  const status = suspended.sent.filter((message) => message.type === 'frame-status').at(-1);
  assert.equal(status.suspended, true);
});

test('content switches among all four modes without reloading or resetting playback', () => {
  const { content } = loadContent();
  const player = addPlayingPlayer(content, 'https://site.example/video.mp4', { time: 42 });

  content.applyState(200, false, false);
  content.applyState(100, true, false);
  setAnalyserDb(content.inputAnalyser, -30);
  content.sampleLoudness();
  assert.equal(content.normalizerGain, 20);

  content.applyState(100, true, true);
  assert.equal(content.gain.gain.value, 1.85);
  setAnalyserDb(content.inputAnalyser, -40);
  content.sampleLoudness();
  assert.ok(Math.abs(content.normalizerGain - 24) < 1e-6);

  content.applyState(100, false, true);
  assert.equal(content.gain.gain.value, 1);
  content.sampleLoudness();
  assert.ok(Math.abs(content.normalizerGain - 10 ** (21.5 / 20)) < 1e-4);

  content.applyState(250, false, false);
  assert.equal(content.gain.gain.value, 2.5);
  assert.equal(content.normalizerGain, 1);
  assert.equal(content.normalizer.gain.value, 1);
  assert.equal(content.compressor.ratio.value, 1);

  assert.equal(player.loadCalls, 0);
  assert.equal(player.currentTime, 42);
  assert.equal(player.playCalls, 0);
  assert.equal(content.audioContext.state, 'running');
});

test('restores a delayed seekable range after loadeddata', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/video.mp4', {
    time: 30,
    duration: 60,
    rate: 1.5,
    paused: false,
    preload: 'none',
    seekable: [],
  });

  content.enableCors(player);
  assert.equal(player.crossOrigin, 'use-credentials');
  assert.equal(player.preload, 'metadata');
  assert.equal(player.currentTime, 0);
  assert.equal(content.reloading.has(player), true);

  player.readyState = 1;
  player.seekable = new FakeTimeRanges();
  mediaEvent(player, 'loadedmetadata');
  assert.equal(player.currentTime, 0);
  assert.equal(player.playCalls, 0);
  assert.equal(player.playbackRate, 1.5);

  player.readyState = 2;
  player.seekable = new FakeTimeRanges([[0, 60]]);
  mediaEvent(player, 'loadeddata');
  assert.equal(player.currentTime, 30);
  assert.equal(player.playCalls, 1);
  assert.equal(player.playbackRate, 1.5);
  assert.equal(content.reloading.has(player), false);
  assert.equal(player.getAttribute('preload'), 'metadata');

  timers.runAll();
  assert.equal(content.reloading.has(player), false);
  assert.equal(player.getAttribute('preload'), 'none');
});

test('retries once when a site script resets currentTime on canplay', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/video.mp4', {
    time: 45,
    duration: 100,
    paused: false,
    seekable: [],
  });

  content.enableCors(player);
  player.readyState = 1;
  player.seekable = new FakeTimeRanges([[0, 100]]);
  mediaEvent(player, 'loadedmetadata');
  assert.equal(player.currentTime, 45);

  player.currentTime = 0;
  mediaEvent(player, 'canplay');
  assert.equal(player.currentTime, 45);

  player.currentTime = 0;
  mediaEvent(player, 'playing');
  assert.equal(player.currentTime, 0);

  timers.runAll();
  assert.equal(content.reloading.has(player), false);
});

test('pauses a previously paused autoplay player', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/video.mp4', {
    time: 20,
    duration: 60,
    paused: true,
    autoplay: true,
  });

  content.enableCors(player);
  player.readyState = 1;
  player.seekable = new FakeTimeRanges([[0, 60]]);
  mediaEvent(player, 'loadedmetadata');

  assert.equal(player.currentTime, 20);
  assert.equal(player.playCalls, 0);
  assert.ok(player.pauseCalls >= 1);
  assert.equal(player.paused, true);

  timers.runAll();
});

test('rolls back on a capture-phase source error', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/video.mp4', {
    time: 25,
    duration: 60,
    paused: false,
  });
  const source = Object.assign(new FakeEventTarget(), { parentNode: player });

  content.enableCors(player);
  assert.equal(content.unavailable.has(player), false);

  source.dispatchEvent({ type: 'error', bubbles: false });
  assert.equal(content.unavailable.has(player), true);
  assert.equal(player.crossOrigin, null);
  assert.equal(player.loadCalls, 2);
  assert.equal(content.reloading.has(player), true);

  player.readyState = 1;
  player.seekable = new FakeTimeRanges([[0, 60]]);
  mediaEvent(player, 'loadedmetadata');
  assert.equal(player.currentTime, 25);
  assert.equal(player.playCalls, 1);

  source.dispatchEvent({ type: 'error', bubbles: false });
  assert.equal(player.loadCalls, 2);

  timers.runAll();
  assert.equal(content.reloading.has(player), false);
});

test('aborts restoration when the source changes mid-reload', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/video.mp4', {
    time: 30,
    duration: 60,
    paused: false,
  });

  content.enableCors(player);
  player.currentSrc = 'https://cdn.example/other.mp4';
  player.readyState = 1;
  player.seekable = new FakeTimeRanges([[0, 60]]);
  mediaEvent(player, 'loadedmetadata');

  assert.equal(player.currentTime, 0);
  assert.equal(player.playCalls, 0);
  assert.equal(content.reloading.has(player), false);

  player.readyState = 2;
  mediaEvent(player, 'loadeddata');
  assert.equal(player.currentTime, 0);
  timers.runAll();
});

test('clamps a saved position into a narrower seekable range on canplay', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/video.mp4', {
    time: 2,
    duration: 60,
    paused: false,
    seekable: [],
  });

  content.enableCors(player);
  player.readyState = 1;
  mediaEvent(player, 'loadedmetadata');
  assert.equal(player.currentTime, 0);

  player.readyState = 2;
  player.seekable = new FakeTimeRanges([[5, 60]]);
  mediaEvent(player, 'canplay');

  assert.equal(player.currentTime, 5);
  assert.equal(player.playCalls, 1);
  timers.runAll();
});

test('skips seeking on live streams with an unbounded duration', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/live.m3u8', {
    time: 90,
    duration: Infinity,
    paused: false,
  });

  content.enableCors(player);
  player.readyState = 1;
  mediaEvent(player, 'loadedmetadata');

  assert.equal(player.currentTime, 0);
  assert.equal(player.playCalls, 1);
  timers.runAll();
});

function loadBackground(initialStorage = {}, options = {}) {
  const storage = structuredClone(initialStorage);
  const localStorage = structuredClone(options.localStorage ?? {});
  const tabUrls = new Map(Object.entries(options.tabUrls ?? {}).map(([k, v]) => [Number(k), v]));
  const listeners = {};
  const badges = new Map();
  const tabMessages = [];
  const runtimeMessages = [];
  const timers = new FakeTimers();
  const fetchCalls = [];
  const fetchImpl = options.fetch ?? (async () => {
    throw new Error('fetch not mocked');
  });
  let now = options.now ?? 1_000_000;
  let manifest = structuredClone(options.manifest ?? testManifest());

  function badge(tabId) {
    if (!badges.has(tabId)) badges.set(tabId, {});
    return badges.get(tabId);
  }

  const context = vm.createContext({
    URL,
    console,
    AbortController,
    setTimeout: timers.setTimeout.bind(timers),
    clearTimeout: timers.clearTimeout.bind(timers),
    Date: { now: () => now },
    fetch(url, init) {
      fetchCalls.push({ url, init });
      return fetchImpl(url, init);
    },
    browser: {
      storage: {
        session: {
          async get(keys) {
            const result = {};
            for (const key of keys) {
              if (key in storage) result[key] = structuredClone(storage[key]);
            }
            return result;
          },
          async set(values) {
            Object.assign(storage, structuredClone(values));
          },
        },
        local: {
          async get(keys) {
            const result = {};
            for (const key of keys) {
              if (key in localStorage) result[key] = structuredClone(localStorage[key]);
            }
            return result;
          },
          async set(values) {
            Object.assign(localStorage, structuredClone(values));
          },
        },
      },
      action: {
        async setBadgeText({ tabId, text }) {
          badge(tabId).text = text;
        },
        async setBadgeBackgroundColor({ tabId, color }) {
          badge(tabId).background = color;
        },
        async setBadgeTextColor({ tabId, color }) {
          badge(tabId).color = color;
        },
      },
      tabs: {
        async get(tabId) {
          if (!tabUrls.has(tabId)) throw new Error(`Unknown tab ${tabId}`);
          return { id: tabId, url: tabUrls.get(tabId) };
        },
        onRemoved: {
          addListener(listener) {
            listeners.tabRemoved = listener;
          },
        },
        async sendMessage(tabId, message) {
          tabMessages.push({ tabId, message: { ...message } });
        },
      },
      runtime: {
        getManifest() {
          return structuredClone(manifest);
        },
        onMessage: {
          addListener(listener) {
            listeners.message = listener;
          },
        },
        async sendMessage(message) {
          runtimeMessages.push({ ...message });
        },
      },
      webRequest: {
        onHeadersReceived: {
          addListener(listener) {
            listeners.headers = listener;
          },
        },
      },
    },
  });

  vm.runInContext(fs.readFileSync(path.join(root, 'background.js'), 'utf8'), context, {
    filename: 'background.js',
  });

  return {
    storage,
    localStorage,
    tabUrls,
    listeners,
    badges,
    tabMessages,
    runtimeMessages,
    timers,
    fetchCalls,
    setNow(value) {
      now = value;
    },
    setManifest(value) {
      manifest = structuredClone(value);
    },
    compareVersions(left, right) {
      return vm.runInContext(
        `compareVersions(${JSON.stringify(left)}, ${JSON.stringify(right)})`,
        context,
      );
    },
  };
}

const testAddonId = 'tab-volume-booster@kianbahasadri.github.io';
const testHomepage = 'https://github.com/KianBahasadri/tab-volume-booster';
const testUpdateUrl = `${testHomepage}/releases/latest/download/updates.json`;

function testManifest({ version = '2.3.0', updateUrl = testUpdateUrl } = {}) {
  const manifest = {
    version,
    homepage_url: testHomepage,
    browser_specific_settings: {
      gecko: { id: testAddonId },
    },
  };
  if (updateUrl) manifest.browser_specific_settings.gecko.update_url = updateUrl;
  return manifest;
}

function updatesData(versions, addonId = testAddonId) {
  return {
    addons: {
      [addonId]: {
        updates: versions.map((version) => ({ version })),
      },
    },
  };
}

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    async json() {
      return body;
    },
  };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

async function requestUpdateStatus(listeners) {
  return { ...(await listeners.message({ type: 'get-update-status' }, {})) };
}

async function headerValues(listeners, tabId) {
  const response = await listeners.headers({
    tabId,
    originUrl: 'https://site.example/page',
    url: 'https://cdn.example/video.mp4',
    responseHeaders: [],
  });
  const values = {};
  for (const header of response?.responseHeaders ?? []) values[header.name.toLowerCase()] = header.value;
  return values;
}

async function getState(listeners, tabId, sender = {}) {
  const response = await listeners.message({ type: 'get-level', tabId }, sender);
  return { ...response };
}

test('background persists and hydrates Auto and Normalize state with retained CORS', async () => {
  const { storage, listeners, badges } = loadBackground();
  await settle();

  await listeners.message(
    { type: 'set-state', tabId: 5, level: 100, auto: true, normalize: false },
    {},
  );
  assert.deepEqual(storage.tabLevels, {});
  assert.deepEqual(storage.autoTabs, [5]);
  assert.deepEqual(storage.normalizeTabs, []);
  assert.deepEqual(storage.corsTabs, [5]);
  assert.equal(badges.get(5).text, 'AUTO');
  assert.equal(badges.get(5).background, '#2456a3');

  let state = await getState(listeners, 5);
  assert.deepEqual(state, { level: 100, auto: true, normalize: false });

  await listeners.message(
    { type: 'set-state', tabId: 5, level: 100, auto: false, normalize: true },
    {},
  );
  assert.deepEqual(storage.autoTabs, []);
  assert.deepEqual(storage.normalizeTabs, [5]);
  assert.deepEqual(storage.corsTabs, [5]);
  assert.equal(badges.get(5).text, 'NORM');
  state = await getState(listeners, 5);
  assert.deepEqual(state, { level: 100, auto: false, normalize: true });

  await listeners.message({ type: 'get-level' }, { tab: { id: 5 }, frameId: 0 });
  assert.deepEqual(storage.corsTabs, [5]);
  assert.equal(badges.get(5).text, 'NORM');
  let headers = await headerValues(listeners, 5);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');

  await listeners.message(
    { type: 'set-state', tabId: 5, level: 100, auto: false, normalize: false },
    {},
  );
  assert.deepEqual(storage.normalizeTabs, []);
  assert.deepEqual(storage.corsTabs, [5]);
  assert.equal(badges.get(5).text, '');
  headers = await headerValues(listeners, 5);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');

  await listeners.message({ type: 'get-level' }, { tab: { id: 5 }, frameId: 0 });
  assert.deepEqual(storage.corsTabs, []);
  headers = await headerValues(listeners, 5);
  assert.equal(headers['access-control-allow-origin'], undefined);

  const restored = loadBackground({
    tabLevels: {},
    autoTabs: [],
    normalizeTabs: [7],
    corsTabs: [7],
  });
  await settle();
  state = await getState(restored.listeners, 7);
  assert.deepEqual(state, { level: 100, auto: false, normalize: true });
  headers = await headerValues(restored.listeners, 7);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');
  await restored.listeners.message({ type: 'get-level' }, { tab: { id: 7 }, frameId: 0 });
  assert.deepEqual(restored.storage.corsTabs, [7]);
  assert.equal(restored.badges.get(7).text, 'NORM');

  const normalizeOnly = loadBackground({ tabLevels: {}, normalizeTabs: [8], corsTabs: [] });
  await settle();
  headers = await headerValues(normalizeOnly.listeners, 8);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');
});

test('background keeps manual level while Auto and Normalize toggle and broadcasts changes', async () => {
  const { storage, listeners, badges, tabMessages, runtimeMessages } = loadBackground();
  await settle();

  await listeners.message(
    { type: 'set-state', tabId: 9, level: 250, auto: false, normalize: false },
    {},
  );
  assert.equal(storage.tabLevels['9'], 250);
  assert.equal(badges.get(9).text, '250%');

  await listeners.message(
    { type: 'set-state', tabId: 9, level: 250, auto: false, normalize: true },
    {},
  );
  assert.equal(storage.tabLevels['9'], 250);
  assert.deepEqual(storage.normalizeTabs, [9]);
  assert.equal(badges.get(9).text, '250%');
  assert.deepEqual(tabMessages.at(-1), {
    tabId: 9,
    message: { type: 'state-changed', level: 250, auto: false, normalize: true },
  });
  assert.deepEqual(runtimeMessages.at(-1), {
    type: 'state-changed',
    tabId: 9,
    level: 250,
    auto: false,
    normalize: true,
  });

  await listeners.message(
    { type: 'set-state', tabId: 9, level: 250, auto: true, normalize: true },
    {},
  );
  assert.equal(storage.tabLevels['9'], 250);
  assert.deepEqual(storage.autoTabs, [9]);
  assert.equal(badges.get(9).text, 'AUTO');
  assert.deepEqual(tabMessages.at(-1), {
    tabId: 9,
    message: { type: 'state-changed', level: 250, auto: true, normalize: true },
  });
  assert.deepEqual(runtimeMessages.at(-1), {
    type: 'state-changed',
    tabId: 9,
    level: 250,
    auto: true,
    normalize: true,
  });

  const broadcastCount = runtimeMessages.length;
  await listeners.message(
    { type: 'set-state', tabId: 9, level: 250, auto: true, normalize: true },
    {},
  );
  assert.equal(runtimeMessages.length, broadcastCount);

  await listeners.message(
    { type: 'set-state', tabId: 9, level: 250, auto: false, normalize: false },
    {},
  );
  assert.deepEqual(storage.autoTabs, []);
  assert.deepEqual(storage.normalizeTabs, []);
  assert.equal(storage.tabLevels['9'], 250);
  assert.equal(badges.get(9).text, '250%');

  await listeners.message(
    { type: 'set-state', tabId: 9, level: 100, auto: false, normalize: true },
    {},
  );
  assert.deepEqual(storage.tabLevels, {});
  assert.deepEqual(storage.normalizeTabs, [9]);
  assert.equal(badges.get(9).text, 'NORM');
  assert.deepEqual(await getState(listeners, 9), {
    level: 100,
    auto: false,
    normalize: true,
  });

  await listeners.message(
    { type: 'set-state', tabId: 9, level: 0, auto: false, normalize: false },
    {},
  );
  assert.equal(storage.tabLevels['9'], 0);
  assert.equal(badges.get(9).text, '0%');
  assert.deepEqual(await getState(listeners, 9), {
    level: 0,
    auto: false,
    normalize: false,
  });

  await listeners.message(
    { type: 'set-state', tabId: 9, level: 100, auto: false, normalize: false },
    {},
  );
  assert.deepEqual(storage.tabLevels, {});
  assert.equal(badges.get(9).text, '');
});

test('background removes level, Auto, Normalize, and CORS state when a tab closes', async () => {
  const { storage, listeners } = loadBackground();
  await settle();

  await listeners.message(
    { type: 'set-state', tabId: 10, level: 300, auto: true, normalize: true },
    {},
  );
  assert.equal(storage.tabLevels['10'], 300);
  assert.deepEqual(storage.autoTabs, [10]);
  assert.deepEqual(storage.normalizeTabs, [10]);
  assert.deepEqual(storage.corsTabs, [10]);

  await listeners.tabRemoved(10);
  assert.deepEqual(storage.tabLevels, {});
  assert.deepEqual(storage.autoTabs, []);
  assert.deepEqual(storage.normalizeTabs, []);
  assert.deepEqual(storage.corsTabs, []);
  assert.deepEqual(await getState(listeners, 10), {
    level: 100,
    auto: false,
    normalize: false,
  });
  const headers = await headerValues(listeners, 10);
  assert.equal(headers['access-control-allow-origin'], undefined);
});

test('background compares dotted versions numerically and ignores malformed values', () => {
  const { compareVersions } = loadBackground();

  assert.equal(compareVersions('2.10.0', '2.2.0'), 1);
  assert.equal(compareVersions('2.2.0', '2.10.0'), -1);
  assert.equal(compareVersions('2.2.0', '2.2.0'), 0);
  assert.equal(compareVersions('2.2', '2.2.0'), 0);
  assert.equal(compareVersions('2.3.0', '2.2.0'), 1);
  assert.equal(compareVersions('2.2.0-beta', '2.2.0'), 0);
  assert.equal(compareVersions('', '2.2.0'), 0);
});

test('background get-update-status reports up-to-date and update-available states', async () => {
  const upToDate = loadBackground(
    {},
    { fetch: async () => jsonResponse(updatesData(['2.3.0'])) },
  );
  await settle();
  assert.deepEqual(await requestUpdateStatus(upToDate.listeners), {
    version: '2.3.0',
    status: 'up-to-date',
    latestVersion: '2.3.0',
  });
  assert.equal(upToDate.fetchCalls.length, 1);
  assert.equal(upToDate.fetchCalls[0].url, testUpdateUrl);
  assert.equal(upToDate.fetchCalls[0].init.cache, 'no-cache');
  assert.ok(upToDate.fetchCalls[0].init.signal);

  const available = loadBackground(
    {},
    {
      fetch: async () =>
        jsonResponse(updatesData(['2.2.0', '2.10.0', 'not-a-version', '2.9.0'])),
    },
  );
  await settle();
  assert.deepEqual(await requestUpdateStatus(available.listeners), {
    version: '2.3.0',
    status: 'update-available',
    latestVersion: '2.10.0',
  });

  const ahead = loadBackground(
    {},
    {
      manifest: testManifest({ version: '2.11.0' }),
      fetch: async () => jsonResponse(updatesData(['2.10.0'])),
    },
  );
  await settle();
  assert.deepEqual(await requestUpdateStatus(ahead.listeners), {
    version: '2.11.0',
    status: 'up-to-date',
    latestVersion: '2.10.0',
  });
});

test('background get-update-status degrades to unknown on fetch, HTTP, and JSON failures', async () => {
  const fetches = [
    async () => {
      throw new Error('offline');
    },
    async () => jsonResponse({}, { ok: false, status: 500 }),
    async () => ({
      ok: true,
      status: 200,
      async json() {
        throw new Error('bad json');
      },
    }),
    async () => jsonResponse({ addons: {} }),
    async () => jsonResponse(updatesData(['not-a-version', ''])),
  ];

  for (const fetch of fetches) {
    const background = loadBackground({}, { fetch });
    await settle();
    assert.deepEqual(await requestUpdateStatus(background.listeners), {
      version: '2.3.0',
      status: 'unknown',
      latestVersion: null,
    });
  }

  const missingUrl = loadBackground(
    {},
    {
      manifest: testManifest({ updateUrl: '' }),
      fetch: async () => jsonResponse(updatesData(['2.3.0'])),
    },
  );
  await settle();
  assert.deepEqual(await requestUpdateStatus(missingUrl.listeners), {
    version: '2.3.0',
    status: 'unknown',
    latestVersion: null,
  });
  assert.equal(missingUrl.fetchCalls.length, 0);
});

test('background update check aborts after its timeout', async () => {
  let signal;
  const background = loadBackground(
    {},
    {
      fetch(url, init) {
        signal = init.signal;
        return new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    },
  );
  await settle();

  const pending = requestUpdateStatus(background.listeners);
  await settle();
  assert.ok(signal);
  assert.equal(signal.aborted, false);

  background.timers.runAll();
  assert.deepEqual(await pending, {
    version: '2.3.0',
    status: 'unknown',
    latestVersion: null,
  });
  assert.equal(signal.aborted, true);
});

test('background caches update status and deduplicates in-flight checks', async () => {
  let resolveFirst;
  let calls = 0;
  const background = loadBackground(
    {},
    {
      now: 1000,
      fetch: async () => {
        calls += 1;
        if (calls === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return jsonResponse(updatesData(['2.4.0']));
      },
    },
  );
  await settle();

  const first = requestUpdateStatus(background.listeners);
  const second = requestUpdateStatus(background.listeners);
  await settle();
  assert.equal(background.fetchCalls.length, 1);

  resolveFirst(jsonResponse(updatesData(['2.3.0'])));
  const expected = { version: '2.3.0', status: 'up-to-date', latestVersion: '2.3.0' };
  assert.deepEqual(await first, expected);
  assert.deepEqual(await second, expected);

  assert.deepEqual(await requestUpdateStatus(background.listeners), expected);
  assert.equal(background.fetchCalls.length, 1);

  background.setNow(1000 + 59 * 60 * 1000);
  assert.deepEqual(await requestUpdateStatus(background.listeners), expected);
  assert.equal(background.fetchCalls.length, 1);

  background.setNow(1000 + 61 * 60 * 1000);
  assert.deepEqual(await requestUpdateStatus(background.listeners), {
    version: '2.3.0',
    status: 'update-available',
    latestVersion: '2.4.0',
  });
  assert.equal(background.fetchCalls.length, 2);
});

test('background caches failed update checks for five minutes', async () => {
  let calls = 0;
  const background = loadBackground(
    {},
    {
      now: 0,
      fetch: async () => {
        calls += 1;
        if (calls === 1) throw new Error('offline');
        return jsonResponse(updatesData(['2.3.0']));
      },
    },
  );
  await settle();

  const unknown = { version: '2.3.0', status: 'unknown', latestVersion: null };
  assert.deepEqual(await requestUpdateStatus(background.listeners), unknown);
  assert.equal(background.fetchCalls.length, 1);

  background.setNow(4 * 60 * 1000);
  assert.deepEqual(await requestUpdateStatus(background.listeners), unknown);
  assert.equal(background.fetchCalls.length, 1);

  background.setNow(6 * 60 * 1000);
  assert.deepEqual(await requestUpdateStatus(background.listeners), {
    version: '2.3.0',
    status: 'up-to-date',
    latestVersion: '2.3.0',
  });
  assert.equal(background.fetchCalls.length, 2);
});

test('background compares cached latest version against the live manifest version', async () => {
  const background = loadBackground(
    {},
    {
      now: 0,
      manifest: testManifest({ version: '2.3.0' }),
      fetch: async () => jsonResponse(updatesData(['2.4.0'])),
    },
  );
  await settle();

  assert.deepEqual(await requestUpdateStatus(background.listeners), {
    version: '2.3.0',
    status: 'update-available',
    latestVersion: '2.4.0',
  });
  assert.equal(background.fetchCalls.length, 1);

  background.setManifest(testManifest({ version: '2.4.0' }));
  assert.deepEqual(await requestUpdateStatus(background.listeners), {
    version: '2.4.0',
    status: 'up-to-date',
    latestVersion: '2.4.0',
  });
  assert.equal(background.fetchCalls.length, 1);

  background.setManifest(testManifest({ version: '2.5.0' }));
  assert.deepEqual(await requestUpdateStatus(background.listeners), {
    version: '2.5.0',
    status: 'up-to-date',
    latestVersion: '2.4.0',
  });
  assert.equal(background.fetchCalls.length, 1);
});

class FakeElement extends FakeEventTarget {
  constructor(id, tag = 'div') {
    super();
    this.id = id;
    this.tagName = tag.toUpperCase();
    this.disabled = false;
    this.hidden = false;
    this.textContent = '';
    this.title = '';
    this.value = '';
    this.style = {};
    this.classList = {
      values: new Set(),
      add(name) {
        this.values.add(name);
      },
      contains(name) {
        return this.values.has(name);
      },
    };
    this.attributes = new Map();
    this.focused = false;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  focus() {
    this.focused = true;
  }

  emit(type) {
    this.dispatchEvent({ type, bubbles: false });
  }
}

class FakeInput extends FakeElement {
  constructor(id) {
    super(id, 'input');
    this._value = '100';
  }

  get value() {
    return this._value;
  }

  set value(value) {
    this._value = String(value);
  }

  get valueAsNumber() {
    return Number(this._value);
  }
}

function loadPopup({
  tab = { id: 1, windowId: 1 },
  state = { level: 100, auto: false, normalize: false },
  restricted = false,
  sidebar = false,
  manifest = testManifest(),
  updateStatus = { version: manifest.version, status: 'up-to-date', latestVersion: manifest.version },
} = {}) {
  const elements = {
    level: new FakeInput('level'),
    auto: new FakeElement('auto', 'button'),
    normalize: new FakeElement('normalize', 'button'),
    value: new FakeElement('value', 'output'),
    reset: new FakeElement('reset', 'button'),
    status: new FakeElement('status', 'span'),
    meter: new FakeElement('meter'),
    meterFill: new FakeElement('meterFill'),
    meterPeak: new FakeElement('meterPeak'),
    clip: new FakeElement('clip', 'span'),
    pin: new FakeElement('pin', 'button'),
    repoLink: new FakeElement('repoLink', 'a'),
    versionStatus: new FakeElement('versionStatus', 'a'),
    versionLabel: new FakeElement('versionLabel', 'span'),
    statusIconOk: new FakeElement('statusIconOk', 'span'),
    statusIconUpdate: new FakeElement('statusIconUpdate', 'span'),
    statusIconUnknown: new FakeElement('statusIconUnknown', 'span'),
  };
  elements.reset.disabled = true;
  elements.meterPeak.hidden = true;
  elements.clip.hidden = true;

  const listeners = {};
  const sent = [];
  const tabMessages = [];
  const connections = [];
  const actions = [];
  const updateRequests = [];
  const pendingGetLevel = [];
  let currentManifest = structuredClone(manifest);
  let currentUpdateStatus = { ...updateStatus };
  let currentState = {
    level: state.level,
    auto: state.auto,
    normalize: state.normalize === true,
  };
  let restrictedPage = restricted;
  let deferState = false;

  const document = {
    body: new FakeElement('body', 'body'),
    getElementById(id) {
      return elements[id];
    },
  };

  const window = {
    close() {
      actions.push('window-close');
    },
  };

  let nextFrameId = 1;
  const frames = new Map();

  const context = vm.createContext({
    document,
    window,
    console,
    requestAnimationFrame(callback) {
      const id = nextFrameId;
      nextFrameId += 1;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    },
    browser: {
      extension: {
        getViews({ type }) {
          return sidebar && type === 'sidebar' ? [window] : [];
        },
      },
      sidebarAction: {
        open() {
          actions.push('sidebar-open');
        },
        close() {
          actions.push('sidebar-close');
        },
      },
      runtime: {
        getManifest() {
          return structuredClone(currentManifest);
        },
        onMessage: {
          addListener(listener) {
            listeners.runtimeMessage = listener;
          },
        },
        async sendMessage(message) {
          sent.push({ ...message });
          if (message.type === 'get-update-status') {
            updateRequests.push({ ...message });
            return { ...currentUpdateStatus };
          }
          if (message.type === 'get-level') {
            if (deferState) {
              return new Promise((resolve) => {
                pendingGetLevel.push({ tabId: message.tabId, resolve });
              });
            }
            return { ...currentState };
          }
          if (message.type === 'set-state') {
            currentState = {
              level: message.level,
              auto: message.auto,
              normalize: message.normalize,
            };
            return { ...currentState };
          }
          return undefined;
        },
      },
      tabs: {
        async query() {
          return tab ? [{ ...tab }] : [];
        },
        connect(tabId, options) {
          const port = new FakePort(options?.name);
          port.tabId = tabId;
          port.frameId = options?.frameId;
          connections.push(port);
          return port;
        },
        async sendMessage(tabId, message) {
          tabMessages.push({ tabId, message: { ...message } });
          if (restrictedPage) throw new Error('restricted');
          return { ok: true };
        },
        onActivated: {
          addListener(listener) {
            listeners.activated = listener;
          },
        },
        onUpdated: {
          addListener(listener) {
            listeners.updated = listener;
          },
        },
      },
    },
  });

  vm.runInContext(fs.readFileSync(path.join(root, 'popup.js'), 'utf8'), context, {
    filename: 'popup.js',
  });

  return {
    elements,
    body: document.body,
    listeners,
    sent,
    tabMessages,
    connections,
    actions,
    updateRequests,
    setManifest(value) {
      currentManifest = structuredClone(value);
    },
    setUpdateStatus(value) {
      currentUpdateStatus = { ...value };
    },
    setState(level, auto, normalize = false) {
      currentState = { level, auto, normalize };
    },
    setRestricted(value) {
      restrictedPage = value;
    },
    setDefer(value) {
      deferState = value;
    },
    resolveGetLevel(tabId, level, auto, normalize = false) {
      const index = pendingGetLevel.findIndex((entry) => entry.tabId === tabId);
      if (index < 0) return false;
      const [entry] = pendingGetLevel.splice(index, 1);
      entry.resolve({ level, auto, normalize });
      return true;
    },
    tickFrame(now = 0) {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(now);
    },
    frameCount() {
      return frames.size;
    },
    getState() {
      return { ...currentState };
    },
  };
}

async function loadPopupReady(options) {
  const popup = loadPopup(options);
  await settle();
  await settle();
  return popup;
}

test('popup renders Auto, preserves the manual value, and re-enables the slider when off', async () => {
  const popup = await loadPopupReady({ state: { level: 250, auto: true } });
  const { elements, sent } = popup;

  assert.equal(elements.level.value, '250');
  assert.equal(elements.level.disabled, true);
  assert.equal(elements.value.value, 'Auto');
  assert.equal(elements.auto.getAttribute('aria-pressed'), 'true');
  assert.equal(elements.auto.disabled, false);
  assert.equal(elements.reset.disabled, false);

  elements.auto.emit('click');
  await settle();

  const setState = sent.filter((message) => message.type === 'set-state').at(-1);
  assert.deepEqual({ level: setState.level, auto: setState.auto }, { level: 250, auto: false });
  assert.equal(elements.level.value, '250');
  assert.equal(elements.level.disabled, false);
  assert.equal(elements.value.value, '250%');
  assert.equal(elements.auto.getAttribute('aria-pressed'), 'false');
  assert.equal(elements.reset.disabled, false);
});

test('popup Reset turns Auto off and returns the manual level to 100%', async () => {
  const popup = await loadPopupReady({ state: { level: 100, auto: true } });
  const { elements, sent } = popup;

  assert.equal(elements.reset.disabled, false);
  elements.reset.emit('click');
  await settle();

  const setState = sent.filter((message) => message.type === 'set-state').at(-1);
  assert.deepEqual({ level: setState.level, auto: setState.auto }, { level: 100, auto: false });
  assert.equal(elements.auto.getAttribute('aria-pressed'), 'false');
  assert.equal(elements.level.disabled, false);
  assert.equal(elements.level.value, '100');
  assert.equal(elements.value.value, '100%');
  assert.equal(elements.reset.disabled, true);

  const manual = await loadPopupReady({ state: { level: 50, auto: false } });
  assert.equal(manual.elements.reset.disabled, false);
});

test('popup disables Auto, slider, and Reset on restricted pages', async () => {
  const popup = await loadPopupReady({
    state: { level: 300, auto: true },
    restricted: true,
  });
  const { elements, listeners, connections } = popup;

  assert.equal(elements.level.disabled, true);
  assert.equal(elements.auto.disabled, true);
  assert.equal(elements.reset.disabled, true);
  assert.equal(elements.pin.disabled, false);
  assert.equal(elements.status.textContent, 'Unavailable on this page.');

  listeners.runtimeMessage(
    {
      type: 'frame-status',
      playing: 1,
      compatible: 1,
      metered: 0,
      unroutedCors: 0,
      restrictedAfterRouting: false,
      suspended: false,
    },
    { tab: { id: 1 }, frameId: 0 },
  );
  assert.equal(connections.length, 0);
  assert.equal(elements.status.textContent, 'Unavailable on this page.');
});

test('popup syncs Auto and level from cross-view broadcasts', async () => {
  const popup = await loadPopupReady({ state: { level: 100, auto: false } });
  const { elements, listeners } = popup;

  assert.equal(elements.level.disabled, false);
  assert.equal(elements.value.value, '100%');

  listeners.runtimeMessage(
    { type: 'state-changed', tabId: 1, level: 300, auto: true, normalize: false },
    {},
  );
  assert.equal(elements.level.value, '300');
  assert.equal(elements.level.disabled, true);
  assert.equal(elements.value.value, 'Auto');
  assert.equal(elements.auto.getAttribute('aria-pressed'), 'true');

  listeners.runtimeMessage(
    { type: 'state-changed', tabId: 99, level: 50, auto: false, normalize: false },
    {},
  );
  assert.equal(elements.level.value, '300');
  assert.equal(elements.value.value, 'Auto');

  listeners.runtimeMessage(
    { type: 'state-changed', tabId: 1, level: 300, auto: false, normalize: false },
    {},
  );
  assert.equal(elements.level.disabled, false);
  assert.equal(elements.value.value, '300%');
  assert.equal(elements.auto.getAttribute('aria-pressed'), 'false');

  listeners.runtimeMessage(
    {
      type: 'frame-status',
      playing: 1,
      compatible: 1,
      restrictedAfterRouting: false,
      suspended: true,
    },
    { tab: { id: 1 }, frameId: 0 },
  );
  assert.equal(elements.status.textContent, 'Click the player to enable audio processing.');
});

test('popup re-syncs state on tab switches and reloads', async () => {
  const popup = await loadPopupReady({ state: { level: 100, auto: false } });
  const { elements, listeners, sent, tabMessages } = popup;

  popup.setState(75, false);
  listeners.activated({ tabId: 2, windowId: 1 });
  await settle();
  await settle();

  assert.equal(elements.level.value, '75');
  assert.equal(elements.level.disabled, false);
  assert.equal(elements.value.value, '75%');
  assert.ok(sent.some((message) => message.type === 'get-level' && message.tabId === 2));
  assert.ok(tabMessages.some((entry) => entry.tabId === 2 && entry.message.type === 'query-status'));

  popup.setState(75, true);
  listeners.updated(2, { status: 'complete' });
  await settle();
  await settle();

  assert.equal(elements.level.value, '75');
  assert.equal(elements.level.disabled, true);
  assert.equal(elements.value.value, 'Auto');
  assert.equal(elements.auto.getAttribute('aria-pressed'), 'true');

  popup.setState(75, false);
  listeners.updated(2, { status: 'loading' });
  await settle();
  await settle();
  assert.equal(elements.level.disabled, false);
  assert.equal(elements.value.value, '75%');

  const getLevelCount = sent.filter((message) => message.type === 'get-level').length;
  listeners.activated({ tabId: 3, windowId: 2 });
  await settle();
  assert.equal(sent.filter((message) => message.type === 'get-level').length, getLevelCount);
});

test('popup markup places Normalize beside Auto and status on its own row', () => {
  const html = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');

  assert.match(html, /id="auto"[\s\S]*id="normalize"[\s\S]*id="reset"/);
  assert.match(html, /id="normalize"[^>]*aria-pressed="false"/);
  assert.match(html, /id="status"[^>]*role="status"/);
  assert.match(html, /\.controls\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(html, /#pin\s*\{[^}]*margin-left:\s*auto/);
  assert.match(html, /#status:empty\s*\{\s*display:\s*none/);
});

test('popup Normalize toggle keeps the manual slider usable and resets all state', async () => {
  const popup = await loadPopupReady({
    state: { level: 100, auto: false, normalize: true },
  });
  const { elements, listeners, sent } = popup;

  assert.equal(elements.normalize.getAttribute('aria-pressed'), 'true');
  assert.equal(elements.normalize.disabled, false);
  assert.equal(elements.level.hidden, false);
  assert.equal(elements.level.disabled, false);
  assert.equal(elements.value.value, '100%');
  assert.equal(elements.reset.disabled, false);

  elements.normalize.emit('click');
  await settle();
  let setState = sent.filter((message) => message.type === 'set-state').at(-1);
  assert.deepEqual(
    { level: setState.level, auto: setState.auto, normalize: setState.normalize },
    { level: 100, auto: false, normalize: false },
  );
  assert.equal(elements.normalize.getAttribute('aria-pressed'), 'false');
  assert.equal(elements.reset.disabled, true);

  elements.auto.emit('click');
  await settle();
  setState = sent.filter((message) => message.type === 'set-state').at(-1);
  assert.deepEqual(
    { level: setState.level, auto: setState.auto, normalize: setState.normalize },
    { level: 100, auto: true, normalize: false },
  );
  assert.equal(elements.level.hidden, true);

  listeners.runtimeMessage(
    { type: 'state-changed', tabId: 1, level: 50, auto: false, normalize: true },
    {},
  );
  assert.equal(elements.level.hidden, false);
  assert.equal(elements.level.disabled, false);
  assert.equal(elements.level.value, '50');
  assert.equal(elements.normalize.getAttribute('aria-pressed'), 'true');
  assert.equal(elements.reset.disabled, false);

  elements.reset.emit('click');
  await settle();
  setState = sent.filter((message) => message.type === 'set-state').at(-1);
  assert.deepEqual(
    { level: setState.level, auto: setState.auto, normalize: setState.normalize },
    { level: 100, auto: false, normalize: false },
  );
  assert.equal(elements.normalize.getAttribute('aria-pressed'), 'false');
  assert.equal(elements.level.hidden, false);
  assert.equal(elements.level.disabled, false);
  assert.equal(elements.reset.disabled, true);
});

test('popup treats Normalize as active processing and syncs it from broadcasts', async () => {
  const popup = await loadPopupReady({
    state: { level: 100, auto: false, normalize: true },
  });
  const { elements, listeners } = popup;
  const sender = { tab: { id: 1 }, frameId: 0 };

  elements.normalize.setAttribute('aria-pressed', 'true');
  listeners.runtimeMessage(
    {
      type: 'frame-status',
      playing: 1,
      compatible: 1,
      metered: 0,
      unroutedCors: 0,
      restrictedAfterRouting: false,
      suspended: true,
    },
    sender,
  );
  assert.equal(elements.status.textContent, 'Click the player to enable audio processing.');

  listeners.runtimeMessage(
    { type: 'state-changed', tabId: 1, level: 100, auto: false, normalize: false },
    {},
  );
  assert.equal(elements.normalize.getAttribute('aria-pressed'), 'false');
  assert.equal(elements.status.textContent, 'Click the player to enable live metering.');

  listeners.runtimeMessage(
    { type: 'state-changed', tabId: 1, level: 100, auto: false, normalize: true },
    {},
  );
  assert.equal(elements.normalize.getAttribute('aria-pressed'), 'true');
  assert.equal(elements.reset.disabled, false);
  assert.equal(elements.status.textContent, 'Click the player to enable audio processing.');

  listeners.runtimeMessage(
    {
      type: 'frame-status',
      playing: 1,
      compatible: 1,
      metered: 0,
      unroutedCors: 1,
      restrictedAfterRouting: false,
      suspended: false,
    },
    sender,
  );
  assert.equal(elements.status.textContent, '');
});

test('popup disables Normalize alongside Auto and Reset on restricted pages', async () => {
  const popup = await loadPopupReady({
    state: { level: 100, auto: false, normalize: true },
    restricted: true,
  });
  const { elements } = popup;

  assert.equal(elements.normalize.disabled, true);
  assert.equal(elements.auto.disabled, true);
  assert.equal(elements.level.disabled, true);
  assert.equal(elements.reset.disabled, true);
  assert.equal(elements.status.textContent, 'Unavailable on this page.');
});

test('popup renders version and an up-to-date footer immediately on load', async () => {
  const immediate = loadPopup();
  assert.equal(immediate.elements.versionLabel.textContent, 'v2.3.0');
  assert.equal(immediate.elements.repoLink.getAttribute('href'), testHomepage);
  assert.equal(immediate.elements.statusIconUnknown.hidden, false);
  assert.equal(immediate.elements.versionStatus.getAttribute('href'), null);

  const popup = await loadPopupReady();
  const { elements, updateRequests } = popup;

  assert.equal(elements.versionLabel.textContent, 'v2.3.0');
  assert.equal(elements.repoLink.getAttribute('href'), testHomepage);
  assert.equal(elements.statusIconOk.hidden, false);
  assert.equal(elements.statusIconUpdate.hidden, true);
  assert.equal(elements.statusIconUnknown.hidden, true);
  assert.equal(elements.versionStatus.getAttribute('href'), null);
  assert.equal(elements.versionStatus.title, 'Up to date (v2.3.0)');
  assert.equal(elements.statusIconOk.title, 'Up to date (v2.3.0)');
  assert.equal(updateRequests.length, 1);
  assert.deepEqual(updateRequests[0], { type: 'get-update-status' });
});

test('popup links an available update to the latest release', async () => {
  const popup = await loadPopupReady({
    updateStatus: { version: '2.3.0', status: 'update-available', latestVersion: '2.4.0' },
  });
  const { elements } = popup;

  assert.equal(elements.versionLabel.textContent, 'v2.3.0');
  assert.equal(elements.statusIconUpdate.hidden, false);
  assert.equal(elements.statusIconOk.hidden, true);
  assert.equal(elements.statusIconUnknown.hidden, true);
  assert.equal(elements.versionStatus.getAttribute('href'), `${testHomepage}/releases/latest`);
  assert.equal(elements.versionStatus.title, 'Update available: v2.4.0');
  assert.equal(elements.statusIconUpdate.title, 'Update available: v2.4.0');
});

test('popup shows a neutral footer when update status is unknown', async () => {
  const popup = await loadPopupReady({
    updateStatus: { version: '2.3.0', status: 'unknown', latestVersion: null },
  });
  const { elements } = popup;

  assert.equal(elements.versionLabel.textContent, 'v2.3.0');
  assert.equal(elements.statusIconUnknown.hidden, false);
  assert.equal(elements.statusIconOk.hidden, true);
  assert.equal(elements.statusIconUpdate.hidden, true);
  assert.equal(elements.versionStatus.getAttribute('href'), null);
  assert.equal(elements.versionStatus.title, 'Could not check for updates');
  assert.equal(elements.statusIconUnknown.title, 'Could not check for updates');
});

test('popup checks update status once and keeps the footer active on restricted pages', async () => {
  const popup = await loadPopupReady({
    state: { level: 300, auto: true },
    restricted: true,
    updateStatus: { version: '2.3.0', status: 'update-available', latestVersion: '2.4.0' },
  });
  const { elements, listeners, updateRequests } = popup;

  assert.equal(updateRequests.length, 1);
  assert.equal(elements.versionLabel.textContent, 'v2.3.0');
  assert.equal(elements.repoLink.getAttribute('href'), testHomepage);
  assert.equal(elements.statusIconUpdate.hidden, false);
  assert.equal(elements.versionStatus.getAttribute('href'), `${testHomepage}/releases/latest`);
  assert.equal(elements.status.textContent, 'Unavailable on this page.');
  assert.equal(elements.level.hidden, true);

  popup.setState(80, false);
  listeners.activated({ tabId: 2, windowId: 1 });
  await settle();
  await settle();

  assert.equal(updateRequests.length, 1);
  assert.equal(elements.versionLabel.textContent, 'v2.3.0');
  assert.equal(elements.repoLink.getAttribute('href'), testHomepage);
  assert.equal(elements.statusIconUpdate.hidden, false);
  assert.equal(elements.versionStatus.getAttribute('href'), `${testHomepage}/releases/latest`);
});

test('popup hides the manual slider in Auto mode without losing its value or the meter', async () => {
  const popup = await loadPopupReady({ state: { level: 250, auto: true } });
  const { elements, listeners } = popup;

  assert.equal(elements.level.hidden, true);
  assert.equal(elements.level.disabled, true);
  assert.equal(elements.level.value, '250');
  assert.equal(elements.value.value, 'Auto');
  assert.equal(elements.meter.hidden, false);

  elements.auto.emit('click');
  await settle();
  assert.equal(elements.level.hidden, false);
  assert.equal(elements.level.disabled, false);
  assert.equal(elements.level.value, '250');
  assert.equal(elements.meter.hidden, false);

  listeners.runtimeMessage(
    { type: 'state-changed', tabId: 1, level: 250, auto: true, normalize: false },
    {},
  );
  assert.equal(elements.level.hidden, true);
  assert.equal(elements.level.disabled, true);
  assert.equal(elements.level.value, '250');
  assert.equal(elements.meter.hidden, false);

  elements.reset.emit('click');
  await settle();
  assert.equal(elements.level.hidden, false);
  assert.equal(elements.level.disabled, false);
  assert.equal(elements.level.value, '100');
  assert.equal(elements.meter.hidden, false);

  popup.setState(300, true);
  listeners.activated({ tabId: 2, windowId: 1 });
  await settle();
  await settle();
  assert.equal(elements.level.hidden, true);
  assert.equal(elements.level.value, '300');
  assert.equal(elements.meter.hidden, false);

  popup.setState(75, false);
  listeners.updated(2, { status: 'complete' });
  await settle();
  await settle();
  assert.equal(elements.level.hidden, false);
  assert.equal(elements.level.value, '75');
  assert.equal(elements.meter.hidden, false);
});

function meterPercent(element) {
  const match = /^inset\(0 ([\d.e+-]+)% 0 0\)$/.exec(element.style.clipPath ?? '');
  assert.ok(match, `unexpected meter clip path: ${element.style.clipPath}`);
  return 100 - Number(match[1]);
}

test('popup maps meter peaks to a fixed -60 dBFS to 0 dBFS scale', async () => {
  const popup = await loadPopupReady();
  const { elements, listeners, connections } = popup;

  listeners.runtimeMessage(
    {
      type: 'frame-status',
      playing: 1,
      compatible: 1,
      metered: 1,
      unroutedCors: 0,
      restrictedAfterRouting: false,
      suspended: false,
    },
    { tab: { id: 1 }, frameId: 0 },
  );
  assert.equal(connections.length, 1);
  const port = connections[0];

  port.emitMessage({ peak: 0.001 });
  popup.tickFrame(0);
  assert.equal(meterPercent(elements.meterFill), 0);
  assert.equal(elements.clip.hidden, true);

  port.emitMessage({ peak: 10 ** (-12 / 20) });
  popup.tickFrame(16);
  assert.ok(Math.abs(meterPercent(elements.meterFill) - 80) < 1e-6);

  port.emitMessage({ peak: 10 ** (-3 / 20) });
  popup.tickFrame(32);
  assert.ok(Math.abs(meterPercent(elements.meterFill) - 95) < 1e-6);

  port.emitMessage({ peak: 1 });
  popup.tickFrame(48);
  assert.ok(Math.abs(meterPercent(elements.meterFill) - 100) < 1e-6);
  assert.equal(elements.clip.hidden, false);
  assert.equal(elements.meter.getAttribute('aria-valuenow'), '0');
});

test('popup aggregates per-frame peaks and clears stale frame state on disconnect', async () => {
  const popup = await loadPopupReady();
  const { elements, listeners, connections } = popup;

  listeners.runtimeMessage(
    {
      type: 'frame-status',
      playing: 0,
      compatible: 0,
      metered: 0,
      unroutedCors: 0,
      restrictedAfterRouting: false,
      suspended: false,
    },
    { tab: { id: 1 }, frameId: 0 },
  );
  listeners.runtimeMessage(
    {
      type: 'frame-status',
      playing: 1,
      compatible: 1,
      metered: 1,
      unroutedCors: 0,
      restrictedAfterRouting: false,
      suspended: false,
    },
    { tab: { id: 1 }, frameId: 1 },
  );
  assert.equal(connections.length, 2);

  connections[1].emitMessage({ peak: 1.2 });
  popup.tickFrame(0);
  assert.equal(meterPercent(elements.meterFill), 100);
  assert.equal(elements.clip.hidden, false);
  assert.equal(elements.meterPeak.hidden, false);

  connections[1].disconnect();
  assert.equal(elements.status.textContent, 'Start audio or video to hear the adjustment.');
  assert.equal(meterPercent(elements.meterFill), 0);
  assert.equal(elements.meterPeak.hidden, true);
  assert.equal(elements.clip.hidden, true);

  connections[0].emitMessage({ peak: 0.5 });
  popup.tickFrame(16);
  assert.ok(
    Math.abs(meterPercent(elements.meterFill) - ((20 * Math.log10(0.5) + 60) / 60) * 100) < 1e-6,
  );
});

test('popup shows unboosted metering hints for suspended and cross-origin audio', async () => {
  const popup = await loadPopupReady();
  const { elements, listeners } = popup;
  const sender = { tab: { id: 1 }, frameId: 0 };

  listeners.runtimeMessage(
    {
      type: 'frame-status',
      playing: 1,
      compatible: 1,
      metered: 0,
      unroutedCors: 0,
      restrictedAfterRouting: false,
      suspended: true,
    },
    sender,
  );
  assert.equal(elements.status.textContent, 'Click the player to enable live metering.');

  listeners.runtimeMessage(
    {
      type: 'frame-status',
      playing: 1,
      compatible: 1,
      metered: 0,
      unroutedCors: 1,
      restrictedAfterRouting: false,
      suspended: false,
    },
    sender,
  );
  assert.equal(elements.status.textContent, 'Adjust volume to meter cross-origin audio.');

  listeners.runtimeMessage(
    { type: 'state-changed', tabId: 1, level: 200, auto: false, normalize: false },
    {},
  );
  assert.equal(elements.status.textContent, '');

  listeners.runtimeMessage(
    {
      type: 'frame-status',
      playing: 1,
      compatible: 1,
      metered: 0,
      unroutedCors: 1,
      restrictedAfterRouting: false,
      suspended: true,
    },
    sender,
  );
  assert.equal(elements.status.textContent, 'Click the player to enable audio processing.');
});

test('popup Pin opens the sidebar synchronously and Unpin closes it', async () => {
  const popup = await loadPopupReady();
  const { elements, actions } = popup;

  assert.equal(elements.pin.textContent, 'Pin');
  assert.equal(elements.pin.disabled, false);
  elements.pin.emit('click');
  assert.deepEqual(actions, ['sidebar-open', 'window-close']);

  const sidebar = await loadPopupReady({ sidebar: true });
  assert.equal(sidebar.elements.pin.textContent, 'Unpin');
  assert.equal(sidebar.body.classList.contains('sidebar'), true);
  sidebar.elements.pin.emit('click');
  assert.deepEqual(sidebar.actions, ['sidebar-close']);

  const restricted = await loadPopupReady({ sidebar: true, restricted: true });
  assert.equal(restricted.elements.pin.disabled, false);
  assert.equal(restricted.elements.level.disabled, true);
  restricted.elements.pin.emit('click');
  assert.deepEqual(restricted.actions, ['sidebar-close']);
});

test('popup resets meter state on rapid tab switches and ignores stale responses', async () => {
  const popup = await loadPopupReady();
  const { elements, listeners, connections } = popup;

  listeners.runtimeMessage(
    {
      type: 'frame-status',
      playing: 1,
      compatible: 1,
      metered: 1,
      unroutedCors: 0,
      restrictedAfterRouting: false,
      suspended: false,
    },
    { tab: { id: 1 }, frameId: 0 },
  );
  connections[0].emitMessage({ peak: 1 });
  popup.tickFrame(0);
  assert.equal(elements.clip.hidden, false);
  assert.notEqual(popup.frameCount(), 0);

  popup.setDefer(true);
  popup.setState(50, false);
  listeners.activated({ tabId: 2, windowId: 1 });
  assert.equal(connections[0].disconnected, true);
  assert.equal(popup.frameCount(), 0);
  assert.equal(meterPercent(elements.meterFill), 0);
  assert.equal(elements.clip.hidden, true);

  listeners.activated({ tabId: 3, windowId: 1 });
  assert.equal(popup.resolveGetLevel(2, 50, false), true);
  await settle();
  await settle();
  assert.equal(elements.level.value, '100');

  assert.equal(popup.resolveGetLevel(3, 75, true), true);
  await settle();
  await settle();
  assert.equal(elements.level.value, '75');
  assert.equal(elements.level.disabled, true);
  assert.equal(elements.value.value, 'Auto');

  connections[0].emitMessage({ peak: 1 });
  popup.tickFrame(100);
  assert.equal(meterPercent(elements.meterFill), 0);
});

test('content routes detached media players without requiring DOM connection', () => {
  const { content, sent } = loadContent();
  const detached = addPlayingPlayer(content, 'https://site.example/detached.mp3', {
    isConnected: false,
  });
  detached.isConnected = false;

  content.applyState(200, false, false);
  assert.equal(content.routed.has(detached), true);
  const status = sent.filter((message) => message.type === 'frame-status').at(-1);
  assert.equal(status.playing, 1);
  assert.equal(status.compatible, 1);
});

test('background saves per-site settings in local storage and restores them on revisit', async () => {
  const first = loadBackground({}, { tabUrls: { 10: 'https://notebook.google.com/notebook/abc' } });
  await settle();

  await first.listeners.message(
    { type: 'set-state', tabId: 10, level: 100, auto: true, normalize: true },
    {},
  );
  assert.deepEqual(first.localStorage.siteStates, {
    'https://notebook.google.com': { level: 100, auto: true, normalize: true },
  });

  // Closing the tab clears per-tab session state but keeps the saved site preference.
  await first.listeners.tabRemoved(10);
  assert.deepEqual(first.storage.autoTabs, []);
  assert.deepEqual(first.localStorage.siteStates, {
    'https://notebook.google.com': { level: 100, auto: true, normalize: true },
  });

  // Simulating a browser restart (empty session storage, preserved local storage):
  const restarted = loadBackground({}, { localStorage: first.localStorage });
  await settle();

  // Opening the site in a brand-new tab restores the saved Auto + Normalize state and badge.
  const restored = await getState(restarted.listeners, 42, {
    tab: { id: 42 },
    frameId: 0,
    url: 'https://notebook.google.com/notebook/xyz',
  });
  assert.deepEqual(restored, { level: 100, auto: true, normalize: true });
  assert.equal(restarted.badges.get(42).text, 'AUTO');

  // Navigating that same tab to a different site switches to the other site's state (default 100%).
  const otherSite = await getState(restarted.listeners, 42, {
    tab: { id: 42 },
    frameId: 0,
    url: 'https://other.example/watch',
  });
  assert.deepEqual(otherSite, { level: 100, auto: false, normalize: false });
  assert.equal(restarted.badges.get(42).text, '');

  // Navigating back restores notebook.google.com again, and Reset clears the saved site entry.
  const backAgain = await getState(restarted.listeners, 42, {
    tab: { id: 42 },
    frameId: 0,
    url: 'https://notebook.google.com/notebook/xyz',
  });
  assert.deepEqual(backAgain, { level: 100, auto: true, normalize: true });

  await restarted.listeners.message(
    { type: 'set-state', tabId: 42, level: 100, auto: false, normalize: false },
    {},
  );
  assert.deepEqual(restarted.localStorage.siteStates, {});
});

test('popup focuses the slider on open only when enabled and never focuses Auto', async () => {
  const autoPopup = await loadPopupReady({ state: { level: 250, auto: true, normalize: true } });
  assert.equal(autoPopup.elements.auto.getAttribute('aria-pressed'), 'true');
  assert.equal(autoPopup.elements.level.disabled, true);
  assert.equal(autoPopup.elements.auto.focused, false);
  assert.equal(autoPopup.elements.level.focused, false);

  const manualPopup = await loadPopupReady({ state: { level: 100, auto: false } });
  assert.equal(manualPopup.elements.level.disabled, false);
  assert.equal(manualPopup.elements.level.focused, true);
  assert.equal(manualPopup.elements.auto.focused, false);

  const restrictedPopup = await loadPopupReady({
    state: { level: 100, auto: false },
    restricted: true,
  });
  assert.equal(restrictedPopup.elements.level.focused, false);
  assert.equal(restrictedPopup.elements.auto.focused, false);
});

test('manifest version is 2.5.1', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '2.5.1');
});

async function main() {
  let failed = 0;
  for (const entry of tests) {
    try {
      await entry.callback();
      console.log(`ok - ${entry.name}`);
    } catch (error) {
      failed += 1;
      console.error(`not ok - ${entry.name}`);
      console.error(error);
    }
  }

  if (failed) {
    console.error(`${failed} test(s) failed`);
    process.exitCode = 1;
  } else {
    console.log(`${tests.length} tests passed`);
  }
}

void main();
