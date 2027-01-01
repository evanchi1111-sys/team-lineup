// 專屬連結（單打賽、雙打賽、團體賽、選手資料庫、英雄榜共用）
// 連結長這樣：https://…/singles-tournament/#k=密鑰。密鑰記在瀏覽器裡，同一個瀏覽器五個頁面都能用。
// 真正的保護在資料庫（supabase/view-key-*.sql）；這裡負責帶上密鑰、換取照片臨時網址、鎖住畫面與分享連結。
import { ORGANIZER_EMAIL } from './config.js';

const STORE_KEY = 'tt-view-key';
const PHOTO_CACHE = 'tt-photo-urls';
const SIGN_SECONDS = 24 * 3600; // 照片臨時網址的有效時間
const RENEW_BEFORE = 2 * 3600 * 1000; // 剩不到 2 小時就換新的
const BUCKETS = ['people-photos', 'sg-photos', 'event-media'];

const storage = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* 無痕模式等情況：只在這一頁有效 */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* 忽略 */ } },
};
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const hashKey = () => new URLSearchParams(location.hash.slice(1)).get('k') || '';

let sb = null;
let key = '';
let status = { ok: false, enforced: false, organizer: false, topic: null };
let locked = false;
const never = () => new Promise(() => {}); // 畫面已鎖住：停在這裡，不讓各頁面繼續處理

// ---------------------------------------------------------------- 連線：每次讀寫都帶上密鑰

// 隊伍登入、讀取等不會改到資料的函式，不用通知別人
const READ_ONLY_RPC = new Set(['tt_access', 'tt_key_rotate', 'tl_public_lineups', 'tl_team_login', 'tl_team_data', 'tl_admin_passcodes']);

async function fetchWithKey(input, init = {}) {
  const url = typeof input === 'string' ? input : input.url || String(input);
  if (!key || !/\/(rest|storage)\/v1\//.test(url)) return noteWrite(url, init, await fetch(input, init));
  const headers = new Headers(init.headers);
  headers.set('x-view-key', key);
  return noteWrite(url, init, await fetch(input, { ...init, headers }));
}

function noteWrite(url, init, res) {
  const method = (init.method || 'GET').toUpperCase();
  const m = url.match(/\/rest\/v1\/(rpc\/)?(\w+)/);
  if (res.ok && m && method !== 'GET' && method !== 'HEAD') {
    if (!m[1]) notify(m[2]);
    else if (!READ_ONLY_RPC.has(m[2])) notify('tl_matches');
  }
  return res;
}

// 取代原本的 createClient：確認可以看之後才回傳連線；不能看就鎖住畫面
export async function openAccess(createClient, url, anonKey) {
  const fromLink = hashKey();
  const saved = storage.get(STORE_KEY) || '';
  key = fromLink || saved;
  sb = createClient(url, anonKey, { global: { fetch: fetchWithKey } });
  await ask();
  if (!status.ok && fromLink && saved && saved !== fromLink) { // 點到舊連結，但這個瀏覽器已經有新的密鑰
    key = saved;
    await ask();
  }
  if (status.ok && key) storage.set(STORE_KEY, key);
  // 換了連結或登出主辦時，重新確認一次
  window.addEventListener('hashchange', () => { if (hashKey() && hashKey() !== key) location.reload(); });
  sb.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') setTimeout(() => checkAccess().catch(() => {}), 0);
  });
  await gate();
  return sb;
}

// 向資料庫詢問目前的狀態。連線失敗時沿用上一次的結果，由各頁面自己顯示錯誤
async function ask() {
  const { data, error } = await sb.rpc('tt_access');
  if (error) {
    if (error.code === 'PGRST202') status = { ok: false, enforced: false, organizer: false, topic: null }; // 資料庫還沒升級：照舊公開
    return;
  }
  status = data;
  if (data.key && data.key !== key) { key = data.key; storage.set(STORE_KEY, key); } // 主辦登入後自動取得目前的密鑰
  joinChannels();
}

async function gate() {
  if (status.ok || !status.enforced) return;
  lock();
  await never();
}

// 各頁面每次重抓資料時呼叫：連結被更換後，已經開著的頁面也會鎖住
export async function checkAccess() {
  if (locked) await never();
  await ask();
  await gate();
}

// ---------------------------------------------------------------- 照片臨時網址

