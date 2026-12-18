// 画面全体の制御
import { el, clear, $, fmtTime, fmtDateTime, uuid, errorMessage, isMobile, isTouchDevice, APP_VERSION, debounce, sleep } from './util.js';
import { loadSettings, getSettings, saveSettings, setupStatus, sharedPart, applyShared, sharedDiffers, mergeNewerRelay } from './settings.js';
import { putSession, getSession, listSessions, requestPersistence, wipeAll, getChunks, getFiles, kvGet, kvSet } from './db.js';
import { Recorder } from './recorder.js';
import { msLogin, msGetToken, msSignedIn, msLogout, msSilent, msRenewal, googleLogin, googleTokenValid, googleLogout, googleSilent, googleRenewal, completePendingAuth, canBounce, frameKnownFail, reachable, silentRedirect, NeedLogin, redirectUri } from './auth.js';
import * as od from './onedrive.js';
import * as vocab from './vocab.js';
import * as memos from './memos.js';
import * as pipe from './pipeline.js';
import { LivePublisher, LiveWatcher, StandbyAgent, requestRemoteStop, requestRemote, requestRemoteStart, readAllMemos, rootPath, metaPath } from './sync.js';
import { testApiKey, SPEND_URL, BILLING_URL, haltExpired } from './gemini.js';
import { eventsAround, relayReady, relayCall, relayHealthy } from './gcal.js';
import { newRelayKey, relayScript, RELAY_URL_RE, RELAY_KEY_RE } from './gasrelay.js';
import * as tp from './textproc.js';
import { getUsage, getKaizen } from './usage.js';
import { pcmBlobFromChunks, wavFromPcmBlob } from './wav.js';
import { qrCanvas } from './qr.js';
import { SETUP_PREFIX, setupPayload, encodeSetup, parseSetup } from './setuplink.js';
import { Blackout } from './blackout.js';
import { toast, holdButton, confirmDialog, formDialog, renderMarkdown, chip, progressBar, section, icon } from './ui.js';

// ---------------------------------------------------------------------------
// 状態
// ---------------------------------------------------------------------------
const S = {
  view: 'meeting',
  rec: null,            // 録音中の Recorder
  session: null,        // この端末の現在の会議
  publisher: null,      // 録音状況の発信
  remote: null,         // 他の端末で録音中・処理中の会議
  remoteMeta: null,     // その会議の session.json
  draft: null,          // 録音前に書いたメモの受け皿
  memoT0: null,         // メモを書き始めた時刻
  myMemos: [],
  otherMemos: [],
  proc: null,           // 処理中の状態 { sessionId, kind, phase, progress }
  queue: [],            // 処理待ち [{ id, session, phase: 'all'|'save'|'transcribe' }]
  unsaved: [],          // 録音は終えたが、まだ保存していない会議
  pending: null,        // 直前に終えた、保存するかの確認待ちの会議
  standbyAgent: null,   // この端末が待機中（ほかの端末からの録音開始を待つ）
  remoteStandby: null,  // 待機中の、ほかの端末
  awaiting: new Map(),  // 保存済みで、ほかの端末（PC）の書き起こしを待っている会議
  detail: null,         // 詳細表示中の会議
  detailTab: 'transcript',
  audioUrl: null,
  editTranscript: false,
  editMinutes: false,
  list: [],
  listQuery: '',
  searchHits: null,
  vocabProject: 'common',
  recovered: [],
  warnings: [],
  status: { ms: false, google: false },
  level: -100,
  halt: null,           // Geminiが止まっている（月の利用上限・前払い残高0・1日の上限）{ code, message, apiMessage, at, items }
  // v3.0：録音を終えたら自動で最後まで
  autoPend: null,       // 録音を終えた後、自動で保存を始めるまでの待ち { id, at }（この間は「保存しない」を選べる）
  autoTimer: null,
  holdReason: null,     // 自動で保存せず、確かめている理由（'short'＝短い録音／'silent'＝ほとんど無音）
  procPause: null,      // この端末の書き起こしを、録音のために一時停止する合図（スマホ・タブレット）
  leader: false,        // このブラウザで、自動処理を受け持つ画面か（同じPCで複数の画面を開いても、1つだけが処理する）
  hiddenSince: 0,       // 画面が見えなくなった時刻（0＝見えている）
  hbAt: 0, hbSig: '',   // 在席の知らせを最後に書いた時刻と内容
  workers: null,        // 自動で処理する端末（PC）の状態（スマホ側で表示する）{ state, worker, last, at }
};
const watcher = new LiveWatcher({ onChange: onRemoteChange, onStandby: onRemoteStandby, onError: () => {} });

