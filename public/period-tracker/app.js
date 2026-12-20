import * as C from './crypto.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $app = $('#app');

const BASE = '/period-tracker';
const PROJECTS_URL = '/projects/';

const DEFAULT_SETTINGS = {
  remindersEnabled: true,
  daysBefore: 2,
  remindOnDay: true,
  lateDays: 3,
  endReminder: true,
  fertileStart: true,
  ovulationReminder: false,
  fertileOver: true,
  fertileBadge: true, // app icon badge during the fertile window
  notifStyle: 'plain', // 'plain' | 'discreet'
  sendHour: 9,
};

const state = {
  config: null,
  account: null, // { username, kdfSalt, wrappedDekPw, vaultVersion }
  dek: null,
  vault: null,   // { periods: [{id, start, end, notes}], settings, createdAt }
  tab: 'today',
  calMonth: null,
  subscribed: false,
  turnstileToken: null,
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DAY = 86400000;
const toDays = (s) => Math.floor(Date.parse(s + 'T00:00:00Z') / DAY);
const fromDays = (n) => new Date(n * DAY).toISOString().slice(0, 10);
const pad = (n) => String(n).padStart(2, '0');
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const fmt = (s, opts = { month: 'short', day: 'numeric' }) => new Date(s + 'T00:00:00Z').toLocaleDateString(undefined, { ...opts, timeZone: 'UTC' });
const fmtLong = (s) => fmt(s, { weekday: 'long', month: 'long', day: 'numeric' });
const fmtShort = (s) => fmt(s, { weekday: 'short', month: 'short', day: 'numeric' });
// "Dec 17–23", or "Dec 28–Jan 3" when the range crosses a month.
const fmtRange = (a, b) => `${fmt(a)}–${a.slice(0, 7) === b.slice(0, 7) ? fmt(b, { day: 'numeric' }) : fmt(b)}`;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const newId = () => C.b64e(C.randomBytes(9));
const average = (list) => Math.round(list.reduce((a, b) => a + b, 0) / list.length);
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

async function api(path, { method = 'GET', body } = {}) {
  const opts = { method, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body || {});
  }
  const res = await fetch(BASE + path, opts);
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(data.error || `Something went wrong (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2800);
}

function openSheet(html, onMount) {
  const sheet = $('#sheet');
  sheet.innerHTML = html;
  sheet.hidden = false;
  sheet.scrollTop = 0;
  document.body.classList.add('sheet-open');
  $('#sheet-backdrop').hidden = false;
  $('#sheet-backdrop').onclick = closeSheet;
  onMount?.(sheet);
}
function closeSheet() {
  $('#sheet').hidden = true;
  $('#sheet').innerHTML = '';
  document.body.classList.remove('sheet-open');
  $('#sheet-backdrop').hidden = true;
}

async function busy(btn, fn) {
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<div class="spinner small"></div>';
  try { return await fn(); } finally { btn.disabled = false; btn.innerHTML = label; }
}

// The data key is stored non-extractable in IndexedDB; the service worker reads it from the same store to decrypt reminders.
function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('cycle', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('keys');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function idbOp(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('keys', mode);
    const req = fn(tx.objectStore('keys'));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}
const keyGet = () => idbOp('readonly', (s) => s.get('dek'));
const keySet = (v) => idbOp('readwrite', (s) => s.put(v, 'dek'));
const keyDel = () => idbOp('readwrite', (s) => s.delete('dek'));

function cycleLengths(periods) {
  const starts = [...periods].sort((a, b) => (a.start < b.start ? -1 : 1)).map((p) => toDays(p.start));
  const lengths = [];
  for (let i = 1; i < starts.length; i++) {
    const d = starts[i] - starts[i - 1];
    if (d >= 15 && d <= 60) lengths.push(d);
  }
  return lengths;
}

function predict(periods, today) {
  const sorted = [...periods].sort((a, b) => (a.start < b.start ? -1 : 1));
  const cycles = cycleLengths(periods);
  const recent = cycles.slice(-6);
  const avgCycle = recent.length ? average(recent) : 28;
  const lens = sorted.filter((p) => p.end).map((p) => toDays(p.end) - toDays(p.start) + 1).filter((n) => n >= 1 && n <= 15).slice(-6);
  const avgLen = lens.length ? average(lens) : 5;
  if (!sorted.length) return { hasData: false, avgCycle, avgLen, cyclesUsed: 0 };

  const t = toDays(today);
  const last = sorted[sorted.length - 1];
  const lastStart = toDays(last.start);
  const next = lastStart + avgCycle;
  // Logging the end day stops the period from counting as ongoing on that day.
  const ongoing = t >= lastStart && (last.end ? t < toDays(last.end) : t - lastStart < Math.max(avgLen + 3, 8));
  // Ovulation is estimated 14 days before the next period; the fertile window spans the 5 days before it plus the day after.
  let fertileBase = next;
  while (fertileBase - 13 < t) fertileBase += avgCycle;
  return {
    hasData: true, avgCycle, avgLen, cyclesUsed: recent.length, cyclesLogged: cycles.length,
    lastStart: last.start, lastEnd: last.end, last,
    nextStart: fromDays(next), daysUntil: next - t, cycleDay: t - lastStart + 1, ongoing,
    fertileStart: fromDays(fertileBase - 19), fertileEnd: fromDays(fertileBase - 13), ovulation: fromDays(fertileBase - 14),
  };
}

// Templates accept {days} ("2 days"), {date} ("Sat, Dec 19"), {range} ("Dec 17–23") and {peak} ("Tue, Dec 22").
const MESSAGES = {
  plain: {
    before: ['Period expected soon', 'Your period is expected in {days} ({date}).'],
    day: ['Period expected today', 'Open Period Tracker to log it once it starts.'],
    late: ['Period may be late', 'It was expected {days} ago. Log it if it has started.'],
    end: ['Log the end of your period', 'Open Period Tracker to record the day it ended.'],
    fertile: ['Fertile window starts', 'Your estimated fertile window is {range}, with ovulation around {peak}.'],
    ovulation: ['Estimated ovulation day', 'Today is your estimated ovulation day.'],
    over: ['Fertile window ended', 'Your estimated fertile window has ended.'],
  },
};
const GENERIC_MESSAGE = ['Period Tracker', 'You have a reminder. Open the app for details.'];
const MESSAGE_KEYS = Object.keys(MESSAGES.plain);

const fillTemplate = (t, vars) => t.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));

function message(settings, key, vars = {}) {
  if (settings.notifStyle === 'discreet') return GENERIC_MESSAGE;
  const [title, body] = MESSAGES.plain[key];
  return [fillTemplate(title, vars), fillTemplate(body, vars)];
}

function buildReminders(vault) {
  const s = vault.settings;
  if (!s.remindersEnabled) return [];
  const p = predict(vault.periods, todayStr());
  if (!p.hasData) return [];
  const out = [];
  const add = (dayNum, [title, body], extra = {}) => {
    const [y, m, d] = fromDays(dayNum).split('-').map(Number);
    const sendAt = new Date(y, m - 1, d, s.sendHour, 0, 0).getTime();
    if (sendAt > Date.now()) out.push({ sendAt, msg: { title, body, ...extra } });
  };
  const short = (n) => fmtShort(fromDays(n));
  const last = toDays(p.lastStart);
  for (let k = 1; k <= 3; k++) {
    const start = last + p.avgCycle * k;
    if (s.daysBefore > 0) add(start - s.daysBefore, message(s, 'before', { days: plural(s.daysBefore, 'day'), date: short(start) }));
    if (s.remindOnDay) add(start, message(s, 'day'));
    const ovulation = start - 14;
    const badgeOn = s.fertileBadge ? { badge: 1 } : {};
    const range = fmtRange(fromDays(start - 19), fromDays(start - 13));
    if (s.fertileStart) add(start - 19, message(s, 'fertile', { range, peak: short(ovulation) }), badgeOn);
    if (s.ovulationReminder) add(ovulation, message(s, 'ovulation'), badgeOn);
    if (s.fertileOver) add(start - 12, message(s, 'over'), s.fertileBadge ? { badge: 0 } : {});
  }
  if (s.lateDays > 0) add(last + p.avgCycle + s.lateDays, message(s, 'late', { days: plural(s.lateDays, 'day') }));
  if (s.endReminder && !p.lastEnd && p.ongoing) add(last + p.avgLen + 1, message(s, 'end'));
  return out;
}

function updateBadge() {
  if (!('setAppBadge' in navigator) || !state.vault) return;
  const today = todayStr();
  const p = predict(state.vault.periods, today);
  const fertile = state.vault.settings.fertileBadge && p.hasData && today >= p.fertileStart && today <= p.fertileEnd;
  (fertile ? navigator.setAppBadge(1) : navigator.clearAppBadge()).catch(() => {});
}

async function encryptedReminders() {
  const list = buildReminders(state.vault);
  return Promise.all(list.map(async (r) => ({ sendAt: r.sendAt, payload: await C.encryptJson(state.dek, r.msg) })));
}

// Only known fields are kept, so vaults written by older versions of the app load cleanly.
function normalizeVault(v) {
  const saved = v?.settings || {};
  const settings = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (key in saved && typeof saved[key] === typeof DEFAULT_SETTINGS[key]) settings[key] = saved[key];
  }
  if (!['plain', 'discreet'].includes(settings.notifStyle)) settings.notifStyle = 'plain';
  const periods = (Array.isArray(v?.periods) ? v.periods : [])
    .filter((p) => p && typeof p.start === 'string')
    .map((p) => ({ id: p.id || newId(), start: p.start, end: p.end || null, notes: typeof p.notes === 'string' ? p.notes : '' }));
  return { periods, createdAt: typeof v?.createdAt === 'string' ? v.createdAt : null, settings };
}

// Saves run one after another, so two quick saves never race on the same vault version.
let saveChain = Promise.resolve();
function save(msg, opts) {
  const run = saveChain.then(() => saveNow(msg, opts));
  saveChain = run.catch(() => {});
  return run;
}

async function saveNow(msg, { quiet = false } = {}) {
  try {
    const vault = await C.encryptJson(state.dek, state.vault);
    const reminders = await encryptedReminders();
    const r = await api('/api/vault', { method: 'PUT', body: { vault, baseVersion: state.account.vaultVersion, reminders } });
    state.account.vaultVersion = r.vaultVersion;
    if (msg) toast(msg);
    if (!quiet) render();
    return true;
  } catch (e) {
    if (e.status === 409) {
      state.vault = normalizeVault(await C.decryptJson(state.dek, e.data.vault));
      state.account.vaultVersion = e.data.vaultVersion;
      toast('Updated from another device. Please try again.');
    } else if (e.status === 401) {
      return showAuth('login');
    } else {
      toast(e.message === 'Failed to fetch' ? "You're offline. Changes weren't saved." : e.message);
      await reloadVault();
    }
  }
  render();
  return false;
}

async function reloadVault() {
  try {
    const me = await api('/api/me');
    state.account = me;
    state.vault = normalizeVault(await C.decryptJson(state.dek, me.vault));
  } catch {}
}

async function syncReminders() {
  try {
    await api('/api/reminders', { method: 'PUT', body: { reminders: await encryptedReminders() } });
  } catch {}
}

function periodRange(p, avgLen) {
  const s = toDays(p.start);
  if (p.end) return [s, toDays(p.end)];
  const t = toDays(todayStr());
  const e = s + avgLen - 1;
  return [s, s <= t ? Math.max(s, Math.min(e, t)) : e];
}

function findPeriodOn(dateStr) {
  const d = toDays(dateStr);
  const { avgLen } = predict(state.vault.periods, todayStr());
  return state.vault.periods.find((p) => { const [s, e] = periodRange(p, avgLen); return d >= s && d <= e; });
}

// A period that this date could be the end of: started up to 15 days before, not yet ended after it.
function periodToEnd(dateStr) {
  const d = toDays(dateStr);
  return [...state.vault.periods]
    .filter((p) => toDays(p.start) <= d && d - toDays(p.start) <= 15)
    .sort((a, b) => (a.start < b.start ? 1 : -1))[0] || null;
}

function validatePeriod(start, end, ignoreId) {
  if (!start) return 'Choose a start date';
  if (start > todayStr()) return "The start date can't be in the future";
  if (end && end < start) return 'The end date must be on or after the start date';
  if (end && toDays(end) - toDays(start) > 15) return 'That period is longer than 15 days. Check the dates.';
  const { avgLen } = predict(state.vault.periods, todayStr());
  const s = toDays(start);
  const e = end ? toDays(end) : s;
  for (const p of state.vault.periods) {
    if (p.id === ignoreId) continue;
    const [ps, pe] = periodRange(p, avgLen);
    if (s <= pe && e >= ps) return `That overlaps the period starting ${fmt(p.start)}`;
  }
  return null;
}

async function logStart(date) {
  const err = validatePeriod(date, null);
  if (err) return toast(err);
  state.vault.periods.push({ id: newId(), start: date, end: null, notes: '' });
  closeSheet();
  await save('Period start logged');
}

async function logEnd(date) {
  const p = periodToEnd(date);
  if (!p) return toast('No period to end on that day');
  const err = validatePeriod(p.start, date, p.id);
  if (err) return toast(err);
  p.end = date;
  closeSheet();
  await save('Period end logged');
}

async function refreshPushState() {
  state.subscribed = false;
  if (!pushSupported() || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      state.subscribed = true;
      await api('/api/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
    }
  } catch {}
}

async function enablePush() {
  if (isIOS && !isStandalone()) return showInstallSheet();
  if (!pushSupported()) return toast("This browser doesn't support notifications");
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    return toast(isIOS ? 'Notifications are blocked. Turn them on in Settings → Notifications → Period Tracker.' : 'Notifications are blocked in your browser settings.');
  }
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: C.b64d(state.config.vapidPublicKey) });
  await api('/api/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
  state.subscribed = true;
  await syncReminders();
  toast('Reminders are on');
  render();
}

async function disablePush() {
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await api('/api/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
      await sub.unsubscribe();
    }
  } catch {}
  state.subscribed = false;
}

function showInstallSheet() {
  openSheet(`
    <h3>Add Period Tracker to your Home Screen</h3>
    <p class="sub">On iPhone, reminders only work after you add the app to your Home Screen.</p>
    <ol class="small">
      <li>Tap the <b>Share</b> button in Safari's toolbar.</li>
      <li>Scroll down and tap <b>Add to Home Screen</b>, then <b>Add</b>.</li>
      <li>Open <b>Period Tracker</b> from your Home Screen and sign in.</li>
      <li>Go to <b>Settings</b> and tap <b>Turn on reminders</b>.</li>
    </ol>
    <button class="btn" data-action="close-sheet">Got it</button>`);
}

function brand(sub) {
  return `<div class="brand"><img src="${BASE}/icons/icon-192.png" alt=""><h1>Period Tracker</h1><p class="muted">${sub}</p></div>`;
}

function authFooter() {
  return `<footer class="page-footer">
    <p>Predictions are estimates, not medical advice.</p>
    <p>Built by Jaden Aguilon · <a href="${PROJECTS_URL}">← Back to projects</a></p>
  </footer>`;
}

function showAuth(mode = 'login', error = '') {
  state.account = null; state.dek = null; state.vault = null;
  $app.className = 'app no-nav';
  const isSignup = mode === 'signup';
  $app.innerHTML = `
    ${brand('Private cycle tracking. Your data is encrypted on your device, so only you can read it.')}
    <div class="tabs">
      <button data-action="auth-mode" data-mode="login" class="${!isSignup ? 'active' : ''}">Sign in</button>
      <button data-action="auth-mode" data-mode="signup" class="${isSignup ? 'active' : ''}">Create account</button>
    </div>
    <form class="card" id="auth-form" autocomplete="on">
      <label class="field"><span>Username</span>
        <input type="text" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required minlength="3" maxlength="32"></label>
      <label class="field"><span>Password</span>
        <input type="password" name="password" autocomplete="${isSignup ? 'new-password' : 'current-password'}" required ${isSignup ? 'minlength="8"' : ''}></label>
      ${isSignup ? `
        <label class="field"><span>Confirm password</span>
          <input type="password" name="confirm" autocomplete="new-password" required minlength="8"></label>
        <div class="notice"><b>Remember your password.</b>Your data is encrypted with it, so nobody, including the site owner, can reset it for you. You'll get a recovery code as a backup.</div>
        <label class="check"><input type="checkbox" name="agree" required><span>I understand that if I lose both my password and recovery code, my data can't be recovered.</span></label>
        <div id="ts-widget"></div>` : ''}
      <p class="error" id="auth-error">${esc(error)}</p>
      <button class="btn" type="submit">${isSignup ? 'Create account' : 'Sign in'}</button>
    </form>
    ${!isSignup ? '<p class="center small"><button class="link" data-action="show-recover">Forgot password? Use your recovery code</button></p>' : ''}
    ${authFooter()}`;

  const form = $('#auth-form');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type=submit]');
    const f = Object.fromEntries(new FormData(form));
    const errEl = $('#auth-error');
    errEl.textContent = '';
    const username = String(f.username).trim().toLowerCase();
    try {
      await busy(btn, async () => {
        if (isSignup) {
          if (!/^[a-z0-9_.-]{3,32}$/.test(username)) throw new Error('Username can use letters, numbers, dots, dashes and underscores (3–32).');
          if (f.password !== f.confirm) throw new Error("Passwords don't match");
          if (state.config.turnstileSiteKey && !state.turnstileToken) throw new Error('Please complete the human check');
          const { recoveryCode, dek, fields } = await C.createAccount(f.password);
          const vault = normalizeVault({ createdAt: todayStr() });
          const r = await api('/api/signup', {
            method: 'POST',
            body: { username, ...fields, vault: await C.encryptJson(dek, vault), turnstileToken: state.turnstileToken },
          });
          await keySet({ username: r.username, key: dek });
          state.account = r; state.dek = dek; state.vault = vault;
          showRecoveryCode(recoveryCode);
        } else {
          const { kdfSalt } = await api('/api/prelogin', { method: 'POST', body: { username } });
          const { kek, authKey } = await C.deriveKeys(f.password, kdfSalt, C.PW_ITERATIONS);
          const r = await api('/api/login', { method: 'POST', body: { username, authKey } });
          const { key } = await C.unwrapDek(kek, r.wrappedDekPw);
          await enterApp(r, key);
        }
      });
    } catch (err) {
      errEl.textContent = err.message;
      if (isSignup && typeof window.turnstile?.reset === 'function') { window.turnstile.reset(); state.turnstileToken = null; }
    }
  };
  if (isSignup) mountTurnstile();
}

function mountTurnstile() {
  const siteKey = state.config.turnstileSiteKey;
  if (!siteKey) return;
  state.turnstileToken = null;
  const renderWidget = () => window.turnstile.render('#ts-widget', {
    sitekey: siteKey,
    callback: (t) => { state.turnstileToken = t; },
    'expired-callback': () => { state.turnstileToken = null; },
  });
  if (typeof window.turnstile?.render === 'function') return renderWidget();
  const s = document.createElement('script');
  s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  s.async = true;
  s.onload = renderWidget;
  document.head.appendChild(s);
}

function showRecoveryCode(code) {
  $app.className = 'app no-nav';
  $app.innerHTML = `
    ${brand('One more step')}
    <div class="card">
      <h3 style="margin-top:0">Save your recovery code</h3>
      <p class="muted small">If you forget your password, this code is the <b>only</b> way back into your data. Store it somewhere safe, such as a password manager. You won't see it again.</p>
      <div class="code-box">${esc(code)}</div>
      <button class="btn secondary" data-action="copy-code" data-code="${esc(code)}">Copy code</button>
      <label class="check"><input type="checkbox" id="saved"><span>I've saved my recovery code</span></label>
      <button class="btn" id="continue" disabled>Continue</button>
    </div>`;
  $('#saved').onchange = (e) => { $('#continue').disabled = !e.target.checked; };
  $('#continue').onclick = async () => {
    state.tab = 'today';
    await refreshPushState();
    render();
  };
}

function showRecover() {
  $app.className = 'app no-nav';
  $app.innerHTML = `
    ${brand('Reset your password with your recovery code')}
    <form class="card" id="recover-form">
      <label class="field"><span>Username</span>
        <input type="text" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required></label>
      <label class="field"><span>Recovery code</span>
        <input type="text" name="code" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" required></label>
      <label class="field"><span>New password</span>
        <input type="password" name="password" autocomplete="new-password" required minlength="8"></label>
      <label class="field"><span>Confirm new password</span>
        <input type="password" name="confirm" autocomplete="new-password" required minlength="8"></label>
      <p class="error" id="rec-error"></p>
      <button class="btn" type="submit">Reset password</button>
    </form>
    <p class="center small"><button class="link" data-action="auth-mode" data-mode="login">Back to sign in</button></p>
    ${authFooter()}`;
  const form = $('#recover-form');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const errEl = $('#rec-error');
    errEl.textContent = '';
    try {
      await busy(form.querySelector('button[type=submit]'), async () => {
        if (f.password !== f.confirm) throw new Error("Passwords don't match");
        const username = String(f.username).trim().toLowerCase();
        const { rcKdfSalt } = await api('/api/recover/start', { method: 'POST', body: { username } });
        const rc = await C.deriveKeys(C.normRecoveryCode(f.code), rcKdfSalt, C.RC_ITERATIONS);
        const step1 = await api('/api/recover/finish', { method: 'POST', body: { username, rcAuthKey: rc.authKey } });
        const { raw, key } = await C.unwrapDek(rc.kek, step1.wrappedDekRc);
        const fields = await C.rewrapForPassword(raw, f.password);
        const r = await api('/api/recover/finish', { method: 'POST', body: { username, rcAuthKey: rc.authKey, ...fields } });
        await enterApp(r, key);
        toast('Password reset. Your recovery code still works.');
      });
    } catch (err) {
      errEl.textContent = err.message;
    }
  };
}

function showUnlock() {
  $app.className = 'app no-nav';
  $app.innerHTML = `
    ${brand(`Welcome back, ${esc(state.account.username)}`)}
    <form class="card" id="unlock-form">
      <p class="small muted">Enter your password to unlock your data on this device.</p>
      <input type="text" name="username" value="${esc(state.account.username)}" autocomplete="username" hidden>
      <label class="field"><span>Password</span><input type="password" name="password" autocomplete="current-password" required></label>
      <p class="error" id="unlock-error"></p>
      <button class="btn" type="submit">Unlock</button>
    </form>
    <p class="center small"><button class="link" data-action="logout">Sign in as someone else</button></p>
    ${authFooter()}`;
  const form = $('#unlock-form');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const pw = new FormData(form).get('password');
    try {
      await busy(form.querySelector('button[type=submit]'), async () => {
        const { kek } = await C.deriveKeys(pw, state.account.kdfSalt, C.PW_ITERATIONS);
        let key;
        try { ({ key } = await C.unwrapDek(kek, state.account.wrappedDekPw)); } catch { throw new Error('Wrong password'); }
        await enterApp(state.account, key);
      });
    } catch (err) {
      $('#unlock-error').textContent = err.message;
    }
  };
}

async function enterApp(account, key) {
  await keySet({ username: account.username, key });
  state.account = account;
  state.dek = key;
  state.vault = normalizeVault(await C.decryptJson(key, account.vault));
  state.tab = 'today';
  navigator.storage?.persist?.().catch(() => {});
  await refreshPushState();
  syncReminders();
  render();
}

async function logout() {
  closeSheet();
  await disablePush();
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  await keyDel().catch(() => {});
  navigator.clearAppBadge?.().catch(() => {});
  showAuth('login');
}

const svg = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const TABS = [
  { id: 'today', label: 'Today', icon: svg('<path d="M12 3.5c3 3.6 6 7 6 10.3A6 6 0 0 1 6 13.8C6 10.5 9 7.1 12 3.5Z"/>') },
  { id: 'calendar', label: 'Calendar', icon: svg('<rect x="3.5" y="5" width="17" height="15" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/>') },
  { id: 'history', label: 'History', icon: svg('<path d="M4 19V9M10 19V5M16 19v-7M22 19H2"/>') },
  { id: 'settings', label: 'Settings', icon: svg('<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>') },
];

function render() {
  if (!state.vault) return;
  updateBadge();
  $app.className = 'app';
  const views = { today: viewToday, calendar: viewCalendar, history: viewHistory, settings: viewSettings };
  $app.innerHTML = `${views[state.tab]()}
    <nav class="nav" aria-label="Main"><div class="nav-inner">
      ${TABS.map((t) => `
        <button data-action="tab" data-tab="${t.id}" class="${state.tab === t.id ? 'active' : ''}" ${state.tab === t.id ? 'aria-current="page"' : ''}>
          ${t.icon}<span>${t.label}</span></button>`).join('')}
    </div></nav>`;
}

function banners() {
  if (isIOS && !isStandalone()) {
    return `<div class="notice"><b>Get reminders on your iPhone</b>Add Period Tracker to your Home Screen to turn on notifications.
      <div><button class="link" data-action="install-help">Show me how</button></div></div>`;
  }
  if (pushSupported() && !state.subscribed && state.vault.settings.remindersEnabled) {
    return `<div class="notice"><b>Reminders are off on this device</b>Turn on notifications to get a heads-up before your period.
      <div><button class="link" data-action="enable-push">Turn on reminders</button></div></div>`;
  }
  return '';
}

const RING_RADIUS = 92;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function ringMarkup(progress, ongoing, big, label) {
  const offset = RING_CIRCUMFERENCE * (1 - Math.min(1, Math.max(0, progress)));
  return `<div class="ring" role="img" aria-label="${esc(`${big} ${label}`)}">
    <svg viewBox="0 0 208 208">
      <circle class="ring-track" cx="104" cy="104" r="${RING_RADIUS}" fill="none" stroke-width="10"/>
      <circle class="ring-fill${ongoing ? ' period' : ''}" cx="104" cy="104" r="${RING_RADIUS}" fill="none" stroke-width="10" stroke-linecap="round"
        stroke-dasharray="${RING_CIRCUMFERENCE.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}"/>
    </svg>
    <div class="inner"><span class="big">${big}</span><span class="label">${label}</span></div>
  </div>`;
}

function todaySummary(p, today) {
  if (!p.hasData) return { big: '–', label: 'No periods logged yet', status: 'Log your last period to get started', tag: '' };
  if (p.ongoing) {
    return {
      big: `Day ${p.cycleDay}`, label: 'of your period',
      status: p.lastEnd ? `Ends ${fmt(p.lastEnd)}` : 'Log the end date when it finishes',
      tag: '<span class="phase-tag period">Period</span>',
    };
  }
  let tag = '';
  if (today === p.ovulation) tag = '<span class="phase-tag">Estimated ovulation day</span>';
  else if (today >= p.fertileStart && today <= p.fertileEnd) tag = '<span class="phase-tag">Fertile window (estimate)</span>';
  if (p.daysUntil > 0) {
    return { big: String(p.daysUntil), label: p.daysUntil === 1 ? 'day until next period' : 'days until next period', status: `Cycle day ${p.cycleDay}`, tag };
  }
  if (p.daysUntil === 0) return { big: 'Today', label: 'period expected', status: `Cycle day ${p.cycleDay}`, tag };
  return { big: String(-p.daysUntil), label: -p.daysUntil === 1 ? 'day late' : 'days late', status: `Cycle day ${p.cycleDay}`, tag };
}

function viewToday() {
  const today = todayStr();
  const p = predict(state.vault.periods, today);
  const { big, label, status, tag } = todaySummary(p, today);
  const progress = p.hasData ? Math.min(1, p.cycleDay / p.avgCycle) : 0;
  const canEnd = p.hasData && p.ongoing && !p.lastEnd;
  return `
    <h1>${fmt(today, { weekday: 'long', month: 'long', day: 'numeric' })}</h1>
    ${banners()}
    <div class="card hero">
      ${tag}
      ${ringMarkup(progress, p.hasData && p.ongoing, big, label)}
      <div class="status">${status}</div>
      ${p.hasData && !p.ongoing ? `<p class="muted small">${p.daysUntil < 0 ? 'Was expected' : 'Next period around'} ${fmtShort(p.nextStart)}</p>` : ''}
      <div class="actions">
        ${canEnd
          ? `<button class="btn" data-action="log-end" data-date="${today}">Period ended today</button>`
          : `<button class="btn" data-action="log-start" data-date="${today}">Period started today</button>`}
        <button class="btn ghost" data-action="add-past">Log a different day</button>
      </div>
    </div>
    ${p.hasData ? `
    <div class="stats">
      <div class="stat"><div class="v">${p.avgCycle} days</div><div class="k">Average cycle${p.cyclesUsed ? '' : ' (default)'}</div></div>
      <div class="stat"><div class="v">${p.avgLen} days</div><div class="k">Average period</div></div>
      <div class="stat"><div class="v">${fmt(p.nextStart)}</div><div class="k">${p.daysUntil < 0 && !p.ongoing ? 'Expected (late)' : 'Next period'}</div></div>
      <div class="stat"><div class="v">${fmtRange(p.fertileStart, p.fertileEnd)}</div><div class="k">Fertile window</div></div>
    </div>
    <p class="small muted center">${p.cyclesUsed
      ? `Based on your last ${plural(p.cyclesUsed, 'cycle')}.`
      : 'Log a couple more periods for personalized predictions.'} Estimates only; not for birth control.</p>` : ''}`;
}

function calendarMarks() {
  const today = todayStr();
  const p = predict(state.vault.periods, today);
  const marks = new Map();
  const set = (d, cls) => { if (!marks.has(d)) marks.set(d, cls); };
  for (const per of state.vault.periods) {
    const [s, e] = periodRange(per, p.avgLen);
    for (let d = s; d <= e; d++) marks.set(d, 'period');
  }
  if (p.hasData) {
    const last = toDays(p.lastStart);
    const t = toDays(today);
    for (let k = 1; k <= 6; k++) {
      const next = last + p.avgCycle * k;
      for (let d = next; d < next + p.avgLen; d++) if (d > t || k > 1 || !p.ongoing) set(d, 'predicted');
      set(next - 14, 'ovulation');
      for (let d = next - 19; d <= next - 13; d++) set(d, 'fertile');
    }
  }
  return marks;
}

function viewCalendar() {
  if (!state.calMonth) { const d = new Date(); state.calMonth = new Date(d.getFullYear(), d.getMonth(), 1); }
  const m = state.calMonth;
  const year = m.getFullYear();
  const month = m.getMonth();
  const first = new Date(year, month, 1).getDay();
  const daysIn = new Date(year, month + 1, 0).getDate();
  const today = todayStr();
  const marks = calendarMarks();
  let cells = '';
  for (let i = 0; i < first; i++) cells += '<span class="day other"></span>';
  for (let d = 1; d <= daysIn; d++) {
    const ds = `${year}-${pad(month + 1)}-${pad(d)}`;
    const cls = [marks.get(toDays(ds)) || '', ds === today ? 'today' : ''].join(' ');
    cells += `<button class="day ${cls}" data-action="day" data-date="${ds}" aria-label="${esc(fmtLong(ds))}">${d}</button>`;
  }
  const monthName = m.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const dows = ['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d) => `<span class="cal-dow">${d}</span>`).join('');
  const viewingCurrentMonth = today.slice(0, 7) === `${year}-${pad(month + 1)}`;

  return `
    <h1>Calendar</h1>
    <div class="card">
      <div class="cal-head">
        <button data-action="cal-prev" aria-label="Previous month">‹</button>
        <div class="title">${monthName}</div>
        <button data-action="cal-next" aria-label="Next month">›</button>
      </div>
      <div class="cal-grid">${dows}${cells}</div>
      <div class="legend">
        <span><i class="period"></i>Period</span>
        <span><i class="predicted"></i>Predicted</span>
        <span><i class="fertile"></i>Fertile window</span>
        <span><i class="ovulation"></i>Ovulation</span>
      </div>
      <p class="small muted" style="margin:12px 0 0">Select a day to log your period.${viewingCurrentMonth ? '' : ' <button class="link" data-action="cal-today">Back to today</button>'}</p>
    </div>`;
}

function cycleStats() {
  const cycles = cycleLengths(state.vault.periods);
  const lengths = state.vault.periods.filter((p) => p.end).map((p) => toDays(p.end) - toDays(p.start) + 1);
  return {
    cycleCount: cycles.length,
    avgCycle: cycles.length ? average(cycles) : null,
    shortest: cycles.length ? Math.min(...cycles) : null,
    longest: cycles.length ? Math.max(...cycles) : null,
    avgLength: lengths.length ? average(lengths) : null,
  };
}

function viewHistory() {
  const stats = cycleStats();
  const days = (n) => (n === null ? '–' : plural(n, 'day'));
  const sorted = [...state.vault.periods].sort((a, b) => (a.start < b.start ? 1 : -1));
  const items = sorted.map((per, i) => {
    const len = per.end ? toDays(per.end) - toDays(per.start) + 1 : null;
    const cycle = i > 0 ? toDays(sorted[i - 1].start) - toDays(per.start) : null;
    return `<button class="history-item" data-action="edit-period" data-id="${esc(per.id)}">
      <span><span class="d">${fmt(per.start, { month: 'short', day: 'numeric', year: 'numeric' })}${per.end ? ` – ${fmt(per.end)}` : ''}</span>
      <span class="small muted" style="display:block">${len ? plural(len, 'day') : 'No end date'}${cycle ? ` · ${cycle}-day cycle` : ''}${per.notes ? ' · Has notes' : ''}</span></span>
      <span class="chev" aria-hidden="true">›</span></button>`;
  }).join('');

  return `
    <h1>History</h1>
    <div class="stats">
      <div class="stat"><div class="v">${days(stats.avgCycle)}</div><div class="k">Average cycle</div></div>
      <div class="stat"><div class="v">${days(stats.avgLength)}</div><div class="k">Average period</div></div>
      <div class="stat"><div class="v">${days(stats.shortest)}</div><div class="k">Shortest cycle</div></div>
      <div class="stat"><div class="v">${days(stats.longest)}</div><div class="k">Longest cycle</div></div>
    </div>
    <h2>Logged periods</h2>
    <div class="card">${items || '<p class="muted small">No periods logged yet.</p>'}
      <button class="btn secondary" data-action="add-past">Add a period</button>
      ${sorted.length ? '<button class="btn ghost" data-action="export-csv">Export as CSV</button>' : ''}
    </div>`;
}

function exportCsv() {
  const quote = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['start', 'end', 'length_days', 'notes']];
  for (const p of [...state.vault.periods].sort((a, b) => (a.start < b.start ? -1 : 1))) {
    rows.push([p.start, p.end || '', p.end ? toDays(p.end) - toDays(p.start) + 1 : '', p.notes]);
  }
  const blob = new Blob([rows.map((r) => r.map(quote).join(',')).join('\n')], { type: 'text/csv' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'period-tracker-export.csv';
  link.click();
  URL.revokeObjectURL(link.href);
}

function notificationControls() {
  if (isIOS && !isStandalone()) {
    return `<p class="small">To get reminders on iPhone, add Period Tracker to your Home Screen first.</p>
      <button class="btn" data-action="install-help">Show me how</button>`;
  }
  if (!pushSupported()) return '<p class="small muted">This browser doesn\'t support notifications.</p>';
  if (state.subscribed) {
    return `<div class="row"><span>This device</span><span class="pill on">On</span></div>
      <button class="btn secondary" data-action="test-push">Send a test notification</button>
      <button class="btn ghost" data-action="disable-push">Turn off on this device</button>`;
  }
  return `<div class="row"><span>This device</span><span class="pill">Off</span></div>
    <button class="btn" data-action="enable-push">Turn on reminders</button>`;
}

function viewSettings() {
  const s = state.vault.settings;
  const opt = (vals, cur, label) => vals.map((v) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${label(v)}</option>`).join('');
  const hourLabel = (h) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' });
  const sw = (key, label) => `<label class="switch"><input type="checkbox" data-setting="${key}" aria-label="${esc(label)}" ${s[key] ? 'checked' : ''}><span></span></label>`;
  const toggleRow = (key, label, hint = '') => `<div class="row"><span>${label}${hint ? `<span class="hint">${hint}</span>` : ''}</span>${sw(key, label)}</div>`;

  return `
    <h1>Settings</h1>
    <h2>Notifications</h2>
    <div class="card">${notificationControls()}</div>

    <h2>Reminders</h2>
    <div class="card">
      ${toggleRow('remindersEnabled', 'Send reminders')}
      <div class="row"><span>Notification content<span class="hint">Discreet hides details on the lock screen.</span></span>
        <select data-setting="notifStyle" data-type="string" aria-label="Notification content">${opt(['plain', 'discreet'], s.notifStyle, (v) => ({ plain: 'Detailed', discreet: 'Discreet' }[v]))}</select></div>
      <div class="row"><span>Time of day</span>
        <select data-setting="sendHour" aria-label="Time of day">${opt([...Array(24).keys()], s.sendHour, hourLabel)}</select></div>
    </div>

    <h2>Which reminders</h2>
    <div class="card">
      <div class="row"><span>Before your period</span>
        <select data-setting="daysBefore" aria-label="Days before">${opt([0, 1, 2, 3, 4, 5, 7], s.daysBefore, (v) => (v ? `${plural(v, 'day')} before` : 'Off'))}</select></div>
      ${toggleRow('remindOnDay', 'On the expected start day')}
      <div class="row"><span>If your period is late</span>
        <select data-setting="lateDays" aria-label="Late reminder">${opt([0, 1, 2, 3, 5, 7], s.lateDays, (v) => (v ? `After ${plural(v, 'day')}` : 'Off'))}</select></div>
      ${toggleRow('endReminder', 'Log the end of your period')}
      ${toggleRow('fertileStart', 'Fertile window starts')}
      ${toggleRow('ovulationReminder', 'Estimated ovulation day')}
      ${toggleRow('fertileOver', 'Fertile window ends')}
      ${toggleRow('fertileBadge', 'App icon badge', 'Shows a badge on the app icon during your fertile window.')}
    </div>

    <h2>Account</h2>
    <div class="card">
      <div class="row"><span>Username</span><span class="muted">${esc(state.account.username)}</span></div>
      <div class="row"><button class="btn secondary" data-action="change-password">Change password</button></div>
      <div class="row"><button class="btn ghost" data-action="export-csv">Export data as CSV</button></div>
      <div class="row"><button class="btn ghost" data-action="logout">Sign out</button></div>
      <div class="row"><button class="btn danger" data-action="delete-account">Delete account</button></div>
    </div>

    <h2>Privacy</h2>
    <div class="card small muted">
      <p>Your periods, notes and settings are encrypted on your device before they're saved, and only your password or recovery code can unlock them. The server stores encrypted data and the times your reminders should be sent, nothing else.</p>
      <p>Predictions are estimates based on your history. They aren't medical advice or birth control.</p>
    </div>
    <footer class="page-footer"><p>Built by Jaden Aguilon · <a href="${PROJECTS_URL}">← Back to projects</a></p></footer>`;
}

