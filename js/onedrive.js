// OneDrive（Microsoft Graph）。個人用OneDriveの指定フォルダに読み書きする。
import { msGetToken } from './auth.js';
import { getSettings } from './settings.js';
import { AppError, sleep, isMobile } from './util.js';

const GRAPH = 'https://graph.microsoft.com/v1.0/me/drive';
// ファイルの中身をGraphから直接受け取る方法（contentStream。2026年12月時点ではベータ版。個人用OneDriveにも対応）
const GRAPH_BETA = 'https://graph.microsoft.com/beta/me/drive';
const SMALL_LIMIT = 4 * 1024 * 1024;
// 分割アップロードの1回分（320KiBの倍数である必要がある）。PCは10MiBにして往復の回数を減らす。スマホは、回線が切れたときのやり直しが小さく済むよう5MiB
const chunkSize = () => 320 * 1024 * (isMobile() ? 16 : 32);

const encPath = (p) => String(p).split('/').filter(Boolean).map(encodeURIComponent).join('/');
export const joinPath = (...parts) => parts.flatMap((p) => String(p || '').split('/')).filter(Boolean).join('/');

async function token() { return msGetToken(getSettings().onedrive.clientId); }

async function graph(method, url, { body, headers = {}, raw = false, allow404 = false } = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const t = await token();
    let r;
    try {
      r = await fetch(url.startsWith('http') ? url : `${GRAPH}${url}`, {
        method,
        headers: { Authorization: `Bearer ${t}`, ...headers },
        body,
      });
    } catch (e) {
      if (attempt < 4) { await sleep(1000 * 2 ** attempt); continue; }
      throw new AppError('OneDriveに接続できませんでした（ネットワークを確認してください）。', { cause: e });
    }
    if (r.status === 404 && allow404) return null;
    if (r.status === 429 || r.status === 503 || r.status === 502 || r.status === 504) {
      const ra = Number(r.headers.get('Retry-After')) || 2 ** attempt;
      await sleep(Math.min(30, ra) * 1000);
      continue;
    }
    if (r.status === 401 && attempt === 0) continue; // トークン更新の行き違い
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      const msg = (j.error && (j.error.message || j.error.code)) || r.status;
      const err = new AppError(`OneDriveの操作に失敗しました（${msg}）`);
      err.status = r.status;
      throw err;
    }
    if (raw) return r;
    if (r.status === 204) return null;
    return r.json();
  }
  throw new AppError('OneDriveが混み合っています。しばらくしてから再試行してください。');
}

export async function getItem(path) {
  return graph('GET', `/root:/${encPath(path)}`, { allow404: true });
}

export async function getMe() {
  const t = await token();
  let r;
  try { r = await fetch('https://graph.microsoft.com/v1.0/me', { headers: { Authorization: `Bearer ${t}` } }); } catch (e) {
    throw new AppError('OneDrive（Microsoft Graph）に接続できませんでした（インターネットへの接続を確かめてください）。', { cause: e });
  }
  if (!r.ok) throw new AppError('OneDriveのアカウント情報を取得できませんでした。');
  return r.json();
}

// あることを確かめたフォルダは10分間覚えておき、同じ問い合わせを繰り返さない（保存のたびに親フォルダを1段ずつ確かめ直さない）
const knownFolders = new Map(); // path → { item, at }
const FOLDER_TTL = 10 * 60 * 1000;

/** フォルダがなければ親から順に作る */
export async function ensureFolder(path) {
  const parts = String(path).split('/').filter(Boolean);
  const full = parts.join('/');
  const hit = knownFolders.get(full);
  if (hit && Date.now() - hit.at < FOLDER_TTL) return hit.item;
  let cur = '';
  for (const name of parts) {
    const next = cur ? `${cur}/${name}` : name;
    const item = await getItem(next);
    if (!item) {
      const parentUrl = cur ? `/root:/${encPath(cur)}:/children` : '/root/children';
      try {
        await graph('POST', parentUrl, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
        });
      } catch (e) {
        if (e.status !== 409) throw e; // 同時に作られた場合は問題なし
      }
    } else if (!item.folder) {
      throw new AppError(`「${next}」はフォルダではありません。`);
    }
    cur = next;
  }
  const item = await getItem(cur);
  if (item) knownFolders.set(full, { item, at: Date.now() });
  return item;
}

