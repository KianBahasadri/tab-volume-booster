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

function loadContent(state = { level: 100, auto: false }) {
  const timers = new FakeTimers();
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
        onMessage: { addListener() {} },
        sendMessage() {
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
          '  enableCors, refreshPlayers, players, reloading, unavailable, routed,',
          '  applyState, route, startAudio, sampleLoudness, syncLoudnessTimer,',
          '  get auto() { return auto; },',
          '  get normalizerGain() { return normalizerGain; },',
          '  get loudnessTimer() { return loudnessTimer; },',
          '  get audioContext() { return audioContext; },',
          '  get inputAnalyser() { return inputAnalyser; },',
          '  get gain() { return gain; },',
          '  get normalizer() { return normalizer; },',
          '  get limiter() { return limiter; },',
          '  get level() { return level; },',
          '};',
          '})();',
          '',
        ].join('\n'),
    );
  vm.runInContext(source, context, { filename: 'content.js' });

  return { content: context.__content, timers };
}

function addPlayingPlayer(content, url = 'https://site.example/video.mp4', options = {}) {
  const player = new FakeMediaElement(url, {
    time: options.time ?? 10,
    duration: options.duration ?? 60,
    paused: false,
    ...options,
  });
  content.players.add(player);
  return player;
}

function mediaEvent(player, type) {
  player.dispatchEvent({ type, bubbles: false });
}

function manualMeasurement(levelValue, inputDb) {
  const { content } = loadContent();
  addPlayingPlayer(content);
  content.applyState(levelValue, false);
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

test('content routes through a pre-gain analyser, normalizer, and post-gain limiter', () => {
  const { content } = loadContent();
  const player = addPlayingPlayer(content);

  content.applyState(100, true);

  const context = content.audioContext;
  const source = context.nodes.find((node) => node.type === 'source');
  const analyser = content.inputAnalyser;
  const gain = content.gain;
  const normalizer = content.normalizer;
  const limiter = content.limiter;

  assert.equal(source.player, player);
  assert.deepEqual(source.connections, [analyser]);
  assert.deepEqual(analyser.connections, [gain]);
  assert.deepEqual(gain.connections, [normalizer]);
  assert.deepEqual(normalizer.connections, [limiter]);
  assert.deepEqual(limiter.connections, [context.destination]);
  assert.equal(context.nodes.filter((node) => node.type === 'analyser').length, 1);
  assert.equal(context.nodes.filter((node) => node.type === 'compressor').length, 1);
  assert.ok(limiter.threshold.value >= -3 && limiter.threshold.value <= -1.5);
  assert.ok(limiter.ratio.value >= 10);
  assert.ok(limiter.attack.value > 0 && limiter.attack.value <= 0.005);
  assert.equal(content.routed.has(player), true);
  assert.notEqual(content.loudnessTimer, 0);
});

test('content auto gain boosts quiet audio, attenuates loud audio, and caps at 600%', () => {
  const { content } = loadContent();
  const player = addPlayingPlayer(content);
  content.applyState(100, true);
  assert.ok(content.loudnessTimer);
  assert.equal(player.paused, false);

  setAnalyserDb(content.inputAnalyser, -40);
  content.sampleLoudness();
  assert.equal(content.normalizerGain, 6);
  assert.equal(content.normalizer.gain.value, 6);
  assert.equal(content.gain.gain.value, 1);
  assert.equal(content.gain.gain.events.length, 0);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.9);

  setAnalyserDb(content.inputAnalyser, -3);
  content.sampleLoudness();
  assert.equal(content.normalizerGain, 0.25);
  assert.equal(content.normalizer.gain.value, 0.25);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.1);

  setAnalyserDb(content.inputAnalyser, -35);
  content.sampleLoudness();
  assert.ok(content.normalizerGain > 0.25 && content.normalizerGain <= 6);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.9);

  for (let db = -44; db < -20; db += 1) {
    setAnalyserDb(content.inputAnalyser, db);
    content.sampleLoudness();
    assert.ok(content.normalizerGain <= 6);
  }
});

test('content auto gate holds through silence and the deadband avoids jitter', () => {
  const { content } = loadContent();
  addPlayingPlayer(content);
  content.applyState(100, true);

  const normalizer = content.normalizer;
  setAnalyserDb(content.inputAnalyser, -60);
  content.sampleLoudness();
  assert.equal(content.normalizerGain, 1);
  assert.equal(normalizer.gain.value, 1);

  const eventCount = normalizer.gain.events.length;
  setAnalyserDb(content.inputAnalyser, -16);
  content.sampleLoudness();
  assert.equal(content.normalizerGain, 1);
  assert.equal(normalizer.gain.events.length, eventCount);
});