function daySheet(date) {
  const today = todayStr();
  const mark = calendarMarks().get(toDays(date));
  const inPeriod = findPeriodOn(date);
  const endable = periodToEnd(date);
  const info = { period: 'Period', predicted: 'Predicted period', fertile: 'Fertile window (estimate)', ovulation: 'Estimated ovulation' }[mark] || '';
  let actions = '';
  if (date > today) {
    actions = '<p class="muted small">You can log periods for today or earlier.</p>';
  } else if (inPeriod) {
    if (date !== inPeriod.start && inPeriod.end !== date) actions += `<button class="btn" data-action="log-end" data-date="${date}">Period ended this day</button>`;
    actions += `<button class="btn secondary" data-action="edit-period" data-id="${esc(inPeriod.id)}">Edit this period</button>`;
  } else {
    actions += `<button class="btn" data-action="log-start" data-date="${date}">Period started this day</button>`;
    if (endable && (!endable.end || endable.end < date)) {
      actions += `<button class="btn secondary" data-action="log-end" data-date="${date}">Period ended this day</button>`;
    }
  }
  openSheet(`<h3>${fmtLong(date)}</h3><p class="sub">${info || '&nbsp;'}</p>${actions}
    <button class="btn ghost" data-action="close-sheet">Cancel</button>`);
}