/** 同名フォルダがあれば _2, _3 … を付けて新しいフォルダを作る */
export async function createUniqueFolder(parent, name) {
  await ensureFolder(parent);
  for (let i = 1; i < 50; i++) {
    const n = i === 1 ? name : `${name}_${i}`;
    // 先に有無を問い合わせず、そのまま作る（同名があれば「重複」で返るので、次の名前を試す）。作成の応答からURLも受け取る
    try {
      const item = await graph('POST', `/root:/${encPath(parent)}:/children`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: n, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
      });
      return { name: n, path: joinPath(parent, n), webUrl: (item && item.webUrl) || '' };
    } catch (e) {
      if (e.status !== 409) throw e;
    }
  }
  throw new AppError('保存先フォルダを作れませんでした。');
}

/** 文字列やBlobを保存（4MB以上は分割アップロード） */
export async function upload(path, data, contentType = 'application/octet-stream', onProgress) {
  const blob = data instanceof Blob ? data : new Blob([data], { type: contentType });
  if (blob.size < SMALL_LIMIT) {
    return graph('PUT', `/root:/${encPath(path)}:/content`, { headers: { 'Content-Type': contentType }, body: blob });
  }
  return uploadLarge(path, blob, onProgress);
}

export const uploadText = (path, text, type = 'text/plain;charset=utf-8') => upload(path, text, type);
export const uploadJson = (path, obj) => upload(path, JSON.stringify(obj, null, 1), 'application/json');

/**
 * 読んだ時点から誰も書き換えていない場合だけ保存する（If-Match）。書き換えられていたら false。
 * 複数の端末が同じ会議を同時に処理し始めないよう、「この端末が処理する」という印を付けるのに使う。
 */
export async function uploadJsonIfMatch(path, obj, eTag) {
  try {
    await graph('PUT', `/root:/${encPath(path)}:/content`, {
      headers: { 'Content-Type': 'application/json', 'If-Match': eTag },
      body: new Blob([JSON.stringify(obj, null, 1)], { type: 'application/json' }),
    });
    return true;
  } catch (e) {
    if (e.status === 412 || e.status === 409) return false;
    throw e;
  }
}

async function uploadLarge(path, blob, onProgress) {
  const sess = await graph('POST', `/root:/${encPath(path)}:/createUploadSession`, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }),
  });
  const url = sess.uploadUrl;
  const CHUNK = chunkSize();
  let offset = 0;
  let result = null;
  while (offset < blob.size) {
    const end = Math.min(offset + CHUNK, blob.size);
    let ok = false;
    for (let attempt = 0; attempt < 6 && !ok; attempt++) {
      try {
        // 分割アップロード先のURLは認証済みなので、Authorizationヘッダは付けない
        const r = await fetch(url, {
          method: 'PUT',
          headers: { 'Content-Range': `bytes ${offset}-${end - 1}/${blob.size}` },
          body: blob.slice(offset, end),
        });
        if (r.status === 200 || r.status === 201) { result = await r.json(); ok = true; break; }
        if (r.status === 202) {
          const j = await r.json().catch(() => ({}));
          const next = j.nextExpectedRanges && j.nextExpectedRanges[0];
          if (next) { const n = Number(String(next).split('-')[0]); if (Number.isFinite(n) && n > offset) { offset = n; ok = true; continue; } }
          offset = end; ok = true; continue;
        }
        if (r.status === 416) { // 既に受け取り済みの範囲
          const st = await fetch(url).then((x) => x.json()).catch(() => null);
          const next = st && st.nextExpectedRanges && st.nextExpectedRanges[0];
          if (next) { offset = Number(String(next).split('-')[0]); ok = true; continue; }
        }
        if (r.status === 404) throw new AppError('アップロードの有効期限が切れました。再試行してください。');
      } catch (e) {
        if (e instanceof AppError) throw e;
      }
      await sleep(1000 * 2 ** attempt);
    }
    if (!ok) throw new AppError('音声のアップロードに失敗しました（ネットワークを確認して再試行してください）。');
    if (result) break;
    if (onProgress) onProgress(offset / blob.size);
  }
  if (onProgress) onProgress(1);
  return result;
}

