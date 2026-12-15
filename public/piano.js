if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const WHITE_SEMITONES = new Set([0, 2, 4, 5, 7, 9, 11]);
const MIN_WHITE_KEY_PX = 44;
const MIN_OCTAVE = 1;
const MAX_TOP_OCTAVE = 8;
const MAX_VOICES = 32;
const STORAGE_KEY = 'dual-piano-settings';

// 컴퓨터 키보드로 연주할 때: 아래 건반은 Z열, 위 건반은 Q열 (물리 키 기준이라 한/영 상태와 무관)
const KEYMAP = {
  lower: ['KeyZ', 'KeyS', 'KeyX', 'KeyD', 'KeyC', 'KeyV', 'KeyG', 'KeyB', 'KeyH', 'KeyN', 'KeyJ', 'KeyM',
    'Comma', 'KeyL', 'Period', 'Semicolon', 'Slash'],
  upper: ['KeyQ', 'Digit2', 'KeyW', 'Digit3', 'KeyE', 'KeyR', 'Digit5', 'KeyT', 'Digit6', 'KeyY', 'Digit7', 'KeyU',
    'KeyI', 'Digit9', 'KeyO', 'Digit0', 'KeyP', 'BracketLeft', 'Equal', 'BracketRight'],
};

const settings = loadSettings();
let sustainOn = false;
let octaveCount = 2;

function loadSettings() {
  const defaults = { upperStart: 4, lowerStart: 2, labels: true, volume: 0.7 };
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') };
  } catch {
    return defaults;
  }
}

function saveSettings() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // 저장 불가(사생활 보호 모드 등)여도 동작에는 지장 없음
  }
}

/* ---------- 오디오 ---------- */

const audio = { ctx: null, master: null, wave: null };
const voices = new Set();
const sustainedVoices = new Set();

function initAudio() {
  if (audio.ctx) {
    if (audio.ctx.state !== 'running') audio.ctx.resume();
    return;
  }

  // iOS에서 무음 스위치가 켜져 있어도 소리가 나도록 한다 (Safari 16.4+)
  if (navigator.audioSession) {
    try {
      navigator.audioSession.type = 'playback';
    } catch {
      // 지원하지 않으면 무시
    }
  }

  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx({ latencyHint: 'interactive' });

  const master = ctx.createGain();
  master.gain.value = settings.volume;

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -18;
  compressor.knee.value = 12;
  compressor.ratio.value = 12;
  compressor.attack.value = 0.003;
  compressor.release.value = 0.25;

  master.connect(compressor);
  compressor.connect(ctx.destination);

  // 피아노와 비슷하게 배음이 빠르게 줄어드는 파형
  const harmonics = [0, 1, 0.55, 0.32, 0.2, 0.13, 0.085, 0.055, 0.035, 0.022, 0.014];
  audio.wave = ctx.createPeriodicWave(new Float32Array(harmonics.length), Float32Array.from(harmonics));
  audio.ctx = ctx;
  audio.master = master;

  if (ctx.state !== 'running') ctx.resume();
}

function startVoice(midi) {
  initAudio();
  const { ctx } = audio;

  if (voices.size >= MAX_VOICES) {
    const oldest = voices.values().next().value;
    stopVoice(oldest, 0.01);
  }

  const now = ctx.currentTime;
  const freq = 440 * Math.pow(2, (midi - 69) / 12);
  const pitch = Math.min(Math.max((midi - 21) / 87, 0), 1);
  const decayTc = 1.3 - 1.05 * pitch;
  const peak = 0.22;

  const osc = ctx.createOscillator();
  osc.setPeriodicWave(audio.wave);
  osc.frequency.value = freq;

  const shimmer = ctx.createOscillator();
  shimmer.type = 'sine';
  shimmer.frequency.value = freq;
  shimmer.detune.value = 4;
  const shimmerGain = ctx.createGain();
  shimmerGain.gain.value = 0.25;

  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.Q.value = 0.4;
  filter.frequency.setValueAtTime(Math.min(freq * 12, 16000), now);
  filter.frequency.setTargetAtTime(Math.min(freq * 3, 6000), now, decayTc * 0.4);

  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, now);
  gain.gain.linearRampToValueAtTime(peak, now + 0.004);
  gain.gain.setTargetAtTime(peak * 0.45, now + 0.004, 0.09);
  gain.gain.setTargetAtTime(0.0001, now + 0.25, decayTc);

  osc.connect(filter);
  shimmer.connect(shimmerGain);
  shimmerGain.connect(filter);
  filter.connect(gain);
  gain.connect(audio.master);

  const endAt = now + 0.25 + decayTc * 8;
  osc.start(now);
  shimmer.start(now);
  osc.stop(endAt);
  shimmer.stop(endAt);

  const voice = { gain, oscillators: [osc, shimmer], nodes: [osc, shimmer, shimmerGain, filter, gain], stopped: false };
  osc.onended = () => {
    voice.nodes.forEach((node) => node.disconnect());
    voices.delete(voice);
    sustainedVoices.delete(voice);
  };
  voices.add(voice);
  return voice;
}