const photoPath = (url) => String(url || '').match(new RegExp(`/object/public/(${BUCKETS.join('|')})/([^?#]+)`));
const photos = (() => { // { "空間/檔名": [臨時網址, 到期時間] }
  try {
    const all = JSON.parse(storage.get(PHOTO_CACHE) || '{}');
    return Object.fromEntries(Object.entries(all).filter(([, v]) => v[1] > Date.now()));
  } catch { return {}; }
})();

// 先把要顯示的照片一次換好臨時網址；重複使用到快過期為止，瀏覽器才能沿用已下載的照片
export async function signPhotos(urls) {
  if (!sb || !status.ok) return;
  const need = {};
  for (const url of new Set(urls)) {
    const m = photoPath(url);
    if (!m) continue;
    const path = decodeURIComponent(m[2]);
    if ((photos[`${m[1]}/${path}`]?.[1] || 0) - Date.now() < RENEW_BEFORE) (need[m[1]] ||= new Set()).add(path);
  }
  if (!Object.keys(need).length) return;
  const until = Date.now() + SIGN_SECONDS * 1000;
  await Promise.all(Object.entries(need).map(async ([bucket, paths]) => {
    const { data } = await sb.storage.from(bucket).createSignedUrls([...paths], SIGN_SECONDS);
    for (const r of data || []) if (r.signedUrl) photos[`${bucket}/${r.path}`] = [r.signedUrl, until];
  }));
  storage.set(PHOTO_CACHE, JSON.stringify(photos));
}

// 資料庫存的是固定網址，顯示時才換成臨時網址。已關閉公開又換不到時回傳空字串（改顯示姓名）
export function photoSrc(url) {
  const m = photoPath(url);
  if (!m) return url || '';
  const hit = photos[`${m[1]}/${decodeURIComponent(m[2])}`];
  if (hit && hit[1] > Date.now()) return hit[0];
  return status.enforced ? '' : url;
}

// ---------------------------------------------------------------- 即時通知：只說「哪個資料表有更新」，不含內容

let sub = null; // { tables, onChange, onStatus }
let channel = null;
let channelTopic = null;
let legacy = null; // 還沒關閉公開前，同時接收舊版網頁的更新

export function subscribeChanges(tables, onChange, onStatus = () => {}) {
  sub = { tables, onChange, onStatus };
  joinChannels();
  return () => { sub = null; if (channel) sb.removeChannel(channel); if (legacy) sb.removeChannel(legacy); channel = legacy = channelTopic = null; };
}

function joinChannels() {
  if (!sub) return;
  if (status.topic && status.topic !== channelTopic) {
    if (channel) sb.removeChannel(channel);
    channelTopic = status.topic;
    channel = sb.channel(channelTopic)
      .on('broadcast', { event: 'changed' }, ({ payload }) => {
        if (payload?.t?.some((t) => t === '*' || sub?.tables.includes(t))) sub.onChange();
      })
      .subscribe((s) => sub?.onStatus(s));
  }
  if (!status.enforced && !legacy) {
    const withTopic = !!status.topic;
    legacy = sb.channel('tt-tables');
    for (const table of sub.tables) legacy.on('postgres_changes', { event: '*', schema: 'public', table }, () => sub?.onChange());
    legacy.subscribe((s) => { if (!withTopic) sub?.onStatus(s); });
  } else if (status.enforced && legacy) {
    sb.removeChannel(legacy);
    legacy = null;
  }
}

let changed = new Set();
let notifyTimer;
function notify(table) {
  changed.add(table);
  clearTimeout(notifyTimer);
  notifyTimer = setTimeout(() => { sendNotice([...changed]); changed = new Set(); }, 120);
}
const sendNotice = (t) => channel?.send({ type: 'broadcast', event: 'changed', payload: { t } });

// ---------------------------------------------------------------- 鎖住的畫面