// ---------------------------------------------------------------------------
// ファイルの中身の読み込み（v3.0で強化）
// ふだんは「ダウンロード用アドレス」（@microsoft.graph.downloadUrl。認証済みの一時的なアドレス）から読む。
// 通信が途切れた場合は、新しいアドレスで2回まで読み直す。それでも読めない場合（ブラウザが読み込みを止めた・
// ファイルの置き場所に届かない）は、Graphから直接受け取る方法（contentStream）で読む。
// 直接受け取る方法で読めたブラウザは、次から先にそちらを使う。どちらでも読めなければ、原因の見当をつけて知らせる。
// ---------------------------------------------------------------------------
const STREAM_KEY = 'od_content_stream';
let streamFirst = (() => { try { return localStorage.getItem(STREAM_KEY) === '1'; } catch { return false; } })();
const isNetErr = (e) => !!e && (e.name === 'TypeError' || e.code === 'net');
const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
const nameOf = (p) => String(p).split('/').pop();

/** ダウンロード用アドレスから読む。ファイルがなければ null。通信の失敗は code:'net' の誤りで返す */
async function viaDownloadUrl(path, item) {
  let lastErr = null;
  let lastHost = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const it = attempt === 0 && item ? item : await getItem(path);
    if (!it || it.folder) return null;
    const url = it['@microsoft.graph.downloadUrl'];
    if (!url) return null;
    lastHost = hostOf(url);
    let r;
    try {
      r = await fetch(url);
    } catch (e) {
      lastErr = e;
      await sleep(700 * 2 ** attempt);
      continue;
    }
    if (!r.ok) {
      const err = new AppError(`OneDriveから「${nameOf(path)}」を読み込めませんでした（${r.status}）`);
      err.status = r.status;
      throw err;
    }
    return { r, item: it, url };
  }
  const err = new AppError(`OneDriveから「${nameOf(path)}」を読み込めませんでした（通信の失敗）`, { cause: lastErr });
  err.code = 'net';
  err.host = lastHost;
  throw err;
}

/** Graphから直接受け取る（contentStream） */
async function viaStream(path) {
  const r = await graph('GET', `${GRAPH_BETA}/root:/${encPath(path)}:/contentStream`, { raw: true, allow404: true });
  return r ? { r } : null;
}

/** 中身を読む：どちらの方法で読んだかも返す（how：'url'｜'stream'） */
async function fetchContent(path, item = null) {
  const order = streamFirst ? ['stream', 'url'] : ['url', 'stream'];
  const errs = {};
  for (const how of order) {
    try {
      if (how === 'url') {
        const res = await viaDownloadUrl(path, item);
        if (!res) return null;
        return { ...res, how };
      }
      const res = await viaStream(path);
      if (!res) return null;
      if (!streamFirst) {
        streamFirst = true;
        try { localStorage.setItem(STREAM_KEY, '1'); } catch { /* 無視 */ }
        noteNet(`OneDriveのダウンロード用アドレス（${(errs.url && errs.url.host) || '不明'}）から読めなかったため、Graphから直接受け取る方法に切り替えました`);
      }
      return { ...res, item, how };
    } catch (e) {
      // 通信以外の誤り（ファイルの読み込みの失敗の応答など）は、ダウンロード用アドレスの方法なら、そのまま知らせる
      if (how === 'url' && !isNetErr(e)) throw e;
      errs[how] = e;
    }
  }
  throw await explainReadFailure(path, errs);
}

/** 読めなかった原因の見当をつけて、分かりやすく知らせる */
async function explainReadFailure(path, errs) {
  const name = nameOf(path);
  const host = (errs.url && errs.url.host) || '';
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const e = new AppError(`インターネットに接続されていないため、OneDriveから「${name}」を読み込めませんでした。接続を確かめてから、もう一度お試しください。`);
    e.code = 'net';
    return e;
  }
  // ファイルの置き場所に「届く」か（ブラウザの読み込みの許可を問わない送り方で確かめる）：届くなら、ブラウザが読み込みを止めた
  let reach = null;
  if (host) {
    try { await fetch(`https://${host}/`, { method: 'HEAD', mode: 'no-cors', cache: 'no-store' }); reach = true; } catch { reach = false; }
  }
  const detail = `（ファイルの置き場所：${host || '不明'}。Graphからの直接の受け取り：${errs.stream ? errorText(errs.stream) : '未実行'}）`;
  const msg = reach
    ? `OneDriveから「${name}」を読み込めませんでした。OneDriveには届いていますが、ブラウザが読み込みを止めました（OneDriveの側の仕組みの変更で、ブラウザのアプリからの読み込みが許可されていない可能性があります）。設定の「通信の確認」の結果を、開発者にお知らせください${detail}`
    : `OneDriveのファイルの置き場所に接続できませんでした（「${name}」の読み込み）。会社や施設のネットワーク、セキュリティソフト、広告ブロックなどのブラウザの拡張機能が、通信を止めていないかを確かめてください${detail}`;
  noteNet(msg);
  const e = new AppError(msg);
  e.code = 'net';
  e.host = host;
  return e;
}