function stopVoice(voice, timeConstant = 0.07) {
  if (!voice || voice.stopped) return;
  voice.stopped = true;
  const now = audio.ctx.currentTime;
  const param = voice.gain.gain;
  if (param.cancelAndHoldAtTime) {
    param.cancelAndHoldAtTime(now);
  } else {
    const current = param.value;
    param.cancelScheduledValues(now);
    param.setValueAtTime(current, now);
  }
  param.setTargetAtTime(0, now, timeConstant);
  voice.oscillators.forEach((osc) => {
    try {
      osc.stop(now + timeConstant * 8);
    } catch {
      // 구형 Safari는 stop()을 두 번 부르면 예외를 던진다
    }
  });
  voices.delete(voice);
  sustainedVoices.delete(voice);
}

function setVolume(value) {
  settings.volume = value;
  if (audio.ctx) audio.master.gain.setTargetAtTime(value, audio.ctx.currentTime, 0.02);
}

function setSustain(on) {
  sustainOn = on;
  sustainBtn.setAttribute('aria-pressed', String(on));
  if (!on) {
    [...sustainedVoices].forEach((voice) => stopVoice(voice));
  }
}

/* ---------- 누르기 / 떼기 ---------- */

// 손가락(포인터)이나 컴퓨터 키 하나가 지금 누르고 있는 건반과 소리
const activeSources = new Map();

function setKeyActive(keyEl, delta) {
  keyEl.presses = Math.max((keyEl.presses || 0) + delta, 0);
  keyEl.classList.toggle('active', keyEl.presses > 0);
}

function pressKey(sourceId, keyEl) {
  releaseSource(sourceId);
  const voice = startVoice(Number(keyEl.dataset.midi));
  activeSources.set(sourceId, { keyEl, voice });
  setKeyActive(keyEl, 1);
}

function releaseSource(sourceId) {
  const source = activeSources.get(sourceId);
  if (!source) return;
  activeSources.delete(sourceId);
  setKeyActive(source.keyEl, -1);
  if (sustainOn) {
    sustainedVoices.add(source.voice);
  } else {
    stopVoice(source.voice);
  }
}

function releaseAll() {
  [...activeSources.keys()].forEach(releaseSource);
  pointersDown.clear();
}

/* ---------- 건반 그리기 ---------- */

const rows = {
  upper: { el: document.querySelector('[data-row="upper"]'), settingKey: 'upperStart' },
  lower: { el: document.querySelector('[data-row="lower"]'), settingKey: 'lowerStart' },
};

function maxStartOctave() {
  return MAX_TOP_OCTAVE - octaveCount;
}

function clampStart(value) {
  return Math.min(Math.max(value, MIN_OCTAVE), maxStartOctave());
}

function buildRow(row) {
  const keyboard = row.el.querySelector('.keyboard');
  keyboard.textContent = '';

  const startOctave = settings[row.settingKey];
  const startMidi = 12 * (startOctave + 1);
  const endMidi = startMidi + octaveCount * 12;
  const whiteWidth = 100 / (octaveCount * 7 + 1);
  const blackWidth = whiteWidth * 0.62;
  let whiteIndex = 0;

  for (let midi = startMidi; midi <= endMidi; midi++) {
    const semitone = midi % 12;
    const octave = Math.floor(midi / 12) - 1;
    const key = document.createElement('div');
    key.dataset.midi = String(midi);

    if (WHITE_SEMITONES.has(semitone)) {
      key.className = semitone === 0 ? 'key white c-key' : 'key white';
      key.style.left = `${whiteIndex * whiteWidth}%`;
      key.style.width = `${whiteWidth}%`;
      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = semitone === 0 ? `C${octave}` : NOTE_NAMES[semitone];
      key.appendChild(label);
      whiteIndex++;
    } else {
      key.className = 'key black';
      key.style.left = `${whiteIndex * whiteWidth - blackWidth / 2}%`;
      key.style.width = `${blackWidth}%`;
    }

    keyboard.appendChild(key);
  }

  row.el.querySelector('.octave-label').textContent = `C${startOctave}–C${startOctave + octaveCount}`;
  row.el.querySelector('[data-action="up"]').disabled = startOctave >= maxStartOctave();
  row.el.querySelector('[data-action="down"]').disabled = startOctave <= MIN_OCTAVE;
}

