if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}

const WHITE_SEMITONES = new Set([0, 2, 4, 5, 7, 9, 11]);
const LOWEST_MIDI = 21; // A0
const HIGHEST_MIDI = 108; // C8
const WHITE_KEY_COUNT = 52;
const DEFAULT_KEY_PX = 36;
// 건반 수 +/− 버튼이 오가는 단계 (보이는 흰 건반 수)
const VISIBLE_STEPS = [10, 14, 17, 21, 24, 28, 31, 35, 42, 52];
const MAX_VOICES = 48;
const MASTER_VOLUME = 0.7;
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
  // tone: 음색(TONES의 키), transpose: 조 옮김 반음 수(-12~12)
  // sustain: 서스테인 페달
  const defaults = { upperWhite: null, lowerWhite: null, visibleWhite: null, tone: 'grand', transpose: 0, sustain: false };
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

const audio = { ctx: null, master: null, waves: null };

// 음색 목록 (메뉴에 나오는 순서)
const TONES = {
  grand: '그랜드 피아노',
  electric: '일렉트릭 피아노',
  organ: '파이프 오르간',
  musicbox: '오르골',
};

const TRANSPOSE_MIN = -12;
const TRANSPOSE_MAX = 12;
const KEY_NAMES = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];

/* ---------- 그랜드 피아노 음원 ---------- */

// 반음 3개 간격(C, D♯, F♯, A)으로 녹음한 29개 음. 나머지 음은 가까운 음의 재생 속도를 바꿔 낸다.
const PIANO_SAMPLE_NAMES = [];
for (let octave = 1; octave <= 7; octave++) {
  ['C', 'Ds', 'Fs', 'A'].forEach((name) => PIANO_SAMPLE_NAMES.push(`${name}${octave}`));
}
PIANO_SAMPLE_NAMES.push('C8');

const piano = { ready: false, samples: [] };

function sampleMidi(name) {
  const base = { C: 0, Ds: 3, Fs: 6, A: 9 }[name.replace(/\d+$/, '')];
  return base + (Number(name.match(/\d+$/)[0]) + 1) * 12;
}

function decodeAudio(ctx, data) {
  // 구형 Safari는 콜백 방식만 지원한다
  return new Promise((resolve, reject) => {
    const result = ctx.decodeAudioData(data, resolve, reject);
    if (result && result.then) result.then(resolve, reject);
  });
}

// 첫 소리가 바로 나도록, 음원 앞의 무음(인코더가 넣는 여백) 길이를 재 둔다
function leadingSilence(buffer) {
  const data = buffer.getChannelData(0);
  let peak = 0;
  for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
  const threshold = peak * 0.02;
  for (let i = 0; i < data.length; i++) {
    if (Math.abs(data[i]) > threshold) return Math.max(i / buffer.sampleRate - 0.002, 0);
  }
  return 0;
}

// 화면을 열자마자 받아 두고, 모두 준비되면 그때부터 녹음 음원으로 소리를 낸다
async function loadPianoSamples() {
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Offline || !window.fetch) return;
  const decoder = new Offline(1, 1, 44100);
  try {
    piano.samples = await Promise.all(
      PIANO_SAMPLE_NAMES.map(async (name) => {
        const response = await fetch(`samples/piano/${name}.mp3`);
        if (!response.ok) throw new Error(`${name}: ${response.status}`);
        const buffer = await decodeAudio(decoder, await response.arrayBuffer());
        return { midi: sampleMidi(name), buffer, offset: leadingSilence(buffer) };
      })
    );
    piano.ready = true;
  } catch (error) {
    // 받지 못하면(오프라인 첫 실행 등) 합성 피아노를 계속 쓴다
    console.warn('피아노 음원을 불러오지 못했습니다', error);
  }
}

function makeWave(ctx, harmonics) {
  return ctx.createPeriodicWave(new Float32Array(harmonics.length), Float32Array.from(harmonics));
}
const voices = new Set();
const sustainedVoices = new Set();

// iOS 오디오 세션은 항상 ambient: 다른 앱(유튜브 뮤직 등)의 음악을 멈추지 않고 섞어서 낸다.
// (대신 무음 모드면 피아노 소리가 나지 않는다. playback으로 하면 무음 모드에서도 나지만 다른 앱 음악을 멈춘다.)
function applyAudioSession() {
  if (!navigator.audioSession) return;
  try {
    if (navigator.audioSession.type !== 'ambient') navigator.audioSession.type = 'ambient';
  } catch {
    // 지원하지 않으면 무시
  }
}