function periodSheet(id) {
  const per = id ? state.vault.periods.find((p) => p.id === id) : null;
  openSheet(`
    <h3>${per ? 'Edit period' : 'Add a period'}</h3>
    <p class="sub">${per ? '&nbsp;' : 'Log a past or current period.'}</p>
    <form id="period-form">
      <label class="field"><span>Start date</span><input type="date" name="start" max="${todayStr()}" value="${per ? per.start : ''}" required></label>
      <label class="field"><span>End date (optional)</span><input type="date" name="end" max="${todayStr()}" value="${per?.end || ''}"></label>
      <label class="field"><span>Notes (optional)</span><textarea name="notes" maxlength="1000" placeholder="Flow, symptoms, mood">${esc(per?.notes || '')}</textarea></label>
      <p class="error" id="period-error"></p>
      <button class="btn" type="submit">Save</button>
      ${per ? `<button class="btn danger" type="button" data-action="confirm-delete-period" data-id="${esc(per.id)}">Delete period</button>` : ''}
      <button class="btn ghost" type="button" data-action="close-sheet">Cancel</button>
    </form>`, (sheet) => {
    const form = $('#period-form', sheet);
    form.onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(form));
      const end = f.end || null;
      const err = validatePeriod(f.start, end, per?.id);
      if (err) { $('#period-error', sheet).textContent = err; return; }
      if (per) Object.assign(per, { start: f.start, end, notes: f.notes.trim() });
      else state.vault.periods.push({ id: newId(), start: f.start, end, notes: f.notes.trim() });
      closeSheet();
      await save('Saved');
    };
  });
}

