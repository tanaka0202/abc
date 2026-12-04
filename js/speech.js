// 書き起こしを速く・安くするための「話している区間」の検出と、区切りの計画。
// 2秒以上の無音は Gemini に送らず（話し声の前後には余裕を残す）、返ってきた時刻は元の録音の時刻に戻す。
// Gemini の上限は「1分あたりのトークン数」で決まるため、送る量が減った分だけ、同じ時間に多くの会議を書き起こせる。
import { SAMPLE_RATE, BYTES_PER_SAMPLE, wavHeader } from './wav.js';

export const FRAME_SEC = 0.02;      // 音量を測る単位（20ミリ秒）
const BLOCK_SEC = 10;               // 一度に読む長さ（メモリを使いすぎない）

/**
 * 録音全体（PCM・16kHz・16bit）の音量を、20ミリ秒ごとに測る（dBFS）。
 * 戻り値：Float32Array（1要素＝20ミリ秒）
 */
export async function frameLevels(pcmBlob) {
  const frame = Math.round(SAMPLE_RATE * FRAME_SEC);
  const total = Math.floor(pcmBlob.size / BYTES_PER_SAMPLE);
  const out = new Float32Array(Math.ceil(total / frame));
  const block = SAMPLE_RATE * BLOCK_SEC;
  let k = 0;
  for (let pos = 0; pos < total; pos += block) {
    const n = Math.min(block, total - pos);
    const buf = await pcmBlob.slice(pos * BYTES_PER_SAMPLE, (pos + n) * BYTES_PER_SAMPLE).arrayBuffer();
    const x = new Int16Array(buf);
    for (let i = 0; i < n; i += frame) {
      const m = Math.min(frame, n - i);
      let s = 0;
      for (let j = 0; j < m; j++) { const v = x[i + j] / 32768; s += v * v; }
      const rms = Math.sqrt(s / Math.max(1, m));
      out[k++] = rms > 0 ? Math.max(-100, 20 * Math.log10(rms)) : -100;
    }
  }
  return out.subarray(0, k);
}

function percentile(arr, p) {
  if (!arr.length) return -100;
  const step = Math.max(1, Math.floor(arr.length / 20000)); // 長い録音は間引いて求める（十分な精度）
  const xs = [];
  for (let i = 0; i < arr.length; i += step) xs.push(arr[i]);
  xs.sort((a, b) => a - b);
  return xs[Math.min(xs.length - 1, Math.floor(xs.length * p))];
}

/**
 * 話している区間を求める。
 * ・しきい値＝静かなときの音量（下から10%の位置）＋6dB（ただし -62dB より下にはしない）
 * ・しきい値を超えた部分の前後0.35秒も「話している」に含める（語頭・語尾を切らない）
 * ・それでも残る無音のうち、元の長さが minGapSec（2秒）以上のものだけを除く
 * 戻り値：{ keep: [[開始秒, 終了秒], ...], removedSec, totalSec, threshold, floor }
 */
