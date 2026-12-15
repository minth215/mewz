if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const WHITE_SEMITONES = new Set([0, 2, 4, 5, 7, 9, 11]);
const LOWEST_MIDI = 21; // A0
const HIGHEST_MIDI = 108; // C8
const WHITE_KEY_COUNT = 52;
const DEFAULT_KEY_PX = 36;
// 건반 수 +/− 버튼이 오가는 단계 (보이는 흰 건반 수)
const VISIBLE_STEPS = [10, 14, 17, 21, 24, 28, 31, 35, 42, 52];
const MAX_VOICES = 32;
const STORAGE_KEY = 'dual-piano-settings';

// 컴퓨터 키보드로 연주할 때: 아래 건반은 Z열, 위 건반은 Q열 (물리 키 기준이라 한/영 상태와 무관)
// 각 줄에서 보이는 범위의 첫 번째 C부터 시작한다.
const KEYMAP = {
  lower: ['KeyZ', 'KeyS', 'KeyX', 'KeyD', 'KeyC', 'KeyV', 'KeyG', 'KeyB', 'KeyH', 'KeyN', 'KeyJ', 'KeyM',
    'Comma', 'KeyL', 'Period', 'Semicolon', 'Slash'],
  upper: ['KeyQ', 'Digit2', 'KeyW', 'Digit3', 'KeyE', 'KeyR', 'Digit5', 'KeyT', 'Digit6', 'KeyY', 'Digit7', 'KeyU',
    'KeyI', 'Digit9', 'KeyO', 'Digit0', 'KeyP', 'BracketLeft', 'Equal', 'BracketRight'],
};

const settings = loadSettings();
let sustainOn = false;
let visibleWhite = 21;