function confirmDeletePeriod(id) {
  const per = state.vault.periods.find((p) => p.id === id);
  if (!per) return;
  openSheet(`<h3>Delete this period?</h3><p class="sub">${fmt(per.start)}${per.end ? ` – ${fmt(per.end)}` : ''}</p>
    <button class="btn destructive" data-action="delete-period" data-id="${esc(id)}">Delete</button>
    <button class="btn ghost" data-action="close-sheet">Cancel</button>`);
}

function passwordSheet() {
  openSheet(`
    <h3>Change password</h3><p class="sub">Your recovery code keeps working.</p>
    <form id="pw-form">
      <input type="text" name="username" value="${esc(state.account.username)}" autocomplete="username" hidden>
      <label class="field"><span>Current password</span><input type="password" name="current" autocomplete="current-password" required></label>
      <label class="field"><span>New password</span><input type="password" name="password" autocomplete="new-password" minlength="8" required></label>
      <label class="field"><span>Confirm new password</span><input type="password" name="confirm" autocomplete="new-password" minlength="8" required></label>
      <p class="error" id="pw-error"></p>
      <button class="btn" type="submit">Change password</button>
      <button class="btn ghost" type="button" data-action="close-sheet">Cancel</button>
    </form>`, (sheet) => {
    const form = $('#pw-form', sheet);
    form.onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(form));
      try {
        await busy(form.querySelector('button[type=submit]'), async () => {
          if (f.password !== f.confirm) throw new Error("New passwords don't match");
          const cur = await C.deriveKeys(f.current, state.account.kdfSalt, C.PW_ITERATIONS);
          let raw;
          try { ({ raw } = await C.unwrapDek(cur.kek, state.account.wrappedDekPw)); } catch { throw new Error('Current password is wrong'); }
          const fields = await C.rewrapForPassword(raw, f.password);
          await api('/api/password', { method: 'PUT', body: { currentAuthKey: cur.authKey, ...fields } });
          Object.assign(state.account, { kdfSalt: fields.kdfSalt, wrappedDekPw: fields.wrappedDekPw });
        });
        closeSheet();
        toast('Password changed. Other devices will need to sign in again.');
      } catch (err) {
        $('#pw-error', sheet).textContent = err.message;
      }
    };
  });
}