// ---------------------------------------------------------------------------
// 起動
// ---------------------------------------------------------------------------
/** アプリのファイルの版がそろっているか確かめる（更新の途中で、画面のデザインだけ古い版のまま、という状態を防ぐ） */
async function checkVersion() {
  const verEl = $('#app-ver');
  if (verEl) verEl.textContent = `v${APP_VERSION.replace(/\.0$/, '')}`;
  let cssVer = '';
  try { cssVer = getComputedStyle(document.documentElement).getPropertyValue('--app-version').replace(/["'\s]/g, ''); } catch { /* 無視 */ }
  let retried = false;
  try { retried = sessionStorage.getItem('verRetry') === APP_VERSION; } catch { /* 無視 */ }
  if (cssVer === APP_VERSION) { try { sessionStorage.removeItem('verRetry'); } catch { /* 無視 */ } return true; }
  if (!retried) {
    try { sessionStorage.setItem('verRetry', APP_VERSION); } catch { return false; }
    try { const keys = await caches.keys(); await Promise.all(keys.map((k) => caches.delete(k))); } catch { /* 無視 */ }
    const files = ['./', './css/app.css', './js/app.js', './js/blackout.js', './js/util.js', './js/ui.js', './js/recorder.js', './js/settings.js', './js/sync.js', './js/pipeline.js'];
    await Promise.allSettled(files.map((f) => fetch(f, { cache: 'reload' })));
    location.reload();
    return false;
  }
  if (verEl) verEl.textContent += '（更新中）';
  setTimeout(() => toast('アプリの更新が反映されている途中です（一部が古い版のままです）。数分待ってから、アプリを閉じて開き直してください。', 'warn', 12000), 500);
  return true;
}

async function boot() {
  if (!(await checkVersion())) return;
  await loadSettings();
  await vocab.loadVocab();
  requestPersistence();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(() => {});

  // ほかの端末のQRコードから開かれた場合（設定は画面の中だけで扱い、URLからはすぐ消す）
  let setupRaw = null;
  if (location.hash.startsWith(SETUP_PREFIX)) {
    setupRaw = location.hash.slice(SETUP_PREFIX.length);
    history.replaceState(null, '', location.pathname + location.search);
  }
  if (location.hash === '#auth-return') {
    history.replaceState(null, '', location.pathname + location.search);
    // 自動のつなぎ直し（silent）で戻ってきたときは、成功しても失敗しても何も表示しない
    try { const p = await completePendingAuth(); if (p && !p.silent) toast(p.provider === 'ms' ? 'OneDriveにサインインしました' : 'Googleカレンダーを連携しました', 'ok'); } catch (e) { toast(errorMessage(e), 'error'); }
  }
  // サインインが切れていて、見えない枠でのつなぎ直しが使えない端末：画面を出す前に、一瞬だけサービスへ移動して戻る
  if (!setupRaw && (await bounceIfNeeded({ early: true }))) return;
  S.status.ms = await msSignedIn();
  S.status.google = relayReady() || await googleTokenValid();
  S.vocabProject = getSettings().lastProjectId || 'common';
  vocab.setVocabUploader(uploadVocab);

  S.halt = await kvGet('ai_halt', null);
  if (S.halt && haltExpired(S.halt)) setTimeout(() => resumeHalt({ auto: true }), 8000); // 月や日が変わって、上限が戻った
  S.recovered = await pipe.findInterrupted(null);
  const rt = await kvGet('remoteTarget');
  if (rt && Date.now() - (rt.savedAt || 0) < 24 * 3600 * 1000) S.remote = rt;

  S.hiddenSince = document.visibilityState === 'visible' ? 0 : Date.now();
  electLeader();
  bindNav();
  render();
  if (setupRaw) offerSetupImport(setupRaw);
  // アプリを開いたまま、同じ画面でQRコードのリンクが開かれた場合（ページは読み込み直されない）
  window.addEventListener('hashchange', () => {
    if (!location.hash.startsWith(SETUP_PREFIX)) return;
    const raw = location.hash.slice(SETUP_PREFIX.length);
    history.replaceState(null, '', location.pathname + location.search);
    offerSetupImport(raw);
  });
  if (new URLSearchParams(location.search).get('action') === 'record') setTimeout(() => { const b = $('#btn-start'); if (b) b.focus(); }, 300);

  window.addEventListener('beforeunload', (e) => { if (S.rec || S.proc || S.queue.length) { e.preventDefault(); e.returnValue = ''; } });
  document.addEventListener('visibilitychange', () => {
    const vis = document.visibilityState === 'visible';
    S.hiddenSince = vis ? 0 : Date.now();
    if (vis) { refreshRemoteMemos(); keepConnections(); scanWaiting(); refreshWorkers(); }
    writeHeartbeat(true);
  });
  // 利用者が操作を始めたら、画面ごとの移動（つなぎ直し）はしない
  const touched = () => { S.touched = true; };
  window.addEventListener('pointerdown', touched, { capture: true, once: true });
  window.addEventListener('keydown', touched, { capture: true, once: true });

  if (S.status.ms) afterMsReady();
  pipe.cleanupLocal().catch(() => {});
  setInterval(refreshRemoteMemos, 15000);
  setInterval(pollRemoteMeta, 10000);
  setInterval(pollAwaiting, 20000);
  setInterval(scanWaiting, 30000);
  // v3.0：自動で処理する端末（PC）は、数分ごとに在席を知らせる。保存だけ行う端末（スマホ）は、PCの状態をときどき確かめる
  setInterval(() => writeHeartbeat(), 60 * 1000);
  setInterval(() => { if (!transcribesHere() && document.visibilityState === 'visible') refreshWorkers(); }, 3 * 60 * 1000);
  // 開いたままの間に、上限が戻った（1日の上限は太平洋時間の0時、月の利用上限は月の初め）
  setInterval(() => { if (S.halt && haltExpired(S.halt)) resumeHalt({ auto: true }); }, 5 * 60 * 1000);
  refreshUnsaved();
  setInterval(tickRemote, 1000);
  // サインインの自動更新：開いた直後と、開いている間は5分ごとに確かめる
  keepConnections({ startup: true });
  setInterval(() => keepConnections(), 5 * 60 * 1000);
  // カレンダーの自動登録（Apps Script）：登録できずに保留になった予定を、開いた直後・2分ごと・通信が戻ったとき・画面に戻ったときに登録し直す
  const retryCal = () => { if (relayReady()) flushCalendarPending(); };
  setTimeout(retryCal, 3000);
  setInterval(retryCal, 2 * 60 * 1000);
  window.addEventListener('online', retryCal);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') retryCal(); });
  // 画面テスト用の入口（テストで __mtgrecTest を用意したときだけ。ふだんは何もしない）
  if (globalThis.__mtgrecTest) Object.assign(globalThis.__mtgrecTest, { S, keepConnections: (o) => keepConnections(o), scanWaiting: (f) => scanWaiting(f), writeHeartbeat: (f) => writeHeartbeat(f) });
}

// ---------------------------------------------------------------------------
// サインインの自動更新（OneDriveは約24時間、Googleカレンダーは約1時間で切れるため、切れる前につなぎ直す）
// ---------------------------------------------------------------------------
/** いま、どちらのつなぎ直しが必要か。'no'｜'soon'（早めに更新したい）｜'expired'（切れている） */
async function renewalNeeds() {
  const st = getSettings();
  return {
    ms: st.onedrive.clientId ? await msRenewal() : 'no',
    google: st.google.clientId && !relayReady(st) ? await googleRenewal() : 'no', // 自動登録（Apps Script）を使う場合は、Googleのサインインは要らない
  };
}

/**
 * 画面ごと一瞬だけサービスへ移動して、つなぎ直す（見えない枠でのつなぎ直しが使えない端末向け）。
 * early＝画面を出す前（起動の直後）。移動するときは true を返す（その後、このページは切り替わる）。
 * 録音中・処理中・操作を始めた後・オフラインのときは、移動しない。
 */
async function bounceIfNeeded({ early = false, only = null } = {}) {
  const st = getSettings();
  if (st.connection.autoRenew === false || location.search || navigator.onLine === false) return false;
  if (S.rec || S.proc || S.queue.length || S.standbyAgent || S.pending || S.touched || document.visibilityState !== 'visible') return false;
  const needs = await renewalNeeds();
  for (const p of ['ms', 'google']) {
    if (only && only !== p) continue;
    if (needs[p] !== 'expired') continue;
    if (early && !(await frameKnownFail(p))) continue; // まだ見えない枠を試していない端末は、先にそちらを試す
    if (!(await canBounce(p)) || !(await reachable(p))) continue;
    if (S.rec || S.proc || S.touched) return false;
    await silentRedirect(p, p === 'ms' ? { clientId: st.onedrive.clientId } : { clientId: st.google.clientId, account: st.google.account });
    return true;
  }
  return false;
}

/** 切れそう・切れているサインインを、画面を出さずにつなぎ直す。startup＝アプリを開いた直後 */
async function keepConnections({ startup = false } = {}) {
  const st = getSettings();
  if (st.connection.autoRenew === false || navigator.onLine === false || S.keeping) return;
  if (!startup && Date.now() - (S.keptAt || 0) < 60 * 1000) return;
  S.keeping = true;
  S.keptAt = Date.now();
  let flush = startup;
  try {
    const needs = await renewalNeeds();
    if (needs.ms !== 'no') {
      const was = S.status.ms;
      // 起動の直後は短めに待つ（つなぎ直せない端末で、画面ごとの移動に早く切り替えるため）
      const ok = await msSilent(st.onedrive.clientId, { timeoutMs: startup ? 5000 : 8000 });
      if (ok) {
        S.status.ms = true;
        renderHeader();
        if (!was) afterMsReady();
      } else if (needs.ms === 'expired' && startup && (await bounceIfNeeded({ only: 'ms' }))) return;
      else if (!ok && needs.ms === 'expired' && (await backgroundBounce())) return;
    }
    if (needs.google !== 'no') {
      const ok = await googleSilent(st.google.clientId, st.google.account, { timeoutMs: startup ? 5000 : 8000 });
      if (ok) { S.status.google = true; renderHeader(); flush = true; } else if (needs.google === 'expired') {
        if (S.status.google) { S.status.google = false; renderHeader(); }
        if (startup && (await bounceIfNeeded({ only: 'google' }))) return;
      }
    }
    if (flush && (await googleTokenValid())) flushCalendarPending();
  } catch { /* 次回 */ } finally { S.keeping = false; }
}

/** 保留になっていたカレンダー登録（サインイン切れ・通信の途切れ）を、つながったときにまとめて行う */
async function flushCalendarPending() {
  const st = getSettings();
  if ((!st.google.clientId && !relayReady(st)) || !st.google.autoCalendar || S.flushingCal) return;
  S.flushingCal = true;
  try {
    for (const rec of await listSessions()) {
      if (!rec.calendarPending || !rec.folderPath || Date.now() - (rec.startedAt || 0) > 14 * 86400000) continue;
      if (S.proc && S.proc.sessionId === rec.id) continue;
      const s = S.session && S.session.id === rec.id ? S.session : rec;
      try {
        if (await pipe.tryCalendar(s, s.minutes && s.minutes.data)) { await pipe.writeMeta(s); S.calFlushed = (S.calFlushed || 0) + 1; }
      } catch { /* 次回 */ }
    }
  } finally { S.flushingCal = false; }
}

/** カレンダーを使える状態にする（利用者の操作の直後に呼ぶ）：切れていれば、まず画面を出さずにつなぎ直し、だめならサインイン画面を開く */
async function googleInteractive() {
  const g = getSettings().google;
  if (await googleTokenValid()) return true;
  // サインイン画面は、操作から数秒以内でないとブラウザに止められるため、つなぎ直しは2.5秒だけ待つ
  const quick = await Promise.race([googleSilent(g.clientId, g.account, { timeoutMs: 2500 }), new Promise((r) => setTimeout(() => r(false), 2600))]);
  if (!quick) await googleLogin(g.clientId, g.account);
  S.status.google = true;
  renderHeader();
  return true;
}

async function afterMsReady() {
  if (getSettings().sync.enabled) watcher.start();
  // 単語帳・設定を2台で共有
  try {
    const remoteVocab = await od.readJson(od.joinPath(rootPath(), '_app', 'vocabulary.json'));
    if (remoteVocab) { const changed = await vocab.mergeRemote(remoteVocab); if (changed) await uploadVocab(vocab.getVocab()); }
    else await uploadVocab(vocab.getVocab());
    const shared = await od.readJson(od.joinPath(rootPath(), '_app', 'settings.json'));
    if (shared) await applyShared(shared);
    // 相手にない項目や、この端末のほうが新しい項目（カレンダーの自動登録など）があれば書き戻す
    if (!shared || sharedDiffers(shared)) await od.uploadJson(od.joinPath(rootPath(), '_app', 'settings.json'), sharedPart());
    if (shared && relayReady() && !S.status.google) { S.status.google = true; renderHeader(); flushCalendarPending().catch(() => {}); }
  } catch (e) {
    if (e instanceof NeedLogin) { S.status.ms = false; renderHeader(); }
  }
  if (S.view === 'list') loadList();
  // 保存済みで書き起こしを待っている会議（この端末で保存したもの）の見張りを再開する
  try {
    for (const x of await listSessions()) {
      if (x.status === 'saved' && x.folderPath && Date.now() - (x.audioSavedAt || 0) < 24 * 3600 * 1000) S.awaiting.set(x.id, x);
    }
  } catch { /* 無視 */ }
  scanWaiting();
  writeHeartbeat(true);
  if (!transcribesHere()) refreshWorkers();
  resumeAutoSaves(); // 自動で保存する前にアプリが閉じられた録音を、保存して進める
}

async function uploadVocab(v) {
  if (!getSettings().onedrive.clientId || !S.status.ms) return;
  await od.ensureFolder(od.joinPath(rootPath(), '_app'));
  await od.uploadJson(od.joinPath(rootPath(), '_app', 'vocabulary.json'), v);
}

async function ensureMs(interactive) {
  const st = getSettings();
  if (!st.onedrive.clientId) return false;
  try {
    await msGetToken(st.onedrive.clientId, { silent: !interactive });
    if (!S.status.ms) { S.status.ms = true; renderHeader(); }
    return true;
  } catch (e) {
    if (e instanceof NeedLogin && interactive) {
      // 前回と同じアカウントで開く（ブラウザにサインイン状態が残っていれば、窓はすぐ閉じる）
      await msLogin(st.onedrive.clientId, { quick: true });
      S.status.ms = true;
      renderHeader();
      afterMsReady();
      return true;
    }
    S.status.ms = false;
    renderHeader();
    if (!(e instanceof NeedLogin)) throw e;
    return false;
  }
}

// ---------------------------------------------------------------------------
// ナビゲーション
// ---------------------------------------------------------------------------
const VIEWS = [
  { id: 'meeting', label: '会議', icon: 'pen' },
  { id: 'list', label: '一覧', icon: 'list' },
  { id: 'vocab', label: '単語帳', icon: 'book' },
  { id: 'settings', label: '設定', icon: 'sliders' },
];

function bindNav() {
  const nav = $('#nav');
  clear(nav);
  for (const v of VIEWS) {
    nav.appendChild(el('button', { type: 'button', class: 'nav-btn', dataset: { view: v.id }, onclick: () => go(v.id) },
      el('span', { class: 'nav-icon' }, icon(v.icon, 22)), el('span', { class: 'nav-label' }, v.label)));
  }
}

function go(view) {
  if (S.view === 'detail' && view !== 'detail') leaveDetail();
  S.view = view;
  render();
  window.scrollTo(0, 0);
  if (view === 'list') loadList();
}

/** 部品をまとめて追加する（空の値は飛ばす。標準の append は null を「null」という文字として表示してしまうため） */
function appendAll(node, ...children) {
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

function render() {
  renderHeader();
  for (const b of document.querySelectorAll('.nav-btn')) b.classList.toggle('active', b.dataset.view === S.view || (S.view === 'detail' && b.dataset.view === 'list'));
  const main = $('#main');
  clear(main);
  if (S.view === 'meeting') main.appendChild(viewMeeting());
  else if (S.view === 'list') main.appendChild(viewList());
  else if (S.view === 'vocab') main.appendChild(viewVocab());
  else if (S.view === 'settings') main.appendChild(viewSettings());
  else if (S.view === 'detail') main.appendChild(viewDetail());
}

function renderHeader() {
  const box = $('#status');
  if (!box) return;
  clear(box);
  const st = getSettings();
  const ss = setupStatus(st);
  box.appendChild(chip(!ss.onedrive ? 'OneDrive 未設定' : S.status.ms ? 'OneDrive ✓' : 'OneDrive 要サインイン', !ss.onedrive ? 'muted' : S.status.ms ? 'ok' : 'warn'));
  box.appendChild(S.halt && ss.gemini ? chip('Gemini 停止中', 'warn') : chip(ss.gemini ? 'Gemini ✓' : ss.geminiKeyOnly ? 'Gemini 課金確認待ち' : 'Gemini 未設定', ss.gemini ? 'ok' : 'warn'));
  if (ss.google) {
    // 自動登録（Apps Script）は期限切れがないので、設定の誤りで失敗したときだけ「要確認」を出す
    const relay = relayReady(st);
    const calOk = relay ? relayHealthy() : S.status.google;
    box.appendChild(chip(calOk ? 'カレンダー ✓' : relay ? 'カレンダー 要確認' : 'カレンダー 要更新', calOk ? 'ok' : relay ? 'warn' : 'muted'));
  }
  if (ss.onedrive && ss.gemini && workerOn(st)) {
    const c = chip(S.leader ? '自動処理 ✓' : '自動処理（別の画面）', S.leader ? 'ok' : 'muted');
    c.title = S.leader ? 'このPCは、ほかの端末が保存した会議の書き起こし・議事録・カレンダーの登録を、自動で行います（最小化しても動きます。閉じると止まります）' : '同じPCで開いている、別のこのアプリの画面が、自動処理を受け持っています';
    box.appendChild(c);
  } else if (ss.onedrive && !transcribesHere() && S.workers) {
    const w = S.workers;
    const name = (w.worker && w.worker.deviceName) || (w.last && w.last.deviceName) || 'PC';
    const c = w.state === 'ok' ? chip('PC ✓', 'ok') : w.state === 'halted' ? chip('PC Gemini停止', 'warn') : chip('PC 未起動', 'muted');
    c.title = w.state === 'ok' ? `${name}が自動で処理します` : w.state === 'halted' ? `${name}のGeminiが止まっています` : `書き起こしをするPCが動いていません${w.last ? `（最後の確認：${tp.agoText(Date.now() - (w.last.at || 0))}）` : ''}`;
    box.appendChild(c);
  }
  if (S.rec) box.appendChild(chip(`録音中 ${fmtTime(S.rec.elapsed)}`, 'rec'));
  else if (S.standbyAgent) box.appendChild(chip('待機中', 'warn'));
  else if (S.remote && S.remote.status === 'recording') box.appendChild(chip(`${S.remote.deviceName}で録音中`, 'live'));
}

// ===========================================================================
// 会議（録音＋メモ）
// ===========================================================================
function memoTarget() {
  if (S.rec && S.session) return S.session;
  if (S.remote) return { id: S.remote.sessionId, startedAt: S.remote.startedAt, folderPath: S.remote.folderPath, title: S.remote.title, isRemote: true };
  if (S.session && S.session.status !== 'done') return S.session;
  if (!S.draft) S.draft = { id: uuid(), startedAt: null, folderPath: null, title: '', isDraft: true };
  return S.draft;
}

/** ほかの端末で録音中で、この端末はメモを取るだけのとき：録音の表示を最小にして、メモを広く使う */
function memoFocus() {
  return !!(S.remote && S.remote.status === 'recording' && !S.rec && !S.showLocalRec && !S.standbyAgent);
}
function applyMeetingLayout() {
  const g = $('#meeting-grid');
  if (g) g.classList.toggle('memo-focus', memoFocus());
}

function viewMeeting() {
  const wrap = el('div', { class: 'grid-2 meeting', id: 'meeting-grid' });
  const left = el('div', { class: 'col' });
  const right = el('div', { class: 'col' });
  left.appendChild(el('div', { id: 'halt-box' }));
  left.appendChild(el('div', { id: 'recover-box' }));
  left.appendChild(el('div', { id: 'remote-box' }));
  left.appendChild(el('div', { id: 'unsaved-box' }));
  left.appendChild(el('div', { id: 'rec-box' }));
  left.appendChild(el('div', { id: 'proc-box' }));
  right.appendChild(el('div', { id: 'memo-box' }));
  appendAll(wrap, left, right);
  wrap.classList.toggle('memo-focus', memoFocus());
  queueMicrotask(() => { renderHalt(); renderRecover(); renderRemote(); renderUnsaved(); renderRec(); renderProc(); renderMemoBox(); refreshUnsaved(); });
  return wrap;
}

// ---------------------------------------------------------------------------
// Geminiが止まったとき（月の利用上限・前払い残高0・1日の上限）：待っても戻らないので、
// ほかの会議の書き起こしも止め、理由と直し方を示す。直したら「再開する」で、止まった会議を続きから処理する。
// ---------------------------------------------------------------------------
const HALT_INFO = {
  spend_cap: {
    what: '今月の利用額が、Google AI Studioで設定した「月の利用上限」（Monthly spend cap）に達しました。',
    how: '前払いの残高やGoogle AI Proのクレジットとは別の設定で、残高があっても、今月の利用額が上限に達すると止まります。下のボタンでAI Studioの「Spend」の画面を開き、今月の利用額と上限を確かめて、「Edit spend cap」で上限を引き上げてください（月ごとの上限です）。',
    url: SPEND_URL, link: '月の利用上限の画面を開く', resume: '上限を引き上げたので再開する',
  },
  prepay: {
    what: 'Gemini APIの前払い残高が0ドルになりました。',
    how: '下のボタンでAI Studioの「Billing」の画面を開き、残高を追加してください（Google AI Proのクレジットは、前払い残高が0ドルより多いときだけ使われます）。',
    url: BILLING_URL, link: '支払い（Billing）の画面を開く', resume: '残高を追加したので再開する',
  },
  tier_cap: {
    what: 'Geminiの請求先アカウント全体の「月の上限」（利用段階ごとにGoogleが決めている上限。Tier 1は月250ドル）に達しました。',
    how: 'AI Studioで自分で決める「月の利用上限」とは別のもので、同じ請求先アカウントにつないだすべてのプロジェクトの利用額の合計で数えます。翌月1日（米国太平洋時間。日本時間の1日の夕方）に戻り、アプリを開いていれば自動で再開します。急ぐ場合は、下のボタンでAI Studioの「Billing」の画面を開き、利用段階を確かめて、上限の引き上げを申請してください。',
    url: BILLING_URL, link: '支払い（Billing）の画面を開く', resume: '再開する',
  },
  daily_limit: {
    what: 'Geminiの1日あたりの利用回数の上限に達しました。',
    how: '上限は、日本時間の17時ごろ（米国の夏時間〔3月中旬〜11月初め〕の間は16時ごろ）に戻ります。録音データは保存済みです。上限が戻った後は、アプリを開いていれば自動で再開します。すぐに試すときは「再開する」を押してください。',
    url: null, link: '', resume: '再開する',
  },
};

async function setHalt(e, item) {
  const first = !S.halt;
  if (!S.halt) S.halt = { code: e.code, message: errorMessage(e), apiMessage: e.apiMessage || '', at: Date.now(), items: [] };
  else Object.assign(S.halt, { code: e.code, message: errorMessage(e), apiMessage: e.apiMessage || S.halt.apiMessage });
  if (item && !S.halt.items.some((x) => x.id === item.id && x.step === item.step)) S.halt.items.push(item);
  await kvSet('ai_halt', S.halt);
  renderHeader();
  renderHalt();
  S.hbAt = 0; // ほかの端末（スマホ）に、Geminiが止まったことをすぐ知らせる
  writeHeartbeat(true);
  if (first) toast('Geminiが止まりました。理由と再開のしかたを、「会議」の画面の上に表示しています。', 'error', 10000);
}

/** 止まった会議を、続きから処理する（quiet：お知らせを出さない。auto：上限が戻ったので自動で再開する） */
async function resumeHalt({ quiet = false, auto = false } = {}) {
  const h = S.halt;
  S.halt = null;
  await kvSet('ai_halt', null);
  renderHeader();
  renderHalt();
  S.hbAt = 0;
  writeHeartbeat(true);
  if (!h) return;
  if (auto) toast('Geminiの上限が戻ったので、止まっていた会議の処理を再開します。', 'ok', 6000);
  else if (!quiet) toast('再開します。止まっていた会議を、続きから処理します。', 'ok', 6000);
  const step2 = [];
  for (const it of h.items || []) {
    try {
      let s = await getSession(it.id);
      if ((!s || !s.folderPath || !(s.steps && s.steps.audio)) && it.folderPath) s = await pipe.loadRemoteSession(it.folderPath);
      if (!s) continue;
      if (it.step === 'step2') { if (s.steps && s.steps.transcript && !s.steps.minutes) step2.push(s); }
      else if (!(s.steps && s.steps.transcript)) enqueue(s, s.steps && s.steps.audio ? 'transcribe' : 'all');
    } catch { /* 次の会議へ */ }
  }
  if (S.view === 'meeting') { renderProc(); }
  (async () => {
    await processQueue();
    for (const s of step2) { if (!S.halt) await autoMinutes(s); }
    scanWaiting(true);
  })();
}

function renderHalt() {
  const box = $('#halt-box');
  if (!box) return;
  clear(box);
  const h = S.halt;
  if (!h) return;
  const info = HALT_INFO[h.code] || HALT_INFO.spend_cap;
  const est = el('p', { class: 'muted small', id: 'halt-usage' });
  const n = (h.items || []).length;
  box.appendChild(el('section', { class: 'card notice halt', id: 'halt-card' },
    el('h2', {}, 'Geminiが止まっています'),
    el('p', {}, info.what),
    el('p', { class: 'small' }, info.how),
    est,
    el('p', { class: 'muted small' }, `${n ? `止まっている会議：${n}件。` : ''}録音は保存済みです。「再開する」を押すと、止まった会議を続きから処理します（ほかの端末が保存した会議も、続けて書き起こします）。`),
    el('div', { class: 'row' },
      info.url ? el('a', { class: 'btn', id: 'halt-link', href: info.url, target: '_blank', rel: 'noopener' }, info.link) : null,
      el('button', { class: 'btn primary', type: 'button', id: 'btn-halt-resume', onclick: () => resumeHalt() }, info.resume)),
    h.code === 'spend_cap' ? el('details', { class: 'sub', id: 'halt-check' }, el('summary', {}, '上限まで使っていないはずなのに止まる場合'),
      el('ol', { class: 'small' },
        el('li', {}, 'AI Studioの「Spend」の画面の左上で、このアプリのAPIキーを作ったプロジェクトを選んでいるか確かめてください（APIキーの画面の「プロジェクト」の欄で分かります）。月の利用上限は、プロジェクトごとの設定です。'),
        el('li', {}, '「今月の利用額」には、Google AI Proのクレジットで支払われた分も含まれるとみられます（Googleの説明には書かれていませんが、そう考えると合う報告があります）。クレジットや前払いの残高が残っていても、上限に届くと止まります。'),
        el('li', {}, '上限を変えてから反映されるまで、10分ほどかかることがあります。少し待ってから「再開する」を押してください。'),
        el('li', {}, '利用額が上限よりはっきり少ないのに止まり続ける場合は、Google側の不具合の報告もあります。上限をいったん引き上げて設定し直すか、AI Studioの「Send feedback」から知らせてください。'))) : null,
    h.apiMessage ? el('details', { class: 'sub' }, el('summary', {}, 'Geminiからのメッセージ（英語）'), el('p', { class: 'small' }, h.apiMessage)) : null));
  if (h.code === 'spend_cap' || h.code === 'tier_cap' || h.code === 'prepay') {
    (async () => {
      try {
        const m = tp.monthlySummary(await getUsage());
        est.textContent = `このアプリの記録（この端末）では、今月の推定利用額は約${m.cost.toFixed(2)}ドルです（音声${Math.round(m.audioSec / 60)}分・${m.calls}回。公開単価からの目安です。正確な金額は、AI Studioの「Spend」の画面で確かめられます）。`;
      } catch { /* 表示しない */ }
    })();
  }
}

function renderRecover() {
  const box = $('#recover-box');
  if (!box) return;
  clear(box);
  for (const s of S.recovered) {
    box.appendChild(el('div', { class: 'card notice' },
      el('p', {}, `前回の録音「${s.title}」（${fmtTime(s.durationSec)}）が途中で終わっています。録音された部分は端末内に残っています。`),
      el('div', { class: 'row' },
        el('button', { class: 'btn primary', type: 'button', onclick: () => { S.recovered = S.recovered.filter((x) => x.id !== s.id); S.session = s; renderRecover(); runStep1UI(s); } }, '保存して書き起こす'),
        el('button', { class: 'btn danger', type: 'button', onclick: async () => { await discardPending(s); S.recovered = (await Promise.all(S.recovered.map(async (x) => ((await getSession(x.id)) ? x : null)))).filter(Boolean); renderRecover(); } }, 'この録音を破棄'),
        el('button', { class: 'btn ghost', type: 'button', onclick: () => { S.recovered = S.recovered.filter((x) => x.id !== s.id); renderRecover(); } }, '後で（一覧から操作）'))));
  }
}

// ---- 他の端末の録音（B-7） ----
function onRemoteChange(live) {
  if (S.rec) return; // 自分が録音中は無視
  if (live && live.status === 'discarded') {
    // 録音した端末で、保存せずに破棄された
    if (S.remote && S.remote.sessionId === live.sessionId) {
      S.remote = null; S.remoteMeta = null; S.otherMemos = [];
      kvSet('remoteTarget', null);
      toast(`${live.deviceName}で、会議「${live.title}」の録音は破棄されました`, 'info', 6000);
    }
    live = null;
  }
  if (live) {
    if (!S.remote || S.remote.sessionId !== live.sessionId) { S.otherMemos = []; S.remoteMeta = null; S.showLocalRec = false; }
    S.remote = { ...live, savedAt: Date.now() };
    kvSet('remoteTarget', S.remote);
    if (live.status === 'recording') toast(`${live.deviceName}で録音中の会議「${live.title}」につながりました。ここで書いたメモは録音の時刻と結びつきます。`, 'ok', 6000);
  }
  renderHeader();
  if (S.view === 'meeting') { renderRemote(); renderRec(); renderMemoBox(); }
  refreshRemoteMemos();
}

function tickRemote() {
  if (S.remote && S.remote.status === 'recording' && S.view === 'meeting') {
    const t = $('#remote-time');
    if (t) t.textContent = fmtTime((Date.now() - S.remote.startedAt) / 1000);
  }
}

async function pollRemoteMeta() {
  if (!S.remote || !S.remote.folderPath || !S.status.ms || document.visibilityState !== 'visible') return;
  if (S.remoteMeta && S.remoteMeta.status === 'done') return;
  try {
    const meta = await od.readJson(metaPath(S.remote.folderPath, 'session.json'));
    if (meta && JSON.stringify(meta) !== JSON.stringify(S.remoteMeta)) {
      const was = S.remoteMeta && S.remoteMeta.status;
      S.remoteMeta = meta;
      if (meta.status === 'transcribed' && was !== 'transcribed') toast('書き起こしができました。「② 議事録作成」を押せます。', 'ok', 6000);
      if (meta.status === 'saved' && was !== 'saved') scanWaiting(true);
      if (S.view === 'meeting') renderRemote();
    }
  } catch { /* 次回 */ }
}

function closeRemote() {
  S.remote = null;
  S.remoteMeta = null;
  S.otherMemos = [];
  kvSet('remoteTarget', null);
  render();
}

function renderRemote() {
  const box = $('#remote-box');
  if (!box) return;
  clear(box);
  const r = S.remote;
  if (!r || S.rec) return;
  const meta = S.remoteMeta;
  applyMeetingLayout();
  const card = el('section', { class: `card remote ${r.status === 'recording' ? 'live' : ''}` });
  if (r.status === 'recording') {
    // 録音はほかの端末が担当。ここでは、会議名と経過時間だけを1行で示す（終了の操作は控えめに置く）
    appendAll(card,
      el('div', { class: 'live-bar' },
        el('span', { class: 'live-dot', 'aria-hidden': 'true' }),
        el('div', { class: 'live-text' },
          el('span', { class: 'live-who' }, `${r.deviceName}で録音中`),
          el('span', { class: 'live-title' }, r.title)),
        el('span', { id: 'remote-time', class: 'live-time' }, fmtTime((Date.now() - r.startedAt) / 1000)),
        el('div', { class: 'live-actions' },
          holdButton(`${r.deviceName}の録音を終了`, () => remoteStop(r), { className: 'small quiet', enabled: getSettings().recording.holdToStop, hint: '長押しで終了' }),
          S.showLocalRec ? null : el('button', { class: 'btn ghost small', type: 'button', id: 'btn-local-rec', onclick: () => { S.showLocalRec = true; renderRemote(); renderRec(); renderMemoBox(); } }, 'この端末でも録音'))));
  } else if (r.status === 'recorded' && !(meta && meta.steps && meta.steps.audio)) {
    appendAll(card, 
      el('div', { class: 'remote-head' }, el('span', { class: 'dot' }), el('strong', {}, `${r.deviceName}の録音を終了しました`)),
      el('p', {}, `会議：${r.title}（まだ保存していません）`),
      el('div', { class: 'row' },
        el('button', { class: 'btn primary', type: 'button', id: 'btn-remote-save', onclick: () => remoteProcess(r) }, `保存を始める（${r.deviceName}で実行）`)),
      el('p', { class: 'muted small' }, `${r.deviceName}でこのアプリが開いていて、画面がついている必要があります。不要な録音の破棄は、${r.deviceName}で行います。`));
  } else {
    const status = meta ? statusLabel(meta) : (r.status === 'lost' ? '録音端末からの連絡が途絶えています' : '録音終了・処理中');
    appendAll(card, 
      el('div', { class: 'remote-head' }, el('span', { class: 'dot' }), el('strong', {}, `会議「${r.title}」`)),
      el('p', {}, `${status}${meta && meta.status === 'processing' && meta.processingName ? `（${meta.processingName}で処理中）` : ''}`),
      meta && meta.progress ? el('p', { class: 'muted small' }, meta.progress.text) : null,
      meta && meta.status === 'saved' ? el('p', { class: 'muted small' }, transcribesHere() ? 'まもなく、この端末で自動的に書き起こします。' : '書き起こしは、PCでこのアプリを開くと自動で始まります。') : null,
      el('div', { class: 'row' },
        meta && meta.status === 'saved' && !S.queue.some((q) => q.id === r.sessionId) ? el('button', { class: 'btn', type: 'button', id: 'btn-transcribe-remote', onclick: () => transcribeRemote(r.folderPath) }, 'この端末で書き起こす') : null,
        el('button', { class: 'btn primary', type: 'button', disabled: !(meta && meta.steps && meta.steps.transcript) || !!S.proc, onclick: () => runStep2UI({ id: r.sessionId, folderPath: r.folderPath }) }, '② メモを組み込んで議事録作成'),
        el('button', { class: 'btn', type: 'button', onclick: () => saveMemosUI({ id: r.sessionId, folderPath: r.folderPath, title: r.title }) }, '📌 メモだけ保存'),
        el('button', { class: 'btn ghost', type: 'button', onclick: () => openDetailByFolder(r.folderPath) }, '詳細'),
        el('button', { class: 'btn ghost', type: 'button', onclick: closeRemote }, 'この会議を閉じる')));
  }
  box.appendChild(card);
}

async function remoteProcess(r) {
  try {
    await ensureMs(true);
    await requestRemote(r, 'process');
    toast(`${r.deviceName}に、保存の開始を指示しました`, 'ok');
    setTimeout(() => {
      if (S.remote && S.remote.sessionId === r.sessionId && S.remote.status === 'recorded') {
        toast(`${r.deviceName}から応答がありません。${r.deviceName}でアプリを開き、保存のボタンを押してください。`, 'warn', 9000);
      }
    }, 40000);
  } catch (e) { toast(errorMessage(e), 'error'); }
}

async function remoteStop(r) {
  try {
    await ensureMs(true);
    await requestRemoteStop(r);
    toast(`${r.deviceName}に停止を指示しました（数秒で止まります）`, 'ok');
  } catch (e) { toast(errorMessage(e), 'error'); }
}

function statusLabel(s) {
  const map = { recording: '録音中', importing: '取り込み中', saved: '保存済み（書き起こし待ち）', recorded: '録音済み（未保存）', processing: '①処理中', transcribed: '書き起こし済み（②未実行）', done: '議事録作成済み', error: 'エラー' };
  return map[s.status] || s.status || '';
}

// ---- 録音操作 ----
function renderRec() {
  const box = $('#rec-box');
  if (!box) return;
  clear(box);
  const st = getSettings();
  if (S.rec) {
    const s = S.session;
    box.appendChild(el('section', { class: 'card rec-card recording' },
      el('div', { class: 'rec-head' }, el('span', { class: 'dot rec' }), el('strong', {}, '録音中'), el('span', { id: 'rec-time', class: 'mono big' }, fmtTime(S.rec.elapsed))),
      el('div', { class: 'meter', 'aria-label': '音量' }, el('div', { id: 'meter-fill', class: 'meter-fill' })),
      el('p', { class: 'muted small' }, `会議：${s.title}${s.folderName ? `（保存先：${s.folderName}）` : ''}`),
      el('div', { id: 'rec-warn' }, S.warnings.slice(-2).map((w) => el('p', { class: 'warn small' }, w))),
      el('div', { class: 'row' },
        el('button', { class: 'btn', type: 'button', onclick: () => quickMemo('star') }, '★ ここをピン留め'),
        el('button', { class: 'btn', type: 'button', onclick: enterDark }, '画面を黒くする')),
      holdButton('録音を終了', () => handleStop(false), { className: 'danger wide big', enabled: st.recording.holdToStop, hint: '長押しで終了' }),
      el('p', { class: 'muted small' }, st.recording.autoProcess !== false ? `終了すると、${autoDelaySec()}秒後に自動で保存し、書き起こし・議事録・カレンダーまで進めます（その間は「保存しない」も選べます）。` : '終了しても、すぐには保存しません。終了後に「保存」か「破棄」を選びます。'),
      el('p', { class: 'muted small' }, '録音中は画面をつけたまま、このアプリを表示しておいてください（画面のスリープは自動で防いでいます）。目立たせたくないときは「画面を黒くする」を押してください。2回タップで操作が出ます。')));
    updateMeter();
    return;
  }
  // この端末が待機中：ほかの端末からの録音開始を待つ
  if (S.standbyAgent) {
    box.appendChild(el('section', { class: 'card rec-card' },
      el('h2', {}, '待機中'),
      el('p', {}, 'ほかの端末の「録音開始」で、この端末の録音が始まります。'),
      el('p', { class: 'muted small' }, 'このアプリを開いたまま、画面を消さないでください（画面のスリープは自動で防いでいます）。'),
      el('div', { class: 'row' },
        el('button', { class: 'btn rec-btn', id: 'btn-start', type: 'button', onclick: () => handleStart() }, 'この端末で会議開始'),
        el('button', { class: 'btn', type: 'button', onclick: enterDark }, '画面を黒くする'),
        el('button', { class: 'btn ghost', type: 'button', id: 'btn-standby-off', onclick: leaveStandby }, '待機をやめる'))));
    return;
  }
  // 他の端末で録音中のときは、この端末の録音欄は出さない（メモに集中する。押し間違いも防ぐ）
  applyMeetingLayout();
  if (S.remote && S.remote.status === 'recording' && !S.showLocalRec) return;
  // 録音前の設定
  const projects = vocab.projects();
  const title = el('input', { class: 'input', id: 'in-title', placeholder: '会議名（空欄なら日時）', value: S.setupTitle || '', oninput: (e) => { S.setupTitle = e.target.value; } });
  const proj = el('select', { class: 'input', id: 'in-project' }, projects.map((p) => el('option', { value: p.id, selected: p.id === st.lastProjectId }, p.name)));
  const tpl = el('select', { class: 'input', id: 'in-template' }, tp.TEMPLATES.map((t) => el('option', { value: t.id, selected: t.id === st.lastTemplateId }, t.name)));
  const people = el('input', { class: 'input', id: 'in-people', placeholder: '参加者（読点「、」区切り。話者名の推定に使います）', value: S.setupPeople || '', oninput: (e) => { S.setupPeople = e.target.value; } });
  const conf = el('label', { class: 'check' }, el('input', { type: 'checkbox', id: 'in-conf', checked: !!S.setupConf, onchange: (e) => { S.setupConf = e.target.checked; } }), '機密の会議（カレンダーに要約を書かない）');
  const diar = el('label', { class: 'check' }, el('input', { type: 'checkbox', id: 'in-diar', checked: st.transcript.diarization !== false }), '話者を分けて書き起こす');
  const scenes = [
    ['room', '対面の会議（マイクで直接録る）'],
    ['speaker', 'PCのスピーカーから流れるWeb会議を録る'],
    ...(isMobile() ? [] : [['tab', 'PCのタブ音声＋マイク（Web会議を直接録音）']]),
  ];
  const lastScene = scenes.some(([v]) => v === st.lastScene) ? st.lastScene : 'room';
  const source = el('select', { class: 'input', id: 'in-scene' }, scenes.map(([v, label]) => el('option', { value: v, selected: v === lastScene }, label)));
  const fromCal = st.google.clientId || relayReady(st) ? el('button', { class: 'btn ghost small', type: 'button', id: 'btn-from-cal', onclick: pickFromCalendar }, icon('calendar', 16), '予定から取り込む') : null;
  const startBtn = el('button', { class: 'btn rec-btn', id: 'btn-start', type: 'button', onclick: () => handleStart() }, '会議開始');
  // ほかの端末が待機中なら、その端末の録音をここから始められる
  const sb = S.remoteStandby;
  const remoteStartBtn = sb ? el('button', { class: 'btn primary wide', id: 'btn-remote-start', type: 'button', onclick: () => remoteStart(sb) }, `${sb.deviceName}で録音開始（待機中）`) : null;
  const more = el('div', { class: 'row' },
    S.status.ms ? el('button', { class: 'btn ghost small', type: 'button', id: 'btn-standby', onclick: enterStandby }, 'ほかの端末からの開始を待つ（待機）') : null,
    el('button', { class: 'btn ghost small', type: 'button', id: 'btn-import', onclick: importAudioUI }, '音声ファイルを取り込む'));
  box.appendChild(el('section', { class: 'card rec-card' },
    el('h2', {}, '新しい会議'),
    el('div', { class: 'field' }, el('span', {}, '会議名'), el('div', { class: 'row nowrap' }, title, fromCal)),
    el('div', { class: 'row' }, el('label', { class: 'field grow' }, el('span', {}, '案件（単語帳）'), proj), el('label', { class: 'field grow' }, el('span', {}, '議事録の種類'), tpl)),
    el('label', { class: 'field' }, el('span', {}, '参加者'), people),
    el('label', { class: 'field' }, el('span', {}, '録音の場面'), source,
      el('small', { class: 'muted' }, '「PCのスピーカー」を選ぶと、離れたスピーカーの声を雑音と誤って消さないよう、雑音抑制を自動で切ります。')),
    el('div', { class: 'row' }, conf, diar),
    startBtn,
    remoteStartBtn,
    sb ? el('p', { class: 'muted small' }, `「${sb.deviceName}で録音開始」を押すと、上の会議名などを使って、${sb.deviceName}の録音が数秒で始まります。`) : null,
    more,
    setupHint()));
}

function setupHint() {
  const ss = setupStatus();
  const msgs = [];
  if (!ss.onedrive) msgs.push('OneDriveが未設定のため、録音は端末内だけに保存されます。');
  else if (!S.status.ms) msgs.push('録音開始時にOneDriveへのサインインを求めます。');
  if (!ss.gemini) msgs.push('Geminiが未設定（または課金の確認待ち）のため、書き起こしは設定後に行います。');
  if (!msgs.length) return null;
  return el('div', { class: 'hint' }, msgs.map((m) => el('p', { class: 'small' }, m)), el('button', { class: 'btn ghost small', type: 'button', onclick: () => go('settings') }, '設定を開く'));
}

async function pickFromCalendar() {
  try {
    if (!relayReady()) await googleInteractive();
    const evs = await eventsAround(new Date());
    if (!evs.length) { toast('前後2時間に予定が見つかりませんでした'); return; }
    const dlg = el('dialog', { class: 'dialog' }, el('h3', {}, '予定から取り込む'),
      el('div', { class: 'list' }, evs.map((e) => el('button', {
        class: 'list-item', type: 'button',
        onclick: () => { S.setupTitle = e.title; S.setupPeople = e.attendees.join('、'); dlg.close(); renderRec(); },
      }, el('strong', {}, e.title), el('span', { class: 'muted small' }, `${fmtDateTime(e.start)}  ${e.attendees.join('、')}`)))),
      el('div', { class: 'row end' }, el('button', { class: 'btn ghost', type: 'button', onclick: () => dlg.close() }, '閉じる')));
    dlg.addEventListener('close', () => dlg.remove());
    document.body.appendChild(dlg);
    dlg.showModal();
  } catch (e) { toast(errorMessage(e), 'error'); }
}

/** 録音の設定欄の内容（ほかの端末に録音開始を指示するときにも使う） */
function formParams() {
  const st = getSettings();
  return {
    title: (S.setupTitle || '').trim(),
    projectId: ($('#in-project') || {}).value || st.lastProjectId || 'common',
    templateId: ($('#in-template') || {}).value || st.lastTemplateId || 'standard',
    participants: String(S.setupPeople || '').split(/[、,，\s]+/).map((x) => x.trim()).filter(Boolean),
    confidential: !!S.setupConf,
    diarization: ($('#in-diar') || { checked: st.transcript.diarization !== false }).checked,
    scene: ($('#in-scene') || {}).value || st.lastScene || 'room',
  };
}

/**
 * 録音を始める。
 * opts.params：会議名などの指定（ほかの端末からの開始のとき）。opts.quick：前回と同じ設定ですぐ始める（会議が続くとき）。
 * opts.remote：ほかの端末からの指示による開始（サインイン画面などは開かない）。
 */
async function handleStart(opts = {}) {
  if (S.rec || S.starting) return;
  S.starting = true;
  const st = getSettings();
  const btn = $('#btn-start');
  if (btn) btn.disabled = true;
  const auto = !!(opts.remote || opts.quick);
  try {
    // 録音を終えた会議が、自動で保存するまでの待ちの間だった：待たずに保存へ回す（保存は、次の会議の録音中に進む）
    if (S.autoPend && S.pending && S.pending.id === S.autoPend.id) await flushAutoSave();
    if (S.standbyAgent) { const a = S.standbyAgent; S.standbyAgent = null; releaseStandbyWake(); await a.stop('off'); }
    // 前の会議の確認待ちの発信は止める（前の会議は「未保存の録音」に残る）
    if (S.publisher) { S.publisher.drop(); S.publisher = null; }
    releasePendingWake();
    let msOk = false;
    if (st.onedrive.clientId) {
      try { msOk = await ensureMs(!auto); } catch (e) { toast(`OneDriveに接続できませんでした。端末内に録音します（${errorMessage(e)}）`, 'warn', 6000); }
    }
    const fp = opts.quick ? { title: '', projectId: st.lastProjectId || 'common', templateId: st.lastTemplateId || 'standard', participants: [], confidential: false, diarization: st.transcript.diarization !== false, scene: st.lastScene || 'room' }
      : { ...formParams(), ...(opts.params || {}) };
    const projectId = vocab.projectById(fp.projectId) ? fp.projectId : 'common';
    const templateId = fp.templateId || 'standard';
    const participants = Array.isArray(fp.participants) ? fp.participants.map((x) => String(x).slice(0, 40)).slice(0, 30) : [];
    let scene = ['room', 'speaker', 'tab'].includes(fp.scene) ? fp.scene : 'room';
    if (scene === 'tab' && (auto || isMobile())) scene = 'speaker'; // タブ音声は、その端末での操作が必要なため、指示による開始では使わない
    // 場面ごとのマイクの音声処理：PCのスピーカーの音は雑音抑制・エコー除去で消されやすいので切る
    const audioOverrides = scene === 'speaker' ? { noiseSuppression: false, echoCancellation: false, autoGainControl: true } : {};
    const draft = S.draft;
    const session = {
      id: draft ? draft.id : uuid(),
      title: String(fp.title || '').trim().slice(0, 120) || `会議 ${fmtDateTime(Date.now())}`,
      projectId, templateId, participants,
      confidential: !!fp.confidential,
      diarization: fp.diarization !== false,
      startedBy: opts.remote ? (opts.by || 'ほかの端末') : null,
      source: scene === 'tab' ? 'tab' : 'mic',
      scene,
      status: 'recording', createdAt: Date.now(), steps: {},
      deviceId: st.deviceId, deviceName: st.deviceName, materials: [],
    };
    const proj = vocab.projectById(projectId);
    session.projectName = proj ? proj.name : '';
    await putSession(session);
    S.draft = null;
    S.warnings = [];
    const rec = new Recorder({
      session, settings: st,
      onLevel: (db) => { S.level = db; updateMeter(); if (S.bo && S.bo.active) S.bo.setLevel(db); },
      onTick: (sec) => {
        const t = $('#rec-time'); if (t) t.textContent = fmtTime(sec);
        renderHeaderThrottled();
        // 一時的に止まっていた音声が自然に戻った場合は、警告を閉じる
        if (S.bo && S.bo.alerting && S.recAlertCode === 'stalled' && S.rec && Date.now() - S.rec.lastAudioAt < 2000) {
          S.bo.closeAlert(); S.recAlertCode = null;
          if (!S.bo.active) toast('音声の入力が戻りました', 'ok');
        }
        // 無音の警告：音が戻ったら閉じる
        if (S.bo && S.bo.alerting && (S.recAlertCode === 'silent' || S.recAlertCode === 'muted') && S.rec && S.rec.zeroSec < 1 && S.rec.totalSamples > 0 && Date.now() - S.recAlertAt > 2500) {
          S.bo.closeAlert(); S.recAlertCode = null;
          if (!S.bo.active) toast('音が入るようになりました', 'ok');
        }
      },
      onWarning: (code, msg) => {
        S.warnings.push(msg);
        const w = $('#rec-warn');
        if (w) { clear(w); S.warnings.slice(-2).forEach((m) => w.appendChild(el('p', { class: 'warn small' }, m))); }
        // 録音が止まった：暗い画面でも気づけるよう、明るい警告と振動で知らせる
        if (code === 'ended' || code === 'stalled') { showRecAlert(code, msg); return; }
        if (code === 'silent' || code === 'muted') { showSilenceAlert(code); return; }
        if (code === 'storage') { showStorageAlert(msg); return; }
        if (code !== 'hidden' && !(S.bo && S.bo.active)) toast(msg, 'warn', 6000);
      },
      onStarted: async (t0) => {
        session.startedAt = t0;
        await putSession(session);
        await memos.fixOffsets(session);
        if (msOk) startOnline(session);
      },
    });
    await rec.start(session.source, audioOverrides);
    S.rec = rec;
    S.session = session;
    S.remote = null; S.remoteMeta = null; S.otherMemos = [];
    kvSet('remoteTarget', null);
    S.myMemos = await memos.getMyMemos(session.id);
    await saveSettings({ lastProjectId: projectId, lastTemplateId: templateId, lastScene: scene });
    S.setupTitle = ''; S.setupPeople = ''; S.setupConf = false; S.showLocalRec = false;
    S.storageAlerted = false;
    if (!opts.quick && !opts.params) { /* 設定欄の内容は使い終えた */ }
    render();
    const dark = st.recording.darkOnStart;
    if (S.bo && S.bo.active) { S.bo.hidePanel(); S.bo.holdToStop = st.recording.holdToStop; }
    else if (dark === 'on' || (dark !== 'off' && isTouchDevice())) enterDark();
    if (opts.remote) { try { if (navigator.vibrate) navigator.vibrate(120); } catch { /* 無視 */ } }
    pauseForRecording();
    writeHeartbeat(true);
    processQueue();
    return true;
  } catch (e) {
    toast(errorMessage(e), 'error', 8000);
    return false;
  } finally {
    S.starting = false;
    if (btn) btn.disabled = false;
  }
}

const renderHeaderThrottled = debounce(renderHeader, 200);

function updateMeter() {
  const f = $('#meter-fill');
  if (!f) return;
  const pct = Math.max(0, Math.min(100, ((S.level + 60) / 60) * 100));
  f.style.width = `${pct}%`;
  f.classList.toggle('low', S.level < -50);
}

async function startOnline(session) {
  try {
    await pipe.ensureFolder(session);
    await pipe.writeMeta(session);
    S.publisher = new LivePublisher({
      session,
      getElapsed: () => (S.rec ? S.rec.elapsed : 0),
      onRemoteStop: (c) => { toast(`${c.by || '他の端末'}から終了の指示を受けました`, 'ok'); handleStop(true); },
      onRemoteProcess: (c) => { if (S.pending) { toast(`${c.by || '他の端末'}から、保存と書き起こしの指示を受けました`, 'ok'); savePending(S.pending); } },
    });
    await S.publisher.start();
    await memos.flushMemos(session.id, session.folderPath).catch(() => {});
    if (S.view === 'meeting') renderRec();
  } catch (e) {
    toast(`OneDriveとの同期を開始できませんでした。録音は続いています（${errorMessage(e)}）`, 'warn', 7000);
  }
}

async function handleStop() {
  const rec = S.rec;
  if (!rec) return;
  S.rec = null;
  const s = S.session;
  const st0 = getSettings();
  const dark = !!(S.bo && S.bo.active);
  if (S.bo) { S.bo.closeAlert(); S.recAlertCode = null; S.bo.setLevel(null); }
  let ok = false;
  try {
    const res = await rec.stop();
    s.startedAt = s.startedAt || res.startedAt || s.createdAt;
    s.durationSec = res.durationSec;
    s.levels = res.levels;
    s.gaps = res.gaps;
    s.zeroSec = res.zeroSec || 0;
    s.endedAt = s.startedAt + res.durationSec * 1000;
    s.status = 'recorded';
    await putSession(s);
    ok = true;
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
  // v3.0：録音を終えたら、確認なしで保存し、書き起こし・議事録・カレンダーの登録まで自動で進める。
  // 終えてから数秒（初期値8秒）は「保存しない」を選べる。短すぎる録音・ほとんど無音の録音は、保存するか確かめる
  const autoOn = ok && st0.recording.autoProcess !== false && !!st0.onedrive.clientId;
  const hold = autoOn ? tp.autoHoldReason(s.durationSec, s.zeroSec, st0.recording.askShortSec ?? 60) : null;
  S.pending = ok ? s : null;
  S.holdReason = hold;
  if (S.publisher) { try { await S.publisher.hold(); } catch { /* 無視 */ } }
  holdPendingWake();
  if (autoOn && !hold) startAutoSave(s);
  await refreshUnsaved();
  render();
  if (dark) S.bo.showPanel(); // 黒い画面のまま、自動で保存するまでの秒数と「保存しない」を出す
  else if (ok && autoOn && !hold) toast(`録音を終了しました（${fmtTime(s.durationSec)}）。${autoDelaySec()}秒後に、自動で保存して${transcribesHere() ? '書き起こし・議事録の作成まで進めます' : '、書き起こしはPCで自動で進めます'}（「保存しない」も選べます）。`, 'ok', 6000);
  else if (ok) toast(`録音を終了しました（${fmtTime(s.durationSec)}）。${hold ? `${holdText(hold)}。` : ''}保存するか、破棄するかを選んでください。`, 'ok', 7000);
  processQueue(); // 録音中は待たせていた書き起こしがあれば、再開する
}

/** 自動で保存しない理由の説明 */
function holdText(code) {
  if (code === 'silent') return '録音のほとんどが無音のため、自動では保存していません';
  const sec = Number(getSettings().recording.askShortSec ?? 60);
  const len = sec >= 60 && sec % 60 === 0 ? `${sec / 60}分` : `${sec}秒`;
  return `短い録音（${len}未満）のため、自動では保存していません`;
}

const autoDelaySec = () => Math.max(0, Math.min(60, Number(getSettings().recording.autoDelaySec ?? 8)));

/** 録音を終えた会議を、数秒後に自動で保存する（その間は「保存しない」を選べる） */
function startAutoSave(s) {
  clearTimeout(S.autoTimer);
  S.autoPend = { id: s.id, at: Date.now() + autoDelaySec() * 1000 };
  // 待ちの間にアプリが閉じられても、次に開いたときに保存できるよう、端末内の記録にも残す
  s.autoSaveAt = S.autoPend.at;
  putSession(s).catch(() => {});
  const tick = async () => {
    const a = S.autoPend;
    if (!a || a.id !== s.id || !S.pending || S.pending.id !== s.id) return;
    const left = a.at - Date.now();
    if (left > 0) {
      const c = $('#auto-count');
      if (c) c.textContent = String(Math.ceil(left / 1000));
      S.autoTimer = setTimeout(tick, Math.min(1000, left));
      return;
    }
    S.autoPend = null;
    await savePending(s);
  };
  S.autoTimer = setTimeout(tick, 0);
}

function stopAutoSave() {
  clearTimeout(S.autoTimer);
  S.autoTimer = null;
  S.autoPend = null;
}

/**
 * 自動で保存するはずだった録音が、保存されないまま残っている（待ちの間にアプリが閉じられた・端末がアプリを止めた）：
 * 次に開いたときに、保存して進める
 */
async function resumeAutoSaves() {
  if (getSettings().recording.autoProcess === false) return;
  try {
    const left = (await listSessions()).filter((x) => isUnsaved(x) && x.autoSaveAt
      && !(S.pending && S.pending.id === x.id) && !S.queue.some((q) => q.id === x.id) && !(S.proc && S.proc.sessionId === x.id));
    if (!left.length) return;
    for (const x of left) enqueueFor(x);
    toast(`前回、自動で保存する前に閉じた録音（${left.length}件）を保存して進めます。`, 'ok', 7000);
    await refreshUnsaved();
    render();
    processQueue();
  } catch { /* 次回 */ }
}

/** 自動で保存するまでの残り秒数（待っていなければ null） */
function autoLeftSec() {
  const a = S.autoPend;
  if (!a || !S.pending || S.pending.id !== a.id) return null;
  return Math.max(0, Math.ceil((a.at - Date.now()) / 1000));
}

/** 確認待ちの間、もう一方の端末からの保存の指示を受けられるよう、最長10分は画面を消さない */
async function holdPendingWake() {
  releasePendingWake();
  try { if ('wakeLock' in navigator) S.pendWake = await navigator.wakeLock.request('screen'); } catch { /* 無視 */ }
  S.pendWakeTimer = setTimeout(releasePendingWake, 10 * 60 * 1000);
}
function releasePendingWake() {
  clearTimeout(S.pendWakeTimer);
  const w = S.pendWake;
  S.pendWake = null;
  try { if (w) w.release().catch(() => {}); } catch { /* 無視 */ }
}

/** この端末で書き起こしまで行うか（設定「書き起こしを行う端末」。自動＝スマホ・タブレットは保存だけ、PCが書き起こす） */
function transcribesHere() {
  const m = getSettings().sync.transcribe;
  return m === 'yes' || (m !== 'no' && !isTouchDevice());
}
const saveLabel = () => (transcribesHere() ? '保存して書き起こす' : '保存する（書き起こしはPCで）');

// ---------------------------------------------------------------------------
// 未保存の録音（保存するか、破棄するかを選ぶ）
// ---------------------------------------------------------------------------
/** 録音は終えたが、まだOneDriveに保存していない（この端末の中だけにある）会議か */
function isUnsaved(s) {
  return !!s && s.status === 'recorded' && !(s.steps && s.steps.audio);
}

async function refreshUnsaved() {
  try {
    const busy = new Set([...(S.proc ? [S.proc.sessionId] : []), ...S.queue.map((q) => q.id)]);
    const list = (await listSessions()).filter((x) => isUnsaved(x) && !busy.has(x.id) && !(S.rec && S.session && S.session.id === x.id));
    list.sort((a, b) => (b.startedAt || b.createdAt || 0) - (a.startedAt || a.createdAt || 0));
    S.unsaved = list;
  } catch { S.unsaved = []; }
  if (S.pending && !S.unsaved.some((x) => x.id === S.pending.id)) S.pending = null;
  renderUnsaved();
}

function renderUnsaved() {
  const box = $('#unsaved-box');
  if (!box) return;
  clear(box);
  if (!S.unsaved.length) return;
  const left = autoLeftSec();
  const autoId = left != null ? S.autoPend.id : null;
  const card = el('section', { class: 'card pending-card' },
    el('h2', {}, S.unsaved.length > 1 ? `まだ保存していない録音（${S.unsaved.length}件）` : '録音を終了しました（まだ保存していません）'),
    el('p', { class: 'muted small' }, autoId
      ? '何もしなければ、自動で保存して、書き起こし・議事録の作成・カレンダーの登録まで進めます。保存しない録音は「保存しない（破棄）」を押してください。次の会議の録音は、すぐに始められます。'
      : `録音はこの端末の中にあります。必要な録音だけ「${saveLabel()}」を押してください。保存は、次の会議の録音中でも進みます。`));
  S.unsaved.forEach((u, i) => {
    const first = i === 0;
    const isAuto = u.id === autoId;
    const held = S.pending && S.pending.id === u.id && S.holdReason;
    card.appendChild(el('div', { class: 'unsaved-item' },
      el('div', {},
        el('strong', {}, u.title || '（無題）'),
        el('div', { class: 'muted small' }, `${fmtDateTime(u.startedAt || u.createdAt)}　長さ ${fmtTime(u.durationSec || 0)}${u.imported ? '　取り込み' : ''}`),
        isAuto ? el('div', { class: 'auto-line small' }, 'あと', el('strong', { id: 'auto-count' }, String(left)), '秒で、自動で保存して進めます') : null,
        held ? el('div', { class: 'warn small', id: 'hold-note' }, `${holdText(S.holdReason)}。`) : null,
        u.zeroSec >= 10 ? el('div', { class: 'warn small' }, `このうち約${fmtTime(u.zeroSec)}は、まったく音が入っていません。`) : null),
      el('div', { class: 'row' },
        el('button', { class: 'btn primary', type: 'button', id: first ? 'btn-save-rec' : null, onclick: () => savePending(u) }, isAuto ? '今すぐ保存して進める' : `① ${saveLabel()}`),
        el('button', { class: 'btn danger', type: 'button', id: first ? 'btn-discard-rec' : null, onclick: () => discardPending(u) }, isAuto ? '保存しない（破棄）' : '破棄'))));
  });
  box.appendChild(card);
}

/** 「保存して書き起こす」：保存の待ち行列に入れる。next＝続けて次の会議の録音を始める */
async function savePending(s, { next = false } = {}) {
  if (S.autoPend && S.autoPend.id === s.id) stopAutoSave();
  if (S.pending && S.pending.id === s.id) { S.pending = null; S.holdReason = null; }
  releasePendingWake();
  if (S.publisher && S.publisher.session.id === s.id) { const p = S.publisher; S.publisher = null; await p.stop('processing').catch(() => {}); }
  const dark = !!(S.bo && S.bo.active);
  S.darkProc = dark;
  if (dark) S.bo.hidePanel();
  enqueueFor(s);
  await refreshUnsaved();
  render();
  if (next) await handleStart({ quick: true });
  return processQueue();
}

/** 自動で保存するまでの待ちをやめて、すぐ保存の待ち行列に入れる（処理は、次の録音が始まってから進める） */
async function flushAutoSave() {
  const s = S.pending;
  stopAutoSave();
  if (!s) return;
  S.pending = null;
  S.holdReason = null;
  releasePendingWake();
  if (S.publisher && S.publisher.session.id === s.id) { const p = S.publisher; S.publisher = null; await p.stop('processing').catch(() => {}); }
  enqueueFor(s);
  await refreshUnsaved();
}

/** 「この録音を破棄」：確かめたうえで、端末内の録音と、録音開始時に作ったOneDriveのフォルダを消す */
async function discardPending(s) {
  if ((S.proc && S.proc.sessionId === s.id) || S.queue.some((q) => q.id === s.id)) { toast('この録音は、保存の処理中です', 'warn'); return; }
  // 自動で保存するまでの待ちの間なら、確かめている間は待ちを止める（「やめる」なら、もう一度数え直す）
  const wasAuto = !!(S.autoPend && S.autoPend.id === s.id);
  if (wasAuto) stopAutoSave();
  const ok = await confirmDialog(`「${s.title}」の録音（${fmtTime(s.durationSec)}）と、この会議のメモを破棄します。元に戻せません。よろしいですか。`, { ok: '破棄する', cancel: 'やめる', danger: true });
  if (!ok) {
    if (wasAuto && S.pending && S.pending.id === s.id) { startAutoSave(s); renderUnsaved(); }
    return;
  }
  try {
    if (S.pending && S.pending.id === s.id) { S.pending = null; S.holdReason = null; }
    releasePendingWake();
    if (S.publisher && S.publisher.session.id === s.id) { const p = S.publisher; S.publisher = null; await p.stop('discarded').catch(() => {}); }
    const r = await pipe.discardSession(s);
    if (S.session && S.session.id === s.id && !S.rec) { S.session = null; S.myMemos = []; }
    const note = r.folder === 'failed' ? '（OneDriveの空のフォルダは消せませんでした。OneDriveで削除してください）' : r.folder === 'kept' ? '（OneDriveのフォルダには、ほかのファイルがあったため残しました）' : '';
    toast(`録音を破棄しました${note}`, r.folder === 'failed' ? 'warn' : 'ok', 7000);
  } catch (e) {
    toast(errorMessage(e), 'error', 8000);
  }
  await refreshUnsaved();
  render();
}

// ---------------------------------------------------------------------------
// 保存・書き起こしの待ち行列（会議が続いても、録音を止めずに順番に処理する）
// ---------------------------------------------------------------------------
function enqueue(s, phase) {
  if (S.queue.some((q) => q.id === s.id && q.phase === phase)) return;
  if (S.proc && S.proc.sessionId === s.id && S.proc.kind === 'step1') return;
  S.queue.push({ id: s.id, session: s, phase });
}

/** その会議に必要な処理を待ち行列に入れる（保存済みなら書き起こしだけ） */
function enqueueFor(s, { forceTranscribe = false } = {}) {
  if (s.steps && s.steps.audio) enqueue(s, 'transcribe');
  else enqueue(s, transcribesHere() || forceTranscribe ? 'all' : 'save');
}

/**
 * 待ち行列を1件ずつ処理する。保存は録音中でも行う。書き起こしは、スマホ・タブレットでは、この端末が録音している間は待つ
 * （録音を安定させるため。保存だけ先に済ませ、書き起こしはPCに任せるか、録音の終了後に行う）。
 * PCは、設定がオンなら、録音している間も前の会議の書き起こしを進める（v3.0）。
 */
const queueReady = (q) => q.phase !== 'transcribe' || !S.rec || transcribeWhileRec();

async function processQueue() {
  if (S.proc || S.queueRunning) return;
  S.queueRunning = true;
  try {
    for (;;) {
      if (S.proc) break;
      const i = S.queue.findIndex(queueReady);
      if (i < 0) break;
      const item = S.queue.splice(i, 1)[0];
      if (S.halt && item.phase !== 'save' && !item.force) {
        // Geminiが止まっている間は、保存だけ行い、書き起こしは「再開する」の後に行う
        if (item.phase === 'all') await runQueueItem({ ...item, phase: 'save', halted: true });
        else if (!S.halt.items.some((x) => x.id === item.id)) { S.halt.items.push({ id: item.id, folderPath: item.session.folderPath, step: 'step1' }); await kvSet('ai_halt', S.halt); renderHalt(); }
        continue;
      }
      await runQueueItem(item);
    }
  } finally {
    S.queueRunning = false;
  }
  if (!S.proc && !S.queue.some(queueReady)) endDarkAfterProc();
  writeHeartbeat(true);
}

/** 録音を始めた：スマホ・タブレットで書き起こしの途中なら、一時停止する（録音を優先する。保存は続ける） */
function pauseForRecording() {
  if (transcribeWhileRec() || !S.procPause) return;
  try { S.procPause.abort(); } catch { /* 無視 */ }
}

async function runQueueItem(item) {
  const s = item.session;
  const st = getSettings();
  const failQuiet = (msg) => { S.queue = S.queue.filter((q) => q.id !== s.id); toast(msg, 'warn', 8000); };
  if (!st.onedrive.clientId) { failQuiet('OneDriveを設定すると、保存と書き起こしを実行できます（録音は端末内に保存済み）'); await refreshUnsaved(); render(); return; }
  try {
    if (!(await ensureMs(false))) { failQuiet('OneDriveに再サインインしてから、もう一度「保存」を押してください'); await refreshUnsaved(); render(); return; }
  } catch (e) { failQuiet(errorMessage(e)); await refreshUnsaved(); render(); return; }
  let phase = item.phase;
  let deferred = false;
  if (phase === 'all' && S.rec && !transcribeWhileRec()) {
    // 録音中（スマホ・タブレット）：保存だけ先に済ませる。書き起こしは、PCが動いていればPCが先に始め、いなければ録音の終了後にこの端末で行う
    phase = 'save';
    deferred = true;
    S.queue.push({ id: s.id, session: s, phase: 'transcribe' });
  }
  // 保存済みの会議の書き起こし：始める前に、ほかの端末が済ませていないか・処理中でないかを確かめ、引き受ける印を付ける（v3.0）
  if (phase === 'transcribe' && s.folderPath && s.steps && s.steps.audio && !s.steps.transcript) {
    const c = await pipe.claimTranscription(s.folderPath).catch(() => ({ ok: true })); // 確かめられないときは、そのまま進める
    if (!c.ok && c.reason !== 'missing' && c.reason !== 'noaudio') {
      S.queue = S.queue.filter((q) => !(q.id === s.id && q.phase === 'transcribe'));
      if (c.reason === 'done') {
        // ほかの端末（PC）が書き起こし済み：端末内の写しを新しくする
        try { const fresh = await pipe.loadRemoteSession(s.folderPath); if (S.session && S.session.id === s.id && !S.rec) S.session = fresh; } catch { /* 無視 */ }
        if (item.force) toast(`「${s.title}」は、${(c.meta && c.meta.processingName) || 'ほかの端末'}で書き起こし済みです`, 'info', 6000);
      } else {
        S.awaiting.set(s.id, s);
        if (item.force) toast(`「${s.title}」は、${(c.meta && c.meta.processingName) || 'ほかの端末'}で書き起こし中です。できあがると、ここでお知らせします。`, 'info', 7000);
      }
      await refreshUnsaved();
      render();
      return;
    }
  }
  const runPhase = phase === 'transcribe' ? 'all' : phase;
  // スマホ・タブレット：書き起こしの途中で録音を始めたら、書き起こしだけを一時停止する
  const pause = runPhase === 'all' && !transcribeWhileRec() ? new AbortController() : null;
  if (pause && S.rec) pause.abort();
  S.procPause = pause;
  let chain = false; // 書き起こしに続けて、議事録まで作るか
  S.proc = { sessionId: s.id, kind: 'step1', phase: runPhase, title: s.title, progress: { text: '開始しています' } };
  renderProc();
  writeHeartbeat(true);
  await withWakeLock(async () => {
    try {
      s.reservedBy = null; s.reservedAt = null; // v2.9までの「録音の終了後に書き起こす」予約は使わない（引き受ける印で代える）
      await pipe.runStep1(s, { phase: runPhase, pauseSignal: pause ? pause.signal : null, onProgress: (p) => { if (p && S.proc) { S.proc.progress = p; renderProc(); } } });
      const fell = s.audioInfo && s.audioInfo.note; // 圧縮できず、WAVで保存した
      if (s.paused) {
        // 録音を始めたため、書き起こしを一時停止した：録音の終了後に続ける（PCが動いていれば、PCが先に進める）
        S.queue.push({ id: s.id, session: s, phase: 'transcribe' });
        S.awaiting.set(s.id, s);
        toast(`録音を始めたため、「${s.title}」の書き起こしを一時停止しました（保存は済んでいます）。PCが動いていればPCで、いなければ録音の終了後にこの端末で続けます。`, 'info', 8000);
      } else if (s.status === 'saved') {
        if (deferred) toast(`「${s.title}」をOneDriveに保存しました${audioSizeNote(s)}。書き起こしは、PCが動いていればPCで、いなければ録音の終了後にこの端末で行います。`, 'ok', 6000);
        else if (item.halted) toast(`「${s.title}」をOneDriveに保存しました${audioSizeNote(s)}。Geminiが止まっているため、書き起こしは「再開する」の後に行います。`, 'warn', 8000);
        else {
          S.awaiting.set(s.id, s);
          const w = await refreshWorkers();
          toast(`「${s.title}」をOneDriveに保存しました${audioSizeNote(s)}。${workerNote(w)}`, fell ? 'warn' : 'ok', 9000);
        }
      } else {
        chain = autoAllOn() && !(s.steps && s.steps.minutes);
        if (document.visibilityState === 'visible') toast(chain ? `「${s.title}」の書き起こしが完了しました${audioSizeNote(s)}。続けて議事録を作り${relayReady() ? '、カレンダーに登録し' : ''}ます。` : `「${s.title}」の書き起こしが完了しました${audioSizeNote(s)}。「② 議事録作成」を押せます。`, 'ok', 7000);
        if (S.halt && item.force) resumeHalt({ quiet: true }); // 自分で再試行して通った＝上限が戻った。ほかの止まっていた会議も続ける
        checkSpendWarning();
      }
      if (S.remote && S.remote.sessionId === s.id) { S.remoteMeta = pipe.sessionMeta(s); }
    } catch (e) {
      S.queue = S.queue.filter((q) => q.id !== s.id);
      if (e && e.halt) await setHalt(e, { id: s.id, folderPath: s.folderPath, step: 'step1' });
      else toast(`「${s.title}」の処理で問題が起きました：${errorMessage(e)}`, 'error', 9000);
    } finally {
      if (S.procPause === pause) S.procPause = null;
      S.proc = null;
      await refreshUnsaved();
      render();
    }
  });
  if (chain) await autoMinutes(s);
}

/** 要素に id を付けて返す（設定の欄へ移動するための目印） */
function withId(id, node) { node.id = id; return node; }

/** カレンダーの自動登録（Apps Script）がまだのときの案内。押すと、設定の「Googleカレンダー」を開く */
function calSetupHint() {
  const st = getSettings();
  if (relayReady(st) || !st.google.autoCalendar) return null;
  return el('div', { class: 'cal-hint' },
    el('p', { class: 'muted small' }, 'カレンダーへの登録を自動にするには、最初に1回だけ設定が必要です（PCで5分ほど）。設定すると、録音を保存した時点で登録され、議事録を作った後は要約で更新されます。'),
    el('button', { class: 'btn small', type: 'button', id: 'btn-cal-setup', onclick: openCalendarSetup }, 'カレンダーの自動登録を設定する'));
}

function openCalendarSetup() {
  go('settings');
  requestAnimationFrame(() => { const g = $('#sec-gcal'); if (g) g.scrollIntoView({ block: 'start' }); });
}

/** ②の後のお知らせに添える、カレンダーの状態 */
function calendarNote(s) {
  const st = getSettings();
  if (!st.google.autoCalendar) return '';
  if (s.steps && s.steps.calendar && !s.calendarPending) return '。カレンダーにも登録しました';
  if (!relayReady(st)) return '。カレンダーは、自動登録の設定（最初に1回だけ）をすると、自動で登録されます';
  return s.calendarPending ? '。カレンダーへの登録は、つながったときに自動で行います' : '';
}

/**
 * 今月の推定利用額（この端末の記録）が、設定の「月の利用上限」の8割を超えたら、止まる前に1回だけ知らせる。
 * 他のお知らせと重ならないよう、少し後に出す
 */
async function checkSpendWarning() {
  try {
    const cap = Number(getSettings().budget.monthlyUsd) || 0;
    const m = tp.monthlySummary(await getUsage());
    const month = tp.billingMonth(Date.now());
    if (!tp.capWarning(m.cost, cap, await kvGet('cap_warned', ''), month)) return;
    await kvSet('cap_warned', month);
    setTimeout(() => toast(`今月のGeminiの推定利用額（この端末の記録）が約${m.cost.toFixed(2)}ドルになり、設定の「月の利用上限」（${cap}ドル）の8割を超えました。上限に達するとGeminiが止まります。会議が続く場合は、AI Studioの「Spend」の画面で上限を引き上げ、このアプリの設定（「Gemini」の欄）の額も合わせてください。`, 'warn', 15000), 2500);
  } catch { /* 目安なので、計算できなくても処理は続ける */ }
}

/** 設定「議事録とカレンダーまで自動で行う」（v2.9から初期値はオン） */
function autoAllOn(st = getSettings()) {
  return !(st.minutes && st.minutes.autoAll === false);
}

/** 設定「議事録まで自動で作る」：書き起こしに続けて②を実行する（サインイン画面は出さない。カレンダーは、つながっていれば登録する） */
async function autoMinutes(s) {
  if (S.proc || !(s.steps && s.steps.transcript) || (s.steps && s.steps.minutes)) return;
  S.proc = { sessionId: s.id, kind: 'step2', title: s.title, progress: { text: '議事録の準備をしています' } };
  renderProc();
  writeHeartbeat(true);
  await withWakeLock(async () => {
    try {
      await pipe.runStep2(s, { onProgress: (p) => { if (p && S.proc) { S.proc.progress = p; renderProc(); } } });
      if (S.session && S.session.id === s.id) S.session = s;
      if (S.remote && S.remote.sessionId === s.id) { S.remoteMeta = pipe.sessionMeta(s); }
      toast(`「${s.title}」の議事録を作成し、OneDriveに保存しました${calendarNote(s)}`, 'ok', 8000);
      checkSpendWarning();
    } catch (e) {
      if (e && e.halt) await setHalt(e, { id: s.id, folderPath: s.folderPath, step: 'step2' });
      else toast(`「${s.title}」の議事録の作成で問題が起きました：${errorMessage(e)}（「② 議事録作成」で、もう一度実行できます）`, 'error', 9000);
    } finally {
      S.proc = null;
      await refreshUnsaved();
      render();
      writeHeartbeat(true);
    }
  });
  // 議事録を作っている間に、ほかの端末が保存した会議があれば続ける（PCの自動処理）
  if (!S.queue.length) scanWaiting(true);
}

/** 保存した録音データの形式と大きさの一言（例：「（録音データはM4Aで21MB。WAVの約1/5）」） */
function audioSizeNote(s) {
  const a = s && s.audioInfo;
  if (!a || !a.bytes) return '';
  const mb = (n) => (n >= 10 * 1048576 ? `${Math.round(n / 1048576)}MB` : `${(n / 1048576).toFixed(1)}MB`);
  if (a.format === 'm4a') return `（録音データはM4Aで${mb(a.bytes)}${a.wavBytes ? `。WAVの約1/${Math.max(1, Math.round(a.wavBytes / a.bytes))}` : ''}）`;
  return a.note ? `（録音データは圧縮できなかったため、WAVで${mb(a.bytes)}）` : `（録音データはWAVで${mb(a.bytes)}）`;
}

/** ①のボタン（再試行・一覧・詳細など）から：待ち行列に入れて実行する */
async function runStep1UI(s, opts = {}) {
  if (S.queue.some((q) => q.id === s.id) || (S.proc && S.proc.sessionId === s.id)) { toast('この会議は、処理の順番を待っています', 'info'); return; }
  enqueueFor(s, opts);
  // 自分で押したときは、Geminiが止まっていても試す（上限を直した後かもしれないため。通れば、止まっていた会議も続ける）
  for (const q of S.queue) if (q.id === s.id) q.force = true;
  await refreshUnsaved();
  render();
  await processQueue();
}

/** ほかの端末が保存した会議を、この端末で書き起こす */
async function transcribeRemote(folderPath, { auto = false } = {}) {
  try {
    if (!(await ensureMs(!auto))) return;
    const s = await pipe.loadRemoteSession(folderPath);
    if (s.steps && s.steps.transcript) return;
    if (!auto) toast(`「${s.title}」の書き起こしを始めます`, 'ok');
    enqueue(s, 'transcribe');
    if (S.view === 'meeting') { renderRemote(); renderProc(); }
    processQueue();
  } catch (e) { if (!auto) toast(errorMessage(e), 'error'); }
}

/**
 * PC側：ほかの端末が保存した、書き起こし待ちの会議を見つけて、自動で書き起こす。
 * 30秒ごと（と、保存の通知を受けたとき）に調べる。処理中・録音中は調べない。
 */
async function scanWaiting(force = false) {
  if (!transcribesHere() || !S.status.ms || !setupStatus().gemini || S.scanning || S.halt || !S.leader) return;
  if ((S.rec && !transcribeWhileRec()) || S.proc || S.queue.length) return;
  // 画面が見えていないときも、自動処理を受け持つPCは調べる（v3.0）
  if (document.visibilityState !== 'visible' && !force && !workerOn()) return;
  S.scanning = true;
  try {
    const list = await pipe.findWaitingTranscription();
    for (const meta of list) {
      if (S.queue.some((q) => q.id === meta.id)) continue;
      // 引き受ける印を付けてから始める（2台が同時に同じ会議を書き起こさない）。1回に引き受けるのは1件（残りは、終わってから次の確認で）
      const c = await pipe.claimTranscription(meta.folderPath).catch(() => ({ ok: false }));
      if (!c.ok) continue;
      if (document.visibilityState === 'visible') toast(`${meta.deviceName || 'ほかの端末'}が保存した「${meta.title}」の書き起こしを始めます`, 'ok', 6000);
      await transcribeRemote(meta.folderPath, { auto: true });
      break;
    }
  } catch { /* 次回 */ } finally { S.scanning = false; }
}

// ---------------------------------------------------------------------------
// v3.0：PCが起動していれば、自動で進む（画面が見えていなくても処理する）
// ---------------------------------------------------------------------------
/** この端末は、画面が見えていなくても自動で処理するか（PCで、書き起こしを行い、設定がオンのとき） */
function workerOn(st = getSettings()) {
  return transcribesHere() && !isTouchDevice() && st.sync.background !== false;
}

/** この端末で録音している間も、前の会議の書き起こしを進めるか（PCのみ。スマホ・タブレットは録音を優先して待つ） */
function transcribeWhileRec(st = getSettings()) {
  return !isTouchDevice() && st.sync.transcribeWhileRecording !== false;
}

/**
 * 同じブラウザでこのアプリの画面を複数開いても、自動処理を受け持つのは1つだけにする（Web Locks）。
 * 受け持っている画面を閉じると、ほかの画面が引き継ぐ。
 */
function electLeader() {
  if (typeof navigator === 'undefined' || !navigator.locks || !navigator.locks.request) { S.leader = true; return; }
  navigator.locks.request('mtgrec-worker', () => {
    S.leader = true;
    renderHeader();
    writeHeartbeat(true);
    setTimeout(() => scanWaiting(true), 1500);
    return new Promise(() => {}); // 画面を閉じるまで持ち続ける
  }).catch(() => { S.leader = true; });
}

/** 自動で処理する端末として、在席を知らせる（数分ごと。処理の開始・終了や、Geminiの停止のときはすぐ） */
async function writeHeartbeat(force = false) {
  try {
    const st = getSettings();
    if (!transcribesHere() || !S.leader || !S.status.ms || !setupStatus(st).gemini || !st.onedrive.clientId) return;
    const busy = S.proc ? { title: S.proc.title || '', kind: S.proc.kind } : null;
    const info = {
      deviceId: st.deviceId, deviceName: st.deviceName, at: Date.now(),
      bg: workerOn(st), visible: document.visibilityState === 'visible',
      busy, waiting: S.queue.length, halted: S.halt ? S.halt.code : null, recording: !!S.rec, version: APP_VERSION,
    };
    const sig = JSON.stringify({ ...info, at: 0 });
    const since = Date.now() - S.hbAt;
    if (since < 15 * 1000) return; // 書きすぎない（最短15秒）
    if (!force && sig === S.hbSig && since < 3 * 60 * 1000) return;
    S.hbAt = Date.now();
    S.hbSig = sig;
    await pipe.writeWorker(info);
  } catch { /* 次回 */ }
}

/** 保存だけ行う端末（スマホ）：自動で処理する端末（PC）が動いているかを確かめる */
async function refreshWorkers() {
  if (!S.status.ms || S.refreshingWorkers) return S.workers;
  S.refreshingWorkers = true;
  try {
    const list = await pipe.readWorkers();
    S.workers = { ...tp.workerSummary(list, { selfId: getSettings().deviceId }), at: Date.now() };
    renderHeader();
    if (S.view === 'meeting' && !S.rec) renderProc();
  } catch { /* 次回 */ } finally { S.refreshingWorkers = false; }
  return S.workers;
}

const HALT_SHORT = { spend_cap: '月の利用上限', tier_cap: '請求先アカウント全体の上限', prepay: '前払い残高が0ドル', daily_limit: '1日の上限' };

/** 保存した後に添える一言：書き起こし・議事録・カレンダーは、どこで進むか */
function workerNote(w = S.workers) {
  const cal = relayReady() ? '・カレンダーの登録' : '';
  if (!w) return '書き起こしは、PCでこのアプリを開いていれば自動で始まります。';
  if (w.state === 'ok') return `書き起こし・議事録${cal}は、${w.worker.deviceName || 'PC'}で自動で進みます。この端末では、続けて次の会議を録音できます。`;
  if (w.state === 'halted') return `${w.worker.deviceName || 'PC'}のGeminiが止まっています（${HALT_SHORT[w.worker.halted] || '上限'}）。PCの「会議」の画面の案内に従って再開すると、続きから自動で進みます。`;
  const last = w.last ? `（${w.last.deviceName || 'PC'}を最後に確認したのは${tp.agoText(Date.now() - (w.last.at || 0))}）` : '';
  return `書き起こしをするPCが、いま動いていません${last}。PCでこのアプリが起動すると、自動で始まります。急ぐときは「この端末で書き起こす」を押してください。`;
}

/**
 * 画面が見えていない間に、OneDriveのサインインが切れそうになったPC：処理も録音もしていなければ、
 * 画面ごと一瞬だけサービスへ移動してつなぎ直す（見えない枠でつなぎ直せないブラウザ向け。開いた直後と同じ方法）。
 * 入力の途中の内容が失われないよう、メモ欄が空で、設定画面を開いていないときだけ行う。
 */
async function backgroundBounce() {
  const st = getSettings();
  if (!workerOn(st) || !S.leader || st.connection.autoRenew === false || navigator.onLine === false || location.search) return false;
  if (document.visibilityState === 'visible' || !S.hiddenSince || Date.now() - S.hiddenSince < 10 * 60 * 1000) return false;
  if (S.rec || S.proc || S.queue.length || S.standbyAgent || S.pending || S.view === 'settings') return false;
  const memo = $('#memo-input');
  if (memo && memo.value.trim()) return false;
  if ((await msRenewal()) !== 'expired') return false;
  if (!(await canBounce('ms')) || !(await reachable('ms'))) return false;
  if (S.rec || S.proc || S.queue.length || document.visibilityState === 'visible') return false;
  await silentRedirect('ms', { clientId: st.onedrive.clientId });
  return true;
}

/** 録音した端末側：保存した会議が、ほかの端末（PC）で書き起こされたかを確かめる */
async function pollAwaiting() {
  if (!S.awaiting.size || !S.status.ms || document.visibilityState !== 'visible') return;
  for (const [id, s] of [...S.awaiting]) {
    try {
      const meta = await od.readJson(metaPath(s.folderPath, 'session.json'));
      if (!meta) continue;
      const rank = pipe.statusRank(meta);
      const autoMin = autoAllOn();
      // 議事録まで自動で作る設定のときは、議事録ができるまで待つ（作成に失敗していたら、書き起こしの時点で知らせる）
      if (rank >= 4 || (rank === 3 && (!autoMin || meta.error || Date.now() - (meta.updatedAt || 0) > 10 * 60 * 1000))) {
        S.awaiting.delete(id);
        const fresh = await pipe.loadRemoteSession(s.folderPath);
        if (S.session && S.session.id === id && !S.rec) S.session = fresh;
        toast(rank >= 4 ? `「${fresh.title}」の議事録ができました。一覧から開けます。` : `「${fresh.title}」の書き起こしができました（${meta.processingName || 'ほかの端末'}で作成）。「② 議事録作成」を押せます。`, 'ok', 8000);
        try { if (navigator.vibrate) navigator.vibrate(150); } catch { /* 無視 */ }
        if (S.view === 'meeting') render();
      } else if (meta.status === 'error') {
        S.awaiting.delete(id);
        toast(`「${s.title}」の書き起こしで問題が起きました：${meta.error || ''}`, 'warn', 9000);
      } else if (Date.now() - (s.audioSavedAt || 0) > 24 * 3600 * 1000) {
        S.awaiting.delete(id);
      }
    } catch { /* 次回 */ }
  }
}

// ---------------------------------------------------------------------------
// 待機：ほかの端末から、この端末の録音を始められるようにする
// ---------------------------------------------------------------------------
async function enterStandby() {
  if (S.rec || S.standbyAgent) return;
  try {
    if (!(await ensureMs(true))) { toast('待機には、OneDriveへのサインインが必要です', 'warn'); return; }
    // マイクの許可を先に確かめる（指示を受けてからでは、許可の画面に答えられないため）
    try {
      const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
      probe.getTracks().forEach((t) => t.stop());
    } catch (e) { toast('マイクを使えませんでした。ブラウザのマイクの許可を確認してください。', 'error', 8000); return; }
    const agent = new StandbyAgent({
      info: () => ({ lastScene: getSettings().lastScene || 'room', touch: isTouchDevice() }),
      onStart: (c) => {
        if (S.standbyAgent !== agent) return;
        S.standbyAgent = null;
        releaseStandbyWake();
        toast(`${c.by || 'ほかの端末'}の指示で、録音を始めます`, 'ok', 5000);
        handleStart({ params: c.params && typeof c.params === 'object' ? c.params : {}, remote: true, by: c.by });
      },
    });
    S.standbyAgent = agent;
    await agent.start();
    try { if ('wakeLock' in navigator) S.standbyWake = await navigator.wakeLock.request('screen'); } catch { /* 無視 */ }
    render();
    const dark = getSettings().recording.darkOnStart;
    if (dark === 'on' || (dark !== 'off' && isTouchDevice())) { blackout().show({ hint: '待機中です。2回タップ、または長押しで操作を表示します' }); }
    else toast('待機を始めました。ほかの端末の「録音開始」で、この端末の録音が始まります。', 'ok', 6000);
  } catch (e) {
    S.standbyAgent = null;
    toast(errorMessage(e), 'error');
    render();
  }
}

function releaseStandbyWake() {
  const w = S.standbyWake;
  S.standbyWake = null;
  try { if (w) w.release().catch(() => {}); } catch { /* 無視 */ }
}

async function leaveStandby() {
  const a = S.standbyAgent;
  S.standbyAgent = null;
  releaseStandbyWake();
  if (S.bo && S.bo.active && !S.rec) S.bo.hide();
  render();
  if (a) await a.stop('off');
}

function onRemoteStandby(sb) {
  S.remoteStandby = sb;
  if (sb && !S.rec) toast(`${sb.deviceName}が待機中です。ここから${sb.deviceName}の録音を始められます。`, 'info', 5000);
  if (S.view === 'meeting' && !S.rec) {
    // 入力中の会議名などを保ったまま、ボタンだけを出し入れする
    const focusId = document.activeElement && document.activeElement.id;
    renderRec();
    if (focusId) { const f = document.getElementById(focusId); if (f) f.focus(); }
  }
}

/** 待機中のほかの端末に、録音の開始を指示する */
async function remoteStart(sb) {
  const btn = $('#btn-remote-start');
  if (btn) btn.disabled = true;
  try {
    if (!(await ensureMs(true))) return;
    const params = formParams();
    if (params.scene === 'tab') params.scene = 'speaker';
    await requestRemoteStart(sb, params);
    S.setupTitle = ''; S.setupPeople = ''; S.setupConf = false;
    toast(`${sb.deviceName}に録音の開始を指示しました（数秒で始まります）`, 'ok', 6000);
    setTimeout(() => {
      if (!(S.remote && S.remote.deviceId === sb.deviceId && S.remote.status === 'recording' && Date.now() - S.remote.startedAt < 120000)) {
        toast(`${sb.deviceName}の録音が始まったことを確認できません。${sb.deviceName}の画面を確かめてください。`, 'warn', 9000);
      }
    }, 30000);
  } catch (e) { toast(errorMessage(e), 'error'); } finally { if (btn) btn.disabled = false; }
}

// ---------------------------------------------------------------------------
// 音声ファイルの取り込み（端末の録音アプリやICレコーダーで録った音声）
// ---------------------------------------------------------------------------
async function importAudioUI() {
  const fp = formParams();
  const draftMemos = S.draft ? (await memos.getMyMemos(S.draft.id)).filter((m) => !m.deleted) : [];
  const file = el('input', { type: 'file', id: 'imp-file', class: 'input', accept: 'audio/*,.wav,.m4a,.mp3,.aac,.ogg,.flac,.3gp,.amr,.webm' });
  const title = el('input', { class: 'input', id: 'imp-title', placeholder: '会議名（空欄なら日時）', value: fp.title });
  const when = el('input', { class: 'input', id: 'imp-when', type: 'datetime-local' });
  const useDraft = draftMemos.length ? el('input', { type: 'checkbox', checked: true }) : null;
  const note = el('p', { class: 'muted small' });
  const run = el('button', { class: 'btn primary', type: 'button', id: 'imp-run', disabled: true }, '取り込む');
  file.addEventListener('change', () => {
    const f = file.files && file.files[0];
    run.disabled = !f;
    if (!f) return;
    const wavLike = /\.wav$/i.test(f.name) || /wav/i.test(f.type);
    note.textContent = `${f.name}（${fmtMB(f.size)}）${!wavLike && f.size > 60 * 1024 * 1024 && isTouchDevice() ? '　大きなファイルです。スマホでは取り込めないことがあります。その場合はPCで取り込んでください。' : ''}`;
  });
  const dlg = el('dialog', { class: 'dialog' },
    el('h3', {}, '音声ファイルを取り込む'),
    el('p', { class: 'small' }, '端末の録音アプリやICレコーダーで録った音声を取り込みます。取り込んだあとは、このアプリの録音と同じように「保存」「破棄」を選べます。案件・議事録の種類・参加者は、録音の設定欄の内容を使います。'),
    el('label', { class: 'field' }, el('span', {}, '音声ファイル（WAV・m4a・mp3 など）'), file),
    note,
    el('label', { class: 'field' }, el('span', {}, '会議名'), title),
    el('label', { class: 'field' }, el('span', {}, '録音を始めた日時（空欄なら、ファイルの時刻と長さから推定します）'), when),
    useDraft ? el('label', { class: 'check' }, useDraft, `いま書いてあるメモ（${draftMemos.length}件）を、この録音に付ける（メモを書いた時刻で、録音の位置と結び付けます）`) : null,
    el('div', { class: 'row end' },
      el('button', { class: 'btn ghost', type: 'button', onclick: () => dlg.close() }, 'やめる'),
      run));
  run.addEventListener('click', async () => {
    const f = file.files && file.files[0];
    if (!f) return;
    run.disabled = true;
    run.textContent = '取り込んでいます…';
    try {
      const startedAt = when.value ? new Date(when.value).getTime() : null;
      const attach = !!(useDraft && useDraft.checked && S.draft);
      const s = await pipe.importAudioFile(f, { ...fp, id: attach ? S.draft.id : undefined, title: title.value, startedAt: Number.isFinite(startedAt) ? startedAt : null });
      if (attach) { await memos.fixOffsets(s); S.draft = null; S.myMemos = []; }
      S.pending = s;
      S.setupTitle = '';
      dlg.close();
      toast(`音声を取り込みました（${fmtTime(s.durationSec)}、録音開始 ${fmtDateTime(s.startedAt)}）。保存するか、破棄するかを選んでください。`, 'ok', 8000);
      await refreshUnsaved();
      render();
    } catch (e) {
      toast(errorMessage(e), 'error', 9000);
      run.disabled = false;
      run.textContent = '取り込む';
    }
  });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  dlg.showModal();
}

// ---------------------------------------------------------------------------
// 黒い画面（案A）
// ---------------------------------------------------------------------------
function blackout() {
  if (!S.bo) {
    S.bo = new Blackout({
      getStatus: () => {
        if (S.rec) return { mode: 'rec', elapsed: S.rec.elapsed, saved: S.rec.savedSec, notes: S.warnings };
        if (S.standbyAgent) return { mode: 'standby' };
        // 録音を終えた会議の確認（自動で保存するまでの秒数を含む）は、ほかの会議の処理中でも先に見せる
        if (S.pending) return { mode: 'done', duration: S.pending.durationSec, saveLabel: saveLabel(), autoIn: autoLeftSec(), holdNote: S.holdReason ? holdText(S.holdReason) : '' };
        const p = (S.proc && S.proc.progress) || {};
        const head = S.proc ? (S.proc.kind === 'step2' ? '② 議事録を作成中' : S.proc.phase === 'save' ? 'OneDriveに保存中' : '① 保存・書き起こし中') : '';
        return { mode: 'proc', progressText: S.proc ? `${head}：${p.text || ''}` : '処理を準備しています', progressRatio: p.ratio || 0 };
      },
      onPin: () => quickMemo('star'),
      onMemo: () => {
        S.view = 'meeting';
        render();
        // メモ欄は描画を待ってから選ぶ（最大1秒）
        let tries = 0;
        const focusMemo = () => { const m = $('#memo-input'); if (m) { m.focus(); m.scrollIntoView({ block: 'center' }); } else if (tries++ < 20) setTimeout(focusMemo, 50); };
        setTimeout(focusMemo, 50);
      },
      onStop: () => handleStop(false),
      onSave: () => { if (S.pending) savePending(S.pending); },
      onSaveNext: () => { if (S.pending) savePending(S.pending, { next: true }); },
      onNext: () => handleStart({ quick: true }),
      onDiscard: () => { if (S.pending) discardPending(S.pending); },
      onStandbyStart: () => handleStart(),
      onStandbyStop: () => leaveStandby(),
      onExit: () => { S.darkProc = false; render(); },
    });
  }
  return S.bo;
}

function enterDark() {
  const b = blackout();
  b.holdToStop = getSettings().recording.holdToStop;
  b.show({ hint: true });
}

/** 処理が終わったら、黒い画面をやめて短く振動で知らせる（録音中・待機中は黒いままにする） */
function endDarkAfterProc() {
  if (!S.darkProc) return;
  S.darkProc = false;
  if (S.rec || S.standbyAgent || S.pending) return;
  if (S.bo && S.bo.active) {
    S.bo.hide();
    try { if (navigator.vibrate) navigator.vibrate(150); } catch { /* 無視 */ }
  }
}

function showRecAlert(code, msg) {
  const b = blackout();
  if ((b.alerting && !b.quiet) || !S.rec) return; // 「無音」の帯が出ていても、録音が止まった警告は必ず出す
  S.recAlertCode = code;
  S.recAlertAt = Date.now();
  b.alert({
    title: '録音が止まりました',
    message: `${msg}${fmtTime(S.rec.savedSec)}までは端末に保存されています。`,
    primary: '録音を再開する（同じ会議に続ける）',
    onPrimary: async () => {
      try {
        await S.rec.restartInput();
        b.closeAlert(); S.recAlertCode = null;
        if (!b.active) toast('録音を再開しました。途切れた時間は無音で補います。', 'ok', 5000);
      } catch (e) {
        b.closeAlert();
        showRecAlert(code, `${errorMessage(e)} `);
      }
    },
    secondary: 'ここまでで終了する',
    onSecondary: async () => { b.closeAlert(); S.recAlertCode = null; await handleStop(false); },
  });
}

/**
 * まったく音が入っていない（マイクの消音、別のマイクへの切り替わりなど）：
 * 画面は暗いまま、下の小さな帯「無音」と短い振動で、控えめに知らせる（周りから目立たないことを優先）。
 * 音が入るようになると、帯は自動で消える。
 */
function showSilenceAlert(code) {
  const b = blackout();
  if (b.alerting || !S.rec) return;
  S.recAlertCode = code;
  S.recAlertAt = Date.now();
  b.notice({
    label: '無音',
    describe: '無音が続いています。音が入るようになると、この表示は自動で消えます。',
    getElapsed: () => (S.rec ? S.rec.zeroSec : 0),
    primary: 'つなぎ直す',
    onPrimary: async () => {
      try {
        await S.rec.restartInput();
        b.closeAlert(); S.recAlertCode = null;
        if (!b.active) toast('マイクをつなぎ直しました', 'ok', 4000);
      } catch (e) {
        b.closeAlert();
        showRecAlert('ended', `${errorMessage(e)} `);
      }
    },
    secondary: 'このまま',
    onSecondary: async () => { if (S.rec) S.rec.ignoreSilence(); b.closeAlert(); S.recAlertCode = null; },
  });
}

function showStorageAlert(msg) {
  if (S.storageAlerted || !S.rec) return;
  const b = blackout();
  if (b.alerting && !b.quiet) return;
  S.storageAlerted = true;
  b.alert({
    title: '端末に保存できませんでした',
    message: `${msg}録音は続いていますが、保存できなかった部分は失われるおそれがあります。`,
    primary: '確認した（録音を続ける）',
    onPrimary: async () => { b.closeAlert(); },
    secondary: 'ここまでで終了する',
    onSecondary: async () => { b.closeAlert(); await handleStop(false); },
  });
}

async function withWakeLock(fn) {
  let wake = null;
  try { if ('wakeLock' in navigator) wake = await navigator.wakeLock.request('screen'); } catch { /* 無視 */ }
  try { return await fn(); } finally { try { if (wake) await wake.release(); } catch { /* 無視 */ } }
}

async function runStep2UI(target) {
  if (S.proc) { toast('別の処理が実行中です', 'warn'); return; }
  const st = getSettings();
  try {
    // ボタンを押した直後でないと認証画面がブロックされるため、通信を伴うOneDriveの確認より先に行う
    if (st.google.clientId && !relayReady(st) && st.google.autoCalendar && !(await googleTokenValid())) {
      try { await googleInteractive(); } catch { /* カレンダーなしで続行 */ }
    }
    if (!(await ensureMs(true))) { toast('OneDriveの設定が必要です', 'warn'); return; }
  } catch (e) { toast(errorMessage(e), 'error'); return; }
  S.proc = { sessionId: target.id, kind: 'step2', progress: { text: '準備しています' } };
  renderProc();
  await withWakeLock(async () => {
    try {
      let s = await getSession(target.id);
      if ((!s || !s.folderPath || !(s.steps && s.steps.transcript)) && target.folderPath) s = await pipe.loadRemoteSession(target.folderPath);
      if (!s) throw new Error('会議が見つかりません');
      await pipe.runStep2(s, { onProgress: (p) => { if (p && S.proc) { S.proc.progress = p; renderProc(); } } });
      if (S.session && S.session.id === s.id) S.session = s;
      if (S.remote && S.remote.sessionId === s.id) { S.remoteMeta = pipe.sessionMeta(s); }
      const learned = s.learnedTerms ? `（資料から${s.learnedTerms}語を単語帳に追加）` : '';
      toast(`議事録を作成し、OneDriveに保存しました${learned}${calendarNote(s)}`, 'ok', 8000);
      checkSpendWarning();
      S.proc = null;
      if (S.halt) resumeHalt({ quiet: true }); // ②が通った＝上限が戻った。止まっていた会議も続ける
      openDetail(s, 'minutes');
      processQueue();
      return;
    } catch (e) {
      if (e && e.halt) await setHalt(e, { id: target.id, folderPath: target.folderPath, step: 'step2' });
      else toast(`②で問題が起きました：${errorMessage(e)}`, 'error', 9000);
    } finally {
      S.proc = null;
      if (S.view !== 'detail') render(); else renderDetailBody();
      processQueue();
    }
  });
}

async function saveMemosUI(target) {
  try {
    if (!(await ensureMs(true))) return;
    await pipe.saveMemosOnly(target);
    toast('メモをOneDriveに保存しました', 'ok');
  } catch (e) { toast(errorMessage(e), 'error'); }
}

function renderProc() {
  const box = $('#proc-box');
  if (!box) { if (S.view === 'detail') renderDetailBody(); return; }
  clear(box);
  const waiting = S.queue.length;
  const waitLine = waiting ? el('p', { class: 'queue-line', id: 'queue-line' }, `このあとの処理待ち：${waiting}件${S.rec && !transcribeWhileRec() && S.queue.some((q) => q.phase === 'transcribe') ? '（書き起こしは、PCが動いていればPCで、いなければ録音の終了後に行います）' : ''}`) : null;
  if (S.proc) {
    const p = S.proc.progress || {};
    const head = S.proc.kind === 'step2' ? '② 議事録を作成中' : S.proc.phase === 'save' ? 'OneDriveに保存中' : '① 保存・書き起こし中';
    box.appendChild(el('section', { class: 'card', id: 'proc-card' },
      el('h2', {}, head),
      S.proc.title ? el('p', { class: 'muted small' }, `会議：${S.proc.title}`) : null,
      el('p', {}, p.text || ''),
      progressBar(p.ratio),
      waitLine,
      el('p', { class: 'muted small' }, workerOn() ? 'このPCは、画面を最小化しても処理を続けます（アプリの画面を閉じると止まります）。次の会議の録音は、いつでも始められます。' : '完了まで画面をつけたままにしてください。次の会議の録音は、いつでも始められます。')));
    return;
  }
  if (waitLine) box.appendChild(el('section', { class: 'card' }, waitLine));
  const s = S.session;
  if (!s || S.rec) return;
  if (isUnsaved(s) || s.status === 'importing') return; // 保存前の録音は「まだ保存していない録音」の欄に出す
  const card = el('section', { class: 'card' }, el('h2', {}, `直前の会議：${s.title}`),
    el('p', {}, `${fmtDateTime(s.startedAt)}　${fmtTime(s.durationSec)}　${statusLabel(s)}`),
    s.error ? el('p', { class: 'warn small' }, s.error) : null,
    s.calendarPending && relayReady() ? el('p', { class: 'muted small' }, 'カレンダーへの登録は、通信が戻ったときに自動で行います。') : null,
    !relayReady() && !(s.steps && s.steps.calendar && !s.calendarPending) ? calSetupHint() : null);
  const row = el('div', { class: 'row' });
  if (s.status === 'saved') {
    card.appendChild(el('p', { class: 'muted small', id: 'worker-note' }, `録音はOneDriveに保存済みです。${workerNote()}できあがると、ここでお知らせします。`));
    row.appendChild(el('button', { class: 'btn', type: 'button', id: 'btn-transcribe-here', onclick: () => runStep1UI(s) }, 'この端末で書き起こす'));
  } else if (!(s.steps && s.steps.transcript)) row.appendChild(el('button', { class: 'btn primary', type: 'button', onclick: () => runStep1UI(s, { forceTranscribe: s.status === 'error' && !!(s.steps && s.steps.audio) }) }, s.status === 'error' ? '① を再試行' : '① 保存・書き起こし'));
  else row.appendChild(el('button', { class: 'btn primary', type: 'button', onclick: () => runStep2UI(s) }, s.steps.minutes ? '② 議事録を作り直す' : '② メモを組み込んで議事録作成'));
  row.appendChild(el('button', { class: 'btn', type: 'button', onclick: () => saveMemosUI(s) }, '📌 メモだけ保存'));
  row.appendChild(el('button', { class: 'btn ghost', type: 'button', onclick: () => openDetail(s) }, '詳細'));
  row.appendChild(el('button', { class: 'btn ghost', type: 'button', onclick: () => { S.session = null; render(); } }, '閉じる'));
  card.appendChild(row);
  box.appendChild(card);
}

// ---- メモ欄（B-5 / B-6） ----
function renderMemoBox() {
  const box = $('#memo-box');
  if (!box) return;
  clear(box);
  const target = memoTarget();
  const st = getSettings();
  const where = S.rec ? 'この端末の録音' : S.remote ? `${S.remote.deviceName}の録音「${S.remote.title}」` : target.isDraft ? '次に開始する会議' : `「${target.title}」`;
  const focus = memoFocus();
  applyMeetingLayout();
  const prev = $('#memo-input');
  const hadFocus = prev && document.activeElement === prev;
  const input = el('textarea', {
    class: 'input memo-input', id: 'memo-input', rows: focus ? (isMobile() ? 5 : 8) : (isMobile() ? 3 : 5),
    placeholder: 'メモを入力（Enterで確定、Shift+Enterで改行、空欄でSpaceを押すと★ピン留め）',
  });
  input.value = S.memoDraftText || '';
  input.addEventListener('input', () => {
    S.memoDraftText = input.value;
    if (input.value.trim() && S.memoT0 == null) S.memoT0 = Date.now();
    if (!input.value.trim()) S.memoT0 = null;
    const lock = $('#memo-lock');
    if (lock) lock.textContent = S.memoT0 && Number.isFinite(target.startedAt) ? `この位置に記録：${fmtTime((S.memoT0 - target.startedAt) / 1000)}` : '';
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 日本語入力の変換中は無視
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitMemo(); }
    else if (e.key === ' ' && !input.value) { e.preventDefault(); quickMemo('star'); }
  });
  box.appendChild(el('section', { class: `card memo-card ${focus ? 'focus' : ''}` },
    el('div', { class: 'card-head' }, el('h2', {}, 'メモ'), el('span', { class: 'muted small' }, focus ? `${S.remote.deviceName}の録音の時刻と結びつけて記録します` : `記録先：${where}`)),
    input,
    el('div', { class: 'memo-bar' },
      el('div', { class: 'phrases' }, (st.memo.phrases || []).map((p) => el('button', { class: 'btn small pill', type: 'button', onclick: () => quickMemo('phrase', p) }, p))),
      el('div', { class: 'memo-actions' },
        el('span', { id: 'memo-lock', class: 'muted small mono' }),
        el('button', { class: 'btn icon-only', type: 'button', title: '★ピン留め（入力欄が空のときSpace）', 'aria-label': '★ピン留め', onclick: () => quickMemo('star') }, icon('star', 18)),
        el('button', { class: 'btn primary', type: 'button', onclick: submitMemo }, 'メモ追加'))),
    el('div', { id: 'memo-list', class: 'memo-list' })));
  if (hadFocus) input.focus();
  loadMemosFor(target).then(renderMemoList);
}

async function loadMemosFor(target) {
  S.myMemos = await memos.getMyMemos(target.id);
}

function currentMemos() {
  const target = memoTarget();
  const all = memos.combine(S.myMemos, [S.otherMemos]);
  return all.map((m) => ({ ...m, offset: tp.memoOffset(m, target.startedAt) }));
}

function renderMemoList() {
  const box = $('#memo-list');
  if (!box) return;
  clear(box);
  const list = currentMemos();
  const mine = getSettings().deviceId;
  if (!list.length) { box.appendChild(el('p', { class: 'muted small' }, 'まだメモはありません。')); return; }
  for (const m of list.slice().reverse()) {
    const time = Number.isFinite(m.offset) ? (m.offset < 0 ? '開始前' : fmtTime(m.offset)) : '開始前';
    const own = m.deviceId === mine;
    box.appendChild(el('div', { class: `memo ${m.kind === 'star' ? 'star' : ''}` },
      el('span', { class: 'mono time' }, time),
      el('span', { class: 'memo-text' }, m.kind === 'star' && !m.text.startsWith('★') ? `★${m.text}` : m.text),
      el('span', { class: 'muted small' }, m.deviceName || ''),
      own ? el('button', { class: 'icon-btn', type: 'button', title: '編集', onclick: () => editMemo(m) }, '✎') : null,
      own ? el('button', { class: 'icon-btn', type: 'button', title: '削除', onclick: () => removeMemo(m) }, '×') : null));
  }
}

async function submitMemo() {
  const input = $('#memo-input');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  const t0 = S.memoT0 || Date.now();
  // 先に入力欄を空にする（続けてすぐ次のメモを書けるように）
  input.value = '';
  S.memoDraftText = '';
  S.memoT0 = null;
  const lock = $('#memo-lock');
  if (lock) lock.textContent = '';
  const target = memoTarget();
  await memos.addMemo(target, { text, t0 });
  await loadMemosFor(target);
  renderMemoList();
  input.focus();
}

async function quickMemo(kind, text = '') {
  const target = memoTarget();
  await memos.addMemo(target, { text: kind === 'star' ? '★要確認' : text, kind, t0: Date.now() });
  await loadMemosFor(target);
  renderMemoList();
  toast(kind === 'star' ? '★ピン留めしました' : `「${text}」を記録しました`, 'ok', 1500);
}

async function editMemo(m) {
  const r = await formDialog('メモを編集', [{ name: 'text', label: 'メモ', value: m.text }]);
  if (!r) return;
  const target = memoTarget();
  await memos.updateMemo(target, m.id, { text: r.text });
  await loadMemosFor(target);
  renderMemoList();
}

async function removeMemo(m) {
  if (!(await confirmDialog('このメモを削除しますか？', { ok: '削除', danger: true }))) return;
  const target = memoTarget();
  await memos.deleteMemo(target, m.id);
  await loadMemosFor(target);
  renderMemoList();
}

async function refreshRemoteMemos() {
  const target = S.view === 'detail' && S.detail ? S.detail : memoTarget();
  if (!target || !target.folderPath || !S.status.ms || document.visibilityState !== 'visible') return;
  try {
    const lists = await readAllMemos(target.folderPath);
    const mine = getSettings().deviceId;
    S.otherMemos = lists.flat().filter((m) => m.deviceId !== mine);
    if (S.view === 'meeting') renderMemoList();
  } catch { /* 次回 */ }
}

// ===========================================================================
// 一覧（F-18）
// ===========================================================================
function viewList() {
  const q = el('input', { class: 'input', placeholder: '会議名で絞り込み', value: S.listQuery, oninput: (e) => { S.listQuery = e.target.value; renderListItems(); } });
  const searchBtn = el('button', { class: 'btn', type: 'button', onclick: () => searchOneDrive(q.value) }, 'OneDriveの中身を検索');
  return el('div', { class: 'col' },
    el('section', { class: 'card' }, el('h2', {}, '会議一覧'),
      el('div', { class: 'row nowrap' }, q, searchBtn),
      el('div', { id: 'search-hits' }),
      el('div', { id: 'list-items', class: 'list' }, el('p', { class: 'muted' }, '読み込み中…'))));
}

async function loadList() {
  try {
    if (S.status.ms) await ensureMs(false).catch(() => {});
    S.list = await pipe.listAll({ remote: S.status.ms });
  } catch (e) {
    S.list = await pipe.listAll({ remote: false });
    toast(errorMessage(e), 'warn');
  }
  renderListItems();
}

function renderListItems() {
  const box = $('#list-items');
  if (!box) return;
  clear(box);
  const q = S.listQuery.trim();
  const items = S.list.filter((s) => !q || (s.title || '').includes(q) || (s.projectName || '').includes(q));
  if (!items.length) { box.appendChild(el('p', { class: 'muted' }, '会議はまだありません。')); return; }
  for (const s of items) {
    const proj = vocab.projectById(s.projectId);
    box.appendChild(el('button', { class: 'list-item', type: 'button', onclick: () => openListItem(s) },
      el('div', { class: 'row between' }, el('strong', {}, s.title || '（無題）'), chip(statusLabel(s), s.status === 'done' ? 'ok' : s.status === 'error' ? 'warn' : 'muted')),
      el('span', { class: 'muted small' }, `${fmtDateTime(s.startedAt)}　${fmtTime(s.durationSec || 0)}　${proj && proj.id !== 'common' ? proj.name : ''}${s.confidential ? '　🔒機密' : ''}${s.where === 'local' ? '　（この端末のみ）' : ''}`)));
  }
}

async function openListItem(s) {
  try {
    const local = await getSession(s.id);
    if (local && (local.transcript || !s.folderPath) && !s.remoteNewer) { openDetail(local); return; }
    await openDetailByFolder(s.folderPath);
  } catch (e) { toast(errorMessage(e), 'error'); }
}

async function searchOneDrive(q) {
  const box = $('#search-hits');
  clear(box);
  if (!q.trim()) return;
  try {
    if (!(await ensureMs(true))) return;
    box.appendChild(el('p', { class: 'muted small' }, '検索中…'));
    const hits = await od.search(rootPath(), q.trim());
    clear(box);
    const folders = new Map();
    for (const h of hits) {
      const parentPath = h.parentReference && h.parentReference.path ? decodeURIComponent(h.parentReference.path.replace(/^\/drive\/root:\/?/, '')) : '';
      const m = parentPath.match(/(\d{8}_\d{4}(?:_\d+)?)/);
      if (!m) continue;
      const folderPath = parentPath.slice(0, parentPath.indexOf(m[1]) + m[1].length);
      if (!folders.has(folderPath)) folders.set(folderPath, []);
      folders.get(folderPath).push(h.name);
    }
    if (!folders.size) { box.appendChild(el('p', { class: 'muted small' }, '見つかりませんでした（OneDriveの検索に反映されるまで数分かかることがあります）。')); return; }
    box.appendChild(el('h3', {}, `「${q}」を含む会議`));
    for (const [fp, names] of folders) {
      box.appendChild(el('button', { class: 'list-item', type: 'button', onclick: () => openDetailByFolder(fp) },
        el('strong', {}, fp.split('/').pop()), el('span', { class: 'muted small' }, names.join('、'))));
    }
  } catch (e) { clear(box); toast(errorMessage(e), 'error'); }
}

// ===========================================================================
// 会議の詳細（再生・書き起こし・メモ・議事録・資料）
// ===========================================================================
async function openDetailByFolder(folderPath) {
  try {
    if (!(await ensureMs(true))) return;
    toast('読み込んでいます…', 'info', 1500);
    const s = await pipe.loadRemoteSession(folderPath);
    openDetail(s);
  } catch (e) { toast(errorMessage(e), 'error'); }
}

async function openDetail(s, tab = 'transcript') {
  leaveDetail();
  S.detail = s;
  S.detailTab = tab;
  S.editTranscript = false;
  S.editMinutes = false;
  S.myMemos = await memos.getMyMemos(s.id);
  S.otherMemos = [];
  S.view = 'detail';
  render();
  window.scrollTo(0, 0);
  refreshRemoteMemos().then(() => { if (S.view === 'detail' && S.detailTab === 'memos') renderDetailBody(); });
  // 音声：端末内にあればそれを、なければOneDriveから
  try {
    const chunks = await getChunks(s.id);
    if (chunks.length) S.audioUrl = URL.createObjectURL(wavFromPcmBlob(pcmBlobFromChunks(chunks)));
    else if (s.folderPath && S.status.ms) S.audioUrl = await pipe.audioUrl(s); // M4A（圧縮）かWAVの、あるほうを再生する
    const a = $('#player');
    if (a && S.audioUrl) a.src = S.audioUrl;
  } catch { /* 音声なしで表示 */ }
}

function leaveDetail() {
  if (S.audioUrl && S.audioUrl.startsWith('blob:')) URL.revokeObjectURL(S.audioUrl);
  S.audioUrl = null;
  S.detail = null;
}

function seek(sec) {
  const a = $('#player');
  if (!a) return;
  a.currentTime = Math.max(0, sec - 1);
  a.play().catch(() => {});
}

function viewDetail() {
  const s = S.detail;
  const wrap = el('div', { class: 'col' });
  if (!s) return wrap;
  const player = el('audio', { id: 'player', controls: true, preload: 'metadata' });
  if (S.audioUrl) player.src = S.audioUrl;
  const skip = el('input', { type: 'checkbox', id: 'skip-silence' });
  const speed = el('select', { class: 'input small', onchange: (e) => { player.playbackRate = Number(e.target.value); } },
    ['1', '1.25', '1.5', '2'].map((v) => el('option', { value: v }, `${v}倍`)));
  player.addEventListener('timeupdate', () => {
    const t = Math.floor(player.currentTime);
    const lv = s.levels || [];
    if (skip.checked && lv.length && lv[t] < -48 && lv[t + 1] < -48) {
      let j = t + 1;
      while (j < lv.length && lv[j] < -48) j++;
      if (j - t >= 2) player.currentTime = Math.max(0, j - 0.3);
    }
    highlightSegment(player.currentTime);
  });
  const st = getSettings();
  const actions = el('div', { class: 'row' },
    !(s.steps && s.steps.transcript) ? el('button', { class: 'btn primary', type: 'button', disabled: !!(S.proc && S.proc.sessionId === s.id), onclick: () => runStep1UI(s) }, s.steps && s.steps.audio ? '① 書き起こす（この端末で）' : `① ${saveLabel()}`) : null,
    s.steps && s.steps.transcript ? el('button', { class: 'btn primary', type: 'button', disabled: !!S.proc, onclick: () => runStep2UI(s) }, s.minutes ? '② 議事録を作り直す' : '② 議事録作成') : null,
    s.transcript ? el('button', { class: 'btn', type: 'button', onclick: () => renameSpeakersUI(s) }, '話者名を変更') : null,
    el('button', { class: 'btn', type: 'button', id: 'btn-calendar', onclick: () => calendarUI(s) }, s.steps && s.steps.calendar && !s.calendarPending ? '📅 カレンダーに登録済み（登録し直す）' : '📅 カレンダー登録'),
    s.folderWebUrl ? el('a', { class: 'btn ghost', href: s.folderWebUrl, target: '_blank', rel: 'noopener noreferrer' }, 'OneDriveで開く') : null,
    // まだOneDriveに保存していない録音（この端末の中だけにある）は、ここから破棄できる
    !(s.steps && s.steps.audio) && s.where !== 'remote' && s.status !== 'recording' && s.status !== 'processing'
      ? el('button', { class: 'btn danger', type: 'button', disabled: !!S.proc, onclick: async () => { await discardPending(s); if (!(await getSession(s.id))) go('list'); } }, 'この録音を破棄') : null,
    el('button', { class: 'btn ghost', type: 'button', onclick: () => go('list') }, '一覧へ戻る'));
  appendAll(wrap, 
    el('section', { class: 'card' },
      el('h2', {}, s.title || '（無題）'),
      el('p', { class: 'muted' }, `${fmtDateTime(s.startedAt)}　${fmtTime(s.durationSec || 0)}　${statusLabel(s)}${s.confidential ? '　🔒機密' : ''}${s.deviceName ? `　録音：${s.deviceName}` : ''}`),
      s.error ? el('p', { class: 'warn small' }, s.error) : null,
      player,
      s.audioInfo && s.audioInfo.bytes ? el('p', { class: `small ${s.audioInfo.note ? 'warn' : 'muted'}`, id: 'audio-info' }, `OneDriveの録音データ：${s.audioFile || ''}${audioSizeNote(s)}`) : null,
      el('div', { class: 'row' }, el('label', { class: 'check' }, skip, '無音を飛ばす'), speed,
        el('button', { class: 'btn small ghost', type: 'button', onclick: () => jumpStar(1) }, '次の★へ'),
        el('button', { class: 'btn small ghost', type: 'button', onclick: () => jumpStar(-1) }, '前の★へ')),
      actions,
      relayReady(st)
        ? (s.calendarPending ? el('p', { class: 'muted small', id: 'cal-pending' }, `カレンダーへの登録は保留中です${s.calendarError ? `（${s.calendarError}）` : ''}。つながったときに自動で登録します。`) : null)
        : (s.steps && s.steps.calendar && !s.calendarPending ? null : calSetupHint())),
    el('div', { class: 'tabs' }, [['transcript', '書き起こし'], ['memos', 'メモ'], ['minutes', '議事録'], ['materials', '資料']].map(([id, label]) =>
      el('button', { type: 'button', class: `tab ${S.detailTab === id ? 'active' : ''}`, onclick: () => { S.detailTab = id; render(); } }, label))),
    el('div', { id: 'detail-body' }));
  queueMicrotask(renderDetailBody);
  return wrap;
}

function jumpStar(dir) {
  const a = $('#player');
  if (!a) return;
  const stars = currentDetailMemos().filter((m) => m.kind === 'star' && Number.isFinite(m.offset)).map((m) => m.offset).sort((x, y) => x - y);
  const now = a.currentTime;
  const next = dir > 0 ? stars.find((t) => t > now + 2) : stars.reverse().find((t) => t < now - 3);
  if (next == null) { toast('★はありません'); return; }
  seek(next);
}

function currentDetailMemos() {
  const s = S.detail;
  return memos.combine(S.myMemos, [S.otherMemos]).map((m) => ({ ...m, offset: tp.memoOffset(m, s.startedAt) }));
}

let lastHi = -1;
function highlightSegment(t) {
  if (S.detailTab !== 'transcript' || !S.detail || !S.detail.transcript) return;
  const segs = S.detail.transcript.segments;
  let idx = -1;
  for (let i = 0; i < segs.length; i++) { if (segs[i].start <= t + 0.5) idx = i; else break; }
  if (idx === lastHi) return;
  const prev = document.querySelector('.seg.playing');
  if (prev) prev.classList.remove('playing');
  const cur = document.querySelector(`.seg[data-i="${idx}"]`);
  if (cur) cur.classList.add('playing');
  lastHi = idx;
}

function renderDetailBody() {
  const box = $('#detail-body');
  const s = S.detail;
  if (!box || !s) return;
  clear(box);
  if (S.proc && S.proc.sessionId === s.id) {
    const p = S.proc.progress || {};
    box.appendChild(el('section', { class: 'card' }, el('p', {}, p.text || '処理中…'), progressBar(p.ratio)));
  }
  if (S.detailTab === 'transcript') box.appendChild(detailTranscript(s));
  else if (S.detailTab === 'memos') box.appendChild(detailMemos(s));
  else if (S.detailTab === 'minutes') box.appendChild(detailMinutes(s));
  else box.appendChild(detailMaterials(s));
}

function detailTranscript(s) {
  const card = el('section', { class: 'card' });
  if (!s.transcript || !s.transcript.segments) {
    card.appendChild(el('p', { class: 'muted' }, '書き起こしはまだありません。「① 保存・書き起こし」を実行してください。'));
    return card;
  }
  const segs = s.transcript.segments;
  const mm = currentDetailMemos();
  const edits = {};
  card.appendChild(el('div', { class: 'row between' },
    el('span', { class: 'muted small', id: 'tr-summary' }, `発言 ${segs.length}件${s.transcript.corrections ? `／用語の補正 ${s.transcript.corrections}件` : ''}${s.refineError ? '（用語補正は失敗）' : ''}${s.transcript.skippedSilenceSec >= 10 ? `／長い無音（計${fmtTime(s.transcript.skippedSilenceSec)}）は送らずに書き起こし` : ''}`),
    S.editTranscript
      ? el('div', { class: 'row' },
        el('button', { class: 'btn ghost small', type: 'button', onclick: () => { S.editTranscript = false; renderDetailBody(); } }, 'やめる'),
        el('button', {
          class: 'btn primary small', type: 'button',
          onclick: async () => {
            try {
              const r = await pipe.saveTranscriptEdits(s, edits);
              S.editTranscript = false;
              toast(`${r.changed}件の手直しを保存しました${r.learned ? `。単語帳に${r.learned}語を追加しました` : ''}`, 'ok', 6000);
              renderDetailBody();
            } catch (e) { toast(errorMessage(e), 'error'); }
          },
        }, '保存して学習'))
      : el('button', { class: 'btn small', type: 'button', onclick: () => { S.editTranscript = true; renderDetailBody(); } }, '手直しする')));
  const list = el('div', { class: 'segs' });
  segs.forEach((seg, i) => {
    const near = tp.memosNear(seg, mm, 12).filter((m) => !m._shown);
    near.forEach((m) => { m._shown = true; });
    const body = S.editTranscript
      ? el('textarea', { class: 'input seg-edit', rows: Math.min(6, Math.ceil(seg.text.length / 40) + 1), oninput: (e) => { edits[seg.id] = e.target.value; } }, seg.text)
      : el('span', { class: 'seg-text' }, seg.text);
    list.appendChild(el('div', { class: 'seg', dataset: { i: String(i) } },
      el('button', { class: 'time-tag', type: 'button', onclick: () => seek(seg.start) }, `[${fmtTime(seg.start)}]`),
      el('strong', { class: 'spk' }, `${seg.speaker}：`),
      body,
      seg.estimated ? el('span', { class: 'muted small', title: '時刻は推定です' }, '〜') : null,
      near.length ? el('div', { class: 'seg-memos' }, near.map((m) => el('div', { class: 'memo inline' }, el('span', { class: 'mono time' }, fmtTime(m.offset)), m.text))) : null));
  });
  card.appendChild(list);
  return card;
}

function detailMemos(s) {
  const card = el('section', { class: 'card' });
  const input = el('input', { class: 'input', placeholder: '再生中の位置にメモを追加' });
  const add = async () => {
    const text = input.value.trim();
    if (!text) return;
    const a = $('#player');
    await memos.addMemo(s, { text, offset: a ? Math.round(a.currentTime * 10) / 10 : null });
    S.myMemos = await memos.getMyMemos(s.id);
    input.value = '';
    renderDetailBody();
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) add(); });
  card.appendChild(el('div', { class: 'row nowrap' }, input, el('button', { class: 'btn primary', type: 'button', onclick: add }, '追加')));
  const list = currentDetailMemos();
  const mine = getSettings().deviceId;
  if (!list.length) card.appendChild(el('p', { class: 'muted' }, 'メモはありません。'));
  for (const m of list) {
    card.appendChild(el('div', { class: `memo ${m.kind === 'star' ? 'star' : ''}` },
      el('button', { class: 'time-tag', type: 'button', onclick: () => seek(m.offset || 0) }, Number.isFinite(m.offset) ? `[${fmtTime(Math.max(0, m.offset))}]` : '[--:--]'),
      el('span', { class: 'memo-text' }, m.text),
      el('span', { class: 'muted small' }, m.deviceName || ''),
      m.deviceId === mine ? el('button', {
        class: 'icon-btn', type: 'button', title: '削除',
        onclick: async () => { await memos.deleteMemo(s, m.id); S.myMemos = await memos.getMyMemos(s.id); renderDetailBody(); },
      }, '×') : null));
  }
  card.appendChild(el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', onclick: () => saveMemosUI(s) }, '📌 メモをOneDriveに保存')));
  return card;
}

function detailMinutes(s) {
  const card = el('section', { class: 'card' });
  if (!s.minutes || !s.minutes.markdown) {
    card.appendChild(el('p', { class: 'muted' }, '議事録はまだありません。'));
    if (s.steps && s.steps.transcript) card.appendChild(el('button', { class: 'btn primary', type: 'button', disabled: !!S.proc, onclick: () => runStep2UI(s) }, '② メモを組み込んで議事録作成'));
    return card;
  }
  if (S.editMinutes) {
    const ta = el('textarea', { class: 'input minutes-edit', rows: 24 }, s.minutes.markdown);
    appendAll(card, 
      el('p', { class: 'muted small' }, '直した内容から、用語と書き方のルールを学び、次回以降に反映します。'),
      ta,
      el('div', { class: 'row end' },
        el('button', { class: 'btn ghost', type: 'button', onclick: () => { S.editMinutes = false; renderDetailBody(); } }, 'やめる'),
        el('button', {
          class: 'btn primary', type: 'button',
          onclick: async () => {
            try {
              const r = await pipe.saveMinutesEdits(s, ta.value);
              S.editMinutes = false;
              toast(`議事録を保存しました${r.learnedTerms || r.learnedRules ? `（用語${r.learnedTerms}件・ルール${r.learnedRules}件を学習）` : ''}`, 'ok', 6000);
              renderDetailBody();
            } catch (e) { toast(errorMessage(e), 'error'); }
          },
        }, '保存して学習')));
    return card;
  }
  appendAll(card, 
    el('div', { class: 'row between' },
      el('span', { class: 'muted small' }, s.minutes.flagged || s.minutes.weak
        ? `⚠根拠未確認 ${s.minutes.flagged || 0}件、△内容要確認 ${s.minutes.weak || 0}件。[MM:SS]を押して発言を確かめてください。`
        : '[MM:SS]を押すと、根拠の発言を再生します。'),
      el('div', { class: 'row' },
        el('button', { class: 'btn small', type: 'button', onclick: () => copyText(s.minutes.markdown) }, 'コピー'),
        el('button', { class: 'btn small', type: 'button', onclick: () => { S.editMinutes = true; renderDetailBody(); } }, '手直しする'))),
    renderMarkdown(s.minutes.markdown, seek));
  return card;
}

/** OneDriveにサインインして、保存先フォルダを用意する（利用者の操作の直後に呼ぶこと） */
async function signInOneDrive() {
  let step = 'signin';
  try {
    await msLogin(getSettings().onedrive.clientId);
    S.status.ms = true;
    step = 'folder';
    await od.ensureFolder(rootPath());
    const me = await od.getMe().catch(() => ({}));
    S.msAccount = me.userPrincipalName || me.mail || me.displayName || '';
    toast(`OneDriveにサインインし、保存先フォルダ「${rootPath()}」を用意しました${S.msAccount ? `（${S.msAccount}）` : ''}`, 'ok', 8000);
    afterMsReady();
    render();
    return true;
  } catch (e) {
    toast(step === 'folder' ? `サインインはできましたが、保存先フォルダ「${rootPath()}」を作れませんでした：${errorMessage(e)}` : errorMessage(e), 'error', 15000);
    renderHeader();
    return false;
  }
}

// ---------------------------------------------------------------------------
// ほかの端末への設定の受け渡し（QRコード）。サーバーを通さず、画面からカメラへ直接渡す
// ---------------------------------------------------------------------------
function showSetupQr(includeKey) {
  const st = getSettings();
  if (!st.onedrive.clientId) { toast('先にこの端末で、OneDriveのアプリIDを設定してください。', 'warn'); return; }
  if (includeKey && !st.gemini.apiKey) toast('この端末にはGeminiのAPIキーが保存されていないため、キーは渡しません。', 'warn', 6000);
  let canvas;
  try { canvas = qrCanvas(`${new URL('./', document.baseURI).href}${SETUP_PREFIX}${encodeSetup(setupPayload(getSettings(), includeKey))}`, { scale: 5 }); } catch (e) { toast(errorMessage(e), 'error'); return; }
  canvas.className = 'qr';
  const keyIncluded = includeKey && !!st.gemini.apiKey;
  const dlg = el('dialog', { class: 'dialog' },
    el('h3', {}, 'ほかの端末を設定する'),
    el('ol', { class: 'small' },
      el('li', {}, 'スマホのカメラ（またはGoogleレンズ）で、このQRコードを読み取ります。'),
      el('li', {}, '表示されたリンクを開き、アプリの画面で「取り込む」を押します。'),
      el('li', {}, '続けて「OneDriveにサインイン」を押します。これで完了です。')),
    canvas,
    keyIncluded ? el('p', { class: 'warn small' }, 'このQRコードにはGeminiのAPIキーが含まれます。読み取ったらすぐ閉じ、ほかの人に見せたり、写真に撮って残したりしないでください。') : null,
    el('div', { class: 'row end' }, el('button', { class: 'btn primary', type: 'button', onclick: () => dlg.close() }, '閉じる')));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  dlg.showModal();
}

/** 起動時に #setup= で開かれた場合：内容を確かめてもらってから取り込む */
async function offerSetupImport(raw) {
  const p = parseSetup(raw);
  if (!p) { toast('設定のQRコードを読み取れませんでした。もう一度表示し直して読み取ってください。', 'error', 8000); return; }
  const st = getSettings();
  const tail = (v) => `…${String(v).slice(-4)}`;
  const overwrite = (st.onedrive.clientId && st.onedrive.clientId !== p.od) || (p.g && st.gemini.apiKey && st.gemini.apiKey !== p.g);
  const ok = await new Promise((resolve) => {
    const dlg = el('dialog', { class: 'dialog' },
      el('h3', {}, 'ほかの端末の設定を取り込みます'),
      el('ul', { class: 'small' },
        el('li', {}, `OneDrive：アプリID ${tail(p.od)}、保存先「${p.r || '会議録音アーカイブ'}」`),
        el('li', {}, p.g ? `Gemini：APIキー ${tail(p.g)}${p.p ? '（課金を有効にしたキー）' : ''}` : 'Gemini：キーは含まれていません（この端末で貼り付けます）'),
        el('li', {}, p.cu ? 'Googleカレンダー：自動登録（Apps Script）' : p.gc ? `Googleカレンダー：${p.ga || 'アカウント未指定'}` : 'Googleカレンダー：設定なし')),
      el('p', { class: 'warn small' }, 'ご自身の端末に表示したQRコードを読み取った場合だけ「取り込む」を押してください。人から送られてきたリンクの場合は「やめる」を押してください（会議の内容の送り先を書き換えられるおそれがあります）。'),
      overwrite ? el('p', { class: 'warn small strong' }, 'この端末の今の設定を上書きします。') : null,
      el('div', { class: 'row end' },
        el('button', { class: 'btn ghost', type: 'button', onclick: () => { dlg.close(); resolve(false); } }, 'やめる'),
        el('button', { class: 'btn primary', type: 'button', onclick: () => { dlg.close(); resolve(true); } }, '取り込む')));
    dlg.addEventListener('close', () => { dlg.remove(); resolve(false); });
    document.body.appendChild(dlg);
    dlg.showModal();
  });
  if (!ok) { toast('取り込みをやめました。', 'info'); return; }
  const patch = { onedrive: { clientId: p.od, rootPath: p.r || '会議録音アーカイブ' } };
  if (p.g) patch.gemini = { apiKey: p.g, paidConfirmed: !!p.p };
  if (p.gc) patch.google = { clientId: p.gc, account: p.ga || '' };
  if (p.cu) patch.google = { ...(patch.google || {}), relayUrl: p.cu, relayKey: p.ck, relayAt: Date.now() };
  await saveSettings(patch);
  renderHeader();
  render();
  // サインインの画面は、利用者が押した直後でないと開けないため、ボタンを押してもらう
  const dlg = el('dialog', { class: 'dialog' },
    el('h3', {}, '取り込みました'),
    el('p', { class: 'small' }, '最後に、この端末でOneDriveにサインインしてください。Microsoftの決まりで、サインインだけは端末ごとに1回必要です。'),
    p.cu ? el('p', { class: 'muted small' }, 'Googleカレンダーへの登録は、この端末からも自動で行われます（サインインは不要です）。') : p.gc ? el('p', { class: 'muted small' }, 'Googleカレンダーは、この端末で②（議事録作成）を実行するときに、必要なら確認の画面が出ます。') : null,
    el('div', { class: 'row end' },
      el('button', { class: 'btn ghost', type: 'button', onclick: () => dlg.close() }, 'あとで'),
      el('button', { class: 'btn primary', type: 'button', onclick: async () => { dlg.close(); await signInOneDrive(); } }, 'OneDriveにサインイン')));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  dlg.showModal();
}

/** 保存先フォルダの入力を、OneDriveの一番上からのパスにそろえる（「OneDrive/」や前後の「/」を取り除く） */
function normalizeRoot(v) {
  const p = String(v || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/^OneDrive\/+/i, '').replace(/\/{2,}/g, '/');
  return p || '会議録音アーカイブ';
}

/** サインインの状態と保存先フォルダを表示し、OneDriveで直接開けるようにする */
function renderOdStatus(box) {
  box.replaceChildren();
  if (!S.status.ms) {
    box.appendChild(el('p', { class: 'muted small' }, '未サインイン：保存先フォルダはまだ作られていません。'));
    return;
  }
  const line = el('p', { class: 'small' }, `サインイン中${S.msAccount ? `：${S.msAccount}` : ''}　保存先：OneDrive / ${rootPath()}`);
  const open = el('button', { class: 'btn', type: 'button', onclick: async () => {
    const w = window.open('', '_blank');
    try {
      const url = await od.webUrl(rootPath());
      if (!url) { if (w) w.close(); toast(`OneDriveに「${rootPath()}」が見つかりません。「保存して再サインイン」を押すと作り直します。`, 'warn', 8000); return; }
      if (w) w.location.href = url; else window.open(url, '_blank');
    } catch (e) { if (w) w.close(); toast(errorMessage(e), 'error'); }
  } }, '保存先をOneDriveで開く');
  box.append(line, el('div', { class: 'row' }, open));
}

/** サインインの戻り先URL。各サービスの登録画面と1文字でも違うとサインインできないため、コピーして貼れるようにする */
function redirectBox() {
  const uri = redirectUri();
  const box = el('div', { class: 'redirect-box' },
    el('p', { class: 'muted small' }, 'このアプリのサインイン戻り先（Microsoft Entraの「認証」→「シングルページ アプリケーション」と、Googleの「承認済みのリダイレクトURI」に、このとおり登録します）'),
    el('div', { class: 'row' },
      el('input', { class: 'input mono', value: uri, readonly: true, onfocus: (e) => e.target.select() }),
      el('button', { class: 'btn', type: 'button', onclick: () => copyText(uri) }, 'コピー')));
  if (!/^https:\/\//.test(uri) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(uri)) {
    box.appendChild(el('p', { class: 'warn small' }, 'このページは公開先（https://…github.io/…）から開かれていません。この状態ではサインインできません。GitHub PagesのURLから開き直してください。'));
  }
  return box;
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('コピーしました', 'ok', 1500); } catch {
    const ta = el('textarea', {}, text);
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('コピーしました', 'ok', 1500); } catch { toast('コピーできませんでした', 'error'); }
    ta.remove();
  }
}

function fmtMB(bytes) {
  return `${(Number(bytes || 0) / 1024 / 1024).toFixed(1)}MB`;
}

function detailMaterials(s) {
  const card = el('section', { class: 'card' });
  const input = el('input', {
    type: 'file', multiple: true, accept: '.pdf,.png,.jpg,.jpeg,.webp,.txt,.md,.csv',
    onchange: async (e) => {
      const files = Array.from(e.target.files || []);
      for (const f of files) {
        try { await pipe.addMaterial(s, f); } catch (err) { toast(errorMessage(err), 'error'); }
      }
      toast(`${files.length}件の資料を追加しました。②の実行時に読み込みます。`, 'ok');
      renderDetailBody();
    },
  });
  appendAll(card, el('p', { class: 'muted small' }, 'PDF・画像・テキストに対応しています。議事録の作成時に読み込み、専門用語は単語帳に自動で追加します。'), input);
  const box = el('div', { class: 'list' });
  card.appendChild(box);
  (async () => {
    const local = await getFiles(s.id);
    const names = new Set(local.map((f) => f.name));
    local.forEach((f) => box.appendChild(el('div', { class: 'list-item static' }, `📄 ${f.name}`, el('span', { class: 'muted small' }, `${fmtMB(f.size)}・${f.uploaded ? 'OneDrive保存済み' : '未送信'}`))));
    const totalBytes = local.reduce((a, f) => a + (f.size || 0), 0);
    if (totalBytes > 20 * 1024 * 1024) {
      card.insertBefore(el('p', { class: 'warn small' }, `資料の合計が${fmtMB(totalBytes)}です。PDF・画像は合計40MBまでAIに渡し、超えた分は省きます。ページ数の多いPDFは議事録1回の費用が増えるため、必要なページだけにすると確実です。`), box);
    }
    if (s.folderPath && S.status.ms) {
      const remote = await od.listChildren(od.joinPath(s.folderPath, '資料')).catch(() => []);
      remote.filter((r) => !names.has(r.name)).forEach((r) => box.appendChild(el('div', { class: 'list-item static' }, `📄 ${r.name}`, el('span', { class: 'muted small' }, 'OneDrive'))));
    }
    if (!box.childNodes.length) box.appendChild(el('p', { class: 'muted small' }, '資料はありません。'));
  })();
  return card;
}

async function renameSpeakersUI(s) {
  const names = [...new Set(s.transcript.segments.map((x) => x.speaker))];
  const r = await formDialog('話者名を変更', names.map((n) => ({ name: n, label: `${n} →`, value: n })));
  if (!r) return;
  try {
    await pipe.renameSpeakers(s, r);
    toast('話者名を変更しました（案件の話者として記憶しました）', 'ok');
    renderDetailBody();
  } catch (e) { toast(errorMessage(e), 'error'); }
}

async function calendarUI(s) {
  const st = getSettings();
  if (!st.google.clientId && !relayReady(st)) {
    const ev = pipe.calendarEvent(s, s.minutes && s.minutes.data);
    window.open(tp.calendarTemplateUrl(ev, st.google.account), '_blank', 'noopener');
    return;
  }
  try {
    if (!relayReady(st)) await googleInteractive();
    if (!s.folderPath) await pipe.ensureFolder(s);
    if (!s.folderWebUrl && s.folderPath) s.folderWebUrl = await od.webUrl(s.folderPath);
    const ok = await pipe.tryCalendar(s, s.minutes && s.minutes.data);
    toast(ok ? 'カレンダーに登録しました' : 'カレンダーに登録できませんでした', ok ? 'ok' : 'warn');
  } catch (e) { toast(errorMessage(e), 'error'); }
}

// ===========================================================================
// 単語帳・改善記録（REQ-7 / REQ-11）
// ===========================================================================
function viewVocab() {
  const wrap = el('div', { class: 'col' });
  const projects = vocab.projects();
  if (!projects.find((p) => p.id === S.vocabProject)) S.vocabProject = 'common';
  const p = vocab.projectById(S.vocabProject);
  const sel = el('select', { class: 'input', onchange: (e) => { S.vocabProject = e.target.value; render(); } },
    projects.map((x) => el('option', { value: x.id, selected: x.id === p.id }, `${x.name}（${x.terms.filter((t) => !t.deleted).length}語）`)));
  const wrong = el('input', { class: 'input', placeholder: '聞き間違い・読み（例：ふぉるてっく）' });
  const correct = el('input', { class: 'input', placeholder: '正しい表記（例：フォルテック）' });
  const cat = el('input', { class: 'input', placeholder: '分類（人名・組織名など）' });
  const addTerm = async () => {
    if (!correct.value.trim()) { toast('正しい表記を入力してください', 'warn'); return; }
    const added = await vocab.addTerms(p.id, [{ wrong: wrong.value, correct: correct.value, category: cat.value }], '手入力');
    toast(added.length ? '追加しました' : '既に登録されています', added.length ? 'ok' : 'info');
    render();
  };
  const terms = p.terms.filter((t) => !t.deleted).slice().reverse();
  wrap.appendChild(section('案件別の単語帳',
    el('div', { class: 'row nowrap' }, sel,
      el('button', { class: 'btn', type: 'button', onclick: async () => { const r = await formDialog('案件を追加', [{ name: 'name', label: '案件名', placeholder: '例：【案件C】基幹システム刷新' }]); if (r && r.name.trim()) { const np = await vocab.addProject(r.name); S.vocabProject = np.id; render(); } } }, '＋案件'),
      p.id !== 'common' ? el('button', { class: 'btn ghost', type: 'button', onclick: async () => { const r = await formDialog('案件名を変更', [{ name: 'name', label: '案件名', value: p.name }]); if (r && r.name.trim()) { await vocab.renameProject(p.id, r.name); render(); } } }, '名前変更') : null,
      p.id !== 'common' ? el('button', { class: 'btn ghost', type: 'button', onclick: async () => { if (await confirmDialog(`案件「${p.name}」を削除しますか？`, { ok: '削除', danger: true })) { await vocab.deleteProject(p.id); S.vocabProject = 'common'; render(); } } }, '削除') : null),
    el('p', { class: 'muted small' }, '「全案件共通」はすべての会議に、各案件の単語帳はその案件を選んだ会議に使います。2台の端末で自動的に共有されます。'),
    el('div', { class: 'row' }, wrong, correct, cat, el('button', { class: 'btn primary', type: 'button', onclick: addTerm }, '追加')),
    el('div', { class: 'table-wrap' }, el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, '正しい表記'), el('th', {}, '聞き間違い・読み'), el('th', {}, '分類'), el('th', {}, '追加元'), el('th', {}, ''))),
      el('tbody', {}, terms.length ? terms.map((t) => el('tr', {},
        el('td', {}, t.correct), el('td', {}, t.wrong || ''), el('td', {}, t.category || ''),
        el('td', {}, t.source === '手入力' ? '手入力' : chip(`自動：${t.source}`, 'muted')),
        el('td', {}, el('button', { class: 'icon-btn', type: 'button', title: '削除', onclick: async () => { await vocab.removeTerm(p.id, t.id); render(); } }, '×'))))
        : el('tr', {}, el('td', { colspan: '5', class: 'muted' }, 'まだ登録はありません。')))))));

  const speakers = vocab.speakersFor(p.id);
  wrap.appendChild(section('話者（名前・役割）',
    el('p', { class: 'muted small' }, '書き起こしで話者を推定するときのヒントに使います。「話者名を変更」で付けた名前は自動で登録されます。'),
    el('div', { class: 'list' }, speakers.length ? speakers.map((sp) => el('div', { class: 'list-item static' },
      el('span', {}, `${sp.name}${sp.role ? `（${sp.role}）` : ''}`),
      el('button', { class: 'btn small ghost', type: 'button', onclick: async () => { const r = await formDialog('役割を設定', [{ name: 'role', label: `${sp.name}の役割`, value: sp.role || '', placeholder: '例：進行役、先方担当者' }]); if (r) { await vocab.updateSpeaker(p.id, sp.id, { role: r.role.trim() }); render(); } } }, '役割'),
      el('button', { class: 'icon-btn', type: 'button', onclick: async () => { await vocab.updateSpeaker(p.id, sp.id, { deleted: true }); render(); } }, '×')))
      : el('p', { class: 'muted small' }, 'まだ登録はありません。')),
    el('button', { class: 'btn small', type: 'button', onclick: async () => { const r = await formDialog('話者を追加', [{ name: 'name', label: '名前' }, { name: 'role', label: '役割（任意）' }]); if (r && r.name.trim()) { await vocab.rememberSpeakers(p.id, [r.name], r.role.trim()); render(); } } }, '＋話者')));

  const rules = p.rules.filter((r) => !r.deleted);
  wrap.appendChild(section('議事録の書き方のルール',
    el('p', { class: 'muted small' }, '議事録の手直しから自動で学びます。手で追加することもできます。'),
    el('div', { class: 'list' }, rules.length ? rules.map((r) => el('div', { class: 'list-item static' }, el('span', {}, r.text),
      r.source !== '手入力' ? chip(`自動：${r.source}`, 'muted') : null,
      el('button', { class: 'icon-btn', type: 'button', onclick: async () => { await vocab.removeRule(p.id, r.id); render(); } }, '×')))
      : el('p', { class: 'muted small' }, 'まだルールはありません。')),
    el('button', { class: 'btn small', type: 'button', onclick: async () => { const r = await formDialog('ルールを追加', [{ name: 'text', label: 'ルール', placeholder: '例：先方の発言は「先方」と表記する' }]); if (r && r.text.trim()) { await vocab.addRules(p.id, [r.text]); render(); } } }, '＋ルール')));

  const usageBox = el('div');
  const logBox = el('div', { class: 'list' });
  wrap.appendChild(section('利用状況と改善の記録', usageBox, el('h3', {}, '改善の記録'), logBox));
  (async () => {
    const usage = await getUsage();
    const m = tp.monthlySummary(usage);
    const budget = Number(getSettings().budget.monthlyUsd) || 10;
    const ratio = Math.min(1, m.cost / budget);
    appendAll(usageBox, 
      el('p', {}, `今月のAI利用：${m.calls}回、音声${Math.round(m.audioSec / 60)}分、推定費用 約${m.cost.toFixed(2)}ドル（月の利用上限${budget}ドルの${Math.round(ratio * 100)}%）`),
      progressBar(ratio),
      el('p', { class: 'muted small' }, '推定費用は公開単価からの概算です。正確な金額はGoogle Cloudの請求画面で確認してください。'));
    const log = await getKaizen();
    if (!log.length) logBox.appendChild(el('p', { class: 'muted small' }, 'まだ記録はありません。'));
    log.slice(0, 50).forEach((x) => logBox.appendChild(el('div', { class: 'list-item static' }, el('span', { class: 'muted small mono' }, fmtDateTime(x.at)), el('span', {}, x.text))));
  })();
  return wrap;
}

