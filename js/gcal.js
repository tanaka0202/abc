// Googleカレンダー（REQ-9 / P-1）
// 登録のしかたは2つ。①おすすめ：利用者自身の Apps Script（ウェブアプリ）に任せる（サインイン不要・期限なし）。
// ②従来：ブラウザでGoogleにサインインして、カレンダーのAPIを直接呼ぶ（サインインは約1時間で切れる）
import { googleGetToken, googleEnsure } from './auth.js';
import { getSettings } from './settings.js';
import { AppError } from './util.js';
import { RELAY_URL_RE, RELAY_KEY_RE } from './gasrelay.js';

// 直近の自動登録が、設定の誤り（合言葉が違う・URLが違う・カレンダーがない）で失敗していないか（通信の途切れは数えない）
let relayOk = true;
export const relayHealthy = () => relayOk;

/** Apps Script による自動登録が設定済みか */
export function relayReady(st = getSettings()) {
  const g = st.google || {};
  return !!(g.relayUrl && g.relayKey && RELAY_URL_RE.test(g.relayUrl) && RELAY_KEY_RE.test(g.relayKey));
}

/**
 * Apps Script に頼む。action：'ping'（接続の確認）｜'upsert'（予定の登録・更新）｜'list'（前後の予定）
 * 本文は text/plain の JSON で送る（ブラウザの事前確認が要らない、単純な送り方）
 */
export async function relayCall(action, payload = {}, { url, key } = {}) {
  const g = getSettings().google;
  const u = url || g.relayUrl;
  const k = key || g.relayKey;
  let r;
  try {
    r = await fetch(u, { method: 'POST', body: JSON.stringify({ key: k, action, calendarId: g.calendarId || 'primary', ...payload }), redirect: 'follow' });
  } catch (e) {
    throw new AppError('Googleカレンダーの自動登録（Apps Script）に接続できませんでした。通信の状態と、ウェブアプリのURLを確認してください。公開のときに「アクセスできるユーザー」を「全員」にしたかも確認してください。', { cause: e });
  }
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) {
    relayOk = false;
    const err = new AppError(`Googleカレンダーの自動登録（Apps Script）から、正しい応答がありませんでした（${r.status}）。URLが「/exec」で終わっているか、「アクセスできるユーザー」が「全員」になっているかを確認してください。`);
    err.status = r.status;
    throw err;
  }
  if (!j.ok) {
    relayOk = false;
    const msg = j.error === 'key'
      ? '合言葉（鍵）が一致しません。設定画面の「スクリプトをコピー」で、もう一度コピーしてApps Scriptに貼り直し、デプロイし直してください。'
      : j.error === 'calendar' ? `登録先のカレンダー（${g.calendarId}）が見つかりません。` : `Googleカレンダーの自動登録でエラーが起きました（${j.error}）`;
    const err = new AppError(msg);
    err.code = j.error;
    throw err;
  }
  relayOk = true;
  return j;
}

const API = 'https://www.googleapis.com/calendar/v3';

async function call(method, path, body) {
  // 約1時間で切れるので、切れていたら画面を出さずにつなぎ直してから使う
  const g = getSettings().google;
  await googleEnsure(g.clientId, g.account).catch(() => false);
  const t = await googleGetToken();
  let r;
  try {
    r = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new AppError('Googleカレンダーに接続できませんでした（インターネットへの接続を確かめてください）。', { cause: e });
  }
  if (r.status === 204) return null;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new AppError(`Googleカレンダーの操作に失敗しました（${(j.error && j.error.message) || r.status}）`);
    err.status = r.status;
    throw err;
  }
  return j;
}

/** 会議IDから決まるイベントID（2台が同時に登録しても重複しない） */
export function eventIdFor(sessionId) {
  return ('mtg' + String(sessionId).toLowerCase().replace(/[^0-9a-v]/g, '')).slice(0, 60);
}

/** 予定を作成、既にあれば更新する */
export async function upsertEvent(sessionId, ev) {
  if (relayReady()) {
    const j = await relayCall('upsert', {
      event: { uid: String(sessionId), title: ev.title, description: ev.description || '', location: ev.url || '', start: new Date(ev.start).getTime(), end: new Date(ev.end).getTime() },
    });
    return { id: j.id, created: !!j.created };
  }
  const cal = encodeURIComponent(getSettings().google.calendarId || 'primary');
  const id = eventIdFor(sessionId);
  const body = {
    id,
    summary: ev.title,
    description: ev.description || '',
    location: ev.url || '',
    start: { dateTime: new Date(ev.start).toISOString() },
    end: { dateTime: new Date(ev.end).toISOString() },
    source: ev.url ? { title: 'OneDriveの保存フォルダ', url: ev.url } : undefined,
    reminders: { useDefault: false, overrides: [] },
    transparency: 'transparent',
  };
  try {
    return await call('POST', `/calendars/${cal}/events`, body);
  } catch (e) {
    if (e.status === 409) {
      const { id: _omit, ...patch } = body;
      return call('PATCH', `/calendars/${cal}/events/${id}`, patch);
    }
    throw e;
  }
}

/** 今の前後の予定（P-1：予定から会議名・参加者を取り込む） */
export async function eventsAround(date = new Date(), beforeMin = 120, afterMin = 120) {
  if (relayReady()) {
    const j = await relayCall('list', { from: date.getTime() - beforeMin * 60000, to: date.getTime() + afterMin * 60000 });
    return (j.items || []).map((e) => ({ id: e.id, title: e.title || '（無題）', start: e.start, end: e.end, attendees: e.attendees || [], description: e.description || '' }));
  }
  const cal = encodeURIComponent(getSettings().google.calendarId || 'primary');
  const p = new URLSearchParams({
    timeMin: new Date(date.getTime() - beforeMin * 60000).toISOString(),
    timeMax: new Date(date.getTime() + afterMin * 60000).toISOString(),
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: '20',
  });
  const j = await call('GET', `/calendars/${cal}/events?${p}`);
  return (j.items || [])
    .filter((e) => e.start && e.start.dateTime && !String(e.id).startsWith('mtg'))
    .map((e) => ({
      id: e.id,
      title: e.summary || '（無題）',
      start: Date.parse(e.start.dateTime),
      end: Date.parse(e.end && e.end.dateTime),
      attendees: (e.attendees || []).filter((a) => !a.self && !a.resource).map((a) => a.displayName || a.email.split('@')[0]),
      description: e.description || '',
    }));
}