// 오디오 컨텍스트를 버린다. 다음에 건반을 누를 때 새로 만든다.
// iOS는 앱이 백그라운드에 갔다 오거나 다른 앱이 소리를 가져가면 컨텍스트가 멈춘 채(interrupted) 돌아오지 않거나,
// 'running'이라고 하면서도 소리가 나지 않는 경우가 있어 아예 새로 만드는 편이 확실하다.
function discardAudio() {
  if (!audio.ctx) return;
  voices.forEach((voice) => {
    voice.stopped = true;
  });
  voices.clear();
  sustainedVoices.clear();
  const old = audio.ctx;
  audio.ctx = null;
  audio.master = null;
  try {
    old.close().catch(() => {});
  } catch {
    // 이미 닫혔으면 무시
  }
}

function resumeAudio(ctx) {
  const result = ctx.resume();
  if (result && result.catch) result.catch(() => {});
}

function initAudio() {
  // 다른 코드나 iOS가 세션 종류를 바꿔 놓았을 수 있으므로 소리를 낼 때마다 다시 확인한다
  applyAudioSession();
  if (audio.ctx) {
    if (audio.ctx.state === 'interrupted' || audio.ctx.state === 'closed') {
      discardAudio();
    } else {
      if (audio.ctx.state !== 'running') resumeAudio(audio.ctx);
      return;
    }
  }

  applyAudioSession();

  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx({ latencyHint: 'interactive' });

  const master = ctx.createGain();
  master.gain.value = MASTER_VOLUME;

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -18;
  compressor.knee.value = 12;
  compressor.ratio.value = 12;
  compressor.attack.value = 0.003;
  compressor.release.value = 0.25;

  master.connect(compressor);
  compressor.connect(ctx.destination);

  audio.waves = {
    // 파이프 오르간: 기음과 옥타브(2·4·8배음) 위주로 겹친 파형
    organ: makeWave(ctx, [0, 1, 0.7, 0.28, 0.5, 0.1, 0.22, 0, 0.16]),
  };
  audio.ctx = ctx;
  audio.master = master;

  if (ctx.state !== 'running') resumeAudio(ctx);
}

// keyMidi: 누른 건반(조 옮김 전). options.midi를 주면 조 옮김 없이 그 음을 내고(녹음 재생),
// options.tone으로 음색을, options.when으로 시작 시각(AudioContext 시간)을 정할 수 있다.
function startVoice(keyMidi, options = {}) {
  initAudio();
  const { ctx } = audio;

  if (voices.size >= MAX_VOICES) {
    const oldest = voices.values().next().value;
    stopVoice(oldest, 0.01);
  }

  const midi = options.midi != null ? options.midi : keyMidi + settings.transpose;
  const now = Math.max(options.when || 0, ctx.currentTime);
  const freq = 440 * Math.pow(2, (midi - 69) / 12);
  const pitch = Math.min(Math.max((midi - 21) / 87, 0), 1);

  const gain = ctx.createGain();
  gain.connect(audio.master);
  const build = VOICE_BUILDERS[options.tone || settings.tone] || VOICE_BUILDERS.grand;
  const { oscillators, nodes, endAt, release, startOffset } = build(ctx, gain, freq, pitch, now, midi);

  oscillators.forEach((osc) => {
    if (osc instanceof AudioBufferSourceNode) osc.start(now, startOffset || 0);
    else osc.start(now);
    if (endAt) osc.stop(endAt);
  });

  const voice = { gain, oscillators, nodes: [...nodes, gain], release, stopped: false };
  oscillators[0].onended = () => {
    voice.nodes.forEach((node) => node.disconnect());
    voices.delete(voice);
    sustainedVoices.delete(voice);
  };
  voices.add(voice);
  return voice;
}

function sine(ctx, freq, detune = 0) {
  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.value = freq;
  osc.detune.value = detune;
  return osc;
}