// ===========================================================================
// 設定（REQ-8 / REQ-12）
// ===========================================================================
function viewSettings() {
  const st = getSettings();
  const ss = setupStatus(st);
  const wrap = el('div', { class: 'col' });
  const f = (label, input, help) => el('label', { class: 'field' }, el('span', {}, label), input, help ? el('small', { class: 'muted' }, help) : null);
  const inp = (value, attrs = {}) => el('input', { class: 'input', value: value ?? '', ...attrs });

  wrap.appendChild(section('初回設定の状況',
    el('ol', { class: 'steps' },
      el('li', { class: ss.onedrive && S.status.ms ? 'done' : '' }, 'OneDrive：アプリIDを入力してサインイン'),
      el('li', { class: ss.gemini ? 'done' : '' }, 'Gemini：課金を有効にしたプロジェクトのAPIキーを入力し、確認欄にチェック'),
      el('li', { class: ss.google ? 'done' : '' }, 'Googleカレンダー：自動登録を設定（任意。未設定でも、会議ごとの「カレンダー登録」で登録できます）')),
    redirectBox(),
    el('p', { class: 'muted small' }, '設定は端末ごとに保存されます。2台目の端末では、OneDriveにサインインすると単語帳と共通の設定が自動で取り込まれます（APIキーは各端末で入力）。')));

  // OneDrive
  const odClient = inp(st.onedrive.clientId, { placeholder: '00000000-0000-0000-0000-000000000000' });
  const odRoot = inp(st.onedrive.rootPath);
  const odStatus = el('div', { class: 'od-status' });
  wrap.appendChild(section('OneDrive',
    f('アプリID（クライアントID）', odClient, 'Microsoft Entra でこのアプリを登録したときの「アプリケーション（クライアント）ID」です（手順書2章）。'),
    f('保存先フォルダ', odRoot, 'OneDriveの一番上（「自分のファイル」）からのパス。サインインに成功した時点で作られ、中に「年月日_時分」のフォルダを作ります。'),
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', type: 'button', onclick: async () => {
        await saveSettings({ onedrive: { clientId: odClient.value.trim(), rootPath: normalizeRoot(odRoot.value) } });
        odRoot.value = rootPath();
        await signInOneDrive();
      } }, S.status.ms ? '保存して再サインイン' : '保存してサインイン'),
      el('button', { class: 'btn', type: 'button', onclick: async () => { await saveSettings({ onedrive: { clientId: odClient.value.trim(), rootPath: normalizeRoot(odRoot.value) } }); odRoot.value = rootPath(); toast('保存しました（OneDriveのフォルダは、「保存してサインイン」に成功した時点で作られます）', 'ok', 6000); renderHeader(); } }, '保存のみ'),
      S.status.ms ? el('button', { class: 'btn ghost', type: 'button', onclick: async () => { await msLogout(); S.status.ms = false; watcher.stop(); render(); } }, 'サインアウト') : null),
    odStatus));
  renderOdStatus(odStatus);

  // Gemini
  const key = inp(st.gemini.apiKey, { type: 'password', autocomplete: 'off', placeholder: 'AQ.…（AI Studioで作ったキー）' });
  const paid = el('input', { type: 'checkbox', checked: st.gemini.paidConfirmed });
  const tModel = inp(st.gemini.transcribeModel);
  const xModel = inp(st.gemini.textModel);
  const mModel = inp(st.gemini.minutesModel);
  const tier = el('select', { class: 'input', id: 'set-gemini-tier' },
    [['1', 'Tier 1（課金を設定した直後の段階）'], ['2', 'Tier 2 以上']].map(([v, label]) => el('option', { value: v, selected: String(st.gemini.tier || '1') === v }, label)));
  const usageLine = el('p', { class: 'small', id: 'gemini-usage' }, '今月の利用額を計算しています…');
  const capInput = inp(st.budget.monthlyUsd, { type: 'number', min: '1', step: '1', id: 'set-spend-cap' });
  (async () => {
    try {
      const m = tp.monthlySummary(await getUsage());
      const cap = Number(st.budget.monthlyUsd) || 0;
      usageLine.textContent = `今月のAI利用（この端末の記録）：推定 約${m.cost.toFixed(2)}ドル（音声${Math.round(m.audioSec / 60)}分・${m.calls}回。公開単価からの目安）${cap ? `。下の「月の利用上限」${cap}ドルの${Math.round((m.cost / cap) * 100)}%` : ''}`;
    } catch { usageLine.textContent = ''; }
  })();
  wrap.appendChild(section('Gemini（書き起こし・議事録）',
    f('APIキー', key, 'この端末にだけ保存されます。AI Studioで作ったキーは、最初からGemini APIだけに制限されています。月の上限（Spend）を設定し、自動チャージはオフにしてください（手順書3章）。'),
    el('label', { class: 'check strong' }, paid, 'このキーは、課金（Cloud Billing）を有効にしたプロジェクトのものです'),
    el('p', { class: 'muted small' }, '無料枠では、送った内容がGoogleの製品改善に使われ、人が読むこともあります。課金を有効にしたプロジェクトでは学習に使われません。確認するまで、このアプリはGeminiに何も送りません。'),
    el('p', { class: 'muted small' }, '確認のしかた：Google AI Studio の「Billing」画面で、このキーのプロジェクトが有料（Paid）になっていて、前払い残高が0ドルより多いこと。前払い残高は購入から12か月で失効し、0ドルになるとGoogle AI Proのクレジットも使えなくなります（手順書3章）。'),
    el('div', { class: 'usage-box' },
      usageLine,
      el('p', { class: 'muted small' }, 'AI Studioで設定した「月の利用上限」（Spend cap）に今月の利用額が達すると、前払いの残高やGoogle AI Proのクレジットが残っていても、Geminiは止まります（このアプリは、止まった理由と再開のボタンを「会議」の画面に出します）。目安は、会議1時間あたり0.3〜0.6ドルほどです。会議が多い月は、上限に余裕を持たせてください。正確な利用額と上限は、', el('a', { href: SPEND_URL, target: '_blank', rel: 'noopener' }, 'AI Studioの「Spend」の画面'), 'で確かめられます（月は米国太平洋時間で区切られます）。'),
      f('月の利用上限（ドル）', capInput, 'AI Studioの「Spend」で設定した額と同じにしてください。このアプリの推定利用額がその8割を超えたら、止まる前にお知らせします（この端末の記録からの目安です）。')),
    f('Geminiの利用段階（Tier）', tier, 'Geminiには、段階ごとに「1分あたりに送れる量」の上限があります。Tier 1では、書き起こしは1分あたり音声5分ぶんほどしか送れないため、1時間の会議の書き起こしに10〜13分ほどかかります（上限に合わせて、自動で待ちながら進めます。長い無音は送りません）。Tier 2では、その10倍ほど速くなります。今の段階は、Google AI Studioの「Billing」（課金）画面で確認できます。段階が分からなければ、Tier 1のままにしてください。'),
    el('details', {}, el('summary', {}, 'モデルの設定（通常は変更不要）'),
      f('書き起こし（話者分離）', tModel), f('用語補正・単語の抽出', xModel), f('議事録', mModel)),
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', type: 'button', onclick: async () => { await saveSettings({ gemini: { apiKey: key.value.trim(), paidConfirmed: paid.checked, tier: tier.value, transcribeModel: tModel.value.trim(), textModel: xModel.value.trim(), minutesModel: mModel.value.trim() }, budget: { monthlyUsd: Math.max(1, Number(capInput.value) || 10) } }); await kvSet('cap_warned', '').catch(() => {}); await pushShared().catch(() => {}); toast('保存しました', 'ok'); renderHeader(); } }, '保存'),
      el('button', { class: 'btn', type: 'button', onclick: async () => { try { const models = await testApiKey(key.value.trim()); const need = [tModel.value.trim(), xModel.value.trim(), mModel.value.trim()]; const missing = need.filter((m) => !models.includes(m)); toast(missing.length ? `キーは有効ですが、次のモデルが一覧にありません：${missing.join('、')}` : 'キーは有効です。必要なモデルも利用できます。', missing.length ? 'warn' : 'ok', 8000); } catch (e) { toast(errorMessage(e), 'error'); } } }, 'キーを確認'))));

  // Googleカレンダー
  // おすすめ：自動登録（利用者自身の Apps Script）。サインインが要らず、期限切れもなく、スマホで保存したときにも登録される
  const gAuto = el('input', { type: 'checkbox', id: 'set-gcal-auto', checked: st.google.autoCalendar });
  const gSum = el('input', { type: 'checkbox', id: 'set-gcal-summary', checked: st.privacy.calendarSummary });
  const relayUrl = inp(st.google.relayUrl, { id: 'set-relay-url', placeholder: 'https://script.google.com/macros/s/…/exec', autocomplete: 'off', spellcheck: 'false', inputmode: 'url' });
  const scriptBox = el('textarea', { class: 'input mono script-box', id: 'relay-script', readonly: true, rows: 8, spellcheck: 'false' });
  const scriptDetails = el('details', { class: 'sub' }, el('summary', {}, 'スクリプトの中身を見る'), scriptBox);
  if (RELAY_KEY_RE.test(st.google.relayKey || '')) scriptBox.value = relayScript(st.google.relayKey);
  // 合言葉（鍵）は最初の1回だけ作る。作り直すとスクリプトと合わなくなるため、あれば使い回す
  const ensureKey = async () => {
    if (!RELAY_KEY_RE.test(getSettings().google.relayKey || '')) { await saveSettings({ google: { relayKey: newRelayKey() } }); await pushShared().catch(() => {}); }
    return getSettings().google.relayKey; // ほかの端末で設定済みだった場合は、その合言葉に置き換わる
  };
  const copyScript = async () => {
    const text = relayScript(await ensureKey());
    scriptBox.value = text;
    try { await navigator.clipboard.writeText(text); toast('スクリプトをコピーしました。手順3で貼り付けます。', 'ok', 6000); }
    catch { scriptDetails.open = true; scriptBox.focus(); scriptBox.select(); toast('自動でコピーできませんでした。「スクリプトの中身を見る」の欄を全部選んで、コピーしてください。', 'warn', 9000); }
  };
  const saveRelay = async () => {
    const url = relayUrl.value.trim();
    if (!RELAY_URL_RE.test(url)) { toast('URLは「https://script.google.com/macros/s/…/exec」の形です。デプロイの画面に出た「ウェブアプリ」のURLを、そのままコピーして貼り付けてください。', 'error', 10000); return; }
    const k = await ensureKey();
    await saveSettings({ google: { relayUrl: url, relayAt: Date.now(), autoCalendar: gAuto.checked }, privacy: { calendarSummary: gSum.checked } });
    await pushShared().catch(() => {});
    try {
      const j = await relayCall('ping', {}, { url, key: k });
      S.status.google = true;
      toast(`つながりました。会議の予定は、カレンダー「${j.calendar || '既定'}」に自動で登録されます。`, 'ok', 9000);
      flushCalendarPending().catch(() => {});
    } catch (e) { toast(errorMessage(e), 'error', 12000); }
    render();
  };
  const relayOn = relayReady(st);
  const gClient = inp(st.google.clientId, { placeholder: '….apps.googleusercontent.com' });
  const gAcc = inp(st.google.account, { placeholder: '例：自分のGmailアドレス', type: 'email' });
  const link = (href, text) => el('a', { href, target: '_blank', rel: 'noopener' }, text);
  wrap.appendChild(withId('sec-gcal', section('Googleカレンダー',
    el('p', { class: `status-line ${relayOn ? (relayHealthy() ? 'ok' : 'warn') : ''}`, id: 'relay-state' }, relayOn ? (relayHealthy() ? '自動登録：設定済み（サインイン不要）' : '自動登録：設定済み・直近の登録に失敗（「保存してつながるか確認」で原因を表示します）') : '自動登録：未設定'),
    el('p', { class: 'small' }, '録音した会議を、Googleカレンダーに自動で登録します。最初に一度だけ、下の手順で「自動登録」を設定してください（5分ほど）。設定すると、サインインが切れることはなく、スマホで保存したときにも、その場で登録されます。ほかの端末には、OneDriveにサインインすると自動で引き継がれます。'),
    el('ol', { class: 'howto' },
      el('li', {}, '下の「スクリプトをコピー」を押します。', el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', id: 'btn-copy-relay', onclick: copyScript }, 'スクリプトをコピー'))),
      el('li', {}, link('https://script.new', '🔗 script.new'), ' を開きます（カレンダーを使うGoogleアカウントで開きます。新しいスクリプトの画面が開きます）。'),
      el('li', {}, '最初から書かれている内容をすべて消して、コピーした内容を貼り付け、💾（保存）を押します。上の「無題のプロジェクト」を押して、「AI会議補助 カレンダー登録」などの名前にしておくと、あとで分かりやすくなります。'),
      el('li', {}, '右上の「デプロイ」→「新しいデプロイ」を押し、「種類の選択」の横の⚙（歯車）→「ウェブアプリ」を選びます。次のとおりにして「デプロイ」を押します。',
        el('ul', {}, el('li', {}, '次のユーザーとして実行：自分'), el('li', {}, 'アクセスできるユーザー：全員'))),
      el('li', {}, '「アクセスを承認」→ 自分のアカウントを選びます。「このアプリはGoogleで確認されていません」と出たら、「詳細」→「（プロジェクト名）（安全ではないページ）に移動」を押し、カレンダーの項目にチェックを入れて（「すべて選択」があれば押して）「続行」または「許可」を押します。自分で作ったスクリプトなので、問題ありません。'),
      el('li', {}, '表示された「ウェブアプリ」のURL（https://script.google.com/macros/s/…/exec）をコピーして下の欄に貼り付け、「保存してつながるか確認」を押します。')),
    scriptDetails,
    f('ウェブアプリのURL', relayUrl),
    el('label', { class: 'check' }, gAuto, '録音した会議を自動で登録する'),
    el('label', { class: 'check' }, gSum, 'カレンダーに要約・決定事項・ToDoを書く（「機密」の会議は書きません）'),
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', type: 'button', id: 'btn-save-relay', onclick: saveRelay }, '保存してつながるか確認'),
      relayOn ? el('button', { class: 'btn ghost', type: 'button', onclick: async () => { if (!(await confirmDialog('自動登録をやめますか？（スクリプトは、Googleの側に残ります。不要なら、Apps Scriptの画面で削除してください）', { ok: 'やめる' }))) return; await saveSettings({ google: { relayUrl: '', relayAt: Date.now() } }); await pushShared().catch(() => {}); S.status.google = await googleTokenValid(); render(); } }, '自動登録をやめる') : null),
    el('p', { class: 'muted small' }, '「アクセスできるユーザー」を「全員」にしますが、合言葉（スクリプトの中のKEY）を知らない人は、何もできません。合言葉は、このアプリとスクリプトの中にだけあります。スクリプトは、このアプリが送った会議の予定を登録・更新することと、「予定から取り込む」のために前後の予定を読むことだけを行います。'),
    el('details', { class: 'sub legacy', open: !!st.google.clientId && !relayOn },
      el('summary', {}, '従来の方法（Googleにサインインして登録。約1時間でサインインが切れます）'),
      el('p', { class: 'muted small' }, '自動登録を設定した場合、こちらは使いません。会社のGoogle Workspaceで「全員」を選べない場合などに使います。'),
      f('OAuthクライアントID', gClient, '未設定で自動登録も使わない場合は、会議ごとに「カレンダー登録」で登録画面を開く方式になります。'),
      f('登録するアカウント', gAcc),
      el('div', { class: 'row' },
        el('button', { class: 'btn', type: 'button', onclick: async () => { await saveSettings({ google: { clientId: gClient.value.trim(), account: gAcc.value.trim(), autoCalendar: gAuto.checked }, privacy: { calendarSummary: gSum.checked } }); await pushShared(); if (gClient.value.trim()) { try { await googleLogin(gClient.value.trim(), gAcc.value.trim()); S.status.google = true; toast('Googleカレンダーを連携しました', 'ok'); } catch (e) { toast(errorMessage(e), 'error'); } } render(); } }, '保存して連携'),
        st.google.clientId ? el('button', { class: 'btn ghost', type: 'button', onclick: async () => { await googleLogout(); S.status.google = relayReady(); render(); } }, '連携を解除') : null)))));

  // サインインの自動更新
  const renew = el('input', { type: 'checkbox', id: 'set-auto-renew', checked: st.connection.autoRenew !== false });
  renew.addEventListener('change', async () => { await saveSettings({ connection: { autoRenew: renew.checked } }); toast('保存しました', 'ok'); if (renew.checked) keepConnections({ startup: true }); });
  wrap.appendChild(section('サインインの自動更新',
    el('label', { class: 'check' }, renew, 'OneDriveのサインインを、切れる前に自動でつなぎ直す'),
    el('p', { class: 'muted small' }, 'ブラウザだけで動くアプリは、サービス側の決まりで、OneDriveのサインインが約24時間で切れます。この設定を入れておくと、アプリを開いたときと、開いている間に、画面を出さずにつなぎ直します。端末によっては、アプリを開いた直後に画面が一瞬切り替わることがあります。ブラウザ側でMicrosoftからサインアウトした場合は、もう一度サインインが必要です。Googleカレンダーを従来の方法（約1時間で切れます）で使う場合も、同じようにつなぎ直します。自動登録なら、つなぎ直しは要りません。')));

  // ほかの端末（スマホなど）を設定する
  const withKey = el('input', { type: 'checkbox', checked: true });
  wrap.appendChild(section('ほかの端末（スマホなど）を設定する',
    el('p', { class: 'small' }, 'この端末の設定（OneDrive・Gemini・Googleカレンダー）を、QRコードでほかの端末に渡します。ほかの端末では、カメラで読み取って「取り込む」を押し、OneDriveにサインインするだけで使えます。'),
    el('label', { class: 'check' }, withKey, 'GeminiのAPIキーも渡す（外すと、ほかの端末でキーを貼り付けます）'),
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', type: 'button', onclick: () => showSetupQr(withKey.checked) }, 'QRコードを表示'))));

  // 録音・書き起こし・メモ
  const r = st.recording;
  const cb = (v) => el('input', { type: 'checkbox', checked: v });
  const hp = cb(r.highpass); const ns = cb(r.noiseSuppression); const agc = cb(r.autoGainControl); const ec = cb(r.echoCancellation); const hold = cb(r.holdToStop); const auto1 = cb(r.autoProcess !== false);
  auto1.id = 'set-auto-process';
  const bgOn = cb(st.sync.background !== false); bgOn.id = 'set-bg';
  const recTr = cb(st.sync.transcribeWhileRecording !== false); recTr.id = 'set-rec-transcribe';
  const dark = el('select', { class: 'input' },
    [['auto', '自動（スマホ・タブレットで録音するときだけ黒くする）'], ['on', 'いつも黒くする（PCでも）'], ['off', '黒くしない']].map(([v, label]) => el('option', { value: v, selected: (r.darkOnStart || 'auto') === v }, label)));
  const filler = el('select', { class: 'input' }, el('option', { value: 'standard', selected: st.transcript.fillerLevel === 'standard' }, '標準（えー・あのー等を除く）'), el('option', { value: 'none', selected: st.transcript.fillerLevel === 'none' }, 'そのまま（一字一句）'));
  const phrases = el('textarea', { class: 'input', rows: 4 }, (st.memo.phrases || []).join('\n'));
  const devName = inp(st.deviceName);
  const poll = inp(st.sync.pollSec, { type: 'number', min: '3', max: '60' });
  const autoMin = el('input', { type: 'checkbox', id: 'set-auto-minutes', checked: autoAllOn(st) });
  const skipSil = el('input', { type: 'checkbox', id: 'set-skip-silence', checked: st.transcript.skipSilence !== false });
  const audioFmt = el('select', { class: 'input', id: 'set-audio-format' },
    [['m4a', 'M4A（圧縮して小さくする。スマホやPCの標準のプレーヤーで再生できます）'], ['wav', 'WAV（圧縮しない。大きさは約5倍）']].map(([v, label]) => el('option', { value: v, selected: (st.recording.audioFormat || 'm4a') === v }, label)));
  const trSel = el('select', { class: 'input', id: 'set-transcribe' },
    [['auto', '自動（スマホ・タブレットは保存だけ。PCが書き起こす）'], ['yes', 'この端末で書き起こす'], ['no', 'この端末では書き起こさない（保存だけ）']].map(([v, label]) => el('option', { value: v, selected: (st.sync.transcribe || 'auto') === v }, label)));
  wrap.appendChild(section('録音・書き起こし・メモ',
    f('この端末の名前', devName, 'もう一方の端末に「○○で録音中」と表示されます。'),
    el('label', { class: 'check' }, hp, '低い雑音（空調・机の振動）を除く'),
    el('label', { class: 'check' }, ns, 'ブラウザの雑音抑制を使う'),
    el('label', { class: 'check' }, agc, '音量を自動で調整する'),
    el('label', { class: 'check' }, ec, 'エコー除去（スピーカーで会議音声を流しながら同じ端末で録る場合のみ）'),
    el('label', { class: 'check' }, hold, '録音の終了は長押しで行う（誤タップ防止）'),
    el('label', { class: 'check' }, auto1, `録音を終えたら、確認なしで保存し、書き起こし・議事録の作成・カレンダーの登録まで自動で進める（おすすめ。終えてから${autoDelaySec()}秒の間は「保存しない」を選べます。${holdText('short').replace('のため、自動では保存していません', '')}と、ほとんど無音の録音は、保存するか確かめます。外すと、毎回「保存して書き起こす」か「破棄」を選びます）`),
    f('録音を始めたときの画面', dark, '黒い画面では、2回タップで操作が出ます。録音が止まったときだけ、明るくして振動で知らせます。'),
    f('ケバ取り', filler),
    el('label', { class: 'check' }, skipSil, '2秒以上の無音は、Geminiに送らない（書き起こしが速く・安くなります。時刻は録音の時刻のまま。ごく小さな声が抜ける場合は外してください）'),
    f('定型句（1行に1つ）', phrases),
    f('OneDriveに保存する録音データの形式', audioFmt, 'M4Aは、1時間の録音で約20MB（WAVは約115MB）です。保存にかかる時間と通信量が減ります。端末によっては約40MBになります（16kHzのまま圧縮できない端末）。圧縮に対応していない端末や、圧縮後の確認に失敗したときは、自動でWAVで保存します。書き起こしは、圧縮する前の音声で行います（ほかの端末が書き起こす場合は、圧縮した音声を使います）。'),
    f('書き起こしを行う端末', trSel, 'スマホは保存だけにすると、画面をつけておく時間が短くなります。書き起こし・議事録・カレンダーの登録は、PCでこのアプリが開いていれば（最小化していても）自動で行われます。'),
    isTouchDevice() ? null : el('label', { class: 'check' }, bgOn, 'このPCは、画面が見えていなくても（最小化・ほかのアプリの裏でも）、ほかの端末が保存した会議を自動で処理する（おすすめ。アプリの画面を閉じると止まります）'),
    isTouchDevice() ? null : el('label', { class: 'check' }, recTr, 'このPCで録音している間も、前の会議の書き起こしを進める（回線が細く、Web会議の音声が途切れる場合は外してください）'),
    isTouchDevice() ? null : pcAutoStartHelp(),
    el('label', { class: 'check' }, autoMin, '書き起こしが終わったら、続けて議事録（②）の作成とカレンダーの登録まで自動で行う（おすすめ。外すと、②は自分で押します。自動で作った後にメモを書き足したときは「② 議事録を作り直す」で反映できます）'),
    f('2台の同期の間隔（秒）', poll),
    el('button', {
      class: 'btn primary', type: 'button',
      onclick: async () => {
        await saveSettings({
          deviceName: devName.value.trim() || st.deviceName,
          recording: { highpass: hp.checked, noiseSuppression: ns.checked, autoGainControl: agc.checked, echoCancellation: ec.checked, holdToStop: hold.checked, autoProcess: auto1.checked, darkOnStart: dark.value, audioFormat: audioFmt.value },
          transcript: { fillerLevel: filler.value, skipSilence: skipSil.checked },
          memo: { phrases: phrases.value.split('\n').map((x) => x.trim()).filter(Boolean) },
          sync: { pollSec: Math.max(3, Number(poll.value) || 5), transcribe: trSel.value, ...(isTouchDevice() ? {} : { background: bgOn.checked, transcribeWhileRecording: recTr.checked }) },
          minutes: { autoAll: autoMin.checked },
        });
        await pushShared();
        S.hbAt = 0;
        writeHeartbeat(true);
        renderHeader();
        toast('保存しました', 'ok');
      },
    }, '保存')));

  // 通信の確認（v3.0）：「Failed to fetch」など、通信の失敗の原因の見当をつける
  const netBox = el('div', { id: 'netcheck-box' });
  wrap.appendChild(section('通信の確認',
    el('p', { class: 'muted small' }, '書き起こしなどで「通信に失敗しました」（英語では「Failed to fetch」）と出るときに押してください。OneDrive・Gemini・カレンダーの自動登録に、この端末からつながるかを順に確かめます（会議の内容は送りません）。結果は「結果をコピー」で開発者に渡せます。'),
    el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', id: 'btn-netcheck', onclick: () => runNetCheck(netBox) }, '通信を確かめる')),
    netBox));

  // 機密保護・設定の書き出し（月の利用上限は、v2.9から「Gemini」の欄に移した）
  const ret = inp(st.privacy.localRetentionDays, { type: 'number', min: '0', max: '90' });
  wrap.appendChild(section('機密保護・設定の書き出し',
    f('端末内の録音データを残す日数', ret, 'OneDriveへの保存を確認した録音データは、この日数を過ぎると端末から削除します（0で自動削除しない）。'),
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', type: 'button', onclick: async () => { await saveSettings({ privacy: { localRetentionDays: Math.max(0, Number(ret.value) || 0) } }); await pushShared(); toast('保存しました', 'ok'); } }, '保存'),
      el('button', { class: 'btn', type: 'button', onclick: exportSettings }, '設定を書き出す'),
      el('label', { class: 'btn' }, '設定を読み込む', el('input', { type: 'file', accept: 'application/json', class: 'hidden', onchange: importSettings })),
      el('button', { class: 'btn danger', type: 'button', onclick: wipeLocal }, '端末内のデータを消去'))));

  wrap.appendChild(el('p', { class: 'muted small center' }, `端末ID：${st.deviceId}　／　AI会議補助 v${APP_VERSION.replace(/\.0$/, '')}`));
  return wrap;
}

