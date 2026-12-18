// 録音中・処理中に画面を黒くする（案A）。2回タップ・長押し・戻るボタンで操作を出し、5秒操作しなければ黒に戻る。
// 録音が止まったときだけ、画面を明るくして振動で知らせる。音が入っていないときは、暗いまま小さな帯で知らせる。
import { el, clear, fmtTime } from './util.js';
import { holdButton } from './ui.js';

// 2回タップの判定。間隔は、1回目と2回目の「指を離した時刻」の差（ゆっくりめの2回タップでも反応するよう、0.65秒まで）。
// 時刻は、画面の処理が混んでいても正しく測れるよう、タップが起きた時刻（イベントの時刻）を使う
const DOUBLE_TAP_MS = 650;
const DOUBLE_TAP_PX = 80;
const LONG_PRESS_MS = 800;   // 長押しで操作を出す
const LONG_PRESS_MOVE_PX = 30;
const PANEL_IDLE_MS = 5000;
const HINT_MS = 3000;
const HINT_TEXT = '2回タップ、または長押しで操作を表示します';

// ---------------------------------------------------------------------------
// 戻るボタン（Android）：黒い画面の間は、戻るボタンで操作を出す（アプリから出てしまわないように、履歴を1つ足しておく）
// ---------------------------------------------------------------------------
let activeBo = null;
let ignorePops = 0;   // 黒い画面を閉じるときに、自分で足した履歴を戻した分（戻るボタンとして扱わない）
let popInstalled = false;
const BO_STATE = 'mtgrecBo';
function pushEntry() {
  try { if (!(history.state && history.state[BO_STATE])) history.pushState({ [BO_STATE]: true }, ''); } catch { /* 無視 */ }
}
function popEntry() {
  try {
    if (history.state && history.state[BO_STATE]) {
      ignorePops++;
      setTimeout(() => { ignorePops = 0; }, 2000);
      history.back();
    }
  } catch { /* 無視 */ }
}
function installPop() {
  if (popInstalled) return;
  popInstalled = true;
  window.addEventListener('popstate', () => {
    if (ignorePops > 0) { ignorePops--; if (activeBo) pushEntry(); return; }
    if (activeBo) { pushEntry(); activeBo.onBack(); }
  });
}

const ICONS = {
  star: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/></svg>',
  memo: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 20h4l10-10-4-4L4 16z"/><path d="M13 7l4 4"/></svg>',
  moon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/></svg>',
  back: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 12h16"/><path d="M10 6l-6 6 6 6"/></svg>',
  warn: '<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l10 18H2z"/><path d="M12 10v5"/><path d="M12 18v.5"/></svg>',
};

/**
 * 押し間違い（ゴーストクリック）の防止。
 * 2回タップの2回目の指で操作パネルが出ると、その同じ指の「クリック」が、出たばかりのボタン（暗くする・通常の画面・
 * メモ・印を付ける・保存して書き起こす など）を押してしまう。パネルが出た後に、パネルの中で新しく指を置いた
 * （pointerdown）場合だけ、クリックを受け付ける。キーボードでの操作（detail=0）はそのまま受け付ける。
 */