const css = `
  .tt-locked > :not(.tt-lock):not(script) { display: none !important; }
  .tt-lock { min-height: 100dvh; display: grid; place-items: center; padding: 24px 16px; box-sizing: border-box; background: #eef3f9; color: #14284a; }
  .tt-lock-card { width: min(400px, 100%); box-sizing: border-box; padding: 32px 24px; border-radius: 18px; background: #fff; box-shadow: 0 12px 40px rgba(20, 40, 74, .12); text-align: center; }
  .tt-lock-card img { width: 72px; height: 72px; }
  .tt-lock-card h1 { margin: 14px 0 8px; font-size: 22px; line-height: 1.4; }
  .tt-lock-card p { margin: 0 0 18px; color: #4c5d78; font-size: 15px; line-height: 1.7; }
  .tt-btn { min-height: 44px; padding: 0 18px; border: 1px solid #c5d2e4; border-radius: 10px; background: #fff; color: #14284a; font: inherit; font-size: 15px; font-weight: 700; cursor: pointer; }
  .tt-btn.main { border-color: #3071b9; background: #3071b9; color: #fff; }
  .tt-btn.warn { border-color: #e2b4b4; color: #b42318; }
  .tt-btn:focus-visible, .tt-field:focus-visible { outline: 3px solid #fbce00; outline-offset: 2px; }
  .tt-btn:disabled { opacity: .6; cursor: default; }
  .tt-lock form { display: grid; gap: 12px; text-align: left; }
  .tt-lock form[hidden] { display: none; }
  .tt-lock label, .tt-share label { display: grid; gap: 6px; font-size: 14px; font-weight: 700; }
  .tt-field { width: 100%; min-height: 44px; box-sizing: border-box; padding: 0 12px; border: 1px solid #c5d2e4; border-radius: 10px; background: #fff; color: #14284a; font: inherit; font-size: 16px; }
  .tt-err { margin: 0 !important; color: #b42318 !important; font-size: 14px !important; }
  .sitenav .tt-nav { position: sticky; right: 0; flex: none; margin-left: auto; padding: 0 14px; border: 0; background: #14284a; color: #fbce00; font: inherit; font-size: 13px; font-weight: 700; white-space: nowrap; cursor: pointer; }
  .sitenav .tt-nav:focus-visible { outline: 2px solid #fbce00; outline-offset: -2px; }
  .tt-share { width: min(440px, calc(100% - 32px)); box-sizing: border-box; padding: 24px; border: 0; border-radius: 18px; background: #fff; color: #14284a; }
  .tt-share::backdrop { background: rgba(10, 22, 44, .55); }
  .tt-share h2 { margin: 0 0 6px; font-size: 20px; }
  .tt-share p { margin: 0 0 16px; color: #4c5d78; font-size: 14px; line-height: 1.7; }
  .tt-share .tt-row { display: grid; gap: 14px; margin-bottom: 16px; }
  .tt-share .tt-acts { display: flex; flex-wrap: wrap; gap: 10px; }
  .tt-share hr { margin: 20px 0 16px; border: 0; border-top: 1px solid #dde6f1; }
  .tt-share .tt-msg { min-height: 1.7em; margin: 10px 0 0; font-weight: 700; color: #14284a; }`;
function addCss() {
  if (document.getElementById('tt-access-css')) return;
  const el = document.createElement('style');
  el.id = 'tt-access-css';
  el.textContent = css;
  document.head.appendChild(el);
}

function lock() {
  if (locked) return;
  locked = true;
  const hadKey = !!key;
  storage.del(STORE_KEY);
  storage.del(PHOTO_CACHE);
  if (channel) sb.removeChannel(channel);
  addCss();
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  for (const id of ['app', 'modal-root', 'print-area', 'lightbox']) { const el = document.getElementById(id); if (el) el.innerHTML = ''; }
  const el = document.createElement('main');
  el.className = 'tt-lock';
  el.innerHTML = `
    <div class="tt-lock-card">
      <img src="img/logo-192.png" alt="">
      <h1>${hadKey ? '這條連結已經失效' : '請用群組裡的連結開啟'}</h1>
      <p>${hadKey ? '主辦已更換專屬連結，請改點群組裡最新的連結。' : '這個網站只給同事使用。請到群組點專屬連結，之後這個瀏覽器就會記住。'}</p>
      <button type="button" class="tt-btn" data-login>主辦登入</button>
      <form hidden>
        <label>帳號<input class="tt-field" name="email" type="email" required autocomplete="username" value="${esc(ORGANIZER_EMAIL)}"></label>
        <label>密碼<input class="tt-field" name="password" type="password" required autocomplete="current-password"></label>
        <p class="tt-err" role="alert" hidden></p>
        <button class="tt-btn main">登入</button>
      </form>
    </div>`;
  document.body.prepend(el);
  document.body.classList.add('tt-locked');
  const form = el.querySelector('form');
  const open = el.querySelector('[data-login]');
  open.addEventListener('click', () => { open.hidden = true; form.hidden = false; form.password.focus(); });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = form.querySelector('.tt-err');
    const button = form.querySelector('button');
    err.hidden = true;
    button.disabled = true;
    const fail = (text) => { err.textContent = text; err.hidden = false; button.disabled = false; };
    const { error } = await sb.auth.signInWithPassword({ email: form.email.value.trim(), password: form.password.value });
    if (error) return fail(/invalid login/i.test(error.message) ? '帳號或密碼錯誤' : '登入失敗，請檢查網路後再試');
    await ask();
    if (!status.ok) return fail('這個帳號不是主辦帳號');
    if (hashKey()) history.replaceState(null, '', location.pathname + location.search); // 拿掉網址上失效的密鑰
    location.reload();
  });
}

