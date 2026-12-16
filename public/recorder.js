'use strict';

/*
 * 녹음: 소리 자체가 아니라 '어떤 음을 언제 얼마나 눌렀는지'를 텍스트(숫자)로 기기(IndexedDB)에 저장한다.
 * 1분 연주가 수 KB 정도라 개수 제한은 두지 않는다.
 *
 * 녹음 한 개의 모양 (파일로 내보낼 때도 같다)
 * {
 *   id, version: 1, title, createdAt(ms), duration(ms), tone,
 *   notes: [[시작ms, 실제 소리 MIDI, 길이ms, 줄(0 위 / 1 아래), (음색: 녹음 중 바꾼 경우만)], ...],
 *   pedal: [[시각ms, 1 밟음 / 0 뗌], ...]
 * }
 * piano.js의 전역(startVoice, stopVoice, initAudio, audio, settings, sustainOn, TONES, pianoEvents)을 쓴다.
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
    };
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
    stopPlayback();
  };

  recBtn.addEventListener('click', () => {
    if (recording.active) stopRecording();
    else startRecording();
  });

  /* ---------- 재생 ---------- */

  // 녹음 하나를 '언제 소리를 내고 언제 줄일지' 목록으로 바꾼다.
  // 건반을 뗄 때 페달을 밟고 있었다면 페달을 뗄 때까지 울린다.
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
    return item.notes.map(([start, midi, dur, , tone]) => {
      let end = start + dur;
      if (pedalDownAt(end)) end = Math.max(end, nextPedalUp(end));
      return { start, end, midi, tone: tone || item.tone };
    });
  }

  const playerEl = document.getElementById('rec-player');
  const playerLabel = document.getElementById('rec-player-label');
  const playerTime = document.getElementById('rec-player-time');
  const progressBar = document.getElementById('rec-progress-bar');
  const listBtn = document.getElementById('list-btn');

  const player = {
    playing: false,
    ids: new Set(),
    events: [],
    index: 0,
    pending: [], // 소리를 낸 뒤 아직 줄이기를 예약하지 않은 음: { voice, end }
    startAt: 0, // AudioContext 시각
    ctx: null,
    total: 0,
    timer: null,
  };

  const LOOKAHEAD = 0.2; // 초: 이만큼 앞의 음까지 미리 예약한다

  function playRecordings(items) {
    stopPlayback();
    if (items.length === 0) return;
    initAudio();
    player.events = items.flatMap(buildSchedule).sort((a, b) => a.start - b.start);
    player.total = Math.max(...items.map((item) => item.duration), ...player.events.map((e) => e.end));
    player.ids = new Set(items.map((item) => item.id));
    player.index = 0;
    player.pending = [];
    player.ctx = audio.ctx;
    player.startAt = audio.ctx.currentTime + 0.12;
    player.playing = true;
    playerLabel.textContent = items.length === 1 ? items[0].title : `${items.length}개 함께 재생 중`;
    playerEl.hidden = false;
    listBtn.classList.add('playing');
    tickPlayback();
    player.timer = setInterval(tickPlayback, 25);
    renderPlayingState();
  }

  function tickPlayback() {
    if (!player.playing) return;
    // 오디오가 새로 만들어졌으면(백그라운드 복귀 등) 이어서 재생할 수 없으므로 멈춘다
    if (!audio.ctx || audio.ctx !== player.ctx) {
      stopPlayback();
      return;
    }
    const now = audio.ctx.currentTime;
    const horizon = now + LOOKAHEAD;

    while (player.index < player.events.length && player.startAt + player.events[player.index].start / 1000 < horizon) {
      const event = player.events[player.index++];
      const voice = startVoice(0, { midi: event.midi, tone: event.tone, when: player.startAt + event.start / 1000 });
      player.pending.push({ voice, end: player.startAt + event.end / 1000 });
    }

    player.pending = player.pending.filter((item) => {
      if (item.end >= horizon) return true;
      stopVoice(item.voice, undefined, item.end);
      return false;
    });

    const elapsed = Math.min(Math.max((now - player.startAt) * 1000, 0), player.total);
    playerTime.textContent = `${formatTime(elapsed)} / ${formatTime(player.total)}`;
    progressBar.style.width = `${player.total ? (elapsed / player.total) * 100 : 100}%`;

    if (player.index >= player.events.length && player.pending.length === 0 && now > player.startAt + player.total / 1000 + 0.3) {
      stopPlayback();
    }
  }

  function stopPlayback() {
    if (!player.playing) return;
    player.playing = false;
    clearInterval(player.timer);
    player.pending.forEach((item) => stopVoice(item.voice, 0.05));
    player.pending = [];
    player.ids.clear();
    playerEl.hidden = true;
    listBtn.classList.remove('playing');
    renderPlayingState();
  }

  document.getElementById('rec-stop').addEventListener('click', stopPlayback);

  /* ---------- 녹음 목록 화면 ---------- */

  const recordingsView = document.getElementById('recordings');
  const listEl = document.getElementById('rec-list');
  const emptyEl = document.getElementById('rec-empty');
  const storageEl = document.getElementById('rec-storage');
  const selectAll = document.getElementById('rec-select-all');
  const selectedEl = document.getElementById('rec-selected');
  const playSelectedBtn = document.getElementById('rec-play-selected');
  const exportSelectedBtn = document.getElementById('rec-export-selected');
  const deleteSelectedBtn = document.getElementById('rec-delete-selected');

  let items = [];
  const selected = new Set();

  function showRecordings() {
    if (recording.active) stopRecording();
    dropdowns.forEach(closeDropdown);
    releaseAll();
    appRoot.classList.add('recordings-open');
    recordingsView.hidden = false;
    renderList();
  }

  function hideRecordings() {
    appRoot.classList.remove('recordings-open');
    recordingsView.hidden = true;
  }

  // 주소에 #recordings를 붙여 두어 뒤로 가기(스와이프)로도 건반 화면으로 돌아갈 수 있게 한다
  function openRecordings() {
    if (location.hash !== '#recordings') history.pushState(null, '', '#recordings');
    showRecordings();
  }

  function closeRecordings() {
    if (location.hash === '#recordings') history.back();
    else hideRecordings();
  }

  window.addEventListener('popstate', () => {
    if (location.hash === '#recordings') showRecordings();
    else hideRecordings();
  });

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
    items.sort((a, b) => b.createdAt - a.createdAt);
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
    title.readOnly = true;
    title.setAttribute('aria-label', '녹음 제목');
    title.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') title.blur();
      if (event.key === 'Escape') {
        title.value = item.title;
        title.blur();
      }
    });
    title.addEventListener('blur', async () => {
      if (title.readOnly) return;
      title.readOnly = true;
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
    meta.textContent = `${formatTime(item.duration)} · ${item.notes.length}음 · ${TONES[item.tone] || ''} · ${formatDate(item.createdAt)}`;
    info.append(title, meta);

    const play = iconButton('재생', '<path d="M8 5.5v13l10.5-6.5Z" fill="currentColor" />', () => {
      if (player.playing && player.ids.size === 1 && player.ids.has(item.id)) stopPlayback();
      else playRecordings([item]);
    });
    play.classList.add('rec-play');

    const rename = iconButton(
      '제목 바꾸기',
      '<path d="M5 19h3.5L18.5 9 15 5.5 5 15.5Z M13.5 7l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" />',
      () => {
        li.classList.add('editing');
        title.readOnly = false;
        title.focus();
        title.select();
      }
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
        if (player.ids.has(item.id)) stopPlayback();
        await recordStore.remove(item.id);
        selected.delete(item.id);
        showToast('삭제했어요');
        renderList();
      })
    );
    remove.classList.add('danger');

    const buttons = document.createElement('div');
    buttons.className = 'rec-buttons';
    buttons.append(rename, share, remove);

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
  function confirmThen(button, action) {
    if (button.classList.contains('confirming')) {
      button.classList.remove('confirming');
      clearTimeout(button.confirmTimer);
      action();
      return;
    }
    button.classList.add('confirming');
    showToast('한 번 더 누르면 삭제해요');
    button.confirmTimer = setTimeout(() => button.classList.remove('confirming'), 3000);
  }

  function selectedItems() {
    return items.filter((item) => selected.has(item.id));
  }

  function updateSelection() {
    const count = selected.size;
    selectedEl.textContent = count ? `${count}개 선택` : '';
    playSelectedBtn.disabled = count === 0;
    exportSelectedBtn.disabled = count === 0;
    deleteSelectedBtn.disabled = count === 0;
    selectAll.checked = items.length > 0 && count === items.length;
    selectAll.indeterminate = count > 0 && count < items.length;
    listEl.querySelectorAll('.rec-item').forEach((li) => {
      li.classList.toggle('selected', selected.has(li.dataset.id));
    });
  }

  function renderPlayingState() {
    listEl.querySelectorAll('.rec-item').forEach((li) => {
      const playing = player.playing && player.ids.has(li.dataset.id);
      li.classList.toggle('playing', playing);
      const play = li.querySelector('.rec-play');
      if (play) {
        const solo = playing && player.ids.size === 1;
        play.setAttribute('aria-label', solo ? '정지' : '재생');
        play.innerHTML = solo
          ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" /></svg>'
          : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5Z" fill="currentColor" /></svg>';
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

  playSelectedBtn.addEventListener('click', () => playRecordings(selectedItems()));
  exportSelectedBtn.addEventListener('click', () => exportRecordings(selectedItems()));
  deleteSelectedBtn.addEventListener('click', () =>
    confirmThen(deleteSelectedBtn, async () => {
      const targets = selectedItems();
      if (targets.some((item) => player.ids.has(item.id))) stopPlayback();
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
    return {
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

  if (location.hash === '#recordings') showRecordings();
})();