test('content loudness polling runs only while playing and loudness is enabled', () => {
  const { content, timers } = loadContent();
  const player = addPlayingPlayer(content);

  content.applyState(100, true);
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

  content.applyState(100, false);
  assert.equal(content.loudnessTimer, 0);
  assert.equal(timers.intervalCount(), 0);
});

test('content restores manual gain, including strict silence at 0%', () => {
  const { content } = loadContent();
  addPlayingPlayer(content);
  content.applyState(100, true);

  setAnalyserDb(content.inputAnalyser, -40);
  content.sampleLoudness();
  assert.equal(content.normalizer.gain.value, 6);

  content.applyState(100, false);
  assert.equal(content.auto, false);
  assert.equal(content.gain.gain.value, 1);
  assert.equal(content.normalizer.gain.value, 1);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.01);

  content.applyState(0, false);
  assert.equal(content.gain.gain.value, 0);
  assert.equal(content.gain.gain.events.at(-1).type, 'setValueAtTime');
  assert.equal(content.normalizer.gain.value, 1);

  content.applyState(250, false);
  assert.equal(content.gain.gain.value, 2.5);

  content.applyState(0, false);
  assert.equal(content.gain.gain.value, 0);
  content.applyState(0, true);
  assert.equal(content.gain.gain.value, 1);
  assert.equal(content.normalizer.gain.value, 0.25);
  content.applyState(0, false);
  assert.equal(content.gain.gain.value, 0);
});

test('content manual normalization narrows loudness swings and keeps higher levels louder', () => {
  for (const levelValue of [200, 400, 600]) {
    const quiet = manualMeasurement(levelValue, -36);
    const loud = manualMeasurement(levelValue, -12);
    const inputSwing = 24;
    const outputSwing = quiet.outputDb - loud.outputDb;

    assert.ok(quiet.effective <= 6 + 1e-9, `${levelValue}% quiet gain exceeded 6x`);
    assert.ok(loud.effective <= 6 + 1e-9, `${levelValue}% loud gain exceeded 6x`);
    assert.ok(
      outputSwing < inputSwing * 0.6,
      `${levelValue}% reduced a ${inputSwing} dB swing only to ${outputSwing.toFixed(2)} dB`,
    );
    assert.ok(quiet.outputDb < loud.outputDb);
  }

  const outputs = [200, 400, 600].map((levelValue) => manualMeasurement(levelValue, -22).outputDb);
  assert.ok(outputs[0] < outputs[1], `200% output ${outputs[0]} should be below 400%`);
  assert.ok(outputs[1] < outputs[2], `400% output ${outputs[1]} should be below 600%`);
});

test('content manual normalization attacks peaks quickly and releases lifts slowly', () => {
  const { content } = loadContent();
  addPlayingPlayer(content);
  content.applyState(200, false);

  setAnalyserDb(content.inputAnalyser, -40);
  content.sampleLoudness();
  assert.equal(content.normalizerGain, 2.5);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.9);

  setAnalyserDb(content.inputAnalyser, -5);
  content.sampleLoudness();
  assert.ok(content.normalizerGain < 0.5);
  assert.equal(lastTargetEvent(content.normalizer).constant, 0.1);

  const eventCount = content.normalizer.gain.events.length;
  setAnalyserDb(content.inputAnalyser, -7);
  content.sampleLoudness();
  assert.equal(content.normalizer.gain.events.length, eventCount);
});

test('content gates normalization below -45 dBFS even at 600%', () => {
  const { content } = loadContent();
  addPlayingPlayer(content);
  content.applyState(600, false);

  setAnalyserDb(content.inputAnalyser, -10);
  content.sampleLoudness();
  assert.equal(content.normalizerGain, 0.25);

  const eventCount = content.normalizer.gain.events.length;
  setAnalyserDb(content.inputAnalyser, -60);
  content.sampleLoudness();
  assert.equal(content.normalizerGain, 0.25);
  assert.equal(content.normalizer.gain.events.length, eventCount);

  setAnalyserDb(content.inputAnalyser, -44);
  content.sampleLoudness();
  assert.ok(content.normalizerGain > 0.25);
  assert.ok(content.gain.gain.value * content.normalizer.gain.value <= 6 + 1e-9);
});

