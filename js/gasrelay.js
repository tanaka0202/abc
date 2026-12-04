// Googleカレンダーへの自動登録を、利用者自身の Google Apps Script（ウェブアプリ）に任せる方式。
// Apps Script は利用者のGoogleアカウントの権限で動き続けるため、ブラウザのサインイン（約1時間で切れる）が要らない。
// スマホで保存した瞬間にも、PCが閉じていても、予定を登録できる。
// アプリとApps Scriptの間は「合言葉（鍵）」で確かめる。鍵はこの端末で作り、スクリプトに書き込んで貼ってもらう。

export const RELAY_VERSION = 1;
// 個人のGoogleアカウントは …/macros/s/…/exec、会社のGoogle Workspaceは …/a/macros/（ドメイン）/s/…/exec の形
export const RELAY_URL_RE = /^https:\/\/script\.google\.com\/(?:a\/macros\/[A-Za-z0-9.-]{1,100}|macros)\/s\/[A-Za-z0-9_-]{10,200}\/exec$/;
export const RELAY_KEY_RE = /^[A-Za-z0-9_-]{24,80}$/;

/** 新しい合言葉（鍵）を作る（推測されない32文字） */
export function newRelayKey() {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => abc[b % abc.length]).join('');
}

/** 貼り付けてもらうスクリプト（鍵を書き込んだもの） */
export function relayScript(key) {
  return `// AI会議補助：Googleカレンダーへの自動登録（v${RELAY_VERSION}）
// この内容を、Google Apps Script のエディタにそのまま貼り付けて保存し、「ウェブアプリ」として公開します。
// 下の KEY は、アプリとこのスクリプトだけが知る合言葉です。ほかの人に見せないでください。
const KEY = '${key}';

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    if (req.key !== KEY) return out_({ ok: false, error: 'key' });
    const cal = (!req.calendarId || req.calendarId === 'primary') ? CalendarApp.getDefaultCalendar() : CalendarApp.getCalendarById(req.calendarId);
    if (!cal) return out_({ ok: false, error: 'calendar' });
    if (req.action === 'ping') return out_({ ok: true, version: ${RELAY_VERSION}, calendar: cal.getName() });
    if (req.action === 'upsert') return out_(upsert_(cal, req.event));
    if (req.action === 'list') return out_(list_(cal, req));
    return out_({ ok: false, error: 'action' });
  } catch (err) {
    return out_({ ok: false, error: String(err) });
  }
}

// 会議の予定を登録する。同じ会議の予定がすでにあれば、内容を更新する（会議ごとの番号を目印にする）
function upsert_(cal, ev) {
  const start = new Date(ev.start);
  const end = new Date(Math.max(ev.end, ev.start + 60000));
  let found = null;
  const near = cal.getEvents(new Date(start.getTime() - 2 * 86400000), new Date(end.getTime() + 2 * 86400000));
  for (let i = 0; i < near.length; i++) {
    if (near[i].getTag('mtgrec') === ev.uid) { found = near[i]; break; }
  }
  const created = !found;
  if (created) {
    found = cal.createEvent(ev.title, start, end, { description: ev.description || '', location: ev.location || '' });
    found.setTag('mtgrec', ev.uid);
    found.removeAllReminders();
  } else {
    found.setTitle(ev.title);
    found.setTime(start, end);
    found.setDescription(ev.description || '');
    found.setLocation(ev.location || '');
  }
  return { ok: true, id: found.getId(), created: created };
}

// 今の前後の予定（会議名・参加者の取り込み用）。このアプリが登録した予定は除く
function list_(cal, req) {
  const items = cal.getEvents(new Date(req.from), new Date(req.to))
    .filter(function (x) { return !x.getTag('mtgrec') && !x.isAllDayEvent(); })
    .slice(0, 20)
    .map(function (x) {
      return {
        id: x.getId(),
        title: x.getTitle() || '（無題）',
        start: x.getStartTime().getTime(),
        end: x.getEndTime().getTime(),
        attendees: x.getGuestList().map(function (g) { return g.getName() || String(g.getEmail()).split('@')[0]; }),
        description: x.getDescription() || '',
      };
    });
  return { ok: true, items: items };
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
`;
}