function deleteAccountSheet() {
  openSheet(`
    <h3>Delete account</h3>
    <p class="sub">This permanently deletes your account and all your data. It can't be undone.</p>
    <form id="del-form">
      <label class="field"><span>Type <b>${esc(state.account.username)}</b> to confirm</span>
        <input type="text" name="confirm" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" required></label>
      <p class="error" id="del-error"></p>
      <button class="btn destructive" type="submit">Delete my account</button>
      <button class="btn ghost" type="button" data-action="close-sheet">Cancel</button>
    </form>`, (sheet) => {
    const form = $('#del-form', sheet);
    form.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await busy(form.querySelector('button[type=submit]'), async () => {
          const confirm = String(new FormData(form).get('confirm')).trim().toLowerCase();
          if (confirm !== state.account.username) throw new Error('Type your username exactly to confirm');
          await disablePush();
          await api('/api/account', { method: 'DELETE', body: { confirm } });
          await keyDel().catch(() => {});
        });
        closeSheet();
        showAuth('signup');
        toast('Your account was deleted');
      } catch (err) {
        $('#del-error', sheet).textContent = err.message;
      }
    };
  });
}

const shiftCalendarMonth = (delta) => {
  state.calMonth = new Date(state.calMonth.getFullYear(), state.calMonth.getMonth() + delta, 1);
  render();
};