function errorText(e) { return (e && (e.message || String(e))) || ''; }

/** 通信の問題を、改善の記録に残す（あとで「改善の記録」から確かめられるように） */
function noteNet(text) {
  import('./usage.js').then((m) => m.logKaizen('network', text)).catch(() => {});
}

/** ファイルの内容を取得する（v3.0：読み直しと、Graphから直接受け取る方法を含む） */
export async function download(path, as = 'text') {
  const item = await getItem(path);
  if (!item || item.folder) return null;
  const res = await fetchContent(path, item);
  if (!res) return null;
  const body = as === 'blob' ? await res.r.blob() : as === 'json' ? await res.r.json() : await res.r.text();
  return { body, eTag: item.eTag, item, how: res.how };
}

/** すでに取得したファイルの情報（item）から中身を読む（変更の有無を見てから読む場合） */
export async function readItemContent(path, item, as = 'json') {
  const res = await fetchContent(path, item);
  if (!res) return null;
  return as === 'blob' ? res.r.blob() : as === 'json' ? res.r.json() : res.r.text();
}

/**
 * 通信の確認（設定画面の「通信の確認」）：OneDriveのファイルを、ダウンロード用アドレスと、Graphからの直接の受け取りの両方で読んでみる。
 * 戻り値：{ graph, url: { ok, host, reach, error }, stream: { ok, error } }
 */
export async function diagnoseRead(path) {
  const out = { graph: false, url: { ok: false, host: '', reach: null, error: '' }, stream: { ok: false, error: '' } };
  let item = null;
  try { item = await getItem(path); out.graph = !!item; } catch (e) { out.graphError = errorText(e); return out; }
  if (!item) return out;
  const url = item['@microsoft.graph.downloadUrl'];
  out.url.host = hostOf(url);
  try { const r = await fetch(url, { cache: 'no-store' }); out.url.ok = r.ok; if (!r.ok) out.url.error = `応答 ${r.status}`; } catch (e) {
    out.url.error = errorText(e);
    try { await fetch(`https://${out.url.host}/`, { method: 'HEAD', mode: 'no-cors', cache: 'no-store' }); out.url.reach = true; } catch { out.url.reach = false; }
  }
  try { const res = await viaStream(path); out.stream.ok = !!res && res.r.ok; } catch (e) { out.stream.error = errorText(e); }
  return out;
}

export async function readJson(path) {
  try {
    const res = await download(path, 'json');
    return res ? res.body : null;
  } catch (e) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }
}

export async function readText(path) {
  const res = await download(path, 'text');
  return res ? res.body : null;
}

/** ファイル・フォルダを削除する（OneDriveのごみ箱に移る）。なければ何もしない */
export async function remove(path) {
  const full = String(path).split('/').filter(Boolean).join('/');
  for (const k of [...knownFolders.keys()]) if (k === full || k.startsWith(`${full}/`)) knownFolders.delete(k);
  await graph('DELETE', `/root:/${encPath(path)}`, { allow404: true });
}

export async function listChildren(path) {
  const out = [];
  let url = `/root:/${encPath(path)}:/children?$top=200&$select=id,name,folder,file,size,webUrl,lastModifiedDateTime,eTag`;
  while (url) {
    const j = await graph('GET', url, { allow404: true });
    if (!j) break;
    out.push(...(j.value || []));
    url = j['@odata.nextLink'] || null;
  }
  return out;
}

export async function search(path, q) {
  const safe = String(q).replace(/'/g, "''");
  const j = await graph('GET', `/root:/${encPath(path)}:/search(q='${encodeURIComponent(safe)}')?$top=100`, { allow404: true });
  return (j && j.value) || [];
}

/** 一時的な再生用URL（約1時間有効） */
export async function downloadUrl(path) {
  const item = await getItem(path);
  return item ? item['@microsoft.graph.downloadUrl'] || null : null;
}

export async function webUrl(path) {
  const item = await getItem(path);
  return item ? item.webUrl : null;
}