function loadSettings() {
  // upperWhite/lowerWhite: 각 줄에서 보이는 첫 흰 건반 (0 = A0), visibleWhite: null이면 화면 폭에 맞춤
  const defaults = { upperWhite: null, lowerWhite: null, visibleWhite: null, labels: true, volume: 0.7 };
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

/* ---------- 건반 그리기 / 보이는 범위 ---------- */

// 흰 건반 순서(0 = A0 … 51 = C8) → MIDI 번호
const WHITE_MIDIS = [];
for (let midi = LOWEST_MIDI; midi <= HIGHEST_MIDI; midi++) {
  if (WHITE_SEMITONES.has(midi % 12)) WHITE_MIDIS.push(midi);
}
const C4_WHITE = WHITE_MIDIS.indexOf(60);

function makeRow(name, settingKey) {
  const el = document.querySelector(`.row[data-row="${name}"]`);
  const navigator = document.querySelector(`.navigator[data-row="${name}"]`);
  return {
    el,
    navigator,
    settingKey,
    strip: el.querySelector('.strip'),
    minimap: navigator.querySelector('.minimap'),
    minimapWindow: navigator.querySelector('.minimap-window'),
    start: 0,
  };
}

const rows = {
  upper: makeRow('upper', 'upperWhite'),
  lower: makeRow('lower', 'lowerWhite'),
};

function noteName(midi) {
  return NOTE_NAMES[midi % 12] + (Math.floor(midi / 12) - 1);
}

// 88건반을 container 안에 그린다. 위치와 폭은 흰 건반 52개 기준 백분율이라 크기가 바뀌어도 다시 그릴 필요가 없다.
function drawKeys(container, keyClass, playable) {
  const whiteWidth = 100 / WHITE_KEY_COUNT;
  const blackWidth = whiteWidth * 0.62;
  let whiteIndex = 0;

  for (let midi = LOWEST_MIDI; midi <= HIGHEST_MIDI; midi++) {
    const semitone = midi % 12;
    const key = document.createElement('div');

    if (WHITE_SEMITONES.has(semitone)) {
      key.className = semitone === 0 ? `${keyClass} white c-key` : `${keyClass} white`;
      key.style.left = `${whiteIndex * whiteWidth}%`;
      key.style.width = `${whiteWidth}%`;
      if (playable) {
        const label = document.createElement('span');
        label.className = 'label';
        label.textContent = semitone === 0 ? noteName(midi) : NOTE_NAMES[semitone];
        key.appendChild(label);
      }
      whiteIndex++;
    } else {
      key.className = `${keyClass} black`;
      key.style.left = `${whiteIndex * whiteWidth - blackWidth / 2}%`;
      key.style.width = `${blackWidth}%`;
    }

    if (playable) key.dataset.midi = String(midi);
    container.appendChild(key);
  }
}

function maxStart() {
  return WHITE_KEY_COUNT - visibleWhite;
}

function applyRow(row) {
  row.strip.style.width = `${(WHITE_KEY_COUNT / visibleWhite) * 100}%`;
  row.strip.style.transform = `translateX(${(-row.start / WHITE_KEY_COUNT) * 100}%)`;
  row.minimapWindow.style.left = `${(row.start / WHITE_KEY_COUNT) * 100}%`;
  row.minimapWindow.style.width = `${(visibleWhite / WHITE_KEY_COUNT) * 100}%`;

  const first = WHITE_MIDIS[row.start];
  const last = WHITE_MIDIS[row.start + visibleWhite - 1];
  row.minimap.setAttribute('aria-valuetext', `${noteName(first)}–${noteName(last)}`);
  row.navigator.querySelector('[data-step="-7"]').disabled = row.start <= 0;
  row.navigator.querySelector('[data-step="7"]').disabled = row.start >= maxStart();
}

function setRowStart(row, value, save = true) {
  row.start = Math.min(Math.max(Math.round(value), 0), maxStart());
  settings[row.settingKey] = row.start;
  applyRow(row);
  if (save) saveSettings();
}

// 보이는 건반 수를 바꿀 때 두 줄 모두 지금 보고 있는 범위의 가운데를 유지한다
function setVisibleWhite(count) {
  const next = Math.min(Math.max(count, VISIBLE_STEPS[0]), WHITE_KEY_COUNT);
  const centers = Object.values(rows).map((row) => row.start + visibleWhite / 2);
  visibleWhite = next;
  Object.values(rows).forEach((row, i) => setRowStart(row, centers[i] - visibleWhite / 2, false));
  updateZoomControls();
}

function autoVisibleWhite() {
  const width = rows.upper.el.querySelector('.keyboard').clientWidth;
  return Math.min(Math.max(Math.round(width / DEFAULT_KEY_PX), VISIBLE_STEPS[0]), WHITE_KEY_COUNT);
}

function handleResize() {
  if (settings.visibleWhite) return;
  const auto = autoVisibleWhite();
  if (auto !== visibleWhite) setVisibleWhite(auto);
}

function initRows() {
  visibleWhite = Math.min(Math.max(settings.visibleWhite || autoVisibleWhite(), VISIBLE_STEPS[0]), WHITE_KEY_COUNT);
  Object.values(rows).forEach((row) => row.strip.classList.add('dragging'));
  setRowStart(rows.upper, settings.upperWhite ?? C4_WHITE, false);
  setRowStart(rows.lower, settings.lowerWhite ?? C4_WHITE - visibleWhite, false);
  updateZoomControls();
  // 처음 위치로 옮기는 동안에는 애니메이션을 끈다
  requestAnimationFrame(() => requestAnimationFrame(() => {
    Object.values(rows).forEach((row) => row.strip.classList.remove('dragging'));
  }));
}

/* ---------- 범위 미니맵 ---------- */

// 미니맵에서 누른 위치를 흰 건반 단위로. 화면을 돌려 보여줄 때는 미니맵의 가로축이 화면의 세로축이다.
function minimapPosition(minimap, event) {
  const rect = minimap.getBoundingClientRect();
  const rotated = document.documentElement.classList.contains('rotated');
  const fraction = rotated
    ? (event.clientY - rect.top) / rect.height
    : (event.clientX - rect.left) / rect.width;
  return fraction * WHITE_KEY_COUNT;
}

Object.values(rows).forEach((row) => {
  drawKeys(row.strip, 'key', true);
  drawKeys(row.navigator.querySelector('.minimap-keys'), 'mini-key', false);

  // 창 안을 잡으면 잡은 지점을 유지한 채 끌고, 창 밖을 누르면 그 위치로 창 가운데를 옮긴다
  let grabOffset = null;

  row.minimap.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    row.minimap.setPointerCapture(event.pointerId);
    const position = minimapPosition(row.minimap, event);
    const inside = position >= row.start && position <= row.start + visibleWhite;
    grabOffset = inside ? position - row.start : visibleWhite / 2;
    setRowStart(row, position - grabOffset, false);
  });

  row.minimap.addEventListener('pointermove', (event) => {
    if (grabOffset === null) return;
    row.strip.classList.add('dragging');
    setRowStart(row, minimapPosition(row.minimap, event) - grabOffset, false);
  });

  const endDrag = () => {
    if (grabOffset === null) return;
    grabOffset = null;
    row.strip.classList.remove('dragging');
    saveSettings();
  };
  row.minimap.addEventListener('pointerup', endDrag);
  row.minimap.addEventListener('pointercancel', endDrag);

  row.navigator.querySelectorAll('.nav-step').forEach((btn) => {
    btn.addEventListener('click', () => setRowStart(row, row.start + Number(btn.dataset.step)));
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
    let base = WHITE_MIDIS[row.start];
    while (base % 12 !== 0) base++;
    return row.strip.querySelector(`.key[data-midi="${base + offset}"]`);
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

const zoomLabel = document.querySelector('.zoom-label');
const zoomButtons = document.querySelectorAll('.zoom-btn');

function updateZoomControls() {
  zoomLabel.textContent = visibleWhite >= WHITE_KEY_COUNT ? '88건반' : `${(visibleWhite / 7).toFixed(1)}옥타브`;
  zoomButtons.forEach((btn) => {
    btn.disabled = btn.dataset.zoom === '1' ? visibleWhite >= WHITE_KEY_COUNT : visibleWhite <= VISIBLE_STEPS[0];
  });
}

zoomButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const more = btn.dataset.zoom === '1';
    const next = more
      ? VISIBLE_STEPS.find((step) => step > visibleWhite)
      : [...VISIBLE_STEPS].reverse().find((step) => step < visibleWhite);
    if (!next) return;
    settings.visibleWhite = next;
    setVisibleWhite(next);
    saveSettings();
  });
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
initRows();