/**
 * 通信の確認（設定画面）：OneDrive（サインイン・Graph・ファイルの読み込み2通り）・Gemini・カレンダーの自動登録に、
 * この端末からつながるかを順に確かめ、結果を表示する（会議の内容は送らない）
 */
async function runNetCheck(box) {
  const st = getSettings();
  const lines = [];
  const show = (done = false) => {
    clear(box);
    box.appendChild(el('ul', { class: 'netcheck small', id: 'netcheck-result' }, lines.map((t) => el('li', {}, t))));
    if (done) {
      const text = [`AI会議補助 v${APP_VERSION}　${new Date().toLocaleString('ja-JP')}`, `端末：${st.deviceName}（${navigator.userAgent}）`, ...lines].join('\n');
      box.appendChild(el('div', { class: 'row' }, el('button', { class: 'btn ghost', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(text); toast('結果をコピーしました', 'ok'); } catch { toast('コピーできませんでした。画面の文字を選んでコピーしてください', 'warn'); } } }, '結果をコピー')));
    }
  };
  const add = (ok, label, detail = '') => { lines.push(`${ok === true ? '✓' : ok === false ? '✗' : '－'} ${label}${detail ? `：${detail}` : ''}`); show(); };
  const btn = $('#btn-netcheck');
  if (btn) btn.disabled = true;
  try {
    add(navigator.onLine !== false, 'インターネット', navigator.onLine === false ? 'つながっていません' : 'つながっています');
    if (!st.onedrive.clientId) add(null, 'OneDrive', '未設定');
    else {
      let signed = false;
      try { await msGetToken(st.onedrive.clientId); signed = true; add(true, 'OneDriveのサインイン（login.microsoftonline.com）'); } catch (e) { add(false, 'OneDriveのサインイン（login.microsoftonline.com）', errorMessage(e)); }
      if (signed) {
        try { const me = await od.getMe(); add(true, 'OneDrive（graph.microsoft.com）', me.userPrincipalName || ''); } catch (e) { add(false, 'OneDrive（graph.microsoft.com）', errorMessage(e)); }
        try {
          let path = od.joinPath(rootPath(), '_app', 'settings.json');
          if (!(await od.getItem(path))) { path = od.joinPath(rootPath(), '_app', 'netcheck.json'); await od.ensureFolder(od.joinPath(rootPath(), '_app')); await od.uploadJson(path, { at: Date.now() }); }
          const d = await od.diagnoseRead(path);
          add(d.url.ok, `OneDriveのファイルの読み込み（ダウンロード用アドレス：${d.url.host || '不明'}）`, d.url.ok ? '' : d.url.reach ? `ブラウザが読み込みを止めました（${d.url.error}）` : d.url.reach === false ? `置き場所に接続できません（${d.url.error}）` : d.url.error);
          add(d.stream.ok, 'OneDriveのファイルの読み込み（Graphから直接）', d.stream.ok ? '' : d.stream.error);
          if (!d.url.ok && d.stream.ok) add(null, '判定', 'このブラウザでは、OneDriveのファイルを「Graphから直接」受け取る方法で読みます（自動で切り替わります）');
          else if (!d.url.ok && !d.stream.ok) add(false, '判定', 'OneDriveのファイルを読めません。この結果をコピーして、開発者にお知らせください');
        } catch (e) { add(false, 'OneDriveのファイルの読み込み', errorMessage(e)); }
      }
    }
    if (!setupStatus(st).gemini) add(null, 'Gemini', '未設定');
    else {
      try { const models = await testApiKey(st.gemini.apiKey); add(true, 'Gemini（generativelanguage.googleapis.com）', `使えるモデル ${models.length}件`); } catch (e) { add(false, 'Gemini（generativelanguage.googleapis.com）', errorMessage(e)); }
    }
    if (relayReady(st)) {
      try { await relayCall('ping'); add(true, 'カレンダーの自動登録（script.google.com）'); } catch (e) { add(false, 'カレンダーの自動登録（script.google.com）', errorMessage(e)); }
    } else add(null, 'カレンダーの自動登録', '未設定（任意）');
  } finally {
    if (btn) btn.disabled = false;
    show(true);
  }
}

