'use strict';

/*
 * 녹음(누른 시각·길이, ms)을 박자에 맞춰 악보로 바꾼다. 결과는 ABC 악보 표기 문자열이고,
 * 그리는 일은 abcjs(vendor/abcjs-basic-min.js)가 한다.
 *
 * - 메트로놈을 켜고 녹음했으면 그때의 템포·박자·첫 박 위치를 그대로 쓴다.
 * - 아니면 음이 시작된 시각들을 보고 템포를 추정한 뒤, 조금씩 빨라지거나 느려지는 것을 따라가며 박에 맞춘다.
 * - 가장 짧은 음은 16분음표. 가운데 도(C4) 이상은 높은음자리표, 아래는 낮은음자리표에 적는다.
 * - 조표는 친 음들로 짐작한다 (녹음할 때 조 옮김 설정이 있으면 그 조를 조금 더 우선).
 */
(function (root) {
  // 한 박 = 4분음표(x/4) 또는 점4분음표(6/8). 악보의 가장 작은 단위(unit)는 16분음표.
  const METERS = {
    '2/4': { beats: 2, unitsPerBeat: 4, unitsPerBar: 8 },
    '3/4': { beats: 3, unitsPerBeat: 4, unitsPerBar: 12 },
    '4/4': { beats: 4, unitsPerBeat: 4, unitsPerBar: 16 },
    '6/8': { beats: 2, unitsPerBeat: 6, unitsPerBar: 12 },
  };

  const KEY_SIGNATURES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  const KEY_LABELS = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
  const SHARP_COUNT = { C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, 'F#': 6 };
  const FLAT_COUNT = { F: 1, Bb: 2, Eb: 3, Ab: 4, Db: 5 };
  const NATURAL_LETTERS = { 0: 'C', 2: 'D', 4: 'E', 5: 'F', 7: 'G', 9: 'A', 11: 'B' };
  const LETTER_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

  // 음표 길이(16분음표 개수)로 쓸 수 있는 값: 16분, 8분, 점8분, 4분, 점4분, 2분, 점2분, 온음표
  const NOTE_LENGTHS = [16, 12, 8, 6, 4, 3, 2, 1];

  const pc = (n) => ((n % 12) + 12) % 12;
  const mod = (n, m) => ((n % m) + m) % m;

  /* ---------- 템포 추정 ---------- */

  // 시각들이 period 간격의 격자에 얼마나 잘 맞는지 (1 = 완벽, 0 = 무관) 와 격자의 위치
  function gridFit(times, period) {
    let c = 0;
    let s = 0;
    for (const t of times) {
      const a = (2 * Math.PI * t) / period;
      c += Math.cos(a);
      s += Math.sin(a);
    }
    const angle = Math.atan2(s, c);
    return { fit: Math.hypot(c, s) / times.length, phase: ((angle / (2 * Math.PI)) * period + period) % period };
  }

  function estimateTempo(onsets) {
    if (onsets.length < 3) return { bpm: 90, beatPhase: onsets[0] || 0 };
    let best = null;
    for (let bpm = 48; bpm <= 168; bpm += 0.5) {
      const beat = 60000 / bpm;
      const eighth = gridFit(onsets, beat / 2);
      const quarter = gridFit(onsets, beat);
      // 사람들이 흔히 치는 빠르기(♩=70~120)를 조금 더 믿는다
      const prior = Math.exp(-0.5 * (Math.log2(bpm / 92) / 0.55) ** 2);
      const score = (0.55 * eighth.fit + 0.45 * quarter.fit) * (0.55 + 0.45 * prior);
      if (!best || score > best.score) best = { score, bpm, beatPhase: quarter.phase };
    }
    return best;
  }

  /* ---------- 시각 → 악보 위치 ---------- */

  // anchors: [{ t(ms), pos(16분음표 단위) }] 를 이어 붙인 꺾은선으로 시각과 악보 위치를 서로 바꾼다
  function makeTimeline(anchors, unitAtEnd) {
    const first = anchors[0];
    const last = anchors[anchors.length - 1];
    const unitAtStart = anchors.length > 1 ? (anchors[1].t - first.t) / (anchors[1].pos - first.pos) : unitAtEnd;

    function find(key, value) {
      let lo = 0;
      let hi = anchors.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (anchors[mid][key] <= value) lo = mid;
        else hi = mid;
      }
      return lo;
    }

    return {
      posAt(t) {
        if (t <= first.t) return first.pos + (t - first.t) / unitAtStart;
        if (t >= last.t) return last.pos + (t - last.t) / unitAtEnd;
        const i = find('t', t);
        const a = anchors[i];
        const b = anchors[i + 1];
        return a.pos + ((t - a.t) / (b.t - a.t)) * (b.pos - a.pos);
      },
      timeAt(pos) {
        if (pos <= first.pos) return first.t + (pos - first.pos) * unitAtStart;
        if (pos >= last.pos) return last.t + (pos - last.pos) * unitAtEnd;
        const i = find('pos', pos);
        const a = anchors[i];
        const b = anchors[i + 1];
        return a.t + ((pos - a.pos) / (b.pos - a.pos)) * (b.t - a.t);
      },
    };
  }

  // 메트로놈 녹음: 박자가 고정. 사람이 소리를 듣고 누르기까지 늦는 만큼(중앙값)을 보정한다.
  function fixedTimeline(onsets, unit, origin) {
    const offsets = onsets.map((t) => {
      const pos = (t - origin) / unit;
      return (pos - Math.round(pos)) * unit;
    });
    offsets.sort((a, b) => a - b);
    const median = offsets.length ? offsets[offsets.length >> 1] : 0;
    const start = Math.abs(median) < unit * 0.4 ? origin + median : origin;
    return makeTimeline([{ t: start, pos: 0 }, { t: start + unit, pos: 1 }], unit);
  }

  // 메트로놈 없는 녹음: 추정한 템포에서 시작해, 음이 올 때마다 박을 조금씩 고쳐 가며 따라간다
  function trackedTimeline(onsets, unit0, origin) {
    let unit = unit0;
    let lastT = origin;
    let lastPos = 0;
    const anchors = [{ t: origin, pos: 0 }];
    for (const t of onsets) {
      const n = Math.round((t - lastT) / unit);
      if (n <= 0) continue;
      const predicted = lastT + n * unit;
      const error = t - predicted;
      unit = Math.min(Math.max(unit + (0.2 * error) / n, unit0 * 0.8), unit0 * 1.25);
      lastT = predicted + 0.6 * error;
      lastPos += n;
      anchors.push({ t, pos: lastPos });
    }
    return makeTimeline(anchors, unit);
  }

  function clusterOnsets(notes) {
    const starts = notes.map((n) => n[0]).sort((a, b) => a - b);
    const onsets = [];
    for (const t of starts) {
      if (!onsets.length || t - onsets[onsets.length - 1] > 35) onsets.push(t);
    }
    return onsets;
  }

  /* ---------- 조 ---------- */

  const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  function correlate(hist, profile, tonic) {
    const n = 12;
    const mh = hist.reduce((a, b) => a + b, 0) / n;
    const mp = profile.reduce((a, b) => a + b, 0) / n;
    let num = 0;
    let dh = 0;
    let dp = 0;
    for (let i = 0; i < n; i++) {
      const h = hist[(i + tonic) % n] - mh;
      const p = profile[i] - mp;
      num += h * p;
      dh += h * h;
      dp += p * p;
    }
    return dh && dp ? num / Math.sqrt(dh * dp) : 0;
  }

  // 조표(장조 기준 으뜸음의 음이름 번호)를 고른다. 단조는 나란한조(같은 조표)의 장조로 바꾼다.
  function estimateKey(notes, transpose) {
    const preferred = Number.isFinite(transpose) ? pc(transpose) : null;
    if (notes.length < 6) return preferred ?? 0;
    const hist = new Array(12).fill(0);
    notes.forEach(([, midi, dur]) => {
      hist[pc(midi)] += Math.min(Math.max(dur, 80), 2000);
    });
    let best = { score: -Infinity, key: 0 };
    for (let tonic = 0; tonic < 12; tonic++) {
      const candidates = [
        { key: tonic, score: correlate(hist, MAJOR_PROFILE, tonic) },
        { key: (tonic + 3) % 12, score: correlate(hist, MINOR_PROFILE, tonic) - 0.02 },
      ];
      for (const c of candidates) {
        if (c.key === preferred) c.score += 0.08;
        if (c.score > best.score) best = c;
      }
    }
    return best.key;
  }

  function signatureFor(key) {
    const name = KEY_SIGNATURES[key];
    const sig = {};
    if (SHARP_COUNT[name]) [...'FCGDAEB'].slice(0, SHARP_COUNT[name]).forEach((l) => (sig[l] = 1));
    if (FLAT_COUNT[name]) [...'BEADGCF'].slice(0, FLAT_COUNT[name]).forEach((l) => (sig[l] = -1));
    return { name, sig, flats: Boolean(FLAT_COUNT[name]) };
  }

  // MIDI 번호 → 글자·올림내림·옥타브
  function spell(midi, key, signature) {
    const p = pc(midi);
    if (key === 6 && p === 5) return withOctave(midi, 'E', 1); // F♯장조의 E♯
    if (NATURAL_LETTERS[p]) return withOctave(midi, NATURAL_LETTERS[p], 0);
    const useFlat = signature.flats || (key === 0 && (p === 3 || p === 10));
    return useFlat ? withOctave(midi, NATURAL_LETTERS[p + 1], -1) : withOctave(midi, NATURAL_LETTERS[p - 1], 1);
  }

  function withOctave(midi, letter, acc) {
    const natural = midi - acc;
    const octave = Math.floor(natural / 12) - 1;
    return { letter, acc, octave, midi };
  }

  function abcPitch({ letter, octave }) {
    if (octave >= 5) return letter.toLowerCase() + "'".repeat(octave - 5);
    return letter + ','.repeat(4 - octave);
  }

  /* ---------- 악보 만들기 ---------- */

  // options.key: 조표를 정해 준다 (악보를 고치는 동안 조표가 바뀌지 않게)
  function buildScore(recording, options = {}) {
    // 녹음 안의 몇 번째 음인지(sources)를 기억해 두어, 악보에서 음표를 고치면 녹음의 그 음을 바꿀 수 있게 한다
    const notes = [];
    const sources = [];
    (recording.notes || []).forEach((n, i) => {
      if (!Number.isFinite(n[0]) || !Number.isFinite(n[1])) return;
      notes.push(n);
      sources.push(i);
    });
    const metro = recording.metronome && METERS[recording.metronome.meter] && recording.metronome.bpm > 0 ? recording.metronome : null;
    const meterId = metro ? metro.meter : '4/4';
    const meter = METERS[meterId];
    const onsets = clusterOnsets(notes);

    let bpm;
    let timeline;
    if (metro) {
      bpm = metro.bpm;
      const unit = 60000 / bpm / meter.unitsPerBeat;
      timeline = fixedTimeline(onsets, unit, metro.offset || 0);
    } else {
      const tempo = estimateTempo(onsets);
      bpm = tempo.bpm;
      const beat = 60000 / bpm;
      const unit = beat / meter.unitsPerBeat;
      // 첫 음 바로 앞(또는 거의 같은 때)의 박을 첫 마디의 첫 박으로 삼는다
      const first = onsets.length ? onsets[0] : 0;
      let origin = tempo.beatPhase + Math.floor((first - tempo.beatPhase) / beat) * beat;
      if (first - origin > beat - unit / 2) origin += beat;
      timeline = trackedTimeline(onsets, unit, origin);
      // 따라가며 고친 결과의 평균 빠르기를 보여 준다
      if (onsets.length > 1) {
        const span = timeline.posAt(onsets[onsets.length - 1]) - timeline.posAt(onsets[0]);
        if (span > 0) bpm = 60000 / (((onsets[onsets.length - 1] - onsets[0]) / span) * meter.unitsPerBeat);
      }
    }

    const key = validKey(options.key) ?? validKey(recording.sheetKey) ?? estimateKey(notes, recording.transpose);
    const signature = signatureFor(key);

    // 페달을 밟고 있던 구간 (악보 위치)
    const pedalSpans = [];
    let downAt = null;
    (recording.pedal || []).forEach(([t, on]) => {
      if (on && downAt === null) downAt = t;
      if (!on && downAt !== null) {
        pedalSpans.push([timeline.posAt(downAt), timeline.posAt(t)]);
        downAt = null;
      }
    });
    if (downAt !== null) pedalSpans.push([timeline.posAt(downAt), Infinity]);
    const pedalAt = (pos) => pedalSpans.some(([a, b]) => pos >= a - 0.5 && pos < b);

    // 음 → 위치·길이 (16분음표 단위)
    const voices = [[], []];
    notes.forEach(([start, midi, dur], i) => {
      const s = Math.round(timeline.posAt(start));
      const e = Math.max(Math.round(timeline.posAt(start + dur)), s + 1);
      voices[midi >= 60 ? 0 : 1].push({ s, e, midi, start, source: sources[i] });
    });

    const bar = meter.unitsPerBar;
    const allStarts = voices.flat().map((n) => n.s);
    const firstBar = allStarts.length ? Math.floor(Math.min(...allStarts) / bar) : 0;
    const origin = firstBar * bar;

    // 목소리(높은음/낮은음)마다 화음 덩어리로 묶고, 쉼표를 채운다
    const segmentsByVoice = voices.map((list) => {
      const groups = new Map();
      list.forEach((n) => {
        if (!groups.has(n.s)) groups.set(n.s, []);
        groups.get(n.s).push(n);
      });
      const starts = [...groups.keys()].sort((a, b) => a - b);
      return starts.map((s, i) => {
        const group = groups.get(s);
        const next = i + 1 < starts.length ? starts[i + 1] : Infinity;
        let end = Math.min(Math.max(...group.map((n) => n.e)), next);
        if (next !== Infinity) {
          const gap = next - end;
          const length = end - s;
          // 다음 음 직전에 살짝 일찍 뗀 것, 페달로 이어지는 것은 쉼표 대신 길게 적는다
          if (gap > 0 && (gap <= 1 || (gap <= 2 && length >= 6) || (pedalAt(end) && gap <= bar))) end = next;
        }
        // 박 끝 바로 앞에서 뗀 긴 음은 박 끝까지 (예: 2분음표를 살짝 짧게 친 것)
        if (end - s >= 3 && mod(end, meter.unitsPerBeat) === meter.unitsPerBeat - 1 && end + 1 <= next) end += 1;
        const midis = [...new Set(group.map((n) => n.midi))].sort((a, b) => a - b);
        const members = midis.map((m) => group.filter((n) => n.midi === m).map((n) => n.source));
        return { s: s - origin, e: end - origin, midis, members, startMs: Math.min(...group.map((n) => n.start)) };
      });
    });

    const lastEnd = Math.max(1, ...segmentsByVoice.flat().map((seg) => seg.e));
    const barCount = Math.max(1, Math.ceil(lastEnd / bar));
    const total = barCount * bar;

    // 길이를 마디·박 경계에 맞게 쓸 수 있는 음표 길이들로 나눈다
    function splitLength(from, to) {
      const pieces = [];
      let a = from;
      while (a < to) {
        const barEnd = (Math.floor(a / bar) + 1) * bar;
        const limit = Math.min(to, barEnd);
        const inBar = a % bar;
        const onBeat = inBar % meter.unitsPerBeat === 0;
        const nextBeat = (Math.floor(a / meter.unitsPerBeat) + 1) * meter.unitsPerBeat;
        const room = onBeat ? limit - a : Math.min(limit, nextBeat) - a;
        const len = NOTE_LENGTHS.find((l) => l <= room && l <= bar);
        pieces.push({ pos: a, len });
        a += len;
      }
      return pieces;
    }

    const tokens = [];
    const voiceTexts = segmentsByVoice.map((segments, voiceIndex) => {
      const pieces = [];
      let cursor = 0;
      segments.forEach((seg) => {
        if (seg.s > cursor) splitLength(cursor, seg.s).forEach((p) => pieces.push({ ...p, rest: true }));
        const parts = splitLength(seg.s, seg.e);
        parts.forEach((p, i) => pieces.push({ ...p, seg, first: i === 0, tie: i < parts.length - 1 }));
        cursor = seg.e;
      });
      if (cursor < total) splitLength(cursor, total).forEach((p) => pieces.push({ ...p, rest: true }));

      let text = '';
      let barState = {};
      let currentBar = 0;
      pieces.forEach((piece) => {
        const barIndex = Math.floor(piece.pos / bar);
        if (barIndex !== currentBar) {
          text += ' |';
          currentBar = barIndex;
          barState = {};
        }
        if (piece.pos % meter.unitsPerBeat === 0 || piece.rest) text += ' ';
        const lengthText = piece.len === 1 ? '' : String(piece.len);
        if (piece.rest) {
          text += `z${lengthText}`;
          return;
        }
        const spelled = [];
        const pitches = piece.seg.midis.map((midi) => {
          const n = spell(midi, key, signature);
          spelled.push(n);
          const id = `${n.letter}${n.octave}`;
          const current = id in barState ? barState[id] : signature.sig[n.letter] || 0;
          let prefix = '';
          if (n.acc !== current) {
            prefix = n.acc === 1 ? '^' : n.acc === -1 ? '_' : '=';
            barState[id] = n.acc;
          }
          return prefix + abcPitch(n);
        });
        const body = pitches.length === 1 ? pitches[0] : `[${pitches.join('')}]`;
        tokens.push({
          voice: voiceIndex,
          offset: text.length,
          startMs: piece.first ? piece.seg.startMs : timeline.timeAt(piece.pos + origin),
          endMs: timeline.timeAt(piece.pos + piece.len + origin),
          // 화음이면 낮은 음부터: 소리(midi), 녹음 안의 음 번호들, 악보에 적은 글자
          midis: piece.seg.midis,
          members: piece.seg.members,
          spelled,
        });
        text += body + lengthText + (piece.tie ? '-' : '');
      });
      return `${text} |]`;
    });

    const header = [
      'X:1',
      `M:${meterId}`,
      'L:1/16',
      `K:${signature.name}`,
      '%%score {V1 V2}',
      'V:V1 clef=treble',
      'V:V2 clef=bass',
    ].join('\n');
    let abc = `${header}\n`;
    const voiceOffsets = [];
    voiceTexts.forEach((text, i) => {
      const prefix = `[V:V${i + 1}]`;
      voiceOffsets.push(abc.length + prefix.length);
      abc += `${prefix}${text}\n`;
    });
    tokens.forEach((token) => {
      token.char = voiceOffsets[token.voice] + token.offset;
    });

    return {
      abc,
      tokens,
      meter: meterId,
      bpm: Math.round(bpm),
      estimated: !metro,
      keyLabel: KEY_LABELS[key],
      key,
      bars: barCount,
    };
  }

  function validKey(value) {
    return Number.isInteger(value) && value >= 0 && value < 12 ? value : null;
  }

  // 악보에 적힌 음(spelled)을 오선 위에서 steps칸(줄·칸 하나씩) 옮긴 음. 조표를 따른다.
  const LETTERS = 'CDEFGAB';
  function stepPitch(spelled, steps, key) {
    if (!steps) return spelled.midi;
    const d = spelled.octave * 7 + LETTERS.indexOf(spelled.letter) + steps;
    const letter = LETTERS[mod(d, 7)];
    const octave = Math.floor(d / 7);
    return (octave + 1) * 12 + LETTER_PC[letter] + (signatureFor(key).sig[letter] || 0);
  }

  // 화면에 보여 줄 음 이름 (예: F♯5)
  function noteName(midi, key) {
    const n = spell(midi, key, signatureFor(key));
    return `${n.letter}${n.acc === 1 ? '♯' : n.acc === -1 ? '♭' : ''}${n.octave}`;
  }

  const api = { buildScore, stepPitch, noteName, METERS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MuseScore = api;
})(typeof window !== 'undefined' ? window : globalThis);
