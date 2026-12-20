(() => {
'use strict';
/* Cloudwave UI. All remote text is inserted with textContent (never innerHTML). */

// Diagnostics: script errors and CSP violations go to %APPDATA%\Cloudwave\ui.log
const logUi = (m) => { try { fetch('/log', { method: 'POST', body: String(m).slice(0, 2000) }).catch(() => {}); } catch { /* ignore */ } };
window.addEventListener('error', (e) => logUi(`error: ${e.message} @${e.filename}:${e.lineno}:${e.colno}`));
window.addEventListener('unhandledrejection', (e) => logUi(`rejection: ${(e.reason && (e.reason.stack || e.reason.message)) || e.reason}`));
document.addEventListener('securitypolicyviolation', (e) => logUi(`csp: ${e.violatedDirective} blocked ${e.blockedURI}`));

// =============================================================================================
// Utilities
// =============================================================================================
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const SVGNS = 'http://www.w3.org/2000/svg';
const enc = encodeURIComponent;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const num = (v, a, b, d) => { const n = Number(v); return Number.isFinite(n) ? clamp(n, a, b) : d; };

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
function ic(name, cls) {
  const s = document.createElementNS(SVGNS, 'svg');
  s.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
  const u = document.createElementNS(SVGNS, 'use');
  u.setAttribute('href', '#i-' + name);
  s.append(u);
  return s;
}
const setIcon = (el, name) => { const u = el && el.querySelector('use'); if (u) u.setAttribute('href', '#i-' + name); };
const sendIpc = (m) => { try { window.ipc.postMessage(m); } catch { /* not in app shell */ } };
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

function fmtTime(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000), hh = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return hh ? `${hh}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${m}:${String(ss).padStart(2, '0')}`;
}
function fmtCount(n) {
  n = Number(n) || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1e4) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return n.toLocaleString();
}
function fmtDate(s) {
  const d = new Date(s);
  if (!s || isNaN(d)) return '';
  const days = (Date.now() - d) / 864e5;
  if (days < 1) return 'Today';
  if (days < 2) return 'Yesterday';
  if (days < 30) return Math.floor(days) + ' days ago';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
function fmtTotal(tracks) {
  const ms = tracks.reduce((a, t) => a + tDur(t), 0);
  const m = Math.round(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)} hr ${m % 60} min` : `${m} min`;
}

function toast(msg, err) {
  const t = h('div', { class: 'toast' + (err ? ' err' : ''), text: msg });
  $('#toasts').append(t);
  // errors stay up long enough to read, longer ones a bit longer
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, err ? clamp(msg.length * 55, 4200, 9000) : 2400);
}

// =============================================================================================
// Backend calls
// =============================================================================================
async function getJSON(url, opts) {
  const r = await fetch(url, opts);
  const txt = await r.text();
  let data = null;
  try { data = txt ? JSON.parse(txt) : null; } catch { /* non-JSON */ }
  if (!r.ok) {
    const e = new Error((data && (data.error || data.message)) || `HTTP ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return data;
}
const post = (url, body, signal) => getJSON(url, { signal, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
// An expired sign-in is renewed in the background; this is only when that wasn't possible (signed
// out on soundcloud.com too): the backend then has no sign-in left. Said once, not per request.
let toldExpired = false;
const api = (p, m = 'GET', b, signal) => post('/api', { m, p, b }, signal).catch((e) => {
  if (e.status === 401 && e.message === 'not_logged_in' && S.me && !toldExpired) {
    toldExpired = true;
    toast('Your SoundCloud sign-in expired. Restart Cloudwave to sign in again.', true);
  }
  throw e;
});
function pathOf(href) {
  try { const u = new URL(href); return u.hostname === 'api-v2.soundcloud.com' ? u.pathname + u.search : null; } catch { return null; }
}

// =============================================================================================
// Track helpers
// =============================================================================================
// The CDN address of a picture in another size (as SoundCloud gives it, not through /img).
function artRaw(u, size) {
  if (!u || typeof u !== 'string') return '';
  // Generated mix covers (al.sndcdn.com/labs-…) only accept pixel sizes; named ones give HTTP 400.
  if (/^https:\/\/al\.sndcdn\.com\/labs-/.test(u)) size = { large: 't120x120', crop: 't500x500', small: 't67x67', badge: 't67x67', tiny: 't67x67', mini: 't67x67', original: 't500x500' }[size] || size;
  return u.replace(/-(large|t\d+x\d+|crop|original|small|badge|tiny|mini)\.(jpg|png|webp)/, `-${size}.$2`);
}
function artUrl(u, size) {
  const r = artRaw(u, size);
  return r ? '/img?u=' + enc(r) : '';
}
const tArt = (t, size = 't300x300') => artUrl(t && (t.artwork_url || (t.user && t.user.avatar_url)), size);
const tArtist = (t) => (t && ((t.publisher_metadata && t.publisher_metadata.artist) || (t.user && t.user.username))) || '';
const tDur = (t) => (t && (t.full_duration || t.duration)) || 0;
const isTrack = (t) => !!(t && t.title && (t.kind === 'track' || t.kind === undefined));
const plKey = (p) => (p.kind === 'system-playlist' || !p.id ? p.urn : p.id);
function imgEl(src, cls) {
  const i = h('img', { class: cls, alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' });
  if (src) i.src = src;
  i.onerror = () => i.removeAttribute('src');
  return i;
}
async function hydrate(list, signal) {
  const need = [...new Set(list.filter((t) => t && t.id && !t.title).map((t) => t.id))];
  const map = new Map();
  const chunks = [];
  for (let i = 0; i < need.length; i += 50) chunks.push(need.slice(i, i + 50));
  for (let i = 0; i < chunks.length; i += 4) {
    if (signal?.aborted) return [];
    const res = await Promise.all(chunks.slice(i, i + 4).map((c) => api('/tracks?ids=' + c.join(','), 'GET', undefined, signal).catch(() => [])));
    for (const arr of res) (Array.isArray(arr) ? arr : (arr && arr.collection) || []).forEach((t) => map.set(t.id, t));
  }
  return list.map((t) => (t && t.title ? t : map.get(t && t.id))).filter(isTrack);
}
// One key per thing (a track, playlist, mix or person), so repeats can be dropped. SoundCloud's
// lists often repeat items: a song uploaded and reposted, pages that overlap, "recently played"
// entries for every session. Items without an id are never treated as repeats.
function itemKey(x) {
  if (!x || typeof x !== 'object') return null;
  if (typeof x.urn === 'string' && x.urn) return x.urn;
  if (x.id == null) return null;
  return (x.kind || (x._isPl ? 'playlist' : 'item')) + ':' + x.id;
}
function uniqueItems(list, seen = new Set()) {
  return list.filter((x) => { const k = itemKey(x); if (k === null) return true; if (seen.has(k)) return false; seen.add(k); return true; });
}
function pager(first, extract) {
  let next = first, done = false, busy = false;
  const seen = new Set(); // across pages, so infinite scroll never shows the same item twice
  return async () => {
    if (done || busy || !next) return null;
    busy = true;
    try {
      // a page made only of repeats would look like the end of the list, so read on (a little)
      for (let tries = 0; ; tries++) {
        const d = await api(next);
        const raw = (d && d.collection) || [];
        const nh = d && d.next_href ? pathOf(d.next_href) : null;
        if (!nh || !raw.length) done = true; else next = nh;
        const items = uniqueItems(extract(d) || [], seen);
        if (items.length || done || tries >= 3) return items;
      }
    } finally { busy = false; }
  };
}

const colorCache = new Map();
function dominant(src) {
  if (!src) return Promise.resolve(null);
  if (colorCache.has(src)) return colorCache.get(src);
  const p = new Promise((res) => {
    const im = new Image();
    im.decoding = 'async';
    im.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = c.height = 24;
        const x = c.getContext('2d', { willReadFrequently: true });
        x.drawImage(im, 0, 0, 24, 24);
        const d = x.getImageData(0, 0, 24, 24).data;
        let r = 0, g = 0, b = 0, w = 0;
        for (let i = 0; i < d.length; i += 4) {
          const R = d[i], G = d[i + 1], B = d[i + 2], mx = Math.max(R, G, B), mn = Math.min(R, G, B);
          const sat = mx ? (mx - mn) / mx : 0, lum = (mx + mn) / 510;
          const wt = 0.04 + sat * sat * (1 - Math.abs(lum - 0.5) * 1.6);
          r += R * wt; g += G * wt; b += B * wt; w += wt;
        }
        r /= w; g /= w; b /= w;
        const k = clamp(205 / (Math.max(r, g, b) || 1), 0.6, 3);
        res([r, g, b].map((v) => Math.round(clamp(v * k, 0, 255))));
      } catch { res(null); }
    };
    im.onerror = () => res(null);
    im.src = src;
  });
  colorCache.set(src, p);
  if (colorCache.size > 300) colorCache.delete(colorCache.keys().next().value);
  return p;
}

// =============================================================================================
// State + settings
// =============================================================================================
const GEQ_F = [20, 32, 50, 80, 125, 200, 315, 500, 800, 1250, 2000, 3150, 5000, 8000, 12500, 18000];
const GEQ_Q = 2.0;
const FTYPES = ['PK', 'LS', 'HS', 'LP', 'HP', 'NO', 'BP', 'AP'];
const defaultEq = () => ({ enabled: true, limiter: true, mode: 'graphic', preamp: 0, gains: GEQ_F.map(() => 0), filters: [], name: 'Flat' });
function sanitizeFilter(f) {
  if (!f || typeof f !== 'object') return null;
  return { on: f.on !== false, type: FTYPES.includes(f.type) ? f.type : 'PK', f: num(f.f, 10, 22000, 1000), g: num(f.g, -30, 30, 0), q: num(f.q, 0.05, 30, 0.707) };
}
function sanitizeEq(e) {
  const d = defaultEq();
  if (!e || typeof e !== 'object') return d;
  d.enabled = e.enabled !== false;
  d.limiter = e.limiter !== false;
  d.mode = e.mode === 'parametric' ? 'parametric' : 'graphic';
  d.preamp = num(e.preamp, -30, 12, 0);
  d.gains = GEQ_F.map((_, i) => num(e.gains && e.gains[i], -12, 12, 0));
  d.filters = (Array.isArray(e.filters) ? e.filters : []).slice(0, 16).map(sanitizeFilter).filter(Boolean);
  d.name = typeof e.name === 'string' ? e.name.slice(0, 60) : 'Custom';
  return d;
}

// `base` = the same palette in custom-theme form, used as a starting point in the theme editor
const THEMES = [
  { id: 'midnight', name: 'Midnight', sub: 'Cloudwave default', sw: ['#07070b', '#16161f', '#ff5a1f', '#ff2e93'], base: { m: 'dark', r: 14, c: { bg: '#07070b', surface: '#101018', text: '#f4f4f7', accent: '#ff5a1f', accent2: '#ff2e93', star: '#ffffff' } } },
  { id: 'mocha', name: 'Catppuccin Mocha', sub: 'Catppuccin', sw: ['#11111b', '#1e1e2e', '#cba6f7', '#f5c2e7'], base: { m: 'dark', r: 14, c: { bg: '#11111b', surface: '#1e1e2e', text: '#cdd6f4', accent: '#cba6f7', accent2: '#f5c2e7', star: '#f9e2af' } } },
  { id: 'macchiato', name: 'Catppuccin Macchiato', sub: 'Catppuccin', sw: ['#181926', '#24273a', '#c6a0f6', '#f5bde6'], base: { m: 'dark', r: 14, c: { bg: '#181926', surface: '#24273a', text: '#cad3f5', accent: '#c6a0f6', accent2: '#f5bde6', star: '#eed49f' } } },
  { id: 'frappe', name: 'Catppuccin Frappé', sub: 'Catppuccin', sw: ['#232634', '#303446', '#ca9ee6', '#f4b8e4'], base: { m: 'dark', r: 14, c: { bg: '#232634', surface: '#303446', text: '#c6d0f5', accent: '#ca9ee6', accent2: '#f4b8e4', star: '#e5c890' } } },
  { id: 'latte', name: 'Catppuccin Latte', sub: 'Catppuccin (light)', sw: ['#dce0e8', '#eff1f5', '#8839ef', '#ea76cb'], base: { m: 'light', r: 14, c: { bg: '#dce0e8', surface: '#eff1f5', text: '#4c4f69', accent: '#8839ef', accent2: '#ea76cb', star: '#df8e1d' } } },
  { id: 'cyberpunk', name: 'Cyberpunk', sub: 'Neon / Night City', sw: ['#04040a', '#05d9e8', '#fcee0a', '#ff2a6d'], base: { m: 'dark', r: 2, c: { bg: '#04040a', surface: '#0a0a16', text: '#e6fbff', accent: '#fcee0a', accent2: '#ff2a6d', star: '#fcee0a' } } },
  { id: 'scenecore', name: 'Scenecore', sub: 'Hot pink, lime and zebra', sw: ['#0b0a0d', '#ff2fa3', '#7dff3a', '#2de2ff'], base: { m: 'dark', r: 10, c: { bg: '#0b0a0d', surface: '#16131a', text: '#fff0fa', accent: '#ff2fa3', accent2: '#7dff3a', star: '#2de2ff' } } },
  // Cloudwave originals: built from 6 colours through the same path as custom themes (derive).
  ...[
    ['toxic', 'Toxic Lime', 'Acid green on black', 'dark', 14, '#0a0f0a', '#121a12', '#e8ffe8', '#9dff00', '#00ffa2', '#ffe600'],
    ['vapor', 'Sunset Vapor', 'Peach into violet', 'dark', 16, '#120a1c', '#1d1230', '#fbeaff', '#ff7a59', '#c04cfd', '#ffd166'],
    ['ocean', 'Deep Ocean', 'Cyan & cobalt', 'dark', 14, '#050d14', '#0b1a26', '#e2f3ff', '#22d3ee', '#3b82f6', '#fde68a'],
    ['ember', 'Ember', 'Glowing coals', 'dark', 12, '#0e0806', '#1a100c', '#fff1e6', '#ff6b35', '#f7c548', '#ffd23f'],
    ['bloodmoon', 'Blood Moon', 'Crimson & rose', 'dark', 10, '#0b0507', '#170b0f', '#fbe9ec', '#e11d48', '#fb7185', '#fecdd3'],
    ['aurora', 'Aurora', 'Northern lights', 'dark', 18, '#06101a', '#0d1b29', '#e6fff7', '#34d399', '#a78bfa', '#f0abfc'],
    ['sakura', 'Sakura', 'Cherry blossom (light)', 'light', 18, '#f6e9ee', '#fff7fa', '#4a2b38', '#d63f74', '#9b5de5', '#d48a12'],
    ['arctic', 'Arctic', 'Ice & sky (light)', 'light', 14, '#e6edf3', '#f8fbfd', '#1d2a36', '#0284c7', '#6366f1', '#e08a00'],
  ].map(([id, name, sub, m, r, bg, surface, text, accent, accent2, star]) => ({ id, name, sub, derive: true, sw: [bg, surface, accent, accent2], base: { m, r, c: { bg, surface, text, accent, accent2, star } } })),
];

// ---- Custom themes -------------------------------------------------------------------------
// A custom theme is just 6 colours + light/dark + corner radius. Every value is validated
// (strict #rrggbb hex, clamped numbers, cleaned name) so a shared theme code can't inject CSS.
const THEME_COLORS = [['bg', 'Background', 'Behind everything'], ['surface', 'Panels', 'Sidebar, menus, dialogs (opacity: the main panels; menus stay solid)'], ['text', 'Text', 'Main text colour'], ['accent', 'Accent', 'Buttons, highlights, progress'], ['accent2', 'Accent 2', 'Second gradient colour'], ['star', 'Stars', 'Your star ratings']];
const hexOk = (s) => typeof s === 'string' && /^#[0-9a-f]{6}$/i.test(s);
// Opacity per colour in % (key → lowest allowed). Kept apart from the hex so older Cloudwave
// versions still import the theme (they just ignore it). The background has nothing behind it, so
// it has none; text keeps at least 30% so the editor itself stays readable.
const THEME_ALPHA = { surface: 0, text: 30, accent: 0, accent2: 0, star: 0 };
const cleanThemeName = (s) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) : '');
const newThemeId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => (b % 36).toString(36)).join('');
function sanitizeTheme(t) {
  if (!t || typeof t !== 'object' || !t.c || typeof t.c !== 'object') return null;
  const out = { id: typeof t.id === 'string' && /^[a-z0-9]{4,16}$/.test(t.id) ? t.id : newThemeId(), n: cleanThemeName(t.n) || 'My theme', m: t.m === 'light' ? 'light' : 'dark', r: Math.round(num(t.r, 0, 24, 14)), c: {} };
  for (const [k] of THEME_COLORS) { if (!hexOk(t.c[k])) return null; out.c[k] = t.c[k].toLowerCase(); }
  // Background image: `img` is a version stamp (0 = none) that also busts the cache; dim/blur in %/px.
  out.img = Math.round(num(t.img, 0, 9e15, 0));
  out.dim = Math.round(num(t.dim, 0, 90, 40));
  out.blur = Math.round(num(t.blur, 0, 40, 0));
  out.pan = Math.round(num(t.pan, 0, 100, 50)); // panel opacity (%) while a picture is shown
  // picture: fill the window (crop), stretch to its shape, or 1:1 pixels
  out.fit = t.fit === 'original' || t.fit === 'stretch' ? t.fit : 'fill';
  const a = t.a && typeof t.a === 'object' ? t.a : {};
  out.a = {};
  for (const k in THEME_ALPHA) out.a[k] = typeof a[k] === 'number' ? Math.round(num(a[k], THEME_ALPHA[k], 100, 100)) : 100;
  return out;
}

// ---- Theme background images -----------------------------------------------------------------
// Every picture is decoded and re-encoded on a canvas before it's stored, so only plain pixels
// are kept (no metadata, no scripts, no odd formats), scaled to at most 2560 px.
const THEME_IMG_TYPES = /^image\/(png|jpeg|webp|gif|bmp|avif)$/;
const themeImgUrl = (t, kind = 'full') => (t && t.img ? `/themeimg?id=${t.id}&k=${kind}&v=${t.img}` : '');
function loadImageSize(blob) {
  // <img> reads the size from the header without decoding the pixels, so huge images are rejected
  // before they can use gigabytes of memory.
  return new Promise((res, rej) => {
    const u = URL.createObjectURL(blob), im = new Image();
    im.onload = () => { URL.revokeObjectURL(u); res([im.naturalWidth, im.naturalHeight]); };
    im.onerror = () => { URL.revokeObjectURL(u); rej(new Error('That image couldn’t be read')); };
    im.src = u;
  });
}
function encodeScaled(bmp, max, q) {
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(bmp.width * s));
  cv.height = Math.max(1, Math.round(bmp.height * s));
  const g = cv.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, cv.width, cv.height);
  return new Promise((res, rej) => cv.toBlob((b) => {
    if (b && b.type === 'image/webp') return res(b);
    cv.toBlob((j) => (j ? res(j) : rej(new Error('Couldn’t encode the image'))), 'image/jpeg', q);
  }, 'image/webp', q));
}
async function reencodeImage(blob) {
  if (!THEME_IMG_TYPES.test(blob.type)) throw new Error('Use a PNG, JPG, WebP, GIF, BMP or AVIF picture');
  if (blob.size > 25 * 1024 * 1024) throw new Error('That picture is too large (25 MB max)');
  const [w, hgt] = await loadImageSize(blob);
  if (!w || !hgt || w * hgt > 64e6) throw new Error('That picture is too big (64 megapixels max)');
  let bmp;
  try { bmp = await createImageBitmap(blob); } catch { throw new Error('That image couldn’t be read'); }
  try { return { full: await encodeScaled(bmp, 2560, 0.88), thumb: await encodeScaled(bmp, 360, 0.8) }; } finally { bmp.close(); }
}
async function uploadThemeImg(id, imgs) {
  for (const k of ['thumb', 'full']) {
    const r = await fetch(`/themeimg?id=${id}&k=${k}`, { method: 'POST', body: imgs[k] });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'upload failed');
  }
}
const deleteThemeImg = (id) => fetch(`/themeimg?id=${id}`, { method: 'DELETE' }).catch(() => {});
// Theme file (.cwtheme): the share code plus the picture as a data URL. Strictly checked on import.
const THEME_FILE_IMG = /^data:image\/(webp|jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/;
function blobToDataUrl(b) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = () => rej(new Error('read failed')); r.readAsDataURL(b); });
}
function dataUrlToBlob(s) {
  const m = typeof s === 'string' && s.length <= 22e6 ? THEME_FILE_IMG.exec(s) : null;
  if (!m) return null;
  let bin;
  try { bin = atob(m[2]); } catch { return null; }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: 'image/' + m[1] });
}
const hexRgb = (hx) => [1, 3, 5].map((i) => parseInt(hx.slice(i, i + 2), 16));
const rgbHex = (a) => '#' + a.map((v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('');
const mixHex = (a, b, t) => { const x = hexRgb(a), y = hexRgb(b); return rgbHex(x.map((v, i) => v + (y[i] - v) * t)); };
const rgba = (hx, a) => `rgba(${hexRgb(hx).join(', ')}, ${a})`;
const luminance = (hx) => { const [r, g, b] = hexRgb(hx).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
// 0..1 opacity of a theme colour (themes from before opacity existed are fully opaque)
const themeOp = (t, k) => (t.a && typeof t.a[k] === 'number' ? t.a[k] / 100 : 1);
const withOp = (hx, o) => (o >= 1 ? hx : rgba(hx, +o.toFixed(3)));
function themeVars(t) {
  const c = t.c, light = t.m === 'light', op = (k) => themeOp(t, k);
  const onAccent = luminance(c.accent) > 0.42 ? '#0b0b10' : '#ffffff';
  return {
    // --solid (menus, dialogs, popups) stays opaque so they're readable over whatever is behind
    '--bg': c.bg, '--solid': c.surface, '--bg-2': withOp(c.surface, (light ? 0.86 : 0.82) * op('surface')),
    '--bg-3': rgba(c.text, light ? 0.08 : 0.06), '--bg-4': rgba(c.text, light ? 0.16 : 0.11),
    '--fg': withOp(c.text, op('text')), '--fg-dim': withOp(mixHex(c.text, c.bg, 0.3), op('text')), '--fg-mute': withOp(mixHex(c.text, c.bg, 0.55), op('text')),
    '--accent': withOp(c.accent, op('accent')), '--accent-2': withOp(c.accent2, op('accent2')), '--accent-fg': onAccent, '--check-fg': onAccent,
    '--ok': light ? '#1f9d55' : '#1ed760', '--border': rgba(c.text, light ? 0.12 : 0.08),
    '--star': withOp(c.star, op('star')), '--star-glow': withOp(c.star, 0.8 * op('star')), '--star-off': rgba(c.text, 0.16),
    '--radius': t.r + 'px', '--radius-sm': Math.round(t.r * 0.6) + 'px',
  };
}
const THEME_VAR_NAMES = Object.keys(themeVars(THEMES[0].base));
const customThemeById = (id) => (S.customThemes || []).find((t) => t.id === id) || null;
const saveCustomThemes = () => store.set('cw.themes', S.customThemes);
const THEME_PREFIX = 'cloudwave-theme:';
function themeCode(t) {
  const seeThrough = t.a && Object.values(t.a).some((v) => v < 100); // keep plain codes short
  const bytes = new TextEncoder().encode(JSON.stringify(Object.assign({ v: 1, n: t.n, m: t.m, r: t.r, c: t.c }, seeThrough ? { a: t.a } : null)));
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return THEME_PREFIX + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function parseThemeCode(s) {
  s = String(s || '').trim();
  if (!s || s.length > 8000) return null;
  let j;
  try {
    const i = s.indexOf(THEME_PREFIX);
    if (i >= 0) {
      let b = s.slice(i + THEME_PREFIX.length).split(/\s/)[0].replace(/-/g, '+').replace(/_/g, '/');
      while (b.length % 4) b += '=';
      j = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b), (ch) => ch.charCodeAt(0))));
    } else j = JSON.parse(s);
  } catch { return null; }
  if (j && j.cloudwaveTheme) j = j.cloudwaveTheme;
  return j ? sanitizeTheme({ n: j.n, m: j.m, r: j.r, c: j.c, a: j.a, dim: j.dim, blur: j.blur, pan: j.pan, fit: j.fit }) : null;
}
// A .cwtheme file: { cloudwaveTheme: {…}, image?: "data:image/webp;base64,…" }. Anything else → code.
function parseThemeFile(txt) {
  let j = null;
  if (/^\s*\{/.test(txt)) { try { j = JSON.parse(txt); } catch { return null; } }
  if (!j || typeof j !== 'object' || !j.cloudwaveTheme || typeof j.cloudwaveTheme !== 'object') {
    const t = parseThemeCode(txt);
    return t ? { t, image: null } : null;
  }
  const c = j.cloudwaveTheme;
  const t = sanitizeTheme({ n: c.n, m: c.m, r: c.r, c: c.c, a: c.a, dim: c.dim, blur: c.blur, pan: c.pan, fit: c.fit });
  if (!t) return null;
  if (j.image == null) return { t, image: null };
  const image = dataUrlToBlob(j.image);
  return image ? { t, image } : null;
}
// ---- Keyboard shortcuts --------------------------------------------------------------------
// A shortcut is stored as a chord: the modifiers in a fixed order, then the physical key's
// KeyboardEvent.code, e.g. "Ctrl+Shift+ArrowRight" (so digits work on layouts where they need
// Shift). Only changed shortcuts are saved, in S.set.keys (action → its chords; [] = none, after
// its key was given to another action). `any`: also works while typing in a box (only with Ctrl
// or Alt held) and while a dialog is open; `once`: holding the key down doesn't repeat it.
const KEY_ACTIONS = [
  { id: 'play', label: 'Play / pause', keys: ['Space'] },
  { id: 'seekFwd', label: 'Seek forward 5 s', keys: ['ArrowRight'] },
  { id: 'seekBack', label: 'Seek back 5 s', keys: ['ArrowLeft'] },
  { id: 'seekFwdBig', label: 'Seek forward 30 s', keys: ['Shift+ArrowRight'] },
  { id: 'seekBackBig', label: 'Seek back 30 s', keys: ['Shift+ArrowLeft'] },
  { id: 'volUp', label: 'Volume up', keys: ['ArrowUp'] },
  { id: 'volDown', label: 'Volume down', keys: ['ArrowDown'] },
  { id: 'next', label: 'Next track', keys: ['Ctrl+ArrowRight'] },
  { id: 'prev', label: 'Previous track', keys: ['Ctrl+ArrowLeft'] },
  ...[1, 2, 3, 4, 5].map((n) => ({ id: 'rate' + n, label: `Rate ${n} star${n > 1 ? 's' : ''}`, keys: ['Digit' + n, 'Numpad' + n] })),
  { id: 'rate0', label: 'Clear rating', keys: ['Digit0', 'Numpad0'] },
  { id: 'like', label: 'Like / unlike', keys: ['KeyL'] },
  { id: 'repost', label: 'Repost / remove repost', keys: ['KeyR'], once: true },
  { id: 'comment', label: 'Comment at this moment', keys: ['KeyC'] },
  { id: 'shuffle', label: 'Shuffle', keys: ['KeyS'] },
  { id: 'repeat', label: 'Repeat mode', keys: ['Ctrl+KeyR'], once: true },
  { id: 'mute', label: 'Mute', keys: ['KeyM'] },
  { id: 'immersive', label: 'Immersive mode', keys: ['KeyF'] },
  { id: 'np', label: 'Show / hide now-playing panel', keys: ['KeyQ'] },
  { id: 'search', label: 'Search', keys: ['Ctrl+KeyK'], any: true },
  { id: 'settings', label: 'Settings', keys: ['Ctrl+Comma'], any: true },
  { id: 'back', label: 'Back', keys: ['Alt+ArrowLeft'], any: true },
  { id: 'fwd', label: 'Forward', keys: ['Alt+ArrowRight'], any: true },
];
const KEY_BY_ID = new Map(KEY_ACTIONS.map((a) => [a.id, a]));
const CHORD_RE = /^(Ctrl\+)?(Alt\+)?(Shift\+)?[A-Za-z0-9]{1,30}$/;
// Keys that can't be shortcuts: Esc always closes things and Tab moves between controls; media
// and volume keys are already handled by Windows and Cloudwave; Alt+F4 closes the window anyway.
const keyBlocked = (k) => /(^|\+)(Escape|Tab)$/.test(k) || /(^|\+)(Media|AudioVolume|Launch)\w*$/.test(k) || k === 'Alt+F4';
function sanitizeKeys(o) {
  const out = {};
  if (!o || typeof o !== 'object') return out;
  for (const a of KEY_ACTIONS) {
    const v = o[a.id];
    if (Array.isArray(v)) out[a.id] = [...new Set(v.filter((k) => typeof k === 'string' && CHORD_RE.test(k) && !keyBlocked(k)))].slice(0, 4);
  }
  return out;
}
// The chord a key press makes; '' for a modifier on its own or while an IME is composing.
function chordOf(e) {
  const c = e.code;
  if (!c || e.isComposing || e.keyCode === 229 || /^(Control|Shift|Alt|Meta|OS)(Left|Right)?$/.test(c)) return '';
  return (e.ctrlKey ? 'Ctrl+' : '') + (e.altKey ? 'Alt+' : '') + (e.shiftKey ? 'Shift+' : '') + c;
}

const keysOf = (id) => S.set.keys[id] || KEY_BY_ID.get(id).keys;
const sameKeys = (a, b) => a.length === b.length && a.every((k, i) => k === b[i]);
const keyChanged = (id) => !sameKeys(keysOf(id), KEY_BY_ID.get(id).keys);
let keyMapCache = null, keyCapturing = false;
// chord → action; if a chord somehow appears twice (an edited settings file), the first wins
function keyMap() {
  if (keyMapCache) return keyMapCache;
  keyMapCache = new Map();
  for (const a of KEY_ACTIONS) for (const k of keysOf(a.id)) if (!keyMapCache.has(k)) keyMapCache.set(k, a);
  return keyMapCache;
}
function setKeys(id, list) {
  if (sameKeys(list, KEY_BY_ID.get(id).keys)) delete S.set.keys[id];
  else S.set.keys[id] = list;
}
function keysChanged() {
  keyMapCache = null;
  saveSettings();
  paintKeyHints();
}
// What's printed on the key. The keyboard layout's own names are used when Windows gives them
// (the key at Q is “A” on a French keyboard); otherwise US names. Digit keys always show their
// digit, which every layout prints on them (a French layout would call them “&”, “é”, …).
let keyLayout = null;
const KEY_NAMES = { Space: 'Space', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Comma: ',', Period: '.', Slash: '/', Backslash: '\\', IntlBackslash: '\\', Semicolon: ';', Quote: '\'', BracketLeft: '[', BracketRight: ']', Minus: '-', Equal: '=', Backquote: '`', Enter: 'Enter', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'Page Up', PageDown: 'Page Down', CapsLock: 'Caps Lock', ContextMenu: 'Menu', Pause: 'Pause', ScrollLock: 'Scroll Lock', PrintScreen: 'Print Screen', NumLock: 'Num Lock', NumpadAdd: 'Num +', NumpadSubtract: 'Num -', NumpadMultiply: 'Num *', NumpadDivide: 'Num /', NumpadDecimal: 'Num .', NumpadEnter: 'Num Enter', BrowserBack: 'Browser Back', BrowserForward: 'Browser Forward' };
const LAYOUT_KEY = /^(Key[A-Z]|Comma|Period|Slash|Backslash|IntlBackslash|Semicolon|Quote|BracketLeft|BracketRight|Minus|Equal|Backquote)$/;
function keyName(code) {
  const l = keyLayout && LAYOUT_KEY.test(code) ? keyLayout.get(code) : '';
  if (l && l.trim()) return l.toUpperCase();
  let m;
  if ((m = /^Key([A-Z])$/.exec(code))) return m[1];
  if ((m = /^Digit(\d)$/.exec(code))) return m[1];
  if ((m = /^Numpad(\d)$/.exec(code))) return 'Num ' + m[1];
  return KEY_NAMES[code] || code;
}
const chordLabel = (k, sep = ' + ') => { const p = k.split('+'); return [...p.slice(0, -1), keyName(p[p.length - 1])].join(sep); };
const keyHint = (id) => { const k = keysOf(id)[0]; return k ? ` (${chordLabel(k, '+')})` : ''; };
// Tooltips and the search box's hint follow the shortcuts as they're set.
function paintKeyHints() {
  $('#btn-shuffle').title = 'Shuffle' + keyHint('shuffle');
  $('#btn-play').title = 'Play' + keyHint('play');
  $('#btn-mute').title = 'Mute' + keyHint('mute');
  $('#btn-immersive').title = 'Immersive mode' + keyHint('immersive');
  const kb = $('.searchbox kbd'), k = keysOf('search')[0];
  kb.textContent = k ? chordLabel(k, ' ') : '';
  kb.hidden = !k;
  paintRepeat();
  paintReposts();
  paintCommentBtn();
}
function loadKeyLayout() {
  try {
    if (navigator.keyboard && navigator.keyboard.getLayoutMap) navigator.keyboard.getLayoutMap().then((m) => { keyLayout = m; paintKeyHints(); }, () => {});
  } catch { /* not available: US names */ }
}

const FONTS = ['Segoe UI Variable Text', 'Segoe UI', 'Bahnschrift', 'Cascadia Code', 'Consolas', 'Georgia', 'Trebuchet MS', 'Verdana', 'Candara', 'Corbel', 'Franklin Gothic Medium', 'Arial Black', 'Ink Free', 'Segoe Print', 'Comic Sans MS'];

const DEFAULTS = { theme: 'midnight', font: 'Segoe UI Variable Text', scale: 1, glass: true, adaptive: true, spin: true, viz: true, vizFps: 30, ecoBg: true, motion: true, volume: 0.8, muted: false, shuffle: false, repeat: 'off', npOpen: true, discord: false, discordId: '', quality: 'best', updates: true, starBlink: true, see: 0, comments: true, cmLive: true, autoplay: true, tray: true, art: 'disc', sbw: 300, sbRail: false, xfade: 0, xfSmart: true, level: false, speed: 1, keepPitch: false, reverb: 0, rateShuffle: false, autostart: false, usage: false };
let trayT = 0; // pending tray-state send (see the Tray section)
// Responsive layout (see fitLayout): sizes in the UI's own pixels, i.e. after the UI scale
const LAY = { sbMin: 240, sbMax: 420, sbDef: 300, rail: 72, npMin: 280, npMax: 360, mainMin: 520 };
let sbPeek = false; // the library was opened by hand although the window is too narrow for it
let sbAuto = false; // the library is a rail only because the window is too narrow
let npPeek = false; // the now-playing panel was opened by hand although the window is too narrow for it
let npAuto = false; // the now-playing panel is hidden only because the window is too narrow
const npShown = () => !!S.set.npOpen && !npAuto;
const saved = store.get('cw.settings', {}) || {};
const S = {
  me: null, liked: new Set(), ratings: {}, ratedPl: {}, retiredPl: [], playlists: [], savedPl: new Set(), following: null,
  set: Object.assign({}, DEFAULTS, saved),
  eq: sanitizeEq(saved.eq),
  presets: store.get('cw.presets', {}) || {},
  queue: { name: '', route: null, tracks: [], order: [], pos: -1 },
  current: null, history: [], hpos: -1, route: { v: 'home' }, autoplay: false,
  plPhoto: new Map(), // your playlist id → its photo on SoundCloud ('' = none)
};
S.set.keys = sanitizeKeys(S.set.keys); // a fresh object, never shared with what was read
S.customThemes = (Array.isArray(store.get('cw.themes', [])) ? store.get('cw.themes', []) : []).map(sanitizeTheme).filter(Boolean).slice(0, 60);
// Tidy up pictures left behind by themes that no longer exist (e.g. the app closed mid-save).
// Only when the theme list was actually read, so a storage hiccup can never wipe them.
if (Array.isArray(store.get('cw.themes', null))) {
  setTimeout(() => fetch('/themeimg/prune', { method: 'POST', body: JSON.stringify(S.customThemes.filter((t) => t.img).map((t) => t.id)) }).catch(() => {}), 8000);
}
if (!THEMES.some((t) => t.id === S.set.theme) && !(String(S.set.theme).startsWith('custom:') && customThemeById(String(S.set.theme).slice(7)))) S.set.theme = 'midnight';
let settingsTimer;
function flushSettings() {
  if (!settingsTimer) return;
  clearTimeout(settingsTimer);
  settingsTimer = null;
  store.set('cw.settings', Object.assign({}, S.set, { eq: S.eq }));
}
function saveSettings() { clearTimeout(settingsTimer); settingsTimer = setTimeout(flushSettings, 300); }
const accountKey = (name) => name + '.' + S.me.id;

// =============================================================================================
// Appearance
// =============================================================================================
let customFontLoaded = false;
async function applyAppearance() {
  const root = document.documentElement, b = document.body;
  applyThemeVars();
  b.classList.toggle('no-glass', !S.set.glass);
  b.classList.toggle('no-adaptive', !S.set.adaptive);
  b.classList.toggle('no-spin', !S.set.spin || S.set.art === 'square'); // a square picture never spins
  b.classList.toggle('art-cover', S.set.art === 'cover');
  b.classList.toggle('art-square', S.set.art === 'square');
  b.classList.toggle('no-motion', !S.set.motion);
  b.classList.toggle('no-star-blink', S.set.starBlink === false);
  const see = Math.round(num(S.set.see, 0, 90, 0));
  b.classList.toggle('see-through', see > 0);
  root.style.setProperty('--see', (100 - see) + '%');
  b.classList.toggle('eco-bg', !!S.set.ecoBg); // np-hidden is set by fitLayout (it can also hide for room)
  b.style.zoom = String(num(S.set.scale, 0.75, 1.5, 1));
  fitLayout();
  let fam = String(S.set.font || '').replace(/[^\w \-]/g, '').slice(0, 60);
  if (S.set.font === '__custom__') {
    if (!customFontLoaded) {
      try { const ff = new FontFace('CloudwaveCustom', 'url(/userfont)'); await ff.load(); document.fonts.add(ff); customFontLoaded = true; } catch { /* missing */ }
    }
    fam = customFontLoaded ? 'CloudwaveCustom' : 'Segoe UI';
  }
  root.style.setProperty('--font', `"${fam || 'Segoe UI'}", "Segoe UI", system-ui, sans-serif`);
  readThemeColors();
  trayState(); // the mini player follows the theme's colours
}

// ---- Responsive layout -----------------------------------------------------------------------
// Like Spotify: when the window (or a bigger UI scale) leaves the middle too little room, the
// now-playing panel narrows first, then the library, and then the library folds into a rail of
// covers. The library can also be dragged wider or narrower, or folded by clicking "Your Library".
// Runs on resize and on appearance changes; it only reads one width, then sets variables/classes.
function fitLayout() {
  const b = document.body, W = b.clientWidth; // the body is zoomed, so this is in UI pixels
  if (!W) return;
  const room = W - 32; // 8 px padding on each side + the two 8 px gaps
  const npOn = !!S.set.npOpen;
  let sb = num(S.set.sbw, LAY.sbMin, LAY.sbMax, LAY.sbDef), np = npOn ? LAY.npMax : 0;
  let short = LAY.mainMin - (room - sb - np);
  if (short > 0 && npOn) { const d = Math.min(short, LAY.npMax - LAY.npMin); np -= d; short -= d; }
  if (short > 0) { const d = Math.min(short, sb - LAY.sbMin); sb -= d; short -= d; }
  if (short <= 0) sbPeek = false; // there's room again: back to normal behaviour
  sbAuto = short > 0 && !sbPeek && !S.set.sbRail;
  const rail = !!S.set.sbRail || sbAuto;
  if (rail) { sb = LAY.rail; np = npOn ? clamp(room - sb - LAY.mainMin, LAY.npMin, LAY.npMax) : 0; }
  // still too narrow with the library folded (a window snapped to half a 1080p screen): the
  // now-playing panel steps aside too, like Spotify's. Its button still opens it.
  const npTight = npOn && room - LAY.rail - LAY.npMin < LAY.mainMin;
  if (!npTight) npPeek = false;
  npAuto = npTight && !npPeek;
  if (npAuto) np = 0;
  b.classList.toggle('np-hidden', !npOn || npAuto);
  $('#btn-np').classList.toggle('on', npOn && !npAuto);
  const st = document.documentElement.style;
  st.setProperty('--sbw', sb + 'px');
  st.setProperty('--npw', (np || LAY.npMax) + 'px');
  b.classList.toggle('sb-rail', rail);
  b.classList.toggle('w-m', W < 1360);
  b.classList.toggle('w-s', W < 1180);
  b.classList.toggle('w-xs', W < 1000);
  const main = room - sb - np; // a full track row needs ~820 px, without the date ~690 px
  b.classList.toggle('main-m', main < 820);
  b.classList.toggle('main-s', main < 690);
  b.classList.toggle('main-xs', main < 480);
  const lib = document.getElementById('sb-lib');
  if (lib) lib.title = rail ? 'Expand Your Library' : 'Collapse Your Library';
  fitPlan();
}
// Click "Your Library" (or double-click the drag handle): fold the library into a rail, or open it
function toggleLibrary() {
  const b = document.body;
  if (b.classList.contains('sb-rail')) { S.set.sbRail = false; sbPeek = true; } else { S.set.sbRail = true; sbPeek = false; }
  saveSettings();
  b.classList.add('sb-anim');
  fitLayout();
  clearTimeout(toggleLibrary.t);
  toggleLibrary.t = setTimeout(() => b.classList.remove('sb-anim'), 260);
}
function setupLibraryGroups() {
  for (const button of $$('#sidebar button.sb-group')) {
    const id = button.getAttribute('aria-controls');
    const box = document.getElementById(id);
    const key = id + '-collapsed';
    const paint = () => {
      box.inert = S.set[key] === true;
      button.setAttribute('aria-expanded', String(!box.inert));
      button.title = (box.inert ? 'Expand ' : 'Collapse ') + button.textContent;
    };
    button.onclick = () => {
      // Enable transitions only after the first click, never during startup.
      button.classList.add('sb-animated');
      S.set[key] = !box.inert;
      paint();
      saveSettings();
    };
    paint();
  }
}
// Drag the gap right of the library to resize it; dragging it narrow enough folds it into the rail
function setupLibraryGrip() {
  const g = document.getElementById('sb-grip');
  g.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    g.setPointerCapture(e.pointerId);
    document.body.classList.add('sb-drag');
    const zoom = num(S.set.scale, 0.75, 1.5, 1), left = $('#sidebar').getBoundingClientRect().left;
    const startW = S.set.sbw; // folding keeps the width it had, for when it's opened again
    let x = 0, raf = 0;
    const apply = () => {
      raf = 0;
      if (x < (LAY.rail + LAY.sbMin) / 2) { S.set.sbRail = true; sbPeek = false; S.set.sbw = startW; }
      else { S.set.sbRail = false; sbPeek = true; S.set.sbw = Math.round(clamp(x, LAY.sbMin, LAY.sbMax)); }
      fitLayout();
    };
    const move = (ev) => { x = (ev.clientX - left) / zoom; if (!raf) raf = requestAnimationFrame(apply); };
    const up = () => {
      g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', up); g.removeEventListener('pointercancel', up);
      if (raf) { cancelAnimationFrame(raf); apply(); }
      document.body.classList.remove('sb-drag');
      saveSettings();
    };
    g.addEventListener('pointermove', move); g.addEventListener('pointerup', up); g.addEventListener('pointercancel', up);
  });
  g.addEventListener('dblclick', toggleLibrary);
}
// Live preview while editing a theme; null = show the saved choice. previewImgUrl is an object URL
// for a picture chosen in the editor but not saved yet.
let previewTheme = null, previewImgUrl = '';
function applyThemeVars() {
  const root = document.documentElement;
  const sel = String(S.set.theme || '');
  const builtin = THEMES.find((x) => x.id === sel);
  const t = previewTheme || (sel.startsWith('custom:') ? customThemeById(sel.slice(7)) : builtin && builtin.derive ? builtin.base : null);
  if (t) {
    root.dataset.theme = 'custom';
    const v = themeVars(t);
    for (const k of THEME_VAR_NAMES) root.style.setProperty(k, v[k]);
    root.style.colorScheme = t.m;
  } else {
    root.dataset.theme = THEMES.some((x) => x.id === sel) ? sel : 'midnight';
    for (const k of THEME_VAR_NAMES) root.style.removeProperty(k);
    root.style.colorScheme = '';
  }
  setBgImage(t && t.img ? (previewTheme && previewImgUrl) || themeImgUrl(t) : '', t);
}
// Static layer under the ambient blobs: painted once, so it costs nothing while music plays.
let bgImgShown = '';
const bgImgSizes = new Map(); // picture url → [width, height] in pixels
function setBgImage(url, t) {
  const layer = $('#ambient .bgimg i');
  if (!layer) return;
  const original = !!url && t.fit === 'original';
  document.body.classList.toggle('has-bgimg', !!url);
  document.body.classList.toggle('bgimg-original', original);
  document.body.classList.toggle('bgimg-stretch', !!url && t.fit === 'stretch');
  if (url) {
    const st = document.documentElement.style;
    st.setProperty('--bgimg-dim', String(t.dim / 100));
    st.setProperty('--bgimg-blur', t.blur + 'px');
    // hide the soft edges blur leaves; at original resolution the picture is never scaled
    st.setProperty('--bgimg-scale', original ? '1' : String(1 + t.blur / 250));
    st.setProperty('--panel-a', +(t.pan * themeOp(t, 'surface')).toFixed(2) + '%');
    if (original) sizeBgImage(url);
  }
  paintFitRows();
  if (url === bgImgShown) return;
  bgImgShown = url;
  // url is our own /themeimg path (validated id, numeric version) or a blob: URL, never user text
  layer.style.backgroundImage = url ? `url("${url}")` : '';
}
// "Original resolution": one picture pixel per screen pixel, whatever the Windows display scaling
// and Cloudwave's UI scale are, centred over the theme's background colour.
function sizeBgImage(url) {
  const apply = (wh) => {
    if (!wh || bgImgShown !== url || !document.body.classList.contains('bgimg-original')) return;
    const k = (window.devicePixelRatio || 1) * num(S.set.scale, 0.75, 1.5, 1);
    const st = document.documentElement.style;
    st.setProperty('--bgimg-w', (wh[0] / k).toFixed(1) + 'px');
    st.setProperty('--bgimg-h', (wh[1] / k).toFixed(1) + 'px');
  };
  if (bgImgSizes.has(url)) { queueMicrotask(() => apply(bgImgSizes.get(url))); return; }
  const im = new Image();
  im.onload = () => {
    if (bgImgSizes.size > 20) bgImgSizes.clear();
    bgImgSizes.set(url, [im.naturalWidth, im.naturalHeight]);
    apply(bgImgSizes.get(url));
  };
  im.src = url;
}
// Display scaling changes (e.g. the window moved to another monitor) come with a resize.
window.addEventListener('resize', debounce(() => { if (document.body.classList.contains('bgimg-original') && bgImgShown) sizeBgImage(bgImgShown); }, 250));
// The picture's custom theme while it's the one in use, else null.
function activePicTheme() {
  const sel = String(S.set.theme || '');
  const t = sel.startsWith('custom:') ? customThemeById(sel.slice(7)) : null;
  return t && t.img ? t : null;
}
// Settings → Appearance → "Background picture": only there while a theme with a picture is in use.
function paintFitRows() {
  const t = previewTheme ? null : activePicTheme();
  for (const row of $$('.bgfit-row')) {
    row.hidden = !t;
    if (t) $$('button', row).forEach((b) => b.classList.toggle('on', b.dataset.fit === t.fit));
  }
}
function endThemePreview() {
  if (!previewTheme) return;
  previewTheme = null;
  if (previewImgUrl) { URL.revokeObjectURL(previewImgUrl); previewImgUrl = ''; }
  applyThemeVars();
  readThemeColors();
}
const TC = { a: '#ff5a1f', b: '#ff2e93', fg: '#fff' };
function readThemeColors() {
  const cs = getComputedStyle(document.documentElement);
  TC.a = cs.getPropertyValue('--accent').trim() || TC.a;
  TC.b = cs.getPropertyValue('--accent-2').trim() || TC.b;
  TC.fg = cs.getPropertyValue('--fg').trim() || TC.fg;
}

// =============================================================================================
// Stars (GTA wanted-level style)
// =============================================================================================
function starSvg() {
  const s = document.createElementNS(SVGNS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  const u = document.createElementNS(SVGNS, 'use');
  u.setAttribute('href', '#i-star');
  s.append(u);
  return s;
}
/** getVal returns 0..5; onRate(n) or null for read-only. tid ties the widget to repaints. */
function starsEl(getVal, onRate, size, tid) {
  const wrap = h('div', { class: 'stars' + (size ? ' ' + size : '') + (onRate ? '' : ' ro') });
  if (tid != null) wrap.dataset.tid = String(tid);
  const items = [];
  for (let i = 1; i <= 5; i++) {
    const s = h('span', { class: 'star', title: onRate ? `Rate ${i} star${i > 1 ? 's' : ''}` : '' });
    s.dataset.n = i;
    s.append(starSvg());
    items.push(s);
    wrap.append(s);
  }
  let hv = 0;
  wrap.paint = () => {
    const v = getVal();
    items.forEach((s, i) => s.classList.toggle('on', i < v));
    wrap.classList.toggle('has', v > 0);
  };
  if (onRate) {
    wrap.addEventListener('mouseover', (e) => {
      const s = e.target.closest('.star');
      if (!s) return;
      const n = +s.dataset.n;
      if (n === hv) return;
      hv = n;
      // restart the animation on every hovered star so they all blink in lock-step
      wrap.classList.remove('hovering');
      items.forEach((x, i) => x.classList.toggle('hv', i < n));
      void wrap.offsetWidth;
      wrap.classList.add('hovering');
    });
    wrap.addEventListener('mouseleave', () => { hv = 0; wrap.classList.remove('hovering'); items.forEach((x) => x.classList.remove('hv')); });
    wrap.addEventListener('click', (e) => {
      const s = e.target.closest('.star');
      if (!s) return;
      e.stopPropagation();
      const n = +s.dataset.n;
      onRate(n === getVal() ? 0 : n);
    });
    wrap.addEventListener('dblclick', (e) => e.stopPropagation());
  }
  wrap.paint();
  return wrap;
}
const ratingOf = (t) => (t ? S.ratings[String(t.id)] || 0 : 0);
function repaintStars() { $$('.stars[data-tid]').forEach((e) => e.paint && e.paint()); }

let wantedTimer;
function wantedFlash(n, t) {
  const box = $('#wanted-flash'), st = $('#wanted-stars');
  st.replaceChildren(...starsEl(() => n, null, 'huge').childNodes);
  st.classList.remove('flash'); void st.offsetWidth; st.classList.add('flash');
  $('#wanted-text').textContent = n ? `${t.title} → ${'★'.repeat(n)} playlist` : `Rating cleared · ${t.title}`;
  box.classList.add('show');
  clearTimeout(wantedTimer);
  wantedTimer = setTimeout(() => box.classList.remove('show'), 1900);
}

let rateChain = Promise.resolve();
function rate(t, n) {
  if (!t || !t.id || !S.me) return;
  const key = String(t.id), prev = S.ratings[key] || 0;
  if (n === prev && !n) return; // same non-zero rating (e.g. pressing 5 again) = retry the playlist sync
  if (n) S.ratings[key] = n; else delete S.ratings[key];
  repaintStars();
  renderRatedSidebar();
  wantedFlash(n, t);
  // serialize: the backend edits playlists, so keep requests ordered
  rateChain = rateChain.then(async () => {
    try {
      const r = await post('/rate', { id: t.id, stars: n });
      S.ratedPl = r.playlists || S.ratedPl;
      if (r.pending && !r.warnings?.length) syncRatings(true);
      if (r.warnings && r.warnings.length) toast(r.warnings[0], true);
    } catch (e) {
      if (prev) S.ratings[key] = prev; else delete S.ratings[key];
      repaintStars();
      toast('Rating failed: ' + e.message, true);
    }
    renderRatedSidebar();
    if (S.route.v === 'rated' && (S.route.n === n || S.route.n === prev || (S.route.n === TOP && (n >= 4) !== (prev >= 4)))) render();
  });
}
async function loadRatings() {
  try { const r = await getJSON('/ratings'); S.ratings = r.ratings || {}; S.ratedPl = r.playlists || {}; S.retiredPl = r.retired || []; } catch (e) { toast(e.message, true); return; }
  repaintStars();
  renderRatedSidebar();
  syncRatings(true);
}
// Two-way sync with the ★ playlists on SoundCloud (songs added or removed there show up here).
// Queued behind rating edits so they never race, and at most every 30 s unless forced.
let ratingsSyncedAt = 0;
function syncRatings(force) {
  if (!S.me || (!force && Date.now() - ratingsSyncedAt < 30000)) return rateChain;
  ratingsSyncedAt = Date.now();
  rateChain = rateChain.then(async () => {
    try {
      const r = await post('/ratings/sync', {});
      const before = JSON.stringify(S.ratings), retiredBefore = (S.retiredPl || []).length;
      S.ratings = r.ratings || {}; S.ratedPl = r.playlists || {}; S.retiredPl = r.retired || [];
      if (JSON.stringify(S.ratings) !== before) repaintStars();
      renderRatedSidebar();
      if (S.retiredPl.length !== retiredBefore) loadPlaylists();
      const parts = [r.added && `${r.added} added`, r.removed && `${r.removed} removed`, r.changed && `${r.changed} re-rated`, r.merged && `${r.merged} duplicate playlist merged`].filter(Boolean);
      if (parts.length) toast(`Ratings synced with SoundCloud: ${parts.join(', ')}`);
      if (r.warnings && r.warnings.length) toast(r.warnings[0], true);
    } catch (e) { ratingsSyncedAt = 0; logUi('ratings sync failed: ' + (e.message || e)); }
  });
  return rateChain;
}

// =============================================================================================
// Likes
// =============================================================================================
async function allPages(next, project = x => x, current = () => true) {
  const seen = new Set(), items = [];
  while (next && !seen.has(next)) {
    seen.add(next);
    const d = await api(next);
    if (!Array.isArray(d?.collection) || !d.collection.length) break;
    if (!current()) return [];
    for (const item of d.collection) {
      const value = project(item);
      if (value != null) items.push(value);
    }
    next = d.next_href && pathOf(d.next_href);
  }
  return items;
}
const likeBusy = new Set();
let refreshPickerLike = null;
let likeEdits = null;
async function loadLiked() {
  const edits = likeEdits = new Map(), me = S.me;
  try {
    const ids = await allPages('/me/track_likes/ids?limit=5000');
    if (me !== S.me) return;
    S.liked = new Set(ids.map(Number));
    for (const [id, on] of edits) on ? S.liked.add(id) : S.liked.delete(id);
  } catch { /* optional endpoint */ }
  finally { if (edits === likeEdits) likeEdits = null; }
  paintLikes();
}
function setLiked(id, on) {
  likeEdits?.set(id, on);
  if (S.liked.has(id) === on) return;
  if (on) S.liked.add(id); else S.liked.delete(id);
  if (Number.isFinite(S.me.likes_count)) S.me.likes_count = Math.max(0, S.me.likes_count + (on ? 1 : -1));
  paintLikes();
}
function paintLikes() {
  const on = S.current && S.liked.has(S.current.id);
  if (S.me) for (const el of $$('.liked-total')) el.textContent = ' • ' + fmtCount(S.me.likes_count ?? S.liked.size) + ' songs';
  for (const b of [$('#pl-like'), $('#np-like')]) { b.classList.toggle('on', !!on); setIcon(b, on ? 'check' : 'plus-c'); b.title = on ? 'Add to playlist or remove from Liked Songs' : 'Save to Liked Songs'; }
  refreshPickerLike?.();
  $('#liked-count').textContent = S.me ? `Playlist · ${fmtCount(S.me.likes_count ?? S.liked.size)} songs` : 'Playlist';
}
function playerLike(e) {
  const t = S.current;
  if (!t || !S.me) return;
  if (S.liked.has(t.id)) openSavePicker(t, e.currentTarget);
  else return toggleLike(t);
}
async function toggleLike(t, quiet = false) {
  if (!t || !S.me) return;
  const account = S.me;
  const on = S.liked.has(t.id);
  if (likeBusy.has(t.id)) return;
  likeBusy.add(t.id);
  setLiked(t.id, !on);
  $$('.likebtn').forEach((b) => {
    b.classList.remove('like-pop'); void b.offsetWidth; b.classList.add('like-pop');
    b.addEventListener('animationend', () => b.classList.remove('like-pop'), { once: true });
  });
  try {
    await api(`/users/${S.me.id}/track_likes/${t.id}`, on ? 'DELETE' : 'PUT');
    if (!quiet) toast(on ? 'Removed from Liked Songs' : 'Added to Liked Songs');
    return true;
  } catch (e) {
    if (S.me === account) setLiked(t.id, on);
    toast('Could not update like: ' + e.message, true);
    return false;
  } finally { likeBusy.delete(t.id); refreshPickerLike?.(); }
}

// =============================================================================================
// SoundCloud plan badge (Go+, Go, Artist Pro, Artist) in the title bar, with the time left.
// Same calls soundcloud.com's own subscription page makes. Free accounts get no badge.
// =============================================================================================
const PLAN = { subs: [], timer: 0, next: 0, loaded: 0 };
const DAY = 864e5;
function planFrom(j, consumer) {
  if (!j || typeof j !== 'object' || j.state !== 'active' || !j.package) return null;
  const k = j.package, plan = String(k.plan || ''), tier = String(k.tier || '');
  let label;
  if (consumer) label = plan === 'consumer-high-tier' ? 'Go+' : plan === 'consumer-mid-tier' ? 'Go' : '';
  else if (k.product === 'creator-subscription' && tier && tier !== 'free') label = tier === 'high' || /pro|unlimited/i.test(plan) ? 'Artist Pro' : 'Artist';
  if (!label) return null;
  const end = Date.parse(j.actual_end_date || (consumer ? j.expires_at : j.expiry_date) || '');
  return { label, end: Number.isFinite(end) ? end : 0, renews: j.recurring === true && !j.actual_end_date, trial: j.trial === true };
}
function planLeft(s, now = Date.now()) {
  const ms = s.end - now;
  if (!s.end || ms <= 0) return '';
  const n = ms < DAY ? Math.max(1, Math.ceil(ms / 36e5)) : Math.ceil(ms / DAY);
  const span = `${n} ${ms < DAY ? 'hour' : 'day'}${n === 1 ? '' : 's'}`;
  return s.renews ? `renews in ${span}` : `${span} left`;
}
function paintPlan() {
  const box = $('#plan');
  const now = Date.now();
  box.replaceChildren(...PLAN.subs.map((s) => {
    const left = planLeft(s, now);
    const day = s.end ? new Date(s.end).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
    const full = s.label.startsWith('Artist') ? s.label : 'SoundCloud ' + s.label;
    const tip = [full + (s.trial ? ' (free trial)' : ''), day ? (s.renews ? 'Renews automatically on ' : 'Ends on ') + day : '', 'Click to manage on SoundCloud'].filter(Boolean).join(' · ');
    const soon = !s.renews && s.end && s.end - now < 3 * DAY;
    return h('button', { class: 'plan-chip' + (soon ? ' soon' : ''), title: tip, onclick: () => sendIpc('open:https://soundcloud.com/you/subscriptions') },
      h('b', { text: s.label }), left ? h('span', { class: 'plan-left', text: left }) : null);
  }));
  box.hidden = !PLAN.subs.length;
  fitPlan();
  // every 30 min: redraw the countdown; ask SoundCloud again after 6 hours, or once if a renewal
  // or end date has passed since we last asked
  clearTimeout(PLAN.timer);
  PLAN.timer = setTimeout(() => {
    const t = Date.now();
    if (t >= PLAN.next || PLAN.subs.some((s) => s.end && s.end <= t && s.end > PLAN.loaded)) loadPlan(); else paintPlan();
  }, 30 * 60e3);
}
// Short on room: first drop the countdowns, then whole badges from the end (never half a badge).
function fitPlan() {
  const box = $('#plan');
  if (box.hidden) return;
  const kids = [...box.children];
  box.classList.remove('tight');
  for (const k of kids) k.hidden = false;
  if (box.scrollWidth <= box.clientWidth) return;
  box.classList.add('tight');
  for (let i = kids.length - 1; i > 0 && box.scrollWidth > box.clientWidth; i--) kids[i].hidden = true;
}
async function loadPlan() {
  if (!S.me) return;
  const get = (p) => api(p).catch(() => null);
  const [c, a] = await Promise.all([get('/payments/consumer-subscriptions/active'), get('/payments/subscriptions/active')]);
  PLAN.subs = [planFrom(c, true), planFrom(a, false)].filter(Boolean);
  PLAN.loaded = Date.now();
  PLAN.next = PLAN.loaded + 6 * 36e5;
  paintPlan();
}

// =============================================================================================
// Reposts (songs and playlists/albums). R reposts the current song, like on SoundCloud.
// =============================================================================================
const repostKind = (x) => (x && x.kind === 'playlist' ? 'playlist' : 'track');
const repostKey = (x) => repostKind(x) + ':' + Number(x.id);
const ownerOf = (x) => (x && ((x.user && x.user.id) || x.user_id)) || 0;
const repostBusy = new Set();
S.reposts = new Set();
async function loadReposts() {
  // SoundCloud caps these lists at 200 per page (more is a 400), so follow next_href
  const get = async (kind) => {
    try { return [...(await collectIds(`/me/${kind}_reposts/ids?limit=200`))].map((id) => `${kind}:${id}`); }
    catch { return []; }
  };
  const [a, b] = await Promise.all([get('track'), get('playlist')]);
  S.reposts = new Set([...a, ...b]);
  paintReposts();
}
// Why something can't be reposted ('' = it can). SoundCloud doesn't allow reposting your own
// uploads/playlists, private ones, or made-for-you mixes.
function repostBlock(x) {
  if (!x || !x.id || !S.me) return 'Nothing to repost';
  if (x.kind === 'system-playlist' || isRatingPl(x)) return 'This can’t be reposted';
  if (ownerOf(x) === S.me.id) return `You can’t repost your own ${repostKind(x) === 'playlist' ? 'playlist' : 'song'}`;
  if (x.sharing === 'private') return 'Private ' + (repostKind(x) === 'playlist' ? 'playlists' : 'songs') + ' can’t be reposted';
  return '';
}
const isReposted = (x) => !!(x && x.id && S.reposts.has(repostKey(x)));
function paintReposts() {
  const t = S.current, b = $('#btn-repost');
  const why = t ? repostBlock(t) : '';
  b.disabled = !t || !!why;
  b.classList.toggle('on', !why && isReposted(t));
  b.title = why || (t && isReposted(t) ? 'Remove repost' : 'Repost') + keyHint('repost');
  $$('[data-repost]').forEach((x) => { const on = S.reposts.has(x.dataset.repost); x.classList.toggle('on', on); x.title = on ? 'Remove repost' : 'Repost'; });
}
// a repost button for a playlist/album page; null if it can't be reposted
function repostButton(x) {
  if (repostBlock(x)) return null;
  const b = h('button', { class: 'iconbtn repostbtn', dataset: { repost: repostKey(x) }, onclick: () => toggleRepost(x) }, ic('repost'));
  b.classList.toggle('on', isReposted(x));
  b.title = isReposted(x) ? 'Remove repost' : 'Repost';
  return b;
}
async function toggleRepost(x) {
  const why = repostBlock(x);
  if (why) { if (x) toast(why, true); return; }
  const key = repostKey(x);
  if (repostBusy.has(key)) return;
  repostBusy.add(key);
  const on = S.reposts.has(key);
  if (on) S.reposts.delete(key); else S.reposts.add(key);
  paintReposts();
  try {
    await api(`/me/${repostKind(x)}_reposts/${Number(x.id)}`, on ? 'DELETE' : 'PUT');
    repostBanner(x, !on);
  } catch (e) {
    if (on) S.reposts.add(key); else S.reposts.delete(key);
    paintReposts();
    toast('Couldn’t update the repost: ' + e.message, true);
  } finally { repostBusy.delete(key); }
}
// The notification that drops in at the top ("You reposted …", "You commented …"), with Undo.
let bannerTimer = 0;
function notifyBanner({ art, ph, badge, kicker, title, sub, removed, undo }) {
  let box = $('#notify');
  if (!box) { box = h('div', { id: 'notify' }); document.body.append(box); }
  clearTimeout(bannerTimer);
  let card = null;
  const hide = () => { clearTimeout(bannerTimer); if (!card || !card.isConnected) return; card.classList.add('out'); const c = card; setTimeout(() => c.remove(), 320); };
  const arm = () => { clearTimeout(bannerTimer); bannerTimer = setTimeout(hide, 4200); };
  card = h('div', { class: 'nf-card' + (removed ? ' removed' : ''), role: 'status' },
    h('div', { class: 'nf-art' }, art ? imgEl(art) : h('div', { class: 'nf-ph' }, ic(ph || 'disc')), h('span', { class: 'nf-badge' }, ic(badge))),
    h('div', { class: 'nf-text' },
      h('span', { class: 'nf-kicker', text: kicker }),
      h('b', { class: 'nf-title', text: title }),
      sub ? h('span', { class: 'nf-sub', text: sub }) : null),
    undo ? h('button', { class: 'nf-undo', text: 'Undo', onclick: () => { hide(); undo(); } }) : null);
  card.addEventListener('mouseenter', () => clearTimeout(bannerTimer));
  card.addEventListener('mouseleave', arm);
  box.replaceChildren(card);
  arm();
}
function repostBanner(x, on) {
  const pl = repostKind(x) === 'playlist';
  const by = pl ? (x.user && x.user.username) || '' : tArtist(x);
  notifyBanner({
    art: pl ? plArt(x, 't300x300') : tArt(x, 't300x300'), ph: pl ? 'queue' : 'disc', badge: 'repost',
    kicker: on ? 'You reposted' : 'Repost removed', title: x.title || (pl ? 'Playlist' : 'Song'),
    sub: by ? (pl ? 'Playlist by ' : '') + by : '', removed: !on, undo: () => toggleRepost(x),
  });
}

// Your playlists: one click to make private; making one public asks first, since everyone can
// then find it on your profile.
async function setPlaylistSharing(p, priv) {
  if (!p || !p.id || !isMine(p)) return;
  if (!priv && !(await confirmDialog('Make playlist public?', `Anyone will be able to find and play “${p.title}” on SoundCloud, and it will show on your profile.`, 'Make public'))) return;
  try {
    await post('/pl/update', { id: Number(p.id), sharing: priv ? 'private' : 'public' });
    p.sharing = priv ? 'private' : 'public';
    toast(`“${p.title}” is now ${priv ? 'private' : 'public'}`);
    await loadPlaylists();
    if (S.route.v === 'playlist' && String(S.route.id) === String(p.id)) render();
  } catch (e) { toast('Couldn’t change privacy: ' + e.message, true); }
}

// Your playlist's cover photo: cropped to a centred square and re-encoded here as a JPEG (only
// plain pixels leave this PC), previewed, then sent to SoundCloud.
const PL_ART_MAX = 1200;
async function playlistPhotoJpeg(file) {
  if (!THEME_IMG_TYPES.test(file.type)) throw new Error('Use a PNG, JPG, WebP, GIF, BMP or AVIF picture');
  if (file.size > 25 * 1024 * 1024) throw new Error('That picture is too large (25 MB max)');
  const [w, hgt] = await loadImageSize(file);
  if (!w || !hgt || w * hgt > 64e6) throw new Error('That picture is too big (64 megapixels max)');
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { throw new Error('That image couldn’t be read'); }
  try {
    const side = Math.min(bmp.width, bmp.height), out = Math.min(PL_ART_MAX, side);
    const cv = document.createElement('canvas');
    cv.width = cv.height = out;
    const g = cv.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.fillStyle = '#000'; // see-through PNGs get black behind them, not JPEG's default
    g.fillRect(0, 0, out, out);
    g.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, out, out);
    for (const q of [0.9, 0.8, 0.7]) {
      const b = await new Promise((res) => cv.toBlob(res, 'image/jpeg', q));
      if (b && b.size <= 3.5 * 1024 * 1024) return { blob: b, side: out };
    }
    throw new Error('That picture couldn’t be made small enough');
  } finally { bmp.close(); }
}
// btn: the cover on the playlist page (gets the upload state), or null from the right-click menu
function editPlaylistPhoto(p, btn) {
  if (!p || !p.id || !(isMine(p) || ownRatingPl(p)) || (btn && btn.classList.contains('busy'))) return;
  const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif' });
  input.onchange = async () => {
    const f = input.files && input.files[0];
    if (!f) return;
    let pic;
    try { pic = await playlistPhotoJpeg(f); } catch (e) { return toast(e.message, true); }
    const url = URL.createObjectURL(pic.blob);
    let saving = false;
    const save = h('button', { class: 'btn primary' }, ic('check'), 'Use this photo');
    const close = openDialog('New playlist photo', [
      h('div', { class: 'art-edit-prev' }, imgEl(url)),
      h('p', { class: 'help', text: `This becomes the cover of “${p.title}” on SoundCloud too${p.sharing === 'private' ? '' : ', where anyone can see it'}. It’s cropped to a square.` }),
      pic.side < 500 ? h('p', { class: 'help warn', text: `This picture is small (${pic.side} px), so it may look blurry. 800 px or more looks best.` }) : null,
    ], [h('button', { class: 'btn', text: 'Cancel', onclick: () => close() }), save], 'art-edit-pop',
    () => { if (!saving) URL.revokeObjectURL(url); return true; });
    save.onclick = () => { saving = true; close(); uploadPlaylistPhoto(p, pic.blob, url, btn); };
  };
  input.click();
}
async function uploadPlaylistPhoto(p, blob, url, btn) {
  const live = btn && btn.isConnected ? btn : null;
  const img = live && live.querySelector('img');
  const label = live && live.querySelector('.art-edit-label');
  if (live) { live.classList.add('busy'); label.textContent = 'Uploading…'; }
  try {
    const r = await fetch('/pl/artwork?id=' + Number(p.id), { method: 'POST', body: blob });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'upload failed');
    if (j.artwork_url) {
      p.artwork_url = j.artwork_url;
      S.plPhoto.set(Number(p.id), j.artwork_url);
      const summary = S.playlists.find(item => Number(item.id) === Number(p.id));
      if (summary) { summary.artwork_url = j.artwork_url; renderSidebar(); }
    }
    if (j.saved_locally) {
      URL.revokeObjectURL(url);
      ratingCoverVersions.set(Number(p.id), Date.now());
      renderRatedSidebar();
      if (S.route.v === 'rated' && Number(S.ratedPl[String(S.route.n)]) === Number(p.id)) render();
      toast('Playlist photo updated');
      return;
    }
    toast(ownRatingPl(p) ? 'Photo uploaded, but Cloudwave couldn’t save a local copy' : 'Playlist photo updated');
    loadPlaylists();
    const ratedHere = S.route.v === 'rated' && Number(S.ratedPl[String(S.route.n)]) === Number(p.id);
    if (ownRatingPl(p)) renderRatedSidebar();
    if (!img) {
      URL.revokeObjectURL(url);
      if ((S.route.v === 'playlist' && String(S.route.id) === String(p.id)) || ratedHere) render();
      return;
    }
    img.src = url; // shows at once; switch to SoundCloud's copy when it has loaded
    const real = j.artwork_url ? artUrl(j.artwork_url, 't500x500') : '';
    if (!real) { URL.revokeObjectURL(url); return; }
    const pre = new Image();
    pre.onload = () => {
      if (img.src === url) img.src = real;
      URL.revokeObjectURL(url);
      dominant(real).then((c) => { const hero = live.closest('.hero'); if (c && hero) hero.style.setProperty('--hero', c.join(', ')); });
    };
    pre.onerror = () => URL.revokeObjectURL(url);
    pre.src = real;
  } catch (e) {
    URL.revokeObjectURL(url);
    toast('Couldn’t change the photo: ' + e.message, true);
  } finally {
    if (live) { live.classList.remove('busy'); label.textContent = 'Edit photo'; }
  }
}

// =============================================================================================
// Small dialogs (create playlist, add to playlist, confirm, import theme)
// =============================================================================================
// canClose (optional) can keep the dialog open, e.g. while an update installs
function openDialog(title, content, actions, cls, canClose) {
  const back = h('div', { class: 'pop-back' });
  const onEsc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(); } };
  // window-level capture runs before every other key handler, so Esc closes only this dialog
  const close = () => { if (canClose && !canClose()) return; back.remove(); window.removeEventListener('keydown', onEsc, true); };
  window.addEventListener('keydown', onEsc, true);
  const box = h('div', { class: 'pop' + (cls ? ' ' + cls : ''), role: 'dialog', 'aria-label': title },
    h('div', { class: 'pop-head' }, h('h3', { text: title }), h('button', { class: 'round ghost', title: 'Close (Esc)', onclick: () => close() }, ic('x'))),
    h('div', { class: 'pop-body' }, ...[].concat(content)),
    actions && actions.length ? h('div', { class: 'pop-actions' }, ...actions) : null);
  back.append(box);
  back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
  document.body.append(back);
  return close;
}
function confirmDialog(title, text, okLabel, danger) {
  return new Promise((res) => {
    let done = false;
    const settle = (v) => { if (!done) { done = true; res(v); } };
    // every way of closing (Cancel, ×, Esc, clicking outside) goes through canClose, so the answer
    // is always "no" unless the OK button settled it first
    const close = openDialog(title, [h('p', { class: 'help', text })], [
      h('button', { class: 'btn', text: 'Cancel', onclick: () => close() }),
      h('button', { class: 'btn ' + (danger ? 'danger-fill' : 'primary'), text: okLabel, onclick: () => { settle(true); close(); } }),
    ], null, () => { settle(false); return true; });
  });
}

// =============================================================================================
// Your playlists: create, add/remove songs, rename, delete; save other people's playlists
// =============================================================================================
const playlistPath = (id) => String(id).startsWith('soundcloud:system-playlists:')
  ? '/system-playlists/' + enc(id)
  : '/playlists/' + Number(id) + '?representation=full';

const canCopyPlaylist = (p) => Boolean(p && !p.is_album && plKey(p));

function playlistCopyTracks(source) {
  if (source.is_album) throw new Error('Choose a playlist to copy.');
  const count = source.track_count;
  const ids = source.tracks?.map(t => Number(t?.id));
  if (!ids || ids.some(id => !Number.isSafeInteger(id) || id <= 0) || (count != null && count > ids.length)) {
    throw new Error('SoundCloud didn’t return all the tracks for this playlist.');
  }
  if (ids.length > 500) throw new Error('SoundCloud allows up to 500 tracks in a playlist.');
  return ids;
}

let copyingPlaylist = false;
async function copyPlaylist(p) {
  if (!canCopyPlaylist(p) || !S.me || copyingPlaylist) return;
  const key = plKey(p);
  copyingPlaylist = true;
  try {
    const title = p.title || p.short_title || 'Playlist';
    if (!(await confirmDialog('Copy playlist?', 'Create a private copy of “' + title + '” in your library?', 'Copy playlist'))) return;
    const label = h('span', { text: 'Reading playlist…', role: 'status' });
    const percent = h('span', { text: '0%' });
    const ring = h('div', { class: 'copy-progress-ring', role: 'progressbar', 'aria-label': 'Copy playlist', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': '0' }, percent);
    let finished = false, created;
    const open = h('button', { class: 'btn primary', hidden: true, text: 'Open playlist', onclick: () => { close(); go({ v: 'playlist', id: created.id }); } });
    const done = h('button', { class: 'btn', hidden: true, text: 'Close', onclick: () => close() });
    const close = openDialog('Copy playlist', h('div', { class: 'copy-progress' }, ring, label), [done, open], null, () => finished);
    const progress = (value, message) => {
      ring.style.setProperty('--copy-progress', value + '%');
      ring.setAttribute('aria-valuenow', value);
      percent.textContent = value + '%';
      label.textContent = message;
    };
    try {
      progress(15, 'Reading playlist…');
      const source = await api(playlistPath(key));
      const tracks = playlistCopyTracks(source);
      progress(55, 'Creating private playlist…');
      const base = (source.title || source.short_title || title).replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim() || 'Playlist';
      created = await post('/pl/copy', { title: Array.from(base).slice(0, 93).join('') + ' (copy)', tracks });
      progress(100, 'Private copy created');
      open.hidden = false;
      loadPlaylists();
    } catch (e) {
      label.textContent = 'Couldn’t copy playlist: ' + e.message;
    } finally {
      finished = true;
      done.hidden = false;
      (created ? open : done).focus();
    }
  } finally { copyingPlaylist = false; }
}

const copyPlaylistButton = (p) => canCopyPlaylist(p) ? h('button', { class: 'pill', onclick: () => copyPlaylist(p) }, ic('copy'), 'Copy playlist') : null;
const plOwner = (p) => (p && ((p.user && p.user.id) || p.user_id)) || 0;
// the ★ playlists (and merged duplicates of them) are managed by ratings, never edited directly
const ratingPlIds = () => new Set(Object.values(S.ratedPl).concat(S.retiredPl || []).map(Number));
const isRatingPl = (p) => ratingPlIds().has(Number(p && p.id));
const isMine = (p) => !!(p && S.me && plOwner(p) === S.me.id && p.kind !== 'system-playlist' && !isRatingPl(p));
const ownPlaylists = () => S.playlists.filter(isMine);
function playlistCover(p, tracks = p.tracks) {
  const avatar = artRaw(p.user?.avatar_url, 'large');
  const cover = [p.artwork_url, p.calculated_artwork_url].find(url => url && artRaw(url, 'large') !== avatar);
  return cover || tracks?.find(t => t?.artwork_url)?.artwork_url || '';
}
const plArt = (p, size = 'large') => artUrl(playlistCover(p), size);

function newPlaylistDialog(tracks = [], open = !tracks.length, onCreated) {
  const name = h('input', { class: 'field wide', placeholder: 'My playlist', maxlength: '100' });
  let priv = true;
  const sw = h('button', { class: 'switch on', role: 'switch', 'aria-label': 'Private' });
  sw.onclick = () => { priv = !priv; sw.classList.toggle('on', priv); };
  const create = h('button', { class: 'btn primary' }, ic('plus'), 'Create');
  const close = openDialog('Create playlist', [
    h('label', { class: 'pop-label', text: 'Name' }), name,
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Private' }), h('span', { text: 'Only you can see it. Turn off to make it public on your profile.' })), sw),
    tracks.length ? h('p', { class: 'help', text: `“${tracks[0].title}”${tracks.length > 1 ? ` and ${tracks.length - 1} more` : ''} will be added.` }) : null,
  ], [h('button', { class: 'btn', text: 'Cancel', onclick: () => close() }), create]);
  const submit = async () => {
    if (create.disabled) return;
    const title = name.value.trim() || 'My playlist';
    create.disabled = true;
    try {
      const p = await post('/pl/create', { title, sharing: priv ? 'private' : 'public', tracks: tracks.map((t) => Number(t.id)) });
      close();
      toast(`Created “${(p && p.title) || title}”`);
      onCreated?.(p);
      await loadPlaylists();
      if (open && p && p.id) go({ v: 'playlist', id: p.id });
    } catch (e) { create.disabled = false; toast('Couldn’t create playlist: ' + e.message, true); }
  };
  create.onclick = submit;
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  setTimeout(() => name.focus(), 0);
}

// Library summaries omit membership. Keep only IDs, briefly, for repeat opens.
const playlistContents = new WeakMap();
async function pickerContains(p, id, signal) {
  let cached = playlistContents.get(p);
  if (!cached || cached.until < Date.now()) {
    const full = await api(playlistPath(p.id), 'GET', undefined, signal);
    if (signal.aborted || Number(full?.id) !== Number(p.id) || !isMine(full) || full.is_album) throw Error('Unavailable');
    const ids = playlistCopyTracks(full);
    cached = { ids, until: Date.now() + 60000 };
    playlistContents.set(p, cached);
    p.track_count = ids.length;
    if (!playlistCover(p)) p.calculated_artwork_url = playlistCover(full);
  }
  return cached.ids.includes(Number(id));
}

async function savePickerChanges(rows, t, account) {
  let failed = false, refresh = false;
  for (const row of rows) {
    if (S.me !== account) return false;
    if (row.saved == null || row.saved === row.checked) continue;
    const p = row.p;
    try {
      if (!p) {
        if (S.liked.has(t.id) !== row.checked && !await toggleLike(t, true)) { failed = true; continue; }
        refresh ||= S.route.v === 'liked';
      } else {
        if (!isMine(p) || p.is_album || playlistRemoved(p.id)) throw Error('Playlist unavailable');
        const result = await post(row.checked ? '/pl/add' : '/pl/remove', { id: Number(p.id), tracks: [Number(t.id)] });
        if (S.me !== account) return false;
        const current = S.playlists.find(x => Number(x.id) === Number(p.id)) || p;
        playlistContents.delete(p);
        playlistContents.delete(current);
        current.track_count = p.track_count = result.count;
        current.last_modified = p.last_modified = new Date().toISOString();
        refresh ||= S.route.v === 'playlist' && Number(S.route.id) === Number(p.id);
      }
      row.saved = row.checked;
    } catch (e) {
      failed = true;
      toast('Couldn’t update “' + row.name + '” — ' + e.message, true);
    }
  }
  if (refresh && S.me === account) render();
  return !failed;
}

function openSavePicker(t, anchor) {
  if (refreshPickerLike) return;
  const account = S.me, controller = new AbortController(), { signal } = controller;
  const liked = { name: 'Liked Songs', saved: S.liked.has(t.id), checked: S.liked.has(t.id) };
  const rows = ownPlaylists().filter(p => !p.is_album && p.id)
    .sort((a, b) => (Date.parse(b.last_modified) || 0) - (Date.parse(a.last_modified) || 0))
    .map(p => ({ p, name: p.title || 'Playlist', folder: folderOf(p.id), saved: null, checked: false }));
  const layer = h('div', { class: 'save-layer' });
  const panel = h('div', { class: 'save-panel', role: 'dialog', 'aria-label': 'Add to playlist' });
  const filter = h('input', { type: 'search', placeholder: 'Find a playlist', 'aria-label': 'Find a playlist', maxlength: 100 });
  const list = h('div', { class: 'save-list' });
  const cancel = h('button', { text: 'Cancel', onclick: () => close() });
  const done = h('button', { class: 'save-done', text: 'Done', hidden: true });
  let saving = false, flyout, folderTimer;
  function hideFolder() {
    clearTimeout(folderTimer);
    flyout?.remove();
    flyout = null;
    panel.classList.remove('save-behind');
    $('.save-active', panel)?.classList.remove('save-active');
  }
  function close() {
    if (saving) return;
    hideFolder();
    controller.abort();
    refreshPickerLike = null;
    layer.remove();
    anchor.focus({ preventScroll: true });
  }
  const section = text => h('div', { class: 'save-heading', text });
  const create = folder => h('button', { class: 'save-new', onclick: () => {
    newPlaylistDialog([t], false, p => {
      if (signal.aborted || account !== S.me) return;
      if (folder) moveToFolder(p.id, folder.id);
      rows.unshift({ p: librarySummary(p), name: p.title || 'Playlist', folder, saved: true, checked: true });
      filter.value = '';
      paint();
    });
  } }, ic('plus'), 'New playlist');
  function updateDone() {
    done.hidden = ![liked, ...rows].some(row => row.saved != null && row.saved !== row.checked);
  }
  function option(row) {
    const p = row.p;
    const count = p ? p.track_count : account.likes_count ?? S.liked.size;
    const art = p ? (playlistCover(p) ? imgEl(plArt(p), 'save-art') : h('div', { class: 'save-art' }, ic('queue'))) : likedArt('save-art');
    const button = h('button', { class: 'save-row', role: 'checkbox', 'aria-checked': String(row.checked),
      title: row.name, disabled: (row.saved == null && !row.error) || (!p && likeBusy.has(t.id)),
      onclick: () => {
        if (row.error) { check(row); return; }
        row.checked = !row.checked;
        for (const el of row.buttons) el.setAttribute('aria-checked', String(row.checked));
        updateDone();
      } }, art,
      h('div', { class: 'save-meta' }, h('b', { text: row.name }),
        h('span', null, !p ? ic('pin') : p.sharing === 'private' ? ic('lock') : null,
          row.error ? 'Couldn’t load · Retry' : row.saved == null ? 'Checking…' : fmtCount(count || 0) + (count === 1 ? ' song' : ' songs'))),
      h('span', { class: 'save-mark' }, ic('check')));
    row.buttons = (row.buttons || []).filter(el => el.isConnected);
    row.buttons.push(button);
    return button;
  }
  function showFolder(folder, button) {
    hideFolder();
    button.classList.add('save-active');
    const items = rows.filter(row => row.folder === folder);
    flyout = h('div', { class: 'save-panel save-folder', role: 'group', 'aria-label': folder.name },
      h('button', { class: 'save-back', onclick: () => { hideFolder(); button.focus(); } }, ic('back'), folder.name),
      create(folder), h('div', { class: 'save-list' }, section('Recently updated'), ...items.map(option)));
    layer.append(flyout);
    const w = layer.clientWidth, height = layer.clientHeight;
    const x = panel.offsetLeft, width = panel.offsetWidth;
    const left = x >= width + 8 ? x - width : x + width;
    const compact = left + width > w - 8;
    if (compact) panel.classList.add('save-behind');
    flyout.style.left = (compact ? x : left) + 'px';
    const y = button.getBoundingClientRect().top * height / innerHeight;
    flyout.style.top = clamp(y, 8, height - flyout.offsetHeight - 8) + 'px';
  }
  function folderButton(f) {
    const count = rows.filter(row => row.folder === f).length;
    const b = h('button', { class: 'save-row', 'aria-haspopup': 'true', onclick: () => showFolder(f, b),
      onmouseenter: () => { clearTimeout(folderTimer); folderTimer = setTimeout(() => showFolder(f, b), 180); },
      onmouseleave: () => clearTimeout(folderTimer),
      onkeydown: e => { if (e.key === 'ArrowRight') { showFolder(f, b); $('button', flyout).focus(); } } },
      h('div', { class: 'save-art' }, ic('folder')),
      h('div', { class: 'save-meta' }, h('b', { text: f.name }), h('span', { text: count + (count === 1 ? ' playlist' : ' playlists') })), ic('chevron'));
    return b;
  }
  function paint() {
    hideFolder();
    const q = filter.value.trim().toLowerCase();
    const matches = row => row.name.toLowerCase().includes(q);
    const saved = [liked, ...rows].filter(row => row.saved && matches(row));
    const recent = [liked, ...rows].filter(row => !row.saved && (q || !row.folder) && matches(row));
    const folders = S.folders.filter(matches);
    list.replaceChildren();
    if (saved.length) list.append(section('Saved in'), ...saved.map(option));
    if (recent.length || folders.length) list.append(section('Recently updated'), ...folders.map(folderButton), ...recent.map(option));
    if (!list.childElementCount) list.append(section('No playlists match'));
    updateDone();
  }
  async function check(row) {
    row.error = false;
    for (const el of row.buttons || []) el.disabled = true;
    try { row.checked = row.saved = await pickerContains(row.p, t.id, signal); }
    catch { row.error = true; }
    if (signal.aborted) return;
    for (const el of [...(row.buttons || [])]) if (el.isConnected) el.replaceWith(option(row));
  }
  refreshPickerLike = () => {
    if (saving) return;
    if (liked.saved === liked.checked) liked.checked = S.liked.has(t.id);
    liked.saved = S.liked.has(t.id);
    for (const el of [...(liked.buttons || [])]) if (el.isConnected) el.replaceWith(option(liked));
    updateDone();
  };
  done.onclick = async () => {
    if (saving) return;
    hideFolder();
    saving = panel.inert = true;
    done.textContent = 'Saving…';
    const ok = await savePickerChanges([liked, ...rows], t, account);
    saving = panel.inert = false;
    if (ok || S.me !== account) {
      close();
      if (ok) toast('Changes saved');
    } else {
      done.textContent = 'Retry';
      paint();
    }
  };
  filter.oninput = () => { paint(); list.scrollTop = 0; };
  list.onscroll = hideFolder;
  panel.append(section('Add to playlist'), h('label', { class: 'save-search' }, ic('search'), filter),
    create(null), list, h('div', { class: 'save-actions' }, cancel, done));
  layer.append(panel);
  document.body.append(layer);
  layer.onmousedown = e => { if (e.target === layer) close(); };
  window.addEventListener('keydown', e => {
    if ($('.pop-back')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (flyout) hideFolder(); else close();
    } else if (e.key === 'Tab') {
      const controls = $$('button:enabled, input', layer).filter(el => el.offsetWidth > 0);
      if (controls.length) {
        e.preventDefault();
        const index = controls.indexOf(document.activeElement);
        controls[(index + (e.shiftKey ? -1 : 1) + controls.length) % controls.length].focus();
      }
    }
    e.stopPropagation();
  }, { capture: true, signal });
  window.addEventListener('resize', close, { signal });
  paint();
  const rect = anchor.getBoundingClientRect(), width = layer.clientWidth, height = layer.clientHeight;
  const x = rect.right * width / innerWidth, y = rect.top * height / innerHeight;
  panel.style.left = clamp(x - panel.offsetWidth, 8, width - panel.offsetWidth - 8) + 'px';
  if (y >= panel.offsetHeight + 14) {
    panel.style.bottom = (height - y + 6) + 'px';
    panel.style.maxHeight = Math.min(490, y - 14) + 'px';
  } else {
    const top = clamp(rect.bottom * height / innerHeight + 6, 8, height - panel.offsetHeight - 8);
    panel.style.top = top + 'px';
    panel.style.maxHeight = Math.min(490, height - top - 8) + 'px';
  }
  filter.focus({ preventScroll: true });
  // Limit concurrent reads and cancel outstanding work when the picker closes.
  const queue = rows.slice();
  async function worker() {
    while (queue.length && !signal.aborted && S.me === account) await check(queue.shift());
  }
  Promise.all([worker(), worker(), worker()]).then(() => {
    if (!signal.aborted && !saving && !flyout && !list.scrollTop && !list.matches(':hover, :focus-within')) paint();
  });
}

function addToPlaylistDialog(tracks) {
  tracks = tracks.filter((t) => t && t.id);
  if (!tracks.length || !S.me) return;
  const filter = h('input', { class: 'field wide', placeholder: 'Find a playlist', maxlength: '100' });
  const list = h('div', { class: 'pick-list' });
  const paint = () => {
    const q = filter.value.trim().toLowerCase();
    const mine = ownPlaylists().filter((p) => !q || (p.title || '').toLowerCase().includes(q));
    list.replaceChildren(...mine.map((p) => h('button', { class: 'pick', onclick: () => add(p) },
      imgEl(plArt(p), 'pick-art'),
      h('div', { class: 'pick-meta' }, h('b', { text: p.title || 'Playlist' }), h('span', null, p.sharing === 'private' ? ic('lock') : null, `${fmtCount(p.track_count || 0)} songs`)))));
    if (!mine.length) list.append(h('p', { class: 'help', text: q ? 'No playlists match.' : 'You don’t have any playlists yet — create one.' }));
  };
  const close = openDialog(tracks.length === 1 ? `Add “${tracks[0].title}” to…` : `Add ${tracks.length} songs to…`, [
    h('button', { class: 'pick new', onclick: () => { close(); newPlaylistDialog(tracks); } }, h('div', { class: 'pick-art plus' }, ic('plus')), h('div', { class: 'pick-meta' }, h('b', { text: 'New playlist' }), h('span', { text: 'Create one with this song' }))),
    filter, list,
  ], null, 'pick-pop');
  let busy = false;
  const add = async (p) => {
    if (busy) return;
    busy = true;
    try {
      const r = await post('/pl/add', { id: Number(p.id), tracks: tracks.map((t) => Number(t.id)) });
      playlistContents.delete(p);
      close();
      toast(r && r.added ? `Added to “${p.title}”` : `Already in “${p.title}”`);
      if (r && typeof r.count === 'number') p.track_count = r.count;
      if (S.route.v === 'playlist' && Number(S.route.id) === Number(p.id)) render();
    } catch (e) { toast('Couldn’t add: ' + e.message, true); }
    finally { busy = false; }
  };
  filter.addEventListener('input', paint);
  paint();
  setTimeout(() => filter.focus(), 0);
}

async function removeFromPlaylist(pid, t) {
  try {
    await post('/pl/remove', { id: Number(pid), tracks: [Number(t.id)] });
    toast(`Removed “${t.title}”`);
    const p = S.playlists.find((x) => Number(x.id) === Number(pid));
    if (p) playlistContents.delete(p);
    if (p && p.track_count) p.track_count--;
    if (S.route.v === 'playlist' && Number(S.route.id) === Number(pid)) render();
  } catch (e) { toast('Couldn’t remove: ' + e.message, true); }
}

function editPlaylistDialog(p) {
  const name = h('input', { class: 'field wide', value: p.title || '', maxlength: '100' });
  let priv = p.sharing === 'private';
  const sw = h('button', { class: 'switch' + (priv ? ' on' : ''), role: 'switch', 'aria-label': 'Private' });
  sw.onclick = () => { priv = !priv; sw.classList.toggle('on', priv); };
  const save = h('button', { class: 'btn primary', text: 'Save' });
  const close = openDialog('Edit playlist', [
    h('label', { class: 'pop-label', text: 'Name' }), name,
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Private' }), h('span', { text: 'Only you can see it.' })), sw),
  ], [h('button', { class: 'btn', text: 'Cancel', onclick: () => close() }), save]);
  const submit = async () => {
    if (save.disabled) return;
    save.disabled = true;
    try {
      await post('/pl/update', { id: Number(p.id), title: name.value.trim() || p.title, sharing: priv ? 'private' : 'public' });
      close(); toast('Playlist updated');
      await loadPlaylists(); render();
    } catch (e) { save.disabled = false; toast('Couldn’t save: ' + e.message, true); }
  };
  save.onclick = submit;
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  setTimeout(() => { name.focus(); name.select(); }, 0);
}

async function deletePlaylist(p) {
  const ok = await confirmDialog('Delete playlist?', `“${p.title}” will be permanently deleted from your SoundCloud account. This can’t be undone.`, 'Delete', true);
  if (!ok) return;
  try {
    await post('/pl/delete', { id: Number(p.id) });
    removePlaylistFromLibrary(p.id, true);
    toast(`Deleted “${p.title}”`);
    loadPlaylists();
  } catch (e) { toast('Couldn’t delete: ' + e.message, true); }
}

// Saving someone else's playlist/album = liking it (that's what puts it in your SoundCloud library).
async function toggleSavePlaylist(p, btn) {
  if (!S.me || !p || !p.id) return;
  const id = Number(p.id), on = S.savedPl.has(id);
  const paint = (v) => { if (!btn) return; btn.classList.toggle('on', v); setIcon(btn, v ? 'saved' : 'save'); btn.title = v ? 'Remove from your library' : 'Save to your library'; };
  if (on) S.savedPl.delete(id); else S.savedPl.add(id);
  paint(!on);
  try {
    await api(`/users/${S.me.id}/playlist_likes/${id}`, on ? 'DELETE' : 'PUT');
    toast(on ? `Removed “${p.title}” from your library` : `Saved “${p.title}” to your library`);
    loadPlaylists();
  } catch (e) {
    if (on) S.savedPl.add(id); else S.savedPl.delete(id);
    paint(on);
    toast('Couldn’t update library: ' + e.message, true);
  }
}

// =============================================================================================
// Audio engine: MediaSource HLS loader + Web Audio graph (EQ, limiter, analyser)
// =============================================================================================
// Two players: `audio` is the song you hear and control; `spare` loads the next song for a
// crossfade and, once the fade starts, the two swap (the old song fades out on `spare`). The
// app's listeners are added with onAudio so they always follow `audio`.
const mkAudio = () => { const a = new Audio(); a.preload = 'auto'; return a; };
let audio = mkAudio(), spare = mkAudio();
const AUDIO_EV = [];
function onAudio(ev, fn) { AUDIO_EV.push([ev, fn]); audio.addEventListener(ev, fn); }
function swapAudio() {
  for (const [ev, fn] of AUDIO_EV) audio.removeEventListener(ev, fn);
  [audio, spare] = [spare, audio];
  for (const [ev, fn] of AUDIO_EV) audio.addEventListener(ev, fn);
}
const mseOK = (m) => { try { return !!(window.MediaSource && MediaSource.isTypeSupported(m)); } catch { return false; } };

class HlsLoader {
  constructor(a) { this.a = a; this.gen = 0; }
  start(info, mime, onFatal) {
    const gen = ++this.gen;
    this.segs = info.segs; this.init = info.init; this.mime = mime; this.onFatal = onFatal;
    this.seq = /mpeg/i.test(mime);
    this.starts = []; let t = 0;
    for (const s of this.segs) { this.starts.push(t); t += Number(s.d) || 0; }
    this.total = t; this.next = 0; this.seekGen = 0; this.busy = false; this.initDone = false; this.fails = 0;
    const ms = new MediaSource();
    this.ms = ms;
    const url = this.objectUrl = URL.createObjectURL(ms);
    ms.addEventListener('sourceopen', () => {
      URL.revokeObjectURL(url);
      if (this.objectUrl === url) this.objectUrl = null;
      if (gen !== this.gen) return;
      try {
        this.sb = ms.addSourceBuffer(mime);
        if (this.seq) this.sb.mode = 'sequence';
        if (this.total > 0) ms.duration = this.total;
      } catch (e) { this.onFatal && this.onFatal(e); return; }
      this.pump(gen);
    }, { once: true });
    this.a.src = url;
    this.onSeeking = () => this.seeking();
    this.a.addEventListener('seeking', this.onSeeking);
    this.timer = setInterval(() => this.pump(gen), 500);
  }
  stop() {
    this.gen++;
    if (this.objectUrl) { URL.revokeObjectURL(this.objectUrl); this.objectUrl = null; }
    clearInterval(this.timer);
    try { this.ac && this.ac.abort(); } catch { /* ignore */ }
    if (this.onSeeking) this.a.removeEventListener('seeking', this.onSeeking);
    this.sb = null; this.ms = null;
  }
  idxAt(t) { let lo = 0, hi = this.starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.starts[mid] <= t + 0.01) lo = mid; else hi = mid - 1; } return lo; }
  bufEnd(t) { const b = this.a.buffered; for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.25 && t < b.end(i) - 0.05) return b.end(i); return -1; }
  seeking() {
    const t = this.a.currentTime;
    if (this.bufEnd(t) >= 0) return;
    this.seekGen++;
    try { this.ac && this.ac.abort(); } catch { /* ignore */ }
    this.next = this.idxAt(t);
    this.pump(this.gen);
  }
  waitUpdate() {
    return new Promise((res, rej) => {
      const sb = this.sb;
      if (!sb || !sb.updating) return res();
      const cl = () => { sb.removeEventListener('updateend', ok); sb.removeEventListener('error', bad); };
      const ok = () => { cl(); res(); }, bad = () => { cl(); rej(new Error('append failed')); };
      sb.addEventListener('updateend', ok); sb.addEventListener('error', bad);
    });
  }
  async append(buf) {
    try { this.sb.appendBuffer(buf); }
    catch (e) {
      if (e.name !== 'QuotaExceededError') throw e;
      const t = this.a.currentTime;
      if (t > 15) { this.sb.remove(0, t - 10); await this.waitUpdate(); }
      this.sb.appendBuffer(buf);
    }
    await this.waitUpdate();
  }
  async fetchSeg(u) {
    this.ac = new AbortController();
    const r = await fetch('/media?u=' + enc(u), { signal: this.ac.signal });
    if (!r.ok) throw new Error('segment HTTP ' + r.status);
    return r.arrayBuffer();
  }
  async evict() {
    const t = this.a.currentTime, b = this.a.buffered;
    if (b.length && b.start(0) < t - 120) { this.sb.remove(0, Math.max(0, t - 40)); await this.waitUpdate(); }
  }
  async pump(gen) {
    if (gen !== this.gen || this.busy || !this.sb || this.sb.updating) return;
    const n = this.segs.length;
    while (this.next < n && this.bufEnd(this.starts[this.next] + 0.1) >= this.starts[this.next] + (Number(this.segs[this.next].d) || 0) - 0.2) this.next++;
    const cur = this.a.currentTime;
    if (this.next >= n) {
      // everything from here to the end is appended; a later seek into evicted data reopens the source
      if (this.ms && this.ms.readyState === 'open') { try { this.ms.endOfStream(); } catch { /* ignore */ } }
      return;
    }
    if (this.starts[this.next] - cur > 60) return; // enough buffered ahead
    this.busy = true;
    const sg = this.seekGen;
    try {
      if (this.init && !this.initDone) {
        const ib = await this.fetchSeg(this.init);
        if (gen !== this.gen) return;
        await this.append(ib);
        this.initDone = true;
      }
      const i = this.next;
      const buf = await this.fetchSeg(this.segs[i].u);
      if (gen !== this.gen || sg !== this.seekGen) return;
      await this.evict();
      if (gen !== this.gen) return;
      if (this.seq) this.sb.timestampOffset = this.starts[i];
      await this.append(buf);
      if (sg === this.seekGen) this.next = i + 1;
      this.fails = 0;
    } catch (e) {
      if (e.name !== 'AbortError' && gen === this.gen && ++this.fails > 4) { this.stop(); this.onFatal && this.onFatal(e); }
    } finally {
      if (gen === this.gen) { this.busy = false; setTimeout(() => this.pump(gen), 0); }
    }
  }
}

// decks: each player's own gain (the crossfade), both feeding the same EQ → limiter → analyser
const FX = { ctx: null, decks: null, pre: null, lim: null, an: null, gf: [], pnodes: [] };
const deckGain = (el) => (FX.decks && FX.decks.get(el)) || null;
// Sets a player's level now, dropping any fade still scheduled on it.
function setGain(el, v) {
  const g = deckGain(el);
  if (!g) return;
  g.gain.cancelScheduledValues(0);
  g.gain.setValueAtTime(v, FX.ctx.currentTime);
}
// ---- Volume leveling --------------------------------------------------------------------------
// SoundCloud has no loudness data, so each song is measured while it plays: a K-weighted
// (ITU-R BS.1770) tap on each player gives its loudness, and that player's leveling gain moves
// it towards LVL_TARGET: quickly in the first seconds, then barely at all, so nothing pumps.
// What a song measured is remembered on this PC, so the next time it starts at the right level.
const LVL = { decks: new Map(), timer: 0, buf: null, cache: null, prior: -9 };
const LVL_TARGET = -14, LVL_CUT = -12, LVL_BOOST = 6; // LUFS; the most it turns a song down / up (dB)
const LVL_GATE = -45; // blocks quieter than this (silence, fade-outs) don't count
const LVL_KEEP = 2000;
const dbGain = (db) => Math.pow(10, db / 20);
function lvlCache() {
  if (!LVL.cache) {
    const o = store.get('cw.loud', {});
    LVL.cache = new Map(Object.entries(o && typeof o === 'object' ? o : {}).filter(([k, v]) => /^\d{1,20}$/.test(k) && typeof v === 'number' && v > -60 && v < 3));
    const v = [...LVL.cache.values()].sort((a, b) => a - b);
    if (v.length >= 5) LVL.prior = v[v.length >> 1]; // a typical song, until this one is measured
  }
  return LVL.cache;
}
const lvlSave = debounce(() => {
  const c = lvlCache();
  while (c.size > LVL_KEEP) c.delete(c.keys().next().value);
  store.set('cw.loud', Object.fromEntries([...c].map(([k, v]) => [k, Math.round(v * 10) / 10])));
}, 5000);
function lvlDeck(C, el, src, lv) {
  // K-weighting: a +4 dB shelf above ~1.7 kHz and a high-pass at 38 Hz
  const k1 = C.createBiquadFilter(); k1.type = 'highshelf'; k1.frequency.value = 1681; k1.gain.value = 4;
  const k2 = C.createBiquadFilter(); k2.type = 'highpass'; k2.frequency.value = 38; k2.Q.value = -6;
  const an = C.createAnalyser(); an.fftSize = 4096;
  const mute = C.createGain(); mute.gain.value = 0; // analysers only run when connected onwards
  k1.connect(k2); k2.connect(an); an.connect(mute); mute.connect(C.destination);
  LVL.decks.set(el, { src, lv, k1, an, id: '', sum: 0, n: 0, tapped: false });
}
// A new song on this player: start it at its remembered level (or a typical one).
function lvlStart(el, t) {
  const d = LVL.decks.get(el);
  if (!d) return;
  lvlKeep(d);
  d.id = t && t.id ? String(t.id) : ''; d.sum = 0; d.n = 0;
  if (!S.set.level) return;
  const known = d.id ? lvlCache().get(d.id) : undefined;
  const db = clamp(LVL_TARGET - (known !== undefined ? known : LVL.prior), LVL_CUT, LVL_BOOST);
  d.lv.gain.cancelScheduledValues(0);
  d.lv.gain.setValueAtTime(dbGain(db), FX.ctx.currentTime);
}
// Remember what a song measured once there's enough of it (5 s of music).
function lvlKeep(d) {
  if (!d.id || d.n < 50) return;
  const L = 10 * Math.log10(d.sum / d.n) - 0.691 + 3.01; // analysers mix to mono; BS.1770 sums channels
  const c = lvlCache();
  c.delete(d.id); c.set(d.id, L); // newest last, so the oldest go first when trimming
  lvlSave();
}
function lvlTick() {
  if (!FX.ctx || FX.ctx.state !== 'running') return;
  for (const [el, d] of LVL.decks) {
    // the volume slider acts on the player itself, before this tap: measure the song, not the slider
    const vol = el.muted ? 0 : el.volume;
    if (el.paused || !d.id || !(vol > 0.01)) continue;
    if (!LVL.buf || LVL.buf.length !== d.an.fftSize) LVL.buf = new Float32Array(d.an.fftSize);
    d.an.getFloatTimeDomainData(LVL.buf);
    let ms = 0;
    for (let i = 0; i < LVL.buf.length; i++) ms += LVL.buf[i] * LVL.buf[i];
    ms /= LVL.buf.length * vol * vol;
    if (!(ms > 0) || 10 * Math.log10(ms) - 0.691 + 3.01 < LVL_GATE) continue;
    d.sum += ms; d.n++;
    if (d.n < 10) continue; // ~1 s before the first move
    const L = 10 * Math.log10(d.sum / d.n) - 0.691 + 3.01;
    const db = clamp(LVL_TARGET - L, LVL_CUT, LVL_BOOST);
    d.lv.gain.setTargetAtTime(dbGain(db), FX.ctx.currentTime, d.n < 80 ? 0.8 : 4);
    if (d.n % 300 === 0) lvlKeep(d); // every ~30 s of music
  }
}
// Turns the measuring on or off to match the setting (and resets the levels when off).
function lvlApply() {
  if (!FX.ctx) return;
  const on = !!S.set.level;
  for (const [el, d] of LVL.decks) {
    if (on && !d.tapped) { d.src.connect(d.k1); d.tapped = true; }
    if (!on && d.tapped) { try { d.src.disconnect(d.k1); } catch { /* not connected */ } d.tapped = false; }
    if (!on) { d.lv.gain.cancelScheduledValues(0); d.lv.gain.setValueAtTime(1, FX.ctx.currentTime); }
    else if (d.id && d.n === 0) { const id = d.id; d.id = ''; lvlStart(el, { id }); }
  }
  clearInterval(LVL.timer); LVL.timer = 0;
  if (on) LVL.timer = setInterval(lvlTick, 100);
  else for (const d of LVL.decks.values()) lvlKeep(d);
  rebuildChain(); // boosting needs the clipping limiter
}

// ---- Speed and reverb -------------------------------------------------------------------------
// Speed changes the players' rate; with Keep pitch off, the pitch moves with it (the classic
// "slowed" and "sped up" sound). Reverb is a convolver with a generated room tail, mixed in after
// the EQ; it's only in the chain while it's above 0, so it costs nothing when off.
const SPEED_MIN = 0.5, SPEED_MAX = 1.5;
const speedNow = () => Math.round(num(S.set.speed, SPEED_MIN, SPEED_MAX, 1) * 100) / 100;
const reverbNow = () => Math.round(num(S.set.reverb, 0, 1, 0) * 100) / 100;
const FX_PRESETS = [['Normal', 1, false, 0], ['Slowed + reverb', 0.85, false, 0.4], ['Sped up', 1.25, false, 0]];
function applySpeed() {
  const r = speedNow();
  for (const el of [audio, spare]) {
    el.defaultPlaybackRate = r; // survives loading the next song
    el.playbackRate = r;
    el.preservesPitch = !!S.set.keepPitch;
  }
  paintFxBadge();
}
function paintFxBadge() {
  const r = speedNow(), rv = reverbNow(), b = $('#pl-fx');
  if (!b) return;
  const parts = [];
  if (r !== 1) parts.push(r + '×');
  if (rv > 0) parts.push('reverb');
  b.textContent = parts.join(' · ');
  b.hidden = !parts.length;
  b.title = parts.length ? 'Speed and reverb are on (Settings → Audio & EQ)' : '';
}
// A stereo room tail: decaying noise, slightly different per side so it sounds wide.
function reverbIR(C) {
  const len = Math.floor(C.sampleRate * 2.6), ir = C.createBuffer(2, len, C.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = ir.getChannelData(ch);
    for (let i = 0; i < len; i++) { const t = i / C.sampleRate; d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.2) * (t < 0.012 ? t / 0.012 : 1); }
  }
  return ir;
}
// Adds the reverb after `last` in the chain; returns the new end of the chain.
function reverbStage(C, last) {
  const rv = reverbNow();
  if (!(rv > 0)) return last;
  if (!FX.rv) {
    FX.rv = { conv: C.createConvolver(), wet: C.createGain(), dry: C.createGain(), sum: C.createGain() };
    FX.rv.conv.buffer = reverbIR(C);
    FX.rv.conv.connect(FX.rv.wet); FX.rv.wet.connect(FX.rv.sum); FX.rv.dry.connect(FX.rv.sum);
  }
  const r = FX.rv;
  last.connect(r.dry); last.connect(r.conv);
  r.wet.gain.value = rv * 0.7;
  r.dry.gain.value = 1 - rv * 0.25; // keep the overall level about the same
  return r.sum;
}
function applyReverb() {
  if (!FX.ctx) return paintFxBadge();
  const on = reverbNow() > 0;
  if (on !== !!FX.rvOn) rebuildChain(); // in or out of the chain
  else if (on && FX.rv) {
    const t = FX.ctx.currentTime, rv = reverbNow();
    FX.rv.wet.gain.setTargetAtTime(rv * 0.7, t, 0.05);
    FX.rv.dry.gain.setTargetAtTime(1 - rv * 0.25, t, 0.05);
  }
  paintFxBadge();
}

function ensureGraph() {
  if (FX.ctx) { if (FX.ctx.state === 'suspended') FX.ctx.resume().catch(() => {}); return; }
  try {
    const C = new AudioContext({ latencyHint: 'playback' });
    FX.ctx = C;
    FX.pre = C.createGain();
    const decks = new Map();
    for (const el of [audio, spare]) {
      // player → its volume leveling → its crossfade gain → the shared chain
      const src = C.createMediaElementSource(el), lv = C.createGain(), g = C.createGain();
      src.connect(lv); lv.connect(g); g.connect(FX.pre);
      decks.set(el, g);
      lvlDeck(C, el, src, lv);
    }
    decks.get(spare).gain.value = 0; // the spare player stays silent until a crossfade
    FX.decks = decks;
    FX.lim = C.createDynamicsCompressor();
    FX.lim.threshold.value = -1; FX.lim.knee.value = 0; FX.lim.ratio.value = 20; FX.lim.attack.value = 0.002; FX.lim.release.value = 0.08;
    FX.an = C.createAnalyser();
    FX.an.fftSize = 2048;
    FX.an.smoothingTimeConstant = 0.78;
    FX.gf = GEQ_F.map((f) => { const b = C.createBiquadFilter(); b.type = 'peaking'; b.frequency.value = f; b.Q.value = GEQ_Q; b.gain.value = 0; return b; });
    FX.an.connect(C.destination);
    rebuildChain();
    lvlApply();
  } catch (e) { console.warn('audio graph unavailable', e); }
}
function coeffs(st, fs) {
  const g = st.g || 0, q = Math.max(0.05, st.q || 0.707);
  const A = Math.pow(10, g / 40), w0 = (2 * Math.PI * Math.min(st.f, fs * 0.4995)) / fs, cs = Math.cos(w0), sn = Math.sin(w0), al = sn / (2 * q), sA = 2 * Math.sqrt(A) * al;
  switch (st.type) {
    case 'LS': return [A * ((A + 1) - (A - 1) * cs + sA), 2 * A * ((A - 1) - (A + 1) * cs), A * ((A + 1) - (A - 1) * cs - sA), (A + 1) + (A - 1) * cs + sA, -2 * ((A - 1) + (A + 1) * cs), (A + 1) + (A - 1) * cs - sA];
    case 'HS': return [A * ((A + 1) + (A - 1) * cs + sA), -2 * A * ((A - 1) + (A + 1) * cs), A * ((A + 1) + (A - 1) * cs - sA), (A + 1) - (A - 1) * cs + sA, 2 * ((A - 1) - (A + 1) * cs), (A + 1) - (A - 1) * cs - sA];
    case 'LP': return [(1 - cs) / 2, 1 - cs, (1 - cs) / 2, 1 + al, -2 * cs, 1 - al];
    case 'HP': return [(1 + cs) / 2, -(1 + cs), (1 + cs) / 2, 1 + al, -2 * cs, 1 - al];
    case 'NO': return [1, -2 * cs, 1, 1 + al, -2 * cs, 1 - al];
    case 'BP': return [al, 0, -al, 1 + al, -2 * cs, 1 - al];
    case 'AP': return [1 - al, -2 * cs, 1 + al, 1 + al, -2 * cs, 1 - al];
    default: return [1 + al * A, -2 * cs, 1 - al * A, 1 + al / A, -2 * cs, 1 - al / A]; // PK
  }
}
function magDb(c, f, fs) {
  const w = (2 * Math.PI * f) / fs, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = c[0] + c[1] * c1 + c[2] * c2, ni = -(c[1] * s1 + c[2] * s2), dr = c[3] + c[4] * c1 + c[5] * c2, di = -(c[4] * s1 + c[5] * s2);
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di) + 1e-30);
}
function eqStages() {
  const e = S.eq;
  if (!e.enabled) return [];
  if (e.mode === 'graphic') return GEQ_F.map((f, i) => ({ type: 'PK', f, g: e.gains[i], q: GEQ_Q }));
  return e.filters.filter((f) => f.on).slice(0, 16);
}
function makeNode(C, st) {
  const f = clamp(st.f, 10, C.sampleRate * 0.49);
  if (st.type === 'LS' || st.type === 'HS') {
    // Web Audio shelves ignore Q; use exact RBJ coefficients so squig.link/AutoEQ shelves match.
    const c = coeffs(Object.assign({}, st, { f }), C.sampleRate);
    return C.createIIRFilter([c[0], c[1], c[2]], [c[3], c[4], c[5]]);
  }
  const b = C.createBiquadFilter();
  b.frequency.value = f;
  const qdb = 20 * Math.log10(Math.max(0.05, st.q));
  switch (st.type) {
    case 'LP': b.type = 'lowpass'; b.Q.value = qdb; break;
    case 'HP': b.type = 'highpass'; b.Q.value = qdb; break;
    case 'NO': b.type = 'notch'; b.Q.value = st.q; break;
    case 'BP': b.type = 'bandpass'; b.Q.value = st.q; break;
    case 'AP': b.type = 'allpass'; b.Q.value = st.q; break;
    default: b.type = 'peaking'; b.Q.value = st.q; b.gain.value = st.g;
  }
  return b;
}
function rebuildChain() {
  const C = FX.ctx;
  if (!C) return;
  const dis = (n) => { try { n.disconnect(); } catch { /* not connected */ } };
  dis(FX.pre); FX.gf.forEach(dis); FX.pnodes.forEach(dis); dis(FX.lim);
  if (FX.rv) { dis(FX.rv.sum); dis(FX.rv.dry); } // the convolver → wet → sum wiring stays
  FX.pnodes = [];
  let nodes = [];
  if (S.eq.enabled) {
    // flat graphic bands are skipped entirely: each connected biquad costs DSP time per sample
    if (S.eq.mode === 'graphic') { applyGraphic(true); nodes = FX.gf.filter((_, i) => Math.abs(S.eq.gains[i]) >= 0.05); }
    else { nodes = FX.pnodes = eqStages().map((st) => makeNode(C, st)); }
  }
  let last = FX.pre;
  for (const n of nodes) { last.connect(n); last = n; }
  last = reverbStage(C, last);
  FX.rvOn = last !== (nodes.length ? nodes[nodes.length - 1] : FX.pre);
  if (needLimiter()) { last.connect(FX.lim); last = FX.lim; }
  last.connect(FX.an);
  FX.sig = chainSig();
  applyPreamp();
}
// The limiter only matters when the EQ can push the signal above its original level.
// Volume leveling can turn quiet songs up and reverb adds to the level, so they always get one.
function needLimiter() { return !!S.eq.limiter && (!!S.set.level || reverbNow() > 0 || (S.eq.enabled && (S.eq.preamp + curvePeak()) > 0.05)); }
function chainSig() {
  if (!S.eq.enabled) return needLimiter() ? 'off|L' : 'off';
  const g = S.eq.mode === 'graphic' ? S.eq.gains.map((v) => (Math.abs(v) >= 0.05 ? 1 : 0)).join('') : 'p';
  return `${S.eq.mode}|${g}|${needLimiter() ? 'L' : ''}`;
}
function applyGraphic(instant) {
  if (!FX.ctx) return;
  const t = FX.ctx.currentTime;
  FX.gf.forEach((b, i) => { if (instant) b.gain.value = S.eq.gains[i]; else b.gain.setTargetAtTime(S.eq.gains[i], t, 0.015); });
}
function applyPreamp() {
  if (!FX.ctx) return;
  FX.pre.gain.setTargetAtTime(Math.pow(10, (S.eq.enabled ? S.eq.preamp : 0) / 20), FX.ctx.currentTime, 0.02);
}
function eqChanged(structural) {
  if (structural || (FX.ctx && chainSig() !== FX.sig)) rebuildChain();
  else { if (S.eq.mode === 'graphic') applyGraphic(false); applyPreamp(); }
  saveSettings();
  drawCurve();
}

// =============================================================================================
// Player
// =============================================================================================
const P = { loadId: 0, hls: null, fails: 0, loading: false, resume: null };

// Stream quality setting. SoundCloud decides which streams an account gets (the 256 kbps "hq"
// AAC stream is only offered to Go+ subscribers); this picks among what's offered.
const QUALITY = {
  best: ['Best available', 'Highest bitrate SoundCloud offers you (AAC 256 kbps with Go+).'],
  standard: ['Standard', 'Up to 160 kbps. Same as SoundCloud without Go+.'],
  saver: ['Data saver', 'Lowest bitrate available, for slow or metered connections.'],
};
function streamKbps(x) {
  const pre = String(x.preset || ''), m = /_(\d+)k/i.exec(pre);
  if (m) return Number(m[1]);
  if (x.quality === 'hq') return 256;
  if (/opus/i.test(pre)) return 64;
  return 128; // mp3_0_0 / mp3_1_0 and unknowns
}
// SoundCloud's adaptive-bitrate streams ("abr_sq", "abr_hq"; a playlist of other streams) can't
// be resolved by web clients (they answer 404), so they're only ever a last resort.
const isAbr = (x) => /^abr_/i.test(String(x.preset || '')) || /mpegurl/i.test((x.format && x.format.mime_type) || '');
// Some uploads are only offered DRM-encrypted. Those need the browser's DRM module, which WebView2
// doesn't have, so they can't play here. False when the track's streams aren't known yet.
function drmOnly(t) {
  const list = ((t && t.media && t.media.transcodings) || []).filter((x) => x && x.format);
  return list.length > 0 && list.every((x) => /encrypted/i.test(x.format.protocol || ''));
}
const DRM_NOTE = 'copy-protected (DRM), so it only plays on soundcloud.com';
const playable = (t) => isTrack(t) && !drmOnly(t);
// Every playable stream, best first. Playback tries them in order until one resolves.
function rankTranscodings(t) {
  const list = ((t.media && t.media.transcodings) || []).filter((x) => x && x.url && x.format);
  const mode = QUALITY[S.set.quality] ? S.set.quality : 'best';
  const proto = (x) => {
    const p = x.format.protocol || '', m = x.format.mime_type || '';
    if (/encrypted/i.test(p)) return -1;
    if (isAbr(x)) return 0;
    if (p === 'hls' && /mp4/.test(m) && mseOK(m)) return 4;
    if (p === 'hls' && /mpeg/.test(m) && mseOK('audio/mpeg')) return 3;
    if (p === 'progressive') return 2;
    if (p === 'hls' && mseOK(m)) return 1;
    return -1;
  };
  const pref = (k) => (mode === 'saver' ? -k : mode === 'standard' ? (k <= 160 ? 1000 + k : -k) : k);
  // full track over 30 s preview, real streams over adaptive ones, then the quality preference,
  // then the most reliable protocol
  const rank = (x) => [x.snipped ? 0 : 1, isAbr(x) ? 0 : 1, pref(streamKbps(x)), proto(x)];
  const cands = list.filter((x) => proto(x) >= 0).map((x) => [rank(x), x]);
  cands.sort((a, b) => { for (let i = 0; i < 4; i++) if (a[0][i] !== b[0][i]) return b[0][i] - a[0][i]; return 0; });
  return cands.map((c) => c[1]);
}
function qualityLabel(tc) {
  if (tc.snipped) return 'Preview · 30s';
  const pre = String(tc.preset || ''), m = /(aac|mp3|opus)_(\d+)k/i.exec(pre);
  return m ? `${m[1].toUpperCase()} ${m[2]} kbps` : /mp3/.test(pre) ? 'MP3 128 kbps' : /opus/.test(pre) ? 'Opus 64 kbps'
    : (tc.format.mime_type || '').split(';')[0].replace('audio/', '').toUpperCase();
}
function setLoading(on) { P.loading = on; $('#btn-play').classList.toggle('loading', on); }
function showQuality(tc) {
  const q = $('#pl-quality');
  q.textContent = qualityLabel(tc);
  q.classList.toggle('preview', !!tc.snipped);
  P.snipped = !!tc.snipped;
}

// Finds the best stream SoundCloud gives us for `t` and starts loading it into the player `el`.
// Returns null once `alive()` says the result is no longer wanted (another song was picked).
async function openStream(t, el, alive, onFatal) {
  if (!t.media || !t.track_authorization) {
    const arr = await api('/tracks?ids=' + t.id);
    const f = Array.isArray(arr) ? arr[0] : null;
    if (f) Object.assign(t, f);
  }
  if (!alive()) return null;
  const cands = rankTranscodings(t);
  if (!cands.length) {
    if (t.policy !== 'BLOCK' && drmOnly(t)) throw Object.assign(new Error(DRM_NOTE), { drm: true });
    throw new Error(t.policy === 'BLOCK' ? 'not available in your region' : 'no playable stream');
  }
  // If SoundCloud refuses one stream, fall back to the next best instead of skipping the song.
  let tc = null, info = null, lastErr = null;
  for (const c of cands.slice(0, 4)) {
    try { info = await post('/resolve', { u: c.url, a: t.track_authorization || '', p: c.format.protocol }); tc = c; break; } catch (e) { lastErr = e; }
    if (!alive()) return null;
  }
  if (!alive()) return null;
  if (!tc) throw lastErr || new Error('no playable stream');
  let hls = null;
  if (info.kind === 'progressive') el.src = '/media?u=' + enc(info.url);
  else { hls = new HlsLoader(el); hls.start(info, tc.format.mime_type, onFatal); }
  return { tc, hls };
}

async function loadTrack(t, autoplay = true, startAt = 0) {
  const id = ++P.loadId;
  xfReset(); // a song picked by hand (or a reload) ends any crossfade
  S.current = t;
  P.resume = null;
  ensureGraph();
  if (P.hls) { P.hls.stop(); P.hls = null; }
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  setGain(audio, 1);
  lvlStart(audio, t);
  updateNowPlaying();
  setLoading(true);
  try {
    const r = await openStream(t, audio, () => id === P.loadId, (e) => { if (id === P.loadId) failTrack(t, e, id); });
    if (!r) return;
    paintCommentBtn(); // whether comments are allowed is only known now for some songs
    showQuality(r.tc);
    P.hls = r.hls;
    if (startAt > 0) audio.addEventListener('loadedmetadata', () => { if (id === P.loadId) audio.currentTime = startAt; }, { once: true });
    if (autoplay) await playSafe();
    else setLoading(false);
    P.fails = 0;
  } catch (e) {
    if (id === P.loadId) { paintCommentBtn(); failTrack(t, e, id); }
  }
}
function failTrack(t, e, id) {
  if (P.failedId === id) return; // HLS loader and <audio> may both report the same failure
  P.failedId = id;
  if (P.hls) { P.hls.stop(); P.hls = null; }
  setLoading(false);
  if (e && e.drm) {
    // only found out now (the list didn't say): take it out of the queue and go on, like a locked
    // song that was never queued. The queue shrinks each time, so this can't loop.
    const q = S.queue;
    if (q.tracks[q.order[q.pos]] === t) { q.order.splice(q.pos, 1); q.pos--; renderQueuePanel(); }
    $$(`.tr[data-tid="${Number(t.id)}"]`).forEach((r) => r.classList.add('drm'));
    toast(`Skipped “${t.title}”: ${DRM_NOTE}`);
    if (q.pos + 1 < q.order.length || S.set.repeat === 'all' || S.set.autoplay !== false) setTimeout(() => { if (id === P.loadId) next(false); }, 300);
    return;
  }
  toast(`Can't play “${t.title}”: ${e.message || e}`, true);
  if (++P.fails < 5 && S.queue.pos < S.queue.order.length - 1) setTimeout(() => { if (id === P.loadId) next(true); }, 1200);
}
async function playSafe() {
  ensureGraph();
  try { await audio.play(); } catch (e) { if (e.name !== 'AbortError') { setLoading(false); throw e; } }
}
function togglePlay() {
  if (!S.current) return;
  if (P.resume) { const r = P.resume; loadTrack(r.t, true, r.pos); return; }
  if (!audio.src) { loadTrack(S.current, true); return; }
  if (audio.paused) playSafe().catch((e) => toast('Playback failed: ' + e.message, true)); else audio.pause();
}

function playFrom(tracks, i, ctx) {
  // locked (DRM-only) songs never enter the queue, like greyed-out songs on Spotify
  const all = tracks.filter(isTrack), list = all.filter(playable);
  if (!list.length) { if (all.length) toast(all.length === 1 ? `“${all[0].title}” is ${DRM_NOTE}` : `Nothing here plays in Cloudwave: it's all ${DRM_NOTE}`); return; }
  // start at the picked song, or the first playable one after it
  const from = all.indexOf(tracks[i]);
  const first = from >= 0 ? all.slice(from).find(playable) : null;
  const start = first ? list.indexOf(first) : 0;
  // a new queue object: nothing of the old one (its autoplay songs, an autoplay fetch still
  // under way) carries over into this one
  cancelAutoplay();
  const q = S.queue = { name: (ctx && ctx.name) || '', route: (ctx && ctx.route) || null, tracks: list.slice(), order: list.map((_, k) => k), pos: 0 };
  if (S.set.shuffle) { q.order = shuffled(q.order.filter((k) => k !== start)); q.order.unshift(start); q.pos = 0; }
  else q.pos = start;
  $('#np-ctx').textContent = q.name || 'Your queue';
  playPos(q.pos);
}
// `a` holds positions in the queue's song list. With "Shuffle favors your ratings", higher-rated
// songs tend to come up sooner (a weighted random order; every song still plays once per pass).
const RATE_W = [1.5, 0.3, 0.6, 1.5, 2.5, 4]; // unrated (like 3★), then 1★ … 5★
function shuffled(a) {
  if (S.set.rateShuffle) {
    const ts = S.queue.tracks;
    return a.map((k) => [k, Math.pow(Math.random(), 1 / RATE_W[ratingOf(ts[k])])]).sort((x, y) => y[1] - x[1]).map((x) => x[0]);
  }
  a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a;
}
function playPos(pos) {
  const q = S.queue;
  if (pos < 0 || pos >= q.order.length) return;
  q.pos = pos;
  const t = q.tracks[q.order[pos]];
  // reaching the autoplay part of the queue: say so where it shows what's playing
  if (q.auto && q.auto.has(q.order[pos]) && q.name !== AUTO_NAME) {
    q.name = AUTO_NAME; q.route = null;
    $('#np-ctx').textContent = AUTO_NAME;
  }
  loadTrack(t, true);
  renderQueuePanel();
  autoplayPrefetch();
}
function next(auto) {
  const q = S.queue;
  if (auto && S.set.repeat === 'one' && S.current) { audio.currentTime = 0; playSafe().catch(() => {}); return; }
  // the crossfade already loaded the next song: switch to it without a gap
  const n = upcoming();
  if (xfReady(n)) return xfStart(n, auto ? 0.05 : 0.12);
  if (q.pos + 1 < q.order.length) return playPos(q.pos + 1);
  if (S.set.repeat === 'all' && q.order.length) {
    if (S.set.shuffle) q.order = shuffled(q.order);
    return playPos(0);
  }
  if (S.set.autoplay !== false && S.current) {
    // the queue ran out before the prefetch landed (or it failed): fetch now, then carry on
    const at = q.pos, load = P.loadId, epoch = autoEpoch;
    autoplayMore().then((ok) => {
      if (S.queue !== q || q.pos !== at || load !== P.loadId || epoch !== autoEpoch || S.set.autoplay === false) return;
      if (q.pos + 1 < q.order.length) playPos(q.pos + 1);
      else if (!ok && auto) { audio.pause(); audio.currentTime = 0; }
    });
    return;
  }
  if (auto) { audio.pause(); audio.currentTime = 0; }
}

// Autoplay: when the queue ends, keep going with similar songs, like soundcloud.com's autoplay
// station. Fetched as the last song starts, so "Up next" already shows what comes after. The
// station for the last song comes first; SoundCloud's related songs are the fallback.
const AUTO_NAME = 'Autoplay · similar songs';
const AUTO_BATCH = 25;
let autoBusy = null, autoBusyQ = null; // the fetch under way, and the queue it's for
let autoEpoch = 0, autoController = null;
function cancelAutoplay() {
  autoEpoch++;
  autoController?.abort();
  autoController = autoBusy = autoBusyQ = null;
}
function autoplayPrefetch() {
  const q = S.queue;
  if (S.set.autoplay !== false && S.set.repeat !== 'all' && q.order.length && q.pos >= q.order.length - 1) autoplayMore();
}
function autoplayMore() {
  const q = S.queue, seed = S.current;
  // one fetch per queue at a time; one still running for an older queue doesn't hold up this one
  if (autoBusy && autoBusyQ === q) return autoBusy;
  if (!seed || !seed.id || !S.me) return Promise.resolve(false);
  autoBusyQ = q;
  autoController = new AbortController();
  const { signal } = autoController;
  const p = autoBusy = (async () => {
    const have = new Set(q.tracks.map((t) => Number(t && t.id)));
    const sid = Number(seed.id);
    for (const p of [`/stations/soundcloud:track-stations:${sid}/tracks?limit=50`, `/tracks/${sid}/related?limit=50`]) {
      let list = [];
      try {
        if (signal.aborted) return false;
        const d = await api(p, 'GET', undefined, signal);
        list = ((d && d.collection) || []).map((x) => (x && x.track ? x.track : x)).filter((x) => x && Number.isSafeInteger(Number(x.id)) && Number(x.id) > 0);
      } catch { continue; }
      list = list.filter((t, i, a) => !have.has(Number(t.id)) && a.findIndex((u) => Number(u.id) === Number(t.id)) === i);
      list = (await hydrate(list.slice(0, AUTO_BATCH * 2), signal)).filter((t) => t.policy !== 'BLOCK' && !drmOnly(t)).slice(0, AUTO_BATCH);
      if (signal.aborted || S.queue !== q || S.set.autoplay === false) return false;
      if (!list.length) continue;
      const start = q.tracks.length;
      q.auto = q.auto || new Set();
      list.forEach((_, i) => q.auto.add(start + i));
      q.tracks.push(...list);
      q.order.push(...list.map((_, i) => start + i));
      renderQueuePanel();
      return true;
    }
    return false;
  })().catch(() => false).finally(() => { if (autoBusy === p) autoBusy = autoBusyQ = null; });
  return p;
}
// Turning autoplay off takes its upcoming songs out of the queue.
function autoplayDrop() {
  cancelAutoplay();
  const q = S.queue;
  if (!q.auto) return;
  q.order = q.order.filter((k, i) => i <= q.pos || !q.auto.has(k));
  renderQueuePanel();
}
// Where a song you queue goes: before the upcoming autoplay songs, like on SoundCloud.
function queueEndIndex(q) {
  const i = q.auto ? q.order.findIndex((k, j) => j > q.pos && q.auto.has(k)) : -1;
  return i >= 0 ? i : q.order.length;
}
function prev() {
  if (audio.currentTime > 3 || S.queue.pos <= 0) { audio.currentTime = 0; return; }
  playPos(S.queue.pos - 1);
}
function setShuffle(on) {
  S.set.shuffle = on;
  const q = S.queue;
  if (q.order.length) {
    const cur = q.order[q.pos];
    if (on) { const rest = shuffled(q.order.filter((k) => k !== cur)); q.order = [cur, ...rest]; q.pos = 0; }
    else {
      // back to list order, keeping only songs still in the queue (not autoplay songs taken out
      // when autoplay was turned off, nor songs skipped as unplayable)
      const keep = new Set(q.order);
      q.order = q.tracks.map((_, k) => k).filter((k) => keep.has(k));
      q.pos = Math.max(0, q.order.indexOf(cur));
    }
  }
  $('#btn-shuffle').classList.toggle('on', on);
  saveSettings();
  renderQueuePanel();
}
function cycleRepeat() {
  S.set.repeat = { off: 'all', all: 'one', one: 'off' }[S.set.repeat] || 'off';
  paintRepeat();
  saveSettings();
  renderQueuePanel(); // the Autoplay switch there says when Repeat all overrides it
}
function paintRepeat() {
  const b = $('#btn-repeat');
  b.classList.toggle('on', S.set.repeat !== 'off');
  b.classList.toggle('one', S.set.repeat === 'one');
  b.title = ({ off: 'Enable repeat', all: 'Repeat one', one: 'Disable repeat' }[S.set.repeat] || 'Enable repeat') + keyHint('repeat');
}
function playNext(t) {
  if (drmOnly(t)) return toast(`“${t.title}” is ${DRM_NOTE}`);
  const q = S.queue;
  if (!q.order.length) return playFrom([t], 0, { name: 'Your queue' });
  q.tracks.push(t);
  q.order.splice(q.pos + 1, 0, q.tracks.length - 1);
  renderQueuePanel();
  toast('Playing next: ' + t.title);
}
function addToQueue(t) {
  if (drmOnly(t)) return toast(`“${t.title}” is ${DRM_NOTE}`);
  const q = S.queue;
  if (!q.order.length) return playFrom([t], 0, { name: 'Your queue' });
  q.tracks.push(t);
  q.order.splice(queueEndIndex(q), 0, q.tracks.length - 1);
  renderQueuePanel();
  toast('Added to queue');
}

// ---- Gapless playback and crossfade ---------------------------------------------------------
// The next song is loaded on the spare player ~25 s ahead, so it starts the moment this one
// ends (gapless, like Spotify with Crossfade off). With Crossfade on, it starts that many seconds
// early while this one fades out. With Smart transitions, SoundCloud's waveform of each song
// says where the music really ends (and whether it starts with silence), so silent endings don't
// count towards the fade. Pausing, seeking or picking a song mid-fade ends the old song at once.
const XF = { prep: null, tail: null, gen: 0, gapT: 0 };
const XF_AHEAD = 25; // seconds before the fade to start loading the next song
const xfSecs = () => (FX.decks ? Math.round(num(S.set.xfade, 0, 12, 0)) : 0);

// The song next(true) would play, if a crossfade into it makes sense.
function upcoming() {
  const q = S.queue;
  if (S.set.repeat === 'one' || q.pos + 1 >= q.order.length) return null;
  const t = q.tracks[q.order[q.pos + 1]];
  return t && t.id && isTrack(t) ? { pos: q.pos + 1, t } : null;
}

// Waveforms: where the music starts and ends, as fractions of the song (null if unknown).
const WAVE = new Map(); // track id → { v, p }
function parseWave(j) {
  const s = j && Array.isArray(j.samples) ? j.samples : null;
  if (!s || s.length < 100 || s.length > 20000) return null;
  let max = 0;
  for (const v of s) if (typeof v === 'number' && v > max) max = v;
  if (!(max > 0)) return null;
  const quiet = Math.max(1, max * 0.025); // about −32 dB below the loudest moment
  const loud = (v) => typeof v === 'number' && v > quiet;
  let a = 0, b = s.length - 1;
  while (a < s.length && !loud(s[a])) a++;
  while (b > a && !loud(s[b])) b--;
  return a < b ? { lead: a / s.length, end: (b + 1) / s.length } : null;
}
function waveLoad(t) {
  const id = Number(t && t.id);
  if (!id) return Promise.resolve(null);
  let e = WAVE.get(id);
  if (!e) {
    e = { v: null, p: null };
    const u = typeof t.waveform_url === 'string' ? t.waveform_url.replace(/\.png$/, '.json') : '';
    e.p = /^https:\/\/wave\.sndcdn\.com\/[\w-]+\.json$/.test(u)
      ? fetch('/media?u=' + enc(u)).then((r) => (r.ok ? r.json() : null)).then((j) => (e.v = parseWave(j))).catch(() => null)
      : Promise.resolve(null);
    WAVE.set(id, e);
    if (WAVE.size > 300) WAVE.delete(WAVE.keys().next().value);
  }
  return e.p;
}
const waveNow = (t) => { const e = WAVE.get(Number(t && t.id)); return e ? e.v : null; };
// Where this song's music ends, in seconds of a song `dur` long.
function musicEnd(t, dur) {
  const w = S.set.xfSmart !== false ? waveNow(t) : null;
  // ignore odd waveforms that would cut more than a third of the song
  if (w && w.end < 1 && (1 - w.end) * dur < dur / 3) return Math.min(dur, w.end * dur + 0.3);
  return dur;
}

function once(el, ev, ms = 20000) {
  return new Promise((res, rej) => {
    const off = () => { clearTimeout(tm); el.removeEventListener(ev, ok); el.removeEventListener('error', bad); };
    const ok = () => { off(); res(); };
    const bad = () => { off(); rej(new Error('media error')); };
    const tm = setTimeout(() => { off(); rej(new Error('timed out')); }, ms);
    el.addEventListener(ev, ok);
    el.addEventListener('error', bad);
  });
}
function clearPlayer(el, hls) {
  if (hls) hls.stop();
  el.pause();
  el.removeAttribute('src');
  el.load();
}

// Load the next song into the spare player, silent and ready at its first note.
function xfPrepare(t) {
  xfDrop();
  const gen = ++XF.gen, el = spare;
  const p = XF.prep = { t, el, gen, ready: false, failed: false, hls: null, tc: null, live: 0 };
  const alive = () => XF.gen === gen;
  setGain(el, 0);
  lvlStart(el, t);
  el.volume = audio.volume;
  (async () => {
    // a silent intro is only skipped with Crossfade on (the setting lives with it)
    const w = S.set.xfSmart !== false && xfSecs() ? await waveLoad(t) : null;
    if (!alive()) return;
    const onFatal = (e) => {
      if (XF.prep === p) { p.failed = true; clearPlayer(el, p.hls); p.hls = null; }
      else if (p.live && p.live === P.loadId) failTrack(t, e, P.loadId); // it was already playing
    };
    const r = await openStream(t, el, alive, onFatal);
    if (!r) return;
    p.hls = r.hls; p.tc = r.tc;
    if (el.readyState < 1) await once(el, 'loadedmetadata');
    if (!alive()) return;
    // skip a silent intro (up to 6 s); the fade-in covers the rest
    const lead = w && Number.isFinite(el.duration) ? w.lead * el.duration - 0.1 : 0;
    if (lead > 0.3 && lead <= 6) { el.currentTime = lead; await once(el, 'seeked'); }
    if (el.readyState < 3) await once(el, 'canplay');
    if (alive()) p.ready = true;
  })().catch(() => {
    if (XF.prep === p) { p.failed = true; clearPlayer(el, p.hls); p.hls = null; } // the normal song change handles it
  });
}
// Forget a prepared song (the queue changed, or a song was picked by hand).
function xfDrop() {
  gapCancel();
  const p = XF.prep;
  XF.prep = null;
  XF.gen++;
  if (p && p.el === spare) clearPlayer(spare, p.hls);
}
const xfReady = (n) => !!(n && XF.prep && XF.prep.ready && XF.prep.t === n.t && FX.ctx);

// Hand over to the prepared song: it becomes the current one now and fades in over `len`
// seconds while the old one fades out on the spare player.
function xfStart(n, len) {
  const p = XF.prep, C = FX.ctx;
  XF.prep = null;
  gapCancel();
  xfEndTail();
  const old = audio, oldHls = P.hls;
  swapAudio(); // audio = the new song; controls, progress, stats and comments follow it
  P.hls = p.hls; P.resume = null; P.fails = 0;
  p.live = ++P.loadId;
  const q = S.queue;
  q.pos = n.pos;
  if (q.auto && q.auto.has(q.order[n.pos]) && q.name !== AUTO_NAME) { q.name = AUTO_NAME; q.route = null; $('#np-ctx').textContent = AUTO_NAME; }
  S.current = n.t;
  updateNowPlaying();
  showQuality(p.tc);
  paintCommentBtn();
  setLoading(false);
  autoplayPrefetch();
  // equal-power curves keep the overall loudness even through the blend
  const k = 64, up = new Float32Array(k), down = new Float32Array(k);
  for (let i = 0; i < k; i++) { const x = i / (k - 1); up[i] = Math.sin(x * Math.PI / 2); down[i] = Math.cos(x * Math.PI / 2); }
  const at = C.currentTime + 0.02;
  for (const [el, curve] of [[audio, up], [old, down]]) {
    const g = deckGain(el).gain;
    g.cancelScheduledValues(0);
    g.setValueAtTime(curve[0], C.currentTime);
    g.setValueCurveAtTime(curve, at, len);
  }
  XF.tail = { el: old, hls: oldHls, timer: setTimeout(xfEndTail, (len + 0.3) * 1000) };
  playSafe().catch(() => {});
}
// Stop the old song that's fading out, and make sure the current one is at full level.
function xfEndTail() {
  const tl = XF.tail;
  if (!tl) return;
  XF.tail = null;
  clearTimeout(tl.timer);
  clearPlayer(tl.el, tl.hls);
  setGain(tl.el, 0);
  setGain(audio, 1);
}
function xfReset() { xfEndTail(); xfDrop(); }

// Gapless: progress updates come only ~4×/s, so the switch is timed to land just before the
// last note instead of waiting for 'ended' (which still switches if this timer is late).
const GAP_EARLY = 0.05; // seconds before the end to start the next song, covering its start-up
function gapCancel() { clearTimeout(XF.gapT); XF.gapT = 0; }
function gapArm(now) {
  const d = audio.duration, rate = audio.playbackRate || 1;
  if (XF.gapT || !Number.isFinite(d)) return;
  const left = (d - now) / rate;
  if (left > 0.6) return;
  const el = audio;
  XF.gapT = setTimeout(() => {
    XF.gapT = 0;
    if (audio !== el || audio.paused || XF.tail) return;
    const n = upcoming();
    if (xfReady(n)) xfStart(n, 0.03);
  }, Math.max(0, (left - GAP_EARLY) * 1000));
}

// Runs with the progress updates (~4×/s while playing).
function xfTick() {
  if (XF.tail || audio.paused || P.resume || P.loading) return;
  const n = upcoming(), t = S.current;
  if (!n || !t || P.snipped || !FX.decks) { if (XF.prep) xfDrop(); return; }
  const dur = curDur(), now = audio.currentTime;
  if (!(dur > 0)) return;
  // crossfade only songs long enough to blend; the rest (and Crossfade off) go gapless
  const X = dur > xfSecs() * 2 + 4 ? xfSecs() : 0;
  if (X) waveLoad(t);
  const end = X ? musicEnd(t, dur) : dur;
  if (now < end - X - XF_AHEAD) return;
  if (!XF.prep || XF.prep.t !== n.t) xfPrepare(n.t);
  else if (!XF.prep.ready) return;
  else if (!X) gapArm(now);
  // the song's seconds pass faster or slower than real ones when Speed isn't 1×
  else if (now >= end - X) xfStart(n, Math.max(1, Math.min(X, end - now)) / (audio.playbackRate || 1));
}
onAudio('timeupdate', xfTick);
onAudio('pause', () => { gapCancel(); xfEndTail(); });
onAudio('seeking', () => { gapCancel(); xfEndTail(); });
onAudio('ratechange', gapCancel);

// A running AudioContext keeps the audio thread busy even in silence, so park it shortly after pause.
let suspendT = 0;
onAudio('play', () => {
  clearTimeout(suspendT);
  if (FX.ctx && FX.ctx.state === 'suspended') FX.ctx.resume().catch(() => {});
  document.body.classList.add('is-playing'); setIcon($('#btn-play'), 'pause'); mediaState(); wakeViz();
});
onAudio('pause', () => {
  document.body.classList.remove('is-playing'); setIcon($('#btn-play'), 'play'); mediaState(); saveLast();
  decay = 15; wakeViz();
  clearTimeout(suspendT);
  suspendT = setTimeout(() => { if (audio.paused && FX.ctx && FX.ctx.state === 'running') FX.ctx.suspend().catch(() => {}); }, 2000);
});
onAudio('playing', () => setLoading(false));
onAudio('waiting', () => setLoading(true));
onAudio('canplay', () => { if (!audio.paused) setLoading(false); });
onAudio('ended', () => next(true));

// ---- Discord status ------------------------------------------------------------------------
// Sends a small description of the current track to the app shell, which validates it and shows
// "Listening to Cloudwave" through the Discord app on this PC. Opt-in; cleared while paused.
const DISCORD_ID = /^\d{15,21}$/;
let discordStatus = 'off', discordSent = false;
function discordArt(t) {
  const u = t && (t.artwork_url || (t.user && t.user.avatar_url));
  return typeof u === 'string' ? u.replace(/-(large|t\d+x\d+|crop|original|small|badge|tiny|mini)\.(jpg|png|webp)/, '-t500x500.$2') : '';
}
const discordUpdate = debounce(() => {
  if (!(S.set.discord && DISCORD_ID.test(S.set.discordId || '') && S.me)) {
    if (discordSent) { sendIpc('presence:' + JSON.stringify({ on: false })); discordSent = false; }
    return;
  }
  const t = S.current, playing = !!(t && !audio.paused);
  const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : tDur(t) / 1000;
  sendIpc('presence:' + JSON.stringify({
    on: true, id: S.set.discordId, playing,
    title: t ? t.title : '', artist: tArtist(t), url: (t && t.permalink_url) || '', art: discordArt(t),
    pos: audio.currentTime || 0, dur,
  }));
  discordSent = true;
}, 700);
for (const ev of ['playing', 'pause', 'seeked']) onAudio(ev, discordUpdate);

// ---- Tray ---------------------------------------------------------------------------------------
// With "Keep playing in the tray" on, closing the window hides it next to the clock. The tray
// icon's mini player shows what this sends: sent on changes only, it counts the seconds itself.
// Sent with the tray off too: the window title and the taskbar's Play/Pause button follow it.
const trayOn = () => S.set.tray !== false;
function sendTray() { sendIpc('tray:' + (trayOn() ? '1' : '0')); trayState(); }
// Start with Windows: the app shell adds or removes Cloudwave in Windows' list of startup apps
function sendAutostart() { sendIpc('autostart:' + (S.set.autostart ? '1' : '0')); }
function trayState() { clearTimeout(trayT); trayT = setTimeout(sendTrayState, 120); }
function sendTrayState() {
  const t = S.current, cs = getComputedStyle(document.documentElement), v = (n) => cs.getPropertyValue(n).trim();
  sendIpc('tray-state:' + JSON.stringify({
    title: t ? String(t.title || '').slice(0, 200) : '',
    artist: t ? tArtist(t).slice(0, 200) : '',
    art: tArt(t),
    playing: !!(t && !audio.paused),
    run: !!(t && !audio.paused && audio.readyState >= 3),
    pos: P.resume ? P.resume.pos : audio.currentTime || 0,
    dur: t ? curDur() : 0,
    at: Date.now(),
    c: { bg: v('--bg'), surface: v('--solid'), fg: v('--fg'), dim: v('--fg-dim'), accent: v('--accent'), accent2: v('--accent-2') },
  }));
}
for (const ev of ['play', 'pause', 'playing', 'waiting', 'seeked', 'durationchange', 'emptied']) onAudio(ev, trayState);

onAudio('error', () => {
  if (!audio.getAttribute('src') || !S.current) return;
  const err = audio.error;
  failTrack(S.current, new Error(err ? `media error ${err.code}` : 'media error'), P.loadId);
});

function updateNowPlaying() {
  const t = S.current;
  const art = tArt(t, 't500x500'), small = tArt(t, 't300x300');
  for (const [id, src] of [['#np-art', art], ['#pl-art', small], ['#imm-art', art]]) { const i = $(id); if (src) i.src = src; else i.removeAttribute('src'); }
  $('#pl-title').textContent = t ? t.title : '—';
  $('#pl-artist').textContent = tArtist(t);
  setMarquee($('#np-title'), t ? t.title : 'Pick something to play');
  $('#np-artist').textContent = tArtist(t);
  $('#imm-title').textContent = t ? t.title : '';
  $('#imm-artist').textContent = tArtist(t);
  $('#pl-quality').textContent = '';
  document.title = t ? `${t.title} · ${tArtist(t)} — Cloudwave` : 'Cloudwave';
  paintLikes();
  paintReposts();
  repaintStars();
  if (CM.tid !== Number(t && t.id)) { closeComposer(false); loadComments(t); }
  markPlaying();
  renderNpInfo();
  renderQueuePanel();
  if (S.set.adaptive && small) dominant(small).then((c) => { if (c && S.current === t) document.documentElement.style.setProperty('--dyn', c.join(', ')); });
  mediaMeta();
  saveLast();
  discordUpdate();
  trayState();
}
function setMarquee(el, text) {
  el.classList.remove('scroll');
  const span = h('span', { text });
  el.replaceChildren(span);
  requestAnimationFrame(() => {
    const w = span.offsetWidth;
    if (w > el.clientWidth + 2) {
      span.textContent = text + '   ' + text;
      el.style.setProperty('--mqx', `-${w + 3 * 22}px`);
      const dur = Math.max(8, w / 35);
      el.style.setProperty('--mq', `${dur}s`);
      el.style.setProperty('--mqs', String(Math.round(dur * 0.85 * 30))); // moving part of each pass at 30 fps
      el.classList.add('scroll');
    }
  });
}
function markPlaying() {
  $$('.tr.playing').forEach((r) => r.classList.remove('playing'));
  if (S.current) $$(`.tr[data-tid="${Number(S.current.id)}"]`).forEach((r) => r.classList.add('playing'));
}
function renderNpInfo() {
  const box = $('#np-info'), t = S.current;
  if (!t) { box.replaceChildren(h('div', { class: 'card-head' }, h('span', { text: 'About' })), h('div', { class: 'np-queue-name', text: 'Play something to see details here.' })); return; }
  const stats = h('div', { class: 'stat-grid' },
    h('div', { class: 'stat' }, h('b', { text: fmtCount(t.playback_count) }), h('span', { text: 'Plays' })),
    h('div', { class: 'stat' }, h('b', { text: fmtCount(t.likes_count) }), h('span', { text: 'Likes' })),
    h('div', { class: 'stat' }, h('b', { text: fmtCount(t.reposts_count) }), h('span', { text: 'Reposts' })));
  const credits = [];
  const pm = t.publisher_metadata || {};
  if (t.user) credits.push(['Uploader', t.user.username, () => go({ v: 'user', id: t.user.id })]);
  if (pm.artist && (!t.user || pm.artist !== t.user.username)) credits.push(['Artist', pm.artist]);
  if (pm.writer_composer) credits.push(['Writer / Composer', pm.writer_composer]);
  if (pm.album_title) credits.push(['Album', pm.album_title]);
  if (t.label_name || pm.publisher) credits.push(['Label', t.label_name || pm.publisher]);
  if (t.genre) credits.push(['Genre', t.genre]);
  const when = t.display_date || t.release_date || t.created_at;
  if (when) credits.push(['Released', new Date(when).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })]);
  box.replaceChildren(
    h('div', { class: 'card-head' }, h('span', { text: 'Credits' }), t.permalink_url ? h('button', { class: 'link', text: 'Open on SoundCloud', onclick: () => sendIpc('open:' + t.permalink_url) }) : null),
    stats,
    ...credits.map(([role, who, fn]) => h('div', { class: 'credit' }, h('div', { class: 'who' }, h('b', { text: who }), h('span', { text: role })), fn ? h('button', { class: 'btn small', text: 'View', onclick: fn }) : null)),
  );
}
// Settings → Autoplay, also where SoundCloud has it: under what's up next.
function autoplayRow(after) {
  const on = () => S.set.autoplay !== false;
  const sub = h('span');
  const sw = h('button', { class: 'switch', role: 'switch', 'aria-label': 'Autoplay station' });
  const paint = () => {
    sw.classList.toggle('on', on());
    sw.setAttribute('aria-checked', String(on()));
    sub.textContent = on() && S.set.repeat === 'all' ? 'Repeat all is on, so the queue loops instead.' : 'Hear similar songs when the queue ends.';
  };
  sw.onclick = () => {
    S.set.autoplay = !on();
    saveSettings();
    paint();
    if (on()) autoplayPrefetch(); else autoplayDrop();
    renderQueuePanel();
    if (after) after();
  };
  paint();
  return h('div', { class: 'q-autoplay' }, h('div', { class: 'lbl' }, h('b', { text: 'Autoplay station' }), sub), sw);
}
function renderQueuePanel() {
  const q = S.queue, box = $('#np-queue');
  $('#np-qname').textContent = q.name ? `Next from: ${q.name}` : '';
  const items = q.order.slice(q.pos + 1, q.pos + 31);
  if (!items.length) { box.replaceChildren(h('div', { class: 'np-queue-name', text: S.set.autoplay !== false && S.current ? 'Autoplay picks similar songs when this one ends.' : 'Nothing queued.' }), autoplayRow()); return; }
  let autoShown = q.name === AUTO_NAME; // already playing autoplay: no divider needed
  box.replaceChildren(...items.flatMap((k, j) => {
    const t = q.tracks[k];
    const row = h('button', { class: 'qi', onclick: () => playPos(q.pos + 1 + j), oncontextmenu: (e) => trackMenu(e, t) },
      imgEl(tArt(t, 'large')), h('div', { class: 'qm' }, h('div', { class: 'qt', text: t.title }), h('div', { class: 'qa', text: tArtist(t) })), h('span', { class: 'qd', text: fmtTime(tDur(t)) }));
    if (autoShown || !q.auto || !q.auto.has(k)) return [row];
    autoShown = true;
    return [h('div', { class: 'q-auto-head' }, ic('sparkle'), h('b', { text: 'Autoplay' }), h('span', { text: 'similar songs' })), row];
  }), autoplayRow());
}

// media keys / Windows media overlay
function mediaMeta() {
  if (!('mediaSession' in navigator)) return;
  const t = S.current;
  try {
    navigator.mediaSession.metadata = t ? new MediaMetadata({ title: t.title, artist: tArtist(t), album: S.queue.name || 'Cloudwave', artwork: tArt(t, 't500x500') ? [{ src: location.origin + tArt(t, 't500x500'), sizes: '500x500' }] : [] }) : null;
  } catch { /* ignore */ }
}
function mediaState() { try { navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing'; } catch { /* ignore */ } }
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  const set = (a, f) => { try { ms.setActionHandler(a, f); } catch { /* unsupported */ } };
  set('play', () => togglePlay()); set('pause', () => audio.pause());
  set('nexttrack', () => next(false)); set('previoustrack', () => prev());
  set('seekto', (d) => { if (d && Number.isFinite(d.seekTime)) audio.currentTime = d.seekTime; });
}

// The song you're on, so it comes back next time. The app keeps it in a file, like the stats,
// so it doesn't depend on the webview's own storage; localStorage keeps a copy as before.
function saveLast(final = false) {
  if (!S.me || !S.current) return Promise.resolve();
  const t = S.current;
  const v = { t: { id: t.id, kind: 'track', title: t.title, artwork_url: t.artwork_url, duration: t.duration, full_duration: t.full_duration, permalink_url: t.permalink_url, user: t.user && { id: t.user.id, username: t.user.username, avatar_url: t.user.avatar_url }, publisher_metadata: t.publisher_metadata && { artist: t.publisher_metadata.artist } }, pos: (P.resume ? P.resume.pos : audio.currentTime) || 0, q: S.queue.name, at: Date.now() };
  store.set(accountKey('cw.last'), v);
  const body = JSON.stringify(v);
  if (body.length > 15000) return Promise.resolve();
  return fetch('/last', { method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: final, signal: AbortSignal.timeout(SAVE_TIMEOUT) }).then(() => {}, () => {});
}
// Whichever of the two copies is newer (older versions saved no time: the file wins then).
async function loadLast() {
  const ok = (l) => !!(l && l.t && l.t.id);
  const listener = S.me;
  const file = await getJSON('/last').catch(() => null);
  if (!listener || listener !== S.me) return null;
  const local = store.get(accountKey('cw.last'), null);
  // Match a legacy session to its account file before importing shared folder data.
  const legacy = store.get('cw.last', null);
  if (ok(file) && file.at && legacy?.at === file.at && legacy.t?.id === file.t.id &&
      !store.get(accountKey('cw.folders'), null) && !store.get('cw.folderMigration', null)) {
    S.folders = sanitizeFolders(store.get('cw.folders', []));
    saveFolders();
    store.set('cw.folderMigration', true);
    renderSidebar();
  }
  if (ok(file) && (!ok(local) || (Number(file.at) || 0) >= (Number(local.at) || 0))) return file;
  return ok(local) ? local : null;
}

// =============================================================================================
// Visualizer (on-demand, frame-capped rAF) + progress (event-driven, no per-frame work)
// =============================================================================================
// The loop only exists while something is actually animating: music playing, the window visible,
// and (with eco mode) focused. Otherwise the page schedules no frames at all.
let freq = null, pulse = 0, decay = 0, seekDrag = null, lastProg = '', rafId = 0, lastDraw = 0, focused = true, vizDirty = false;
const VIZ_CANVASES = ['#ring', '#mini-viz', '#imm-viz'];
function vizWanted() {
  if (!S.set.viz || !FX.an || document.hidden) return false;
  if (!focused && S.set.ecoBg) return false;
  return !audio.paused || decay > 0;
}
// Pacing: a timer wakes the page only at the chosen visualizer rate, then one animation frame
// draws. (Looping on requestAnimationFrame alone wakes the page at the monitor's refresh rate,
// e.g. 240×/s on a 240 Hz screen, even when most of those frames draw nothing.)
let vizTimer = 0, lastEqSpectrumDraw = -Infinity;
function scheduleViz() {
  const gap = 1000 / num(S.set.vizFps, 15, 144, 30) - (performance.now() - lastDraw);
  vizTimer = setTimeout(() => { vizTimer = 0; rafId = requestAnimationFrame(vizLoop); }, Math.max(0, gap - 2));
}
function wakeViz() {
  if (rafId || vizTimer) return;
  if (vizWanted()) rafId = requestAnimationFrame(vizLoop);
  else clearViz();
}
function clearViz() {
  if (!vizDirty) return;
  vizDirty = false;
  for (const s of VIZ_CANVASES) { const cv = $(s); cv.getContext('2d').clearRect(0, 0, cv.width, cv.height); }
  for (const s of ['#np-glow', '#mini-glow', '#imm-glow']) { const g = $(s); g.style.opacity = ''; g.style.transform = ''; }
}
function vizLoop(now) {
  rafId = 0;
  if (!vizWanted()) { clearViz(); return; }
  lastDraw = now;
  scheduleViz();
  vizDirty = true;
  USE.frames++;
  if (!freq || freq.length !== FX.an.frequencyBinCount) freq = new Uint8Array(FX.an.frequencyBinCount);
  if (audio.paused) { decay--; for (let i = 0; i < freq.length; i++) freq[i] = (freq[i] * 0.8) | 0; }
  else FX.an.getByteFrequencyData(freq);
  const binHz = FX.ctx.sampleRate / FX.an.fftSize;
  let bass = 0; const bEnd = Math.max(2, Math.round(140 / binHz));
  for (let i = 1; i < bEnd; i++) bass += freq[i];
  bass /= (bEnd - 1) * 255;
  pulse = pulse * 0.6 + Math.pow(bass, 2.2) * 0.4;
  // opacity/transform only: handled by the compositor, no layout or repaint
  const op = (0.22 + pulse * 0.75).toFixed(2), sc = `scale(${(1.08 + pulse * 0.2).toFixed(3)})`;
  const classes = document.body.classList;
  const imm = classes.contains('immersive'), showRing = !imm && npShown();
  for (const s of imm ? ['#imm-glow'] : showRing ? ['#np-glow', '#mini-glow'] : ['#mini-glow']) {
    const g = $(s);
    if (g.style.opacity !== op) g.style.opacity = op;
    if (g.style.transform !== sc) g.style.transform = sc;
  }
  if (imm) drawImmersive($('#imm-viz'));
  else if (showRing) drawRing($('#ring'));
  if (!classes.contains('w-m')) drawBars($('#mini-viz'), 24);
  if (EQV.open && now - lastEqSpectrumDraw >= 64) {
    lastEqSpectrumDraw = now;
    drawCurve();
  }
}
// Canvas sizes come from a ResizeObserver, so drawing never reads layout (no forced style pass).
const canvasBox = new WeakMap();
const canvasRO = new ResizeObserver((es) => { for (const e of es) canvasBox.set(e.target, [e.contentRect.width, e.contentRect.height]); });
function fitCanvas(cv) {
  let box = canvasBox.get(cv);
  if (!box) { canvasRO.observe(cv); box = [cv.clientWidth, cv.clientHeight]; canvasBox.set(cv, box); }
  const dpr = Math.min(devicePixelRatio || 1, 2), W = Math.round(box[0] * dpr), H = Math.round(box[1] * dpr);
  if (W && H && (cv.width !== W || cv.height !== H)) { cv.width = W; cv.height = H; cv._g = null; }
  return cv.getContext('2d');
}
function cachedGrad(cv, x, make) {
  const key = `${cv.width}x${cv.height}|${TC.a}|${TC.b}`;
  if (!cv._g || cv._gk !== key) { cv._g = make(x); cv._gk = key; }
  return cv._g;
}
const spectrumBands = new Map();
let spectrumBinHz = 0, spectrumBinCount = 0;
function logBands(count) {
  const binHz = FX.ctx.sampleRate / FX.an.fftSize;
  if (binHz !== spectrumBinHz || freq.length !== spectrumBinCount) {
    spectrumBands.clear();
    spectrumBinHz = binHz;
    spectrumBinCount = freq.length;
  }
  let bands = spectrumBands.get(count);
  if (!bands) {
    const edges = Array.from({ length: count + 1 }, (_, i) => 30 * Math.pow(16000 / 30, i / count) / binHz);
    bands = {
      start: Uint16Array.from(edges.slice(0, -1), f => Math.floor(f)),
      end: Uint16Array.from(edges.slice(1), (f, i) => Math.min(freq.length, Math.max(Math.floor(edges[i]) + 1, Math.ceil(f)))),
      values: new Float32Array(count),
    };
    spectrumBands.set(count, bands);
  }
  for (let i = 0; i < count; i++) {
    let peak = 0;
    for (let bin = bands.start[i]; bin < bands.end[i]; bin++) peak = Math.max(peak, freq[bin]);
    bands.values[i] = peak / 255;
  }
  return bands.values;
}
const ringDirections = Array.from({ length: 120 }, (_, i) => {
  const angle = i * Math.PI * 2 / 120 - Math.PI / 2;
  return [Math.cos(angle), Math.sin(angle)];
});
function drawRing(cv) {
  const x = fitCanvas(cv), W = cv.width, c = W / 2;
  x.clearRect(0, 0, W, W);
  const n = 120, bands = logBands(n / 2), r0 = W * 0.355;
  x.strokeStyle = cachedGrad(cv, x, (x) => { const g = x.createLinearGradient(0, 0, W, W); g.addColorStop(0, TC.a); g.addColorStop(1, TC.b); return g; });
  x.lineCap = 'round'; x.lineWidth = W / 150;
  x.beginPath();
  if (S.set.art === 'square') {
    // square album art: bars stand out from the edges of a square instead of a circle, spread
    // evenly round it clockwise from the top middle (mirrored left/right, like the ring)
    const per = 8 * r0;
    for (let i = 0; i < n; i++) {
      const v = bands[i < n / 2 ? i : n - 1 - i];
      const len = 4 + Math.pow(v, 1.5) * W * 0.11;
      const d = ((i + 0.5) / n) * per;
      let px, py, nx = 0, ny = 0;
      if (d < r0) { px = d; py = -r0; ny = -1; }
      else if (d < 3 * r0) { px = r0; py = d - 2 * r0; nx = 1; }
      else if (d < 5 * r0) { px = 4 * r0 - d; py = r0; ny = 1; }
      else if (d < 7 * r0) { px = -r0; py = 6 * r0 - d; nx = -1; }
      else { px = d - 8 * r0; py = -r0; ny = -1; }
      x.moveTo(c + px, c + py);
      x.lineTo(c + px + nx * len, c + py + ny * len);
    }
    x.stroke();
    return;
  }
  for (let i = 0; i < n; i++) {
    const v = bands[i < n / 2 ? i : n - 1 - i];
    const len = 4 + Math.pow(v, 1.5) * W * 0.11;
    const [ca, sa] = ringDirections[i];
    x.moveTo(c + ca * r0, c + sa * r0);
    x.lineTo(c + ca * (r0 + len), c + sa * (r0 + len));
  }
  x.stroke();
}
function drawBars(cv, n) {
  const x = fitCanvas(cv), W = cv.width, H = cv.height;
  x.clearRect(0, 0, W, H);
  const bands = logBands(n), bw = W / n;
  x.fillStyle = cachedGrad(cv, x, (x) => { const g = x.createLinearGradient(0, H, 0, 0); g.addColorStop(0, TC.a); g.addColorStop(1, TC.b); return g; });
  for (let i = 0; i < n; i++) { const bh = Math.max(1.5, Math.pow(bands[i], 1.4) * H); x.fillRect(i * bw + 1, H - bh, bw - 2, bh); }
}
function drawImmersive(cv) {
  const x = fitCanvas(cv), W = cv.width, H = cv.height;
  x.clearRect(0, 0, W, H);
  const n = 96, bands = logBands(n), bw = W / n;
  x.fillStyle = cachedGrad(cv, x, (x) => { const g = x.createLinearGradient(0, H, 0, H * 0.4); g.addColorStop(0, TC.a); g.addColorStop(1, 'transparent'); return g; });
  x.globalAlpha = 0.5;
  for (let i = 0; i < n; i++) { const bh = Math.pow(bands[i], 1.6) * H * 0.45; x.fillRect(i * bw + 2, H - bh, bw - 4, bh); }
  x.globalAlpha = 1;
}
function updateProgress() {
  const t = S.current;
  const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : tDur(t) / 1000;
  const cur = seekDrag != null ? seekDrag * dur : P.resume ? P.resume.pos : audio.currentTime;
  const pct = dur > 0 ? clamp(cur / dur, 0, 1) : 0;
  let bufPct = 0;
  const b = audio.buffered;
  for (let i = 0; i < b.length; i++) if (audio.currentTime >= b.start(i) - 0.5 && audio.currentTime <= b.end(i) + 0.5) bufPct = dur ? b.end(i) / dur : 0;
  const key = `${(pct * 2000) | 0}|${(bufPct * 200) | 0}|${cur | 0}|${dur | 0}`;
  if (key === lastProg) return;
  lastProg = key;
  $('#seek-fill').style.transform = `scaleX(${pct.toFixed(4)})`;
  $('#seek-buf').style.transform = `scaleX(${clamp(bufPct, 0, 1).toFixed(3)})`;
  $('#seek .knob').style.left = pct * 100 + '%';
  const a = fmtTime(cur * 1000), b2 = fmtTime(dur * 1000);
  if ($('#t-cur').textContent !== a) $('#t-cur').textContent = a;
  if ($('#t-dur').textContent !== b2) $('#t-dur').textContent = b2;
}
// <audio> already fires timeupdate ~4×/s while playing; that's all the progress bar needs.
for (const ev of ['timeupdate', 'durationchange', 'seeking', 'seeked', 'emptied', 'loadedmetadata', 'progress']) onAudio(ev, updateProgress);

// =============================================================================================
// Timed comments: avatars under the progress bar, a bubble as the song reaches each one, and
// posting your own at the current moment. Comment text is only ever shown with textContent.
// =============================================================================================
const CM = { tid: 0, list: [], cache: new Map(), loadId: 0, lastMs: -1, popTimer: 0, hover: false, composer: null };
const CM_PAGES = 3;      // up to 600 comments per song
const CM_DOT = 15;       // px per avatar slot under the bar
const CM_LIVE_MS = 3800; // how long a comment stays up while playing
function cmNorm(c) {
  const ts = Number(c && c.timestamp);
  // untimed comments (null / Infinity) have no place on the bar
  if (!c || !Number.isSafeInteger(Number(c.id)) || !Number.isFinite(ts) || ts < 0) return null;
  const u = c.user || {};
  return { id: Number(c.id), ts, body: String(c.body || '').slice(0, 1000), user: { id: Number(u.id) || 0, name: String(u.username || 'SoundCloud user').slice(0, 100), av: typeof u.avatar_url === 'string' ? u.avatar_url : '' } };
}
const cmMine = (c) => !!(S.me && c.user.id === S.me.id);
async function loadComments(t) {
  const id = ++CM.loadId;
  const key = t ? Number(t.id) : 0;
  CM.tid = key; CM.list = []; CM.lastMs = -1;
  hideCmPop(true);
  renderCmMarkers();
  paintCommentBtn();
  if (!key || !S.me || !S.set.comments || t.commentable === false) return;
  let list = CM.cache.get(key);
  if (!list) {
    list = [];
    try {
      let next = `/tracks/${key}/comments?threaded=0&filter_replies=false&limit=200&offset=0&linked_partitioning=1`;
      for (let i = 0; next && i < CM_PAGES; i++) {
        const d = await api(next);
        if (id !== CM.loadId) return;
        for (const c of (d && d.collection) || []) { const n = cmNorm(c); if (n) list.push(n); }
        next = d && d.next_href ? pathOf(d.next_href) : null;
      }
    } catch (e) { if (id === CM.loadId) logUi('comments: ' + (e.message || e)); if (!list.length) return; }
    list.sort((a, b) => a.ts - b.ts);
    CM.cache.set(key, list);
    if (CM.cache.size > 20) CM.cache.delete(CM.cache.keys().next().value);
  }
  if (id !== CM.loadId) return;
  CM.list = list;
  renderCmMarkers();
}
// One avatar per slot under the bar (yours win their slot); a number shows how many share it.
function renderCmMarkers() {
  const layer = $('#cm-layer');
  const dur = curDur() * 1000;
  if (!CM.list.length || !(dur > 0) || !S.set.comments) { layer.replaceChildren(); layer.hidden = true; return; }
  const slots = Math.max(8, Math.floor(($('#seek').clientWidth || 400) / CM_DOT));
  const groups = new Map();
  for (const c of CM.list) {
    if (c.ts > dur) continue;
    const k = Math.min(slots - 1, Math.floor((c.ts / dur) * slots));
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  const nodes = [];
  for (const g of groups.values()) {
    const face = g.find(cmMine) || g[0];
    const dot = h('span', { class: 'cm-dot' + (g.some(cmMine) ? ' mine' : '') }, imgEl(artUrl(face.user.av, 'small')), g.length > 1 ? h('i', { text: g.length > 99 ? '99+' : String(g.length) }) : null);
    dot.style.left = ((g[0].ts / dur) * 100).toFixed(3) + '%';
    dot.addEventListener('pointerenter', () => { CM.hover = true; showCmPop(g, g[0].ts / dur, false); });
    dot.addEventListener('pointerleave', () => { CM.hover = false; hideCmPopSoon(); });
    nodes.push(dot);
  }
  layer.replaceChildren(...nodes);
  layer.hidden = false;
}
// The bubble above the bar: hovering a marker (up to 4 comments there, yours deletable) or live
// while playing. It's anchored at the comment's spot and slides inward near the ends.
function showCmPop(group, pct, live) {
  const pop = $('#cm-pop');
  clearTimeout(CM.popTimer);
  const items = live ? group.slice(-2) : group.slice(0, 4);
  pop.replaceChildren(...items.map((c) => h('div', { class: 'cm-item', title: live ? null : `Play from ${fmtTime(c.ts)}`, onclick: live ? null : () => seekTo(c.ts / 1000) },
    imgEl(artUrl(c.user.av, 'small'), 'cm-av'),
    h('div', { class: 'cm-txt' },
      h('div', { class: 'cm-head' }, h('b', { text: c.user.name }), h('span', { class: 'cm-ts', text: fmtTime(c.ts) })),
      h('div', { class: 'cm-body', text: c.body })),
    !live && cmMine(c) ? h('button', { class: 'cm-del', title: 'Delete your comment', onclick: (e) => { e.stopPropagation(); deleteComment(c, true); } }, ic('trash')) : null)),
  ...(!live && group.length > 4 ? [h('div', { class: 'cm-more', text: `+${group.length - 4} more here` })] : []));
  pct = clamp(pct, 0, 1);
  pop.style.left = (pct * 100).toFixed(3) + '%';
  pop.style.setProperty('--cm-x', `-${(pct * 100).toFixed(1)}%`);
  pop.classList.toggle('live', live);
  pop.classList.add('show');
  $('#seek').classList.add('cm-on');
  if (live) CM.popTimer = setTimeout(() => hideCmPop(), CM_LIVE_MS);
}
function hideCmPop(now) {
  clearTimeout(CM.popTimer);
  const pop = $('#cm-pop');
  pop.classList.remove('show');
  $('#seek').classList.remove('cm-on');
  if (now) pop.replaceChildren();
}
// the bubble sits above the play buttons, so give the pointer time to travel up to it
function hideCmPopSoon() { clearTimeout(CM.popTimer); CM.popTimer = setTimeout(() => { if (!CM.hover) hideCmPop(); }, 400); }
// While playing normally, pop up the comments the song just reached (not after a seek or jump).
function cmTick() {
  const now = audio.currentTime * 1000, prev = CM.lastMs;
  CM.lastMs = now;
  if (!CM.list.length || !S.set.comments || S.set.cmLive === false || audio.paused || seekDrag != null || CM.hover || CM.composer) return;
  if (prev < 0 || now <= prev || now - prev > 1500) return;
  const hits = [];
  for (const c of CM.list) { if (c.ts > now) break; if (c.ts > prev) hits.push(c); }
  const dur = curDur() * 1000;
  if (hits.length && dur > 0) showCmPop(hits, hits[hits.length - 1].ts / dur, true);
}
onAudio('timeupdate', cmTick);
onAudio('durationchange', () => renderCmMarkers());
window.addEventListener('resize', debounce(() => renderCmMarkers(), 200));

function paintCommentBtn() {
  const t = S.current, b = $('#btn-comment');
  const off = !t || !S.me || t.commentable === false;
  b.disabled = off;
  b.title = t && t.commentable === false ? 'Comments are turned off for this song' : 'Comment at this moment' + keyHint('comment');
  b.classList.toggle('on', !!CM.composer);
}
// The composer opens on the bar at the moment you're at, like a comment that's about to land
// there. Your comment is public on SoundCloud; Enter posts it, Esc closes.
function openComposer() {
  const t = S.current;
  if (!t || !S.me) return;
  if (t.commentable === false) { toast('Comments are turned off for this song', true); return; }
  if (CM.composer) { CM.composer.input.focus(); return; }
  const ts = Math.round((P.resume ? P.resume.pos : audio.currentTime) * 1000) || 0;
  const dur = curDur() * 1000, pct = dur > 0 ? clamp(ts / dur, 0, 1) : 0;
  hideCmPop(true);
  const input = h('input', { class: 'cm-input', maxlength: '1000', placeholder: `Say something at ${fmtTime(ts)}…`, spellcheck: 'true', 'aria-label': 'Your comment' });
  const send = h('button', { class: 'cm-send', title: 'Post (Enter)', disabled: true }, ic('send'));
  const count = h('span', { class: 'cm-count' });
  const box = h('div', { class: 'cm-compose', onclick: (e) => e.stopPropagation(), onpointerdown: (e) => e.stopPropagation() },
    h('div', { class: 'cm-compose-head' },
      imgEl(artUrl(S.me.avatar_url, 'small'), 'cm-av'),
      h('span', { class: 'cm-at' }, ic('clock'), fmtTime(ts)),
      h('span', { class: 'cm-on-track', text: t.title || '', oncontextmenu: (e) => trackMenu(e, t) }),
      h('button', { class: 'cm-x', title: 'Close (Esc)', onclick: () => closeComposer(true) }, ic('x'))),
    h('div', { class: 'cm-row' }, input, send),
    h('div', { class: 'cm-foot' }, h('span', {}, ic('globe'), 'Public on SoundCloud'), count));
  const ghost = h('span', { class: 'cm-dot ghost' }, imgEl(artUrl(S.me.avatar_url, 'small')));
  ghost.style.left = (pct * 100).toFixed(3) + '%';
  box.style.left = (pct * 100).toFixed(3) + '%';
  box.style.setProperty('--cm-x', `-${(pct * 100).toFixed(1)}%`);
  const seek = $('#seek');
  seek.append(box, ghost);
  $('#cm-layer').hidden = false;
  CM.composer = { t, ts, input, box, ghost, busy: false };
  const update = () => {
    const n = input.value.trim().length;
    send.disabled = !n || CM.composer.busy;
    count.textContent = input.value.length > 900 ? `${1000 - input.value.length} left` : '';
  };
  input.addEventListener('input', update);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitComment(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeComposer(true); }
  });
  send.onclick = submitComment;
  requestAnimationFrame(() => box.classList.add('show'));
  paintCommentBtn();
  input.focus();
}
// Closes the composer. Something already typed is kept unless it's an explicit close.
function closeComposer(force) {
  const c = CM.composer;
  if (!c || c.busy || c.confirming || (!force && c.input.value.trim())) return;
  CM.composer = null;
  c.box.classList.remove('show');
  c.ghost.remove();
  setTimeout(() => c.box.remove(), 160);
  if (!CM.list.length) $('#cm-layer').hidden = true;
  paintCommentBtn();
}
async function submitComment() {
  const c = CM.composer;
  if (!c || c.busy || c.confirming) return;
  const body = c.input.value.replace(/\s+/g, ' ').trim();
  if (!body) return;
  // comments are public: always ask first (the dialog has no default button, so a second
  // Enter can't post by accident)
  c.confirming = true;
  c.input.blur();
  const ok = await confirmDialog('Post this comment?', `“${body.length > 200 ? body.slice(0, 200) + '…' : body}” will be posted publicly on “${c.t.title || 'this song'}” at ${fmtTime(c.ts)}. Anyone can see it on SoundCloud.`, 'Post comment');
  c.confirming = false;
  if (CM.composer !== c) return;
  if (!ok) { c.input.focus(); return; }
  c.busy = true;
  c.box.classList.add('busy');
  c.input.disabled = true;
  try {
    const r = await post('/comment', { track: Number(c.t.id), body, timestamp: c.ts });
    const n = cmNorm(r) || cmNorm({ id: r && r.id, body, timestamp: c.ts });
    if (n) {
      if (!n.user.id) n.user = { id: S.me.id, name: S.me.username || 'You', av: S.me.avatar_url || '' };
      const list = CM.cache.get(Number(c.t.id)) || [];
      list.push(n);
      list.sort((a, b) => a.ts - b.ts);
      CM.cache.set(Number(c.t.id), list);
      if (CM.tid === Number(c.t.id)) { CM.list = list; }
    }
    c.busy = false;
    closeComposer(true);
    renderCmMarkers();
    notifyBanner({ art: tArt(c.t, 't300x300'), badge: 'comment', kicker: `You commented at ${fmtTime(c.ts)}`, title: body, sub: c.t.title || '', undo: n ? () => deleteComment(n, false) : null });
  } catch (e) {
    c.busy = false;
    c.box.classList.remove('busy');
    c.input.disabled = false;
    c.input.focus();
    c.input.dispatchEvent(new Event('input'));
    toast('Couldn’t post your comment: ' + e.message, true);
  }
}
// =============================================================================================
// Local stats: time in the app, listening time, most played songs and artists. Counted here
// and saved to %APPDATA%\Cloudwave\stats-<account>.json; never sent anywhere.
// =============================================================================================
// d: what Settings shows (the saved stats plus what's counted since). add: only what's counted
// since the last save; that's all a save sends, and the app adds it to the file. So two Cloudwave
// pages, or a save that fails and is retried, can never wind the totals back.
const STATS = { d: null, add: null, loaded: false, appT: 0, lt: 0, cur: null, ready: Promise.resolve() };
const STATS_MAX_TRACKS = 3000, STATS_MAX_ARTISTS = 1500, STATS_MAX_DAYS = 400;
// Per calendar year (for Wrapped): [plays, ms] per song and artist; this year and last are kept.
const STATS_YEARS = 2, STATS_YEAR_TRACKS = 1500, STATS_YEAR_ARTISTS = 800;
const statsBlank = () => ({ v: 1, since: Date.now(), appMs: 0, listenMs: 0, plays: 0, days: {}, tracks: {}, artists: {}, years: {} });
const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// Whatever is in the file is checked field by field; anything odd is dropped, not trusted.
function sanitizeStats(x) {
  const o = statsBlank();
  if (!x || typeof x !== 'object' || x.v !== 1) return o;
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
  const s = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const id = (k) => /^\d{1,20}$/.test(k);
  o.since = n(x.since) || Date.now();
  o.appMs = n(x.appMs); o.listenMs = n(x.listenMs); o.plays = n(x.plays);
  if (x.days && typeof x.days === 'object') for (const [k, v] of Object.entries(x.days)) if (/^\d{4}-\d{2}-\d{2}$/.test(k)) o.days[k] = n(v);
  if (x.tracks && typeof x.tracks === 'object') for (const [k, v] of Object.entries(x.tracks)) if (id(k) && v && typeof v === 'object') o.tracks[k] = { n: n(v.n), ms: n(v.ms), t: s(v.t, 200), a: s(v.a, 100), u: id(String(v.u)) ? String(v.u) : '', art: s(v.art, 400) };
  if (x.artists && typeof x.artists === 'object') for (const [k, v] of Object.entries(x.artists)) if (id(k) && v && typeof v === 'object') o.artists[k] = { n: n(v.n), ms: n(v.ms), name: s(v.name, 100), av: s(v.av, 400) };
  const pairs = (src) => {
    const m = {};
    if (src && typeof src === 'object') for (const [k, p] of Object.entries(src)) if (id(k) && Array.isArray(p)) m[k] = [n(p[0]), n(p[1])];
    return m;
  };
  if (x.years && typeof x.years === 'object') for (const [y, v] of Object.entries(x.years)) {
    if (/^\d{4}$/.test(y) && v && typeof v === 'object') o.years[y] = { from: n(v.from), ms: n(v.ms), plays: n(v.plays), tracks: pairs(v.tracks), artists: pairs(v.artists) };
  }
  return o;
}
// Adds stats x into o (same shape; names and pictures come from x). Returns o.
function statsMerge(o, x) {
  o.appMs += x.appMs; o.listenMs += x.listenMs; o.plays += x.plays;
  for (const [k, v] of Object.entries(x.days)) o.days[k] = (o.days[k] || 0) + v;
  for (const [k, v] of Object.entries(x.tracks)) {
    const t = o.tracks[k] || (o.tracks[k] = { n: 0, ms: 0, t: '', a: '', u: '', art: '' });
    t.n += v.n; t.ms += v.ms;
    if (v.t) { t.t = v.t; t.a = v.a; t.u = v.u; t.art = v.art; }
  }
  for (const [k, v] of Object.entries(x.artists)) {
    const a = o.artists[k] || (o.artists[k] = { n: 0, ms: 0, name: '', av: '' });
    a.n += v.n; a.ms += v.ms;
    if (v.name) { a.name = v.name; a.av = v.av; }
  }
  for (const [y, v] of Object.entries(x.years)) {
    const e = o.years[y] || (o.years[y] = { from: v.from, ms: 0, plays: 0, tracks: {}, artists: {} });
    e.from = e.from && v.from ? Math.min(e.from, v.from) : e.from || v.from;
    e.ms += v.ms; e.plays += v.plays;
    for (const [dst, src] of [[e.tracks, v.tracks], [e.artists, v.artists]]) {
      for (const [k, p] of Object.entries(src)) { const q = dst[k] || (dst[k] = [0, 0]); q[0] += p[0]; q[1] += p[1]; }
    }
  }
  return o;
}
const statsEmpty = (x) => !x.appMs && !x.listenMs && !x.plays && !Object.keys(x.tracks).length;
// The saved stats (plus anything counted but not saved yet). If the file can't be read right
// now, counting goes on regardless; the counts are added to the file and it's read again later.
async function loadStats() {
  STATS.appT = performance.now();
  try {
    const f = sanitizeStats(await getJSON('/stats', { signal: AbortSignal.timeout(SAVE_TIMEOUT) }));
    STATS.d = STATS.add ? statsMerge(f, STATS.add) : f;
    STATS.loaded = true;
  } catch {
    if (!STATS.d) STATS.d = statsMerge(statsBlank(), STATS.add || statsBlank());
  }
}
// After signing in (or out): counting starts over for that account.
function statsStart() { statsPending.clear(); STATS.d = null; STATS.add = statsBlank(); STATS.loaded = false; STATS.cur = null; }
// Keeps the file small: the most-listened entries and the last 400 days.
function pruneStats(d) {
  const trim = (obj, max, ms = (v) => v.ms) => { const k = Object.keys(obj); if (k.length <= max) return; k.sort((a, b) => ms(obj[b]) - ms(obj[a])).slice(max).forEach((x) => delete obj[x]); };
  trim(d.tracks, STATS_MAX_TRACKS);
  trim(d.artists, STATS_MAX_ARTISTS);
  const days = Object.keys(d.days).sort();
  days.slice(0, Math.max(0, days.length - STATS_MAX_DAYS)).forEach((k) => delete d.days[k]);
  const years = Object.keys(d.years).sort();
  years.slice(0, Math.max(0, years.length - STATS_YEARS)).forEach((y) => delete d.years[y]);
  for (const y of Object.values(d.years)) { trim(y.tracks, STATS_YEAR_TRACKS, (p) => p[1]); trim(y.artists, STATS_YEAR_ARTISTS, (p) => p[1]); }
}
function statsAppTick() {
  const now = performance.now(), dt = now - STATS.appT;
  STATS.appT = now;
  // ticks are 30 s apart; a bigger gap means the PC slept, which isn't time in the app
  if (STATS.d && STATS.add && dt > 0 && dt < 120000) { STATS.d.appMs += dt; STATS.add.appMs += dt; }
}
// Listening time from <audio>'s own progress events (~4 per second while playing). A play counts
// once you've heard 30 s of a song (or half of a shorter one).
function statsListen() {
  const now = performance.now(), dt = now - STATS.lt;
  STATS.lt = now;
  const t = S.current;
  if (!STATS.d || !STATS.add || !t || !t.id || audio.paused || seekDrag != null || dt <= 0 || dt > 3000) return;
  if (!STATS.cur || STATS.cur.load !== P.loadId || STATS.cur.id !== t.id) STATS.cur = { load: P.loadId, id: t.id, ms: 0, counted: false };
  STATS.cur.ms += dt;
  const play = !STATS.cur.counted && STATS.cur.ms >= Math.min(30000, (tDur(t) || 60000) / 2);
  if (play) STATS.cur.counted = true;
  const key = String(t.id), uid = t.user && t.user.id ? String(t.user.id) : '';
  const title = String(t.title || '').slice(0, 200), artist = tArtist(t).slice(0, 100);
  const art = typeof t.artwork_url === 'string' ? t.artwork_url.slice(0, 400) : '';
  const uname = uid ? String(t.user.username || artist).slice(0, 100) : '', av = uid && typeof t.user.avatar_url === 'string' ? t.user.avatar_url.slice(0, 400) : '';
  const today = new Date(), day = dayKey(today), Y = String(today.getFullYear()), nowMs = Date.now();
  // the same counts go into what Settings shows and into what the next save sends
  for (const d of [STATS.d, STATS.add]) {
    const tr = d.tracks[key] || (d.tracks[key] = { n: 0, ms: 0, t: '', a: '', u: '', art: '' });
    tr.ms += dt; tr.t = title; tr.a = artist; tr.u = uid; tr.art = art;
    const ar = uid ? d.artists[uid] || (d.artists[uid] = { n: 0, ms: 0, name: '', av: '' }) : null;
    if (ar) { ar.ms += dt; ar.name = uname; ar.av = av; }
    d.listenMs += dt;
    d.days[day] = (d.days[day] || 0) + dt;
    const yr = d.years[Y] || (d.years[Y] = { from: nowMs, ms: 0, plays: 0, tracks: {}, artists: {} });
    const yt = yr.tracks[key] || (yr.tracks[key] = [0, 0]), ya = ar ? yr.artists[uid] || (yr.artists[uid] = [0, 0]) : null;
    yr.ms += dt; yt[1] += dt; if (ya) ya[1] += dt;
    if (play) { tr.n++; d.plays++; if (ar) ar.n++; yr.plays++; yt[0]++; if (ya) ya[0]++; }
  }
}
onAudio('timeupdate', statsListen);
// repeat-one restarts the same load: that's a new play
onAudio('seeked', () => { if (STATS.cur && audio.currentTime < 1) STATS.cur = null; });
// Sends what was counted since the last save; the app adds it to the file. If that fails, or
// gets no answer within 10 s, the counts are kept for the next try: one request that never
// returns must not stop every save after it. `final` is the save as Cloudwave closes: it doesn't
// wait for one still under way, and uses keepalive so it survives the page closing (Chromium
// refuses keepalive requests over 64 KB in all, the last song's included).
const SAVE_TIMEOUT = 10000;
// A failed request may already have reached disk. Retry the identical batch with
// its original receipt, keeping new listening time in a separate accumulator.
const statsPending = new Map();
function saveStats(final = false) {
  if (!STATS.d || !S.me) return Promise.resolve();
  if (!statsEmpty(STATS.add) && (final || !statsPending.size)) {
    const batch = crypto.randomUUID();
    statsPending.set(batch, { body: JSON.stringify({ ...STATS.add, batch }), sending: null });
    STATS.add = statsBlank();
  }
  const requests = [];
  for (const [id, entry] of statsPending) {
    if (!entry.sending) {
      const body = entry.body;
      entry.sending = fetch('/stats/add', { method: 'POST', headers: { 'content-type': 'application/json' }, body,
        keepalive: final && new Blob([body]).size < 48000, signal: AbortSignal.timeout(SAVE_TIMEOUT) })
        .then((r) => {
          if (!r.ok || !statsPending.delete(id)) return;
          pruneStats(STATS.d);
          if (!STATS.loaded) return loadStats();
        }).catch(() => {}).finally(() => { entry.sending = null; });
    }
    requests.push(entry.sending);
  }
  return Promise.all(requests);
}
setInterval(statsAppTick, 30000);
setInterval(saveStats, 60000);
function fmtHours(ms) {
  const m = Math.floor((Number(ms) || 0) / 60000);
  if (m < 1) return 'under a minute';
  const hh = Math.floor(m / 60);
  return hh ? `${hh.toLocaleString()} h ${m % 60} min` : `${m} min`;
}

async function deleteComment(c, ask) {
  if (ask && !(await confirmDialog('Delete your comment?', `“${c.body.length > 120 ? c.body.slice(0, 120) + '…' : c.body}” will be removed from SoundCloud.`, 'Delete', true))) return;
  try {
    await post('/comment/delete', { id: c.id });
    for (const [k, list] of CM.cache) { const i = list.indexOf(c); if (i >= 0) { list.splice(i, 1); if (k === CM.tid) CM.list = list; } }
    hideCmPop(true);
    renderCmMarkers();
    toast('Comment deleted');
  } catch (e) { toast('Couldn’t delete the comment: ' + e.message, true); }
}

// =============================================================================================
// Sliders (seek + volume)
// =============================================================================================
function hSlider(el, { onMove, onCommit, onHover }) {
  const ratio = (x) => { const r = el.getBoundingClientRect(); return clamp((x - r.left) / r.width, 0, 1); };
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    el.setPointerCapture(e.pointerId);
    el.classList.add('drag');
    onMove(ratio(e.clientX));
    const mv = (ev) => onMove(ratio(ev.clientX));
    const up = (ev) => { el.classList.remove('drag'); el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); onCommit && onCommit(ratio(ev.clientX)); };
    el.addEventListener('pointermove', mv);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
  if (onHover) el.addEventListener('pointermove', (e) => onHover(ratio(e.clientX)));
}
function curDur() { return Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : tDur(S.current) / 1000; }
function seekTo(sec) {
  if (!S.current) return;
  if (P.resume) { P.resume.pos = sec; return; }
  if (audio.getAttribute('src')) audio.currentTime = clamp(sec, 0, Math.max(0, curDur() - 0.25));
}
function setVolume(v) {
  S.set.volume = clamp(v, 0, 1);
  if (S.set.volume > 0) S.set.muted = false;
  paintVolume();
  saveSettings();
}
function paintVolume() {
  const v = S.set.muted ? 0 : S.set.volume;
  audio.volume = spare.volume = v * v; // perceptual curve; both players, so a fade keeps it
  $('#vol-fill').style.transform = `scaleX(${v.toFixed(3)})`;
  $('#vol .knob').style.left = v * 100 + '%';
  setIcon($('#btn-mute'), v === 0 ? 'mute' : v < 0.5 ? 'vol-low' : 'vol');
}

// =============================================================================================
// Router + views
// =============================================================================================
let viewTok = 0;
let searchTyping = false; // the next search render comes from typing in the box (refining a search)
// Undo for what a page sets up that would outlive its elements: an IntersectionObserver rooted
// at #view is kept alive by #view itself, and with it the old page's whole list. Run on leaving.
const viewCleanup = [];
const onViewLeave = (fn) => viewCleanup.push(fn);
function go(route, autoplay = false, push = true) {
  if (push) {
    const cur = S.history[S.hpos];
    if (!cur || JSON.stringify(cur) !== JSON.stringify(route)) { S.history = S.history.slice(0, S.hpos + 1); S.history.push(route); S.hpos = S.history.length - 1; }
  }
  S.route = route;
  S.autoplay = autoplay;
  render();
}
function navBtns() { $('#nav-back').disabled = S.hpos <= 0; $('#nav-fwd').disabled = S.hpos >= S.history.length - 1; }
async function render() {
  const tok = ++viewTok;
  const el = $('#view');
  closeNotifPop();
  for (const f of viewCleanup.splice(0)) { try { f(); } catch { /* already gone */ } }
  el.replaceChildren();
  pruneArtworkObservers();
  el.scrollTop = 0;
  navBtns();
  paintNavActive();
  const v = S.route;
  if (v.v === 'playlist' && playlistRemoved(v.id)) { go({ v: 'home' }, false, false); return; }
  const fn = VIEWS[v.v] || VIEWS.home;
  try { await fn(el, tok, v); }
  catch (e) {
    if (tok !== viewTok) return;
    el.replaceChildren(h('div', { class: 'empty' }, ic('disc'), h('h3', { text: 'Something went wrong' }), h('p', { text: e.message || String(e) }), h('button', { class: 'btn', text: 'Try again', onclick: render })));
  }
}
const alive = (tok) => tok === viewTok;
function maybeAutoplay(tracks, ctx) { if (S.autoplay) { S.autoplay = false; playFrom(tracks, 0, ctx); } }

function heroEl({ art, artNode, type, title, sub, round, editArt, cover, track }) {
  // editArt: your own playlist's cover, with an "Edit photo" veil on hover (artNode, if given,
  // is shown under the veil instead of a picture: the ★ playlists' tiles)
  const a = editArt
    ? h('button', { class: 'hero-art art-edit', title: 'Edit photo', 'aria-label': 'Edit photo', onclick: (e) => editArt(e.currentTarget) },
      artNode || imgEl(art, 'art-edit-img'),
      h('span', { class: 'art-edit-veil' }, h('span', { class: 'art-edit-ic' }, ic('camera')), h('b', { class: 'art-edit-label', text: 'Edit photo' })))
    : artNode || imgEl(art, 'hero-art' + (round ? ' round-art' : ''));
  if (cover) a.addEventListener('contextmenu', (e) => {
    const links = coverLinkItems(cover);
    if (links.length) showMenu(e, links);
  });
  const el = h('div', { class: 'hero' }, a, h('div', { class: 'hero-meta' }, h('div', { class: 'hero-type' }, ...[].concat(type)), h('div', { class: 'hero-title', text: title }), h('div', { class: 'hero-sub' }, ...[].concat(sub || []))));
  if (track) el.addEventListener('contextmenu', (e) => trackMenu(e, track, null, a.contains(e.target)));
  if (art) dominant(art).then((c) => { if (c) el.style.setProperty('--hero', c.join(', ')); });
  return el;
}
function actionsEl(tracks, ctx, extra) {
  const shuf = h('button', { class: 'iconbtn' + (S.set.shuffle ? ' on' : ''), title: 'Shuffle', onclick: () => { setShuffle(!S.set.shuffle); shuf.classList.toggle('on', S.set.shuffle); } }, ic('shuffle'));
  return h('div', { class: 'actions' },
    h('button', { class: 'bigplay', title: 'Play', onclick: () => { if (tracks.length) playFrom(tracks, S.set.shuffle ? (Math.random() * tracks.length) | 0 : 0, ctx); } }, ic('play')),
    shuf, ...(extra || []));
}
function trackRow(t, i, list) {
  const r = h('div', { class: 'tr', dataset: { tid: String(Number(t.id)) } });
  const play = () => {
    if (drmOnly(t)) { toast(`“${t.title}” is ${DRM_NOTE}`); return; } // greyed out: nothing to start
    const k = list.tracks.indexOf(t); if (list.onPlay) list.onPlay(k); else playFrom(list.tracks, k, list.ctx);
  };
  const tags = [];
  if (t.policy === 'SNIP') tags.push(h('span', { class: 'tag go', text: 'GO+' }));
  else if (t.policy === 'BLOCK') tags.push(h('span', { class: 'tag', text: 'BLOCKED' }));
  else if (drmOnly(t)) {
    r.classList.add('drm');
    tags.push(h('span', { class: 'tag drm', title: 'Copy-protected (DRM): SoundCloud only streams it encrypted, so it plays on soundcloud.com but not in Cloudwave' }, ic('lock')));
  }
  const repost = t._repost ? h('span', { class: 'tag', text: '↻ ' + t._repost }) : null;
  r.append(
    h('div', { class: 'num' }, h('span', { class: 'n', text: String(i + 1) }), h('button', { class: 'rowplay', title: 'Play', onclick: (e) => { e.stopPropagation(); play(); } }, ic('play')), h('span', { class: 'eqbars' }, h('i'), h('i'), h('i'), h('i'))),
    h('div', { class: 'tcell' }, imgEl(tArt(t, 'large')), h('div', { class: 'tmeta' }, h('div', { class: 'title' }, ...tags, h('span', { text: t.title })), h('div', { class: 'artist', text: tArtist(t), onclick: (e) => { e.stopPropagation(); if (t.user) go({ v: 'user', id: t.user.id }); } }))),
    h('div', { class: 'col c-album linky', onclick: (e) => { e.stopPropagation(); if (t.user) go({ v: 'user', id: t.user.id }); } }, repost || (t.user ? t.user.username : '')),
    h('div', { class: 'col c-date', text: fmtDate(t._added || t.display_date || t.created_at) }),
    h('div', { class: 'rcell' }, starsEl(() => ratingOf(t), (n) => rate(t, n), 'sm', t.id)),
    h('div', { class: 'dur' }, h('button', { class: 'rowmore', title: 'More options', onclick: (e) => { e.stopPropagation(); trackMenu(e, t, list); } }, ic('more')), h('span', { text: fmtTime(tDur(t)) })),
  );
  r.addEventListener('dblclick', play);
  r.addEventListener('click', () => { $$('.tr.selected').forEach((x) => x.classList.remove('selected')); r.classList.add('selected'); });
  r.addEventListener('contextmenu', (e) => trackMenu(e, t, list));
  return r;
}
function trackList(tracks, ctx, loader, cols = {}, onPlay = null) {
  const wrap = h('div', { class: 'tracks' });
  wrap.append(h('div', { class: 'tr head' }, h('div', { class: 'num', text: '#' }), h('div', { text: 'Title' }), h('div', { class: 'col c-album', text: cols.album || 'Uploader' }), h('div', { class: 'col c-date', text: cols.date || 'Date' }), h('div', { text: 'Rating' }), h('div', { class: 'dur' }, ic('clock'))));
  const body = h('div');
  const sentinel = h('div', { class: 'loadmore' });
  wrap.append(body, sentinel);
  const list = { tracks, ctx, onPlay };
  let rendered = 0, loading = false;
  const renderMore = () => {
    const frag = document.createDocumentFragment();
    const end = Math.min(tracks.length, rendered + 100);
    for (let i = rendered; i < end; i++) frag.append(trackRow(tracks[i], i, list));
    body.append(frag);
    rendered = end;
    markPlaying();
  };
  renderMore();
  if (!tracks.length && !loader) body.append(h('div', { class: 'empty' }, h('p', { text: 'No tracks here yet.' })));
  const io = new IntersectionObserver(async (es) => {
    if (!sentinel.isConnected) { io.disconnect(); return; }
    if (!es.some((e) => e.isIntersecting) || loading) return;
    if (rendered < tracks.length) { renderMore(); io.unobserve(sentinel); io.observe(sentinel); return; }
    if (!loader) { sentinel.replaceChildren(); return; }
    loading = true;
    sentinel.replaceChildren(h('div', { class: 'spinner' }));
    try {
      const more = await loader();
      if (more && more.length) { tracks.push(...more); renderMore(); sentinel.replaceChildren(); }
      else if (more === null) { sentinel.replaceChildren(); io.disconnect(); }
      else sentinel.replaceChildren();
    } catch { sentinel.replaceChildren(h('span', { text: 'Couldn’t load more' })); io.disconnect(); }
    finally { loading = false; }
    if (sentinel.isConnected) { io.unobserve(sentinel); io.observe(sentinel); }
  }, { root: $('#view'), rootMargin: '800px' });
  io.observe(sentinel);
  onViewLeave(() => io.disconnect());
  // a song just added from Recommended: at the end (a playlist) or the top (Liked Songs, newest first)
  wrap.addTrack = (t, top) => {
    if (top) {
      tracks.unshift(t);
      body.prepend(trackRow(t, 0, list));
      rendered++;
      $$('.tr .n', body).forEach((n, i) => { n.textContent = String(i + 1); });
    } else {
      tracks.push(t);
      if (rendered === tracks.length - 1) { body.append(trackRow(t, rendered, list)); rendered++; }
    }
    $$(':scope > .empty', body).forEach((x) => x.remove());
    markPlaying();
  };
  return wrap;
}
// "Recommended" under your own playlist or Liked Songs, like Spotify's: songs related to a few of
// the list's songs (the newest ones plus a couple at random), taking turns between them, each with
// an Add button. Nothing loads until you scroll near it; Refresh shows songs not offered yet.
const REC_SHOW = 10;
function recommendSection({ sub, seedList, has, add, ctx }) {
  const rows = h('div');
  const refresh = h('button', { class: 'btn small', text: 'Refresh', title: 'Show other songs' });
  const box = h('section', { class: 'recs' },
    h('div', { class: 'recs-head' }, h('div', { class: 'shelf-titles' }, h('h2', { text: 'Recommended' }), h('span', { text: sub })), refresh),
    rows);
  box.hidden = true; // until there's something to show
  const offered = new Set(), usedSeeds = new Set();
  let pool = [], shown = [];
  const list = { tracks: shown, ctx };
  const pickSeeds = () => {
    const all = seedList().filter((t) => t && Number(t.id) > 0 && !usedSeeds.has(Number(t.id)));
    const out = all.slice(0, 3), rest = all.slice(3);
    while (out.length < 5 && rest.length) out.push(rest.splice((Math.random() * rest.length) | 0, 1)[0]);
    out.forEach((t) => usedSeeds.add(Number(t.id)));
    return out;
  };
  const fetchMore = async () => {
    const seeds = pickSeeds();
    if (!seeds.length) return false;
    const lists = await Promise.all(seeds.map((t) => api(`/tracks/${Number(t.id)}/related?limit=20`)
      .then((d) => ((d && d.collection) || []).map((x) => (x && x.track ? x.track : x))).catch(() => [])));
    const mixed = [];
    for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (l[i]) mixed.push(l[i]);
    const ids = mixed.filter((x) => x && Number.isSafeInteger(Number(x.id)) && Number(x.id) > 0 && !offered.has(Number(x.id)) && !has(Number(x.id)) && offered.add(Number(x.id)));
    pool.push(...(await hydrate(ids)).filter((t) => t.policy !== 'BLOCK' && !drmOnly(t)));
    return true;
  };
  const play = (t) => playFrom(shown.slice(), shown.indexOf(t), ctx);
  const row = (t) => {
    const r = h('div', { class: 'tr rec', dataset: { tid: String(Number(t.id)) } });
    const addBtn = h('button', { class: 'btn small rec-add', text: 'Add', title: 'Add' + (sub.includes('Liked') ? ' to Liked Songs' : ' to this playlist') });
    addBtn.onclick = async (e) => {
      e.stopPropagation();
      addBtn.disabled = true;
      try { await add(t); } catch (err) { addBtn.disabled = false; toast('Couldn’t add: ' + err.message, true); return; }
      const k = shown.indexOf(t);
      if (k >= 0) shown.splice(k, 1);
      r.remove();
      fill();
    };
    r.append(
      h('button', { class: 'rec-art', title: 'Play', onclick: (e) => { e.stopPropagation(); play(t); } },
        imgEl(tArt(t, 'large')), h('span', { class: 'rec-play' }, ic('play')), h('span', { class: 'rec-eq' }, h('span', { class: 'eqbars' }, h('i'), h('i'), h('i'), h('i')))),
      h('div', { class: 'tmeta' }, h('div', { class: 'title' }, h('span', { text: t.title })), h('div', { class: 'artist', text: tArtist(t), onclick: (e) => { e.stopPropagation(); if (t.user) go({ v: 'user', id: t.user.id }); } })),
      h('div', { class: 'col c-album linky', text: t.user ? t.user.username : '', onclick: (e) => { e.stopPropagation(); if (t.user) go({ v: 'user', id: t.user.id }); } }),
      addBtn);
    r.addEventListener('dblclick', () => play(t));
    r.addEventListener('click', () => { $$('.tr.selected').forEach((x) => x.classList.remove('selected')); r.classList.add('selected'); });
    r.addEventListener('contextmenu', (e) => trackMenu(e, t, list));
    return r;
  };
  // keeps REC_SHOW rows showing, fetching more when the pool runs dry; one run at a time
  let busy = null, again = false;
  const fill = () => {
    if (busy) { again = true; return busy; }
    busy = (async () => {
      do {
        again = false;
        while (shown.length < REC_SHOW && box.isConnected) {
          pool = pool.filter((t) => !has(Number(t.id)));
          if (!pool.length) {
            if (!shown.length) rows.replaceChildren(spinnerBox());
            if (!(await fetchMore())) break;
            continue;
          }
          if (!shown.length) rows.replaceChildren();
          const t = pool.shift();
          shown.push(t);
          rows.append(row(t));
        }
      } while (again);
      if (!shown.length) rows.replaceChildren(h('p', { class: 'help recs-none', text: offered.size ? 'No more recommendations right now.' : 'No recommendations for these songs yet.' }));
      if (offered.size) box.hidden = false; // never shown if SoundCloud had nothing at all
      refresh.disabled = !pool.length && usedSeeds.size >= seedList().length;
      markPlaying();
    })().catch(() => { if (!shown.length) rows.replaceChildren(); }).finally(() => { busy = null; });
    return busy;
  };
  refresh.onclick = async () => {
    if (busy) return;
    shown.length = 0; // the old ones stay offered, so they don't come back
    rows.replaceChildren(spinnerBox());
    await fill();
  };
  const io = new IntersectionObserver((es) => {
    if (!es.some((e) => e.isIntersecting)) return;
    io.disconnect();
    fill();
  }, { root: $('#view'), rootMargin: '600px' });
  // box.hidden has no size for the observer, so watch a 1px marker in its place
  const mark = h('div', { class: 'recs-mark' });
  const wrap = h('div', null, mark, box);
  io.observe(mark);
  onViewLeave(() => io.disconnect());
  return wrap;
}
function spinnerBox() { return h('div', { class: 'loadmore' }, h('div', { class: 'spinner' })); }
function cardRow(items, mk) { return h('div', { class: 'cards' }, ...items.map(mk)); }
function trackCard(t, list, ctx) {
  return h('button', { class: 'card-tile', onclick: () => playFrom(list, list.indexOf(t), ctx), oncontextmenu: (e) => trackMenu(e, t) },
    imgEl(tArt(t), 'ct-art'), h('span', { class: 'mini-play' }, ic('play')), h('div', { class: 'ct-title', text: t.title }), h('div', { class: 'ct-sub', text: tArtist(t) }));
}
function playlistCard(p) {
  const art = plArt(p, 't300x300');
  const route = { v: 'playlist', id: plKey(p) };
  return h('button', { class: 'card-tile', onclick: () => go(route), oncontextmenu: (e) => playlistMenu(e, p) },
    art ? imgEl(art, 'ct-art') : libraryArtwork(p, 't300x300', 'ct-art'),
    h('span', { class: 'mini-play', onclick: (e) => { e.stopPropagation(); go(route, true); } }, ic('play')),
    h('div', { class: 'ct-title', text: p.title || p.short_title || 'Playlist' }),
    h('div', { class: 'ct-sub', text: p.kind === 'system-playlist' ? (p.short_description || p.description || 'Made for you') : `${p.is_album ? 'Album' : 'Playlist'} · ${(p.user && p.user.username) || 'SoundCloud'}` }));
}
// A titled, horizontally scrolling row with ‹ › arrows (and an optional "Show all").
function shelf(title, items, mk, sub, showAll) {
  // Give distant shelves a stable footprint without creating hundreds of buttons,
  // image requests, and event handlers before the listener scrolls to them.
  const row = h('div', { class: 'cards' });
  row.style.minHeight = '236px';
  let mounted = false;
  const mount = () => {
    if (mounted) return;
    mounted = true;
    io.disconnect();
    row.style.minHeight = '';
    row.append(...items.map((item, index, list) => {
      const card = mk(item, index, list);
      // The shelf has already been deferred. Start its leading covers before layout.
      if (index < 6) {
        const image = card.querySelector('img[loading="lazy"]');
        if (image) image.loading = 'eager';
      }
      return card;
    }));
    requestAnimationFrame(paintArrows);
  };
  const by = (dir) => row.scrollBy({ left: dir * Math.max(200, row.clientWidth * 0.85), behavior: 'smooth' });
  const prev = h('button', { class: 'round sm', title: 'Back', onclick: () => by(-1) }, ic('back'));
  const next = h('button', { class: 'round sm', title: 'More', onclick: () => by(1) }, ic('fwd'));
  const paintArrows = () => { prev.disabled = row.scrollLeft < 4; next.disabled = row.scrollLeft + row.clientWidth >= row.scrollWidth - 4; };
  row.addEventListener('scroll', debounce(paintArrows, 60), { passive: true });
  const section = h('section', { class: 'shelf' },
    h('div', { class: 'shelf-head' },
      h('div', { class: 'shelf-titles' }, h('h2', { text: title }), sub ? h('span', { text: sub }) : null),
      h('div', { class: 'shelf-tools' }, showAll ? h('button', { class: 'link', text: 'Show all', onclick: showAll }) : null, prev, next)),
    row);
  const io = new IntersectionObserver(entries => {
    if (entries.some(e => e.isIntersecting)) mount();
  }, { root: $('#view'), rootMargin: '480px 0px' });
  io.observe(section);
  section.addEventListener('focusin', mount, { once: true });
  onViewLeave(() => io.disconnect());
  return section;
}
function anyCard(x, tracks, ctx) {
  if (x.kind === 'track') return trackCard(x, tracks, ctx);
  if (x.kind === 'user') return userCard(x);
  return playlistCard(x);
}
// User card with a Follow button (home "Artists you should follow").
function followCard(u) {
  const card = userCard(u);
  const fb = h('button', { class: 'btn small follow' });
  const paint = () => { const on = !!(S.following && S.following.has(Number(u.id))); fb.classList.toggle('on', on); fb.textContent = on ? 'Following' : 'Follow'; };
  fb.onclick = (e) => { e.stopPropagation(); toggleFollow(u, fb, paint); };
  paint();
  card.append(fb);
  return card;
}
function userCard(u) {
  return h('button', { class: 'card-tile circle', onclick: () => go({ v: 'user', id: u.id }) }, imgEl(artUrl(u.avatar_url, 't300x300'), 'ct-art'), h('div', { class: 'ct-title', text: u.username }), h('div', { class: 'ct-sub', text: `${fmtCount(u.followers_count)} followers` }));
}
const likedArt = (cls = 'sb-art') => h('div', { class: cls + ' liked-art' }, ic('heart'));
// n is 1–5, or TOP for the smart "4★ and up" playlist (every song rated 4 or 5)
const TOP = 'top';
const TOP_NAME = '4★ and up';
// The generated "5★" tile, or the photo you gave that playlist with a small star chip on it.
const ratingCoverVersions = new Map();
function ratedArt(n, cls = 'sb-art') {
  const label = n === TOP ? '4+' : String(n);
  const id = Number(S.ratedPl[String(n)]);
  const base = cls + ' rated-art' + (n === TOP ? ' top' : '');
  const art = h('div', { class: base }, label, ic('star'));
  if (!id) return art;
  const img = imgEl('');
  const chip = h('span', { class: 'rated-chip', hidden: true }, label, ic('star'));
  art.append(img, chip);
  img.onload = () => { art.classList.add('has-photo'); chip.hidden = false; };
  img.onerror = () => {
    img.onerror = () => img.remove();
    const remote = S.plPhoto.get(id);
    if (remote) img.src = artUrl(remote, cls.includes('hero') || cls.includes('art-edit') ? 't500x500' : 'large');
    else img.remove();
  };
  img.src = '/ratings/artwork?id=' + id + '&v=' + (ratingCoverVersions.get(id) || 0);
  return art;
}
// One of your ★ playlists (only its photo can be changed here; its songs follow your ratings).
const ownRatingPl = (p) => !!(p && p.id && S.me && plOwner(p) === S.me.id && Object.values(S.ratedPl).map(Number).includes(Number(p.id)));
const ratedName = (n) => n === TOP ? TOP_NAME : `${'★'.repeat(n)} Rated ${n}/5`;
function tile(art, title, open, play) {
  return h('button', { class: 'tile', onclick: open }, art, h('span', { class: 'tile-title', text: title }), h('span', { class: 'mini-play', onclick: (e) => { e.stopPropagation(); play(); } }, ic('play')));
}
const inRated = (n, r) => (n === TOP ? r >= 4 : r === n);
const ratedIds = (n) => Object.keys(S.ratings).filter((k) => inRated(n, S.ratings[k]));

const PROFILE_TABS = [['tracks', 'Tracks'], ['popular', 'Popular'], ['albums', 'Albums'], ['playlists', 'Playlists'], ['reposts', 'Reposts'], ['likes', 'Likes'], ['following', 'Following'], ['followers', 'Followers']];
const SEARCH_TABS = [['all', 'All'], ['tracks', 'Songs'], ['albums', 'Albums'], ['playlists', 'Playlists'], ['users', 'People']];
// Switch a tab/filter in place: replaces the current history entry instead of stacking one per click.
function switchRoute(r) {
  if (S.hpos >= 0) S.history[S.hpos] = r;
  go(r, false, false);
}
// Grid of cards that keeps loading pages as you scroll (followers, search results, …).
function cardGrid(first, more, mk, cls = 'cards grid') {
  const grid = h('div', { class: cls }, ...first.map(mk));
  const sentinel = h('div', { class: 'loadmore' });
  const wrap = h('div', null, grid, sentinel);
  if (!more) return wrap;
  let loading = false;
  const io = new IntersectionObserver(async (es) => {
    if (!sentinel.isConnected) { io.disconnect(); return; }
    if (!es.some((e) => e.isIntersecting) || loading) return;
    loading = true;
    sentinel.replaceChildren(h('div', { class: 'spinner' }));
    try {
      const m = await more();
      if (m === null) { io.disconnect(); sentinel.replaceChildren(); return; }
      if (m.length) grid.append(...m.map(mk));
      sentinel.replaceChildren();
    } catch { sentinel.replaceChildren(h('span', { text: 'Couldn’t load more' })); io.disconnect(); return; }
    finally { loading = false; }
    if (sentinel.isConnected) { io.unobserve(sentinel); io.observe(sentinel); }
  }, { root: $('#view'), rootMargin: '800px' });
  io.observe(sentinel);
  onViewLeave(() => io.disconnect());
  return wrap;
}
// Who you follow (ids) for the Follow buttons. Walks every page (SoundCloud pages this list),
// accepts plain ids or user objects, and falls back to the full followings list if the ids
// endpoint comes back empty. Refreshed after a minute so follows made elsewhere show up.
let followingP = null, followingAt = 0;
const FOLLOW_MAX_PAGES = 60;
async function collectIds(first) {
  const ids = new Set();
  let next = first;
  for (let i = 0; next && i < FOLLOW_MAX_PAGES; i++) {
    const d = await api(next);
    const raw = (d && d.collection) || [];
    for (const x of raw) {
      const id = typeof x === 'object' && x ? (x.user ? x.user.id : x.id) : x;
      if (Number.isSafeInteger(Number(id)) && Number(id) > 0) ids.add(Number(id));
    }
    next = raw.length && d.next_href ? pathOf(d.next_href) : null;
  }
  return ids;
}
function loadFollowing() {
  if (!S.me) return Promise.resolve(null);
  if (followingP && Date.now() - followingAt > 60000) followingP = null;
  if (!followingP) {
    followingAt = Date.now();
    followingP = (async () => {
      let ids = await collectIds('/me/followings/ids?limit=5000').catch(() => new Set());
      if (!ids.size && (S.me.followings_count || 0) > 0) ids = await collectIds(`/users/${S.me.id}/followings?limit=200`);
      S.following = ids;
      return ids;
    })().catch(() => { followingP = null; return S.following || null; });
  }
  return followingP;
}
async function toggleFollow(u, btn, paint) {
  if (!S.me || !u || !u.id || u.id === S.me.id) return;
  if (!S.following) S.following = new Set();
  const id = Number(u.id), on = S.following.has(id);
  if (on) S.following.delete(id); else S.following.add(id);
  paint();
  btn.disabled = true;
  try {
    await api(`/me/followings/${id}`, on ? 'DELETE' : 'POST');
    followingAt = Date.now(); // the list SoundCloud returns can lag a moment behind the change
    toast(on ? `Unfollowed ${u.username}` : `Following ${u.username}`);
  } catch (e) {
    if (on) S.following.add(id); else S.following.delete(id);
    paint();
    toast('Couldn’t update follow: ' + e.message, true);
  } finally { btn.disabled = false; }
}

// =============================================================================================
// Notifications: likes, reposts, comments and follows on your tracks, like soundcloud.com's
// bell. It's the same feed the website reads (/activities), checked every few minutes while the
// window is shown. "Unread" means newer than the newest one you've seen, remembered on this PC.
// =============================================================================================
const NOTIF = { items: [], at: 0, busy: null, pop: null, closePop: null };
const NOTIF_POLL = 5 * 60e3;
const NOTIF_FILTERS = [['all', 'All'], ['likes', 'Likes'], ['reposts', 'Reposts'], ['follows', 'Follows'], ['comments', 'Comments']];
const notifTime = (a) => Date.parse(a && a.created_at) || 0;
const notifOk = (a) => !!(a && typeof a === 'object' && typeof a.type === 'string' && a.user && a.user.id);
const notifTarget = (a) => a.track || a.playlist || (a.comment && a.comment.track) || null;
function fmtAgo(s) {
  const t = Date.parse(s);
  if (!t) return '';
  const min = (Date.now() - t) / 60e3;
  if (min < 1) return 'Just now';
  if (min < 60) return `${Math.floor(min)} minute${min < 2 ? '' : 's'} ago`;
  if (min < 1440) return `${Math.floor(min / 60)} hour${min < 120 ? '' : 's'} ago`;
  return fmtDate(s);
}
function notifText(a) {
  const tgt = notifTarget(a);
  const what = a.playlist ? `your ${a.playlist.is_album ? 'album' : 'playlist'}` : 'your track';
  const name = tgt && tgt.title ? ` “${tgt.title}”` : '';
  switch (a.type) {
    case 'track-like': case 'playlist-like': return `liked ${what}${name}`;
    case 'track-repost': case 'playlist-repost': return `reposted ${what}${name}`;
    case 'comment': return `commented on ${what}${name}`;
    case 'mention': return `mentioned you in a comment${name ? ' on' + name : ''}`;
    case 'affiliation': return 'started following you';
    default: return 'interacted with you';
  }
}
const notifSeen = () => Date.parse(S.set.notifSeen) || 0;
function paintBell() {
  const b = $('#open-notifs');
  if (!b) return;
  b.hidden = !S.me;
  const unread = NOTIF.items.some((a) => notifTime(a) > notifSeen());
  b.classList.toggle('unread', unread);
  b.title = unread ? 'Notifications (new)' : 'Notifications';
}
function markNotifsSeen() {
  const newest = Math.max(0, ...NOTIF.items.map(notifTime));
  if (newest > notifSeen()) { S.set.notifSeen = new Date(newest).toISOString(); saveSettings(); }
  paintBell();
}
function loadNotifs(force) {
  if (!S.me) return Promise.resolve(NOTIF.items);
  if (NOTIF.busy) return NOTIF.busy;
  if (!force && Date.now() - NOTIF.at < 30e3) return Promise.resolve(NOTIF.items);
  NOTIF.busy = api('/activities?limit=20').then((d) => {
    NOTIF.items = ((d && d.collection) || []).filter(notifOk);
    NOTIF.at = Date.now();
    // first run on this PC: start from what's there now instead of calling all of it new
    if (!S.set.notifSeen) markNotifsSeen();
    paintBell();
    return NOTIF.items;
  }).catch(() => NOTIF.items).finally(() => { NOTIF.busy = null; });
  return NOTIF.busy;
}
function notifRow(a, seen, done) {
  const u = a.user, tgt = notifTarget(a);
  const leave = (fn) => () => { if (done) done(); fn(); };
  const openUser = leave(() => go({ v: 'user', id: u.id }));
  let side = null;
  if (a.type === 'affiliation') {
    const fb = h('button', { class: 'btn small follow' });
    const paint = () => { const on = !!(S.following && S.following.has(Number(u.id))); fb.classList.toggle('on', on); fb.textContent = on ? 'Following' : 'Follow back'; };
    fb.onclick = (e) => { e.stopPropagation(); toggleFollow(u, fb, paint); };
    paint();
    loadFollowing().then(paint);
    side = fb;
  } else if (tgt) {
    const isPl = !!a.playlist;
    side = h('button', { class: 'notif-art', title: isPl ? 'Open' : 'Play', onclick: leave(() => {
      if (isPl) go({ v: 'playlist', id: Number(tgt.id) });
      else if (isTrack(tgt)) playFrom([tgt], 0, { name: 'Notifications', route: { v: 'notifications' } });
    }) }, imgEl(isPl ? plArt(tgt) : tArt(tgt, 'large')), isPl ? null : h('span', { class: 'notif-play' }, ic('play')));
  }
  const body = String((a.comment && a.comment.body) || '').trim();
  return h('div', { class: 'notif' + (notifTime(a) > seen ? ' unread' : ''),
    oncontextmenu: !a.playlist && isTrack(tgt) ? (e) => trackMenu(e, tgt) : null },
    h('button', { class: 'notif-av', title: u.username || '', onclick: openUser }, imgEl(artUrl(u.avatar_url, 'large'))),
    h('div', { class: 'notif-body' },
      h('div', { class: 'notif-msg' }, h('b', { class: 'linky', text: u.username || 'Someone', onclick: openUser }), ' ', h('span', { text: notifText(a) })),
      body ? h('div', { class: 'notif-quote', text: body.slice(0, 300) }) : null,
      h('div', { class: 'notif-when', text: fmtAgo(a.created_at) })),
    side);
}
function closeNotifPop() { if (NOTIF.closePop) NOTIF.closePop(); }
async function toggleNotifPop() {
  if (NOTIF.pop) { closeNotifPop(); return; }
  const btn = $('#open-notifs');
  const list = h('div', { class: 'notif-list' }, spinnerBox());
  const pop = h('div', { class: 'notif-pop', role: 'dialog', 'aria-label': 'Notifications' },
    h('div', { class: 'notif-head' }, h('h3', { text: 'Notifications' })),
    list,
    h('button', { class: 'notif-all', text: 'View all notifications', onclick: () => { closeNotifPop(); go({ v: 'notifications' }); } }));
  // under the bell, kept on screen (screen pixels → the page's own, as for menus)
  const r = btn.getBoundingClientRect(), z = num(S.set.scale, 0.75, 1.5, 1);
  pop.style.top = (r.bottom / z + 8) + 'px';
  pop.style.right = Math.max(8, (innerWidth - r.right) / z - 60) + 'px';
  document.body.append(pop);
  NOTIF.pop = pop;
  btn.classList.add('on');
  const away = (e) => { if (!pop.contains(e.target) && !btn.contains(e.target)) closeNotifPop(); };
  const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeNotifPop(); } };
  document.addEventListener('mousedown', away, true);
  window.addEventListener('keydown', esc, true);
  NOTIF.closePop = () => {
    pop.remove(); btn.classList.remove('on');
    document.removeEventListener('mousedown', away, true);
    window.removeEventListener('keydown', esc, true);
    NOTIF.pop = NOTIF.closePop = null;
  };
  const seen = notifSeen();
  const items = await loadNotifs(true);
  if (NOTIF.pop !== pop) return;
  list.replaceChildren(...(items.length ? items.slice(0, 12).map((a) => notifRow(a, seen, closeNotifPop))
    : [h('p', { class: 'notif-none', text: 'No notifications yet. Likes, reposts, comments and new followers show up here.' })]));
  markNotifsSeen();
}

const VIEWS = {
  async home(el, tok) {
    const pad = h('div', { class: 'view-pad' });
    el.append(pad);
    const hr = new Date().getHours();
    const greet = hr < 5 ? 'Up late' : hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
    pad.append(h('div', { class: 'greeting' }, greet + ', ', h('span', { text: (S.me && S.me.username) || 'friend' })));
    const tiles = h('div', { class: 'tiles' });
    pad.append(tiles);
    tiles.append(tile(likedArt(), 'Liked Songs', () => go({ v: 'liked' }), () => go({ v: 'liked' }, true)));
    for (const n of [TOP, 5, 4, 3, 2, 1]) if (ratedIds(n).length) tiles.append(tile(ratedArt(n), ratedName(n), () => go({ v: 'rated', n }), () => go({ v: 'rated', n }, true)));
    S.playlists.slice(0, 6).forEach((p) => tiles.append(tile(libraryArtwork(p, 't120x120'), p.title || 'Playlist', () => go({ v: 'playlist', id: plKey(p) }), () => go({ v: 'playlist', id: plKey(p) }, true))));
    STATS.ready.then(() => { const c = alive(tok) && wrapCard(); if (c) tiles.after(c); });

    // Discover shelves, in SoundCloud's order. Each slot fills in independently; empty or
    // failed shelves simply disappear.
    const slot = () => { const s = h('div', { class: 'shelf-slot' }, h('div', { class: 'shelf-skel' })); pad.append(s); return s; };
    const sRecent = slot(), sMixed = slot(), sFollow = slot(), sLikes = slot(), sFeed = slot();
    const fill = (s, node) => { if (!alive(tok)) return; if (node) s.replaceWith(node); else s.remove(); };
    const ctxHome = (name) => ({ name, route: { v: 'home' } });

    api('/me/play-history/tracks?limit=30').then((d) => {
      if (!alive(tok)) return;
      const ts = uniqueItems(((d && d.collection) || []).map((x) => x.track).filter(isTrack));
      // your history isn't a playlist: play just that song, and Autoplay carries on with similar ones
      fill(sRecent, ts.length ? shelf('Recently Played', ts, (t) => trackCard(t, [t], ctxHome('Recently Played'))) : null);
    }).catch(() => fill(sRecent, null));

    // "More of what you like", "Mixed for <you>", "Discover with Stations", charts, … —
    // the same personalised selections SoundCloud's own home page shows.
    api('/mixed-selections?limit=20').then((d) => {
      if (!alive(tok)) return;
      const sels = ((d && d.collection) || []).filter((s) => s && s.items && Array.isArray(s.items.collection) && s.items.collection.length);
      const frag = sels.map((s) => {
        // SoundCloud repeats entries here (one per listening session), so keep each only once
        const items = uniqueItems(s.items.collection.filter((x) => x && (x.kind === 'track' ? isTrack(x) : true)));
        const tracks = items.filter((x) => x.kind === 'track');
        let name = s.title || s.short_title || 'For you', sub = s.description || '';
        // our own "Recently Played" shelf already shows songs; SoundCloud's has mixes & playlists
        if (/^recently played$/i.test(name.trim())) { name = 'Jump back in'; sub = sub || 'Mixes, playlists and profiles you played recently'; }
        return shelf(name, items, (x) => anyCard(x, tracks, ctxHome(name)), sub);
      });
      fill(sMixed, frag.length ? h('div', null, ...frag) : null);
    }).catch(() => fill(sMixed, null));

    Promise.all([api('/me/suggested/users/who_to_follow?view=recommended-first&limit=16'), loadFollowing()]).then(([d]) => {
      if (!alive(tok)) return;
      const us = ((d && d.collection) || []).map((x) => (x && x.user) || x).filter((u) => u && u.id && u.username && !(S.following && S.following.has(Number(u.id))));
      fill(sFollow, us.length ? shelf('Artists you should follow', us, followCard) : null);
    }).catch(() => fill(sFollow, null));

    api(`/users/${S.me.id}/track_likes?limit=24`).then((d) => {
      if (!alive(tok)) return;
      const ts = ((d && d.collection) || []).map((x) => x.track).filter(isTrack);
      fill(sLikes, ts.length ? shelf(`${fmtCount(S.me.likes_count || ts.length)} Likes`, ts, (t) => trackCard(t, ts, { name: 'Liked Songs', route: { v: 'liked' } }), '', () => go({ v: 'liked' })) : null);
    }).catch(() => fill(sLikes, null));

    api('/stream?limit=30').then((d) => {
      if (!alive(tok)) return;
      const ts = uniqueItems(((d && d.collection) || []).filter((x) => x.track).map((x) => Object.assign(x.track, { _added: x.created_at, _repost: x.type === 'track-repost' && x.user ? x.user.username : null })).filter(isTrack)).slice(0, 16);
      fill(sFeed, ts.length ? shelf('Fresh from your feed', ts, (t) => trackCard(t, ts, { name: 'Your feed', route: { v: 'feed' } }), 'New uploads and reposts from people you follow', () => go({ v: 'feed' })) : null);
    }).catch(() => fill(sFeed, null));
  },

  async feed(el, tok) {
    const ctx = { name: 'Your Feed', route: { v: 'feed' } };
    const ext = (d) => ((d && d.collection) || []).filter((x) => x.track).map((x) => Object.assign(x.track, { _added: x.created_at, _repost: x.type === 'track-repost' && x.user ? x.user.username : null })).filter(isTrack);
    const more = pager('/stream?limit=50', ext);
    el.append(spinnerBox());
    const first = (await more()) || [];
    if (!alive(tok)) return;
    el.replaceChildren(heroEl({ artNode: h('div', { class: 'hero-art liked-art' }, ic('feed')), type: 'Feed', title: 'Your Feed', sub: 'New uploads and reposts from people you follow' }), actionsEl(first, ctx), trackList(first, ctx, more, { album: 'Uploader / repost', date: 'Posted' }));
    maybeAutoplay(first, ctx);
  },

  async liked(el, tok) {
    const ctx = { name: 'Liked Songs', route: { v: 'liked' } };
    const ext = (d) => ((d && d.collection) || []).map((x) => x.track && Object.assign(x.track, { _added: x.created_at })).filter(isTrack);
    const more = pager(`/users/${S.me.id}/track_likes?limit=100`, ext);
    el.append(spinnerBox());
    const first = (await more()) || [];
    if (!alive(tok)) return;
    const count = h('span', { class: 'liked-total', text: ` • ${fmtCount(S.me.likes_count || first.length)} songs` });
    const list = trackList(first, ctx, more, { date: 'Date added' });
    const recs = first.length ? recommendSection({
      sub: 'Based on your Liked Songs', ctx: { name: 'Recommended for Liked Songs', route: ctx.route },
      seedList: () => first, has: (id) => S.liked.has(id),
      add: async (t) => {
        if (S.liked.has(t.id)) return;
        await api(`/users/${S.me.id}/track_likes/${Number(t.id)}`, 'PUT');
        setLiked(t.id, true);
        t._added = new Date().toISOString();
        list.addTrack(t, true);
        count.textContent = ` • ${fmtCount(S.me.likes_count || first.length)} songs`;
        toast(`Added “${t.title}” to Liked Songs`);
      },
    }) : null;
    el.replaceChildren(
      heroEl({ artNode: h('div', { class: 'hero-art liked-art' }, ic('heart')), type: 'Playlist', title: 'Liked Songs', sub: [imgEl(artUrl(S.me.avatar_url, 'large'), 'av'), h('b', { text: S.me.username }), count] }),
      actionsEl(first, ctx),
      list);
    if (recs) el.append(recs);
    $$('.hero-sub .av', el).forEach((i) => { i.style.cssText = 'width:24px;height:24px;border-radius:50%'; });
    maybeAutoplay(first, ctx);
  },

  async rated(el, tok, v) {
    const top = v.n === TOP;
    const n = top ? TOP : clamp(Number(v.n) || 5, 1, 5);
    const ctx = { name: ratedName(n), route: { v: 'rated', n } };
    el.append(spinnerBox());
    // pick up changes made on SoundCloud first, then show the songs in the playlist's order there
    await syncRatings(false);
    if (!alive(tok)) return;
    let ids = ratedIds(n).map(Number);
    const plId = S.ratedPl[String(n)];
    let pl = null;
    if (plId) {
      try {
        pl = await api('/playlists/' + Number(plId));
        if (pl?.id && plOwner(pl) === S.me?.id && pl.artwork_url && S.plPhoto.get(Number(pl.id)) !== pl.artwork_url) {
          S.plPhoto.set(Number(pl.id), pl.artwork_url);
          renderRatedSidebar();
        }
        const order = ((pl && pl.tracks) || []).map((x) => Number(x.id)).filter((id) => inRated(n, S.ratings[String(id)]));
        ids = order.concat(ids.filter((id) => !order.includes(id)));
      } catch { /* offline: local order */ }
    }
    const tracks = await hydrate(ids.map((id) => ({ id })));
    if (!alive(tok)) return;
    const pid = S.ratedPl[String(n)];
    const isPublic = top && pl && pl.sharing === 'public';
    const openPl = async () => { try { const p = pl || await api('/playlists/' + Number(pid)); if (p && p.permalink_url) sendIpc('open:' + p.permalink_url); } catch (e) { toast(e.message, true); } };
    const sync = pid
      ? h('button', { class: 'pill ok', title: `Open the ${isPublic ? '' : 'private '}playlist on SoundCloud`, onclick: openPl }, ic(isPublic ? 'globe' : 'lock'), `Synced · ${isPublic ? 'public' : 'private'} on SoundCloud`)
      : h('span', { class: 'pill' }, ic('lock'), top ? 'Private playlist is created with your first 4 or 5-star rating' : 'Private playlist is created on your first rating');
    // the smart playlist starts private; it's the one managed playlist you may share
    const share = top && pl ? h('button', { class: 'pill', title: isPublic ? 'Only you will see it' : 'Anyone can find it on your profile', onclick: async (e) => {
      const btn = e.currentTarget;
      if (!isPublic && !(await confirmDialog('Make 4★ and up public?', 'Anyone will be able to find and play it on SoundCloud, and it will show on your profile. It keeps updating with your ratings.', 'Make public'))) return;
      btn.disabled = true;
      try {
        await (rateChain = rateChain.then(() => post('/ratings/top/sharing', { sharing: isPublic ? 'private' : 'public' })));
        toast(`${TOP_NAME} is now ${isPublic ? 'private' : 'public'}`);
        if (alive(tok)) render();
      } catch (err) { btn.disabled = false; toast('Couldn’t change privacy: ' + err.message, true); }
    } }, ic(isPublic ? 'lock' : 'globe'), isPublic ? 'Make private' : 'Make public') : null;
    // duplicates that sync merged are left on SoundCloud until you choose to delete them
    const dupes = (S.retiredPl || []).length;
    const cleanup = dupes ? h('button', { class: 'pill', title: 'Their songs are already in your rating playlists', onclick: async (e) => {
      const btn = e.currentTarget;
      if (!(await confirmDialog(`Delete ${dupes} old duplicate playlist${dupes === 1 ? '' : 's'}?`, `Every song in ${dupes === 1 ? 'it' : 'them'} is already in your rating playlists. This deletes ${dupes === 1 ? 'it' : 'them'} on SoundCloud and can't be undone.`, 'Delete', true))) return;
      btn.disabled = true;
      let done = 0;
      // queued behind rating sync/edits so a sync result can't overwrite the new list
      await (rateChain = rateChain.then(async () => {
        for (const id of [...S.retiredPl]) {
          try { const r = await post('/ratings/retired/delete', { id: Number(id) }); S.retiredPl = r.retired || []; done++; } catch (err) { toast(err.message, true); break; }
        }
      }));
      if (done) toast(`Deleted ${done} duplicate playlist${done === 1 ? '' : 's'} on SoundCloud`);
      if (S.retiredPl.length) btn.disabled = false; else btn.remove();
    } }, ic('trash'), `${dupes} old duplicate${dupes === 1 ? '' : 's'} on SoundCloud`) : null;
    el.replaceChildren(
      heroEl({ artNode: ownRatingPl(pl) ? ratedArt(n, 'art-edit-img') : ratedArt(n, 'hero-art'), editArt: ownRatingPl(pl) ? (btn) => editPlaylistPhoto(pl, btn) : null, type: [top ? 'Smart playlist · every song you rated 4 or 5' : 'Auto-sorted playlist'], title: top ? TOP_NAME : `${n}-Star`,
        sub: [starsEl(() => (top ? 4 : n), null, 'big'), top ? 'and up · ' : '', `${tracks.length} songs · ${fmtTotal(tracks)}`] }),
      actionsEl(tracks, ctx, [sync, share, cleanup, pl && copyPlaylistButton(pl)].filter(Boolean)),
      trackList(tracks, ctx, null, { date: 'Released' }));
    maybeAutoplay(tracks, ctx);
  },

  async playlist(el, tok, v) {
    el.append(spinnerBox());
    const sys = String(v.id).startsWith('soundcloud:system-playlists');
    let p;
    try {
      p = await api(playlistPath(v.id));
    } catch (e) {
      if (e.status !== 404 || !alive(tok)) throw e;
      removePlaylistFromLibrary(v.id);
      toast('This playlist is no longer available.');
      return;
    }
    const tracks = await hydrate((p && p.tracks) || []);
    if (!alive(tok)) return;
    const mine = !sys && isMine(p);
    const ctx = { name: p.title || 'Playlist', route: v, ownPl: mine ? Number(p.id) : null };
    const cover = playlistCover(p, tracks);
    const art = artUrl(cover, 't500x500');
    const type = [p.is_album ? 'Album' : sys ? 'Made for you' : 'Playlist'];
    if (p.sharing === 'private') type.push(' · ', ic('lock'), 'Private');
    const extra = [];
    if (mine) {
      const priv = p.sharing === 'private';
      extra.push(h('button', { class: 'pill sharing' + (priv ? '' : ' ok'), title: priv ? 'Only you can see it. Click to make it public' : 'Anyone can see it. Click to make it private', onclick: () => setPlaylistSharing(p, !priv) }, ic(priv ? 'lock' : 'globe'), priv ? 'Private' : 'Public'));
      extra.push(h('button', { class: 'iconbtn', title: 'Edit name / privacy', onclick: () => editPlaylistDialog(p) }, ic('edit')));
      extra.push(h('button', { class: 'iconbtn', title: 'Delete playlist', onclick: () => deletePlaylist(p) }, ic('trash')));
    } else if (!sys && p.id) {
      const saved = S.savedPl.has(Number(p.id));
      const sb = h('button', { class: 'iconbtn savebtn' + (saved ? ' on' : ''), title: saved ? 'Remove from your library' : 'Save to your library' }, ic(saved ? 'saved' : 'save'));
      sb.onclick = () => toggleSavePlaylist(p, sb);
      extra.push(sb);
      const rb = repostButton(p);
      if (rb) extra.push(rb);
    }
    if (tracks.length) extra.push(h('button', { class: 'iconbtn', title: 'Add all songs to another playlist', onclick: () => addToPlaylistDialog(tracks) }, ic('plus-c')));
    if (p.permalink_url) extra.push(h('button', { class: 'iconbtn', title: 'Open on SoundCloud', onclick: () => sendIpc('open:' + p.permalink_url) }, ic('ext')));
    extra.push(copyPlaylistButton(p));
    const owner = p.user ? h('b', { class: 'linky', text: p.user.username || 'SoundCloud', onclick: () => go({ v: 'user', id: p.user.id }) }) : h('b', { text: 'SoundCloud' });
    const countText = () => ` • ${tracks.length} songs, ${fmtTotal(tracks)}`;
    const count = h('span', { text: countText() });
    const list = tracks.length || !mine ? trackList(tracks, ctx, null, { date: 'Released' }) : null;
    const ids = new Set(tracks.map((t) => Number(t.id)));
    const recs = mine && tracks.length ? recommendSection({
      sub: 'Based on what’s in this playlist', ctx: { name: `Recommended for “${p.title || 'Playlist'}”`, route: v },
      seedList: () => tracks.slice().reverse(), has: (id) => ids.has(id),
      add: async (t) => {
        const r = await post('/pl/add', { id: Number(p.id), tracks: [Number(t.id)] });
        ids.add(Number(t.id));
        if (r && typeof r.count === 'number') { p.track_count = r.count; const sp = S.playlists.find((x) => Number(x.id) === Number(p.id)); if (sp) { sp.track_count = r.count; playlistContents.delete(sp); } }
        if (r && r.added === 0) { toast(`Already in “${p.title}”`); return; }
        list.addTrack(t);
        count.textContent = countText();
        toast(`Added “${t.title}” to “${p.title}”`);
      },
    }) : null;
    el.replaceChildren(
      heroEl({ art, cover, type, title: p.title || 'Untitled', sub: [owner, count], editArt: mine ? (btn) => editPlaylistPhoto(p, btn) : null }),
      actionsEl(tracks, ctx, extra),
      list || h('div', { class: 'empty' }, ic('queue'), h('h3', { text: 'This playlist is empty' }), h('p', { text: 'Right-click any song (or use its ⋯ button) and pick “Add to playlist”.' })));
    if (recs) el.append(recs);
    maybeAutoplay(tracks, ctx);
  },

  // A track station: songs like one song, picked by SoundCloud (the same list as its "Station" button)
  async station(el, tok, v) {
    el.append(spinnerBox());
    const id = Number(v.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Unknown station');
    const [seedArr, st] = await Promise.all([
      api('/tracks?ids=' + id).catch(() => []),
      api(`/stations/soundcloud:track-stations:${id}/tracks?limit=50`),
    ]);
    if (!alive(tok)) return;
    const seed = (Array.isArray(seedArr) ? seedArr : []).find(isTrack) || null;
    const seen = new Set();
    const list = ((st && st.collection) || []).map((x) => (x && x.track ? x.track : x))
      .filter((x) => x && Number.isSafeInteger(Number(x.id)) && Number(x.id) > 0 && !seen.has(Number(x.id)) && seen.add(Number(x.id)));
    const tracks = await hydrate(list);
    if (!alive(tok)) return;
    if (seed && !seen.has(id)) tracks.unshift(seed); // like soundcloud.com, the station starts with its song
    const name = seed ? seed.title : 'Track station';
    const ctx = { name: 'Station: ' + name, route: v };
    const art = tArt(seed || tracks[0], 't500x500');
    // the song is the title; this names whose it is, like a playlist's owner
    const based = seed ? ['Based on ', seed.user ? h('b', { class: 'linky', text: tArtist(seed), onclick: () => go({ v: 'user', id: seed.user.id }) }) : h('b', { text: tArtist(seed) })] : [];
    const extra = [];
    if (tracks.length) extra.push(h('button', { class: 'iconbtn', title: 'Add all songs to a playlist', onclick: () => addToPlaylistDialog(tracks) }, ic('plus-c')));
    extra.push(h('button', { class: 'iconbtn', title: 'Open on SoundCloud', onclick: () => sendIpc(`open:https://soundcloud.com/discover/sets/track-stations:${id}`) }, ic('ext')));
    el.replaceChildren(
      heroEl({ art, track: seed, type: [ic('station'), ' Track station'], title: name, sub: [...based, `${seed ? '• ' : ''}${tracks.length} songs, ${fmtTotal(tracks)}`] }),
      actionsEl(tracks, ctx, extra),
      tracks.length ? trackList(tracks, ctx, null, { date: 'Released' })
        : h('div', { class: 'empty' }, ic('station'), h('h3', { text: 'No station for this song yet' }), h('p', { text: 'SoundCloud hasn’t found similar songs for it.' })));
    maybeAutoplay(tracks, ctx);
  },

  // Every notification, newest first, filtered like soundcloud.com's (All, Likes, Reposts, …)
  async notifications(el, tok, v) {
    const f = NOTIF_FILTERS.some(([k]) => k === v.f) ? v.f : 'all';
    const seen = notifSeen();
    const pad = h('div', { class: 'view-pad' },
      h('div', { class: 'greeting', text: 'Notifications' }),
      h('div', { class: 'chips' }, ...NOTIF_FILTERS.map(([k, label]) => h('button', { class: 'chip' + (k === f ? ' on' : ''), text: label, onclick: () => switchRoute({ v: 'notifications', f: k }) }))));
    const box = h('div', { class: 'notif-page' }, spinnerBox());
    el.append(pad, box);
    const more = pager(`/activities${f === 'all' ? '' : '/' + f}?limit=50`, (d) => ((d && d.collection) || []).filter(notifOk));
    const first = (await more()) || [];
    if (!alive(tok)) return;
    if (f === 'all') { NOTIF.items = first.slice(0, 20); NOTIF.at = Date.now(); markNotifsSeen(); }
    if (!first.length) {
      box.replaceChildren(h('div', { class: 'empty' }, ic('bell'), h('h3', { text: f === 'all' ? 'No notifications yet' : `No ${NOTIF_FILTERS.find(([k]) => k === f)[1].toLowerCase()} yet` }), h('p', { text: 'Likes, reposts, comments and new followers show up here.' })));
      return;
    }
    box.replaceChildren(cardGrid(first, more, (a) => notifRow(a, seen), 'notif-list'));
  },

  async user(el, tok, v) {
    el.append(spinnerBox());
    const id = Number(v.id);
    const [u, following] = await Promise.all([api('/users/' + id), loadFollowing()]);
    if (!alive(tok)) return;
    const me = !!(S.me && S.me.id === id);
    const tab = PROFILE_TABS.some(([k]) => k === v.tab) ? v.tab : 'tracks';
    const route = (t) => ({ v: 'user', id, tab: t });
    el.replaceChildren();

    // header: banner + avatar + name + stats (all remote text via textContent)
    const visual = u.visuals && Array.isArray(u.visuals.visuals) && u.visuals.visuals[0] && u.visuals.visuals[0].visual_url;
    const head = h('div', { class: 'profile-head' + (visual ? ' has-banner' : '') });
    if (visual) head.append(imgEl('/img?u=' + enc(visual), 'profile-banner'));
    const avatar = artUrl(u.avatar_url, 't500x500');
    dominant(avatar).then((c) => { if (c) head.style.setProperty('--hero', c.join(', ')); });
    const place = [u.city, u.country_code].filter(Boolean).join(', ');
    const stat = (n, label, t) => h('button', { class: 'pstat' + (t === tab ? ' on' : ''), onclick: () => switchRoute(route(t)) }, h('b', { text: fmtCount(n) }), h('span', { text: label }));
    head.append(h('div', { class: 'profile-main' },
      imgEl(avatar, 'profile-av'),
      h('div', { class: 'profile-meta' },
        h('div', { class: 'hero-type' }, me ? 'Your profile' : 'Profile', u.verified ? h('span', { class: 'verified', title: 'Verified' }, ic('verified')) : null),
        h('div', { class: 'profile-name', text: u.username || '' }),
        h('div', { class: 'profile-sub' },
          u.full_name ? h('span', { text: u.full_name }) : null,
          place ? h('span', { class: 'place' }, ic('pin'), place) : null),
        h('div', { class: 'pstats' },
          stat(u.followers_count, 'Followers', 'followers'),
          stat(u.followings_count, 'Following', 'following'),
          stat(u.track_count, 'Tracks', 'tracks'),
          stat(u.public_favorites_count != null ? u.public_favorites_count : u.likes_count, 'Likes', 'likes'),
          stat(u.playlist_count, 'Playlists', 'playlists')))));
    el.append(head);

    // actions: play their tracks, follow/unfollow (or edit on SoundCloud for yourself)
    const acts = h('div', { class: 'actions' });
    const playBtn = h('button', { class: 'bigplay', title: `Play ${u.username}` }, ic('play'));
    playBtn.onclick = async () => {
      try { const d = await api(`/users/${id}/tracks?limit=50`); const ts = ((d && d.collection) || []).filter(isTrack); if (ts.length) playFrom(ts, 0, { name: u.username, route: route('tracks') }); else toast('No tracks to play'); } catch (e) { toast(e.message, true); }
    };
    acts.append(playBtn);
    if (me) {
      if (u.permalink_url) acts.append(h('button', { class: 'btn', onclick: () => sendIpc('open:' + u.permalink_url) }, ic('edit'), 'Edit profile on SoundCloud'));
      acts.append(h('button', { class: 'btn', onclick: () => newPlaylistDialog() }, ic('plus'), 'New playlist'));
    } else {
      const fb = h('button', { class: 'btn follow' });
      const paint = () => { const on = !!(following && following.has(id)); fb.classList.toggle('on', on); fb.textContent = on ? 'Following' : 'Follow'; };
      fb.onclick = () => toggleFollow(u, fb, paint);
      paint();
      acts.append(fb);
      if (u.permalink_url) acts.append(h('button', { class: 'iconbtn', title: 'Open on SoundCloud', onclick: () => sendIpc('open:' + u.permalink_url) }, ic('ext')));
    }
    el.append(acts);

    if (u.description) {
      const bio = h('div', { class: 'profile-bio', text: u.description });
      const more = h('button', { class: 'link', text: 'Show more', onclick: () => { const open = bio.classList.toggle('open'); more.textContent = open ? 'Show less' : 'Show more'; } });
      el.append(h('div', { class: 'profile-bio-wrap' }, bio, more));
      requestAnimationFrame(() => { if (bio.scrollHeight <= bio.clientHeight + 2) more.remove(); });
    }

    const tabs = h('div', { class: 'chips ptabs' }, ...PROFILE_TABS.map(([k, label]) => h('button', { class: 'chip' + (k === tab ? ' on' : ''), text: label, onclick: () => switchRoute(route(k)) })));
    el.append(h('div', { class: 'ptabs-wrap' }, tabs));
    const box = h('div', null, spinnerBox());
    el.append(box);
    const ctx = { name: `${u.username} · ${PROFILE_TABS.find(([k]) => k === tab)[1]}`, route: route(tab) };
    const tracksOnly = (d) => ((d && d.collection) || []).filter(isTrack);
    const empty = (msg) => h('div', { class: 'empty' }, h('p', { text: msg }));
    const showTracks = async (more, cols) => {
      const first = (await more()) || [];
      if (!alive(tok)) return;
      box.replaceChildren(first.length ? trackList(first, ctx, more, cols) : empty('Nothing here yet.'));
    };
    const showCards = async (more, mk) => {
      const first = (await more()) || [];
      if (!alive(tok)) return;
      box.replaceChildren(first.length ? h('div', { class: 'view-pad tight' }, cardGrid(first, more, mk)) : empty('Nothing here yet.'));
    };
    // mixed feeds (reposts, likes) contain both tracks and playlists
    const mixed = async (path, dateKey) => {
      const ext = (d) => ((d && d.collection) || []).map((x) => {
        const t = x.track, p = x.playlist;
        if (t) return Object.assign(t, { _added: x[dateKey] || x.created_at });
        if (p) return Object.assign(p, { _isPl: true });
        return null;
      }).filter(Boolean);
      const more = pager(path, ext);
      const first = (await more()) || [];
      if (!alive(tok)) return;
      const pls = first.filter((x) => x._isPl), ts = first.filter((x) => !x._isPl && isTrack(x));
      const tmore = async () => { const m = await more(); return m === null ? null : m.filter((x) => !x._isPl && isTrack(x)); };
      const parts = [];
      if (pls.length) parts.push(h('div', { class: 'view-pad tight' }, h('div', { class: 'section-title small', text: 'Playlists & albums' }), cardRow(pls, playlistCard)));
      if (ts.length) parts.push(trackList(ts, ctx, tmore, { date: tab === 'likes' ? 'Liked' : 'Reposted' }));
      box.replaceChildren(...(parts.length ? parts : [empty('Nothing here yet.')]));
    };
    switch (tab) {
      case 'tracks': return showTracks(pager(`/users/${id}/tracks?limit=50`, tracksOnly), { date: 'Uploaded' });
      case 'popular': return showTracks(pager(`/users/${id}/toptracks?limit=50`, tracksOnly), { date: 'Uploaded' });
      case 'albums': return showCards(pager(`/users/${id}/albums?limit=40`, (d) => (d && d.collection) || []), playlistCard);
      case 'playlists': return showCards(pager(`/users/${id}/playlists_without_albums?limit=40`, (d) => (d && d.collection) || []), playlistCard);
      case 'reposts': return mixed(`/stream/users/${id}/reposts?limit=50`, 'created_at');
      case 'likes': return mixed(`/users/${id}/likes?limit=50`, 'created_at');
      case 'following': return showCards(pager(`/users/${id}/followings?limit=60`, (d) => (d && d.collection) || []), userCard);
      case 'followers': return showCards(pager(`/users/${id}/followers?limit=60`, (d) => (d && d.collection) || []), userCard);
    }
  },

  async search(el, tok, v) {
    const q = (v.q || '').trim();
    const typing = searchTyping;
    searchTyping = false;
    // Back/Forward to a search: the box shows that search again (not while you're typing in it)
    const sbox = $('#search');
    if (document.activeElement !== sbox && sbox.value !== (v.q || '')) sbox.value = v.q || '';
    const pad = h('div', { class: 'view-pad' });
    el.append(pad);
    if (!q) {
      const recent = store.get(accountKey('cw.recent'), []) || [];
      pad.append(h('div', { class: 'greeting', text: 'Search SoundCloud' }), h('p', { class: 'np-queue-name', text: 'Songs, albums, playlists and people — no ads, ever.' }));
      if (recent.length) pad.append(h('div', { class: 'section-title', text: 'Recent searches' }), h('div', { class: 'chips wrap' }, ...recent.map((r) => h('button', { class: 'chip', text: r, onclick: () => { $('#search').value = r; go({ v: 'search', q: r, tab: 'all' }); } }))));
      setTimeout(() => $('#search').focus(), 0);
      return;
    }
    const recent = (store.get(accountKey('cw.recent'), []) || []).filter((r) => r !== q);
    // typed on from the last one ("hate m" → "hate me love me", or back over a typo): replace it,
    // so half-typed searches don't fill "Recent searches"
    if (typing && recent[0] && (q.startsWith(recent[0]) || recent[0].startsWith(q))) recent.shift();
    recent.unshift(q);
    store.set(accountKey('cw.recent'), recent.slice(0, 10));
    const tab = SEARCH_TABS.some(([k]) => k === v.tab) ? v.tab : 'all';
    pad.append(h('div', { class: 'chips' }, ...SEARCH_TABS.map(([k, label]) => h('button', { class: 'chip' + (k === tab ? ' on' : ''), text: label, onclick: () => switchRoute({ v: 'search', q, tab: k }) }))));
    const box = h('div', null, spinnerBox());
    el.append(box);
    const ctx = { name: `Search: ${q}`, route: { v: 'search', q, tab: 'tracks' } };
    const nothing = () => h('div', { class: 'empty' }, ic('search'), h('h3', { text: `No results for “${q}”` }), h('p', { text: 'Check the spelling, or try another filter.' }));
    const coll = (d) => (d && d.collection) || [];
    const qs = `q=${enc(q)}`;
    const plPath = (lim) => `/search/playlists_without_albums?${qs}&limit=${lim}`;

    if (tab === 'all') {
      const get = (p) => api(p).then(coll).catch(() => []);
      const [ts, us, als, pls] = await Promise.all([get(`/search/tracks?${qs}&limit=12`), get(`/search/users?${qs}&limit=12`), get(`/search/albums?${qs}&limit=12`), get(plPath(12))]);
      if (!alive(tok)) return;
      const tracks = ts.filter(isTrack);
      const sec = (title, k, node) => h('div', { class: 'view-pad tight' }, h('div', { class: 'section-title' }, h('span', { text: title }), h('button', { class: 'link', text: 'Show all', onclick: () => switchRoute({ v: 'search', q, tab: k }) })), node);
      const parts = [];
      if (tracks.length) parts.push(sec('Songs', 'tracks', trackList(tracks.slice(0, 6), ctx, null)));
      if (us.length) parts.push(sec('People', 'users', cardRow(us, userCard)));
      if (als.length) parts.push(sec('Albums', 'albums', cardRow(als, playlistCard)));
      if (pls.length) parts.push(sec('Playlists', 'playlists', cardRow(pls, playlistCard)));
      box.replaceChildren(...(parts.length ? parts : [nothing()]));
      return;
    }
    if (tab === 'tracks') {
      const more = pager(`/search/tracks?${qs}&limit=50`, (d) => coll(d).filter(isTrack));
      const first = (await more()) || [];
      if (!alive(tok)) return;
      box.replaceChildren(first.length ? trackList(first, ctx, more) : nothing());
      return;
    }
    const path = tab === 'albums' ? `/search/albums?${qs}&limit=40` : tab === 'users' ? `/search/users?${qs}&limit=40` : plPath(40);
    const more = pager(path, coll);
    const first = (await more()) || [];
    if (!alive(tok)) return;
    box.replaceChildren(first.length ? h('div', { class: 'view-pad tight' }, cardGrid(first, more, tab === 'users' ? userCard : playlistCard)) : nothing());
  },

  async queue(el) {
    const q = S.queue;
    const tracks = q.order.slice(q.pos).map((k) => q.tracks[k]);
    const ctx = { name: q.name || 'Queue', route: { v: 'queue' } };
    el.append(heroEl({ artNode: h('div', { class: 'hero-art liked-art' }, ic('queue')), type: 'Queue', title: 'Play queue', sub: q.name ? `Playing from ${q.name} · ${tracks.length} songs` : 'Nothing queued' }));
    // playing from this list keeps the current queue (and its order) intact
    const base = q.pos;
    // the songs listed here (this one and what's next), once each, up to SoundCloud's 500
    const keep = uniqueItems(tracks.filter((t) => t && isTrack(t))).slice(0, 500);
    if (keep.length && S.me) el.append(h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: () => newPlaylistDialog(keep, true) }, ic('plus'), 'Save as playlist')));
    el.append(trackList(tracks, ctx, null, {}, (i) => playPos(base + i)));
    // turning it off takes the autoplay songs out of the queue: list it again
    el.append(h('div', { class: 'q-autoplay-page' }, autoplayRow(() => { if (S.route.v === 'queue') render(); })));
  },
};

function paintNavActive() {
  const v = S.route;
  $$('.sb-link').forEach((b) => b.classList.toggle('active', b.dataset.route === v.v));
  $$('.sb-item').forEach((b) => b.classList.toggle('active', b.dataset.key === routeKey(v)));
}
const routeKey = (v) => v.v === 'liked' ? 'liked' : v.v === 'rated' ? 'rated:' + v.n : v.v === 'playlist' ? 'pl:' + v.id : '';

function renderRatedSidebar() {
  const box = $('#sb-rated');
  if (!box) return;
  box.replaceChildren(...[TOP, 5, 4, 3, 2, 1].map((n) => {
    const c = ratedIds(n).length, songs = `${c} song${c === 1 ? '' : 's'}`;
    return h('button', { class: 'sb-item', title: n === TOP ? TOP_NAME : `${n}-Star`, dataset: { key: 'rated:' + n }, onclick: () => go({ v: 'rated', n }), oncontextmenu: (e) => {
      const id = Number(S.ratedPl[String(n)]);
      if (id) playlistMenu(e, { id, title: ratedName(n), sharing: 'private' });
      else e.preventDefault();
    } },
      ratedArt(n), h('div', { class: 'sb-meta' },
        h('div', { class: 'sb-title', text: n === TOP ? TOP_NAME : `${'★'.repeat(n)}${'☆'.repeat(5 - n)}  ${n}-Star` }),
        n === TOP ? h('div', { class: 'sb-sub' }, ic('sparkle'), `Smart · ${songs}`) : h('div', { class: 'sb-sub' }, ic('lock'), `Private · ${songs}`)));
  }));
  paintNavActive();
}
const artworkRequests = new WeakMap();
const pendingArtwork = new WeakMap();
let artworkObserver;
const observedArtwork = new Set();
function unobserveArtwork(tile) {
  artworkObserver.unobserve(tile);
  observedArtwork.delete(tile);
}
function pruneArtworkObservers() {
  for (const tile of observedArtwork) if (!tile.isConnected) unobserveArtwork(tile);
}
function libraryArtwork(p, size = 't67x67', cls = 'sb-art') {
  const image = imgEl('');
  const tile = h('div', { class: cls + ' library-art' }, ic('queue'), image);
  image.onload = () => tile.classList.add('has-cover');
  image.onerror = () => tile.classList.remove('has-cover');

  // Do not keep a decoded image attached to every row as the listener scrolls.
  let visible = false, generation = 0;
  artworkObserver ??= new IntersectionObserver(entries => {
    for (const entry of entries) pendingArtwork.get(entry.target)?.(entry.isIntersecting);
  }, { rootMargin: '100px 0px' });
  pendingArtwork.set(tile, async (inView) => {
    if (inView === visible) return;
    visible = inView;
    const pass = ++generation;
    if (!inView) {
      image.removeAttribute('src');
      tile.classList.remove('has-cover');
      return;
    }
    const me = S.me;
    if (!me || !tile.isConnected) return;
    let cover = playlistCover(p);
    if (!cover && p.track_count !== 0) {
      let request = artworkRequests.get(p);
      if (!request) {
        request = (async () => {
          const full = await api(playlistPath(plKey(p)));
          let cover = playlistCover(full);
          if (!cover && Array.isArray(full.tracks)) {
            const refs = full.tracks.filter(t => t?.id).slice(0, 5).map(t => ({ id: t.id }));
            cover = playlistCover(full, await hydrate(refs));
          }
          if (cover) p.calculated_artwork_url = cover;
          return cover;
        })().catch(() => { artworkRequests.delete(p); return ''; });
        artworkRequests.set(p, request);
      }
      cover = await request;
    }
    if (cover && pass === generation && me === S.me && tile.isConnected) image.src = artUrl(cover, size);
  });
  observedArtwork.add(tile);
  artworkObserver.observe(tile);
  return tile;
}
function sidebarPlaylist(p) {
  const key = plKey(p);
  const b = h('button', { class: 'sb-item', title: p.title || p.short_title || 'Playlist', draggable: 'true', dataset: { key: 'pl:' + key }, onclick: () => go({ v: 'playlist', id: key }), oncontextmenu: (e) => playlistMenu(e, p) },
    libraryArtwork(p),
    h('div', { class: 'sb-meta' }, h('div', { class: 'sb-title', text: p.title || p.short_title || 'Playlist' }), h('div', { class: 'sb-sub' }, p.sharing === 'private' ? ic('lock') : null, `${p.is_album ? 'Album' : 'Playlist'} · ${(p.user && p.user.username) || 'SoundCloud'}`)));
  b.addEventListener('dragstart', (e) => { e.dataTransfer.setData(FOLDER_DND, String(key)); e.dataTransfer.effectAllowed = 'move'; document.body.classList.add('dragging-pl'); });
  return b;
}
function renderSidebar() {
  queueMicrotask(pruneArtworkObservers);
  const box = $('#sb-playlists');
  if (!S.playlists.length && !S.folders.length) { box.replaceChildren(h('div', { class: 'sb-group', style: 'text-transform:none;letter-spacing:0', text: 'No playlists yet' })); return; }
  const byKey = new Map(S.playlists.map((p) => [String(plKey(p)), p]));
  const filed = new Set();
  const nodes = [];
  for (const f of S.folders) {
    // folders remember playlists that aren't in the library right now (e.g. offline); they
    // simply aren't shown until they're back
    const pls = f.items.map((k) => byKey.get(k)).filter(Boolean);
    pls.forEach((p) => filed.add(String(plKey(p))));
    const row = h('button', { class: 'sb-item sb-folder' + (f.open ? ' open' : ''), dataset: { folder: f.id }, title: `${f.name} · ${f.open ? 'Close folder' : 'Open folder'}`,
      onclick: () => { f.open = !f.open; saveFolders(); renderSidebar(); },
      oncontextmenu: (e) => folderMenu(e, f) },
      h('div', { class: 'sb-art folder-art' }, ic('folder')),
      h('div', { class: 'sb-meta' }, h('div', { class: 'sb-title', text: f.name }), h('div', { class: 'sb-sub', text: `Folder · ${pls.length} playlist${pls.length === 1 ? '' : 's'}` })),
      h('span', { class: 'chev' }, ic('chevron')));
    setupFolderDrop(row, f.id);
    nodes.push(row);
    if (f.open) nodes.push(h('div', { class: 'sb-folder-kids' }, ...(pls.length ? pls.map(sidebarPlaylist) : [h('div', { class: 'sb-folder-empty', text: 'Drag playlists here, or right-click one → Move to folder' })])));
  }
  for (const p of S.playlists) if (!filed.has(String(plKey(p)))) nodes.push(sidebarPlaylist(p));
  box.replaceChildren(...nodes);
  paintNavActive();
}

// ---- Library folders (on this PC only; SoundCloud has no folders) ----------------------------
const FOLDER_DND = 'application/x-cloudwave-playlist';
const FOLDER_MAX = 50, FOLDER_ITEMS_MAX = 1000;
const PL_KEY_OK = /^(\d{1,15}|soundcloud:system-playlists:[A-Za-z0-9:._-]{1,200})$/;
// a drop re-renders the sidebar, which detaches the dragged row before its own dragend
// fires, so the "drop here" hint is cleared at the window level
for (const t of ['dragend', 'drop']) addEventListener(t, () => document.body.classList.remove('dragging-pl'), true);
function sanitizeFolders(v) {
  if (!Array.isArray(v)) return [];
  const seenIds = new Set(), seenItems = new Set(), out = [];
  for (const f of v.slice(0, FOLDER_MAX)) {
    if (!f || typeof f !== 'object' || typeof f.id !== 'string' || !/^[a-z0-9]{4,16}$/.test(f.id) || seenIds.has(f.id)) continue;
    seenIds.add(f.id);
    // a playlist lives in one folder at most
    const items = (Array.isArray(f.items) ? f.items : []).map(String).filter((k) => PL_KEY_OK.test(k) && !seenItems.has(k) && seenItems.add(k)).slice(0, FOLDER_ITEMS_MAX);
    out.push({ id: f.id, name: cleanThemeName(f.name) || 'Folder', open: f.open !== false, items });
  }
  return out;
}
S.folders = [];
const saveFolders = () => store.set(accountKey('cw.folders'), S.folders);
const folderOf = (key) => S.folders.find((f) => f.items.includes(String(key))) || null;
function moveToFolder(key, folderId) {
  key = String(key);
  if (!PL_KEY_OK.test(key)) return;
  for (const f of S.folders) f.items = f.items.filter((k) => k !== key);
  const f = folderId && S.folders.find((x) => x.id === folderId);
  if (f) { f.items.unshift(key); f.open = true; }
  saveFolders();
  renderSidebar();
}
function setupFolderDrop(el, folderId) {
  if (!el) return;
  el.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes(FOLDER_DND)) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; el.classList.add('drop-on'); } });
  el.addEventListener('dragleave', () => el.classList.remove('drop-on'));
  el.addEventListener('drop', (e) => {
    el.classList.remove('drop-on');
    const key = e.dataTransfer.getData(FOLDER_DND);
    if (!key) return;
    e.preventDefault();
    const was = folderOf(key);
    if ((was && was.id) === (folderId || undefined) || (!was && !folderId)) return;
    moveToFolder(key, folderId);
    const f = folderId && S.folders.find((x) => x.id === folderId);
    toast(f ? `Moved to “${f.name}”` : 'Removed from folder');
  });
}
function folderNameDialog(title, initial, okLabel) {
  return new Promise((res) => {
    let done = false;
    const name = h('input', { class: 'field wide', maxlength: '40', placeholder: 'Folder name', value: initial || '' });
    const finish = (v) => { if (!done) { done = true; res(v); } close(); };
    const ok = h('button', { class: 'btn primary', text: okLabel, onclick: () => finish(cleanThemeName(name.value) || null) });
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ok.click(); } });
    const close0 = openDialog(title, [name], [h('button', { class: 'btn', text: 'Cancel', onclick: () => finish(null) }), ok]);
    const close = () => { close0(); if (!done) { done = true; res(null); } };
    setTimeout(() => { name.focus(); name.select(); }, 0);
  });
}
async function createFolderDialog(withKey) {
  if (S.folders.length >= FOLDER_MAX) return toast(`You have ${FOLDER_MAX} folders already`, true);
  const name = await folderNameDialog('Create folder', 'New folder', 'Create');
  if (!name) return;
  const f = { id: newThemeId(), name, open: true, items: [] };
  S.folders.unshift(f);
  if (withKey != null) moveToFolder(withKey, f.id); else { saveFolders(); renderSidebar(); }
  toast(`Created “${name}”`);
}
function folderMenu(e, f) {
  e.stopPropagation();
  showMenu(e, [
    menuItem('edit', 'Rename', async () => {
      const name = await folderNameDialog('Rename folder', f.name, 'Rename');
      if (name) { f.name = name; saveFolders(); renderSidebar(); }
    }),
    menuItem('trash', 'Delete folder', async () => {
      const n = f.items.length;
      if (!(await confirmDialog('Delete folder?', `“${f.name}” will be removed. ${n ? `Its ${n} playlist${n === 1 ? '' : 's'} stay in your library; nothing` : 'Nothing'} changes on SoundCloud.`, 'Delete', true))) return;
      S.folders = S.folders.filter((x) => x.id !== f.id);
      saveFolders();
      renderSidebar();
    }),
  ]);
}
// The sidebar opens a fresh playlist by ID. Keep only the metadata it uses,
// not all the nested tracks or owner profiles from every library page.
function librarySummary(p) {
  if (!p) return null;
  const { id, urn, kind, user_id, title, short_title, is_album,
    track_count, sharing, permalink_url, last_modified, user } = p;
  return { id, urn, kind, user_id, title, short_title, is_album,
    artwork_url: p.artwork_url, calculated_artwork_url: playlistCover(p),
    track_count, sharing, permalink_url, last_modified,
    user: user && { id: user.id, username: user.username, avatar_url: user.avatar_url } };
}
let libraryRequest = 0;
let deletedPlaylists = new Set();
const unavailablePlaylists = new Set();
function playlistRemoved(id) {
  const key = String(id);
  return deletedPlaylists.has(key) || unavailablePlaylists.has(key);
}
function removePlaylistFromLibrary(id, deleted = false) {
  const key = String(id);
  if (deleted) {
    deletedPlaylists.add(key);
    store.set(accountKey('cw.deletedPlaylists'), [...deletedPlaylists]);
  } else {
    unavailablePlaylists.add(key);
  }
  S.playlists = S.playlists.filter(p => String(plKey(p)) !== key);
  S.savedPl.delete(Number(id));
  S.plPhoto.delete(Number(id));
  if (deleted) {
    for (const folder of S.folders) folder.items = folder.items.filter(item => item !== key);
    saveFolders();
  }
  renderSidebar();
  if (S.route.v === 'playlist' && String(S.route.id) === key) go({ v: 'home' }, false, false);
}
async function loadPlaylists() {
  const request = ++libraryRequest, me = S.me;
  if (!me) return;
  let items;
  try {
    items = await allPages('/me/library/all?limit=200', x => librarySummary(x.playlist || x.system_playlist),
      () => request === libraryRequest && me === S.me);
  } catch {
    try { items = await allPages(`/users/${me.id}/playlists_without_albums?limit=200`, librarySummary, () => request === libraryRequest && me === S.me); } catch { return; }
  }
  if (request !== libraryRequest || me !== S.me) return;
  const rated = ratingPlIds();
  // photos you gave your own playlists (the ★ ones show theirs instead of the generated tile)
  for (const p of items) if (p.id && p.kind !== 'system-playlist' && plOwner(p) === S.me.id) if (p.artwork_url) S.plPhoto.set(Number(p.id), p.artwork_url);
  const seen = new Set();
  S.playlists = items.filter((p) => { const k = plKey(p); if (!k || playlistRemoved(k) || seen.has(k) || rated.has(Number(p.id))) return false; seen.add(k); return true; });
  // anything in your library that you don't own is a playlist/album you saved
  S.savedPl = new Set(S.playlists.filter((p) => p.id && p.kind !== 'system-playlist' && plOwner(p) && plOwner(p) !== S.me.id).map((p) => Number(p.id)));
  renderSidebar();
  renderRatedSidebar();
}

// =============================================================================================
// Context menu
// =============================================================================================
function closeMenu() { const m = $('#ctxmenu'); m.hidden = true; m.replaceChildren(); }
const menuItem = (icon, label, fn) => h('button', { onclick: () => { closeMenu(); fn(); } }, ic(icon), label);
function showMenu(e, children) {
  e.preventDefault();
  const m = $('#ctxmenu');
  m.replaceChildren(...children.filter(Boolean));
  m.hidden = false;
  const zoom = num(S.set.scale, 0.75, 1.5, 1);
  m.style.maxHeight = (innerHeight / zoom - 16) + 'px';
  m.scrollTop = 0;
  const x = e.clientX / zoom, y = e.clientY / zoom;
  m.style.left = clamp(x, 8, innerWidth / zoom - m.offsetWidth - 8) + 'px';
  m.style.top = clamp(y, 8, innerHeight / zoom - m.offsetHeight - 8) + 'px';
}
function playlistMenu(e, p) {
  e.stopPropagation();
  const route = { v: 'playlist', id: plKey(p) };
  const canSave = p.id && p.kind !== 'system-playlist' && !isMine(p) && !isRatingPl(p);
  const saved = S.savedPl.has(Number(p.id));
  // folders only hold playlists that are in your library (the sidebar)
  const key = String(plKey(p)), inLib = S.playlists.some((x) => String(plKey(x)) === key), cur = folderOf(key);
  const folderItems = inLib ? [
    h('hr'),
    h('div', { class: 'ctx-label', text: cur ? `In folder “${cur.name}”` : 'Move to folder' }),
    ...S.folders.filter((f) => f !== cur).map((f) => menuItem('folder', f.name, () => { moveToFolder(key, f.id); toast(`Moved to “${f.name}”`); })),
    menuItem('plus', 'New folder…', () => createFolderDialog(key)),
    cur ? menuItem('x', 'Remove from folder', () => { moveToFolder(key, null); toast('Removed from folder'); }) : null,
  ] : [];
  showMenu(e, [
    menuItem('play', 'Play', () => go(route, true)),
    menuItem('queue', 'Open', () => go(route)),
    ...folderItems,
    canSave || isMine(p) ? h('hr') : null,
    canSave ? menuItem(saved ? 'saved' : 'save', saved ? 'Remove from your library' : 'Save to your library', () => toggleSavePlaylist(p)) : null,
    !repostBlock(p) ? menuItem('repost', isReposted(p) ? 'Remove repost' : 'Repost', () => toggleRepost(p)) : null,
    isMine(p) ? menuItem('camera', 'Edit photo…', () => editPlaylistPhoto(p)) : null,
    isMine(p) ? menuItem(p.sharing === 'private' ? 'globe' : 'lock', p.sharing === 'private' ? 'Make public…' : 'Make private', () => setPlaylistSharing(p, p.sharing !== 'private')) : null,
    p.user ? menuItem('user', 'Go to ' + (p.user.username || 'owner'), () => go({ v: 'user', id: p.user.id })) : null,
    p.permalink_url ? menuItem('ext', 'Open on SoundCloud', () => sendIpc('open:' + p.permalink_url)) : null,
    canCopyPlaylist(p) ? menuItem('copy', 'Copy playlist', () => copyPlaylist(p)) : null,
  ]);
}
// Right-click the playing song's cover (now-playing panel, player bar, immersive mode): save the
// full-size picture to Downloads, or copy it. SoundCloud's largest size comes first; covers that
// don't have it fall back to 500×500.
const coverSrc = (t) => (t && (t.artwork_url || (t.user && t.user.avatar_url))) || '';
const COVER_SIZES = ['original', 't500x500'];
function coverLinkItems(src) {
  let link;
  try {
    const url = new URL(artRaw(src, 't500x500'));
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.sndcdn.com')) return [];
    link = url.href;
  } catch { return []; }
  return [
    menuItem('link', 'Copy image link', () => navigator.clipboard.writeText(link).then(() => toast('Image link copied'), () => toast('Clipboard unavailable', true))),
    menuItem('ext', 'Open in browser', () => sendIpc('open:' + link)),
  ];
}
function coverMenu(e) {
  if (S.current) trackMenu(e, S.current, null, true);
}
function bindPlayerMenus() {
  for (const el of $$('.mini-wrap, #disc-wrap, .imm-wrap')) el.addEventListener('contextmenu', coverMenu);
  for (const el of $$('.pl-meta, .np-titles, .imm-meta, #np-info')) {
    el.addEventListener('contextmenu', (e) => { if (S.current) trackMenu(e, S.current); });
  }
}
async function saveCover(t) {
  const src = coverSrc(t), name = enc([tArtist(t), t.title].filter(Boolean).join(' - '));
  let why = 'save failed';
  for (const size of COVER_SIZES) {
    try {
      const r = await fetch(`/art-export?u=${enc(artRaw(src, size))}&name=${name}`, { method: 'POST' });
      const j = await r.json().catch(() => ({}));
      if (r.ok) { toast(`Saved “${j.file}” to your Downloads`); return; }
      why = j.error || why;
    } catch (e) { why = e.message || why; }
  }
  toast('Couldn’t save the picture: ' + why, true);
}
function copyCover(t) {
  // the clipboard is asked right away (while the click still counts) and given the picture
  // once it has been fetched and turned into a PNG, the only picture type it takes
  const png = (async () => {
    let blob = null;
    for (const size of COVER_SIZES) {
      const r = await fetch(artUrl(coverSrc(t), size)).catch(() => null);
      if (r && r.ok) { blob = await r.blob(); break; }
    }
    if (!blob) throw new Error('download failed');
    const bmp = await createImageBitmap(blob);
    try {
      const k = Math.min(1, 4096 / Math.max(bmp.width, bmp.height)); // a sane size for pasting
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(bmp.width * k)); cv.height = Math.max(1, Math.round(bmp.height * k));
      cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
      return await new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error('encode failed'))), 'image/png'));
    } finally { bmp.close(); }
  })();
  png.catch(() => {}); // a failure is reported once, below
  navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]).then(() => toast('Picture copied'), () => toast('Couldn’t copy the picture', true));
}
async function trackMenu(e, t, list, withCover = false) {
  // Stats only store IDs, and some shelves have partial track metadata.
  if (!t.permalink_url && Number.isSafeInteger(Number(t.id)) && Number(t.id) > 0) {
    const loading = h('div', { class: 'ctx-label', text: 'Loading song…' });
    showMenu(e, [loading]);
    const [full] = await hydrate([{ id: Number(t.id) }]);
    if (!loading.isConnected) return; // Closed or another song was selected.
    if (full) t = full;
    else if (!t.title) { closeMenu(); toast('Song unavailable', true); return; }
  }
  const item = menuItem;
  const liked = S.liked.has(t.id);
  const ownPl = list && list.ctx && list.ctx.ownPl;
  const navigate = (route) => {
    if (WR.el) WR.close();
    if (!$('#modal').hidden) closeModal();
    if (document.body.classList.contains('immersive')) toggleImmersive();
    go(route);
  };
  showMenu(e, [
    item('play', 'Play', () => playFrom([t], 0, { name: t.title })),
    item('play-next', 'Play next', () => playNext(t)),
    item('queue', 'Add to queue', () => addToQueue(t)),
    h('hr'),
    item('plus', 'Add to playlist…', () => addToPlaylistDialog([t])),
    ownPl ? item('trash', 'Remove from this playlist', () => removeFromPlaylist(ownPl, t)) : null,
    item(liked ? 'check' : 'plus-c', liked ? 'Remove from Liked Songs' : 'Save to Liked Songs', () => toggleLike(t)),
    !repostBlock(t) ? item('repost', isReposted(t) ? 'Remove repost' : 'Repost', () => toggleRepost(t)) : null,
    h('div', { class: 'ctx-stars' }, starsEl(() => ratingOf(t), (n) => { closeMenu(); rate(t, n); }, '', t.id)),
    h('hr'),
    item('station', 'Go to station', () => navigate({ v: 'station', id: Number(t.id) })),
    t.user ? item('user', 'Go to artist', () => navigate({ v: 'user', id: t.user.id })) : null,
    t.permalink_url ? item('ext', 'Open on SoundCloud', () => sendIpc('open:' + t.permalink_url)) : null,
    t.permalink_url ? item('link', 'Copy link', () => navigator.clipboard.writeText(t.permalink_url).then(() => toast('Link copied'), () => toast('Clipboard unavailable', true))) : null,
    ...(withCover && coverSrc(t) ? [
      h('hr'),
      item('download', 'Save image', () => saveCover(t)),
      item('copy', 'Copy image', () => copyCover(t)),
      ...coverLinkItems(coverSrc(t)),
    ] : []),
  ]);
}

// =============================================================================================
// Equalizer UI + squig.link import
// =============================================================================================
const GEQ_PRESETS = {
  'Flat': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'Bass Boost': [6, 6, 5.5, 4.5, 3, 1.5, 0.5, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'Bass Reducer': [-6, -6, -5, -4, -2.5, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'Treble Boost': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0.5, 1.5, 3, 4.5, 5.5, 6, 6],
  'V-Shape': [5, 5, 4, 3, 1.5, 0, -1.5, -2.5, -2.5, -1.5, 0, 1.5, 3, 4, 4.5, 4.5],
  'Vocal': [-2, -2, -1.5, -1, 0, 1, 2.5, 3.5, 3.5, 3, 2, 1, 0, -0.5, -1, -1.5],
  'Loudness': [5, 4.5, 3.5, 2, 1, 0, -0.5, -1, -1, -0.5, 0, 1, 2, 3, 3.5, 3.5],
  'Electronic': [5, 5, 4, 2.5, 1, 0, -1, -1, 0, 1, 1.5, 2, 3, 3.5, 3.5, 3],
  'Hip-Hop': [5.5, 5.5, 4.5, 3.5, 2, 0.5, -0.5, -1, -0.5, 0, 1, 1, 1.5, 1.5, 2, 2],
  'Rock': [4, 4, 3, 2, 0.5, -0.5, -1, -0.5, 0, 1, 2, 3, 3.5, 4, 4, 4],
  'Acoustic': [3, 3, 2.5, 2, 1, 0.5, 0, 0.5, 1, 1.5, 1.5, 2, 2.5, 2, 1.5, 1],
  'Late Night': [-3, -2, -1, 0, 0.5, 0.5, 1, 1, 1, 0.5, 0, -1, -2, -3, -4, -5],
};
const PEQ_PRESETS = {
  'Warm (parametric)': { preamp: -4, filters: [{ type: 'LS', f: 105, g: 4, q: 0.7 }, { type: 'PK', f: 3000, g: -1.5, q: 1.4 }, { type: 'HS', f: 10000, g: -2, q: 0.7 }] },
  'Harman-style bass shelf': { preamp: -6, filters: [{ type: 'LS', f: 105, g: 6, q: 0.7 }, { type: 'PK', f: 200, g: -1, q: 0.8 }] },
};

function parseEqText(txt) {
  const out = { preamp: 0, filters: [], graphic: null, warnings: [] };
  const typeMap = { PK: 'PK', PEQ: 'PK', MODAL: 'PK', LS: 'LS', LSC: 'LS', LSQ: 'LS', LSF: 'LS', HS: 'HS', HSC: 'HS', HSQ: 'HS', HSF: 'HS', LP: 'LP', LPQ: 'LP', HP: 'HP', HPQ: 'HP', NO: 'NO', BP: 'BP', AP: 'AP' };
  for (const raw of String(txt).split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith('#')) continue;
    let m;
    if ((m = /^preamp\s*:\s*([-+]?\d+(?:\.\d+)?)\s*db/i.exec(l))) { out.preamp = num(m[1], -30, 12, 0); continue; }
    if ((m = /^graphiceq\s*:\s*(.+)$/i.exec(l))) {
      out.graphic = m[1].split(';').map((p) => p.trim().split(/\s+/).map(Number)).filter((a) => a.length >= 2 && Number.isFinite(a[0]) && Number.isFinite(a[1]) && a[0] > 0);
      continue;
    }
    if ((m = /^filter\s*\d*\s*:\s*(on|off)\s+([a-z]+)(.*)$/i.exec(l))) {
      if (m[1].toLowerCase() === 'off') continue;
      const type = typeMap[m[2].toUpperCase()];
      if (!type) { out.warnings.push(`Skipped unsupported filter type ${m[2]}`); continue; }
      const rest = m[3];
      const fc = /fc\s*([\d.]+)\s*(k?)hz/i.exec(rest);
      if (!fc) { out.warnings.push('Skipped a filter without Fc'); continue; }
      const g = /gain\s*([-+]?[\d.]+)\s*db/i.exec(rest);
      const q = /\bq\s*([\d.]+)/i.exec(rest);
      const bw = /bw\s*oct\s*([\d.]+)/i.exec(rest);
      let qv = q ? Number(q[1]) : 0.707;
      if (!q && bw) { const n = Number(bw[1]), p = Math.pow(2, n); qv = Math.sqrt(p) / (p - 1); }
      out.filters.push(sanitizeFilter({ type, f: Number(fc[1]) * (fc[2] ? 1000 : 1), g: g ? Number(g[1]) : 0, q: qv }));
    }
  }
  if (out.filters.length > 16) { out.warnings.push(`Using the first 16 of ${out.filters.length} filters`); out.filters = out.filters.slice(0, 16); }
  return out;
}
function graphicFromPoints(pts) {
  pts = pts.slice().sort((a, b) => a[0] - b[0]);
  return GEQ_F.map((f) => {
    if (f <= pts[0][0]) return pts[0][1];
    if (f >= pts[pts.length - 1][0]) return pts[pts.length - 1][1];
    for (let i = 1; i < pts.length; i++) if (pts[i][0] >= f) {
      const [f0, g0] = pts[i - 1], [f1, g1] = pts[i];
      const t = Math.log(f / f0) / Math.log(f1 / f0);
      return Math.round(clamp(g0 + (g1 - g0) * t, -12, 12) * 10) / 10;
    }
    return 0;
  });
}
function applyImported(txt, name) {
  const r = parseEqText(txt);
  if (!r.filters.length && !r.graphic) { toast('No EQ filters found. Paste the Parametric EQ / GraphicEQ text exported from squig.link.', true); return false; }
  if (r.filters.length) Object.assign(S.eq, { mode: 'parametric', filters: r.filters, preamp: r.preamp, enabled: true, name: name || 'Imported (squig.link)' });
  else Object.assign(S.eq, { mode: 'graphic', gains: graphicFromPoints(r.graphic), preamp: r.preamp, enabled: true, name: name || 'Imported GraphicEQ' });
  eqChanged(true);
  r.warnings.forEach((w) => toast(w, true));
  toast(`Loaded ${r.filters.length ? r.filters.length + ' filters' : '16-band curve'} · preamp ${r.preamp} dB`);
  return true;
}
function exportEqText() {
  const lines = [`Preamp: ${S.eq.preamp.toFixed(1)} dB`];
  const stages = S.eq.mode === 'graphic' ? GEQ_F.map((f, i) => ({ on: true, type: 'PK', f, g: S.eq.gains[i], q: GEQ_Q })) : S.eq.filters;
  const name = { PK: 'PK', LS: 'LSC', HS: 'HSC', LP: 'LPQ', HP: 'HPQ', NO: 'NO', BP: 'BP', AP: 'AP' };
  stages.forEach((s, i) => lines.push(`Filter ${i + 1}: ${s.on ? 'ON' : 'OFF'} ${name[s.type]} Fc ${Math.round(s.f)} Hz Gain ${s.g.toFixed(1)} dB Q ${s.q.toFixed(3)}`));
  return lines.join('\n');
}
function curvePeak() {
  const fs = (FX.ctx && FX.ctx.sampleRate) || 48000, st = eqStages();
  let peak = -Infinity;
  const cs = st.map((s) => coeffs(s, fs));
  for (let i = 0; i <= 400; i++) { const f = 20 * Math.pow(1000, i / 400); let db = 0; for (const c of cs) db += magDb(c, f, fs); peak = Math.max(peak, db); }
  return peak;
}

const EQV = { open: false, canvas: null };
let eqCurveCache = null;
function drawCurve() {
  const cv = EQV.canvas;
  if (!EQV.open || !cv || !cv.isConnected) return;
  const dpr = devicePixelRatio || 1, W = Math.round(cv.clientWidth * dpr), H = Math.round(cv.clientHeight * dpr);
  if (!W || !H) return;
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const x = cv.getContext('2d'), fs = (FX.ctx && FX.ctx.sampleRate) || 48000;
  const fx = (f) => (Math.log10(f / 20) / 3) * W, R = 15, fy = (db) => H / 2 - (db / R) * (H / 2 - 10 * dpr);
  x.clearRect(0, 0, W, H);
  // live spectrum
  if (freq && FX.an && !audio.paused) {
    const binHz = fs / FX.an.fftSize;
    x.fillStyle = 'rgba(127,127,127,.13)';
    x.beginPath(); x.moveTo(0, H);
    for (let px = 0; px <= W; px += 3 * dpr) { const f = 20 * Math.pow(1000, px / W), b = Math.round(f / binHz); x.lineTo(px, H - (freq[b] || 0) / 255 * H * 0.9); }
    x.lineTo(W, H); x.fill();
  }
  // grid
  x.strokeStyle = 'rgba(127,127,127,.18)'; x.lineWidth = 1; x.fillStyle = 'rgba(127,127,127,.7)'; x.font = `${10 * dpr}px sans-serif`;
  for (const f of [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) { const px = fx(f); x.beginPath(); x.moveTo(px, 0); x.lineTo(px, H); x.stroke(); x.fillText(f >= 1000 ? f / 1000 + 'k' : String(f), px + 3 * dpr, H - 4 * dpr); }
  for (const db of [-12, -6, 0, 6, 12]) { const py = fy(db); x.strokeStyle = db === 0 ? 'rgba(127,127,127,.4)' : 'rgba(127,127,127,.18)'; x.beginPath(); x.moveTo(0, py); x.lineTo(W, py); x.stroke(); x.fillText((db > 0 ? '+' : '') + db, 4 * dpr, py - 3 * dpr); }
  // response (includes preamp)
  const stages = eqStages(), pre = S.eq.enabled ? S.eq.preamp : 0;
  const key = JSON.stringify([W, H, dpr, fs, pre, stages]);
  if (eqCurveCache?.key !== key) {
    const coefficients = stages.map(stage => coeffs(stage, fs));
    const points = [];
    for (let px = 0; px <= W; px += 2 * dpr) {
      const frequency = 20 * Math.pow(1000, px / W);
      let db = pre;
      for (const coefficient of coefficients) db += magDb(coefficient, frequency, fs);
      points.push([px, fy(clamp(db, -R * 1.1, R * 1.1))]);
    }
    eqCurveCache = { key, points };
  }
  const pts = eqCurveCache.points;
  const g = x.createLinearGradient(0, 0, W, 0); g.addColorStop(0, TC.a); g.addColorStop(1, TC.b);
  x.beginPath(); pts.forEach(([a, b], i) => (i ? x.lineTo(a, b) : x.moveTo(a, b)));
  x.lineTo(W, fy(0)); x.lineTo(0, fy(0)); x.closePath();
  x.globalAlpha = 0.18; x.fillStyle = g; x.fill(); x.globalAlpha = 1;
  x.beginPath(); pts.forEach(([a, b], i) => (i ? x.lineTo(a, b) : x.moveTo(a, b)));
  x.strokeStyle = g; x.lineWidth = 2.5 * dpr; x.stroke();
}
function vSlider(min, max, get, set, onChange) {
  const el = h('div', { class: 'vslider' }), lvl = h('div', { class: 'lvl' }), th = h('div', { class: 'thumb' }), zero = h('div', { class: 'zero' });
  el.append(h('div', { class: 'rail' }), zero, lvl, th);
  const pos = (v) => (1 - (v - min) / (max - min)) * 100, zp = pos(clamp(0, min, max));
  zero.style.top = zp + '%';
  el.paint = () => { const p = pos(get()); th.style.top = p + '%'; lvl.style.top = Math.min(p, zp) + '%'; lvl.style.height = Math.abs(p - zp) + '%'; el.onpaint && el.onpaint(get()); };
  const fromY = (y) => { const r = el.getBoundingClientRect(); return Math.round((max - clamp((y - r.top) / r.height, 0, 1) * (max - min)) * 2) / 2; };
  el.addEventListener('pointerdown', (e) => {
    el.setPointerCapture(e.pointerId); el.classList.add('drag');
    set(fromY(e.clientY)); el.paint(); onChange();
    const mv = (ev) => { set(fromY(ev.clientY)); el.paint(); onChange(); };
    const up = () => { el.classList.remove('drag'); el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); };
    el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up);
  });
  el.addEventListener('dblclick', () => { set(0); el.paint(); onChange(); });
  el.addEventListener('wheel', (e) => { e.preventDefault(); set(clamp(get() + (e.deltaY < 0 ? 0.5 : -0.5), min, max)); el.paint(); onChange(); }, { passive: false });
  el.paint();
  return el;
}
const fmtHz = (f) => (f >= 1000 ? (f / 1000).toFixed(f % 1000 ? 2 : 0).replace(/\.?0+$/, '') + 'k' : String(Math.round(f)));
const fmtDb = (v) => (v > 0 ? '+' : '') + v.toFixed(1);

function audioTab(body) {
  const e = S.eq;
  const sw = (on, fn) => { const s = h('button', { class: 'switch' + (on ? ' on' : ''), role: 'switch' }); s.onclick = () => { s.classList.toggle('on'); fn(s.classList.contains('on')); }; return s; };
  const presetSel = h('select', { class: 'field', title: 'Presets' });
  const fillPresets = () => {
    presetSel.replaceChildren(h('option', { value: '', text: e.name ? `Current: ${e.name}` : 'Presets…' }),
      h('optgroup', { label: '16-band' }, ...Object.keys(GEQ_PRESETS).map((k) => h('option', { value: 'g:' + k, text: k }))),
      h('optgroup', { label: 'Parametric' }, ...Object.keys(PEQ_PRESETS).map((k) => h('option', { value: 'p:' + k, text: k }))),
      Object.keys(S.presets).length ? h('optgroup', { label: 'Your presets' }, ...Object.keys(S.presets).map((k) => h('option', { value: 'u:' + k, text: k }))) : null);
  };
  fillPresets();
  presetSel.onchange = () => {
    const v = presetSel.value;
    if (v.startsWith('g:')) Object.assign(e, { mode: 'graphic', gains: GEQ_PRESETS[v.slice(2)].slice(), preamp: Math.min(0, -Math.max(...GEQ_PRESETS[v.slice(2)]) * 0.5), name: v.slice(2) });
    else if (v.startsWith('p:')) { const p = PEQ_PRESETS[v.slice(2)]; Object.assign(e, { mode: 'parametric', filters: p.filters.map(sanitizeFilter), preamp: p.preamp, name: v.slice(2) }); }
    else if (v.startsWith('u:')) Object.assign(e, sanitizeEq(S.presets[v.slice(2)]), { name: v.slice(2) });
    else return;
    eqChanged(true); renderBody();
  };
  const saveName = h('input', { class: 'field', placeholder: 'Preset name', maxlength: '40', style: 'width:150px' });
  const curve = h('canvas', { id: 'eq-curve' });
  EQV.canvas = curve;
  const bands = h('div');
  const renderBody = () => {
    fillPresets();
    $$('.seg button', body).forEach((b) => b.classList.toggle('on', b.dataset.m === e.mode));
    bands.replaceChildren();
    const pre = h('div', { class: 'band pre' });
    const preVal = h('div', { class: 'val' });
    const ps = vSlider(-20, 6, () => e.preamp, (v) => { e.preamp = v; }, () => eqChanged(false));
    ps.onpaint = (v) => { preVal.textContent = fmtDb(v); };
    ps.paint();
    pre.append(preVal, ps, h('div', { class: 'fq', text: 'PRE' }));
    if (e.mode === 'graphic') {
      const grid = h('div', { class: 'geq' }, pre);
      GEQ_F.forEach((f, i) => {
        const val = h('div', { class: 'val' });
        const s = vSlider(-12, 12, () => e.gains[i], (v) => { e.gains[i] = v; e.name = 'Custom'; }, () => eqChanged(false));
        s.onpaint = (v) => { val.textContent = fmtDb(v); };
        s.paint();
        grid.append(h('div', { class: 'band' }, val, s, h('div', { class: 'fq', text: fmtHz(f) })));
      });
      bands.append(grid);
    } else {
      const tbl = h('table', { class: 'peq' }, h('tr', null, ...['#', 'On', 'Type', 'Freq (Hz)', 'Gain (dB)', 'Q', ''].map((t) => h('th', { text: t }))));
      e.filters.forEach((f, i) => {
        const upd = () => { e.name = 'Custom'; eqChanged(true); };
        const inp = (k, min, max, step) => { const x = h('input', { class: 'field', type: 'number', min: String(min), max: String(max), step: String(step), value: String(f[k]) }); x.onchange = () => { f[k] = num(x.value, min, max, f[k]); x.value = String(f[k]); upd(); }; return x; };
        const type = h('select', { class: 'field' }, ...FTYPES.map((t) => h('option', { value: t, text: { PK: 'Peak', LS: 'Low shelf', HS: 'High shelf', LP: 'Low pass', HP: 'High pass', NO: 'Notch', BP: 'Band pass', AP: 'All pass' }[t], selected: t === f.type })));
        type.onchange = () => { f.type = type.value; upd(); };
        const on = h('input', { type: 'checkbox', checked: f.on });
        on.onchange = () => { f.on = on.checked; upd(); };
        tbl.append(h('tr', null, h('td', { text: String(i + 1) }), h('td', null, on), h('td', null, type), h('td', null, inp('f', 10, 22000, 1)), h('td', null, inp('g', -30, 30, 0.1)), h('td', null, inp('q', 0.05, 30, 0.01)), h('td', null, h('button', { class: 'round ghost sm', title: 'Remove', onclick: () => { e.filters.splice(i, 1); upd(); renderBody(); } }, ic('x')))));
      });
      bands.append(h('div', { style: 'display:flex;gap:18px;align-items:flex-start' }, pre, h('div', { style: 'flex:1' }, tbl,
        e.filters.length < 16 ? h('button', { class: 'btn small', style: 'margin-top:10px', onclick: () => { e.filters.push({ on: true, type: 'PK', f: 1000, g: 0, q: 1 }); eqChanged(true); renderBody(); } }, '+ Add filter') : h('div', { class: 'warn', text: '16 filters maximum' }))));
    }
    drawCurve();
  };
  const ta = h('textarea', { class: 'field', spellcheck: 'false', placeholder: 'Preamp: -6.2 dB\nFilter 1: ON LSC Fc 105 Hz Gain 5.5 dB Q 0.70\nFilter 2: ON PK Fc 180 Hz Gain -3.1 dB Q 0.90\n…\n\nor  GraphicEQ: 20 -2.1; 21 -2.0; …' });
  const fileIn = h('input', { type: 'file', accept: '.txt,text/plain', hidden: true });
  fileIn.onchange = async () => { const f = fileIn.files && fileIn.files[0]; if (!f) return; if (f.size > 512 * 1024) return toast('File too large', true); ta.value = await f.text(); if (applyImported(ta.value, f.name.replace(/\.txt$/i, '').slice(0, 40))) renderBody(); fileIn.value = ''; };

  const qSel = h('select', { class: 'field' }, ...Object.entries(QUALITY).map(([k, [label]]) => h('option', { value: k, text: label, selected: (S.set.quality || 'best') === k })));
  const qHelp = h('span', { text: QUALITY[S.set.quality || 'best'][1] });
  const nowQ = $('#pl-quality').textContent;
  qSel.onchange = () => {
    S.set.quality = QUALITY[qSel.value] ? qSel.value : 'best';
    qHelp.textContent = QUALITY[S.set.quality][1];
    saveSettings();
    // switch the current song over at the same position
    if (S.current && audio.getAttribute('src') !== null) loadTrack(S.current, !audio.paused, audio.currentTime || 0);
  };
  // Crossfade: 0 (off) to 12 seconds; Smart transitions only matters while it's on
  const xfVal = () => Math.round(num(S.set.xfade, 0, 12, 0));
  const xfText = (v) => (v ? v + ' s' : 'Off');
  const xf = h('input', { type: 'range', min: '0', max: '12', step: '1', value: String(xfVal()), class: 'range', 'aria-label': 'Crossfade length' });
  const xfLabel = h('span', { class: 'rlabel', text: xfText(xfVal()) });
  const smartRow = toggleRow('Smart transitions', 'Uses SoundCloud’s waveform of each song to start the fade where the music actually ends, so silent endings and intros don’t leave a gap.', 'xfSmart', () => xfDrop());
  smartRow.style.display = xfVal() ? '' : 'none';
  xf.oninput = () => {
    S.set.xfade = Math.round(num(xf.value, 0, 12, 0));
    xfLabel.textContent = xfText(S.set.xfade);
    smartRow.style.display = S.set.xfade ? '' : 'none';
    if (!S.set.xfade) xfDrop();
    saveSettings();
  };
  // Speed 0.5×–1.5× and reverb 0–100%, plus one-click presets
  const spText = (v) => Math.round(v * 100) / 100 + '×';
  const sp = h('input', { type: 'range', min: String(SPEED_MIN * 100), max: String(SPEED_MAX * 100), step: '5', value: String(Math.round(speedNow() * 100)), class: 'range', 'aria-label': 'Speed' });
  const spLabel = h('span', { class: 'rlabel', text: spText(speedNow()) });
  const rvText = (v) => (v > 0 ? Math.round(v * 100) + '%' : 'Off');
  const rv = h('input', { type: 'range', min: '0', max: '100', step: '5', value: String(Math.round(reverbNow() * 100)), class: 'range', 'aria-label': 'Reverb' });
  const rvLabel = h('span', { class: 'rlabel', text: rvText(reverbNow()) });
  const pitchRow = toggleRow('Keep pitch', 'Off: the pitch moves with the speed, like “slowed” and “sped up” edits. On: only the tempo changes.', 'keepPitch', applySpeed);
  sp.oninput = () => { S.set.speed = Math.round(num(sp.value, 50, 150, 100)) / 100; spLabel.textContent = spText(speedNow()); applySpeed(); saveSettings(); };
  rv.oninput = () => { S.set.reverb = Math.round(num(rv.value, 0, 100, 0)) / 100; rvLabel.textContent = rvText(reverbNow()); applyReverb(); saveSettings(); };
  const fxPresets = h('div', { class: 'eq-top' }, ...FX_PRESETS.map(([name, speed, keep, reverb]) => h('button', { class: 'btn small', onclick: () => {
    Object.assign(S.set, { speed, keepPitch: keep, reverb });
    sp.value = String(Math.round(speed * 100)); spLabel.textContent = spText(speed);
    rv.value = String(Math.round(reverb * 100)); rvLabel.textContent = rvText(reverb);
    $('.switch', pitchRow).classList.toggle('on', keep);
    applySpeed(); applyReverb(); saveSettings();
  } }, name)));
  body.append(
    h('h3', { text: 'Audio quality' }),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Stream quality' }), qHelp), qSel),
    h('p', { class: 'help', text: (nowQ ? `Now playing: ${nowQ}. ` : '') + 'SoundCloud only offers the 256 kbps stream to Go+ subscribers; without Go+, Best available plays the best stream you get.' }),
    h('h3', { text: 'Playback' }),
    toggleRow('Autoplay', 'When your queue or playlist ends, keep playing similar songs, like SoundCloud’s autoplay station. Repeat all still loops instead.', 'autoplay', () => { if (S.set.autoplay) autoplayPrefetch(); else autoplayDrop(); }),
    toggleRow('Shuffle favors your ratings', 'With shuffle on, songs you rated higher come up sooner and 1–2★ songs later. Unrated songs count like 3★. Every song still plays.', 'rateShuffle', () => { if (S.set.shuffle) setShuffle(true); }),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Crossfade' }), h('span', { text: 'Blend each song into the next: the next one fades in while this one fades out. When it\'s off, the next song starts the instant this one ends, with no gap. Skipping a song or picking one yourself always switches straight away.' })), h('div', { class: 'cpair' }, xf, xfLabel)),
    smartRow,
    toggleRow('Volume leveling', 'Evens out how loud songs are, so a quiet upload and a loud one play at about the same volume. Each song is measured as it plays and remembered for next time. Uses the clipping protection below.', 'level', lvlApply),
    h('h3', { text: 'Speed and reverb' }),
    fxPresets,
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Speed' }), h('span', { text: 'Play songs slower or faster, from 0.5× to 1.5×.' })), h('div', { class: 'cpair' }, sp, spLabel)),
    pitchRow,
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Reverb' }), h('span', { text: 'Adds a room around the music. Try about 40% with 0.85× for the classic slowed + reverb sound.' })), h('div', { class: 'cpair' }, rv, rvLabel)),
    h('h3', { text: 'Equalizer' }),
    h('p', { class: 'help', text: '16-band graphic EQ or up to 16 parametric filters, processed in real time. Double-click a slider to reset it; scroll to nudge by 0.5 dB.' }),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Enable equalizer' }), h('span', { text: 'Bypass to hear the original stream.' })), sw(e.enabled, (v) => { e.enabled = v; eqChanged(true); })),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Clipping protection' }), h('span', { text: 'Transparent brick-wall limiter after the EQ so boosts never distort.' })), sw(e.limiter, (v) => { e.limiter = v; eqChanged(true); })),
    h('div', { class: 'eq-top' },
      h('div', { class: 'seg' }, ...[['graphic', '16-band'], ['parametric', 'Parametric']].map(([m, l]) => h('button', { dataset: { m }, text: l, onclick: () => { e.mode = m; eqChanged(true); renderBody(); } }))),
      presetSel,
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn small', title: 'Set pre-amp so the curve never exceeds 0 dB', onclick: () => { e.preamp = Math.round(Math.min(0, -curvePeak()) * 10) / 10; eqChanged(false); renderBody(); } }, 'Auto pre-amp'),
      h('button', { class: 'btn small', onclick: () => { Object.assign(e, defaultEq(), { enabled: e.enabled, limiter: e.limiter, mode: e.mode }); eqChanged(true); renderBody(); } }, 'Reset')),
    curve,
    bands,
    h('div', { class: 'eq-top' }, saveName, h('button', { class: 'btn small', onclick: () => {
      const n = saveName.value.trim().replace(/[^\w ()+\-.]/g, '').slice(0, 40);
      if (!n) return toast('Give the preset a name', true);
      S.presets[n] = JSON.parse(JSON.stringify(Object.assign({}, e, { name: n })));
      store.set('cw.presets', S.presets);
      e.name = n; saveName.value = ''; fillPresets(); saveSettings(); toast(`Saved preset “${n}”`);
    } }, 'Save preset'),
    Object.keys(S.presets).length ? h('button', { class: 'btn small danger', onclick: () => { const v = presetSel.value; if (!v.startsWith('u:')) return toast('Pick one of your presets in the dropdown first', true); delete S.presets[v.slice(2)]; store.set('cw.presets', S.presets); fillPresets(); toast('Preset deleted'); } }, 'Delete preset') : null),
    h('h4', { text: 'Import from squig.link' }),
    h('p', { class: 'help', text: 'On squig.link pick your headphones and a target, open the Equalizer panel, then copy or download the "Parametric EQ" export (Equalizer APO / AutoEQ format). GraphicEQ / Wavelet exports work too.' }),
    h('div', { class: 'eq-top' },
      h('button', { class: 'btn small', onclick: () => sendIpc('open:https://squig.link/') }, ic('ext'), 'Open squig.link'),
      h('button', { class: 'btn small', onclick: () => fileIn.click() }, ic('upload'), 'Load .txt file'),
      fileIn,
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn small', onclick: () => navigator.clipboard.writeText(exportEqText()).then(() => toast('EQ copied (Equalizer APO format)'), () => toast('Clipboard unavailable', true)) }, 'Copy current EQ')),
    ta,
    h('div', { class: 'eq-top' }, h('button', { class: 'btn primary', onclick: () => { if (applyImported(ta.value)) renderBody(); } }, 'Apply imported EQ')),
  );
  renderBody();
  EQV.open = true;
  requestAnimationFrame(drawCurve);
}

// =============================================================================================
// Settings modal
// =============================================================================================
function openSettings(tab = 'appearance') {
  const modal = $('#modal');
  const body = h('div', { class: 'dlg-body' });
  const tabs = [['appearance', 'Appearance', 'sparkle'], ['audio', 'Audio & EQ', 'eq'], ['account', 'Account', 'user'], ['discord', 'Discord status', 'users'], ['keys', 'Shortcuts', 'more'], ['about', 'About & privacy', 'lock']];
  const nav = h('div', { class: 'dlg-nav' }, h('h2', { text: 'Settings' }));
  const show = (id) => {
    EQV.open = false;
    endThemePreview();
    $$('button', nav).forEach((b) => b.classList.toggle('on', b.dataset.t === id));
    body.replaceChildren(h('button', { class: 'round ghost dlg-close', title: 'Close (Esc)', onclick: closeModal }, ic('x')));
    ({ appearance: appearanceTab, audio: audioTab, account: accountTab, discord: discordTab, keys: keysTab, about: aboutTab }[id])(body);
  };
  tabs.forEach(([id, label, icon]) => nav.append(h('button', { dataset: { t: id }, onclick: () => show(id) }, ic(icon), label)));
  modal.replaceChildren(h('div', { class: 'dialog', onclick: (e) => e.stopPropagation() }, nav, body));
  modal.hidden = false;
  modal.onclick = closeModal;
  show(tab);
}
function closeModal() { EQV.open = false; endThemePreview(); $('#modal').hidden = true; $('#modal').replaceChildren(); }
function toggleRow(label, sub, key, after) {
  const s = h('button', { class: 'switch' + (S.set[key] ? ' on' : ''), role: 'switch' });
  s.onclick = () => { S.set[key] = !S.set[key]; s.classList.toggle('on', S.set[key]); saveSettings(); applyAppearance(); after && after(); };
  return h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: label }), h('span', { text: sub })), s);
}
function appearanceTab(body) {
  const cards = h('div', { class: 'themes' }, ...THEMES.map((t) => h('button', { class: 'theme-card' + (S.set.theme === t.id ? ' on' : ''), onclick: (ev) => { S.set.theme = t.id; saveSettings(); applyAppearance(); $$('.theme-card', body).forEach((c) => c.classList.remove('on')); ev.currentTarget.classList.add('on'); } },
    h('div', { class: 'sw' }, ...t.sw.map((c) => { const i = h('i'); i.style.background = c; return i; })), h('b', { text: t.name }), h('span', { text: t.sub }))));
  const preview = h('div', { class: 'font-preview', text: 'The quick brown fox · 運命のふりをして · 0123456789' });
  const sel = h('select', { class: 'field' }, ...FONTS.map((f) => h('option', { value: f, text: f, selected: S.set.font === f })), h('option', { value: '__custom__', text: 'Custom font file…', selected: S.set.font === '__custom__' }), h('option', { value: '__other__', text: 'Other installed font…', selected: !FONTS.includes(S.set.font) && S.set.font !== '__custom__' }));
  const other = h('input', { class: 'field', placeholder: 'Installed font family name', maxlength: '60', value: !FONTS.includes(S.set.font) && S.set.font !== '__custom__' ? S.set.font : '' });
  other.hidden = sel.value !== '__other__';
  const fileIn = h('input', { type: 'file', accept: '.ttf,.otf,.woff,.woff2', hidden: true });
  const upBtn = h('button', { class: 'btn small', onclick: () => fileIn.click() }, ic('upload'), 'Upload font');
  upBtn.hidden = sel.value !== '__custom__';
  sel.onchange = () => {
    other.hidden = sel.value !== '__other__';
    upBtn.hidden = sel.value !== '__custom__';
    if (sel.value === '__custom__') { if (customFontLoaded) { S.set.font = '__custom__'; saveSettings(); applyAppearance(); } else fileIn.click(); }
    else if (sel.value !== '__other__') { S.set.font = sel.value; saveSettings(); applyAppearance(); }
  };
  other.oninput = debounce(() => { const v = other.value.replace(/[^\w \-]/g, '').trim(); if (v) { S.set.font = v; saveSettings(); applyAppearance(); } }, 300);
  fileIn.onchange = async () => {
    const f = fileIn.files && fileIn.files[0];
    if (!f) return;
    if (f.size > 16 * 1024 * 1024) return toast('Font too large (16 MB max)', true);
    try {
      const buf = await f.arrayBuffer();
      const r = await fetch('/font', { method: 'POST', body: buf });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'upload failed');
      const ff = new FontFace('CloudwaveCustom', buf);
      await ff.load();
      document.fonts.add(ff);
      customFontLoaded = true;
      S.set.font = '__custom__';
      saveSettings(); applyAppearance();
      toast(`Font “${f.name}” installed`);
    } catch (e) { toast('Font failed: ' + e.message, true); }
    fileIn.value = '';
  };
  const scale = h('select', { class: 'field' }, ...[0.85, 0.9, 1, 1.1, 1.25].map((v) => h('option', { value: String(v), text: Math.round(v * 100) + '%', selected: Number(S.set.scale) === v })));
  scale.onchange = () => { S.set.scale = Number(scale.value); saveSettings(); applyAppearance(); };
  const seeVal = () => Math.round(num(S.set.see, 0, 90, 0));
  const see = h('input', { type: 'range', min: '0', max: '90', step: '5', value: String(seeVal()), class: 'range' });
  const seeLabel = h('span', { class: 'rlabel', text: seeVal() + '%' });
  see.oninput = () => { S.set.see = Math.round(num(see.value, 0, 90, 0)); seeLabel.textContent = S.set.see + '%'; applyAppearance(); saveSettings(); };
  const fpsSel = h('select', { class: 'field' }, ...[24, 30, 60].map((v) => h('option', { value: String(v), text: v + ' fps', selected: Number(S.set.vizFps) === v })));
  fpsSel.onchange = () => { S.set.vizFps = Number(fpsSel.value); saveSettings(); };
  // album art style: Legacy = a vinyl record (grooves, centre hole), New = just the cover (both
  // round), Square = the original square picture. A square one never spins, so the Spinning cover
  // switch is hidden while it's picked.
  const artNow = () => (S.set.art === 'cover' || S.set.art === 'square' ? S.set.art : 'disc');
  const spinRow = toggleRow('Spinning cover', 'Album art spins like a record while playing.', 'spin');
  spinRow.hidden = artNow() === 'square';
  const artSeg = h('div', { class: 'seg' }, ...[['disc', 'Legacy'], ['cover', 'New'], ['square', 'Original square']].map(([v, label]) => h('button', {
    text: label, class: artNow() === v ? 'on' : '',
    onclick: (ev) => {
      S.set.art = v; saveSettings(); applyAppearance();
      $$('button', artSeg).forEach((b) => b.classList.toggle('on', b === ev.currentTarget));
      spinRow.hidden = v === 'square';
      wakeViz(); // redraw the visualizer ring in the new shape
    },
  })));
  const cmLiveRow = toggleRow('Pop up while playing', 'Show comments above the progress bar as the song reaches them. Off: they only appear when you hover their avatars.', 'cmLive', () => { if (!S.set.cmLive) hideCmPop(); });
  cmLiveRow.classList.add('sub-row');
  cmLiveRow.hidden = !S.set.comments;
  body.append(
    h('h3', { text: 'Appearance' }),
    h('p', { class: 'help', text: 'Themes apply instantly. Catppuccin palettes follow the official spec.' }),
    h('h4', { text: 'Theme' }), cards,
    ...customThemeNodes(body),
    h('h4', { text: 'Font' }),
    h('div', { class: 'eq-top' }, sel, other, upBtn, fileIn), preview,
    h('h4', { text: 'Interface' }),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'UI scale' }), h('span', { text: 'Zoom the whole interface.' })), scale),
    toggleRow('Glass panels', 'Frosted, translucent panels over the ambient background.', 'glass'),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Transparency' }), h('span', { text: 'Makes the theme’s panels see-through so the ambient colour shows behind them. 0% is the theme as designed. Themes with a background picture use their own Panels slider.' })), h('div', { class: 'cpair' }, see, seeLabel)),
    toggleRow('Adaptive colours', 'Tint the background with the current cover art.', 'adaptive'),
    h('div', { class: 'row seg-row' }, h('div', { class: 'lbl' }, h('b', { text: 'Album art' }), h('span', { text: 'Legacy shows the cover as a vinyl record, with grooves and a hole in the middle. New shows just the cover art. Original square shows the full cover without spinning. Right-click a cover for image options.' })), artSeg),
    spinRow,
    toggleRow('Audio visualizer', 'Spectrum ring around the cover, bar meter and bass glow.', 'viz', wakeViz),
    toggleRow('Background motion', 'Slowly drifting ambient colour blobs.', 'motion'),
    toggleRow('Blinking stars', 'Rating stars flash like a wanted level when you hover or rate. Off: they just light up.', 'starBlink'),
    toggleRow('Timed comments', 'Show SoundCloud comments as small avatars under the progress bar. Hover one to read it.', 'comments', () => { loadComments(S.current); cmLiveRow.hidden = !S.set.comments; }),
    cmLiveRow,
    h('h4', { text: 'Performance' }),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Visualizer frame rate' }), h('span', { text: '30 fps uses about half the CPU of 60 fps and looks nearly identical.' })), fpsSel),
    toggleRow('Eco mode in background', 'Pause the visualizer, spinning cover and animations while Cloudwave isn’t the focused window. Music keeps playing.', 'ecoBg', wakeViz),
    toggleRow('Usage Overlay', 'A small bar at the bottom with Cloudwave’s CPU and memory use and the visualizer’s frame rate, updated every second. For testing. Memory counts Cloudwave and every WebView2 process it runs, so it reads higher than Task Manager’s Cloudwave row, which lists some of them elsewhere. FPS says idle while the visualizer rests (paused, or in the background with Eco mode).', 'usage', applyUsage),
    h('h4', { text: 'Window' }),
    toggleRow('Keep playing in the tray when closed', 'Closing the window hides Cloudwave next to the clock and the music keeps playing. Click the icon to bring it back, or right-click it for a mini player with Exit.', 'tray', sendTray),
    toggleRow('Start with Windows', 'Opens Cloudwave minimized when you sign in to Windows. You can also turn it off in Task Manager → Startup apps.', 'autostart', sendAutostart),
  );
}
function rerenderAppearance(body) {
  if (!body.isConnected) return;
  const close = body.querySelector('.dlg-close');
  body.replaceChildren(...(close ? [close] : []));
  appearanceTab(body);
}
function swatch(colors) { return h('div', { class: 'sw' }, ...colors.map((c) => { const i = h('i'); i.style.background = c; return i; })); }
function customThemeNodes(body) {
  const list = h('div', { class: 'themes' });
  for (const t of S.customThemes) {
    const id = 'custom:' + t.id;
    const thumb = t.img ? h('div', { class: 'tc-img' }) : null;
    if (thumb) thumb.style.backgroundImage = `url("${themeImgUrl(t, 'thumb')}")`;
    const card = h('div', { class: 'theme-card custom' + (t.img ? ' has-img' : '') + (S.set.theme === id ? ' on' : ''), role: 'button', tabindex: '0', title: 'Use this theme' },
      thumb, swatch([t.c.bg, t.c.surface, t.c.accent, t.c.accent2]),
      h('b', { text: t.n }), h('span', { text: 'Your theme' + (t.m === 'light' ? ' · light' : '') + (t.img ? ' · picture' : '') }),
      h('div', { class: 'tc-tools' },
        h('button', { title: 'Edit', onclick: (e) => { e.stopPropagation(); themeEditor(body, t); } }, ic('edit')),
        h('button', { title: 'Share (copy code)', onclick: (e) => { e.stopPropagation(); shareTheme(t); } }, ic('copy')),
        h('button', { title: 'Delete', onclick: async (e) => {
          e.stopPropagation();
          if (!(await confirmDialog('Delete theme?', `“${t.n}” will be removed from this PC. Anyone you shared it with keeps their copy.`, 'Delete', true))) return;
          S.customThemes = S.customThemes.filter((x) => x.id !== t.id);
          saveCustomThemes();
          if (t.img) deleteThemeImg(t.id);
          if (S.set.theme === id) { S.set.theme = 'midnight'; saveSettings(); applyAppearance(); }
          rerenderAppearance(body);
        } }, ic('trash'))));
    const pick = () => { S.set.theme = id; saveSettings(); applyAppearance(); $$('.theme-card', body).forEach((c) => c.classList.remove('on')); card.classList.add('on'); };
    card.addEventListener('click', pick);
    card.addEventListener('keydown', (e) => { if (e.target === card && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); pick(); } });
    list.append(card);
  }
  return [
    h('h4', { text: 'Your themes' }),
    h('p', { class: 'help', text: 'Design your own colour scheme and share it with a code anyone can paste into Cloudwave.' }),
    h('div', { class: 'eq-top' },
      h('button', { class: 'btn primary small', onclick: () => themeEditor(body, null) }, ic('palette'), 'Create theme'),
      h('button', { class: 'btn small', onclick: () => importThemeDialog(body) }, ic('upload'), 'Import theme')),
  ].concat(S.customThemes.length ? [list, bgFitRow()] : []);
}
// How the in-use theme's picture is sized. Shown only while a custom theme with a picture is in
// use (paintFitRows keeps it in step when the theme changes).
function bgFitRow() {
  const opts = [['fill', 'Fill'], ['stretch', 'Stretch'], ['original', 'Original size']];
  const seg = h('div', { class: 'seg' }, ...opts.map(([v, label]) => h('button', { text: label, dataset: { fit: v }, onclick: () => {
    const t = activePicTheme();
    if (!t || t.fit === v) return;
    t.fit = v;
    saveCustomThemes();
    applyAppearance();
  } })));
  const row = h('div', { class: 'row bgfit-row' },
    h('div', { class: 'lbl' }, h('b', { text: 'Background picture' }), h('span', { text: 'Fill covers the whole window and keeps the picture’s shape, so its edges may be cut off. Stretch shows the whole picture, stretched to the window’s shape, like Windows’ Stretch. Original size shows it pixel for pixel, centred, never scaled.' })),
    seg);
  const t = activePicTheme();
  row.hidden = !t;
  if (t) $$('button', seg).forEach((b) => b.classList.toggle('on', b.dataset.fit === t.fit));
  return row;
}
// imgBlob: an unsaved picture from the editor; otherwise a saved theme's picture is read back.
function shareTheme(t, imgBlob) {
  const code = themeCode(t);
  const ta = h('textarea', { class: 'field code', readonly: true, rows: '4', spellcheck: 'false' });
  ta.value = code;
  const copy = h('button', { class: 'btn primary' }, ic('copy'), 'Copy code');
  copy.onclick = () => navigator.clipboard.writeText(code).then(() => toast('Theme code copied — send it to a friend'), () => { ta.focus(); ta.select(); toast('Press Ctrl+C to copy', true); });
  const file = h('button', { class: 'btn' }, ic('download'), t.img ? 'Save file with picture' : 'Save as file');
  file.onclick = async () => {
    file.disabled = true;
    try {
      const out = { cloudwaveTheme: { v: 1, n: t.n, m: t.m, r: t.r, c: t.c, a: t.a, dim: t.dim, blur: t.blur, pan: t.pan, fit: t.fit } };
      if (t.img) {
        let b = imgBlob;
        if (!b) { const r = await fetch(themeImgUrl(t)); if (!r.ok) throw new Error('picture not found'); b = await r.blob(); }
        out.image = await blobToDataUrl(b);
      }
      const r = await fetch('/theme-export?name=' + encodeURIComponent(t.n), { method: 'POST', body: JSON.stringify(out) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'save failed');
      toast(`Saved “${j.file}” to your Downloads`);
    } catch (e) { toast('Couldn’t save the theme file: ' + e.message, true); }
    file.disabled = false;
  };
  const close = openDialog(`Share “${t.n}”`, [
    h('p', { class: 'help', text: 'Send this code to anyone. In Cloudwave they open Settings → Appearance → Import theme and paste it.' }),
    swatch([t.c.bg, t.c.surface, t.c.text, t.c.accent, t.c.accent2, t.c.star]), ta,
    t.img ? h('p', { class: 'help', text: 'The code has the colours only. To share the background picture too, save a theme file and send that instead.' }) : null,
  ], [h('button', { class: 'btn', text: 'Done', onclick: () => close() }), file, copy]);
  setTimeout(() => { ta.focus(); ta.select(); }, 0);
}
function importThemeDialog(body) {
  const ta = h('textarea', { class: 'field code', rows: '4', placeholder: 'Paste a cloudwave-theme:… code here', spellcheck: 'false', maxlength: '8000' });
  const fileIn = h('input', { type: 'file', accept: '.cwtheme,.json,.txt', hidden: true });
  const msg = h('p', { class: 'help err' });
  const ok = h('button', { class: 'btn primary' }, ic('check'), 'Import');
  const close = openDialog('Import theme', [ta, msg, h('button', { class: 'btn small', onclick: () => fileIn.click() }, ic('upload'), 'Load from file…'), fileIn],
    [h('button', { class: 'btn', text: 'Cancel', onclick: () => close() }), ok]);
  const doImport = async (txt) => {
    const parsed = parseThemeFile(txt);
    if (!parsed) { msg.textContent = 'That doesn’t look like a valid Cloudwave theme.'; return; }
    if (S.customThemes.length >= 60) { msg.textContent = 'You have 60 themes already — delete one first.'; return; }
    const t = parsed.t;
    let name = t.n, k = 2;
    while (S.customThemes.some((x) => x.n === name)) name = `${t.n.slice(0, 34)} (${k++})`;
    t.n = name;
    t.id = newThemeId();
    t.img = 0;
    if (parsed.image) {
      // decoded and re-encoded exactly like a picture you choose yourself
      ok.disabled = true;
      msg.textContent = '';
      try { await uploadThemeImg(t.id, await reencodeImage(parsed.image)); t.img = Date.now(); } catch (e) { ok.disabled = false; msg.textContent = 'The theme’s picture couldn’t be imported: ' + e.message; return; }
      ok.disabled = false;
    }
    S.customThemes.push(t);
    saveCustomThemes();
    S.set.theme = 'custom:' + t.id;
    saveSettings();
    applyAppearance();
    close();
    toast(`Imported “${t.n}”`);
    rerenderAppearance(body);
  };
  ok.onclick = () => doImport(ta.value);
  fileIn.onchange = async () => {
    const f = fileIn.files && fileIn.files[0];
    fileIn.value = '';
    if (!f) return;
    if (f.size > 16 * 1024 * 1024) { msg.textContent = 'That file is too large to be a theme.'; return; }
    doImport(await f.text());
  };
  setTimeout(() => ta.focus(), 0);
}
// ---- Colour picker -------------------------------------------------------------------------
// The system dialog behind <input type=color> never opens inside WebView2, so the theme editor has
// its own: a saturation/brightness square, hue and opacity sliders, hex entry, the theme's other
// colours, recent picks, a few ideas and (where the engine has one) an eyedropper.
const CP_RECENT = 'cw.recentColours', CP_RECENT_MAX = 12;
const CP_IDEAS = ['#ff4d6d', '#ff8a3d', '#ffd23f', '#3ddc97', '#00c2ff', '#4d7cff', '#9b5cff', '#ff5cc8', '#ffffff', '#a3a8b4', '#2a2d36', '#0b0b10'];
function rgbHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), d = mx - Math.min(r, g, b);
  let hu = 0;
  if (d) hu = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(hu * 60 + 360) % 360, mx ? d / mx : 0, mx];
}
function hsvRgb(hu, s, v) {
  const f = (n) => { const k = (n + hu / 60) % 6; return (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255; };
  return [f(5), f(3), f(1)];
}
const cpRecent = () => { const r = store.get(CP_RECENT, []); return Array.isArray(r) ? r.filter(hexOk).slice(0, CP_RECENT_MAX) : []; };
let CP = null; // the open picker: { anchor, close }
// o: { title, value: '#rrggbb', alpha: 0–100 or null (no opacity), minAlpha, swatches: [[label, hex]], onInput(hex, alpha) }
function colourPicker(anchor, o) {
  if (CP) { const same = CP.anchor === anchor; CP.close(); if (same) return; }
  const minA = o.minAlpha || 0, hasA = o.alpha != null;
  const orig = { c: o.value, a: o.alpha };
  let [hu, s, v] = rgbHsv(...hexRgb(o.value)), a = hasA ? o.alpha : 100;
  const cur = () => rgbHex(hsvRgb(hu, s, v));
  // greys have no hue of their own: keep the one you were on so the hue slider doesn't jump
  const fromHex = (x) => { const [nh, ns, nv] = rgbHsv(...hexRgb(x)); hu = ns && nv ? nh : hu; s = ns; v = nv; };

  const thumb = h('i', { class: 'cp-thumb' });
  const sv = h('div', { class: 'cp-sv', tabindex: '0', role: 'slider', 'aria-label': 'Saturation and brightness' }, thumb);
  const hueKnob = h('i', { class: 'cp-knob' });
  const hue = h('div', { class: 'cp-track cp-hue', tabindex: '0', role: 'slider', 'aria-label': 'Hue', 'aria-valuemin': '0', 'aria-valuemax': '360' }, hueKnob);
  const aKnob = h('i', { class: 'cp-knob' });
  const alpha = hasA ? h('div', { class: 'cp-track cp-alpha', tabindex: '0', role: 'slider', 'aria-label': 'Opacity', 'aria-valuemin': String(minA), 'aria-valuemax': '100' },
    minA ? h('b', { class: 'cp-floor', title: `At least ${minA}% so it stays readable` }) : null, aKnob) : null;
  if (alpha && minA) alpha.querySelector('.cp-floor').style.width = minA + '%';
  const was = h('button', { class: 'cp-was', title: 'Back to the colour you started with' });
  const now = h('span', { class: 'cp-now' });
  was.style.setProperty('--w', orig.c);
  was.style.setProperty('--wa', String(hasA ? orig.a / 100 : 1));
  const hexIn = h('input', { class: 'field cp-hex', maxlength: '7', spellcheck: 'false', 'aria-label': 'Hex colour' });
  const aOut = hasA ? h('span', { class: 'cp-aout' }) : null;
  const dropper = 'EyeDropper' in window ? h('button', { class: 'round ghost cp-drop', title: 'Pick a colour from the screen' }, ic('pipette')) : null;
  const sws = [];
  const swatch = (c, label) => { const b = h('button', { class: 'cp-sw', title: label ? `${label} · ${c}` : c, style: '--c:' + c, dataset: { c } }); b.onclick = () => setHex(c); sws.push(b); return b; };
  const section = (label, list) => list.length ? h('div', { class: 'cp-sec' }, h('span', { class: 'cp-lbl', text: label }), h('div', { class: 'cp-sws' }, ...list)) : null;
  const seen = new Set([o.value]);
  const themeSw = (o.swatches || []).filter(([, c]) => hexOk(c) && !seen.has(c) && seen.add(c)).map(([l, c]) => swatch(c, l));
  const recentSw = cpRecent().map((c) => swatch(c, 'Recent'));
  const ideaSw = CP_IDEAS.map((c) => swatch(c));
  const el = h('div', { class: 'cp' + (hasA ? '' : ' no-alpha'), role: 'dialog', 'aria-label': (o.title || 'Colour') + ' colour' },
    h('div', { class: 'cp-head' }, h('b', { text: o.title || 'Colour' }), dropper, h('button', { class: 'round ghost', title: 'Done (Enter)', onclick: () => close() }, ic('check'))),
    sv,
    h('div', { class: 'cp-bars' }, hue, alpha),
    h('div', { class: 'cp-mid' }, h('div', { class: 'cp-cmp', title: 'Before · now' }, was, now), hexIn, aOut),
    section('In this theme', themeSw), section('Recent', recentSw), section('Ideas', ideaSw));
  // the settings backdrop closes the dialog on any click that reaches it
  el.addEventListener('click', (e) => e.stopPropagation());

  const paint = (from) => {
    const hex = cur();
    el.style.setProperty('--cp-c', hex);
    el.style.setProperty('--cp-hue', rgbHex(hsvRgb(hu, 1, 1)));
    el.style.setProperty('--cp-a', String(a / 100));
    thumb.style.left = (s * 100).toFixed(2) + '%';
    thumb.style.top = ((1 - v) * 100).toFixed(2) + '%';
    hueKnob.style.left = ((hu / 360) * 100).toFixed(2) + '%';
    hue.setAttribute('aria-valuenow', String(Math.round(hu)));
    sv.setAttribute('aria-valuetext', `${Math.round(s * 100)}% saturation, ${Math.round(v * 100)}% brightness`);
    if (hasA) { aKnob.style.left = a + '%'; aOut.textContent = a + '%'; alpha.setAttribute('aria-valuenow', String(a)); }
    if (from !== 'hex') { hexIn.value = hex; hexIn.classList.remove('bad'); }
    for (const b of sws) b.classList.toggle('on', b.dataset.c === hex);
  };
  // the whole app re-themes on every change, so changes are passed on at most once per frame
  let raf = 0;
  const emit = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; o.onInput(cur(), hasA ? a : null); }); };
  const changed = (from) => { paint(from); emit(); };
  const setHex = (x) => { fromHex(x); changed(); };
  const setA = (x) => { a = Math.round(clamp(x, minA, 100)); changed(); };

  const drag = (area, fn) => area.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    area.focus();
    area.setPointerCapture(e.pointerId);
    el.classList.add('dragging');
    const move = (ev) => { const r = area.getBoundingClientRect(); fn(clamp((ev.clientX - r.left) / r.width, 0, 1), clamp((ev.clientY - r.top) / r.height, 0, 1)); };
    const up = () => { area.removeEventListener('pointermove', move); area.removeEventListener('pointerup', up); area.removeEventListener('pointercancel', up); el.classList.remove('dragging'); };
    area.addEventListener('pointermove', move); area.addEventListener('pointerup', up); area.addEventListener('pointercancel', up);
    move(e);
  });
  const arrows = (area, fn) => area.addEventListener('keydown', (e) => {
    const st = e.shiftKey ? 10 : 1;
    const d = { ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, st], ArrowDown: [0, -st] }[e.key];
    if (!d) return;
    e.preventDefault();
    fn(d[0], d[1]);
  });
  drag(sv, (x, y) => { s = x; v = 1 - y; changed(); });
  arrows(sv, (dx, dy) => { s = clamp(s + dx / 100, 0, 1); v = clamp(v + dy / 100, 0, 1); changed(); });
  drag(hue, (x) => { hu = x * 360; changed(); });
  arrows(hue, (dx, dy) => { hu = (hu + dx + dy + 360) % 360; changed(); });
  if (hasA) { drag(alpha, (x) => setA(x * 100)); arrows(alpha, (dx, dy) => setA(a + dx + dy)); }
  hexIn.addEventListener('input', () => {
    let x = hexIn.value.trim();
    if (!x.startsWith('#')) x = '#' + x;
    if (/^#[0-9a-f]{3}$/i.test(x)) x = '#' + [...x.slice(1)].map((c) => c + c).join('');
    if (hexOk(x)) { fromHex(x.toLowerCase()); changed('hex'); hexIn.classList.remove('bad'); } else hexIn.classList.add('bad');
  });
  hexIn.addEventListener('change', () => { hexIn.value = cur(); hexIn.classList.remove('bad'); });
  was.onclick = () => { fromHex(orig.c); if (hasA) a = orig.a; changed(); };
  if (dropper) dropper.onclick = async () => {
    try { const r = await new window.EyeDropper().open(); const x = r && String(r.sRGBHex || '').toLowerCase(); if (hexOk(x)) setHex(x); } catch { /* cancelled */ }
  };

  const place = () => {
    if (!anchor.isConnected) return close();
    const z = num(S.set.scale, 0.75, 1.5, 1), r = anchor.getBoundingClientRect();
    const W = el.offsetWidth, H = el.offsetHeight, vw = innerWidth / z, vh = innerHeight / z;
    const top = r.top / z, bottom = r.bottom / z, right = r.right / z;
    const up = bottom + 8 + H > vh - 8 && top - 8 - H >= 8;
    const x = clamp(right - W, 8, vw - W - 8), y = clamp(up ? top - 8 - H : bottom + 8, 8, vh - H - 8);
    el.style.left = x + 'px'; el.style.top = y + 'px';
    el.style.transformOrigin = `${clamp(right - 22 - x, 0, W)}px ${up ? H : 0}px`;
  };
  const onDown = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) close(); };
  const onKey = (e) => {
    if (e.key === 'Escape' || (e.key === 'Enter' && el.contains(e.target) && e.target.tagName !== 'BUTTON')) { e.preventDefault(); e.stopPropagation(); close(true); }
  };
  const onScroll = (e) => { if (!el.contains(e.target)) close(); };
  let closed = false;
  function close(refocus) {
    if (closed) return;
    closed = true;
    if (raf) { cancelAnimationFrame(raf); raf = 0; o.onInput(cur(), hasA ? a : null); }
    document.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', place);
    el.classList.add('out');
    setTimeout(() => el.remove(), 150);
    anchor.classList.remove('open');
    anchor.setAttribute('aria-expanded', 'false');
    const fin = cur();
    if (fin !== orig.c) store.set(CP_RECENT, [fin, ...cpRecent().filter((c) => c !== fin)].slice(0, CP_RECENT_MAX));
    if (CP && CP.anchor === anchor) CP = null;
    if (refocus && anchor.isConnected) anchor.focus();
  }
  // inside the settings backdrop (it's the box fixed-position children are placed in) so the
  // picker sits above the dialog without being clipped by it
  (anchor.closest('#modal') || document.body).append(el);
  paint();
  place();
  anchor.classList.add('open');
  anchor.setAttribute('aria-expanded', 'true');
  document.addEventListener('pointerdown', onDown, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', place);
  CP = { anchor, close };
  requestAnimationFrame(() => sv.focus({ preventScroll: true }));
}
function themeEditor(body, existing) {
  const cur = String(S.set.theme);
  const src = existing || (cur.startsWith('custom:') && customThemeById(cur.slice(7))) || (THEMES.find((t) => t.id === cur) || THEMES[0]).base;
  const draft = sanitizeTheme({ id: existing ? existing.id : undefined, n: existing ? existing.n : 'My theme', m: src.m, r: src.r, c: Object.assign({}, src.c), a: Object.assign({}, src.a), img: existing ? existing.img : 0, dim: existing ? existing.dim : 40, blur: existing ? existing.blur : 0, pan: existing ? existing.pan : 50, fit: existing ? existing.fit : 'fill' });
  // undefined = picture unchanged, null = removed, { full, thumb } = new picture (uploaded on Save)
  let imgChange;
  const close = body.querySelector('.dlg-close');
  body.replaceChildren(...(close ? [close] : []));

  const warn = h('p', { class: 'help warn' });
  const contrast = (a, b) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const live = () => {
    previewTheme = draft;
    applyThemeVars();
    readThemeColors();
    const low = Math.min(contrast(draft.c.text, draft.c.bg), contrast(draft.c.text, draft.c.surface));
    warn.textContent = low < 3 ? '⚠ Text will be hard to read on this background — try more contrast.' : '';
  };
  const name = h('input', { class: 'field wide', value: draft.n, maxlength: '40', placeholder: 'Theme name' });
  const mode = h('select', { class: 'field' }, h('option', { value: 'dark', text: 'Dark', selected: draft.m === 'dark' }), h('option', { value: 'light', text: 'Light', selected: draft.m === 'light' }));
  mode.onchange = () => { draft.m = mode.value === 'light' ? 'light' : 'dark'; live(); };
  const radius = h('input', { type: 'range', min: '0', max: '24', step: '1', value: String(draft.r), class: 'range' });
  const rlabel = h('span', { class: 'rlabel', text: draft.r + 'px' });
  radius.oninput = () => { draft.r = Math.round(num(radius.value, 0, 24, 14)); rlabel.textContent = draft.r + 'px'; live(); };
  const inputs = {};
  const rows = THEME_COLORS.map(([k, label, sub]) => {
    const hasA = k in THEME_ALPHA;
    const pick = h('button', { class: 'cpick', title: `Pick a colour for ${label}`, 'aria-haspopup': 'dialog', 'aria-expanded': 'false' }, h('i'));
    const paintPick = () => pick.style.setProperty('--c', draft.c[k]);
    const hex = h('input', { class: 'field hex', value: draft.c[k], maxlength: hasA ? '9' : '7', spellcheck: 'false', title: hasA ? '#rrggbb, or #rrggbbaa with opacity' : '#rrggbb' });
    // opacity is set in the picker; the swatch's checkerboard shows it
    const paintA = () => {
      if (!hasA) return;
      pick.style.setProperty('--op', String(draft.a[k] / 100));
      pick.title = `Pick a colour for ${label}` + (draft.a[k] < 100 ? ` (${draft.a[k]}% opacity)` : '');
    };
    const setA = (v) => { draft.a[k] = Math.round(num(v, THEME_ALPHA[k], 100, 100)); paintA(); };
    pick.onclick = () => colourPicker(pick, {
      title: label, value: draft.c[k], alpha: hasA ? draft.a[k] : null, minAlpha: hasA ? THEME_ALPHA[k] : 0,
      swatches: THEME_COLORS.filter(([j]) => j !== k).map(([j, l]) => [l, draft.c[j]]),
      onInput: (c, al) => { draft.c[k] = c; hex.value = c; hex.classList.remove('bad'); paintPick(); if (al != null) setA(al); live(); },
    });
    hex.oninput = () => {
      let v = hex.value.trim();
      if (!v.startsWith('#')) v = '#' + v;
      const m8 = hasA && /^(#[0-9a-f]{6})([0-9a-f]{2})$/i.exec(v); // pasted #rrggbbaa → colour + opacity
      if (m8) { setA((parseInt(m8[2], 16) / 255) * 100); v = m8[1]; }
      if (hexOk(v)) { draft.c[k] = v.toLowerCase(); paintPick(); hex.classList.remove('bad'); live(); } else hex.classList.add('bad');
    };
    hex.onchange = () => { if (!hex.classList.contains('bad')) hex.value = draft.c[k]; };
    paintPick();
    paintA();
    inputs[k] = { paintPick, hex, paintA, setA };
    return h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: label }), h('span', { text: sub })),
      h('div', { class: 'cpair' }, hex, pick));
  });
  const syncInputs = () => {
    for (const [k] of THEME_COLORS) { inputs[k].paintPick(); inputs[k].hex.value = draft.c[k]; inputs[k].hex.classList.remove('bad'); if (k in THEME_ALPHA) inputs[k].setA(draft.a[k]); }
    mode.value = draft.m; radius.value = String(draft.r); rlabel.textContent = draft.r + 'px';
  };
  const base = h('select', { class: 'field', title: 'Copy colours from another theme' }, h('option', { value: '', text: 'Copy colours from…' }),
    ...THEMES.map((t) => h('option', { value: t.id, text: t.name })),
    ...S.customThemes.filter((t) => !existing || t.id !== existing.id).map((t) => h('option', { value: 'custom:' + t.id, text: t.n })));
  base.onchange = () => {
    const s = base.value.startsWith('custom:') ? customThemeById(base.value.slice(7)) : (THEMES.find((t) => t.id === base.value) || {}).base;
    if (s) { draft.c = Object.assign({}, s.c); draft.a = (sanitizeTheme(s) || draft).a; draft.m = s.m; draft.r = s.r; syncInputs(); live(); }
    base.value = '';
  };
  // ---- background picture
  const imgPrev = h('div', { class: 'ti-prev' });
  const imgIn = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif', hidden: true });
  const pickBtn = h('button', { class: 'btn small', onclick: () => imgIn.click() }, ic('upload'), 'Choose picture…');
  const dropBtn = h('button', { class: 'btn small', onclick: () => { setImg(null); } }, ic('trash'), 'Remove');
  const dim = h('input', { type: 'range', min: '0', max: '90', step: '1', value: String(draft.dim), class: 'range' });
  const dimLabel = h('span', { class: 'rlabel', text: draft.dim + '%' });
  dim.oninput = () => { draft.dim = Math.round(num(dim.value, 0, 90, 40)); dimLabel.textContent = draft.dim + '%'; live(); };
  const blur = h('input', { type: 'range', min: '0', max: '40', step: '1', value: String(draft.blur), class: 'range' });
  const blurLabel = h('span', { class: 'rlabel', text: draft.blur + 'px' });
  blur.oninput = () => { draft.blur = Math.round(num(blur.value, 0, 40, 0)); blurLabel.textContent = draft.blur + 'px'; live(); };
  const pan = h('input', { type: 'range', min: '0', max: '100', step: '1', value: String(draft.pan), class: 'range' });
  const panLabel = h('span', { class: 'rlabel', text: draft.pan + '%' });
  pan.oninput = () => { draft.pan = Math.round(num(pan.value, 0, 100, 50)); panLabel.textContent = draft.pan + '%'; live(); };
  const imgOpts = [
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Panels' }), h('span', { text: 'How solid the panels are over the picture. Lower shows more of it.' })), h('div', { class: 'cpair' }, pan, panLabel)),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Dim' }), h('span', { text: 'Fades the picture into the background colour so text stays readable.' })), h('div', { class: 'cpair' }, dim, dimLabel)),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Blur' }), h('span', { text: 'Softens busy pictures.' })), h('div', { class: 'cpair' }, blur, blurLabel)),
  ];
  const paintImg = () => {
    const url = !draft.img ? '' : previewImgUrl || themeImgUrl(draft, 'thumb');
    imgPrev.style.backgroundImage = url ? `url("${url}")` : '';
    imgPrev.classList.toggle('empty', !url);
    dropBtn.hidden = !url;
    imgOpts.forEach((r) => { r.hidden = !url; });
    pickBtn.lastChild.textContent = url ? 'Change picture…' : 'Choose picture…';
  };
  function setImg(imgs) {
    if (previewImgUrl) { URL.revokeObjectURL(previewImgUrl); previewImgUrl = ''; }
    imgChange = imgs;
    if (imgs) { previewImgUrl = URL.createObjectURL(imgs.full); draft.img = Date.now(); } else draft.img = 0;
    paintImg(); live();
  }
  imgIn.onchange = async () => {
    const f = imgIn.files && imgIn.files[0];
    imgIn.value = '';
    if (!f) return;
    pickBtn.disabled = true;
    try { setImg(await reencodeImage(f)); } catch (e) { toast(e.message, true); }
    pickBtn.disabled = false;
  };

  const save = h('button', { class: 'btn primary' }, ic('check'), existing ? 'Save changes' : 'Save theme');
  save.onclick = async () => {
    const t = sanitizeTheme(Object.assign({}, draft, { n: cleanThemeName(name.value) || 'My theme' }));
    if (!t) return toast('Some colours are invalid', true);
    const i = S.customThemes.findIndex((x) => x.id === t.id);
    if (i < 0 && S.customThemes.length >= 60) return toast('You have 60 themes already — delete one first', true);
    if (imgChange) {
      save.disabled = true;
      try { await uploadThemeImg(t.id, imgChange); } catch (e) { save.disabled = false; return toast('Couldn’t save the picture: ' + e.message, true); }
      save.disabled = false;
    }
    if (i >= 0) S.customThemes[i] = t; else S.customThemes.push(t);
    saveCustomThemes();
    if (imgChange === null) deleteThemeImg(t.id);
    S.set.theme = 'custom:' + t.id;
    saveSettings();
    endThemePreview();
    applyAppearance();
    toast(`Saved “${t.n}”`);
    rerenderAppearance(body);
  };
  const cancel = h('button', { class: 'btn', text: 'Cancel', onclick: () => { endThemePreview(); rerenderAppearance(body); } });
  body.append(
    h('h3', { text: existing ? `Edit “${existing.n}”` : 'Create a theme' }),
    h('p', { class: 'help', text: 'Changes preview live across the whole app. Nothing is saved until you press Save.' }),
    h('div', { class: 'eq-top' }, name, mode, base),
    h('h4', { text: 'Colours' }), ...rows,
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Corner roundness' }), h('span', { text: 'Sharp (0) to very round (24).' })), h('div', { class: 'cpair' }, radius, rlabel)),
    warn,
    h('h4', { text: 'Background picture' }),
    h('div', { class: 'row' }, h('div', { class: 'ti-row' }, imgPrev, h('div', { class: 'lbl' }, h('b', { text: 'Your own picture behind the app' }), h('span', { text: 'PNG, JPG, WebP, GIF or AVIF. Shows through glass panels. Stays on this PC unless you share a theme file.' }))),
      h('div', { class: 'cpair' }, dropBtn, pickBtn, imgIn)),
    ...imgOpts,
    h('div', { class: 'eq-top' }, cancel, save,
      h('button', { class: 'btn', onclick: () => shareTheme(Object.assign({}, draft, { n: cleanThemeName(name.value) || draft.n }), imgChange ? imgChange.full : undefined) }, ic('copy'), 'Share')));
  paintImg();
  live();
  setTimeout(() => name.focus(), 0);
}

// Spotify's Account data archive can contain several Playlist*.json files.
function spotifyPlaylists(data) {
  if (!Array.isArray(data?.playlists)) throw new Error('Choose a Playlist JSON file from your Spotify Account data export.');
  return data.playlists.filter(p => p && Array.isArray(p.items)).map(p => ({
    name: String(p.name || 'Spotify playlist'),
    items: p.items.map(item => ({
      title: typeof item?.track?.trackName === 'string' ? item.track.trackName.trim() : '',
      artist: typeof item?.track?.artistName === 'string' ? item.track.artistName.trim() : '',
      duration: Number(item?.track?.durationMs) || 0,
      label: item?.episode?.episodeName || item?.localTrack?.trackName || item?.localTrack || 'Unsupported item',
    })),
  }));
}

function spotifyText(text) {
  return String(text || '').normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function spotifyTitle(title) {
  return String(title || '')
    .replace(/\s*[([]\s*official (?:audio|(?:music )?video)\s*[)\]]\s*$/i, '')
    .replace(/\s*[([]\s*prod\.\s*[^)\]]+[)\]]/gi, '')
    .replace(/\s*[([]\s*(?:feat\.?|ft\.?|featuring|prod\.?|produced by)\s+[^)\]]*[)\]]/gi, '')
    .replace(/\s+(?:[-–—]\s*)?(?:feat\.?|ft\.?|featuring|prod\.?|produced by)\s+.*$/i, '')
    .trim();
}

const spotifyCompact = text => spotifyText(text).replace(/ /g, '');

function spotifyPlayable(t) {
  const id = Number(t?.id);
  return Number.isSafeInteger(id) && id > 0 && playable(t) &&
    t.policy !== 'BLOCK' && t.policy !== 'SNIP' && t.streamable !== false;
}

function spotifyArtistEvidence(t, artist) {
  const user = t.user;
  const username = spotifyCompact(user?.username);
  const handle = spotifyCompact(user?.permalink);
  const displayName = spotifyCompact(user?.full_name);
  const credit = t.publisher_metadata?.artist || '';
  const credited = spotifyCompact(credit) === artist ||
    spotifyCompact(String(credit).split(/[,;]|\s+(?:feat\.?|ft\.?|featuring|&|x)\s+/i)[0]) === artist;
  const verified = user?.verified === true;
  if (verified && [username, handle, displayName].includes(artist)) return 3;
  if (verified && credited) return 2;
  if (credit && !credited) return 0;
  if (username === artist && (!handle || handle === artist || credited)) return 1;
  if (credited || (username === artist && /^[0-9]+$/.test(handle.slice(artist.length)) && handle.startsWith(artist))) return 0.75;
  if (username === artist || handle === artist) return 0.5;
  return 0;
}

function spotifyDurationDiff(track, t) {
  const duration = Number(t.full_duration || t.duration);
  return track.duration > 0 && duration > 0 ? Math.abs(track.duration - duration) : null;
}

function spotifyLikely(track, t) {
  const artist = spotifyCompact(track.artist), title = spotifyCompact(spotifyTitle(track.title));
  const candidate = spotifyCompact(spotifyTitle(t.title));
  const diff = spotifyDurationDiff(track, t);
  if (!artist || !title || diff === null || diff > 3000) return false;
  const evidence = spotifyArtistEvidence(t, artist);
  if (candidate === title) return evidence > 0;
  return candidate === artist + title && (evidence > 0 || !t.publisher_metadata?.artist);
}

function spotifyMatch(track, candidates) {
  const title = spotifyCompact(spotifyTitle(track.title)), artist = spotifyCompact(track.artist);
  if (!title || !artist) return null;
  let best = null, bestScore = 0;
  for (const t of candidates) {
    if (!spotifyPlayable(t)) continue;
    const evidence = spotifyArtistEvidence(t, artist);
    if (evidence < 0.75) continue;
    const candidateTitle = spotifyCompact(spotifyTitle(t.title));
    if (candidateTitle !== title && candidateTitle !== artist + title) continue;
    const diff = spotifyDurationDiff(track, t);
    if (evidence < 1 && (diff === null || diff > 3000)) continue;
    if (diff !== null && diff > Math.max(10000, track.duration * 0.1)) continue;
    let score = evidence * 100;
    if (spotifyCompact(t.title) === spotifyCompact(track.title)) score += 12;
    if (diff !== null) score += Math.max(0, 10 - diff / 1000);
    if (score > bestScore) { best = t; bestScore = score; }
  }
  return best;
}

// Rank every playable result for the optional fallback, without loosening Smart Scan.
function spotifyFallbackScore(track, t) {
  const title = spotifyCompact(spotifyTitle(track.title));
  const artist = spotifyCompact(track.artist);
  const candidate = spotifyCompact(spotifyTitle(t.title));
  const words = spotifyText(spotifyTitle(track.title)).split(' ').filter(Boolean);
  const tokens = new Set(spotifyText(t.title).split(' '));
  const overlap = words.filter(w => tokens.has(w)).length / Math.max(1, words.length);
  const prefixed = artist && candidate.startsWith(artist + title);
  const exact = candidate === title || candidate === artist + title;
  const evidence = artist ? spotifyArtistEvidence(t, artist) : 0;
  const diff = spotifyDurationDiff(track, t);
  const timing = diff === null ? 0 : Math.max(-35, 24 - diff / 500);
  const identity = Math.min(1, evidence) * 28 + evidence * 5;
  return (exact ? 80 : candidate.includes(title) ? 58 : 45 * overlap) +
    (prefixed ? 22 : 0) + identity + timing;
}

function spotifyApplyFallbacks(rows, resolved, mode) {
  for (const row of rows) {
    if (row.manual) continue;
    const use = mode === 'closest' || (mode === 'likely' && row.likely);
    resolved[row.index] = use ? row.id : null;
    row.choice.value = use ? String(row.id) : '';
  }
}

async function spotifySearch(track, signal) {
  if (!track.title) return { match: null, suggestions: [] };
  const cleanTitle = spotifyTitle(track.title);
  const artist = spotifyCompact(track.artist);
  const queries = new Set(artist ? [track.artist + ' ' + track.title, track.artist + ' ' + cleanTitle,
    cleanTitle + ' ' + track.artist, cleanTitle] : [track.title, cleanTitle]);
  const candidates = new Map();
  let match = null;
  for (const query of queries) {
    if (signal.aborted) return { match: null, suggestions: [] };
    const results = await api('/search/tracks?limit=20&q=' + enc(query), 'GET', undefined, signal);
    for (const t of results?.collection || []) if (spotifyPlayable(t)) candidates.set(Number(t.id), t);
    match = spotifyMatch(track, candidates.values());
    if (match && spotifyArtistEvidence(match, artist) === 3) break;
  }
  if (match) return { match, suggestions: [] };
  const suggestions = [...candidates.values()]
    .map(t => ({ t, score: spotifyFallbackScore(track, t), likely: spotifyLikely(track, t) }))
    .sort((a, b) => Number(b.likely) - Number(a.likely) || b.score - a.score)
    .slice(0, 4).map(result => result.t);
  return { match: null, suggestions };
}

function spotifyPlaylistId(link) {
  try {
    const url = new URL(link.trim());
    if (url.protocol !== 'https:' || url.host !== 'open.spotify.com' || url.username || url.password) return null;
    return url.pathname.match(/^\/(?:intl-[a-zA-Z-]+\/)?(?:embed\/)?playlist\/([A-Za-z0-9]{22})\/?$/)?.[1] || null;
  } catch { return null; }
}

function spotifyImportDialog() {
  const account = S.me;
  if (!account) return;
  const link = h('input', { type: 'url', class: 'field wide', placeholder: 'https://open.spotify.com/playlist/…', 'aria-label': 'Spotify playlist link' });
  const loadLink = h('button', { class: 'btn', text: 'Load playlist' });
  const file = h('input', { type: 'file', accept: '.json,application/json', 'aria-label': 'Spotify playlist JSON file' });
  const picker = h('select', { class: 'field wide', 'aria-label': 'Spotify playlist', hidden: true });
  const status = h('p', { class: 'help', role: 'status' });
  const missing = h('details', { hidden: true });
  const mode = h('select', { class: 'field wide', 'aria-label': 'Unmatched tracks' },
    h('option', { value: 'strict', text: 'Skip uncertain matches' }),
    h('option', { value: 'likely', text: 'Include likely matches' }),
    h('option', { value: 'closest', text: 'Use closest matches (minimize skips)' }));
  const warning = h('p', { class: 'help', hidden: true, text: 'Uses the best playable result even when the artist or version may be wrong. Review before creating.' });
  mode.onchange = () => { warning.hidden = mode.value !== 'closest'; };
  const find = h('button', { class: 'btn', text: 'Smart Scan', disabled: true });
  const create = h('button', { class: 'btn primary', text: 'Create private playlist', disabled: true });
  const cancel = h('button', { class: 'btn', text: 'Close', onclick: () => close() });
  let playlists = [], preview = null, search = null, saving = false;
  const close = openDialog('Import Spotify playlist (Beta)', [
    h('p', { class: 'help', text: 'Paste a public Spotify playlist link. Smart Scan prioritizes matching artists and leaves uncertain uploads for review.' }),
    link, loadLink,
    h('details', null, h('summary', { text: 'Use a Spotify export instead' }),
      h('p', { class: 'help', text: 'Download your Account data from Spotify, unzip it, then choose a Playlist JSON file.' }),
      h('button', { class: 'link', onclick: () => sendIpc('open:https://www.spotify.com/account/privacy/') }, 'Open Spotify privacy settings'),
      file),
    picker, mode, warning, status, missing,
  ], [cancel, find, create], 'spotify-import', () => {
    if (saving) return false;
    search?.abort();
    return true;
  });
  const reset = () => {
    preview = null;
    mode.onchange = () => { warning.hidden = mode.value !== 'closest'; };
    create.disabled = true;
    missing.hidden = true;
    status.textContent = '';
  };
  const showPlaylists = (items) => {
    reset();
    playlists = items;
    picker.replaceChildren(...items.map((p, index) => h('option', { value: index, text: p.name + ' (' + p.items.length + ' items)' })));
    picker.hidden = !items.length;
    find.disabled = !items.length;
  };
  picker.onchange = reset;
  loadLink.onclick = async () => {
    const id = spotifyPlaylistId(link.value);
    showPlaylists([]);
    if (!id) { status.textContent = 'Paste a full Spotify playlist link from open.spotify.com.'; return; }
    search = new AbortController();
    const { signal } = search;
    link.disabled = loadLink.disabled = file.disabled = true;
    cancel.textContent = 'Cancel';
    status.textContent = 'Loading playlist from Spotify…';
    try {
      const result = await getJSON('/import/spotify?id=' + id, { signal });
      if (signal.aborted || S.me !== account) return;
      showPlaylists(spotifyPlaylists(result));
      status.textContent = playlists[0]?.items.length
        ? 'Spotify shared ' + playlists[0].items.length + ' items. Choose Smart Scan to continue.'
        : 'Spotify didn’t share any tracks from this playlist.';
    } catch (e) {
      if (!signal.aborted) status.textContent = e.message;
    } finally {
      search = null;
      link.disabled = loadLink.disabled = file.disabled = false;
      cancel.textContent = 'Close';
    }
  };
  link.oninput = () => showPlaylists([]);
  link.onkeydown = (e) => { if (e.key === 'Enter' && !loadLink.disabled) loadLink.click(); };
  file.onchange = async () => {
    showPlaylists([]);
    link.value = '';
    link.disabled = loadLink.disabled = true;
    const selected = file.files[0];
    if (!selected) { link.disabled = loadLink.disabled = false; return; }
    try {
      if (selected.size > 20 * 1024 * 1024) throw new Error('Choose a Playlist JSON file under 20 MB.');
      const parsed = spotifyPlaylists(JSON.parse((await selected.text()).replace(/^\uFEFF/, '')));
      if (file.files[0] !== selected) return;
      showPlaylists(parsed);
      if (!playlists.length) status.textContent = 'This file contains no playlists.';
    } catch (e) {
      if (file.files[0] === selected) status.textContent = e instanceof SyntaxError ? 'This file is not valid JSON.' : e.message;
    } finally {
      if (file.files[0] === selected) link.disabled = loadLink.disabled = false;
    }
  };
  find.onclick = async () => {
    const playlist = playlists[Number(picker.value)];
    if (!playlist || search) return;
    reset();
    search = new AbortController();
    const { signal } = search;
    link.disabled = loadLink.disabled = file.disabled = picker.disabled = find.disabled = true;
    cancel.textContent = 'Cancel';
    const resolved = [], missed = [], matches = new Map();
    try {
      for (let offset = 0; offset < playlist.items.length; offset += 3) {
        if (signal.aborted || S.me !== account) return;
        const batch = playlist.items.slice(offset, offset + 3);
        status.textContent = 'Matching tracks on SoundCloud · ' + offset + ' of ' + playlist.items.length;
        const results = await Promise.all(batch.map(track => {
          const key = JSON.stringify([track.title, track.artist, track.duration]);
          if (!matches.has(key)) matches.set(key, spotifySearch(track, signal));
          return matches.get(key);
        }));
        results.forEach(({ match, suggestions }, i) => {
          const index = offset + i, track = batch[i];
          resolved[index] = match ? Number(match.id) : null;
          if (!match) missed.push({ index, suggestions, label: track.title ? track.artist + ' – ' + track.title : String(track.label) });
        });
      }
      if (signal.aborted || S.me !== account) return;
      const title = Array.from(playlist.name.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim() || 'Spotify playlist').slice(0, 100).join('');
      const unavailable = missed.filter(row => !row.suggestions.length).length;
      const refreshPreview = () => {
        const ids = resolved.filter(id => id !== null);
        const skipped = playlist.items.length - ids.length;
        status.textContent = ids.length + ' ready to import · ' + (skipped - unavailable) + ' skipped' +
          (unavailable ? ' · ' + unavailable + ' without playable results' : '');
        if (ids.length > 500) status.textContent += '. SoundCloud allows up to 500 tracks in one playlist.';
        preview = { title, tracks: ids };
        create.disabled = !ids.length || ids.length > 500;
      };
      if (missed.length) {
        const rows = [];
        missing.replaceChildren(h('summary', { text: 'Review uncertain tracks (' + missed.length + ')' }),
          h('ul', null, ...missed.map(({ index, label, suggestions }) => {
            if (!suggestions.length) return h('li', { text: label + ' · No playable result' });
            const choice = h('select', { class: 'field wide', 'aria-label': 'SoundCloud match for ' + label },
              h('option', { value: '', text: 'Skip this track' }),
              ...suggestions.map(t => h('option', { value: t.id, text: t.title + ' · Uploaded by ' + (t.user?.username || 'unknown') + (t.user?.verified ? ' ✓' : '') })));
            const track = playlist.items[index];
            const likely = spotifyLikely(track, suggestions[0]) && !suggestions.slice(1).some(t => spotifyLikely(track, t));
            const row = { index, choice, likely, id: Number(suggestions[0].id) };
            rows.push(row);
            choice.onchange = () => {
              row.manual = true;
              resolved[index] = Number(choice.value) || null;
              refreshPreview();
            };
            return h('li', null, h('span', { text: label }), choice);
          })));
        mode.onchange = () => {
          warning.hidden = mode.value !== 'closest';
          spotifyApplyFallbacks(rows, resolved, mode.value);
          refreshPreview();
        };
        mode.onchange();
        missing.open = true;
        missing.hidden = false;
      }
      refreshPreview();
    } catch (e) {
      if (!signal.aborted) {
        search?.abort();
        status.textContent = 'SoundCloud search failed. Try again. ' + e.message;
      }
    } finally {
      search = null;
      link.disabled = loadLink.disabled = file.disabled = picker.disabled = find.disabled = false;
      cancel.textContent = 'Close';
    }
  };
  create.onclick = async () => {
    if (!preview || create.disabled || S.me !== account) return;
    saving = true;
    mode.disabled = missing.inert = true;
    link.disabled = loadLink.disabled = file.disabled = picker.disabled = find.disabled = create.disabled = cancel.disabled = true;
    try {
      const result = await post('/pl/copy', preview);
      saving = false;
      close();
      closeModal();
      toast('Imported “' + preview.title + '” as a private playlist');
      loadPlaylists();
      go({ v: 'playlist', id: result.id });
    } catch (e) {
      saving = false;
      link.disabled = loadLink.disabled = file.disabled = picker.disabled = find.disabled = create.disabled = cancel.disabled = false;
      mode.disabled = missing.inert = false;
      status.textContent = 'Couldn’t create the playlist. ' + e.message;
    }
  };
}

function accountTab(body) {
  const me = S.me || {};
  body.append(
    h('h3', { text: 'Account' }),
    h('div', { class: 'row' }, h('div', { style: 'display:flex;gap:14px;align-items:center' }, imgEl(artUrl(me.avatar_url, 't300x300'), 'acc-av'), h('div', { class: 'lbl' }, h('b', { text: me.username || '' }), h('span', { text: `${fmtCount(me.followers_count)} followers · ${fmtCount(me.followings_count)} following · ${fmtCount(me.track_count)} tracks` }))),
      me.permalink_url ? h('button', { class: 'btn small', onclick: () => sendIpc('open:' + me.permalink_url) }, ic('ext'), 'Profile') : null),
    statsSection(),
    h('h4', { text: 'Star ratings' }),
    h('p', { class: 'help', text: `Each rating level has its own private SoundCloud playlist (★1–★5), and “${TOP_NAME}” collects every song rated 4 or 5. Changing a rating moves the song between them; clearing it removes it. Ratings are also kept locally so they survive offline.` }),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Rated songs' }), h('span', { text: [5, 4, 3, 2, 1].map((n) => `${n}★ ${ratedIds(n).length}`).join(' · ') + ` · ${TOP_NAME} ${ratedIds(TOP).length}` }))),
    h('h4', { text: 'Playlist import' }),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Spotify import · Beta feature' }), h('span', { text: 'Import from a public Spotify playlist link or a Spotify export.' })),
      h('button', { class: 'btn small', onclick: spotifyImportDialog }, 'Import from Spotify')),
    h('h4', { text: 'Session' }),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Sign out' }), h('span', { text: 'Deletes the encrypted session and wipes the sign-in browser profile.' })),
      h('button', { class: 'btn danger', onclick: async () => { await saveLast(); await saveStats(true); try { await post('/logout', {}); statsStart(); } catch { toast('Sign out failed. Try again.', true); return; } sendIpc('purge-login'); audio.pause(); closeModal(); cancelAutoplay(); S.me = null; S.current = null; flushSettings(); location.reload(); } }, 'Sign out')),
  );
  $$('.acc-av', body).forEach((i) => { i.style.cssText = 'width:56px;height:56px;border-radius:50%'; });
}
// =============================================================================================
// Usage Overlay (Settings → Appearance → Performance, off by default), updated every second:
//  - CPU: Cloudwave plus all its WebView2 processes, as a share of the whole PC (like Task Manager)
//  - RAM: their private memory added up. Task Manager's "Cloudwave" row groups only some of
//    those processes, so this reads higher than that row; it's what running Cloudwave costs.
//  - FPS: frames the visualizer draws ("idle" while it rests: paused, or Eco mode in the
//    background). It counts the app's own frames instead of running an animation loop, which
//    would push the page to the monitor's refresh rate and skew the CPU figure.
// Nothing runs while it's off.
// =============================================================================================
const USE = { el: null, timer: 0, frames: 0, t0: 0, busy: false };
function applyUsage() {
  if (!S.set.usage) {
    clearInterval(USE.timer);
    if (USE.el) USE.el.remove();
    USE.el = null; USE.timer = 0;
    return;
  }
  if (USE.el) return;
  const cpu = h('b', { text: '–' }), ram = h('b', { text: '–' }), fps = h('b', { text: '–' });
  const item = (label, v) => h('span', {}, h('i', { text: label }), v);
  USE.el = h('div', { id: 'usage', 'aria-hidden': 'true' }, item('CPU', cpu), item('RAM', ram), item('FPS', fps));
  document.body.append(USE.el);
  const mb = (b) => (b >= 1073741824 ? (b / 1073741824).toFixed(2) + ' GB' : Math.round(b / 1048576) + ' MB');
  USE.frames = 0; USE.t0 = performance.now();
  USE.timer = setInterval(async () => {
    const now = performance.now(), f = Math.round((USE.frames * 1000) / Math.max(1, now - USE.t0));
    fps.textContent = f ? String(f) : 'idle';
    USE.frames = 0; USE.t0 = now;
    if (document.hidden || USE.busy) return; // nobody's looking: skip the process scan
    USE.busy = true;
    try {
      const u = await getJSON('/usage');
      if (USE.el) { cpu.textContent = (Number(u.cpu) || 0).toFixed(1) + '%'; ram.textContent = mb(Number(u.ram) || 0); }
    } catch { cpu.textContent = ram.textContent = '–'; }
    USE.busy = false;
  }, 1000);
}
// =============================================================================================
// Wrapped: your year on Cloudwave, made from the local stats (nothing is sent anywhere) and
// coloured by the current theme. A Home card offers it in December and early January; Settings
// → Account opens it any time.
// =============================================================================================
const WRAP_MIN_MS = 10 * 60000; // under 10 minutes of listening isn't a year worth wrapping
const WRAP_DAY_MS = 60000;      // a day counts as "listened" after a minute of music
const WR = { el: null, close: null };
// Last year's in January (if there is one), otherwise this year's.
function wrapYear() {
  const now = new Date(), y = now.getFullYear();
  if (now.getMonth() === 0) { const w = wrapData(y - 1); if (w && w.ms >= WRAP_MIN_MS) return y - 1; }
  return y;
}
// One calendar year. Songs and artists come from that year's own counts; for the year the stats
// were started in, they're the all-time counts minus every later year (per-year counts began in
// 1.5.9, and stats started earlier than that have no other record of which year a play was in).
function wrapData(Y) {
  const d = STATS.d;
  if (!d) return null;
  const startY = new Date(d.since).getFullYear();
  if (!(startY <= Y)) return null;
  let ms, plays, from, tr, ar;
  if (startY === Y) {
    ms = d.listenMs; plays = d.plays; from = d.since;
    tr = {}; for (const [k, v] of Object.entries(d.tracks)) tr[k] = [v.n, v.ms];
    ar = {}; for (const [k, v] of Object.entries(d.artists)) ar[k] = [v.n, v.ms];
    for (const [y, b] of Object.entries(d.years)) {
      if (Number(y) <= Y) continue;
      ms -= b.ms; plays -= b.plays;
      for (const [k, p] of Object.entries(b.tracks)) if (tr[k]) { tr[k][0] -= p[0]; tr[k][1] -= p[1]; }
      for (const [k, p] of Object.entries(b.artists)) if (ar[k]) { ar[k][0] -= p[0]; ar[k][1] -= p[1]; }
    }
  } else {
    const b = d.years[String(Y)];
    if (!b) return null;
    ms = b.ms; plays = b.plays; from = b.from; tr = b.tracks; ar = b.artists;
  }
  const songs = Object.entries(tr).filter(([k, p]) => p[0] > 0 && d.tracks[k])
    .sort((a, b) => b[1][0] - a[1][0] || b[1][1] - a[1][1]).slice(0, 5)
    .map(([k, p]) => ({ id: k, n: p[0], ms: p[1], t: d.tracks[k].t, a: d.tracks[k].a, art: d.tracks[k].art }));
  const artists = Object.entries(ar).filter(([k, p]) => p[1] >= 60000 && d.artists[k])
    .sort((a, b) => b[1][1] - a[1][1]).slice(0, 5)
    .map(([k, p]) => ({ id: k, n: p[0], ms: p[1], name: d.artists[k].name, av: d.artists[k].av }));
  // every day of the year: ms listened, or -1 for days still to come
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const cal = [];
  let listened = 0, run = 0, streak = 0, top = null;
  for (let i = 0; i < 366; i++) {
    const day = new Date(Y, 0, 1 + i);
    if (day.getFullYear() !== Y) break;
    const v = day > today ? -1 : d.days[dayKey(day)] || 0;
    cal.push(v);
    if (v >= WRAP_DAY_MS) { listened++; streak = Math.max(streak, ++run); if (!top || v > top.ms) top = { day, ms: v }; } else if (v >= 0) run = 0;
  }
  return {
    year: Y, ms: Math.max(0, ms), plays: Math.max(0, Math.round(plays)), from, songs, artists, cal, listened, streak, top,
    offset: new Date(Y, 0, 1).getDay(),
    songCount: Object.values(tr).filter((p) => p[0] > 0).length,
    artistCount: Object.values(ar).filter((p) => p[0] > 0).length,
  };
}
const plural = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;
// Home: "Your 2026 Wrapped is here" in December and the first half of January, until hidden.
function wrapCard() {
  const now = new Date();
  if (!(now.getMonth() === 11 || (now.getMonth() === 0 && now.getDate() <= 15))) return null;
  const Y = wrapYear(), w = wrapData(Y);
  if (!w || w.ms < WRAP_MIN_MS || store.get(accountKey('cw.wrapHide'), 0) === Y) return null;
  const card = h('div', { class: 'wrap-card' },
    h('span', { class: 'wrap-card-ic' }, ic('sparkle')),
    h('div', { class: 'wrap-card-txt' }, h('b', { text: `Your ${Y} Wrapped is here` }), h('span', { text: 'Your top songs, top artist and listening year, all in one place.' })),
    h('button', { class: 'btn', onclick: () => openWrapped(Y) }, 'Open Wrapped'),
    h('button', { class: 'round ghost', title: 'Hide until next year', 'aria-label': 'Hide until next year', onclick: () => { store.set(accountKey('cw.wrapHide'), Y); card.remove(); } }, ic('x')));
  return card;
}
function openWrapped(Y = wrapYear()) {
  if (WR.close) WR.close();
  const w = wrapData(Y), slides = [], cleanup = [];
  const slide = (cls, ...kids) => { const s = h('section', { class: 'wr-slide' + (cls ? ' ' + cls : '') }, ...kids); slides.push(s); return s; };
  const k = (t) => h('p', { class: 'wr-k', text: t });
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let onShow = [];
  if (!w || w.ms < WRAP_MIN_MS) {
    slide('', k(`Your ${Y} on Cloudwave`), h('p', { class: 'wr-mid', text: 'Not much to wrap yet' }),
      h('p', { class: 'wr-p', text: 'Wrapped fills in as you listen. Play some music and come back later.' }));
  } else {
    // 1. the total, counting up
    const mins = Math.round(w.ms / 6e4), hrs = w.ms / 36e5, big = h('p', { class: 'wr-big', text: reduce ? mins.toLocaleString() : '0' });
    const since = w.from > new Date(Y, 0, 2).getTime() ? `Counted on this PC since ${new Date(w.from).toLocaleDateString(undefined, { month: 'long', day: 'numeric' })}.` : 'Counted on this PC.';
    slide('', k(`Your ${Y} on Cloudwave`), big, h('p', { class: 'wr-mid', text: mins === 1 ? 'minute of music' : 'minutes of music' }),
      hrs >= 48 ? h('p', { class: 'wr-p', text: `That’s ${Math.round(hrs).toLocaleString()} hours, or about ${plural(Math.round(hrs / 24), 'full day')} with music on.` })
        : hrs >= 2 ? h('p', { class: 'wr-p', text: `That’s about ${Math.round(hrs)} hours with music on.` }) : null,
      h('p', { class: 'wr-p dim', text: [plural(w.plays, 'play'), plural(w.songCount, 'song'), plural(w.artistCount, 'artist')].join(' · ') }),
      h('p', { class: 'wr-foot', text: since }));
    onShow[0] = () => {
      if (reduce) return;
      const t0 = performance.now();
      const step = (now) => {
        const p = Math.min(1, (now - t0) / 1200);
        big.textContent = Math.round(mins * (1 - Math.pow(1 - p, 3))).toLocaleString();
        if (p < 1 && WR.el) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    };
    // 2. the year, day by day
    const cal = h('div', { class: 'wr-cal', 'aria-hidden': 'true' }), months = h('div', { class: 'wr-months' }), heat = h('div', { class: 'wr-heat' });
    for (let m = 0; m < 12; m++) {
      const doy = Math.round((new Date(Y, m, 1) - new Date(Y, 0, 1)) / 864e5);
      months.append(h('span', { style: `grid-column:${Math.floor((w.offset + doy) / 7) + 1}/span 4`, text: new Date(Y, m, 1).toLocaleDateString(undefined, { month: 'short' }) }));
    }
    for (let i = 0; i < w.offset; i++) heat.append(h('i', { class: 'pad' }));
    const peak = Math.max(1, ...w.cal);
    for (const v of w.cal) heat.append(h('i', { class: v < 0 ? 'fut' : v < WRAP_DAY_MS ? '' : 'l' + Math.max(1, Math.ceil(4 * Math.sqrt(v / peak))) }));
    cal.append(months, heat);
    slide('', k('Your year, day by day'), h('p', { class: 'wr-mid', text: `You listened on ${plural(w.listened, 'day')}` }),
      h('p', { class: 'wr-p dim', text: [w.streak > 1 ? `Longest streak: ${w.streak} days in a row` : '', w.top ? `Biggest day: ${w.top.day.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${fmtHours(w.top.ms)}` : ''].filter(Boolean).join(' · ') }),
      cal, h('p', { class: 'wr-foot', text: 'Brighter squares mean more listening that day.' }));
    // 3. top artist
    if (w.artists.length) {
      const A = w.artists[0], profile = (id) => { WR.close(); go({ v: 'user', id: Number(id) }); };
      const initials = (A.name || '?').split(/\s+/).map((s) => Array.from(s)[0] || '').join('').slice(0, 2).toUpperCase();
      slide('center', k('Your top artist'),
        h('button', { class: 'wr-avatar', title: 'Open profile', onclick: () => profile(A.id) }, h('span', { text: initials }), imgEl(artUrl(A.av, 't500x500'), '')),
        h('button', { class: 'wr-name', title: 'Open profile', onclick: () => profile(A.id), text: A.name || 'Unknown artist' }),
        h('p', { class: 'wr-p dim', text: `${fmtHours(A.ms)} together · ${plural(A.n, 'play')}` }),
        w.artists.length > 1 ? h('div', { class: 'wr-also' }, h('span', { text: 'Then' }),
          ...w.artists.slice(1).map((a) => h('button', { class: 'wr-chip', title: 'Open profile', onclick: () => profile(a.id), text: a.name || 'Unknown artist' }))) : null);
    }
    // 4. top songs
    if (w.songs.length) {
      const play = async (i) => {
        try {
          const list = await hydrate(w.songs.map((s) => ({ id: Number(s.id) })));
          if (!list.length) throw new Error('not available');
          const idx = list.findIndex((t) => String(t.id) === w.songs[i].id);
          playFrom(list, Math.max(0, idx), { name: `Your top songs of ${Y}` });
          WR.close();
        } catch (e) { toast('Couldn’t play that: ' + e.message, true); }
      };
      slide('', k(`Your top songs of ${Y}`),
        h('div', { class: 'wr-list' }, ...w.songs.map((s, i) => h('button', { class: 'wr-row', title: 'Play', onclick: () => play(i), oncontextmenu: (e) => trackMenu(e, { id: s.id }) },
          h('b', { class: 'wr-rank', text: String(i + 1) }), imgEl(artUrl(s.art, 't300x300'), 'wr-art'),
          h('div', { class: 'wr-meta' }, h('b', { text: s.t || 'Unknown song' }), h('span', { text: s.a })),
          h('span', { class: 'wr-num', text: plural(s.n, 'play') })))),
        h('button', { class: 'btn primary wr-play', onclick: () => play(0) }, ic('play'), 'Play these'));
    }
    // 5. the share picture (drawn when you get there)
    const pic = h('img', { class: 'wr-pic', alt: `Your Cloudwave Wrapped ${Y} picture` });
    const save = h('button', { class: 'btn primary', disabled: true }, ic('download'), 'Save picture');
    const copy = h('button', { class: 'btn', disabled: true }, ic('copy'), 'Copy picture');
    let blob = null, url = '';
    cleanup.push(() => { if (url) URL.revokeObjectURL(url); });
    save.onclick = async () => {
      save.disabled = true;
      try {
        const r = await fetch('/wrapped-export?year=' + Y, { method: 'POST', headers: { 'content-type': 'image/png' }, body: blob });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || 'save failed');
        toast(`Saved “${j.file}” to your Downloads`);
      } catch (e) { toast('Couldn’t save the picture: ' + e.message, true); }
      save.disabled = false;
    };
    copy.onclick = () => navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).then(() => toast('Picture copied'), () => toast('Clipboard unavailable', true));
    slide('center', k('Share your year'), h('div', { class: 'wr-pic-box' }, pic), h('div', { class: 'wr-actions' }, save, copy));
    onShow[slides.length - 1] = async () => {
      if (blob) return;
      try {
        blob = await wrapPicture(w);
        if (!WR.el || !blob) return;
        url = URL.createObjectURL(blob);
        pic.src = url;
        save.disabled = copy.disabled = false;
      } catch { toast('Couldn’t draw the picture', true); }
    };
  }
  // the frame: slides, dots, back / next; Esc closes, arrow keys move
  const dots = h('div', { class: 'wr-dots' }, ...slides.map(() => h('i')));
  const back = h('button', { class: 'btn' }, ic('back'), 'Back'), next = h('button', { class: 'btn primary' });
  const box = h('div', { class: 'wr-box' },
    h('div', { class: 'wr-top' }, h('span', { text: `Cloudwave Wrapped ${Y}` }),
      h('button', { class: 'round ghost', title: 'Close (Esc)', 'aria-label': 'Close', onclick: () => WR.close() }, ic('x'))),
    h('div', { class: 'wr-stage' }, ...slides),
    h('div', { class: 'wr-nav' }, back, dots, next));
  const el = h('div', { id: 'wrapped', role: 'dialog', 'aria-modal': 'true', 'aria-label': `Cloudwave Wrapped ${Y}` }, box);
  let at = -1;
  const show = (i) => {
    i = (i + slides.length) % slides.length;
    if (i === at) return;
    at = i;
    slides.forEach((s, j) => { s.classList.toggle('on', j === i); s.inert = j !== i; });
    [...dots.children].forEach((d, j) => d.classList.toggle('on', j === i));
    back.disabled = i === 0;
    const last = i === slides.length - 1;
    next.replaceChildren(last ? 'Done' : 'Next', last ? '' : ic('chevron'));
    if (onShow[i]) onShow[i]();
  };
  back.onclick = () => show(at - 1);
  next.onclick = () => (at === slides.length - 1 ? WR.close() : show(at + 1));
  const onKey = (e) => {
    if (e.key === 'Escape' && !$('#ctxmenu').hidden) closeMenu();
    else if (e.key === 'Escape') WR.close();
    else if (e.key === 'ArrowRight' || e.key === 'PageDown') { if (at < slides.length - 1) show(at + 1); }
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { if (at > 0) show(at - 1); }
    else return;
    e.preventDefault(); e.stopPropagation();
  };
  el.addEventListener('mousedown', (e) => { if (e.target === el) WR.close(); });
  window.addEventListener('keydown', onKey, true);
  const before = document.activeElement;
  WR.el = el;
  WR.close = () => {
    window.removeEventListener('keydown', onKey, true);
    el.remove(); cleanup.forEach((f) => f());
    WR.el = null; WR.close = null;
    if (before && before.isConnected) before.focus();
  };
  document.body.append(el);
  show(0);
  next.focus();
}
// The share picture: 1080×1350 PNG in the theme's accent colours. Covers come through Cloudwave's
// own /img, so the canvas stays readable; a cover that fails to load is just left out.
async function wrapPicture(w) {
  const cs = getComputedStyle(document.body);
  const v = (name, d) => cs.getPropertyValue(name).trim() || d;
  const ac = v('--accent', '#ff5a1f'), ac2 = v('--accent-2', '#ff2e93'), fg = v('--accent-fg', '#fff');
  const font = cs.fontFamily || 'Segoe UI, sans-serif';
  try { await document.fonts.ready; } catch { /* system font */ }
  const load = (src) => new Promise((res) => {
    if (!src) return res(null);
    const im = new Image(), t = setTimeout(() => res(null), 4000);
    im.onload = () => { clearTimeout(t); res(im); };
    im.onerror = () => { clearTimeout(t); res(null); };
    im.src = src;
  });
  const A = w.artists[0];
  const av = A ? await load(artUrl(A.av, 't500x500')) : null;
  const W = 1080, H = 1350, P = 96;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d');
  const g = x.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, ac); g.addColorStop(1, ac2);
  x.fillStyle = g; x.fillRect(0, 0, W, H);
  const glow = x.createRadialGradient(W * 0.15, H * 0.08, 0, W * 0.15, H * 0.08, W * 0.9);
  glow.addColorStop(0, 'rgba(255,255,255,.22)'); glow.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = glow; x.fillRect(0, 0, W, H);
  x.fillStyle = fg; x.strokeStyle = fg; x.textBaseline = 'alphabetic';
  const setFont = (wt, px) => { x.font = `${wt} ${px}px ${font}`; };
  const fit = (s, max) => {
    s = String(s || '');
    if (x.measureText(s).width <= max) return s;
    const ch = Array.from(s);
    let lo = 0, hi = ch.length;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (x.measureText(ch.slice(0, m).join('') + '…').width <= max) lo = m; else hi = m - 1; }
    return ch.slice(0, lo).join('').trimEnd() + '…';
  };
  const text = (s, px, wt, X, Y, alpha = 1, max = W - P - X) => { setFont(wt, px); x.globalAlpha = alpha; x.fillText(fit(s, max), X, Y); x.globalAlpha = 1; };
  text(`Cloudwave Wrapped ${w.year}`, 44, 600, P, 170, 0.9);
  const mins = Math.round(w.ms / 6e4).toLocaleString();
  let px = 210;
  setFont(800, px);
  while (px > 80 && x.measureText(mins).width > W - 2 * P) setFont(800, (px -= 10));
  x.fillText(mins, P, 400);
  text(Math.round(w.ms / 6e4) === 1 ? 'minute of music' : 'minutes of music', 54, 500, P, 480);
  let y = 560;
  if (A) {
    const D = 170, cx = P + D / 2, cy = y + D / 2;
    x.save(); x.beginPath(); x.arc(cx, cy, D / 2, 0, Math.PI * 2); x.closePath(); x.clip();
    if (av) { x.drawImage(av, P, y, D, D); } else { x.globalAlpha = 0.2; x.fillRect(P, y, D, D); x.globalAlpha = 1; setFont(700, 64); x.textAlign = 'center'; x.fillText((Array.from(A.name || '?')[0] || '?').toUpperCase(), cx, cy + 22); x.textAlign = 'left'; }
    x.restore();
    text('Top artist', 34, 500, P + D + 40, y + 62, 0.8);
    text(A.name || 'Unknown artist', 64, 700, P + D + 40, y + 138);
    y += D + 90;
  }
  if (w.songs.length) {
    text('Top songs', 34, 500, P, y, 0.8);
    y += 66;
    w.songs.forEach((s, i) => {
      text(String(i + 1), 40, 700, P, y, 0.75);
      setFont(600, 40);
      const room = W - 2 * P - 64, title = fit(s.t || 'Unknown song', s.a ? room * 0.68 : room);
      x.fillText(title, P + 64, y);
      const used = x.measureText(title).width;
      if (s.a && room - used > 120) text(' · ' + s.a, 34, 500, P + 64 + used, y, 0.75, room - used);
      y += 62;
    });
  }
  const cols = [['Plays', w.plays.toLocaleString()], ['Songs', w.songCount.toLocaleString()], w.streak > 1 ? ['Streak', `${w.streak} days`] : ['Days', w.listened.toLocaleString()]];
  const cw = (W - 2 * P) / 3;
  cols.forEach(([l, val], i) => { text(l, 30, 500, P + i * cw, H - 130, 0.8, cw - 20); text(val, 52, 700, P + i * cw, H - 72, 1, cw - 20); });
  return new Promise((res) => c.toBlob(res, 'image/png'));
}
// Settings → Account: your listening on this PC.
function statsSection() {
  const box = h('div', { class: 'stats' });
  const paint = () => {
    statsAppTick();
    const d = STATS.d;
    if (!d) { box.replaceChildren(h('h4', { text: 'Your stats' }), h('p', { class: 'help', text: S.me ? 'Your stats couldn’t be read right now; reopen Settings in a moment.' : 'Stats appear here once you’re signed in.' })); return; }
    let week = 0;
    for (let i = 0; i < 7; i++) week += d.days[dayKey(new Date(Date.now() - i * 864e5))] || 0;
    // tiles round to whole hours past 10 h (the exact time is in the tooltip)
    const short = (ms) => (ms >= 36e6 ? `${Math.floor(ms / 36e5).toLocaleString()} hours` : fmtHours(ms));
    const tile = (icon, label, value, exact) => h('div', { class: 'stat-tile', title: exact || null }, h('span', { class: 'stat-ic' }, ic(icon)), h('div', {}, h('b', { text: value }), h('span', { text: label })));
    const songs = Object.entries(d.tracks).filter(([, v]) => v.n > 0).sort((a, b) => b[1].n - a[1].n || b[1].ms - a[1].ms).slice(0, 5);
    const artists = Object.entries(d.artists).filter(([, v]) => v.ms >= 60000).sort((a, b) => b[1].ms - a[1].ms).slice(0, 5);
    const playTop = async (i) => {
      try {
        const list = await hydrate(songs.map(([id]) => ({ id: Number(id) })));
        const idx = list.findIndex((t) => String(t.id) === songs[i][0]);
        playFrom(list, Math.max(0, idx), { name: 'Your most played' });
      } catch (e) { toast('Couldn’t play that: ' + e.message, true); }
    };
    const songRow = ([id, v], i) => h('button', { class: 'stat-row', title: 'Play', onclick: () => playTop(i), oncontextmenu: (e) => trackMenu(e, { id }) },
      h('span', { class: 'stat-rank', text: String(i + 1) }), imgEl(artUrl(v.art, 'large'), 'stat-art'),
      h('div', { class: 'stat-meta' }, h('b', { text: v.t || 'Unknown song' }), h('span', { text: v.a })),
      h('span', { class: 'stat-num', text: `${v.n} play${v.n === 1 ? '' : 's'}` }));
    const artistRow = ([id, v], i) => h('button', { class: 'stat-row', title: 'Open profile', onclick: () => { closeModal(); go({ v: 'user', id: Number(id) }); } },
      h('span', { class: 'stat-rank', text: String(i + 1) }), imgEl(artUrl(v.av, 'large'), 'stat-art round'),
      h('div', { class: 'stat-meta' }, h('b', { text: v.name || 'Unknown artist' }), h('span', { text: `${v.n} play${v.n === 1 ? '' : 's'}` })),
      h('span', { class: 'stat-num', text: fmtHours(v.ms) }));
    const empty = (t) => h('p', { class: 'stat-empty', text: t });
    box.replaceChildren(
      h('h4', { text: 'Your stats' }),
      h('p', { class: 'help', text: `Counted on this PC since ${new Date(d.since).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })}. Never sent anywhere.` }),
      h('div', { class: 'stat-tiles' },
        tile('clock', 'in Cloudwave', short(d.appMs), fmtHours(d.appMs)),
        tile('disc', 'listening', short(d.listenMs), fmtHours(d.listenMs)),
        tile('play', 'songs played', Math.floor(d.plays).toLocaleString()),
        tile('sparkle', 'this week', short(week), fmtHours(week))),
      h('div', { class: 'stat-cols' },
        h('div', {}, h('div', { class: 'stat-head', text: 'Most played songs' }), ...(songs.length ? songs.map(songRow) : [empty('Songs show up here after you’ve heard 30 seconds of them.')])),
        h('div', {}, h('div', { class: 'stat-head', text: 'Top artists' }), ...(artists.length ? artists.map(artistRow) : [empty('Artists show up after a minute of listening.')]))),
      h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: `Wrapped ${wrapYear()}` }), h('span', { text: 'Your year in music: minutes listened, top songs, top artist and a picture to share.' })),
        h('button', { class: 'btn small', onclick: () => { const Y = wrapYear(); closeModal(); openWrapped(Y); } }, ic('sparkle'), 'Open Wrapped')),
      h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Reset stats' }), h('span', { text: 'Starts counting from zero. Your ratings, likes and playlists aren’t touched.' })),
        h('button', { class: 'btn small', onclick: async () => {
          if (!(await confirmDialog('Reset your stats?', 'Time in Cloudwave, listening time, plays and your top songs and artists go back to zero. This can’t be undone.', 'Reset', true))) return;
          await saveStats();
          const fresh = statsBlank();
          try { await post('/stats', fresh); } catch (e) { return toast('Couldn’t reset your stats: ' + e.message, true); }
          statsPending.clear(); STATS.d = fresh; STATS.add = statsBlank(); STATS.loaded = true; STATS.cur = null;
          paint();
          toast('Stats reset');
        } }, 'Reset')));
  };
  paint();
  return box;
}
const DISCORD_STATUS = {
  off: ['', 'Off'],
  connected: ['ok', 'Connected to Discord'],
  no_discord: ['warn', 'Discord isn’t running — it connects automatically once Discord is open'],
  rejected: ['warn', 'Discord didn’t accept the status — check the Application ID'],
};
function discordStatusText() {
  if (discordStatus.startsWith('error:')) return ['warn', 'Discord said: ' + discordStatus.slice(6) + ' — check the Application ID'];
  if (!S.set.discord) return DISCORD_STATUS.off;
  if (!DISCORD_ID.test(S.set.discordId || '')) return ['warn', 'Paste your Application ID below to start'];
  return DISCORD_STATUS[discordStatus] || ['', 'Waiting for a song to play…'];
}
function discordTab(body) {
  const status = h('div', { class: 'dc-status' });
  const paint = () => { const [cls, txt] = discordStatusText(); status.className = 'dc-status ' + cls; status.textContent = txt; };
  const idIn = h('input', { class: 'field', inputmode: 'numeric', maxlength: '21', placeholder: 'e.g. 1234567890123456789', value: S.set.discordId || '', spellcheck: 'false' });
  idIn.addEventListener('input', () => {
    const v = idIn.value.replace(/\D/g, '').slice(0, 21);
    if (v !== idIn.value) idIn.value = v;
    idIn.classList.toggle('bad', v !== '' && !DISCORD_ID.test(v));
    if (DISCORD_ID.test(v) || v === '') { S.set.discordId = v; saveSettings(); discordStatus = 'pending'; discordUpdate(); }
    paint();
  });
  const step = (n, ...kids) => h('li', null, ...kids);
  body.append(
    h('h3', { text: 'Discord status' }),
    h('p', { class: 'help', text: 'Show what you’re listening to on your Discord profile: “Listening to” and the name you pick in the setup below, with the song, artist, cover and a Listen on SoundCloud button. Cloudwave talks only to the Discord app on this PC. The status clears while music is paused.' }),
    toggleRow('Show what I’m listening to', 'Your Discord friends will see the song you’re playing.', 'discord', () => { discordStatus = S.set.discord ? 'pending' : 'off'; discordUpdate(); paint(); }),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Application ID' }), h('span', { text: 'From your Discord application (one-time setup below).' })), idIn),
    status,
    h('h4', { text: 'One-time setup (about a minute)' }),
    h('ol', { class: 'dc-steps' },
      step(1, 'Open the ', h('a', { href: '#', text: 'Discord Developer Portal', onclick: (e) => { e.preventDefault(); sendIpc('open:https://discord.com/developers/applications'); } }), ' and sign in with your Discord account.'),
      step(2, 'Click ', h('b', { text: 'New Application' }), ' and name it whatever you want — the name is what your friends see after “Listening to”.'),
      step(3, 'On the General Information page, copy the ', h('b', { text: 'Application ID' }), ' and paste it above. Nothing else to set up — covers come from SoundCloud.')),
  );
  paint();
  discordTab.paint = paint;
}
// ---- Keyboard shortcuts: the settings page (lookup and names are with KEY_ACTIONS) ----------
function keysTab(body) {
  const list = h('div', { class: 'keys-list' });
  const note = h('p', { class: 'help keys-note', role: 'status' });
  const resetAll = h('button', { class: 'btn small', onclick: () => { stop(); S.set.keys = {}; keysChanged(); say('All shortcuts are back to how they came.'); paint(); } }, 'Reset all');
  let cap = null; // the action waiting for its new key
  const say = (t) => { note.textContent = t; };
  // while waiting: any key press is taken here, before the rest of Cloudwave sees it
  const onCapKey = (e) => {
    if (!list.isConnected) { stop(); return; } // the settings were closed meanwhile
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.repeat) return;
    if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey) { stop(); say(''); paint(); return; }
    if (e.metaKey) { say('Shortcuts with the Windows key belong to Windows. Try another key.'); return; }
    const k = chordOf(e);
    if (!k) return; // a modifier on its own: wait for the key that goes with it
    if (keyBlocked(k)) { say(`${chordLabel(k)} can’t be a shortcut. Try another key, or press Esc to cancel.`); return; }
    const id = cap, moved = [];
    for (const a of KEY_ACTIONS) {
      if (a.id === id || !keysOf(a.id).includes(k)) continue;
      setKeys(a.id, keysOf(a.id).filter((x) => x !== k));
      moved.push(`“${a.label}”`);
    }
    setKeys(id, [k]);
    stop();
    keysChanged();
    say(`${KEY_BY_ID.get(id).label}: ${chordLabel(k)}` + (moved.length ? `. It was taken from ${moved.join(' and ')}.` : '.'));
    paint();
  };
  // a click anywhere else cancels; a click on another shortcut starts waiting for that one instead
  // (its own handler repaints, so the row it was clicked in isn't replaced under the click)
  const onCapClick = (e) => {
    const chip = e.target.closest('.key-chip');
    if (chip && chip.classList.contains('capturing')) return;
    stop();
    if (!chip || chip.classList.contains('fixed')) { say(''); paint(); }
  };
  function start(id) {
    stop();
    cap = id; keyCapturing = true;
    window.addEventListener('keydown', onCapKey, true);
    window.addEventListener('click', onCapClick, true);
    say(`Press the new key for “${KEY_BY_ID.get(id).label}”, with Ctrl, Alt or Shift if you like. Esc cancels.`);
    paint();
    const chip = list.querySelector('.key-chip.capturing');
    if (chip) chip.focus();
  }
  function stop() {
    if (!keyCapturing && !cap) return;
    cap = null; keyCapturing = false;
    window.removeEventListener('keydown', onCapKey, true);
    window.removeEventListener('click', onCapClick, true);
  }
  function row(a) {
    const keys = keysOf(a.id), waiting = cap === a.id, changed = keyChanged(a.id);
    const chip = h('button', { class: 'key-chip' + (waiting ? ' capturing' : '') + (keys.length ? '' : ' none'), title: waiting ? 'Press a key (Esc cancels)' : 'Change this shortcut', onclick: () => (waiting ? null : start(a.id)) },
      ...(waiting ? [h('span', { text: 'Press a key…' })] : keys.length ? keys.map((k) => h('kbd', { text: chordLabel(k) })) : [h('span', { text: 'Not set' })]));
    const reset = h('button', { class: 'btn small key-reset', title: 'Back to ' + KEY_BY_ID.get(a.id).keys.map((k) => chordLabel(k)).join(' or '), onclick: () => {
      stop();
      // the original key comes back to this action, so it's taken from any other that had it
      const moved = new Set();
      for (const k of a.keys) for (const b of KEY_ACTIONS) if (b.id !== a.id && keysOf(b.id).includes(k)) { setKeys(b.id, keysOf(b.id).filter((x) => x !== k)); moved.add(`“${b.label}”`); }
      setKeys(a.id, a.keys.slice());
      keysChanged();
      say(`${a.label}: back to ${a.keys.map((k) => chordLabel(k)).join(' or ')}` + (moved.size ? `. It was taken from ${[...moved].join(' and ')}.` : '.'));
      paint();
    } }, 'Reset');
    reset.hidden = !changed;
    return h('div', { class: 'key-row' + (changed ? ' changed' : '') }, h('span', { class: 'key-lbl', text: a.label }), chip, reset);
  }
  function paint() {
    list.replaceChildren(...KEY_ACTIONS.map(row),
      h('div', { class: 'key-row fixed' }, h('span', { class: 'key-lbl', text: 'Close dialogs, menus and immersive mode' }), h('span', { class: 'key-chip fixed', title: 'This one can’t be changed' }, h('kbd', { text: 'Esc' })), h('span')));
    // Reset all only when more than one shortcut was changed (one has its own Reset)
    resetAll.hidden = KEY_ACTIONS.filter((a) => keyChanged(a.id)).length < 2;
  }
  body.append(
    h('div', { class: 'keys-head' }, h('h3', { text: 'Keyboard shortcuts' }), resetAll),
    h('p', { class: 'help', text: 'Click a shortcut, then press the new key. A key that another shortcut uses moves to this one. Media keys on your keyboard work too.' }),
    note, list);
  paint();
}
function aboutTab(body) {
  const li = (t) => h('li', { text: t, style: 'margin:6px 0;color:var(--fg-dim)' });
  const checkBtn = h('button', { class: 'btn small', onclick: async () => {
    checkBtn.disabled = true;
    await checkForUpdates(true);
    checkBtn.disabled = false;
  } }, ic('download'), 'Check now');
  body.append(
    h('h3', { text: S.version ? `Cloudwave v${S.version}` : 'Cloudwave' }),
    h('p', { class: 'help', text: 'A native Rust desktop client for SoundCloud.' }),
    h('h4', { text: 'Updates' }),
    toggleRow('Check for updates when Cloudwave starts', 'Asks GitHub for new releases and shows what changed. Nothing is installed unless you click Update now.', 'updates'),
    h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', { text: 'Check for updates' }), h('span', { text: 'Updates are verified against the checksum GitHub publishes before they’re installed.' })), checkBtn),
    h('h4', { text: 'Ad-free by design' }),
    h('p', { class: 'help', text: 'Cloudwave never loads SoundCloud’s web player, ad SDKs or trackers — it talks to the API directly, so banner, video and audio ads are simply never requested.' }),
    h('h4', { text: 'Security' }),
    h('ul', { style: 'padding-left:18px;margin:0;font-size:13px' },
      li('You sign in on SoundCloud’s own page in an isolated browser profile; Cloudwave never sees your password.'),
      li('Your session token stays inside the Rust core and is encrypted at rest with Windows DPAPI. The interface never has access to it.'),
      li('The interface can only call read-only API endpoints plus likes; playlist edits happen solely inside the rating engine.'),
      li('Audio and artwork are fetched only from SoundCloud’s CDN hosts over HTTPS; everything else is refused.'),
      li('Strict Content-Security-Policy: no remote or inline scripts, and all track text is rendered as plain text.'),
      li('No telemetry, no analytics. Cloudwave only talks to SoundCloud, plus GitHub to check for updates (you can turn that off above).')),
  );
}

// =============================================================================================
// Updates: checked once at startup. The backend only asks this project's GitHub releases, and
// installs a release only after checking its size and SHA-256 against what GitHub published.
// =============================================================================================
const UPD = { open: false, onRestartFail: null };
const NOTE_LINK = /^https:\/\/(github\.com|soundcloud\.com)\//;
// Release notes are Markdown; this renders the few constructs they use as plain DOM text (no
// HTML is ever interpreted). Links open in the browser only if they point to GitHub/SoundCloud.
function mdInline(s) {
  const out = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0, m;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index));
    if (m[1] != null) out.push(h('b', { text: m[1] }));
    else if (m[2] != null) out.push(h('code', { text: m[2] }));
    else if (NOTE_LINK.test(m[4])) { const url = m[4]; out.push(h('a', { href: '#', text: m[3], title: url, onclick: (e) => { e.preventDefault(); sendIpc('open:' + url); } })); }
    else out.push(m[3]);
    last = re.lastIndex;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}
function mdBlocks(md) {
  const nodes = [];
  let list = null, para = null;
  const lines = String(md || '').replace(/\r\n?/g, '\n').replace(/<\/?[a-zA-Z][^>]*>/g, '').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    let m;
    if (!line) { list = null; para = null; continue; }
    if ((m = /^#{1,6}\s+(.*)$/.exec(line))) { list = null; para = null; nodes.push(h('h5', null, ...mdInline(m[1]))); continue; }
    if ((m = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line))) {
      para = null;
      if (!list) { list = h('ul'); nodes.push(list); }
      list.append(h('li', null, ...mdInline(m[1])));
      continue;
    }
    if (list && /^\s{2,}\S/.test(raw)) { list.lastChild.append(' ', ...mdInline(line)); continue; } // wrapped bullet
    list = null;
    if (!para) { para = h('p'); nodes.push(para); } else para.append(' ');
    para.append(...mdInline(line));
  }
  return nodes;
}
const fmtMB = (n) => (n / 1048576).toFixed(1) + ' MB';
const fmtDay = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); };
function showUpdate(info) {
  if (UPD.open) return;
  UPD.open = true;
  const rel = Array.isArray(info.releases) ? info.releases : [];
  const page = String(info.page || '');
  let busy = false, finished = false;
  const notes = h('div', { class: 'upd-notes', tabindex: '0' },
    ...rel.map((r) => h('section', { class: 'upd-rel' },
      h('div', { class: 'upd-rel-head' }, h('b', { text: r.name || r.tag }), h('span', { text: fmtDay(r.date) })),
      ...mdBlocks(r.body))),
    h('button', { class: 'upd-link', onclick: () => sendIpc('open:' + page) }, ic('ext'), `View ${info.latest} on GitHub`));
  const bar = h('i');
  const status = h('span', { class: 'upd-status' });
  const prog = h('div', { class: 'upd-progress', hidden: true }, h('div', { class: 'upd-bar' }, bar), status);
  const n = rel.length;
  const hero = h('div', { class: 'upd-hero' },
    h('div', { class: 'upd-badge' }, ic('download')),
    h('div', { class: 'upd-hero-t' },
      h('b', { text: `Cloudwave ${info.latest} is ready` }),
      h('span', { text: `You have v${info.current}${n > 1 ? ` · ${n} updates since then` : ''}${info.size ? ` · ${fmtMB(info.size)}` : ''}` })));
  const later = h('button', { class: 'btn', text: 'Later' });
  const now = h('button', { class: 'btn primary' }, ic('download'), info.can_install ? 'Update now' : 'Get it on GitHub');
  const close = openDialog('Update available', [hero, notes, prog], [later, now], 'upd-pop', () => {
    if (busy) return false;
    UPD.open = false;
    return true;
  });
  later.onclick = () => close();
  now.onclick = async () => {
    if (finished) return;
    if (!info.can_install) { sendIpc('open:' + page); return; }
    busy = true; now.disabled = true; later.disabled = true;
    prog.hidden = false; prog.classList.remove('err');
    bar.style.width = '0%';
    status.textContent = 'Downloading…';
    const tick = setInterval(async () => {
      try {
        const p = await getJSON('/update/progress');
        if (p.total > 0) { bar.style.width = Math.min(100, (p.done / p.total) * 100).toFixed(1) + '%'; status.textContent = `Downloading… ${fmtMB(p.done)} of ${fmtMB(p.total)}`; }
      } catch { /* next tick */ }
    }, 250);
    try {
      await post('/update/install', {});
      clearInterval(tick);
      finished = true;
      bar.style.width = '100%';
      status.textContent = `${info.latest} installed. Restarting Cloudwave…`;
      UPD.onRestartFail = () => {
        busy = false;
        status.textContent = `${info.latest} is installed. Close and reopen Cloudwave to start using it.`;
        later.disabled = false; later.textContent = 'Close';
      };
      // save the song you're on and your stats first (as "Exit" does), so the restart loses nothing
      statsAppTick();
      await Promise.all([saveUntilClose(), new Promise((r) => setTimeout(r, 700))]);
      sendIpc('update-restart');
    } catch (e) {
      clearInterval(tick);
      busy = false; now.disabled = false; later.disabled = false;
      prog.classList.add('err');
      status.textContent = e.message || String(e);
      now.replaceChildren(ic('download'), 'Try again');
    }
  };
}
async function checkForUpdates(manual) {
  try {
    const info = await getJSON('/update/check');
    if (info.newer) showUpdate(info);
    else if (manual) toast(`You’re on the latest version (v${info.current})`);
    return info;
  } catch (e) {
    if (manual) toast('Couldn’t check for updates: ' + e.message, true);
    else logUi('update check failed: ' + (e.message || e));
    return null;
  }
}

// =============================================================================================
// Gate (sign-in)
// =============================================================================================
function showGate(msg) {
  document.body.classList.add('gated');
  const st = $('#gate-status');
  st.textContent = msg || '';
  st.classList.remove('err');
  $('#gate-login').disabled = false;
}
function gateStatus(msg, err) { const st = $('#gate-status'); st.textContent = msg; st.classList.toggle('err', !!err); }
// Signed in, but SoundCloud couldn't be reached at start (VPN reconnecting, Wi-Fi waking up): keep
// trying by itself instead of asking to sign in again. "Sign in" stays available meanwhile.
const RETRY_WAIT = [3, 5, 10, 20, 30];
async function retrySession(n) {
  if (S.me) return;
  if (!n) showGate('Couldn’t reach SoundCloud. Trying again…');
  await new Promise((r) => setTimeout(r, RETRY_WAIT[Math.min(n, RETRY_WAIT.length - 1)] * 1000));
  if (S.me) return;
  let s = null;
  try { s = await getJSON('/session'); } catch { /* backend busy */ }
  if (S.me) return;
  if (s && s.logged_in) return startApp(s.me);
  const signingIn = $('#gate-login').disabled; // the user clicked "Sign in": leave its status alone
  if (s && !s.has_token) { if (!signingIn) showGate('Your SoundCloud sign-in expired. Please sign in again.'); return; }
  retrySession(n + 1);
}
window.cw = {
  onLogin: async () => {
    gateStatus('Signed in! Loading your library…');
    try { const s = await getJSON('/session'); if (s.logged_in) return startApp(s.me); gateStatus('Signed in, but your profile could not be loaded. Try again.', true); }
    catch (e) { gateStatus('Sign-in failed: ' + e.message, true); }
    $('#gate-login').disabled = false;
  },
  onLoginCancel: () => { if (!S.me) { gateStatus('Sign-in window closed.'); $('#gate-login').disabled = false; } },
  onLoginError: (m) => { gateStatus('Sign-in failed: ' + m, true); $('#gate-login').disabled = false; },
  onMax: (m) => { document.body.classList.toggle('maximized', !!m); setIcon($('#win-max'), m ? 'restore' : 'max'); },
  onFocus: (f) => setFocused(!!f),
  onDiscord: (s) => {
    discordStatus = typeof s === 'string' ? s.slice(0, 200) : 'off';
    if (discordTab.paint && document.body.contains(document.querySelector('.dc-status'))) discordTab.paint();
  },
  onCaptcha: (open) => {
    if (open) toast('SoundCloud wants a quick security check — complete it in the window that just opened.');
  },
  onUpdateRestartFailed: () => { if (UPD.onRestartFail) UPD.onRestartFail(); },
  // mini player buttons (the app shell passes on only these fixed commands)
  onTray: (c) => {
    if (typeof c !== 'string') return;
    if (c === 'play') togglePlay();
    else if (c === 'next') next(false);
    else if (c === 'prev') prev();
    else if (c === 'state') trayState();
    else if (c === 'exit') quitApp();
    else if (c.startsWith('seek:')) { const r = Number(c.slice(5)); if (r >= 0 && r <= 1) seekTo(r * curDur()); }
  },
  onAutostartFailed: () => toast('Couldn’t change Windows’ startup apps', true),
  // the window went to the tray: the first time ever, Windows shows where it went
  onTrayHidden: () => {
    if (!S.set.trayTipSeen) { S.set.trayTipSeen = true; saveSettings(); sendIpc('tray-tip'); }
  },
};
// The song you're on and the stats, before Cloudwave closes or restarts (waits 1.5 s at most).
function saveUntilClose() {
  flushSettings();
  return Promise.race([Promise.all([saveLast(true), saveStats(true)]), new Promise((r) => setTimeout(r, 1500))]);
}
async function quitApp() {
  statsAppTick();
  await saveUntilClose();
  sendIpc('quit');
}
function setFocused(f) {
  if (f === focused && document.body.classList.contains('focused') === f) return;
  focused = f;
  document.body.classList.toggle('focused', f);
  wakeViz();
}

async function startApp(me) {
  if (S.me) return; // already started (a background retry and "Sign in" can both arrive)
  S.me = me;
  const deleted = store.get(accountKey('cw.deletedPlaylists'), []);
  deletedPlaylists = new Set(Array.isArray(deleted) ? deleted.map(String) : []);
  unavailablePlaylists.clear();
  S.folders = sanitizeFolders(store.get(accountKey('cw.folders'), []));
  document.body.classList.remove('gated');
  const av = $('#avatar');
  if (me.avatar_url) av.src = artUrl(me.avatar_url, 'large');
  $('#username').textContent = me.username || '';
  paintLikes();
  statsStart();
  STATS.ready = loadStats();
  await loadRatings();
  loadLiked();
  paintBell();
  loadNotifs(true);
  loadPlan();
  applySpeed();
  applyUsage();
  loadReposts();
  loadPlaylists();
  const last = await loadLast();
  if (last && !S.current) {
    S.current = last.t;
    S.queue = { name: last.q || '', route: null, tracks: [last.t], order: [0], pos: 0 };
    $('#np-ctx').textContent = last.q || 'Last session';
    // before updateNowPlaying: it saves the last song, and nothing is loaded yet to read a position from
    P.resume = { t: last.t, pos: Number(last.pos) || 0 };
    updateNowPlaying();
    renderQueuePanel();
    // the restored song is the whole queue, so fetch what autoplay plays after it now: "Up next"
    // shows it straight away, like it does once a song starts
    autoplayPrefetch();
  }
  S.history = []; S.hpos = -1;
  go({ v: 'home' });
}

// =============================================================================================
// Wiring
// =============================================================================================
// Ask WebView2 to shed idle caches, then restore its normal budget on interaction.
function watchActivity() {
  let idle = false, timer;
  function active() {
    if (idle) { sendIpc('page-active'); idle = false; }
    clearTimeout(timer);
    timer = setTimeout(() => { idle = true; sendIpc('page-idle'); }, 10000);
  }
  for (const event of ['pointerdown', 'keydown', 'scroll', 'focus', 'resize'])
    window.addEventListener(event, active, { capture: true, passive: true });
  active();
}
function wire() {
  watchActivity();
  // window chrome
  $('#titlebar').addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('button, input, label, a, select')) return;
    if (e.detail === 2) sendIpc('max'); else sendIpc('drag');
  });
  $$('.rz').forEach((r) => r.addEventListener('mousedown', (e) => { if (e.button === 0) { e.preventDefault(); sendIpc('resize:' + r.dataset.dir); } }));
  $('#win-min').onclick = () => sendIpc('min');
  $('#win-max').onclick = () => sendIpc('max');
  // stats are saved first (briefly: closing never waits more than 1.5 s for it); with the tray on
  // the window just hides, so there's nothing to wait for
  $('#win-close').onclick = async () => {
    statsAppTick();
    if (trayOn()) { saveLast(); saveStats(); sendIpc('close'); return; }
    await saveUntilClose();
    sendIpc('close');
  };

  // nav
  $('#nav-back').onclick = () => { if (S.hpos > 0) { S.hpos--; go(S.history[S.hpos], false, false); } };
  $('#nav-fwd').onclick = () => { if (S.hpos < S.history.length - 1) { S.hpos++; go(S.history[S.hpos], false, false); } };
  $('#nav-home').onclick = () => go({ v: 'home' });
  $$('.sb-link').forEach((b) => b.onclick = () => go({ v: b.dataset.route }));
  $('.sb-item[data-route="liked"]').dataset.key = 'liked';
  $('.sb-item[data-route="liked"]').onclick = () => go({ v: 'liked' });
  $('#sb-lib').onclick = toggleLibrary;
  setupLibraryGroups();
  setupLibraryGrip();
  new ResizeObserver(() => fitLayout()).observe(document.body); // window size and UI scale changes
  const doSearch = debounce((q) => {
    if (!S.me) return;
    if (S.route.v !== 'search') { go({ v: 'search', q }); return; }
    if ((S.route.q || '') === q) return; // Enter right after the search already ran
    // Typing refines the search you're on: this history entry follows it (one entry, not one per
    // pause), and pages opened from the old query are dropped, so Back shows what you searched.
    const r = { v: 'search', q, tab: S.route.tab };
    if (S.hpos >= 0) { S.history[S.hpos] = r; S.history.length = S.hpos + 1; }
    searchTyping = true;
    go(r, false, false);
  }, 350);
  $('#search').addEventListener('input', (e) => doSearch(e.target.value.slice(0, 200)));
  $('#search').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(e.target.value.slice(0, 200)); });
  $('#open-settings').onclick = () => openSettings();
  $('#open-notifs').onclick = () => toggleNotifPop();
  // new notifications: every few minutes while the window is shown, and when it's shown again
  setInterval(() => { if (!document.hidden) loadNotifs(true); }, NOTIF_POLL);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - NOTIF.at > NOTIF_POLL) loadNotifs(true); });
  $('#userchip').onclick = () => { if (S.me) go({ v: 'user', id: S.me.id }); };
  $('#sb-new').onclick = (e) => {
    if (!S.me) return;
    e.stopPropagation();
    showMenu(e, [
      menuItem('plus', 'Create playlist', () => newPlaylistDialog()),
      menuItem('folder', 'Create folder', () => createFolderDialog()),
    ]);
  };
  setupFolderDrop($('#sb-pl-group'), null);
  $('#gate-login').onclick = () => { $('#gate-login').disabled = true; gateStatus('Complete sign-in in the SoundCloud window…'); sendIpc('login'); };

  // player
  $('#btn-play').onclick = togglePlay;
  $('#btn-next').onclick = () => next(false);
  $('#btn-prev').onclick = prev;
  $('#btn-shuffle').onclick = () => setShuffle(!S.set.shuffle);
  $('#btn-repeat').onclick = cycleRepeat;
  $('#btn-repost').onclick = () => toggleRepost(S.current);
  $('#btn-comment').onclick = () => (CM.composer ? closeComposer(true) : openComposer());
  // the bubble sits inside the seek bar: its clicks are its own, not seeks
  $('#cm-pop').addEventListener('pointerdown', (e) => e.stopPropagation());
  $('#cm-pop').addEventListener('pointerenter', () => { CM.hover = true; clearTimeout(CM.popTimer); });
  $('#cm-pop').addEventListener('pointerleave', () => { CM.hover = false; hideCmPopSoon(); });
  // clicking elsewhere closes an empty composer (one with text stays until Esc or ×)
  document.addEventListener('click', (e) => { if (CM.composer && !e.target.closest('.cm-compose, #btn-comment')) closeComposer(false); });
  $('#pl-like').onclick = $('#np-like').onclick = playerLike;
  $('#btn-mute').onclick = () => { S.set.muted = !S.set.muted; paintVolume(); saveSettings(); };
  $('#btn-eq').onclick = () => openSettings('audio');
  // shows or hides what's on screen: opening it by hand works even on a window too narrow for it
  $('#btn-np').onclick = () => { const open = !npShown(); S.set.npOpen = open; npPeek = open; saveSettings(); applyAppearance(); };
  $('#btn-queue').onclick = () => go({ v: 'queue' });
  $('#np-openq').onclick = () => go({ v: 'queue' });
  $('#np-close').onclick = () => { S.set.npOpen = false; npPeek = false; saveSettings(); applyAppearance(); };
  $('#btn-immersive').onclick = toggleImmersive;
  // the app shell shows the small always-on-top player and hides this window (music keeps going)
  $('#btn-mini').onclick = () => { trayState(); sendIpc('mini'); };
  $('#imm-close').onclick = toggleImmersive;
  $('#disc').onclick = toggleImmersive;
  bindPlayerMenus();
  const goArtist = () => { const t = S.current; if (t && t.user) go({ v: 'user', id: t.user.id }); };
  $('#pl-artist').onclick = goArtist;
  $('#np-artist').onclick = goArtist;
  $('#pl-title').onclick = () => { if (S.queue.route) go(S.queue.route); };

  const tip = $('#seek-tip');
  hSlider($('#seek'), {
    onMove: (r) => { seekDrag = r; updateProgress(); },
    onCommit: (r) => { seekDrag = null; seekTo(r * curDur()); updateProgress(); },
    onHover: (r) => { tip.textContent = fmtTime(r * curDur() * 1000); tip.style.left = r * 100 + '%'; },
  });
  hSlider($('#vol'), { onMove: setVolume });
  $('#vol').addEventListener('wheel', (e) => { e.preventDefault(); setVolume(S.set.volume + (e.deltaY < 0 ? 0.05 : -0.05)); }, { passive: false });

  // stars bound to the current track
  const curStars = (sel, size) => $(sel).replaceWith(Object.assign(starsEl(() => ratingOf(S.current), (n) => rate(S.current, n), size, 'cur'), { id: sel.slice(1) }));
  curStars('#pl-stars', '');
  curStars('#np-stars', 'big');
  curStars('#imm-stars', 'huge');

  // menus / keys
  document.addEventListener('click', (e) => { if (!e.target.closest('#ctxmenu')) closeMenu(); });
  document.addEventListener('contextmenu', (e) => { if (!e.target.closest('input, textarea')) e.preventDefault(); });
  $('#view').addEventListener('scroll', closeMenu, { passive: true });
  document.addEventListener('keydown', onKey);
  window.addEventListener('beforeunload', () => { flushSettings(); statsAppTick(); saveLast(true); saveStats(true); });
  setInterval(() => { if (!audio.paused) saveLast(); }, 15000);
}
let immersiveFs = false;
function toggleImmersive() {
  const on = !document.body.classList.contains('immersive');
  document.body.classList.toggle('immersive', on);
  if (on !== immersiveFs) { sendIpc('fs'); immersiveFs = on; }
  // a hidden canvas keeps its full-screen pixel buffer (tens of MB of GPU memory at 1440p+);
  // drop it, and the next visit sizes it again
  if (!on) { const cv = $('#imm-viz'); cv.width = cv.height = 0; cv._g = null; }
  wakeViz();
}
function onKey(e) {
  const tag = (e.target.tagName || '').toLowerCase();
  const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
  if (e.key === 'Escape') {
    if (!$('#ctxmenu').hidden) return closeMenu();
    if (!$('#modal').hidden) return closeModal();
    if (CM.composer) return closeComposer(true);
    if (document.body.classList.contains('immersive')) return toggleImmersive();
    if (typing) e.target.blur();
    return;
  }
  if (e.metaKey || keyCapturing) return; // Windows-key shortcuts belong to Windows
  const k = chordOf(e);
  if (!k) return;
  const map = keyMap();
  // an exact match first; otherwise Shift is ignored (Shift+L still likes, Shift+↑ still turns
  // the volume up), as long as Shift+that key isn't a shortcut of its own
  const a = map.get(k) || (e.shiftKey ? map.get(k.replace('Shift+', '')) : null);
  if (!a) return;
  if (a.any) {
    if (typing && !e.ctrlKey && !e.altKey) return; // a plain key is text while typing
  } else {
    if (typing || !S.me || document.body.classList.contains('gated')) return;
    // a dialog is asking something: player shortcuts wait until it's answered
    if (document.querySelector('.pop-back, #wrapped')) return;
  }
  e.preventDefault();
  if (a.once && e.repeat) return;
  runKey(a.id);
}
function runKey(id) {
  const rated = /^rate([0-5])$/.exec(id);
  if (rated) { if (S.current) rate(S.current, Number(rated[1])); return; }
  switch (id) {
    case 'play': togglePlay(); break;
    case 'seekFwd': seekTo(audio.currentTime + 5); break;
    case 'seekBack': seekTo(audio.currentTime - 5); break;
    case 'seekFwdBig': seekTo(audio.currentTime + 30); break;
    case 'seekBackBig': seekTo(audio.currentTime - 30); break;
    case 'volUp': setVolume(S.set.volume + 0.05); break;
    case 'volDown': setVolume(S.set.volume - 0.05); break;
    case 'next': next(false); break;
    case 'prev': prev(); break;
    case 'like': toggleLike(S.current); break;
    case 'repost': if (S.current) toggleRepost(S.current); break;
    case 'comment': openComposer(); break;
    case 'shuffle': setShuffle(!S.set.shuffle); break;
    case 'repeat': cycleRepeat(); break;
    case 'mute': $('#btn-mute').click(); break;
    case 'immersive': toggleImmersive(); break;
    case 'np': $('#btn-np').click(); break;
    case 'search': $('#search').focus(); $('#search').select(); break;
    case 'settings': openSettings(); break;
    case 'back': $('#nav-back').click(); break;
    case 'fwd': $('#nav-fwd').click(); break;
  }
}

async function boot() {
  await applyAppearance();
  wire();
  paintVolume();
  paintKeyHints(); // tooltips with your shortcuts (also paints repeat)
  loadKeyLayout();
  $('#btn-shuffle').classList.toggle('on', !!S.set.shuffle);
  $('#btn-np').classList.toggle('on', npShown());
  renderNpInfo();
  renderQueuePanel();
  renderRatedSidebar();
  sendTray();
  if (!window.cloudwavePreview) sendAutostart();
  // The native window reports focus via cw.onFocus; these are a fallback inside the webview.
  setFocused(document.hasFocus());
  window.addEventListener('focus', () => setFocused(true));
  window.addEventListener('blur', () => setFocused(false));
  document.addEventListener('visibilitychange', wakeViz);
  updateProgress();
  showGate('Connecting…');
  $('#gate-login').disabled = true;
  let s = null;
  try { s = await getJSON('/session'); } catch { /* backend unavailable */ }
  if (s && typeof s.version === 'string') S.version = s.version.slice(0, 20);
  if (s && s.logged_in) startApp(s.me);
  else if (s && s.has_token) retrySession(0);
  else showGate('');
  // a moment after startup, so it never slows down opening the app
  if (!window.cloudwavePreview && S.set.updates !== false) setTimeout(() => checkForUpdates(false), 2500);
}
boot();
})();