/** PCを起動したら、このアプリが開いて自動で処理するようにする手順（設定画面。最初に1回） */
function pcAutoStartHelp() {
  const url = location.origin + location.pathname.replace(/[^/]*$/, '');
  return el('details', { class: 'sub', id: 'pc-autostart' },
    el('summary', {}, 'PCを起動したら、自動で処理が進むようにする（最初に1回・3分ほど）'),
    el('ol', { class: 'small' },
      el('li', {}, 'このアプリを「アプリとしてインストール」しておきます（Chromeの右上の︙ →「キャスト、保存、共有」→「ページをアプリとしてインストール」。インストール済みなら不要）。'),
      el('li', {}, 'Chromeのアドレス欄に about://apps と入れて開き、このアプリのアイコンを右クリックして、「ログイン時にアプリを開く」（英語の表示では「Start app when you sign in」）にチェックを入れます。'),
      el('li', {}, ['Chromeの設定の「パフォーマンス」（about://settings/performance）で、「常にアクティブにするサイト」の「追加」を押し、次のアドレスを追加します：', el('code', {}, url), '（メモリセーバーや省エネモードで、このアプリの画面が止められないようにするため）']),
      el('li', {}, 'Windowsの「設定」→「システム」→「電源」で、「電源に接続時に、次の時間が経過した後にデバイスをスリープ状態にする」を「なし」か長めにします（スリープ中は処理が止まり、起きると続きから進みます）。'),
      el('li', {}, 'あとは、アプリの画面を閉じずに、最小化しておくだけです。画面の上部に「自動処理 ✓」と出ていれば、ほかの端末が保存した会議を、このPCが自動で書き起こし、議事録とカレンダーの登録まで行います。')));
}