function freshClicksOnly(box) {
  box.dataset.armed = '';
  box.addEventListener('pointerdown', () => { box.dataset.armed = '1'; }, true);
  box.addEventListener('click', (e) => {
    if (box.dataset.armed || e.detail === 0) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
}

function iconButton(icon, label, onClick, extra = {}) {
  const b = el('button', { class: 'bo-btn', type: 'button', onclick: onClick, ...extra });
  const i = document.createElement('span');
  i.className = 'bo-ico';
  i.innerHTML = ICONS[icon]; // 固定のSVG（利用者の入力は含まない）
  b.append(i, el('span', {}, label));
  return b;
}

export class Blackout {
  /**
   * getStatus()：{ mode: 'rec'|'done'|'proc', elapsed, saved, duration, progressText, progressRatio, notes: [] }
   *   rec＝録音中、done＝録音を終えて保存するかの確認待ち、proc＝処理中
   * onPin / onMemo / onStop / onSave / onExit：各ボタンの処理
   */
  constructor({ getStatus, onPin, onMemo, onStop, onSave, onSaveNext, onNext, onDiscard, onStandbyStart, onStandbyStop, onExit, holdToStop = true }) {
    this.onDiscard = onDiscard;
    this.onSaveNext = onSaveNext;
    this.onNext = onNext;
    this.onStandbyStart = onStandbyStart;
    this.onStandbyStop = onStandbyStop;
    this.getStatus = getStatus;
    this.onPin = onPin;
    this.onMemo = onMemo;
    this.onStop = onStop;
    this.onSave = onSave;
    this.onExit = onExit;
    this.panelMode = '';
    this.holdToStop = holdToStop;
    this.root = null;
    this.alertBox = null;
    this.lastTap = null;
    this.idleTimer = null;
    this.tickTimer = null;
    this.flash = '';
  }

  get active() { return !!this.root; }

  /** 黒い画面にする。利用者の操作の直後なら、全画面にして上下の帯も消す */
  show({ hint = true } = {}) {
    if (this.root) return;
    this.root = el('div', { class: 'blackout', tabindex: '0', 'aria-label': '暗い画面。2回タップ、長押し、戻るボタン、またはEnterで操作を表示します' });
    // 黒くする部分と、指の操作の扱いは、デザインのファイル（CSS）に頼らず直接指定する（CSSが古い版のままでも必ず効くように）。
    // touchAction 'none'：ブラウザの拡大などの動作に指の操作を取られず、2回タップ・長押しを必ずアプリで受け取る
    Object.assign(this.root.style, { position: 'fixed', top: '0', left: '0', right: '0', bottom: '0', zIndex: '1000', background: '#000', touchAction: 'none', userSelect: 'none', webkitUserSelect: 'none' });
    this.dot = el('div', { class: 'bo-dot', 'aria-hidden': 'true' });
    this.hint = hint ? el('p', { class: 'bo-hint' }, typeof hint === 'string' ? hint : HINT_TEXT) : null;
    this.panel = el('div', { class: 'bo-panel', hidden: true });
    freshClicksOnly(this.panel);
    this.panel.addEventListener('pointerdown', () => this.bumpIdle());
    this.root.append(this.dot, ...(this.hint ? [this.hint] : []), this.panel);
    this.lastTap = null;
    this.press = null;
    this.wasFull = false;
    this.root.addEventListener('pointerdown', (e) => this.onDown(e));
    this.root.addEventListener('pointermove', (e) => this.onMove(e));
    this.root.addEventListener('pointercancel', () => this.cancelPress());
    this.root.addEventListener('pointerup', (e) => this.onTap(e));
    this.root.addEventListener('dblclick', (e) => this.onDblClick(e));
    this.root.addEventListener('keydown', (e) => {
      if (e.target !== this.root) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.showPanel(); }
      if (e.key === 'Escape') { e.preventDefault(); this.exit(); }
    });
    this.root.addEventListener('contextmenu', (e) => e.preventDefault());
    document.body.appendChild(this.root);
    document.body.classList.add('bo-on');
    this.root.focus({ preventScroll: true });
    if (this.hint) this.fadeHint();
    // 戻るボタン・全画面の終了・画面に戻ったときの知らせを受け取る
    activeBo = this;
    installPop();
    pushEntry();
    this.onFull = () => {
      if (!this.root) return;
      if (document.fullscreenElement) { this.wasFull = true; return; }
      // 全画面の間に戻るボタンを押すと、ブラウザが全画面を終える（戻るの知らせは来ない）。そのときも操作を出す
      if (this.wasFull) { this.wasFull = false; if (this.panel.hidden) this.showPanel(); }
    };
    this.onVis = () => { if (this.root && document.visibilityState === 'visible' && this.panel.hidden) this.showHint(); };
    document.addEventListener('fullscreenchange', this.onFull);
    document.addEventListener('visibilitychange', this.onVis);
    this.enterFull();
  }

  /** 全画面にする（利用者の操作の直後だけ成功する。できない環境では黒い画面だけにする） */
  enterFull() {
    try {
      const fs = document.documentElement.requestFullscreen;
      if (fs && !document.fullscreenElement) document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
    } catch { /* 無視 */ }
  }

  /** 操作の案内を、3秒だけ出す（画面に戻ったときにも出す） */
  showHint() {
    if (!this.root) return;
    if (!this.hint) { this.hint = el('p', { class: 'bo-hint' }, HINT_TEXT); this.root.insertBefore(this.hint, this.panel); }
    this.hint.classList.remove('bo-fade');
    this.fadeHint();
  }

  fadeHint() {
    clearTimeout(this.hintTimer);
    this.hintTimer = setTimeout(() => { if (this.hint) this.hint.classList.add('bo-fade'); }, HINT_MS);
  }

  /**
   * 右下の点を、入っている音の大きさに合わせて明るくする（録音できていることを、ひと目で確かめるため）。
   * db：直近1秒の音量。null のときは、控えめな明るさに戻す
   */
  setLevel(db) {
    if (!this.dot) return;
    if (db === null || db === undefined) { this.dot.style.background = ''; this.dot.style.boxShadow = ''; this.dot.classList.remove('bo-live'); return; }
    const k = Math.max(0, Math.min(1, (db + 55) / 35)); // -55dB以下＝最も暗い、-20dB以上＝最も明るい
    const v = Math.round(30 + k * 80);
    this.dot.classList.add('bo-live');
    this.dot.style.background = `rgb(${v}, ${v}, ${v})`;
  }

  /** 黒い画面をやめて、通常の画面に戻す */
  hide() {
    this.hidePanel();
    this.cancelPress();
    if (this.onFull) { document.removeEventListener('fullscreenchange', this.onFull); this.onFull = null; }
    if (this.onVis) { document.removeEventListener('visibilitychange', this.onVis); this.onVis = null; }
    if (this.root) { this.root.remove(); this.root = null; }
    if (activeBo === this) { activeBo = null; popEntry(); }
    clearTimeout(this.hintTimer);
    this.hint = null;
    document.body.classList.remove('bo-on');
    try { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); } catch { /* 無視 */ }
  }

  exit() {
    this.hide();
    if (this.onExit) this.onExit();
  }

  /** 操作パネルの上の操作か（パネルのボタンは、それぞれのボタンで処理する） */
  inPanel(e) { return !!(this.panel && !this.panel.hidden && this.panel.contains(e.target)); }

  /** 指を置いた：長押しの計測を始める */
  onDown(e) {
    if (!this.root || this.inPanel(e) || (e.button !== undefined && e.button > 0)) return;
    this.cancelPress();
    if (e.isPrimary === false) return;
    const press = { id: e.pointerId, x: e.clientX, y: e.clientY, fired: false };
    press.timer = setTimeout(() => {
      press.fired = true;
      this.lastTap = null;
      try { if (navigator.vibrate) navigator.vibrate(30); } catch { /* 無視 */ }
      if (this.panel && this.panel.hidden) this.showPanel(); else this.bumpIdle();
    }, LONG_PRESS_MS);
    this.press = press;
  }

  onMove(e) {
    const p = this.press;
    if (p && p.id === e.pointerId && !p.fired && Math.hypot(e.clientX - p.x, e.clientY - p.y) > LONG_PRESS_MOVE_PX) this.cancelPress();
  }

  cancelPress() {
    if (this.press) { clearTimeout(this.press.timer); this.press = null; }
  }

  /** 指を離した：2回タップかどうかを判定する */
  onTap(e) {
    const press = this.press;
    if (press && press.id === e.pointerId) { clearTimeout(press.timer); this.press = null; if (press.fired) return; } // 長押しだった
    if (!this.root || this.inPanel(e)) return;
    const now = e.timeStamp || performance.now(); // タップが起きた時刻（画面の処理が混んでいても正確）
    const p = this.lastTap;
    if (p && now - p.t > 0 && now - p.t < DOUBLE_TAP_MS && Math.hypot(e.clientX - p.x, e.clientY - p.y) < DOUBLE_TAP_PX) {
      this.lastTap = null;
      this.toggledAt = performance.now();
      if (this.panel.hidden) this.showPanel(); else this.hidePanel();
      return;
    }
    this.lastTap = { t: now, x: e.clientX, y: e.clientY };
  }

  /** 予備：ブラウザ自身が「2回タップ」と判定した場合（上の判定で取りこぼしたとき）にも、操作を出す */
  onDblClick(e) {
    if (!this.root || this.inPanel(e)) return;
    if (performance.now() - (this.toggledAt || 0) < 900) return; // 上の判定ですでに切り替えた
    this.lastTap = null;
    if (this.panel.hidden) this.showPanel();
  }

  /** 戻るボタン：操作が隠れていれば出し、出ていれば隠す */
  onBack() {
    if (!this.root) return;
    if (this.alertBox && !this.quietBox) return; // 明るい警告が出ている間は、警告のボタンで操作する
    if (this.panel.hidden) this.showPanel(); else this.hidePanel();
  }

  showPanel() {
    if (!this.root) return;
    if (this.panel.hidden) this.panel.dataset.armed = ''; // 出す前から触れていた指のクリックは受け付けない
    this.panel.hidden = false;
    this.root.classList.add('bo-panel-on');
    if (this.hint) { this.hint.remove(); this.hint = null; }
    this.renderPanel();
    clearInterval(this.tickTimer);
    this.tickTimer = setInterval(() => this.renderPanelStatus(), 1000);
    this.bumpIdle();
    this.placeNotice();
  }

  hidePanel() {
    clearTimeout(this.idleTimer);
    clearInterval(this.tickTimer);
    if (this.panel) this.panel.hidden = true;
    if (this.root) { this.root.classList.remove('bo-panel-on'); this.root.focus({ preventScroll: true }); }
    this.placeNotice();
  }

  /** 「暗くする」：操作を隠し、全画面に戻す（戻るボタンで全画面が終わっていた場合） */
  darken() {
    this.hidePanel();
    this.enterFull();
  }

  /** 操作がなければ5秒で黒に戻す（長押しの途中と、保存するかの確認待ちの間は戻さない） */
  bumpIdle() {
    clearTimeout(this.idleTimer);
    const m = this.getStatus().mode;
    if (m === 'done' || m === 'standby') { if (m === 'standby') this.idleTimer = setTimeout(() => this.hidePanel(), 15000); return; }
    this.idleTimer = setTimeout(() => {
      if (this.panel && this.panel.querySelector('.holding')) { this.bumpIdle(); return; }
      this.hidePanel();
    }, PANEL_IDLE_MS);
  }

  renderPanel() {
    const s = this.getStatus();
    this.panelMode = s.mode;
    clear(this.panel);
    this.statusLine = el('div', { class: 'bo-status' });
    const rows = [this.statusLine];
    if (s.mode === 'rec') {
      rows.push(el('div', { class: 'bo-grid' },
        iconButton('star', '印を付ける', async () => { this.bumpIdle(); await this.onPin(); this.flashMsg('印を付けました'); }),
        iconButton('memo', 'メモ', () => { this.hide(); this.onMemo(); }),
        iconButton('back', '通常の画面', () => this.exit()),
        iconButton('moon', '暗くする', () => this.darken())));
      rows[rows.length - 1].classList.add('four');
      rows[rows.length - 1].style.gridTemplateColumns = 'repeat(4, minmax(0, 1fr))';
      rows.push(holdButton('長押しで終了', () => { this.onStop(); }, { className: 'bo-stop', enabled: this.holdToStop, hint: '長押しで終了' }));
      rows.push(el('p', { class: 'bo-note' }, '5秒間操作しないと、元の暗い画面に戻ります'));
    } else if (s.mode === 'standby') {
      rows.push(el('button', { class: 'bo-save', type: 'button', onclick: () => this.onStandbyStart() }, 'この端末で録音を始める'));
      rows.push(el('div', { class: 'bo-grid two' },
        iconButton('back', '待機をやめる', () => this.onStandbyStop()),
        iconButton('moon', '暗くする', () => this.darken())));
      rows.push(el('p', { class: 'bo-note' }, 'ほかの端末の「録音開始」で、この端末の録音が始まります。画面は消さないでください'));
    } else if (s.mode === 'done') {
      const auto = s.autoIn != null;
      // v3.0：自動で保存するまでの間は「今すぐ保存」と「保存しない」を出す（何もしなければ、そのまま保存して書き起こしへ進む）
      rows.push(el('button', { class: 'bo-save', type: 'button', onclick: () => this.onSave() }, auto ? '今すぐ保存して進める' : (s.saveLabel || '保存して書き起こす')));
      rows.push(el('button', { class: 'bo-next', type: 'button', onclick: () => this.onSaveNext() }, '保存して、次の会議の録音を始める'));
      rows.push(el('div', { class: 'bo-grid two' },
        auto && this.onDiscard ? iconButton('back', '保存しない', () => { this.exit(); this.onDiscard(); }) : iconButton('back', '通常の画面に戻る', () => this.exit()),
        iconButton('moon', '暗くする', () => this.darken())));
      rows.push(el('p', { class: 'bo-note' }, auto ? '何もしなければ、自動で保存して進めます。保存しない場合は「保存しない」を押してください' : `${s.holdNote ? `${s.holdNote}。` : ''}まだ保存していません。録音はこの端末の中にあります。破棄は通常の画面で行えます`));
    } else {
      rows.push(el('button', { class: 'bo-next', type: 'button', onclick: () => this.onNext() }, '次の会議の録音を始める'));
      rows.push(el('div', { class: 'bo-grid two' },
        iconButton('back', '通常の画面に戻る', () => this.exit()),
        iconButton('moon', '暗くする', () => this.darken())));
      rows.push(el('p', { class: 'bo-note' }, '終わると、自動で通常の画面に戻ります'));
    }
    this.flashLine = el('p', { class: 'bo-flash', 'aria-live': 'polite' });
    rows.push(this.flashLine);
    this.panel.append(...rows);
    this.renderPanelStatus();
  }

  renderPanelStatus() {
    if (!this.statusLine) return;
    const s = this.getStatus();
    if (s.mode !== this.panelMode) { this.renderPanel(); this.bumpIdle(); return; } // 録音中→確認待ち→処理中の切り替わり
    clear(this.statusLine);
    if (s.mode === 'rec') {
      this.statusLine.append(
        el('span', { class: 'bo-time' }, fmtTime(s.elapsed || 0)),
        el('span', { class: 'bo-saved' }, `端末に保存済み ${fmtTime(s.saved || 0)}`));
    } else if (s.mode === 'standby') {
      this.statusLine.append(el('span', { class: 'bo-proc' }, '待機中'), el('span', { class: 'bo-saved' }, 'ほかの端末からの録音開始を待っています'));
    } else if (s.mode === 'done') {
      this.statusLine.append(
        el('span', { class: 'bo-proc' }, '録音を終了しました'),
        el('span', { class: 'bo-saved' }, s.autoIn != null ? `長さ ${fmtTime(s.duration || 0)}　あと${s.autoIn}秒で自動で保存します` : `長さ ${fmtTime(s.duration || 0)}`));
    } else {
      const fill = el('div', { class: 'bo-bar-fill' });
      fill.style.width = `${Math.round((s.progressRatio || 0) * 100)}%`;
      this.statusLine.append(el('span', { class: 'bo-proc' }, s.progressText || '処理中'), el('div', { class: 'bo-bar' }, fill));
    }
    const notes = (s.notes || []).slice(-1);
    if (notes.length) this.statusLine.appendChild(el('p', { class: 'bo-warnline' }, notes[0]));
  }

  flashMsg(text) {
    if (!this.flashLine) return;
    this.flashLine.textContent = text;
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => { if (this.flashLine) this.flashLine.textContent = ''; }, 1500);
  }

  /** 録音が止まったときなど：画面を明るくし、振動で知らせる */
  alert({ title, message, primary, onPrimary, secondary, onSecondary }) {
    this.closeAlert();
    try { if (navigator.vibrate) navigator.vibrate([400, 200, 400, 200, 400]); } catch { /* 無視 */ }
    const busy = (b, fn) => async () => {
      b.disabled = true;
      try { await fn(); } finally { b.disabled = false; }
    };
    const p = el('button', { class: 'bo-alert-primary', type: 'button' }, primary);
    p.addEventListener('click', busy(p, async () => { await onPrimary(); }));
    const s = secondary ? el('button', { class: 'bo-alert-secondary', type: 'button' }, secondary) : null;
    if (s) s.addEventListener('click', busy(s, async () => { await onSecondary(); }));
    const ico = document.createElement('span');
    ico.className = 'bo-alert-ico';
    ico.innerHTML = ICONS.warn;
    this.alertBox = el('div', { class: 'bo-alert', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'bo-alert-title' },
      el('div', { class: 'bo-alert-body' }, ico, el('h2', { id: 'bo-alert-title' }, title), el('p', {}, message)),
      el('div', { class: 'bo-alert-actions' }, p, s));
    Object.assign(this.alertBox.style, { position: 'fixed', top: '0', left: '0', right: '0', bottom: '0', zIndex: '1100', background: '#3d0f0f', color: '#fff' });
    freshClicksOnly(this.alertBox);
    document.body.appendChild(this.alertBox);
    p.focus();
  }

  /**
   * 控えめなお知らせ（音が入っていないとき）：画面は暗いまま、下に小さな帯を出す。振動は短く1回だけ。
   * 録音が止まったときの明るい警告（alert）とは別に、周りから目立たないことを優先する。
   * getElapsed()：続いている秒数（帯の右に「0:12」のように出す）
   */
  notice({ label, describe, getElapsed, primary, onPrimary, secondary, onSecondary }) {
    this.closeAlert();
    try { if (navigator.vibrate) navigator.vibrate(180); } catch { /* 無視 */ }
    const busy = (b, fn) => async () => {
      b.disabled = true;
      try { await fn(); } finally { b.disabled = false; }
    };
    const p = el('button', { class: 'bo-quiet-primary', type: 'button' }, primary);
    p.addEventListener('click', busy(p, async () => { await onPrimary(); }));
    const s = el('button', { class: 'bo-quiet-secondary', type: 'button' }, secondary);
    s.addEventListener('click', busy(s, async () => { await onSecondary(); }));
    const time = el('span', { class: 'bo-quiet-time' });
    const tick = () => {
      const sec = Math.max(0, Math.floor(getElapsed ? getElapsed() : 0));
      time.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
    };
    tick();
    this.alertBox = el('div', { class: 'bo-quiet', role: 'status', 'aria-live': 'polite', 'aria-label': describe || label },
      el('div', { class: 'bo-quiet-head' }, el('span', { class: 'bo-quiet-dot', 'aria-hidden': 'true' }), el('span', { class: 'bo-quiet-label' }, label), time),
      el('div', { class: 'bo-quiet-actions' }, p, s));
    // 位置と色は、デザインのファイル（CSS）が古い版のままでも崩れないよう、直接指定する
    Object.assign(this.alertBox.style, { position: 'fixed', left: '16px', right: '16px', zIndex: '1100', background: '#121212', color: '#c4c4c4' });
    freshClicksOnly(this.alertBox);
    this.quietBox = this.alertBox;
    this.placeNotice();
    document.body.appendChild(this.alertBox);
    this.alertTimer = setInterval(tick, 1000);
  }

  /** お知らせの位置：ふだんは画面の下。操作パネルを出している間は、重ならないよう上に移す */
  placeNotice() {
    const b = this.quietBox;
    if (!b) return;
    const panelOn = !!(this.root && this.panel && !this.panel.hidden);
    b.style.top = panelOn ? 'calc(28px + env(safe-area-inset-top, 0px))' : 'auto';
    b.style.bottom = panelOn ? 'auto' : 'calc(28px + env(safe-area-inset-bottom, 0px))';
  }

  closeAlert() {
    clearInterval(this.alertTimer);
    this.quietBox = null;
    if (this.alertBox) { this.alertBox.remove(); this.alertBox = null; }
  }

  get alerting() { return !!this.alertBox; }

  /** 出ているのが、控えめなお知らせ（notice）か */
  get quiet() { return !!this.quietBox; }
}
