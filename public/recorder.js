'use strict';

/*
 * 녹음: 소리 자체가 아니라 '어떤 음을 언제 얼마나 눌렀는지'를 텍스트(숫자)로 기기(IndexedDB)에 저장한다.
 * 1분 연주가 수 KB 정도라 개수 제한은 두지 않는다.
 *
 * 녹음 한 개의 모양 (파일로 내보낼 때도 같다)
 * {
 *   id, version: 1, title, createdAt(ms), duration(ms), tone,
 *   notes: [[시작ms, 실제 소리 MIDI, 길이ms, 줄(0 위 / 1 아래), (음색: 녹음 중 바꾼 경우만)], ...],
 *   pedal: [[시각ms, 1 밟음 / 0 뗌], ...],
 *   transpose: 녹음할 때의 조 옮김 (악보의 조표를 고를 때 참고),
 *   metronome: { bpm, meter: '4/4' 등, offset: 마디 첫 박이 들린 시각ms } (메트로놈을 켜고 녹음한 경우만)
 * }
 * piano.js의 전역(startVoice, stopVoice, initAudio, audio, settings, rows 등)과 metronome.js, score.js를 쓴다.
 */

// piano.js와 이름이 겹치지 않도록 이 파일의 내용은 함수 안에 둔다
(() => {
  const RECORDING_VERSION = 1;

  /* ---------- 기기 저장소 (IndexedDB) ---------- */

  const recordStore = (() => {
    const DB_NAME = 'muse';
    const STORE = 'recordings';
    let dbPromise = null;

    function open() {
      if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
          if (!window.indexedDB) {
            reject(new Error('IndexedDB를 쓸 수 없습니다'));
            return;
          }
          const request = indexedDB.open(DB_NAME, 1);
          request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        dbPromise.catch(() => {
          dbPromise = null;
        });
      }
      return dbPromise;
    }

    function run(mode, action) {
      return open().then(
        (db) =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, mode);
            const request = action(tx.objectStore(STORE));
            tx.oncomplete = () => resolve(request ? request.result : undefined);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
          })
      );
    }

    return {
      all: () => run('readonly', (store) => store.getAll()),
      put: (recording) => run('readwrite', (store) => store.put(recording)),
      remove: (id) => run('readwrite', (store) => store.delete(id)),
    };
  })();

  // 기기 저장 공간이 부족할 때 iOS가 데이터를 지우지 않도록 요청한다 (거절돼도 동작에는 지장 없음)
  function requestPersistentStorage() {
    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(() => {});
    }
  }

  /* ---------- 공통 ---------- */

  const appRoot = document.documentElement;
  const toastEl = document.getElementById('toast');
  let toastTimer = null;

  function showToast(message) {
    toastEl.textContent = message;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 2600);
  }

  function formatTime(ms) {
    const total = Math.max(Math.round(ms / 1000), 0);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  function formatDate(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  // 녹음 시각: YYYY.MM.DD HH:MM:SS (24시간)
  function formatDateTime(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${formatDate(ms)}:${pad(d.getSeconds())}`;
  }

  function newId() {
    return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  }

  /* ---------- 녹음하기 ---------- */

  const recBtn = document.getElementById('rec-btn');
  const recTime = document.getElementById('rec-time');

  const recording = {
    active: false,
    startedAt: 0,
    tone: 'grand',
    transpose: 0,
    metronome: null,
    notes: [],
    pedal: [],
    open: new Map(), // 누르고 있는 음: sourceId → { t, midi, row, tone }
    timer: null,
  };

  function recordingNow() {
    return performance.now() - recording.startedAt;
  }

  function startRecording() {
    recording.active = true;
    recording.startedAt = performance.now();
    recording.tone = settings.tone;
    recording.notes = [];
    recording.pedal = sustainOn ? [[0, 1]] : [];
    recording.open.clear();
    recording.transpose = settings.transpose;
    recording.metronome = window.metronome.snapshot();
    window.metronome.setLocked(true);
    recBtn.setAttribute('aria-pressed', 'true');
    recBtn.setAttribute('aria-label', '녹음 멈추고 저장');
    recTime.hidden = false;
    recTime.textContent = '0:00';
    recording.timer = setInterval(() => {
      recTime.textContent = formatTime(recordingNow());
    }, 250);
  }

  async function stopRecording() {
    if (!recording.active) return;
    const end = recordingNow();
    // 아직 누르고 있는 음은 지금 뗀 것으로 친다
    recording.open.forEach((note, sourceId) => closeNote(sourceId, end));
    recording.active = false;
    clearInterval(recording.timer);
    window.metronome.setLocked(false);
    recBtn.setAttribute('aria-pressed', 'false');
    recBtn.setAttribute('aria-label', '녹음 시작');
    recTime.hidden = true;

    if (recording.notes.length === 0) {
      showToast('친 음이 없어서 저장하지 않았어요');
      return;
    }

    const createdAt = Date.now();
    const lastEnd = recording.notes.reduce((max, [t, , dur]) => Math.max(max, t + dur), 0);
    const item = {
      id: newId(),
      version: RECORDING_VERSION,
      title: `${formatDate(createdAt)} 녹음`,
      createdAt,
      duration: Math.round(Math.max(end, lastEnd)),
      tone: recording.tone,
      notes: recording.notes.sort((a, b) => a[0] - b[0]),
      pedal: recording.pedal,
      transpose: recording.transpose,
    };
    if (recording.metronome) item.metronome = recording.metronome;
    try {
      await recordStore.put(item);
      requestPersistentStorage();
      showToast(`저장했어요 · ${formatTime(item.duration)} · ${item.notes.length}음`);
      if (!recordingsView.hidden) renderList();
    } catch (error) {
      console.error(error);
      showToast('녹음을 저장하지 못했어요');
    }
  }

  function closeNote(sourceId, at = recordingNow()) {
    const note = recording.open.get(sourceId);
    if (!note) return;
    recording.open.delete(sourceId);
    const entry = [Math.round(note.t), note.midi, Math.max(Math.round(at - note.t), 1), note.row];
    if (note.tone !== recording.tone) entry.push(note.tone);
    recording.notes.push(entry);
  }

  pianoEvents.noteStart = (sourceId, midi, row) => {
    if (!recording.active) return;
    recording.open.set(sourceId, { t: recordingNow(), midi, row: row === 'lower' ? 1 : 0, tone: settings.tone });
  };

  pianoEvents.noteEnd = (sourceId) => {
    if (recording.active) closeNote(sourceId);
  };

  pianoEvents.sustain = (on) => {
    if (recording.active) recording.pedal.push([Math.round(recordingNow()), on ? 1 : 0]);
  };

  // 앱이 백그라운드로 가면 녹음은 저장하고 재생은 멈춘다
  pianoEvents.background = () => {
    stopRecording();
    pause();
  };

  recBtn.addEventListener('click', () => {
    if (recording.active) stopRecording();
    else startRecording();
  });

  /* ---------- 재생 ---------- */

  // 녹음 하나를 '언제 소리를 내고 언제 줄일지' 목록으로 바꾼다.
  // 건반을 뗄 때 페달을 밟고 있었다면 페달을 뗄 때까지 울린다. (건반 불빛은 실제로 누른 동안만)
  function buildSchedule(item) {
    const pedal = item.pedal || [];
    const pedalDownAt = (time) => {
      let down = false;
      for (const [t, on] of pedal) {
        if (t > time) break;
        down = on === 1;
      }
      return down;
    };
    const nextPedalUp = (time) => {
      for (const [t, on] of pedal) {
        if (t > time && on === 0) return t;
      }
      return item.duration;
    };
    return item.notes.map(([start, midi, dur, row, tone]) => {
      let end = start + dur;
      if (pedalDownAt(end)) end = Math.max(end, nextPedalUp(end));
      return { start, end, midi, tone: tone || item.tone, keyEnd: start + Math.max(dur, 90), row: row === 1 ? 'lower' : 'upper' };
    });
  }

  const PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5Z" fill="currentColor" /></svg>';
  const PAUSE_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="5.5" width="4" height="13" rx="1" fill="currentColor" /><rect x="13.5" y="5.5" width="4" height="13" rx="1" fill="currentColor" /></svg>';
  const STOP_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" /></svg>';

  const listBtn = document.getElementById('list-btn');
  // 녹음 목록 화면 아래쪽의 재생 막대
  const listPlayer = document.getElementById('rec-player');
  const listPlayerLabel = document.getElementById('rec-player-label');
  const listPlayerTime = document.getElementById('rec-player-time');
  const listPlayerFill = document.getElementById('rec-progress-bar');
  // 메뉴 바 가운데의 플레이어
  const barPlayer = document.getElementById('tb-player');
  const barToggle = document.getElementById('tbp-toggle');
  const barTitle = document.getElementById('tbp-title');
  const barFill = document.getElementById('tbp-fill');
  const barTime = document.getElementById('tbp-time');

  /*
   * 재생은 '세션' 단위: 무엇을(items) 어떻게(mode) 틀지 정해 두고, 재생·일시 정지·위치 옮기기를 한다.
   *   keys  — 목록에서 건반 버전으로 재생: 건반에 불을 켜고, 끝나거나 닫으면 목록으로 돌아간다
   *   along — 불러와서 같이 치기: 메뉴 바 플레이어로 틀어 두고 들으면서 친다 (건반 불빛 없음)
   *   sheet — 악보 버전
   */
  const player = {
    session: null, // { items, ids, mode, events, total, fromList }
    playing: false,
    position: 0, // 멈춰 있을 때의 위치 (ms)
    lastT: 0,
    index: 0,
    pending: [], // 소리를 낸 뒤 아직 줄이기를 예약하지 않은 음: { voice, end }
    startAt: 0, // 녹음 0ms에 해당하는 AudioContext 시각
    ctx: null,
    timer: null,
    raf: 0,
    timeText: '',
  };

  const LOOKAHEAD = 0.2; // 초: 이만큼 앞의 음까지 미리 예약한다

  function sessionLabel(items) {
    return items.length === 1 ? items[0].title : `${items.length}개 함께`;
  }

  function scheduleFor(items) {
    const events = items.flatMap(buildSchedule).sort((a, b) => a.start - b.start);
    return { events, total: Math.max(...items.map((item) => item.duration), ...events.map((e) => e.end), 1) };
  }

  function loadSession(items, mode, { fromList = false } = {}) {
    endSession();
    if (items.length === 0) return null;
    player.session = {
      items,
      ids: new Set(items.map((item) => item.id)),
      mode,
      ...scheduleFor(items),
      fromList,
    };
    player.position = 0;
    renderPlayer();
    return player.session;
  }

  function play() {
    const s = player.session;
    if (!s || player.playing) return;
    initAudio();
    if (player.position >= s.total - 50) player.position = 0;
    const from = player.position;
    const first = s.events.findIndex((e) => e.start >= from);
    player.index = first < 0 ? s.events.length : first;
    player.pending = [];
    player.ctx = audio.ctx;
    player.startAt = audio.ctx.currentTime + 0.12 - from / 1000;
    player.lastT = from;
    player.playing = true;
    player.timeText = '';
    if (s.mode === 'keys') startKeyLights(s.events, from);
    if (s.mode === 'sheet') {
      clearSheetHighlights();
      if (from === 0) sheetScroll.scrollTo({ top: 0 });
    }
    tickPlayback();
    player.timer = setInterval(tickPlayback, 25);
    player.raf = requestAnimationFrame(frame);
    renderPlayer();
  }

  // 소리와 화면 갱신을 멈춘다 (위치는 그대로)
  function halt() {
    if (!player.playing) return;
    player.playing = false;
    clearInterval(player.timer);
    cancelAnimationFrame(player.raf);
    player.pending.forEach((item) => stopVoice(item.voice, 0.05));
    player.pending = [];
    clearKeyLights();
  }

  function pause() {
    if (!player.playing) return;
    const t = audio.ctx === player.ctx ? elapsedMs() : player.lastT;
    player.position = Math.min(Math.max(t, 0), player.session.total);
    halt();
    renderPlayer();
  }

  function togglePlay() {
    if (player.playing) pause();
    else play();
  }

  function seek(ms) {
    const s = player.session;
    if (!s) return;
    const wasPlaying = player.playing;
    halt();
    player.position = Math.min(Math.max(ms, 0), s.total);
    if (s.mode === 'sheet') {
      clearSheetHighlights();
      updateSheet(player.position);
    }
    if (wasPlaying) play();
    else renderPlayer();
  }

  // 세션을 끝낸다 (플레이어를 닫는다)
  function endSession() {
    if (!player.session) return;
    halt();
    if (player.session.mode === 'sheet') clearSheetHighlights();
    player.session = null;
    player.position = 0;
    renderPlayer();
  }

  // 닫기(✕)·정지: 목록에서 건반 버전으로 튼 것이면 목록으로 돌아간다
  // (그 사이 녹음을 시작했으면 녹음이 끊기지 않게 건반 화면에 남는다)
  function finishSession() {
    const s = player.session;
    const backToList = s && s.mode === 'keys' && s.fromList;
    endSession();
    if (backToList && !recording.active && !document.hidden && !appRoot.classList.contains('recordings-open')) {
      openRecordings();
    }
  }

  // 끝까지 재생했을 때: 건반 버전은 목록으로, 나머지는 처음으로 돌아가 멈춘다
  function reachedEnd() {
    const s = player.session;
    if (s.mode === 'keys' && s.fromList) {
      finishSession();
      return;
    }
    halt();
    player.position = 0;
    if (s.mode === 'sheet') clearSheetHighlights();
    renderPlayer();
  }

  // 소리 예약
  function tickPlayback() {
    if (!player.playing) return;
    // 오디오가 새로 만들어졌으면(백그라운드 복귀 등) 이어서 재생할 수 없으므로 일시 정지한다
    if (!audio.ctx || audio.ctx !== player.ctx) {
      pause();
      return;
    }
    const s = player.session;
    const now = audio.ctx.currentTime;
    const horizon = now + LOOKAHEAD;

    while (player.index < s.events.length && player.startAt + s.events[player.index].start / 1000 < horizon) {
      const event = s.events[player.index++];
      const voice = startVoice(0, { midi: event.midi, tone: event.tone, when: player.startAt + event.start / 1000 });
      player.pending.push({ voice, end: player.startAt + event.end / 1000 });
    }

    player.pending = player.pending.filter((item) => {
      if (item.end >= horizon) return true;
      stopVoice(item.voice, undefined, item.end);
      return false;
    });

    if (player.index >= s.events.length && player.pending.length === 0 && now > player.startAt + s.total / 1000 + 0.3) {
      reachedEnd();
    }
  }

  // 지금 들리는 위치 (ms)
  function elapsedMs() {
    const ctx = audio.ctx;
    if (!ctx) return player.lastT;
    return (ctx.currentTime - (ctx.outputLatency || 0) - player.startAt) * 1000;
  }

  // 시간·진행 막대 표시
  function showTime(t) {
    const s = player.session;
    const total = s ? s.total : 0;
    const shown = Math.min(Math.max(t, 0), total);
    const text = `${formatTime(shown)} / ${formatTime(total)}`;
    if (text !== player.timeText) {
      player.timeText = text;
      listPlayerTime.textContent = text;
      barTime.textContent = text;
      sheetCurrent.textContent = formatTime(shown);
      sheetTotal.textContent = formatTime(total);
    }
    const width = `${total ? (shown / total) * 100 : 0}%`;
    listPlayerFill.style.width = width;
    barFill.style.width = width;
    sheetProgress.style.width = width;
  }

  // 화면 갱신: 진행 막대, 건반 불빛, 악보 표시
  function frame() {
    if (!player.playing) return;
    const t = elapsedMs();
    player.lastT = t;
    showTime(t);
    if (player.session.mode === 'keys') updateKeyLights(t);
    if (player.session.mode === 'sheet') updateSheet(t);
    player.raf = requestAnimationFrame(frame);
  }

  // 플레이어들(메뉴 바, 목록 아래, 악보 화면)의 모양을 지금 상태에 맞춘다
  function renderPlayer() {
    const s = player.session;
    const onKeys = Boolean(s) && s.mode !== 'sheet';
    barPlayer.hidden = !onKeys;
    listPlayer.hidden = !onKeys;
    if (s) {
      const label = sessionLabel(s.items);
      barTitle.textContent = label;
      listPlayerLabel.textContent = label;
    }
    barToggle.innerHTML = player.playing ? PAUSE_ICON : PLAY_ICON;
    barToggle.setAttribute('aria-label', player.playing ? '일시 정지' : '재생');
    sheetToggle.innerHTML = player.playing ? PAUSE_ICON : PLAY_ICON;
    sheetToggle.setAttribute('aria-label', player.playing ? '일시 정지' : '재생');
    sheetToggle.disabled = !sheet.rendered;
    listBtn.classList.toggle('playing', player.playing);
    player.timeText = '';
    showTime(player.playing ? player.lastT : player.position);
    renderPlayingState();
  }

  barToggle.addEventListener('click', togglePlay);
  document.getElementById('tbp-close').addEventListener('click', finishSession);
  document.getElementById('rec-stop').addEventListener('click', finishSession);

  // 진행 막대를 누르거나 끌어서 위치를 옮긴다 (건반 화면이 돌아가 있으면 세로 방향이 막대의 길이 방향)
  function makeSeekable(bar) {
    let dragging = false;
    let resume = false;
    const fraction = (event) => {
      const rect = bar.getBoundingClientRect();
      const rotated = appRoot.classList.contains('rotated') && !bar.closest('.recordings, .sheet-view');
      const f = rotated ? (event.clientY - rect.top) / rect.height : (event.clientX - rect.left) / rect.width;
      return Math.min(Math.max(f, 0), 1);
    };
    const place = (event) => {
      if (!player.session) return;
      player.position = fraction(event) * player.session.total;
      player.timeText = '';
      showTime(player.position);
    };
    bar.addEventListener('pointerdown', (event) => {
      if (!player.session) return;
      event.preventDefault();
      dragging = true;
      resume = player.playing;
      if (player.playing) pause();
      bar.setPointerCapture(event.pointerId);
      place(event);
    });
    bar.addEventListener('pointermove', (event) => {
      if (dragging) place(event);
    });
    const end = (event) => {
      if (!dragging) return;
      dragging = false;
      place(event);
      seek(player.position);
      if (resume) play();
    };
    bar.addEventListener('pointerup', end);
    bar.addEventListener('pointercancel', end);
  }

  document.querySelectorAll('[data-seek]').forEach(makeSeekable);

  /* ---------- 건반 버전: 재생되는 음의 건반에 불을 켠다 ---------- */

  const keyLights = { events: [], index: 0, active: [] };
  const keyElements = {};

  function keyElement(rowName, keyMidi) {
    if (!keyElements[rowName]) {
      const map = new Map();
      rows[rowName].strip.querySelectorAll('.key[data-midi]').forEach((el) => map.set(Number(el.dataset.midi), el));
      keyElements[rowName] = map;
    }
    return keyElements[rowName].get(keyMidi);
  }

  function whiteIndex(keyMidi) {
    return WHITE_MIDIS.indexOf(WHITE_SEMITONES.has(((keyMidi % 12) + 12) % 12) ? keyMidi : keyMidi - 1);
  }

  // 지금 조 옮김 상태에서 그 소리가 나는 건반 (건반에 적힌 음이름과 같다)
  function keyMidiFor(soundingMidi) {
    return soundingMidi - settings.transpose;
  }

  function startKeyLights(events, from = 0) {
    keyLights.events = events;
    const first = events.findIndex((e) => e.start >= from);
    keyLights.index = first < 0 ? events.length : first;
    keyLights.active = [];
    if (from > 0) return;
    // 칠 음들이 보이도록 각 줄의 범위를 옮긴다 (다 들어가지 않으면 첫 음부터)
    ['upper', 'lower'].forEach((rowName) => {
      const whites = events.filter((e) => e.row === rowName).map((e) => whiteIndex(keyMidiFor(e.midi))).filter((w) => w >= 0);
      if (!whites.length) return;
      const min = Math.min(...whites);
      const max = Math.max(...whites);
      const start = max - min + 1 <= visibleWhite ? (min + max + 1 - visibleWhite) / 2 : whites[0] - 2;
      setRowStart(rows[rowName], start, false);
    });
  }

  function ensureKeyVisible(rowName, keyMidi) {
    const row = rows[rowName];
    const w = whiteIndex(keyMidi);
    if (w < 0) return;
    if (w < row.start || w > row.start + visibleWhite - 1) setRowStart(row, w - visibleWhite / 2, false);
  }

  function updateKeyLights(t) {
    const events = keyLights.events;
    while (keyLights.index < events.length && events[keyLights.index].start <= t) {
      const event = events[keyLights.index++];
      if (event.keyEnd <= t) continue;
      const keyMidi = keyMidiFor(event.midi);
      const el = keyElement(event.row, keyMidi);
      if (!el) continue;
      setKeyActive(el, 1);
      keyLights.active.push({ el, end: event.keyEnd });
      ensureKeyVisible(event.row, keyMidi);
    }
    keyLights.active = keyLights.active.filter((light) => {
      if (light.end > t) return true;
      setKeyActive(light.el, -1);
      return false;
    });
  }

  function clearKeyLights() {
    keyLights.active.forEach((light) => setKeyActive(light.el, -1));
    keyLights.active = [];
    keyLights.events = [];
  }

  /* ---------- 악보 버전 ---------- */

  const sheetView = document.getElementById('sheet');
  const sheetTitle = document.getElementById('sheet-title');
  const sheetInfo = document.getElementById('sheet-info');
  const sheetCurrent = document.getElementById('sheet-current');
  const sheetTotal = document.getElementById('sheet-total');
  const sheetToggle = document.getElementById('sheet-toggle');
  const sheetScroll = document.getElementById('sheet-scroll');
  const sheetProgress = document.getElementById('sheet-progress-bar');

  const sheet = { items: [], blocks: [], followed: null, rendered: false };

  // 악보를 그리는 도구(abcjs, 약 0.5MB)는 처음 악보를 열 때 불러온다
  let abcjsPromise = null;
  function loadAbcjs() {
    if (window.ABCJS) return Promise.resolve();
    if (!abcjsPromise) {
      abcjsPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'vendor/abcjs-basic-min.js';
        script.onload = resolve;
        script.onerror = () => {
          abcjsPromise = null;
          script.remove();
          reject(new Error('abcjs'));
        };
        document.head.appendChild(script);
      });
    }
    return abcjsPromise;
  }

  function tempoText(score) {
    return score.estimated ? `${score.meter} · 템포 약 ${score.bpm} (추정)` : `${score.meter} · 템포 ${score.bpm}`;
  }

  function sheetMessage(text) {
    const p = document.createElement('p');
    p.className = 'sheet-message';
    p.textContent = text;
    sheetScroll.replaceChildren(p);
  }

  async function openSheet(items) {
    initAudio(); // 누른 순간에 오디오를 깨워 둔다 (iOS는 손으로 누른 때에만 소리를 켤 수 있다)
    endSession();
    if (edit.active) leaveEdit(items[0]);
    sheet.items = items;
    sheet.rendered = false;
    renderEditBar();
    sheet.blocks = items.map((item) => ({ item, score: MuseScore.buildScore(item) }));
    sheetTitle.textContent = items.length === 1 ? items[0].title : `${items.length}개 함께 재생`;
    sheetInfo.textContent = items.length === 1 ? tempoText(sheet.blocks[0].score) : '';
    if (location.hash !== '#sheet') history.pushState(null, '', '#sheet');
    showSheet();
    sheetMessage('악보를 그리는 중…');
    try {
      await loadAbcjs();
    } catch {
      sheetMessage('악보를 그리는 도구를 불러오지 못했어요. 인터넷에 연결된 상태에서 한 번 열어 주세요.');
      return;
    }
    if (sheet.items !== items || sheetView.hidden) return; // 그 사이에 나갔으면 그만
    renderSheet();
    sheetScroll.scrollTop = 0;
    renderEditBar();
    loadSession(items, 'sheet');
    play();
  }

  function measuresPerLine(width) {
    if (width < 560) return 2;
    if (width < 900) return 3;
    return 4;
  }

  function renderSheet() {
    const width = sheetScroll.clientWidth;
    sheetScroll.replaceChildren();
    sheet.followed = null;
    sheet.blocks.forEach((block) => {
      const wrapper = document.createElement('div');
      wrapper.className = 'sheet-block';
      if (sheet.blocks.length > 1) {
        const heading = document.createElement('h2');
        heading.textContent = block.item.title;
        const info = document.createElement('span');
        info.className = 'sheet-info';
        info.textContent = tempoText(block.score);
        heading.append(' ', info);
        wrapper.append(heading);
      }
      const target = document.createElement('div');
      target.className = 'sheet-score';
      wrapper.append(target);
      sheetScroll.append(wrapper);

      const visual = ABCJS.renderAbc(target, block.score.abc, {
        add_classes: true,
        responsive: 'resize',
        foregroundColor: '#e8e9ee',
        staffwidth: Math.max(width - 40, 280),
        wrap: { minSpacing: width < 560 ? 1.3 : 1.8, maxSpacing: 2.7, preferredMeasuresPerLine: measuresPerLine(width) },
        paddingtop: 6,
        paddingbottom: 6,
        paddingleft: 0,
        paddingright: 0,
      })[0];

      // 악보 표기의 위치(글자 범위) → 그려진 음표
      const drawn = [];
      (visual.lines || []).forEach((line) => {
        (line.staff || []).forEach((staff) => {
          (staff.voices || []).forEach((voice) => {
            voice.forEach((el) => {
              if (el.el_type === 'note' && el.abselem && el.abselem.elemset) {
                drawn.push({ start: el.startChar, end: el.endChar, els: el.abselem.elemset });
              }
            });
          });
        });
      });
      const elementsAt = (char) => {
        const hit = drawn.find((d) => d.start <= char && char < d.end);
        return hit ? hit.els : [];
      };
      block.target = target;
      block.voices = [0, 1].map((v) =>
        block.score.tokens.filter((t) => t.voice === v).map((t) => ({ ...t, els: elementsAt(t.char) }))
      );
      block.lastEnd = Math.max(0, ...block.score.tokens.map((t) => t.endMs));
      block.pointers = [-1, -1];
      block.lit = [null, null];
    });
    sheet.rendered = true;
    markSelection();
  }

  function updateSheet(t, follow = true) {
    if (!sheet.rendered) return;
    sheet.blocks.forEach((block) => {
      block.voices.forEach((tokens, v) => {
        let p = block.pointers[v];
        while (p + 1 < tokens.length && tokens[p + 1].startMs <= t) p++;
        block.pointers[v] = p;
        const current = p >= 0 && t < tokens[p].endMs ? tokens[p] : null;
        if (current === block.lit[v]) return;
        if (block.lit[v]) block.lit[v].els.forEach((el) => el.classList.remove('sheet-now'));
        if (current) current.els.forEach((el) => el.classList.add('sheet-now'));
        block.lit[v] = current;
      });
    });
    // 아직 끝나지 않은 첫 악보의 지금 음이 보이도록 따라 내려간다
    const block = sheet.blocks.find((b) => b.lastEnd > t);
    const token = block && (block.lit[0] || block.lit[1]);
    if (token && token !== sheet.followed) {
      sheet.followed = token;
      // 음표를 끄는 동안에는 화면을 움직이지 않는다
      if (follow && !edit.drag) scrollToToken(block, token);
    }
  }

  function scrollToToken(block, token) {
    const el = token.els[0];
    const svg = block.target.querySelector('svg');
    if (!el || !svg || !el.getBBox) return;
    const viewBox = svg.viewBox && svg.viewBox.baseVal;
    const scale = viewBox && viewBox.width ? block.target.clientWidth / viewBox.width : 1;
    const y = block.target.offsetTop + (el.getBBox().y - (viewBox ? viewBox.y : 0)) * scale;
    const top = sheetScroll.scrollTop;
    const height = sheetScroll.clientHeight;
    if (y < top + 16 || y > top + height - 150) {
      sheetScroll.scrollTo({ top: Math.max(y - 56, 0), behavior: 'smooth' });
    }
  }

  function clearSheetHighlights() {
    sheet.blocks.forEach((block) => {
      if (!block.lit) return;
      block.lit.forEach((token) => token && token.els.forEach((el) => el.classList.remove('sheet-now')));
      block.lit = [null, null];
      block.pointers = [-1, -1];
    });
    sheet.followed = null;
  }

  sheetToggle.addEventListener('click', () => {
    if (player.session && player.session.mode === 'sheet') togglePlay();
    else if (sheet.rendered) {
      loadSession(sheet.items, 'sheet');
      play();
    }
  });

  function showSheet() {
    const wasOpen = appRoot.classList.contains('recordings-open');
    appRoot.classList.add('recordings-open');
    recordingsView.hidden = true;
    sheetView.hidden = false;
    if (!wasOpen) refreshLayout();
  }

  function hideSheet() {
    if (sheetView.hidden) return;
    sheetView.hidden = true;
    if (player.session && player.session.mode === 'sheet') endSession();
    // 고치던 중에 나가면 저장하지 않은 것은 버린다
    if (edit.active) {
      const dirty = edit.undo.length > 0;
      leaveEdit(edit.original);
      if (dirty) {
        sheet.rendered = false;
        showToast('저장하지 않은 수정은 버렸어요');
      }
    }
  }

  const sheetBackBtn = document.getElementById('sheet-back');
  sheetBackBtn.addEventListener('click', () => {
    const leave = () => {
      if (location.hash === '#sheet') history.back();
      else route();
    };
    if (edit.active && edit.undo.length > 0) confirmThen(sheetBackBtn, leave, '한 번 더 누르면 고친 것을 버리고 나가요');
    else leave();
  });

  // 화면 크기가 바뀌면(기기를 돌리는 등) 악보를 다시 그린다
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (sheetView.hidden || !sheet.rendered) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      clearSheetHighlights();
      renderSheet();
      if (!player.playing && player.session && player.session.mode === 'sheet') updateSheet(player.position);
    }, 250);
  });

  /* ---------- 악보 고치기 ---------- */
  // 연필 버튼을 누르면 고치기 모드: 음표를 위아래로 끌면 다른 음으로 바뀌고(조표를 따름), 바로 들어 볼 수 있다.
  // 아래쪽 '수정'을 눌러야 녹음 자체에 저장된다.

  const sheetEditBtn = document.getElementById('sheet-edit');
  const editBar = document.getElementById('sheet-editbar');
  const editHint = document.getElementById('edit-hint');
  const editFlatBtn = document.getElementById('edit-flat');
  const editSharpBtn = document.getElementById('edit-sharp');
  const editUndoBtn = document.getElementById('edit-undo');
  const editCancelBtn = document.getElementById('edit-cancel');
  const editSaveBtn = document.getElementById('edit-save');

  const STAFF_STEP = (93 * 30) / 720; // abcjs 악보에서 줄과 칸 사이 한 칸의 높이 (악보 좌표)
  const LOWEST_MIDI = 21;
  const HIGHEST_MIDI = 108;

  const edit = {
    active: false,
    original: null, // 저장된 녹음
    draft: null, // 고치는 중인 사본 (악보·재생은 이것으로)
    key: 0, // 고치는 동안 조표를 고정
    undo: [], // 이전 notes들
    selected: null, // 고른 음표의 녹음 안 음 번호들
    drag: null,
  };

  function enterEdit() {
    if (edit.active || sheet.items.length !== 1 || !sheet.rendered) return;
    const original = sheet.items[0];
    edit.active = true;
    edit.original = original;
    edit.draft = { ...original, notes: original.notes.map((n) => n.slice()) };
    edit.key = sheet.blocks[0].score.key;
    edit.undo = [];
    edit.selected = null;
    sheet.items = [edit.draft];
    sheetView.classList.add('editing');
    rebuildSheet();
    renderEditBar();
  }

  // 고치기 모드를 끝내고 item(저장된 녹음)을 보여 줄 상태로 돌린다 (악보는 다시 그리지 않음)
  function leaveEdit(item) {
    edit.active = false;
    edit.original = null;
    edit.draft = null;
    edit.undo = [];
    edit.selected = null;
    edit.drag = null;
    sheetView.classList.remove('editing');
    if (item) sheet.items = [item];
    renderEditBar();
  }

  function cancelEdit() {
    leaveEdit(edit.original);
    rebuildSheet();
  }

  async function saveEdit() {
    if (!edit.active || edit.undo.length === 0) return;
    const original = edit.original;
    const next = { ...original, notes: edit.draft.notes.map((n) => n.slice()), sheetKey: edit.key, editedAt: Date.now() };
    editSaveBtn.disabled = true;
    try {
      await recordStore.put(next);
    } catch {
      showToast('수정한 것을 저장하지 못했어요');
      renderEditBar();
      return;
    }
    Object.assign(original, next); // 목록에 있는 같은 녹음도 바뀐 것으로
    leaveEdit(original);
    rebuildSheet();
    showToast('수정했어요');
  }

  // 지금 sheet.items로 악보를 다시 만들고 그린다 (보던 위치와 재생은 그대로)
  function rebuildSheet() {
    sheet.blocks = sheet.items.map((item) => ({ item, score: MuseScore.buildScore(item, edit.active ? { key: edit.key } : {}) }));
    if (sheet.items.length === 1) sheetInfo.textContent = tempoText(sheet.blocks[0].score);
    const top = sheetScroll.scrollTop;
    renderSheet();
    sheetScroll.scrollTop = top;

    const s = player.session;
    if (!s || s.mode !== 'sheet') return;
    const wasPlaying = player.playing;
    const position = wasPlaying && audio.ctx === player.ctx ? elapsedMs() : player.position;
    halt();
    Object.assign(s, scheduleFor(sheet.items), { items: sheet.items });
    player.position = Math.min(Math.max(position, 0), s.total);
    if (wasPlaying) {
      play();
    } else {
      updateSheet(player.position, false);
      renderPlayer();
    }
  }

  function renderEditBar() {
    editBar.hidden = !edit.active;
    sheetEditBtn.hidden = edit.active || sheet.items.length !== 1;
    if (!edit.active) return;
    const changed = edit.undo.length > 0;
    editUndoBtn.disabled = !changed;
    editSaveBtn.disabled = !changed;
    const midi = edit.selected ? edit.draft.notes[edit.selected[0]][1] : null;
    editFlatBtn.disabled = midi === null || midi <= LOWEST_MIDI;
    editSharpBtn.disabled = midi === null || midi >= HIGHEST_MIDI;
    editHint.textContent = midi === null ? '음표를 위아래로 끌어서 바꿔요' : MuseScore.noteName(midi, edit.key);
  }

  // 녹음 안의 음(sources)들을 midi로 바꾼다
  function changeNotes(sources, midi) {
    const notes = edit.draft.notes;
    if (midi < LOWEST_MIDI || midi > HIGHEST_MIDI || sources.every((i) => notes[i][1] === midi)) return;
    edit.undo.push(notes.map((n) => n.slice()));
    sources.forEach((i) => {
      notes[i][1] = midi;
    });
    edit.selected = sources;
    rebuildSheet();
    renderEditBar();
  }

  function undoEdit() {
    if (!edit.undo.length) return;
    edit.draft.notes = edit.undo.pop();
    rebuildSheet();
    renderEditBar();
  }

  // 화음의 음표 머리들 (낮은 음부터)
  function headsOf(token) {
    if (!token.heads) {
      const heads = token.els.flatMap((el) =>
        el.classList && el.classList.contains('abcjs-notehead') ? [el] : [...el.querySelectorAll('.abcjs-notehead')]
      );
      const y = (el) => {
        try {
          return el.getBBox().y;
        } catch {
          return 0;
        }
      };
      token.heads = heads.map((el) => ({ el, y: y(el) })).sort((a, b) => b.y - a.y).map((h) => h.el);
    }
    return token.heads;
  }

  function eachHead(callback) {
    sheet.blocks.forEach((block) => {
      if (!block.voices) return;
      block.voices.forEach((tokens) =>
        tokens.forEach((token) =>
          headsOf(token).forEach((head, i) => {
            const index = Math.min(i, token.midis.length - 1);
            callback(head, token, index);
          })
        )
      );
    });
  }

  function markSelection() {
    sheetScroll.querySelectorAll('.edit-selected').forEach((el) => el.classList.remove('edit-selected'));
    if (!edit.active || !edit.selected) return;
    const first = edit.selected[0];
    eachHead((head, token, i) => {
      if (token.members[i].includes(first)) head.classList.add('edit-selected');
    });
  }

  // (x, y) 가까이 있는 음표 머리 (손가락이면 넉넉하게)
  function findHead(x, y, radius) {
    let best = null;
    eachHead((head, token, i) => {
      const r = head.getBoundingClientRect();
      const d = Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom));
      if (d <= radius && (!best || d < best.d)) best = { d, head, token, i };
    });
    return best;
  }

  let previewVoice = null;
  function previewNote(midi, source) {
    if (!edit.active) return;
    initAudio();
    if (previewVoice) stopVoice(previewVoice, 0.04);
    const note = edit.draft.notes[source];
    const voice = startVoice(0, { midi, tone: (note && note[4]) || edit.draft.tone });
    previewVoice = voice;
    setTimeout(() => {
      if (previewVoice !== voice) return;
      stopVoice(voice, 0.12);
      previewVoice = null;
    }, 500);
  }

  sheetScroll.addEventListener('pointerdown', (event) => {
    if (!edit.active || !sheet.rendered || edit.drag) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const hit = findHead(event.clientX, event.clientY, event.pointerType === 'mouse' ? 8 : 20);
    if (!hit) return; // 음표가 아닌 곳은 평소처럼 스크롤
    event.preventDefault();
    const { token, i, head } = hit;
    const svg = head.ownerSVGElement;
    const ctm = svg && svg.getScreenCTM();
    edit.drag = {
      id: event.pointerId,
      head,
      sources: token.members[i],
      spelled: token.spelled[i],
      midi: token.midis[i],
      target: token.midis[i],
      steps: 0,
      startY: event.clientY,
      // 손가락은 한 칸에 적어도 8px은 움직여야 다음 음으로 (악보 한 칸은 휴대폰에서 4px 남짓이라 너무 예민하다)
      stepPx: Math.max(STAFF_STEP * (ctm ? Math.abs(ctm.d) || 1 : 1), event.pointerType === 'mouse' ? 0 : 8),
    };
    try {
      sheetScroll.setPointerCapture(event.pointerId);
    } catch {
      // 지원하지 않으면 무시
    }
    edit.selected = token.members[i];
    markSelection();
    head.classList.add('edit-dragging');
    renderEditBar();
    previewNote(token.midis[i], token.members[i][0]);
  });

  sheetScroll.addEventListener('pointermove', (event) => {
    const d = edit.drag;
    if (!d || event.pointerId !== d.id) return;
    event.preventDefault();
    const steps = Math.round((d.startY - event.clientY) / d.stepPx);
    if (steps === d.steps) return;
    const target = MuseScore.stepPitch(d.spelled, steps, edit.key);
    if (target < LOWEST_MIDI || target > HIGHEST_MIDI) return;
    d.steps = steps;
    d.head.setAttribute('transform', `translate(0 ${-steps * STAFF_STEP})`);
    editHint.textContent =
      target === d.midi ? MuseScore.noteName(d.midi, edit.key) : `${MuseScore.noteName(d.midi, edit.key)} → ${MuseScore.noteName(target, edit.key)}`;
    if (target !== d.target) previewNote(target, d.sources[0]);
    d.target = target;
  });

  function endDrag(event, commit) {
    const d = edit.drag;
    if (!d || event.pointerId !== d.id) return;
    edit.drag = null;
    d.head.classList.remove('edit-dragging');
    if (commit && d.target !== d.midi) {
      changeNotes(d.sources, d.target);
    } else {
      d.head.removeAttribute('transform');
      renderEditBar();
    }
  }

  sheetScroll.addEventListener('pointerup', (event) => endDrag(event, true));
  sheetScroll.addEventListener('pointercancel', (event) => endDrag(event, false));
  // 음표를 끄는 동안에는 악보가 스크롤되지 않게
  const holdScroll = (event) => {
    if (edit.drag) event.preventDefault();
  };
  sheetScroll.addEventListener('touchstart', holdScroll, { passive: false });
  sheetScroll.addEventListener('touchmove', holdScroll, { passive: false });

  function shiftSelected(delta) {
    if (!edit.active || !edit.selected) return;
    const sources = edit.selected;
    const midi = edit.draft.notes[sources[0]][1] + delta;
    if (midi < LOWEST_MIDI || midi > HIGHEST_MIDI) return;
    changeNotes(sources, midi);
    previewNote(midi, sources[0]);
  }

  sheetEditBtn.addEventListener('click', enterEdit);
  editFlatBtn.addEventListener('click', () => shiftSelected(-1));
  editSharpBtn.addEventListener('click', () => shiftSelected(1));
  editUndoBtn.addEventListener('click', undoEdit);
  editSaveBtn.addEventListener('click', saveEdit);
  editCancelBtn.addEventListener('click', () => {
    if (edit.undo.length > 0) confirmThen(editCancelBtn, cancelEdit, '한 번 더 누르면 고친 것을 버려요');
    else cancelEdit();
  });

  /* ---------- 녹음 목록 화면 ---------- */

  const recordingsView = document.getElementById('recordings');
  const listEl = document.getElementById('rec-list');
  const emptyEl = document.getElementById('rec-empty');
  const storageEl = document.getElementById('rec-storage');
  const selectAll = document.getElementById('rec-select-all');
  const selectedEl = document.getElementById('rec-selected');
  const playSelectedBtn = document.getElementById('rec-play-selected');
  const alongSelectedBtn = document.getElementById('rec-along-selected');
  const copySelectedBtn = document.getElementById('rec-copy-selected');
  const exportSelectedBtn = document.getElementById('rec-export-selected');
  const deleteSelectedBtn = document.getElementById('rec-delete-selected');

  let items = [];
  const selected = new Set();

  // 건반 화면은 항상 가로, 녹음 목록·악보 화면은 기기 방향을 따른다 (index.html의 updateLayout)
  function refreshLayout() {
    if (window.updateLayout) window.updateLayout();
    window.dispatchEvent(new Event('resize'));
  }

  function showRecordings() {
    if (recording.active) stopRecording();
    window.metronome.stop();
    dropdowns.forEach(closeDropdown);
    releaseAll();
    const wasOpen = appRoot.classList.contains('recordings-open');
    appRoot.classList.add('recordings-open');
    sheetView.hidden = true;
    recordingsView.hidden = false;
    if (!wasOpen) {
      // 안드로이드 홈 화면 앱은 건반을 칠 때 가로로 고정하므로 목록에서는 풀어 준다
      try {
        if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock();
      } catch {
        // 지원하지 않으면 무시
      }
      refreshLayout();
    }
    renderList();
  }

  function hideRecordings() {
    if (!appRoot.classList.contains('recordings-open')) return;
    appRoot.classList.remove('recordings-open');
    recordingsView.hidden = true;
    refreshLayout();
  }

  // 주소에 #recordings, #sheet를 붙여 두어 뒤로 가기(스와이프)로도 앞 화면으로 돌아갈 수 있게 한다
  function openRecordings() {
    if (location.hash !== '#recordings') history.pushState(null, '', '#recordings');
    showRecordings();
  }

  function closeRecordings() {
    if (location.hash === '#recordings') history.back();
    else hideRecordings();
  }

  function route() {
    const hash = location.hash;
    if (hash === '#sheet' && sheet.rendered) {
      showSheet();
    } else if (hash === '#sheet' || hash === '#recordings') {
      if (hash === '#sheet') history.replaceState(null, '', '#recordings');
      hideSheet();
      showRecordings();
    } else {
      hideSheet();
      hideRecordings();
    }
  }

  window.addEventListener('popstate', route);

  // 재생 방식: 악보 / 건반
  const viewModeButtons = [...document.querySelectorAll('#rec-view-mode [data-mode]')];
  let viewMode = settings.recView === 'keys' ? 'keys' : 'sheet';

  function setViewMode(mode) {
    viewMode = mode;
    settings.recView = mode;
    saveSettings();
    viewModeButtons.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === mode)));
  }

  viewModeButtons.forEach((b) => b.addEventListener('click', () => setViewMode(b.dataset.mode)));
  setViewMode(viewMode);

  function playItems(list) {
    if (list.length === 0) return;
    if (viewMode === 'sheet') {
      openSheet(list);
    } else {
      initAudio();
      closeRecordings();
      loadSession(list, 'keys', { fromList: true });
      play();
    }
  }

  // 불러와서 같이 치기: 건반 화면으로 돌아가 메뉴 바에 플레이어를 띄운다 (재생은 ▶로)
  function loadAlong(list) {
    if (list.length === 0) return;
    initAudio();
    loadSession(list, 'along');
    closeRecordings();
  }

  listBtn.addEventListener('click', openRecordings);
  document.getElementById('rec-back').addEventListener('click', closeRecordings);

  async function renderList() {
    try {
      items = await recordStore.all();
    } catch (error) {
      console.error(error);
      items = [];
      showToast('이 브라우저에서는 녹음 목록을 불러올 수 없어요');
    }
    // 녹음 시각 순 (복사본은 원본 바로 위)
    items.sort((a, b) => b.createdAt - a.createdAt || (b.copiedAt || 0) - (a.copiedAt || 0));
    [...selected].forEach((id) => {
      if (!items.some((item) => item.id === id)) selected.delete(id);
    });

    listEl.replaceChildren(...items.map(renderItem));
    emptyEl.hidden = items.length > 0;
    updateSelection();
    renderPlayingState();
    updateStorage();
  }

  function renderItem(item) {
    const li = document.createElement('li');
    li.className = 'rec-item';
    li.dataset.id = item.id;

    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'rec-item-check';
    check.checked = selected.has(item.id);
    check.setAttribute('aria-label', `${item.title} 선택`);
    check.addEventListener('change', () => {
      if (check.checked) selected.add(item.id);
      else selected.delete(item.id);
      updateSelection();
    });

    const info = document.createElement('div');
    info.className = 'rec-info';
    const title = document.createElement('input');
    title.className = 'rec-title';
    title.value = item.title;
    title.enterKeyHint = 'done';
    title.maxLength = 100;
    title.setAttribute('aria-label', '녹음 제목 (눌러서 바꾸기)');
    title.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') title.blur();
      if (event.key === 'Escape') {
        title.value = item.title;
        title.blur();
      }
    });
    // 제목을 누르면 바로 고칠 수 있고, 다른 곳을 누르거나 완료(Enter)를 누르면 저장한다
    title.addEventListener('focus', () => li.classList.add('editing'));
    title.addEventListener('blur', async () => {
      li.classList.remove('editing');
      const next = title.value.trim();
      if (!next || next === item.title) {
        title.value = item.title;
        return;
      }
      item.title = next;
      try {
        await recordStore.put(item);
      } catch {
        showToast('제목을 저장하지 못했어요');
      }
    });
    const meta = document.createElement('span');
    meta.className = 'rec-meta';
    meta.textContent = `${formatDateTime(item.createdAt)} · ${formatTime(item.duration)}`;
    info.append(title, meta);

    const play = iconButton('재생', '<path d="M8 5.5v13l10.5-6.5Z" fill="currentColor" />', () => {
      if (isSoloPlaying(item.id)) finishSession();
      else playItems([item]);
    });
    play.classList.add('rec-play');

    const along = iconButton(
      '불러와서 같이 치기',
      '<rect x="3.5" y="5" width="17" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="1.8" /><path d="M9.2 19v-5.5M14.8 19v-5.5" stroke="currentColor" stroke-width="1.6" /><path d="M7.6 5v8.5h3.2V5M13.2 5v8.5h3.2V5" fill="currentColor" />',
      () => loadAlong([item])
    );

    const copy = iconButton(
      '복사',
      '<rect x="8.5" y="8.5" width="11" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.9" /><path d="M15.5 5.6V5a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 5v8A1.5 1.5 0 0 0 6 14.5h.6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" />',
      () => copyRecordings([item])
    );

    const share = iconButton(
      '파일로 내보내기',
      '<path d="M12 15V4m0 0L8 8m4-4 4 4M6 12v6.5h12V12" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />',
      () => exportRecordings([item])
    );

    const remove = iconButton(
      '삭제',
      '<path d="M5.5 7h13M10 7V5h4v2M7.5 7l.8 12h7.4l.8-12" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />',
      () => confirmThen(remove, async () => {
        if (player.session && player.session.ids.has(item.id)) endSession();
        await recordStore.remove(item.id);
        selected.delete(item.id);
        showToast('삭제했어요');
        renderList();
      })
    );
    remove.classList.add('danger');

    const buttons = document.createElement('div');
    buttons.className = 'rec-buttons';
    buttons.append(along, copy, share, remove);

    li.append(check, play, info, buttons);
    return li;
  }

  function iconButton(label, svgPath, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'icon-btn small';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${svgPath}</svg>`;
    button.addEventListener('click', onClick);
    return button;
  }

  // 지우기 같은 되돌릴 수 없는 동작은 한 번 더 눌러야 실행한다 (3초 안에)
  function confirmThen(button, action, message = '한 번 더 누르면 삭제해요') {
    if (button.classList.contains('confirming')) {
      button.classList.remove('confirming');
      clearTimeout(button.confirmTimer);
      action();
      return;
    }
    button.classList.add('confirming');
    showToast(message);
    button.confirmTimer = setTimeout(() => button.classList.remove('confirming'), 3000);
  }

  // 복사본: 녹음 시각은 원본 그대로, 제목 뒤에 (복사본)
  function copyTitle(title) {
    const suffix = ' (복사본)';
    return title.slice(0, 100 - suffix.length) + suffix;
  }

  async function copyRecordings(list) {
    if (list.length === 0) return;
    const now = Date.now();
    const copies = list.map((item, i) => ({
      ...JSON.parse(JSON.stringify(item)),
      id: newId(),
      title: copyTitle(item.title),
      copiedAt: now + i,
    }));
    try {
      for (const copy of copies) await recordStore.put(copy);
    } catch {
      showToast('복사하지 못했어요');
      return;
    }
    showToast(copies.length === 1 ? '복사했어요' : `${copies.length}개를 복사했어요`);
    await renderList();
    copies.forEach((copy, i) => {
      const li = listEl.querySelector(`.rec-item[data-id="${copy.id}"]`);
      if (!li) return;
      li.classList.add('just-added');
      setTimeout(() => li.classList.remove('just-added'), 1600);
      if (i === 0) li.scrollIntoView({ block: 'nearest' });
    });
  }

  function selectedItems() {
    return items.filter((item) => selected.has(item.id));
  }

  function updateSelection() {
    const count = selected.size;
    selectedEl.textContent = count ? `${count}개 선택` : '';
    playSelectedBtn.disabled = count === 0;
    alongSelectedBtn.disabled = count === 0;
    copySelectedBtn.disabled = count === 0;
    exportSelectedBtn.disabled = count === 0;
    deleteSelectedBtn.disabled = count === 0;
    selectAll.checked = items.length > 0 && count === items.length;
    selectAll.indeterminate = count > 0 && count < items.length;
    listEl.querySelectorAll('.rec-item').forEach((li) => {
      li.classList.toggle('selected', selected.has(li.dataset.id));
    });
  }

  function isSoloPlaying(id) {
    const s = player.session;
    return Boolean(s) && player.playing && s.mode !== 'along' && s.ids.size === 1 && s.ids.has(id);
  }

  function renderPlayingState() {
    listEl.querySelectorAll('.rec-item').forEach((li) => {
      const s = player.session;
      li.classList.toggle('playing', Boolean(s) && player.playing && s.ids.has(li.dataset.id));
      const play = li.querySelector('.rec-play');
      if (play) {
        const solo = isSoloPlaying(li.dataset.id);
        play.setAttribute('aria-label', solo ? '정지' : '재생');
        play.innerHTML = solo ? STOP_ICON : PLAY_ICON;
      }
    });
  }

  selectAll.addEventListener('change', () => {
    if (selectAll.checked) items.forEach((item) => selected.add(item.id));
    else selected.clear();
    listEl.querySelectorAll('.rec-item-check').forEach((check) => {
      check.checked = selected.has(check.closest('.rec-item').dataset.id);
    });
    updateSelection();
  });

  playSelectedBtn.addEventListener('click', () => playItems(selectedItems()));
  alongSelectedBtn.addEventListener('click', () => loadAlong(selectedItems()));
  copySelectedBtn.addEventListener('click', () => copyRecordings(selectedItems()));
  exportSelectedBtn.addEventListener('click', () => exportRecordings(selectedItems()));
  deleteSelectedBtn.addEventListener('click', () =>
    confirmThen(deleteSelectedBtn, async () => {
      const targets = selectedItems();
      if (player.session && targets.some((item) => player.session.ids.has(item.id))) endSession();
      for (const item of targets) await recordStore.remove(item.id);
      selected.clear();
      showToast(`${targets.length}개를 삭제했어요`);
      renderList();
    })
  );

  async function updateStorage() {
    let text = `기기에 저장 · ${items.length}개`;
    const bytes = items.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
    if (items.length) text += ` · ${bytes < 1024 * 1024 ? `${Math.max(Math.round(bytes / 1024), 1)}KB` : `${(bytes / 1024 / 1024).toFixed(1)}MB`}`;
    storageEl.textContent = text;
  }

  /* ---------- 파일로 내보내기 / 가져오기 ---------- */

  function safeFileName(name) {
    return name.replace(/[\\/:*?"<>|]+/g, '-').trim() || '뮤즈 녹음';
  }

  async function exportRecordings(list) {
    if (list.length === 0) return;
    const data = {
      app: 'muse',
      format: 'muse-recordings',
      version: RECORDING_VERSION,
      exportedAt: new Date().toISOString(),
      recordings: list,
    };
    const stamp = formatDate(Date.now()).replace(/[.:]/g, '').replace(' ', '-');
    const name = list.length === 1 ? `${safeFileName(list[0].title)}.json` : `뮤즈 녹음 ${list.length}개 ${stamp}.json`;
    const file = new File([JSON.stringify(data)], name, { type: 'application/json' });

    // 휴대폰에서는 공유 시트로 '파일에 저장'·AirDrop 등을 고를 수 있게 한다
    const touch = navigator.maxTouchPoints > 0;
    if (touch && navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: name });
        return;
      } catch (error) {
        if (error && error.name === 'AbortError') return;
      }
    }
    // 다운로드 파일 이름에 한글이 있으면 일부 브라우저가 'download'로 바꿔 버려서 영문으로 짓는다
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = `muse-${list.length === 1 ? '' : `${list.length}-`}${stamp}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function isValidRecording(item) {
    return (
      item &&
      typeof item === 'object' &&
      Array.isArray(item.notes) &&
      item.notes.every((note) => Array.isArray(note) && note.length >= 3 && note.slice(0, 3).every(Number.isFinite)) &&
      Number.isFinite(item.duration)
    );
  }

  function normalizeRecording(item) {
    const result = {
      id: typeof item.id === 'string' ? item.id : newId(),
      version: RECORDING_VERSION,
      title: typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 100) : '가져온 녹음',
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
      duration: Math.max(Math.round(item.duration), 0),
      tone: TONES[item.tone] ? item.tone : 'grand',
      notes: item.notes.map((note) => {
        const entry = [Math.round(note[0]), Math.round(note[1]), Math.max(Math.round(note[2]), 1), note[3] === 1 ? 1 : 0];
        if (TONES[note[4]]) entry.push(note[4]);
        return entry;
      }),
      pedal: Array.isArray(item.pedal)
        ? item.pedal.filter((p) => Array.isArray(p) && Number.isFinite(p[0])).map((p) => [Math.round(p[0]), p[1] ? 1 : 0])
        : [],
    };
    if (Number.isInteger(item.transpose) && Math.abs(item.transpose) <= 12) result.transpose = item.transpose;
    if (Number.isInteger(item.sheetKey) && item.sheetKey >= 0 && item.sheetKey < 12) result.sheetKey = item.sheetKey;
    if (Number.isFinite(item.copiedAt)) result.copiedAt = item.copiedAt;
    if (Number.isFinite(item.editedAt)) result.editedAt = item.editedAt;
    const m = item.metronome;
    if (m && MuseScore.METERS[m.meter] && Number.isFinite(m.bpm) && m.bpm >= 20 && m.bpm <= 300 && Number.isFinite(m.offset)) {
      result.metronome = { bpm: Math.round(m.bpm), meter: m.meter, offset: Math.round(m.offset) };
    }
    return result;
  }

  const importInput = document.getElementById('rec-import-file');
  document.getElementById('rec-import').addEventListener('click', () => importInput.click());

  importInput.addEventListener('change', async () => {
    const files = [...importInput.files];
    importInput.value = '';
    if (files.length === 0) return;

    let added = 0;
    let skipped = 0;
    let invalid = 0;
    const existing = new Map(items.map((item) => [item.id, item]));

    for (const file of files) {
      let data;
      try {
        data = JSON.parse(await file.text());
      } catch {
        invalid++;
        continue;
      }
      const list = Array.isArray(data) ? data : Array.isArray(data.recordings) ? data.recordings : [data];
      for (const raw of list) {
        if (!isValidRecording(raw)) {
          invalid++;
          continue;
        }
        const item = normalizeRecording(raw);
        const same = existing.get(item.id);
        if (same) {
          // 같은 녹음을 다시 가져오면 건너뛰고, id만 겹치는 다른 녹음이면 새 id를 준다
          if (same.createdAt === item.createdAt && same.notes.length === item.notes.length) {
            skipped++;
            continue;
          }
          item.id = newId();
        }
        await recordStore.put(item);
        existing.set(item.id, item);
        added++;
      }
    }

    if (added) requestPersistentStorage();
    const parts = [`${added}개를 가져왔어요`];
    if (skipped) parts.push(`${skipped}개는 이미 있어요`);
    if (invalid) parts.push(`${invalid}개는 읽을 수 없어요`);
    showToast(parts.join(' · '));
    renderList();
  });

  /* ---------- 시작 ---------- */

  if (location.hash === '#recordings' || location.hash === '#sheet') route();
})();