test('content leaves 0% silent and 100% transparent without idle polling', () => {
  const { content, timers } = loadContent();
  addPlayingPlayer(content);

  content.applyState(300, false);
  assert.equal(timers.intervalCount(), 1);

  content.applyState(0, false);
  assert.equal(content.gain.gain.value, 0);
  assert.equal(content.gain.gain.events.at(-1).type, 'setValueAtTime');
  assert.equal(content.normalizer.gain.value, 1);
  assert.equal(content.loudnessTimer, 0);
  assert.equal(timers.intervalCount(), 0);

  const gainEvents = content.gain.gain.events.length;
  const normalizerEvents = content.normalizer.gain.events.length;
  setAnalyserDb(content.inputAnalyser, -6);
  content.sampleLoudness();
  assert.equal(content.gain.gain.value, 0);
  assert.equal(content.normalizer.gain.value, 1);
  assert.equal(content.gain.gain.events.length, gainEvents);
  assert.equal(content.normalizer.gain.events.length, normalizerEvents);

  content.applyState(100, false);
  assert.equal(content.gain.gain.value, 1);
  assert.equal(content.normalizer.gain.value, 1);
  assert.equal(content.loudnessTimer, 0);
  assert.equal(timers.intervalCount(), 0);
});

test('content preserves effective gain across Manual and Auto handoffs', () => {
  const { content } = loadContent();
  const player = addPlayingPlayer(content, 'https://site.example/video.mp4', { time: 42 });
  content.applyState(200, false);

  setAnalyserDb(content.inputAnalyser, -24);
  content.sampleLoudness();
  const manualEffective = content.gain.gain.value * content.normalizer.gain.value;
  assert.ok(manualEffective > 1);

  content.applyState(100, true);
  assert.equal(content.gain.gain.value, 1);
  assert.equal(content.gain.gain.events.at(-1).type, 'setValueAtTime');
  assert.equal(content.normalizer.gain.events.at(-1).type, 'setValueAtTime');
  assert.ok(Math.abs(content.normalizer.gain.value - manualEffective) < 1e-9);
  assert.ok(
    Math.abs(content.gain.gain.value * content.normalizer.gain.value - manualEffective) < 1e-9,
  );
  assert.notEqual(content.loudnessTimer, 0);

  content.applyState(250, false);
  assert.equal(content.gain.gain.value, 2.5);
  assert.equal(content.gain.gain.events.at(-1).type, 'setValueAtTime');
  assert.equal(content.normalizer.gain.events.at(-1).type, 'setValueAtTime');
  assert.ok(
    Math.abs(content.gain.gain.value * content.normalizer.gain.value - manualEffective) < 1e-9,
  );

  content.applyState(100, false);
  assert.equal(content.gain.gain.value, 1);
  assert.equal(content.normalizer.gain.value, 1);
  assert.equal(content.loudnessTimer, 0);
  assert.equal(player.loadCalls, 0);
  assert.equal(player.currentTime, 42);
  assert.equal(player.playCalls, 0);
});

test('content clamps combined gain immediately when the slider rises', () => {
  const { content } = loadContent();
  addPlayingPlayer(content);
  content.applyState(200, false);

  setAnalyserDb(content.inputAnalyser, -40);
  content.sampleLoudness();
  assert.equal(content.normalizerGain, 2.5);
  assert.equal(content.gain.gain.value * content.normalizer.gain.value, 5);

  content.applyState(600, false);
  assert.equal(content.gain.gain.value, 6);
  assert.equal(content.normalizer.gain.value, 1);
  assert.equal(content.normalizer.gain.events.at(-1).type, 'setValueAtTime');
  assert.equal(content.gain.gain.value * content.normalizer.gain.value, 6);

  setAnalyserDb(content.inputAnalyser, -10);
  content.sampleLoudness();
  assert.ok(content.gain.gain.value * content.normalizer.gain.value <= 6 + 1e-9);
});

test('content mode switches never reload a routed player or reset currentTime', () => {
  const { content } = loadContent();
  const player = addPlayingPlayer(content, 'https://site.example/video.mp4', { time: 42 });

  content.applyState(100, true);
  assert.equal(content.routed.has(player), true);
  assert.equal(player.loadCalls, 0);
  assert.equal(player.currentTime, 42);

  content.applyState(100, false);
  content.applyState(100, true);
  content.applyState(250, true);
  content.applyState(250, false);
  content.applyState(100, true);

  assert.equal(player.loadCalls, 0);
  assert.equal(player.currentTime, 42);
  assert.equal(player.playCalls, 0);
});