// 음색마다 오실레이터를 만들어 out(음량 엔벨로프)에 연결한다.
// endAt: 저절로 소리가 끝나는 시각(없으면 건반을 뗄 때까지 계속), release: 뗐을 때 줄어드는 시간 상수
const VOICE_BUILDERS = {
  // 실제 그랜드 피아노를 녹음한 음원을 재생한다. 음원을 아직 받는 중이면 합성음으로 대신한다.
  grand(ctx, out, freq, pitch, now, midi) {
    if (piano.ready) {
      // 가장 가까운 녹음 음을 골라 재생 속도로 음높이를 맞춘다 (최대 반음 1~2개 차이)
      let sample = piano.samples[0];
      piano.samples.forEach((s) => {
        if (Math.abs(s.midi - midi) < Math.abs(sample.midi - midi)) sample = s;
      });
      const rate = Math.pow(2, (midi - sample.midi) / 12);
      const source = ctx.createBufferSource();
      source.buffer = sample.buffer;
      source.playbackRate.value = rate;
      const level = ctx.createGain();
      level.gain.value = 0.42;
      source.connect(level);
      level.connect(out);
      out.gain.setValueAtTime(1, now);
      return {
        oscillators: [source],
        nodes: [source, level],
        endAt: now + (sample.buffer.duration - sample.offset) / rate,
        release: 0.12,
        startOffset: sample.offset,
      };
    }
    return VOICE_BUILDERS.synthPiano(ctx, out, freq, pitch, now);
  },

  // 음원을 받기 전에 쓰는 합성 피아노: 배음을 하나씩 만들어 높은 배음일수록 먼저 사라지게 한다
  synthPiano(ctx, out, freq, pitch, now) {
    const tail = 2.6 - 2.15 * pitch; // 길게 남는 울림의 시간 상수 (저음일수록 김)
    const level = 0.13;
    // 저음은 배음이 풍부하고 고음은 기음 위주
    const rolloff = 0.1 + 1.1 * pitch;
    const amps = [1, 0.5, 0.26, 0.15, 0.09, 0.05, 0.03];
    // 실제 피아노 현은 배음이 정수배보다 살짝 높다 (비조화성)
    const stretch = 0.00012 + 0.0004 * pitch;

    const oscillators = [];
    const nodes = [];

    amps.forEach((amp, i) => {
      const n = i + 1;
      const partialFreq = n * freq * Math.sqrt(1 + stretch * n * n);
      const weight = amp * Math.exp(-rolloff * i);
      if (partialFreq > 9000 || weight < 0.012) return;
      const a = level * weight;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, now);
      g.gain.linearRampToValueAtTime(a, now + 0.004);
      if (n === 1) {
        // 기음: 쳤을 때 빨리 40%까지 줄고, 이후 길게 남는다
        g.gain.setTargetAtTime(a * 0.4, now + 0.004, 0.35);
        g.gain.setTargetAtTime(0.0001, now + 0.6, tail);
      } else {
        g.gain.setTargetAtTime(0.0001, now + 0.004, (tail * 0.6) / Math.pow(n, 0.8));
      }
      g.connect(out);
      nodes.push(g);

      const osc = sine(ctx, partialFreq);
      osc.connect(g);
      oscillators.push(osc);
      nodes.push(osc);

      // 한 음에 현이 2~3가닥이라 살짝 어긋난 소리가 겹쳐 맥놀이가 생긴다
      if (n <= 2) {
        const unison = sine(ctx, partialFreq, n === 1 ? 1.6 : -1.2);
        const ug = ctx.createGain();
        ug.gain.value = 0.55;
        unison.connect(ug);
        ug.connect(g);
        oscillators.push(unison);
        nodes.push(unison, ug);
      }
    });

    out.gain.setValueAtTime(1, now);

    return { oscillators, nodes, endAt: now + 0.6 + tail * 6, release: 0.08 };
  },

  // FM 합성: 모듈레이터가 처음에 세게 걸렸다가 빠르게 줄어 '팅' 하는 어택을 만든다
  electric(ctx, out, freq, pitch, now) {
    const decayTc = 2.2 - 1.7 * pitch;
    const peak = 0.24;

    const carrier = sine(ctx, freq);
    const modulator = sine(ctx, freq);
    const modDepth = ctx.createGain();
    modDepth.gain.setValueAtTime(freq * 2.2, now);
    modDepth.gain.setTargetAtTime(freq * 0.35, now, 0.12);
    modulator.connect(modDepth);
    modDepth.connect(carrier.frequency);

    // 높은 배음의 금속성 '띵' 소리 (금방 사라짐)
    const tine = sine(ctx, freq * 7);
    const tineGain = ctx.createGain();
    tineGain.gain.setValueAtTime(0.06, now);
    tineGain.gain.setTargetAtTime(0, now, 0.04);
    tine.connect(tineGain);

    out.gain.setValueAtTime(0, now);
    out.gain.linearRampToValueAtTime(peak, now + 0.003);
    out.gain.setTargetAtTime(peak * 0.55, now + 0.003, 0.25);
    out.gain.setTargetAtTime(0.0001, now + 0.4, decayTc);

    carrier.connect(out);
    tineGain.connect(out);

    return {
      oscillators: [carrier, modulator, tine],
      nodes: [carrier, modulator, modDepth, tine, tineGain],
      endAt: now + 0.4 + decayTc * 8,
      release: 0.09,
    };
  },

  // 건반을 누르고 있는 동안 소리가 줄지 않는다
  organ(ctx, out, freq, pitch, now) {
    const peak = 0.12;

    const pipe = ctx.createOscillator();
    pipe.setPeriodicWave(audio.waves.organ);
    pipe.frequency.value = freq;
    // 파이프 여러 개가 같이 울리는 느낌을 주려고 살짝 어긋난 소리를 섞는다
    const rank = ctx.createOscillator();
    rank.setPeriodicWave(audio.waves.organ);
    rank.frequency.value = freq;
    rank.detune.value = 5;
    const rankGain = ctx.createGain();
    rankGain.gain.value = 0.5;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.Q.value = 0.3;
    filter.frequency.value = Math.min(freq * 10, 9000);

    out.gain.setValueAtTime(0, now);
    out.gain.linearRampToValueAtTime(peak, now + 0.04);

    pipe.connect(filter);
    rank.connect(rankGain);
    rankGain.connect(filter);
    filter.connect(out);

    return { oscillators: [pipe, rank], nodes: [pipe, rank, rankGain, filter], endAt: null, release: 0.06 };
  },

  // 맑은 기음 + 빨리 사라지는 높은 금속성 배음, 건반을 떼도 잠깐 더 울린다
  musicbox(ctx, out, freq, pitch, now) {
    const decayTc = 0.9 - 0.55 * pitch;
    const peak = 0.26;

    const base = sine(ctx, freq);
    const bell = sine(ctx, freq * 4.01);
    const bellGain = ctx.createGain();
    bellGain.gain.setValueAtTime(0.35, now);
    bellGain.gain.setTargetAtTime(0, now, decayTc * 0.25);
    const ping = sine(ctx, freq * 6.8);
    const pingGain = ctx.createGain();
    pingGain.gain.setValueAtTime(0.12, now);
    pingGain.gain.setTargetAtTime(0, now, 0.03);

    out.gain.setValueAtTime(0, now);
    out.gain.linearRampToValueAtTime(peak, now + 0.002);
    out.gain.setTargetAtTime(0.0001, now + 0.002, decayTc);

    base.connect(out);
    bell.connect(bellGain);
    bellGain.connect(out);
    ping.connect(pingGain);
    pingGain.connect(out);

    return {
      oscillators: [base, bell, ping],
      nodes: [base, bell, bellGain, ping, pingGain],
      endAt: now + decayTc * 8,
      release: 0.35,
    };
  },
};

