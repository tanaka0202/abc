// 設定（端末内に保存。秘密でない項目はOneDrive経由で2台に共有）
import { kvGet, kvSet } from './db.js';
import { deepMerge, uuid, defaultDeviceName } from './util.js';

export const DEFAULT_SETTINGS = {
  deviceId: '',
  deviceName: '',
  gemini: {
    apiKey: '',
    paidConfirmed: false,          // 課金を有効にしたプロジェクトのキーであることを利用者が確認したか
    transcribeModel: 'gemini-3.5-transcribe',
    textModel: 'gemini-3.8-flash', // 用語補正・単語抽出
    minutesModel: 'gemini-3.8-flash',
    language: 'ja-JP',
    chunkMinutes: 10,              // 区切りの長さ。話者分離は1回30分まで。スマホのメモリを考えて10分
    tier: '1',                     // Geminiの利用段階（Tier）。'1'：書き起こしは1分あたり1万トークンまで／'2'：Tier 2以上（10万）
  },
  onedrive: {
    clientId: '',
    rootPath: '会議録音アーカイブ',
  },
  google: {
    clientId: '',
    account: '',                   // 例: 自分のGmailアドレス（ログインのヒント）
    calendarId: 'primary',
    autoCalendar: true,
    relayUrl: '',                  // 自動登録（Apps Script のウェブアプリ）のURL
    relayKey: '',                  // 自動登録の合言葉（この端末で作り、スクリプトに書き込む）
    relayAt: 0,                    // 自動登録の設定を変えた時刻（端末間で、新しいほうを使う）
  },
  recording: {
    highpass: true,
    noiseSuppression: true,
    autoGainControl: true,
    echoCancellation: false,
    holdToStop: true,
    // v3.0：録音を終えたら、確認なしで保存し、書き起こし・議事録・カレンダーの登録まで自動で進める（初期値オン）。
    // 終えてから autoDelaySec 秒の間は「保存しない」を選べる。askShortSec 秒より短い録音と、ほとんど無音の録音は、保存するか確かめる。
    // （v2.9までの autoSave（初期値オフ）は使わない）
    autoProcess: true,
    autoDelaySec: 8,
    askShortSec: 60,
    darkOnStart: 'auto',           // 録音開始で画面を黒くする：'auto'（スマホ・タブレットのみ）|'on'|'off'
    audioFormat: 'm4a',            // OneDriveに保存する録音データの形式：'m4a'（AACで圧縮。小さい）|'wav'（無圧縮。大きい）
  },
  transcript: {
    fillerLevel: 'standard',       // 'none' | 'standard'
    diarization: true,
    skipSilence: true,             // 2秒以上の無音は Gemini に送らない（速く・安くなる。時刻は録音の時刻に戻す）
  },
  memo: {
    phrases: ['決定', '要確認', '次回までに対応', '資料共有待ち', '要再検討', '異議なし'],
  },
  sync: {
    enabled: true,
    pollSec: 5,
    // 書き起こしを行う端末：'auto'＝スマホ・タブレットは保存だけ行い、PCが書き起こす／'yes'＝この端末で書き起こす／'no'＝この端末では書き起こさない
    transcribe: 'auto',
    // v3.0（PCのみ）：画面が見えていなくても（最小化・ほかのアプリの裏）、ほかの端末が保存した会議を自動で処理する
    background: true,
    // v3.0（PCのみ）：このPCで録音している間も、前の会議の書き起こしを進める（スマホ・タブレットは、録音を優先して待つ）
    transcribeWhileRecording: true,
  },
  connection: {
    autoRenew: true,               // OneDrive・Googleカレンダーのサインインを、切れる前に自動でつなぎ直す
  },
  minutes: {
    // true＝書き起こしが終わったら、続けて議事録（②）の作成とカレンダーの登録まで自動で行う（v2.9から初期値はオン。
    // v2.8までの minutes.auto（初期値オフ）は使わず、新しい名前にして全員をオンに切り替える）
    autoAll: true,
  },
  privacy: {
    localRetentionDays: 7,
    calendarSummary: true,         // カレンダーに要約を書く（会議ごとの「機密」で個別に無効化）
  },
  budget: {
    monthlyUsd: 10,
  },
  lastScene: 'room',             // 録音の場面（room：対面、speaker：PCのスピーカーの音、tab：PCのタブ音声）
  lastProjectId: 'common',
  lastTemplateId: 'standard',
};