const actions = {
  'auth-mode': (el) => showAuth(el.dataset.mode),
  'show-recover': () => showRecover(),
  'copy-code': async (el) => {
    try { await navigator.clipboard.writeText(el.dataset.code); toast('Copied'); } catch { toast('Select the code and copy it'); }
  },
  tab: (el) => { state.tab = el.dataset.tab; render(); window.scrollTo(0, 0); },
  'log-start': (el) => logStart(el.dataset.date),
  'log-end': (el) => logEnd(el.dataset.date),
  'add-past': () => periodSheet(null),
  'edit-period': (el) => periodSheet(el.dataset.id),
  'confirm-delete-period': (el) => confirmDeletePeriod(el.dataset.id),
  'delete-period': async (el) => {
    state.vault.periods = state.vault.periods.filter((p) => p.id !== el.dataset.id);
    closeSheet();
    await save('Deleted');
  },
  day: (el) => daySheet(el.dataset.date),
  'cal-prev': () => shiftCalendarMonth(-1),
  'cal-next': () => shiftCalendarMonth(1),
  'cal-today': () => { state.calMonth = null; render(); },
  'close-sheet': () => closeSheet(),
  'install-help': () => showInstallSheet(),
  'enable-push': (el) => busy(el, () => enablePush().catch((e) => toast(e.message))),
  'disable-push': async () => { await disablePush(); toast('Reminders turned off on this device'); render(); },
  'test-push': (el) => busy(el, async () => {
    try {
      const r = await api('/api/test-push', { method: 'POST' });
      toast(`Sent to ${plural(r.sent, 'device')}`);
    } catch (e) {
      toast(e.data?.total === 0 ? 'No devices have reminders turned on' : e.message);
    }
  }),
  'change-password': () => passwordSheet(),
  'export-csv': () => exportCsv(),
  'delete-account': () => deleteAccountSheet(),
  logout: () => logout(),
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  const fn = actions[el.dataset.action];
  if (fn) { e.preventDefault(); fn(el, e); }
});

document.addEventListener('change', async (e) => {
  const el = e.target.closest('[data-setting]');
  if (!el || !state.vault) return;
  state.vault.settings[el.dataset.setting] = el.type === 'checkbox' ? el.checked : el.dataset.type === 'string' ? el.value : Number(el.value);
  await save('Saved');
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.vault && $('#sheet').hidden) render();
});

async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register(`${BASE}/sw.js`, { scope: `${BASE}/` }).catch(() => {});
  try {
    state.config = await api('/api/config');
  } catch {
    $app.innerHTML = '<div class="card center" style="margin-top:30vh">Couldn\'t connect. Check your internet connection and reopen the app.</div>';
    return;
  }
  let me;
  try {
    me = await api('/api/me');
  } catch {
    return showAuth('login');
  }
  state.account = me;
  const stored = await keyGet().catch(() => null);
  if (stored?.key && stored.username === me.username) {
    try {
      await enterApp(me, stored.key);
      return;
    } catch { /* key doesn't match (e.g. password reset elsewhere); ask again */ }
  }
  showUnlock();
}
boot();