function buildAll() {
  releaseAll();
  Object.values(rows).forEach((row) => {
    settings[row.settingKey] = clampStart(settings[row.settingKey]);
    buildRow(row);
  });
}

function computeOctaveCount() {
  const width = rows.upper.el.querySelector('.keyboard').clientWidth;
  const fit = Math.floor((width / MIN_WHITE_KEY_PX - 1) / 7);
  return Math.min(Math.max(fit, 1), 4);
}

function handleResize() {
  const next = computeOctaveCount();
  if (next !== octaveCount) {
    octaveCount = next;
    buildAll();
  }
}

Object.values(rows).forEach((row) => {
  row.el.querySelectorAll('.octave-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const step = btn.dataset.action === 'up' ? 1 : -1;
      settings[row.settingKey] = clampStart(settings[row.settingKey] + step);
      saveSettings();
      releaseAll();
      buildRow(row);
    });
  });
});

/* ---------- 터치 / 마우스 ---------- */

const keyboardsEl = document.querySelector('.keyboards');
const pointersDown = new Set();

function keyAtPoint(x, y) {
  const el = document.elementFromPoint(x, y);
  return el ? el.closest('.keyboard .key') : null;
}

function tryLockLandscape() {
  const standalone = window.matchMedia('(display-mode: standalone)').matches;
  if (standalone && screen.orientation && screen.orientation.lock) {
    screen.orientation.lock('landscape').catch(() => {});
  }
}

keyboardsEl.addEventListener('pointerdown', (event) => {
  const key = event.target.closest('.key');
  if (!key) return;
  event.preventDefault();
  if (event.target.hasPointerCapture && event.target.hasPointerCapture(event.pointerId)) {
    event.target.releasePointerCapture(event.pointerId);
  }
  tryLockLandscape();
  pointersDown.add(event.pointerId);
  pressKey(`pointer-${event.pointerId}`, key);
});

// 누른 채로 미끄러지면(글리산도) 손가락 아래 건반으로 바뀐다
window.addEventListener('pointermove', (event) => {
  if (!pointersDown.has(event.pointerId)) return;
  const sourceId = `pointer-${event.pointerId}`;
  const key = keyAtPoint(event.clientX, event.clientY);
  const current = activeSources.get(sourceId);
  if (key && (!current || current.keyEl !== key)) {
    pressKey(sourceId, key);
  } else if (!key && current) {
    releaseSource(sourceId);
  }
});

function endPointer(event) {
  pointersDown.delete(event.pointerId);
  releaseSource(`pointer-${event.pointerId}`);
}

window.addEventListener('pointerup', endPointer);
window.addEventListener('pointercancel', endPointer);
keyboardsEl.addEventListener('contextmenu', (event) => event.preventDefault());
document.addEventListener('gesturestart', (event) => event.preventDefault());

/* ---------- 컴퓨터 키보드 ---------- */

function keyForCode(code) {
  for (const [rowName, codes] of Object.entries(KEYMAP)) {
    const offset = codes.indexOf(code);
    if (offset === -1) continue;
    const row = rows[rowName];
    const midi = 12 * (settings[row.settingKey] + 1) + offset;
    return row.el.querySelector(`.key[data-midi="${midi}"]`);
  }
  return null;
}

window.addEventListener('keydown', (event) => {
  if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.target instanceof HTMLInputElement) return;
  const key = keyForCode(event.code);
  if (!key) return;
  event.preventDefault();
  pressKey(`key-${event.code}`, key);
});

window.addEventListener('keyup', (event) => {
  releaseSource(`key-${event.code}`);
});

/* ---------- 툴바 ---------- */

const sustainBtn = document.getElementById('sustain-btn');
const labelsBtn = document.getElementById('labels-btn');
const volumeInput = document.getElementById('volume');

sustainBtn.addEventListener('click', () => setSustain(!sustainOn));

function applyLabels() {
  document.body.classList.toggle('hide-labels', !settings.labels);
  labelsBtn.setAttribute('aria-pressed', String(settings.labels));
}

labelsBtn.addEventListener('click', () => {
  settings.labels = !settings.labels;
  saveSettings();
  applyLabels();
});

volumeInput.value = String(Math.round(settings.volume * 100));
volumeInput.addEventListener('input', () => setVolume(Number(volumeInput.value) / 100));
volumeInput.addEventListener('change', saveSettings);

/* ---------- 앱 상태 ---------- */

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    releaseAll();
    setSustain(false);
  }
});
window.addEventListener('blur', releaseAll);
window.addEventListener('resize', handleResize);
window.addEventListener('orientationchange', handleResize);

applyLabels();
octaveCount = computeOctaveCount();
buildAll();