// 2台で共有してよい項目（APIキー・トークン・端末情報は含めない）
const SHARED_KEYS = [
  ['gemini', 'transcribeModel'], ['gemini', 'textModel'], ['gemini', 'minutesModel'], ['gemini', 'language'], ['gemini', 'chunkMinutes'], ['gemini', 'tier'],
  ['google', 'clientId'], ['google', 'account'], ['google', 'calendarId'], ['google', 'autoCalendar'], ['google', 'relayUrl'], ['google', 'relayKey'], ['google', 'relayAt'],
  ['transcript', 'fillerLevel'], ['transcript', 'diarization'], ['transcript', 'skipSilence'],
  ['memo', 'phrases'], ['privacy', 'calendarSummary'], ['budget', 'monthlyUsd'], ['minutes', 'autoAll'],
];

let current = null;
const listeners = new Set();

export async function loadSettings() {
  const saved = await kvGet('settings', {});
  current = deepMerge(DEFAULT_SETTINGS, saved || {});
  let changed = false;
  // 旧版の設定の引き継ぎ：「黒くしない」を選んでいた場合だけ引き継ぐ。自動で①を始める設定は引き継がない
  const oldRec = (saved && saved.recording) || {};
  if (oldRec.blackout === false && oldRec.darkOnStart === undefined) { current.recording.darkOnStart = 'off'; changed = true; }
  if ('blackout' in current.recording || 'autoStep1' in current.recording) { delete current.recording.blackout; delete current.recording.autoStep1; changed = true; }
  // v3.0：「確認なしで①を始める」（autoSave）は、「録音を終えたら自動で最後まで」（autoProcess、初期値オン）に置き換えた
  if ('autoSave' in current.recording) { delete current.recording.autoSave; changed = true; }
  if (!current.deviceId) { current.deviceId = uuid().slice(0, 8); changed = true; }
  if (!current.deviceName) { current.deviceName = defaultDeviceName(); changed = true; }
  if (changed) await kvSet('settings', current);
  return current;
}

export function getSettings() {
  if (!current) throw new Error('設定が読み込まれていません');
  return current;
}

export async function saveSettings(patch) {
  current = deepMerge(current || DEFAULT_SETTINGS, patch);
  await kvSet('settings', current);
  for (const fn of listeners) { try { fn(current); } catch (e) { console.error(e); } }
  return current;
}

export function onSettingsChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

export function sharedPart(s = current) {
  const out = {};
  for (const [a, b] of SHARED_KEYS) {
    if (s[a] && b in s[a]) { out[a] = out[a] || {}; out[a][b] = s[a][b]; }
  }
  return out;
}

/** OneDrive上の共有設定を取り込む（端末固有・秘密の項目は無視） */
const RELAY_KEYS = new Set(['relayUrl', 'relayKey', 'relayAt']);

/** 共有設定から、この端末に取り込む内容を決める（純粋な関数） */
export function sharedPatch(shared, cur = current) {
  const patch = {};
  if (!shared || typeof shared !== 'object') return patch;
  // カレンダー自動登録の設定は、あとから変えたほうを使う（設定していない端末の空欄で、設定済みの端末を上書きしないため）
  const relayNewer = !!(shared.google && Number(shared.google.relayAt || 0) > Number((cur.google && cur.google.relayAt) || 0));
  for (const [a, b] of SHARED_KEYS) {
    if (a === 'google' && RELAY_KEYS.has(b) && !relayNewer) continue;
    if (shared[a] && b in shared[a]) { patch[a] = patch[a] || {}; patch[a][b] = shared[a][b]; }
  }
  return patch;
}

export async function applyShared(shared) {
  if (!shared || typeof shared !== 'object') return current;
  return saveSettings(sharedPatch(shared, current));
}

/** 書き込む前に：OneDrive側のカレンダー自動登録の設定のほうが新しければ、先に取り込む（古い空欄で上書きしないため） */
export async function mergeNewerRelay(shared) {
  const g = shared && shared.google;
  if (!g || !(Number(g.relayAt || 0) > Number(current.google.relayAt || 0))) return false;
  await saveSettings({ google: { relayUrl: g.relayUrl || '', relayKey: g.relayKey || '', relayAt: Number(g.relayAt) } });
  return true;
}

/** 共有設定と、この端末の設定が食い違うか（取り込んだあとも違えば、この端末のほうが新しいので書き戻す） */
export function sharedDiffers(shared, s = current) {
  return JSON.stringify(sharedPart(s)) !== JSON.stringify(sharedPart(shared && typeof shared === 'object' ? shared : {}));
}

/** 設定状況のチェック（初回設定の案内に使う） */
export function setupStatus(s = current) {
  return {
    gemini: !!(s.gemini.apiKey && s.gemini.paidConfirmed),
    geminiKeyOnly: !!(s.gemini.apiKey && !s.gemini.paidConfirmed),
    onedrive: !!s.onedrive.clientId,
    google: !!(s.google.clientId || (s.google.relayUrl && s.google.relayKey)),
    calendarRelay: !!(s.google.relayUrl && s.google.relayKey),
  };
}
