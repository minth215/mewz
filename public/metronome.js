'use strict';

/*
 * 메트로놈: 메뉴 바의 메트로놈 버튼에서 켜고 끄며 템포(BPM)와 박자를 고른다.
 * 켠 채로 녹음하면 녹음에 템포·박자·첫 박의 위치를 같이 저장해서, 악보를 그릴 때 템포를 추정하지 않고 그대로 쓴다.
 * piano.js의 전역(audio, initAudio, settings, saveSettings, makeDropdown)을 쓴다.
 */
window.metronome = (() => {
  const BPM_MIN = 40;
  const BPM_MAX = 208;
  // 한 마디의 딸깍 수와 세기 (2 = 첫 박, 1 = 박, 0 = 6/8의 작은 박)
  const METERS = {
    '2/4': { ticksPerBeat: 1, levels: [2, 1] },
    '3/4': { ticksPerBeat: 1, levels: [2, 1, 1] },
    '4/4': { ticksPerBeat: 1, levels: [2, 1, 1, 1] },
    '6/8': { ticksPerBeat: 3, levels: [2, 0, 0, 1, 0, 0] },
  };

  const clampBpm = (value) => Math.min(Math.max(Math.round(value), BPM_MIN), BPM_MAX);

  const state = {
    on: false,
    bpm: clampBpm(Number.isFinite(settings.metroBpm) ? settings.metroBpm : 90),
    meter: METERS[settings.metroMeter] ? settings.metroMeter : '4/4',
    locked: false,
    ctx: null,
    output: null,
    nextTime: 0,
    tick: 0,
    timer: null,
    downbeats: [], // 최근 마디 첫 박들의 AudioContext 시각
  };

  const button = document.getElementById('metro-btn');
  const menu = document.getElementById('metro-menu');
  const switchBtn = document.getElementById('metro-switch');
  const bpmText = document.getElementById('metro-bpm');
  const range = document.getElementById('metro-range');
  const meterButtons = [...document.querySelectorAll('#metro-meter [data-meter]')];
  const stepButtons = [...document.querySelectorAll('[data-bpm-step]')];

  makeDropdown(button, menu);

  /* ---------- 소리 ---------- */

  function tickSeconds() {
    return 60 / state.bpm / METERS[state.meter].ticksPerBeat;
  }

  function click(when, level) {
    const ctx = state.ctx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = [1000, 1400, 1900][level];
    const peak = [0.22, 0.45, 0.7][level];
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.exponentialRampToValueAtTime(peak, when + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.045);
    osc.connect(gain);
    gain.connect(state.output);
    osc.start(when);
    osc.stop(when + 0.06);
  }

  // 버튼이 박에 맞춰 깜빡인다
  function flash(when, level) {
    const delay = Math.max((when - state.ctx.currentTime + (state.ctx.outputLatency || 0)) * 1000, 0);
    setTimeout(() => {
      if (!state.on) return;
      button.classList.remove('beat', 'downbeat');
      void button.offsetWidth;
      button.classList.add(level === 2 ? 'downbeat' : 'beat');
      setTimeout(() => button.classList.remove('beat', 'downbeat'), 110);
    }, delay);
  }

  function schedule() {
    // 오디오가 새로 만들어졌으면(백그라운드 복귀 등) 멈춘다
    if (!audio.ctx || audio.ctx !== state.ctx) {
      setOn(false);
      return;
    }
    const levels = METERS[state.meter].levels;
    const horizon = state.ctx.currentTime + 0.15;
    while (state.nextTime < horizon) {
      const position = state.tick % levels.length;
      const level = levels[position];
      click(state.nextTime, level);
      flash(state.nextTime, level);
      if (position === 0) {
        state.downbeats.push(state.nextTime);
        if (state.downbeats.length > 8) state.downbeats.shift();
      }
      state.nextTime += tickSeconds();
      state.tick++;
    }
  }

  function start() {
    initAudio();
    state.ctx = audio.ctx;
    state.output = state.ctx.createGain();
    state.output.gain.value = 0.8;
    state.output.connect(state.ctx.destination);
    state.tick = 0;
    state.downbeats = [];
    state.nextTime = state.ctx.currentTime + 0.08;
    schedule();
    state.timer = setInterval(schedule, 25);
  }

  function halt() {
    clearInterval(state.timer);
    state.timer = null;
    if (state.output) {
      try {
        state.output.disconnect();
      } catch {
        // 이미 닫힌 오디오
      }
    }
    state.output = null;
    state.ctx = null;
    button.classList.remove('beat', 'downbeat');
  }

  /* ---------- 설정 ---------- */

  function setOn(on) {
    if (on === state.on) return;
    state.on = on;
    if (on) start();
    else halt();
    render();
  }

  function setBpm(value) {
    if (state.locked) return;
    state.bpm = clampBpm(value);
    settings.metroBpm = state.bpm;
    saveSettings();
    render();
  }

  function setMeter(id) {
    if (state.locked || !METERS[id]) return;
    state.meter = id;
    settings.metroMeter = id;
    saveSettings();
    // 다음 딸깍부터 새 박자의 첫 박으로 시작한다
    state.tick = 0;
    render();
  }

  function render() {
    button.classList.toggle('on', state.on);
    button.setAttribute('aria-label', state.on ? `메트로놈 켜짐, ${state.bpm} BPM ${state.meter}` : '메트로놈');
    switchBtn.setAttribute('aria-checked', String(state.on));
    bpmText.textContent = String(state.bpm);
    range.value = String(state.bpm);
    range.disabled = state.locked;
    stepButtons.forEach((b) => {
      const step = Number(b.dataset.bpmStep);
      b.disabled = state.locked || (step < 0 ? state.bpm <= BPM_MIN : state.bpm >= BPM_MAX);
    });
    meterButtons.forEach((b) => {
      b.setAttribute('aria-checked', String(b.dataset.meter === state.meter));
      b.disabled = state.locked;
    });
    menu.classList.toggle('locked', state.locked);
  }

  switchBtn.addEventListener('click', () => setOn(!state.on));
  range.addEventListener('input', () => setBpm(Number(range.value)));
  meterButtons.forEach((b) => b.addEventListener('click', () => setMeter(b.dataset.meter)));

  // −/+ 버튼: 누르고 있으면 계속 바뀐다
  stepButtons.forEach((b) => {
    let holdTimer = null;
    const stopHold = () => {
      clearTimeout(holdTimer);
      holdTimer = null;
    };
    b.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      const step = Number(b.dataset.bpmStep);
      setBpm(state.bpm + step);
      let count = 0;
      const repeat = () => {
        count++;
        setBpm(state.bpm + step * (count > 12 ? 5 : 1));
        holdTimer = setTimeout(repeat, count > 12 ? 120 : 90);
      };
      holdTimer = setTimeout(repeat, 400);
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((type) => b.addEventListener(type, stopHold));
    // 키보드(Enter/Space)로 누른 경우
    b.addEventListener('click', (event) => {
      if (event.detail === 0) setBpm(state.bpm + Number(b.dataset.bpmStep));
    });
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) setOn(false);
  });
  window.addEventListener('pagehide', () => setOn(false));

  render();

  return {
    isOn: () => state.on,
    stop: () => setOn(false),
    // 녹음하는 동안에는 템포·박자를 바꾸지 못하게 한다 (악보의 박이 어긋나지 않도록)
    setLocked(locked) {
      state.locked = locked;
      render();
    },
    // 녹음을 시작하는 지금 기준으로, 마디 첫 박이 몇 ms 뒤(음수면 앞)에 들리는지
    snapshot() {
      if (!state.on || !state.ctx) return null;
      const now = state.ctx.currentTime;
      const past = state.downbeats.filter((t) => t <= now);
      const downbeat = past.length ? past[past.length - 1] : state.downbeats[0];
      if (downbeat === undefined) return null;
      const latency = state.ctx.outputLatency || state.ctx.baseLatency || 0;
      return { bpm: state.bpm, meter: state.meter, offset: Math.round((downbeat + latency - now) * 1000) };
    },
  };
})();