export function speechIntervals(levels, { minGapSec = 2, padSec = 0.35, marginDb = 6, floorPct = 0.1, minThrDb = -62 } = {}) {
  const n = levels.length;
  const totalSec = n * FRAME_SEC;
  if (!n) return { keep: [], removedSec: 0, totalSec: 0, threshold: 0, floor: -100 };
  const floor = percentile(levels, floorPct);
  const threshold = Math.max(floor + marginDb, minThrDb);
  // 音量の幅がほとんどない（ずっと同じ大きさ）ときは、話し声と無音を見分けられないので、何も除かない（安全側）
  if (percentile(levels, 0.9) <= threshold) return { keep: [[0, totalSec]], removedSec: 0, totalSec, threshold, floor };
  const pad = Math.round(padSec / FRAME_SEC);
  // 話している（しきい値を超えた）フレームの前後 pad フレームも含める：直前・直後の「話している」フレームまでの距離で決める
  const active = new Uint8Array(n);
  const since = new Float64Array(n);
  let last = -Infinity;
  for (let i = 0; i < n; i++) {
    if (levels[i] > threshold) last = i;
    since[i] = i - last;
  }
  let next = Infinity;
  for (let i = n - 1; i >= 0; i--) {
    if (levels[i] > threshold) next = i;
    if (Math.min(since[i], next - i) <= pad) active[i] = 1;
  }
  // 残った無音のうち、長いものを除く（話し声の前後の余裕を足すと、元の無音は minGapSec 以上）
  const minRun = Math.max(1, Math.round((minGapSec - 2 * padSec) / FRAME_SEC));
  const keep = [];
  let removed = 0;
  let i = 0;
  let keepStart = 0;
  while (i < n) {
    if (active[i]) { i++; continue; }
    let j = i;
    while (j < n && !active[j]) j++;
    const edge = i === 0 || j === n; // 録音の最初・最後の無音
    if (j - i >= minRun || (edge && j - i >= Math.round(1 / FRAME_SEC))) {
      if (i > keepStart) keep.push([keepStart * FRAME_SEC, i * FRAME_SEC]);
      removed += j - i;
      keepStart = j;
    }
    i = j;
  }
  if (n > keepStart) keep.push([keepStart * FRAME_SEC, n * FRAME_SEC]);
  return { keep, removedSec: removed * FRAME_SEC, totalSec, threshold, floor };
}

/** 話している区間の合計の長さ（秒） */
export function keptLength(keep) {
  return keep.reduce((s, [a, b]) => s + (b - a), 0);
}

/** 録音の時刻 t → 詰めた後の時刻（除いた無音の中なら、その直前の位置） */
export function toCondensed(keep, t) {
  let u = 0;
  for (const [a, b] of keep) {
    if (t <= a) return u;
    if (t < b) return u + (t - a);
    u += b - a;
  }
  return u;
}

/**
 * 詰めた後の時刻 u → 録音の時刻。
 * atEnd：区間のちょうど境目のとき、前の区間の終わりに対応させる（発言の終わりの時刻用）
 */
export function fromCondensed(keep, u, { atEnd = false } = {}) {
  let acc = 0;
  for (let i = 0; i < keep.length; i++) {
    const [a, b] = keep[i];
    const len = b - a;
    if (u < acc + len || (atEnd && u <= acc + len) || i === keep.length - 1) return Math.min(b, a + Math.max(0, u - acc));
    acc += len;
  }
  return 0;
}

/** 区間の一覧を [from, to] の範囲に切り詰める */
export function clipKeep(keep, from, to) {
  const out = [];
  for (const [a, b] of keep) {
    const x = Math.max(a, from);
    const y = Math.min(b, to);
    if (y - x > 1e-6) out.push([x, y]);
  }
  return out;
}

/**
 * 話している区間をもとに、書き起こしの区切りを決める。
 * ・1回に送る長さ（詰めた後の長さ。前後の重なりを含む）が maxSendSec 以下になるようにする
 * ・区切る位置は、なるべく除いた無音（話の切れ目）にする。なければ、1秒ごとの音量（levels）で最も静かな秒
 * ・前後の重なり overlapSec は「話している時間」で数える（話者をそろえるため）
 * 戻り値：[{ start, end, sliceStart, sliceEnd, keep, sendSec }]（時刻は録音全体での秒）
 */