// ---------------------------------------------------------------- 分享連結（主辦）：按鈕放在共用導覽列

const PAGES = [
  ['/singles-tournament/', '單打賽'], ['/DSC-table-tennis/', '雙打賽'], ['/team-lineup/', '團體賽'], ['/players/hall.html', '英雄榜'],
];

document.addEventListener('site-organizer', (e) => {
  if (!e.detail || !sb) return;
  const nav = document.querySelector('.sitenav-inner');
  if (!nav || nav.querySelector('.tt-nav')) return;
  addCss();
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'tt-nav';
  button.textContent = '🔗 分享連結';
  button.addEventListener('click', openShare);
  nav.appendChild(button);
});

async function openShare() {
  await ask();
  const dialog = document.createElement('dialog');
  dialog.className = 'tt-share';
  const ready = status.organizer && key;
  dialog.innerHTML = ready ? `
    <h2>分享專屬連結</h2>
    <p>把連結貼到同事群組。點過一次後，同一個瀏覽器就能看五個頁面。拿到連結的人都看得到，請不要貼到公開的地方。</p>
    <div class="tt-row">
      <label>要開啟的頁面<select class="tt-field" data-page>${PAGES.map(([path, label]) => `<option value="${path}" ${location.pathname === path ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
      <label>連結<input class="tt-field" data-link readonly></label>
    </div>
    <div class="tt-acts"><button type="button" class="tt-btn main" data-copy>複製連結</button><button type="button" class="tt-btn" data-close>關閉</button></div>
    <p class="tt-msg" role="status"></p>
    <hr>
    <p>連結外流時可以更換。更換後舊連結立刻失效，所有人都要改點新連結。</p>
    <button type="button" class="tt-btn warn" data-rotate>更換連結</button>` : `
    <h2>分享專屬連結</h2><p>目前還拿不到連結：資料庫尚未啟用專屬連結，或主辦登入已過期，請重新登入後再試。</p>
    <div class="tt-acts"><button type="button" class="tt-btn" data-close>關閉</button></div>`;
  document.body.appendChild(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('click', (e) => { if (e.target === dialog || e.target.closest('[data-close]')) dialog.close(); });
  dialog.showModal();
  if (!ready) return;
  const page = dialog.querySelector('[data-page]');
  const link = dialog.querySelector('[data-link]');
  const msg = dialog.querySelector('.tt-msg');
  const fill = () => { link.value = `${location.origin}${page.value}#k=${key}`; };
  fill();
  page.addEventListener('change', () => { fill(); msg.textContent = ''; });
  dialog.querySelector('[data-copy]').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(link.value); } catch { link.select(); document.execCommand('copy'); }
    msg.textContent = '已複製，可以貼到群組了';
  });
  dialog.querySelector('[data-rotate]').addEventListener('click', async (e) => {
    if (!confirm('確定更換專屬連結？\n\n舊連結會立刻失效，所有人都要改點新連結。')) return;
    const button = e.target;
    button.disabled = true;
    const { data, error } = await sb.rpc('tt_key_rotate');
    button.disabled = false;
    if (error || !data?.ok) { msg.textContent = data?.error || '更換失敗，請重新登入主辦後再試'; return; }
    await sendNotice(['*']); // 通知開著舊連結的頁面立刻重新確認
    key = data.key;
    storage.set(STORE_KEY, key);
    if (hashKey()) history.replaceState(null, '', location.pathname + location.search);
    await ask();
    fill();
    msg.textContent = '已更換。請複製新連結貼到群組';
  });
}