async function pushShared() {
  if (!S.status.ms) return;
  try {
    const p = od.joinPath(rootPath(), '_app', 'settings.json');
    // ほかの端末が、あとからカレンダーの自動登録を設定していたら、それを残す
    if (await mergeNewerRelay(await od.readJson(p).catch(() => null))) { S.status.google = S.status.google || relayReady(); renderHeader(); }
    await od.uploadJson(p, sharedPart());
  } catch { /* 次回 */ }
}

async function exportSettings() {
  const withKey = await confirmDialog('書き出すファイルにGeminiのAPIキーを含めますか？（含めた場合は、ファイルの扱いに注意してください）', { ok: '含める', cancel: '含めない' });
  const st = JSON.parse(JSON.stringify(getSettings()));
  delete st.deviceId; delete st.deviceName;
  if (!withKey) st.gemini.apiKey = '';
  const blob = new Blob([JSON.stringify({ app: 'mtgrec', version: 2, exportedAt: Date.now(), settings: st, vocab: vocab.getVocab() }, null, 1)], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `会議録音アプリ_設定_${new Date().toISOString().slice(0, 10)}.json` });
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

async function importSettings(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    const j = JSON.parse(await file.text());
    if (j.app !== 'mtgrec') throw new Error('このアプリの設定ファイルではありません');
    const s = j.settings || {};
    delete s.deviceId; delete s.deviceName;
    if (s.gemini && !s.gemini.apiKey) delete s.gemini.apiKey;
    await saveSettings(s);
    if (j.vocab) await vocab.mergeRemote(j.vocab);
    toast('設定を読み込みました', 'ok');
    render();
  } catch (err) { toast(`読み込めませんでした：${errorMessage(err)}`, 'error'); }
}

async function wipeLocal() {
  if (S.rec) { toast('録音中は消去できません', 'warn'); return; }
  if (!(await confirmDialog('この端末内の録音データ・会議・単語帳・設定・サインイン情報をすべて消去します。OneDriveに保存済みのデータは消えません。よろしいですか？', { ok: '消去する', danger: true }))) return;
  await wipeAll();
  try { localStorage.clear(); sessionStorage.clear(); } catch { /* 無視 */ }
  if ('caches' in window) { for (const k of await caches.keys()) await caches.delete(k); }
  toast('消去しました。再読み込みします。', 'ok');
  await sleep(800);
  location.reload();
}

boot().catch((e) => {
  console.error(e);
  const main = document.getElementById('main');
  if (main) main.textContent = `起動できませんでした：${errorMessage(e)}`;
});