export function planSpeechSlices(keep, totalSec, { maxSendSec, overlapSec = 8, levels = [], searchSec = 45 } = {}) {
  const U = keptLength(keep);
  if (!keep.length || U < 0.5) return [];
  const core = Math.max(30, maxSendSec - 2 * overlapSec);
  // 詰めた後の時間での、話の切れ目（区間の境目）
  const gaps = [];
  let acc = 0;
  for (let i = 0; i < keep.length - 1; i++) {
    acc += keep[i][1] - keep[i][0];
    gaps.push({ u: acc, t: (keep[i][1] + keep[i + 1][0]) / 2 }); // 元の時刻は、除いた無音のまん中
  }
  const cuts = []; // { u, t }
  let u0 = 0;
  while (U - u0 > core + 1e-6) {
    const target = u0 + core;
    const lo = Math.max(u0 + Math.min(60, core / 2), target - searchSec);
    let best = null;
    for (const g of gaps) if (g.u > lo && g.u <= target + 1e-6) best = g; // 範囲内で最も後ろの切れ目
    if (!best) {
      // 切れ目がない（長く話し続けている）：最も静かな秒で区切る
      let cutU = target;
      let quiet = Infinity;
      for (let u = Math.floor(lo); u <= Math.floor(target); u++) {
        const t = fromCondensed(keep, u);
        const v = Number.isFinite(levels[Math.floor(t)]) ? levels[Math.floor(t)] : 0;
        if (v <= quiet) { quiet = v; cutU = u; }
      }
      if (cutU <= u0) cutU = target;
      best = { u: cutU, t: fromCondensed(keep, cutU) };
    }
    cuts.push(best);
    u0 = best.u;
  }
  // 最後の区切りが短すぎる（1分未満）なら、前の区切りにまとめる（送る長さの上限を超えない範囲で）
  if (cuts.length && U - cuts[cuts.length - 1].u < 60) {
    const prevU = cuts.length > 1 ? cuts[cuts.length - 2].u : 0;
    if (U - prevU + overlapSec <= maxSendSec) cuts.pop();
  }
  const bounds = [{ u: 0, t: 0 }, ...cuts, { u: U, t: totalSec }];
  const out = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const first = i === 0;
    const last = i === bounds.length - 2;
    const start = bounds[i].t;
    const end = bounds[i + 1].t;
    const sliceStart = first ? 0 : fromCondensed(keep, Math.max(0, bounds[i].u - overlapSec));
    const sliceEnd = last ? totalSec : fromCondensed(keep, Math.min(U, bounds[i + 1].u + overlapSec), { atEnd: true });
    const k = clipKeep(keep, sliceStart, sliceEnd);
    out.push({ start, end, sliceStart, sliceEnd, keep: k, sendSec: keptLength(k) });
  }
  return out;
}

/**
 * 区切りの話している部分だけをつないだ WAV を作る（Blob をつなぐだけで、メモリに読み込まない）。
 * 戻り値：{ wav, sendSec, map }。map は、送った音声の時刻を録音の時刻に戻すための表
 */
export function condensedWav(pcmBlob, keep) {
  const total = Math.floor(pcmBlob.size / BYTES_PER_SAMPLE);
  const parts = [];
  const map = [];
  let samples = 0;
  for (const [a, b] of keep) {
    const x = Math.max(0, Math.min(total, Math.round(a * SAMPLE_RATE)));
    const y = Math.max(x, Math.min(total, Math.round(b * SAMPLE_RATE)));
    if (y <= x) continue;
    map.push({ dst: samples / SAMPLE_RATE, src: x / SAMPLE_RATE, len: (y - x) / SAMPLE_RATE });
    parts.push(pcmBlob.slice(x * BYTES_PER_SAMPLE, y * BYTES_PER_SAMPLE));
    samples += y - x;
  }
  const wav = new Blob([wavHeader(samples, SAMPLE_RATE), ...parts], { type: 'audio/wav' });
  return { wav, sendSec: samples / SAMPLE_RATE, map };
}

/** 送った音声の時刻 u → 録音の時刻。atEnd：境目では前の部分の終わりに対応させる */
export function mapBack(map, u, { atEnd = false } = {}) {
  if (!map.length) return u;
  for (let i = 0; i < map.length; i++) {
    const m = map[i];
    if (u < m.dst + m.len || (atEnd && u <= m.dst + m.len + 1e-6) || i === map.length - 1) {
      return m.src + Math.min(m.len, Math.max(0, u - m.dst));
    }
  }
  return u;
}

/** 書き起こしの発言（時刻は送った音声での秒）を、録音の時刻に戻す */
export function remapSegments(segs, map) {
  return segs.map((s) => {
    const start = mapBack(map, s.start);
    const end = Math.max(start, mapBack(map, s.end, { atEnd: true }));
    return { ...s, start, end };
  });
}