test('content enables CORS for Auto once and later mode switches do not reload', () => {
  const { content, timers } = loadContent();
  const player = addPlayingPlayer(content, 'https://cdn.example/video.mp4', { time: 30 });
  player.seekable = new FakeTimeRanges();

  content.applyState(100, true);
  assert.equal(player.loadCalls, 1);
  assert.equal(player.crossOrigin, 'use-credentials');
  assert.equal(content.reloading.has(player), true);

  player.readyState = 2;
  player.seekable = new FakeTimeRanges([[0, 60]]);
  mediaEvent(player, 'loadedmetadata');
  assert.equal(player.currentTime, 30);
  assert.equal(content.reloading.has(player), false);
  assert.equal(content.routed.has(player), true);

  content.applyState(100, false);
  content.applyState(100, true);
  content.applyState(0, false);

  assert.equal(player.loadCalls, 1);
  assert.equal(player.currentTime, 30);
  timers.runAll();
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

function loadBackground(initialStorage = {}) {
  const storage = structuredClone(initialStorage);
  const listeners = {};
  const badges = new Map();
  const tabMessages = [];
  const runtimeMessages = [];

  function badge(tabId) {
    if (!badges.has(tabId)) badges.set(tabId, {});
    return badges.get(tabId);
  }

  const context = vm.createContext({
    URL,
    console,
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

  return { storage, listeners, badges, tabMessages, runtimeMessages };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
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

test('background persists and hydrates Auto state with retained CORS', async () => {
  const { storage, listeners, badges } = loadBackground();
  await settle();

  await listeners.message({ type: 'set-state', tabId: 5, level: 100, auto: true }, {});
  assert.deepEqual(storage.tabLevels, {});
  assert.deepEqual(storage.autoTabs, [5]);
  assert.deepEqual(storage.corsTabs, [5]);
  assert.equal(badges.get(5).text, 'AUTO');
  assert.equal(badges.get(5).background, '#2456a3');

  let state = await getState(listeners, 5);
  assert.deepEqual(state, { level: 100, auto: true });

  await listeners.message({ type: 'get-level' }, { tab: { id: 5 }, frameId: 0 });
  assert.deepEqual(storage.corsTabs, [5]);
  assert.equal(badges.get(5).text, 'AUTO');
  let headers = await headerValues(listeners, 5);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');

  await listeners.message({ type: 'set-state', tabId: 5, level: 100, auto: false }, {});
  assert.deepEqual(storage.autoTabs, []);
  assert.deepEqual(storage.corsTabs, [5]);
  assert.equal(badges.get(5).text, '');
  headers = await headerValues(listeners, 5);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');

  await listeners.message({ type: 'get-level' }, { tab: { id: 5 }, frameId: 0 });
  assert.deepEqual(storage.corsTabs, []);
  headers = await headerValues(listeners, 5);
  assert.equal(headers['access-control-allow-origin'], undefined);

  const restored = loadBackground({ tabLevels: {}, autoTabs: [7], corsTabs: [7] });
  await settle();
  state = await getState(restored.listeners, 7);
  assert.deepEqual(state, { level: 100, auto: true });
  headers = await headerValues(restored.listeners, 7);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');
  await restored.listeners.message({ type: 'get-level' }, { tab: { id: 7 }, frameId: 0 });
  assert.deepEqual(restored.storage.corsTabs, [7]);

  const autoOnly = loadBackground({ tabLevels: {}, autoTabs: [8], corsTabs: [] });
  await settle();
  headers = await headerValues(autoOnly.listeners, 8);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');
});

test('background keeps manual level while Auto is on and broadcasts changes', async () => {
  const { storage, listeners, badges, tabMessages, runtimeMessages } = loadBackground();
  await settle();

  await listeners.message({ type: 'set-state', tabId: 9, level: 250, auto: false }, {});
  assert.equal(storage.tabLevels['9'], 250);
  assert.equal(badges.get(9).text, '250%');

  await listeners.message({ type: 'set-state', tabId: 9, level: 250, auto: true }, {});
  assert.equal(storage.tabLevels['9'], 250);
  assert.deepEqual(storage.autoTabs, [9]);
  assert.equal(badges.get(9).text, 'AUTO');
  assert.deepEqual(tabMessages.at(-1), {
    tabId: 9,
    message: { type: 'state-changed', level: 250, auto: true },
  });
  assert.deepEqual(runtimeMessages.at(-1), {
    type: 'state-changed',
    tabId: 9,
    level: 250,
    auto: true,
  });

  const broadcastCount = runtimeMessages.length;
  await listeners.message({ type: 'set-state', tabId: 9, level: 250, auto: true }, {});
  assert.equal(runtimeMessages.length, broadcastCount);

  await listeners.message({ type: 'set-state', tabId: 9, level: 250, auto: false }, {});
  assert.deepEqual(storage.autoTabs, []);
  assert.equal(storage.tabLevels['9'], 250);
  assert.equal(badges.get(9).text, '250%');

  await listeners.message({ type: 'set-state', tabId: 9, level: 0, auto: false }, {});
  assert.equal(storage.tabLevels['9'], 0);
  assert.equal(badges.get(9).text, '0%');
  assert.deepEqual(await getState(listeners, 9), { level: 0, auto: false });

  await listeners.message({ type: 'set-state', tabId: 9, level: 100, auto: false }, {});
  assert.deepEqual(storage.tabLevels, {});
  assert.equal(badges.get(9).text, '');
});

test('background removes level, Auto, and CORS state when a tab closes', async () => {
  const { storage, listeners } = loadBackground();
  await settle();

  await listeners.message({ type: 'set-state', tabId: 10, level: 300, auto: true }, {});
  assert.equal(storage.tabLevels['10'], 300);
  assert.deepEqual(storage.autoTabs, [10]);
  assert.deepEqual(storage.corsTabs, [10]);

  await listeners.tabRemoved(10);
  assert.deepEqual(storage.tabLevels, {});
  assert.deepEqual(storage.autoTabs, []);
  assert.deepEqual(storage.corsTabs, []);
  assert.deepEqual(await getState(listeners, 10), { level: 100, auto: false });
  const headers = await headerValues(listeners, 10);
  assert.equal(headers['access-control-allow-origin'], undefined);
});

class FakeElement extends FakeEventTarget {
  constructor(id, tag = 'div') {
    super();
    this.id = id;
    this.tagName = tag.toUpperCase();
    this.disabled = false;
    this.textContent = '';
    this.value = '';
    this.attributes = new Map();
    this.focused = false;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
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

function loadPopup({ tab = { id: 1, windowId: 1 }, state = { level: 100, auto: false }, restricted = false } = {}) {
  const elements = {
    level: new FakeInput('level'),
    auto: new FakeElement('auto', 'button'),
    value: new FakeElement('value', 'output'),
    reset: new FakeElement('reset', 'button'),
    status: new FakeElement('status', 'span'),
  };
  elements.reset.disabled = true;

  const listeners = {};
  const sent = [];
  const tabMessages = [];
  let currentState = { level: state.level, auto: state.auto };
  let restrictedPage = restricted;

  const document = {
    getElementById(id) {
      return elements[id];
    },
  };

  const context = vm.createContext({
    document,
    console,
    browser: {
      runtime: {
        onMessage: {
          addListener(listener) {
            listeners.runtimeMessage = listener;
          },
        },
        async sendMessage(message) {
          sent.push({ ...message });
          if (message.type === 'get-level') return { ...currentState };
          if (message.type === 'set-state') {
            currentState = { level: message.level, auto: message.auto };
            return { ...currentState };
          }
          return undefined;
        },
      },
      tabs: {
        async query() {
          return tab ? [{ ...tab }] : [];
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
    listeners,
    sent,
    tabMessages,
    setState(level, auto) {
      currentState = { level, auto };
    },
    setRestricted(value) {
      restrictedPage = value;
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
  const { elements } = popup;

  assert.equal(elements.level.disabled, true);
  assert.equal(elements.auto.disabled, true);
  assert.equal(elements.reset.disabled, true);
  assert.equal(elements.status.textContent, 'Unavailable on this page.');
});

test('popup syncs Auto and level from cross-view broadcasts', async () => {
  const popup = await loadPopupReady({ state: { level: 100, auto: false } });
  const { elements, listeners } = popup;

  assert.equal(elements.level.disabled, false);
  assert.equal(elements.value.value, '100%');

  listeners.runtimeMessage(
    { type: 'state-changed', tabId: 1, level: 300, auto: true },
    {},
  );
  assert.equal(elements.level.value, '300');
  assert.equal(elements.level.disabled, true);
  assert.equal(elements.value.value, 'Auto');
  assert.equal(elements.auto.getAttribute('aria-pressed'), 'true');

  listeners.runtimeMessage(
    { type: 'state-changed', tabId: 99, level: 50, auto: false },
    {},
  );
  assert.equal(elements.level.value, '300');
  assert.equal(elements.value.value, 'Auto');

  listeners.runtimeMessage(
    { type: 'state-changed', tabId: 1, level: 300, auto: false },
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