// when: 소리를 줄이기 시작할 시각 (녹음 재생에서 미리 예약할 때). 없으면 지금.
function stopVoice(voice, timeConstant = voice && voice.release, when = 0) {
  if (!voice || voice.stopped || !audio.ctx) return;
  voice.stopped = true;
  const now = Math.max(when, audio.ctx.currentTime);
  const param = voice.gain.gain;
  if (now > audio.ctx.currentTime + 0.001) {
    // 앞으로의 시각: 그때까지는 원래 울림을 두고, 그 시각부터 줄인다
    param.cancelScheduledValues(now);
  } else if (param.cancelAndHoldAtTime) {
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

function setSustain(on) {
  if (pianoEvents.sustain && on !== sustainOn) pianoEvents.sustain(on);
  sustainOn = on;
  settings.sustain = on;
  saveSettings();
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

// 녹음(recorder.js)이 연주를 받아 적을 수 있게 알려 주는 곳
const pianoEvents = {
  noteStart: null, // (sourceId, soundingMidi, row)
  noteEnd: null, // (sourceId)
  sustain: null, // (on)
  background: null, // ()
};

function pressKey(sourceId, keyEl) {
  releaseSource(sourceId);
  const keyMidi = Number(keyEl.dataset.midi);
  const voice = startVoice(keyMidi);
  activeSources.set(sourceId, { keyEl, voice });
  setKeyActive(keyEl, 1);
  if (pianoEvents.noteStart) {
    pianoEvents.noteStart(sourceId, keyMidi + settings.transpose, keyEl.closest('.row').dataset.row);
  }
}

function releaseSource(sourceId) {
  const source = activeSources.get(sourceId);
  if (!source) return;
  activeSources.delete(sourceId);
  setKeyActive(source.keyEl, -1);
  if (pianoEvents.noteEnd) pianoEvents.noteEnd(sourceId);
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

// 음 이름 표기: 샵 조(G·D·A·E·B·F♯)는 ♯, 플랫 조(F·B♭·E♭·A♭·D♭)는 ♭, C는 조 이름과 같은 표기
const SHARP_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const FLAT_NAMES = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];
const SHARP_KEYS = new Set([2, 4, 6, 7, 9, 11]);
const FLAT_KEYS = new Set([1, 3, 5, 8, 10]);

function pitchClass(n) {
  return ((n % 12) + 12) % 12;
}

function keyName(t) {
  return KEY_NAMES[pitchClass(t)];
}

function pitchName(midi) {
  const tonic = pitchClass(settings.transpose);
  const names = SHARP_KEYS.has(tonic) ? SHARP_NAMES : FLAT_KEYS.has(tonic) ? FLAT_NAMES : KEY_NAMES;
  return names[pitchClass(midi)];
}

function noteName(midi) {
  return pitchName(midi) + (Math.floor(midi / 12) - 1);
}

// 조를 옮기면 흰 건반에 적힌 이름을 실제로 나는 소리에 맞춘다.
// 원래 C 자리 건반(= 옮긴 조의 으뜸음)은 굵게, 옥타브 번호까지 적어 기준점으로 쓴다.
function updateKeyLabels() {
  document.querySelectorAll('.keyboard .key.white[data-midi]').forEach((key) => {
    const midi = Number(key.dataset.midi);
    const sounding = midi + settings.transpose;
    key.querySelector('.label').textContent = midi % 12 === 0 ? noteName(sounding) : pitchName(sounding);
  });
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

// 화면 낭독기에 알려 줄 범위 (조 옮김을 반영한 실제 소리 기준)
function updateRangeText(row) {
  if (typeof row.start !== 'number') return;
  const first = WHITE_MIDIS[row.start] + settings.transpose;
  const last = WHITE_MIDIS[row.start + visibleWhite - 1] + settings.transpose;
  row.minimap.setAttribute('aria-valuetext', `${noteName(first)}–${noteName(last)}`);
}

function applyRow(row) {
  row.strip.style.width = `${(WHITE_KEY_COUNT / visibleWhite) * 100}%`;
  row.strip.style.transform = `translateX(${(-row.start / WHITE_KEY_COUNT) * 100}%)`;
  row.minimapWindow.style.left = `${(row.start / WHITE_KEY_COUNT) * 100}%`;
  row.minimapWindow.style.width = `${(visibleWhite / WHITE_KEY_COUNT) * 100}%`;

  updateRangeText(row);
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
  // 녹음 목록을 보고 있어 건반이 숨겨져 있으면 그대로 둔다
  if (!width) return visibleWhite;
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
// iOS에서 건반을 길게 누르면 음이름 글자가 돋보기로 확대되거나 선택되는 동작을 막는다 (소리는 pointer 이벤트로 낸다)
keyboardsEl.addEventListener('touchstart', (event) => {
  if (event.target.closest('.key')) event.preventDefault();
}, { passive: false });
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
  if (document.documentElement.classList.contains('recordings-open')) return;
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
sustainBtn.addEventListener('click', () => setSustain(!sustainOn));

/* 드롭다운 공통: 버튼을 누르면 열고 닫는다. 하나를 열면 나머지는 닫는다. */

const dropdowns = [];

function makeDropdown(button, menu) {
  const dropdown = { button, menu, wrapper: button.closest('.dropdown') };
  button.addEventListener('click', () => {
    if (menu.hidden) openDropdown(dropdown);
    else closeDropdown(dropdown);
  });
  dropdowns.push(dropdown);
  return dropdown;
}

function openDropdown(dropdown) {
  dropdowns.forEach((other) => other !== dropdown && closeDropdown(other));
  dropdown.menu.hidden = false;
  dropdown.button.setAttribute('aria-expanded', 'true');
}

function closeDropdown(dropdown) {
  dropdown.menu.hidden = true;
  dropdown.button.setAttribute('aria-expanded', 'false');
}

// 메뉴 바깥을 누르면 닫는다 (건반을 누른 경우에도 닫고 소리는 그대로 낸다)
document.addEventListener('pointerdown', (event) => {
  dropdowns.forEach((dropdown) => {
    if (!dropdown.menu.hidden && !dropdown.wrapper.contains(event.target)) closeDropdown(dropdown);
  });
}, true);

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') dropdowns.forEach(closeDropdown);
});

function addOption(menu, text, onPick) {
  const option = document.createElement('button');
  option.type = 'button';
  option.className = 'menu-option';
  option.setAttribute('role', 'menuitemradio');
  option.textContent = text;
  option.addEventListener('click', () => {
    onPick();
    dropdowns.forEach(closeDropdown);
  });
  menu.appendChild(option);
  return option;
}

/* 톤 */

const toneBtn = document.getElementById('tone-btn');
const toneMenu = document.getElementById('tone-menu');
makeDropdown(toneBtn, toneMenu);

Object.entries(TONES).forEach(([id, name]) => {
  addOption(toneMenu, name, () => setTone(id)).dataset.tone = id;
});

function setTone(id) {
  if (!TONES[id]) id = 'grand';
  settings.tone = id;
  saveSettings();
  toneBtn.setAttribute('aria-label', `톤: ${TONES[id]}`);
  toneBtn.title = `톤: ${TONES[id]}`;
  toneMenu.querySelectorAll('.menu-option').forEach((option) => {
    option.setAttribute('aria-checked', String(option.dataset.tone === id));
  });
}

/* 조 옮김 */

const transposeBtn = document.getElementById('transpose-btn');
const transposeMenu = document.getElementById('transpose-menu');
const transposeLabel = document.querySelector('.transpose-label');
const transposeButtons = document.querySelectorAll('[data-transpose]');
makeDropdown(transposeBtn, transposeMenu);

function keyLabel(t) {
  return `${keyName(t)}(${t > 0 ? '+' : ''}${t})`;
}

for (let t = TRANSPOSE_MIN; t <= TRANSPOSE_MAX; t++) {
  addOption(transposeMenu, keyLabel(t), () => setTranspose(t)).dataset.value = String(t);
}

function setTranspose(value) {
  settings.transpose = Math.min(Math.max(Math.round(value) || 0, TRANSPOSE_MIN), TRANSPOSE_MAX);
  saveSettings();
  const t = settings.transpose;
  transposeLabel.textContent = keyLabel(t);
  transposeBtn.setAttribute('aria-label', `조 옮김: ${keyName(t)}, ${t}반음`);
  transposeMenu.querySelectorAll('.menu-option').forEach((option) => {
    option.setAttribute('aria-checked', String(Number(option.dataset.value) === t));
  });
  transposeButtons.forEach((btn) => {
    btn.disabled = btn.dataset.transpose === '1' ? t >= TRANSPOSE_MAX : t <= TRANSPOSE_MIN;
  });
  updateKeyLabels();
  Object.values(rows).forEach(updateRangeText);
}

transposeButtons.forEach((btn) => {
  btn.addEventListener('click', () => setTranspose(settings.transpose + Number(btn.dataset.transpose)));
});

/* 고양이 메뉴 */

makeDropdown(document.getElementById('cat-btn'), document.getElementById('cat-menu'));

/* 보이는 건반 수 */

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


/* ---------- 앱 상태 ---------- */

// 백그라운드로 가면 소리를 모두 끄고 오디오를 버린다 (다시 돌아와 건반을 누르면 새로 만든다).
// 서스테인 페달 상태는 그대로 둔다.
function suspendForBackground() {
  releaseAll();
  if (pianoEvents.background) pianoEvents.background();
  discardAudio();
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) suspendForBackground();
});
window.addEventListener('pagehide', suspendForBackground);
window.addEventListener('blur', releaseAll);
window.addEventListener('resize', handleResize);
window.addEventListener('orientationchange', handleResize);

setTone(settings.tone);
setTranspose(settings.transpose);
setSustain(settings.sustain === true);
initRows();
loadPianoSamples();
