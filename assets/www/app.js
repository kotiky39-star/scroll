"use strict";
/* «Тушь» — манга онлайн (MangaDex и MangaLib) и офлайн (скачанные главы, импорт CBZ/ZIP/PDF). */

/* ---------------- аккаунты и синхронизация (Supabase) ----------------
 * Максим создаёт проект на supabase.com и вписывает сюда два значения
 * из Project Settings -> API:
 *   SUPABASE_URL      — Project URL, вида https://xxxxxxxx.supabase.co
 *   SUPABASE_ANON_KEY — публичный anon/public ключ (не service_role!)
 * SQL для таблицы и политик доступа — в README.md проекта.
 * Пока строки пустые, приложение работает в гостевом режиме как раньше,
 * а раздел аккаунта честно показывает «Синхронизация ещё не настроена». */
const SUPABASE_URL = "https://juqwksdlxzhhyydudkek.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_GpyKKK0dgOqsH0tPQJKsCg_MlMK2TR5";

const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g,
  c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

/* ---------------- state ---------------- */
const DEFAULT_STATE = {
  library: {},        // mangaId -> meta (+shelf, updatedAt)
  libraryDeleted: {}, // mangaId -> deletedAt (надгробия для синхронизации)
  progress: {},       // mangaId -> {chapterId, chapter, page, pages, updated, updatedAt}
  read: {},           // chapterId -> true
  downloads: {},      // chapterId -> {mangaId, title, chapter, pages, size, cover, updated} (локально)
  imports: [],        // {id, title, pages:[url], size, updated} (локально)
  history: [],        // {id, mangaId, title, cover, chapterId, chapter, page, updatedAt}
  bookmarks: [],      // {id, mangaId, title, cover, chapterId, chapter, page, createdAt}
  bookmarksDeleted: {}, // bookmarkId -> deletedAt
  notes: {},          // chapterId -> {text, mangaId, title, chapter, updatedAt}
  notesDeleted: {},   // chapterId -> deletedAt
  mangaPrefs: {},     // mangaId -> {lang, group, updatedAt}
  knownLatest: {},    // mangaId -> latest chapter number seen
  newChapters: {},    // mangaId -> count of new chapters
  stats: { pages: 0, chapters: 0, seconds: 0, days: {} },
  settings: {
    theme: "black", mode: "rtl", lang: "ru", quality: "data",
    sort: "followedCount", rating: "suggestive", pageFilter: "none", source: "mangadex",
    autoscrollSpeed: 60, incognito: false, dim: 0, autoNext: true
  },
  historyClearedAt: 0, // метка очистки истории для синхронизации
  progressDeleted: {}, // mangaId -> deletedAt
  stateOwnerId: "",    // чей аккаунт владеет локальным состоянием
  settingsUpdatedAt: 0,
  updatedAt: 0
};
let state;
let stateCorruptBackup = false;
const SETTINGS_ENUMS = {
  theme: ["black", "gray", "white"], mode: ["rtl", "ltr", "scroll"],
  lang: ["ru", "en", "both"], quality: ["data", "saver"],
  sort: ["followedCount", "latestUploadedChapter", "createdAt", "year"],
  rating: ["safe", "suggestive", "all"],
  pageFilter: ["none", "sepia", "invert", "contrast"],
  source: ["mangadex", "mangalib", "remanga", "comick", "senkuro",
    "madara:mangaread", "madara:manhuaplus", "madara:zazamanga"]
};
function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function finiteNum(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (fallback || 0);
}
function clampTs(v) {
  const n = finiteNum(v, 0);
  return Math.max(0, Math.min(n, Date.now() + 5 * 60 * 1000));
}
/* Единый санитайзер состояния: локальная загрузка, облако и импорт
 * бэкапа проходят через него, битые типы не отравляют приложение. */
function sanitizeState(raw) {
  const out = JSON.parse(JSON.stringify(DEFAULT_STATE));
  if (!isPlainObject(raw)) return out;
  const dict = (v) => isPlainObject(v) ? v : {};
  ["libraryDeleted", "notesDeleted", "bookmarksDeleted",
   "progressDeleted"].forEach(k => {
    Object.entries(dict(raw[k])).forEach(([id, ts]) => {
      if (id && id !== "__proto__") out[k][id] = clampTs(ts);
    });
  });
  Object.entries(dict(raw.library)).forEach(([id, m]) => {
    if (!id || id === "__proto__" || !isPlainObject(m)) return;
    out.library[id] = Object.assign({}, m, { id,
      updatedAt: clampTs(m.updatedAt || m.updated) });
  });
  Object.entries(dict(raw.progress)).forEach(([id, pr]) => {
    if (!id || id === "__proto__" || !isPlainObject(pr) || !pr.chapterId) return;
    out.progress[id] = Object.assign({}, pr, {
      page: Math.max(0, finiteNum(pr.page)), pages: Math.max(0, finiteNum(pr.pages)),
      updatedAt: clampTs(pr.updatedAt || pr.updated) });
  });
  Object.entries(dict(raw.read)).forEach(([id, v]) => {
    if (id && v === true) out.read[id] = true;
  });
  Object.entries(dict(raw.downloads)).forEach(([id, d]) => {
    if (id && isPlainObject(d) && d.mangaId) out.downloads[id] = d;
  });
  Object.entries(dict(raw.notes)).forEach(([id, n]) => {
    if (id && isPlainObject(n) && typeof n.text === "string") {
      out.notes[id] = Object.assign({}, n, { updatedAt: clampTs(n.updatedAt) });
    }
  });
  Object.entries(dict(raw.mangaPrefs)).forEach(([id, pr]) => {
    if (id && isPlainObject(pr)) {
      out.mangaPrefs[id] = Object.assign({}, pr, { updatedAt: clampTs(pr.updatedAt) });
    }
  });
  ["knownLatest", "newChapters"].forEach(k => {
    Object.entries(dict(raw[k])).forEach(([id, v]) => {
      const n = Number(v);
      if (id && Number.isFinite(n)) out[k][id] = n;
    });
  });
  out.imports = (Array.isArray(raw.imports) ? raw.imports : [])
    .filter(i => isPlainObject(i) && i.id && Array.isArray(i.pages) && i.pages.length)
    .map(i => Object.assign({}, i, { title: String(i.title || "Импорт"),
      pages: i.pages.filter(u => typeof u === "string") }))
    .filter(i => i.pages.length);
  const validEntry = e => isPlainObject(e) && e.mangaId && e.chapterId;
  out.history = (Array.isArray(raw.history) ? raw.history : [])
    .filter(validEntry)
    .map(e => Object.assign({}, e, { updatedAt: clampTs(e.updatedAt) }))
    .slice(0, 200);
  out.bookmarks = (Array.isArray(raw.bookmarks) ? raw.bookmarks : [])
    .filter(e => validEntry(e) && e.id)
    .map(e => Object.assign({}, e, { createdAt: clampTs(e.createdAt) }));
  const st = isPlainObject(raw.stats) ? raw.stats : {};
  out.stats = { pages: Math.max(0, finiteNum(st.pages)),
    chapters: Math.max(0, finiteNum(st.chapters)),
    seconds: Math.max(0, finiteNum(st.seconds)), days: {} };
  Object.entries(dict(st.days)).forEach(([k, d]) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(k) && isPlainObject(d)) {
      out.stats.days[k] = { pages: Math.max(0, finiteNum(d.pages)),
        chapters: Math.max(0, finiteNum(d.chapters)),
        seconds: Math.max(0, finiteNum(d.seconds)) };
    }
  });
  const set = isPlainObject(raw.settings) ? raw.settings : {};
  Object.entries(SETTINGS_ENUMS).forEach(([k, allowed]) => {
    out.settings[k] = allowed.includes(set[k]) ? set[k] : DEFAULT_STATE.settings[k];
  });
  out.settings.autoscrollSpeed =
    Math.min(400, Math.max(10, finiteNum(set.autoscrollSpeed, 60) || 60));
  out.settings.dim = Math.min(0.85, Math.max(0, finiteNum(set.dim)));
  out.settings.incognito = set.incognito === true;
  out.settings.autoNext = set.autoNext !== false;
  out.historyClearedAt = clampTs(raw.historyClearedAt);
  out.settingsUpdatedAt = clampTs(raw.settingsUpdatedAt);
  out.updatedAt = clampTs(raw.updatedAt);
  out.stateOwnerId = typeof raw.stateOwnerId === "string" ? raw.stateOwnerId : "";
  return out;
}
try {
  const rawText = localStorage.getItem("tush.v1");
  state = sanitizeState(rawText ? JSON.parse(rawText) : {});
} catch (e) {
  // Битое состояние не теряем молча: сырьё сохраняется для восстановления.
  try {
    const rawText = localStorage.getItem("tush.v1");
    if (rawText) {
      localStorage.setItem("tush.v1.corrupt." + Date.now(), rawText);
      stateCorruptBackup = true;
    }
  } catch (e2) {}
  state = sanitizeState({});
}
let quotaToastShown = false;
function pruneForQuota() {
  // Сначала жертвуем кэшем каталога, потом старыми надгробиями и днями.
  try {
    Object.keys(localStorage).filter(k => k === "tush.catalogCache")
      .forEach(k => localStorage.removeItem(k));
  } catch (e) {}
  const cutoff = Date.now() - 180 * 86400000;
  ["libraryDeleted", "notesDeleted", "bookmarksDeleted", "progressDeleted"]
    .forEach(k => Object.keys(state[k]).forEach(id => {
      if (state[k][id] < cutoff) delete state[k][id];
    }));
  const days = Object.keys(state.stats.days).sort();
  days.slice(0, Math.max(0, days.length - 400))
    .forEach(k => delete state.stats.days[k]);
}
function save(opts) {
  state.updatedAt = Date.now();
  let ok = true;
  try { localStorage.setItem("tush.v1", JSON.stringify(state)); }
  catch (e) {
    pruneForQuota();
    try { localStorage.setItem("tush.v1", JSON.stringify(state)); }
    catch (e2) {
      ok = false;
      if (!quotaToastShown) {
        quotaToastShown = true;
        setTimeout(() => toast("Память приложения переполнена: " +
          "прогресс может не сохраниться. Удали скачанные главы или импорты."), 300);
      }
    }
  }
  if (!opts || !opts.noSync) scheduleSyncPush();
  return ok;
}
function saveSettings() {
  state.settingsUpdatedAt = Date.now();
  save();
}
function dayKey(ts) {
  const d = new Date(ts || Date.now());
  const pad = n => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
}
function bumpStats(field, delta) {
  if (state.settings.incognito) return;
  state.stats[field] = finiteNum(state.stats[field]) + (delta || 1);
  const key = dayKey();
  const day = state.stats.days[key] ||
    (state.stats.days[key] = { pages: 0, chapters: 0, seconds: 0 });
  day[field] = finiteNum(day[field]) + (delta || 1);
}

let tab = "home";
let overlayStack = [];   // {kind:'detail'|'reader', el, close}
let toastTimer = 0;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  const ms = Math.min(7000, Math.max(2600, String(msg).length * 55));
  toastTimer = setTimeout(() => t.classList.remove("show"), ms);
}

/* ---------------- pixel icons (hand-drawn 16x16) ---------------- */
const ICONS = {
  home: [".......##.......","......####......",".....######.....","....########....","...##########...","..############..",".##############.","################","..###......###..","..###......###..","..###..##..###..","..###..##..###..","..###..##..###..","..###......###..","..############..","................"],
  search: [".....######.....","...##......##...","..#..........#..",".#............#.",".#............#.","#..............#","#..............#","#..............#",".#............#.",".#............#.","..#..........#..","...##......##...",".....######..##.","..............##","...............#","................"],
  book: ["..############..",".##..........#.","##...........#.","##..######...#.","##...........#.","##..######...#.","##...........#.","##..####.....#.","##...........#.","##...........#.","##...........#.","##...........#.",".##..........#.","..############..","................","................"],
  more: ["................","................","................","................","................","................","..###..###..###.","..###..###..###.","..###..###..###.","................","................","................","................","................","................","................"],
  download: [".......##.......",".......##.......",".......##.......",".......##.......",".......##.......","...#...##...#...","....#..##..#....",".....#.##.#.....","......####......",".......##.......","................","..############..","..#..........#..","..############..","................","................"],
  check: ["................","................","..............#.",".............##.","............##..","...........##...","..#.......##....","..##.....##.....","...##...##......","....##.##.......",".....###........","......#.........","................","................","................","................"],
  heart: ["................","..####....####..",".######..######.","################","################","################",".##############.","..############..","...##########...","....########....",".....######.....","......####......",".......##.......","................","................","................"],
  back: ["................",".......##.......","......###.......",".....###........","....###.........","...###..........","..###...........",".###............","..###...........","...###..........","....###.........",".....###........","......###.......",".......##.......","................","................"],
  x: ["................","..##........##..","...##......##...","....##....##....",".....##..##.....","......####......",".......##.......","......####......",".....##..##.....","....##....##....","...##......##...","..##........##..","................","................","................","................"],
  plus: ["................",".......##.......",".......##.......",".......##.......",".......##.......","..############..","..############..",".......##.......",".......##.......",".......##.......",".......##.......","................","................","................","................","................"],
  trash: [".....######.....","....########....","..############..","..#..........#..","...#........#...","...#..#..#..#...","...#..#..#..#...","...#..#..#..#...","...#..#..#..#...","...#..#..#..#...","...#........#...","....#......#....",".....######.....","................","................","................"],
  play: ["................","....##..........","....###.........","....####........","....#####.......","....######......","....#######.....","....########....","....#######.....","....######......","....#####.......","....####........","....###.........","....##..........","................","................"],
  list: ["................","..##..#########.","..##..#########.","................","..##..#########.","..##..#########.","................","..##..#########.","..##..#########.","................","..##..#########.","..##..#########.","................","................","................","................"],
  refresh: ["................",".....######.....","...##......##...","..#.........#...",".#...........##.",".#..........###.","#...........#.#.","#...............","#...............",".#..............",".#..............","..#.............","...##......##...",".....######.....","................","................"],
  share: [".......##.......","......####......",".....#....#.....","....#......#....",".......##.......",".......##.......",".......##.......","..#....##....#..","..#..........#..","..#..........#..","..#..........#..","..############..","................","................","................","................"],
  eye: ["................","................",".....######.....","...##......##...","..#..........#..",".#....####....#.","#....######....#","#....######....#",".#....####....#.","..#..........#..","...##......##...",".....######.....","................","................","................","................"],
  sliders: ["................","....##..........","....##..######..","....##..........","....##..........","..######..##....","..........##....","..........##....","....##....##....","....##..######..","....##..........","....##..........","................","................","................","................"],
  bookmark: ["..############..","..#..........#..","..#..........#..","..#..........#..","..#..........#..","..#..........#..","..#..........#..","..#..........#..","..#..........#..","..#....##....#..","..#...####...#..","..#..##..##..#..","..#.##....##.#..","..###......###..","................","................"],
  clock: [".....######.....","...##......##...","..#..........#..",".#.....##.....#.",".#.....##.....#.","#......##......#","#......##......#","#......#####...#","#..............#",".#.............#",".#............#.","..#..........#..","...##......##...",".....######.....","................","................"],
  dice: ["..############..","..#..........#..","..#.##....##.#..","..#.##....##.#..","..#..........#..","..#....##....#..","..#....##....#..","..#..........#..","..#.##....##.#..","..#.##....##.#..","..#..........#..","..############..","................","................","................","................"],
  note: ["..###########...","..#.........##..","..#........#.#..","..#..........#..","..#..######..#..","..#..........#..","..#..######..#..","..#..........#..","..#..####....#..","..#..........#..","..#..........#..","..############..","................","................","................","................"],
  user: ["......####......",".....######.....",".....######.....",".....######.....","......####......","................","....########....","..############..",".##############.","################","################","................","................","................","................","................"],
  fire: [".......#........",".......##.......","......###.......","......###.......",".....####...#...",".....####..##...","....#####.###...","...##########...","...##########...","..############..","..############..","..############..","...##########...","....########....",".....######.....","................"]
};
const pixCache = {};
function pix(name, cls) {
  const cacheKey = name + "|" + (cls || "");
  if (pixCache[cacheKey]) return pixCache[cacheKey];
  const rows = ICONS[name] || ICONS.more;
  let rects = "";
  rows.forEach((row, y) => {
    let x = 0;
    while (x < 16) {
      if (row[x] === "#") {
        let x2 = x;
        while (x2 < 16 && row[x2] === "#") x2++;
        rects += `<rect x="${x}" y="${y}" width="${x2 - x}" height="1"/>`;
        x = x2;
      } else x++;
    }
  });
  const html = `<span class="pix ${cls || ""}"><svg viewBox="0 0 16 16" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true">${rects}</svg></span>`;
  pixCache[cacheKey] = html;
  return html;
}

/* ---------------- native bridge ---------------- */
const nativeCallbacks = {};
let nativeSeq = 0;
window.__nativeFetch = function (id, payload) {
  const cb = nativeCallbacks[id];
  delete nativeCallbacks[id];
  if (!cb) return;
  try { cb(JSON.parse(payload)); }
  catch (e) { cb({ ok: false, error: "bad payload" }); }
};
function nativeCall(method, args, timeoutMs) {
  return new Promise(resolve => {
    if (!window.Android || !Android[method]) {
      resolve({ ok: false, error: "no native bridge" });
      return;
    }
    const id = "cb" + (++nativeSeq);
    nativeCallbacks[id] = resolve;
    const timeouts = { fetchText: 15000, httpRequest: 35000,
      downloadChapter: 10 * 60 * 1000, importFile: 5 * 60 * 1000,
      sharePageImage: 30000, localPages: 15000, storageInfo: 15000,
      checkUpdate: 30000 };
    const limit = timeoutMs || timeouts[method];
    if (limit) {
      setTimeout(() => {
        if (nativeCallbacks[id]) {
          delete nativeCallbacks[id];
          resolve({ ok: false, error: "timeout" });
        }
      }, limit);
    }
    try { Android[method].apply(Android, (args || []).concat([id])); }
    catch (e) { delete nativeCallbacks[id]; resolve({ ok: false, error: String(e) }); }
  });
}
/* Человеческие тексты ошибок: без Java-исключений и стеков. */
function humanError(err) {
  const msg = String((err && err.message) || err || "");
  if (/timeout|timed out|SocketTimeout/i.test(msg)) {
    return "источник не ответил вовремя — сеть медленная или сайт завис, попробуй ещё раз";
  }
  if (/CertPath|Trust anchor|SSLHandshake|certificate|ssl-cert/i.test(msg)) {
    return "сайт отдаёт сертификат, который телефон не принимает (часто виноваты VPN или фильтрация сети) — попробуй без VPN или другой источник";
  }
  if (/UnknownHost|Unable to resolve|^dns$/i.test(msg)) {
    return "нет сети или DNS не отвечает";
  }
  if (/HTTP 3\d\d/.test(msg)) return "источник перенаправляет запросы и не отдаёт данные — попробуй другой источник";
  if (/HTTP 400/.test(msg)) return "источник отклонил запрос (400)";
  if (/HTTP 401/.test(msg)) return "нужна авторизация на источнике (401)";
  if (/too large|too-large/i.test(msg)) return "файл слишком большой";
  if (/bad payload|Unexpected token|not valid JSON|JSON/i.test(msg)) {
    return "источник вернул не данные, а заглушку (антибот или сбой) — попробуй ещё раз";
  }
  if (/busy/i.test(msg)) return "операция уже идёт, подожди";
  if (/too-large|too large/i.test(msg)) return "Файл слишком большой";
  if (/no-pages/i.test(msg)) return "В главе нет страниц";
  if (/not an image/i.test(msg)) return "Сервер отдал не картинку";
  if (/too many redirects/i.test(msg)) return "Сайт слишком много перенаправляет запрос";
  if (/bad-apk/i.test(msg)) return "Скачанный файл обновления повреждён";
  if (/not-newer/i.test(msg)) return "Установлена актуальная версия";
  if (/HTTP 403/.test(msg)) return "источник закрыл доступ (403) — возможен геоблок или антибот, проверь VPN";
  if (/HTTP 404/.test(msg)) return "не найдено на источнике (404)";
  if (/HTTP 429/.test(msg)) return "слишком много запросов (429), подожди минуту";
  if (/HTTP 5\d\d/.test(msg)) return "ошибка на стороне источника, попробуй позже";
  if (/host not allowed/.test(msg)) return "адрес источника не разрешён в приложении";
  if (/java\.|Exception|network|no native bridge/.test(msg)) {
    return "сеть или источник недоступны";
  }
  if (msg && msg.length <= 120 && !/[{}<>]/.test(msg) &&
      !/^[A-Za-z]+(Error|Exception)/.test(msg)) return msg;
  return "что-то пошло не так — попробуй ещё раз или другой источник";
}
window.__dlProgress = function (chapterId, done, total) {
  $$("[data-dl]").forEach(el => {
    if (el.getAttribute("data-dl") === chapterId) {
      el.textContent = Math.round(done * 100 / Math.max(1, total)) + "%";
    }
  });
};

/* ---------------- сетевые помощники ---------------- */
async function webFetch(url, opts, timeoutMs) {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs || 20000) : 0;
  try {
    return await fetch(url, Object.assign({}, opts || {},
      ctrl ? { signal: ctrl.signal } : {}));
  } catch (e) {
    if (e && e.name === "AbortError") throw new Error("timeout");
    throw e;
  } finally { clearTimeout(timer); }
}
function parseJsonText(text, label) {
  try { return JSON.parse(text); }
  catch (e) {
    throw new Error(label + " недоступен: антибот-заглушка вместо данных");
  }
}
function applyRatingFilter(items) {
  const allowed = ratingList();
  return items.filter(m => !m.contentRating ||
    m.contentRating === "unknown" || allowed.includes(m.contentRating));
}
function chapterSort(a, b) {
  const av = parseFloat(a.volume), bv = parseFloat(b.volume);
  const an = parseFloat(a.chapter), bn = parseFloat(b.chapter);
  const aNum = Number.isFinite(an), bNum = Number.isFinite(bn);
  if (aNum !== bNum) return aNum ? -1 : 1; // ненумерованные — в конец
  if (Number.isFinite(av) && Number.isFinite(bv) && av !== bv) return av - bv;
  return (aNum ? an - bn : 0) ||
    String(a.id).localeCompare(String(b.id));
}

/* ---------------- MangaDex API ---------------- */
const API = "https://api.mangadex.org";
async function api(path) {
  const url = API + path;
  if (window.Android && Android.fetchText) {
    const res = await nativeCall("fetchText", [url]);
    if (!res.ok) throw new Error(humanError(res.error));
    return parseJsonText(res.text, "MangaDex");
  }
  const r = await webFetch(url);
  if (!r.ok) throw new Error(humanError("HTTP " + r.status));
  return parseJsonText(await r.text(), "MangaDex");
}
function pickLang(obj, pref) {
  if (!isPlainObject(obj)) return "";
  for (const l of pref) if (obj[l]) return obj[l];
  const vals = Object.values(obj);
  return vals.length ? vals[0] : "";
}
function parseManga(m) {
  m = isPlainObject(m) ? m : {};
  const a = isPlainObject(m.attributes) ? m.attributes : {};
  const alt = {};
  (Array.isArray(a.altTitles) ? a.altTitles : []).forEach(t => {
    if (!isPlainObject(t)) return;
    const k = Object.keys(t)[0];
    if (k && !alt[k]) alt[k] = t[k];
  });
  const title = alt.ru || pickLang(a.title, ["en", "ja-ro", "ko-ro"]) || alt.en || "Без названия";
  const altTitle = alt.en && alt.en !== title ? alt.en : "";
  let cover = "";
  (Array.isArray(m.relationships) ? m.relationships : []).forEach(r => {
    if (r && r.type === "cover_art" && r.attributes && r.attributes.fileName) {
      cover = "https://uploads.mangadex.org/covers/" +
        encodeURIComponent(m.id) + "/" +
        encodeURIComponent(r.attributes.fileName) + ".512.jpg";
    }
  });
  return {
    id: m.id, title, altTitle, cover,
    desc: pickLang(a.description, ["ru", "en"]),
    status: a.status || "", year: a.year || null,
    tags: (Array.isArray(a.tags) ? a.tags : [])
      .map(t => t && pickLang(t.attributes && t.attributes.name, ["en"]))
      .filter(Boolean),
    contentRating: a.contentRating || "safe",
    lastChapter: a.lastChapter || ""
  };
}
const STATUS_RU = { ongoing: "выходит", completed: "завершена", hiatus: "на паузе", cancelled: "закрыта" };
const SHELVES = [["reading", "Читаю"], ["planned", "Отложено"],
  ["favorite", "Любимое"], ["done", "Прочитано"]];
function shelfLabel(v) {
  const found = SHELVES.find(([id]) => id === v);
  return found ? found[1] : "";
}
function ratingList() {
  // Настройка возрастного рейтинга: safe | suggestive | all
  if (state.settings.rating === "safe") return ["safe"];
  if (state.settings.rating === "all") {
    return ["safe", "suggestive", "erotica", "pornographic"];
  }
  return ["safe", "suggestive"];
}
function mangaQuery(opts) {
  const p = new URLSearchParams();
  p.set("limit", opts.limit || 24);
  p.set("offset", opts.offset || 0);
  p.append("includes[]", "cover_art");
  ratingList().forEach(r => p.append("contentRating[]", r));
  p.set("hasAvailableChapters", "true");
  if (opts.lang && opts.lang !== "all") p.append("availableTranslatedLanguage[]", opts.lang);
  if (opts.title) p.set("title", opts.title);
  if (opts.tagId) p.append("includedTags[]", opts.tagId);
  p.set("order[" + (opts.sort || "followedCount") + "]", "desc");
  return "/manga?" + p.toString();
}
const feedGroupsCache = {};
async function fetchFeed(mangaId, langs, preferredGroup) {
  let all = [], offset = 0, total = Infinity;
  while (offset < total && offset < 10000) {
    const p = new URLSearchParams();
    p.set("limit", 500);
    p.set("offset", offset);
    p.set("order[chapter]", "asc");
    p.append("includes[]", "scanlation_group");
    langs.forEach(l => p.append("translatedLanguage[]", l));
    ratingList().forEach(r => p.append("contentRating[]", r));
    let data;
    try {
      data = await api("/manga/" + encodeURIComponent(mangaId) +
        "/feed?" + p.toString());
    } catch (e) {
      if (!all.length) throw e;
      break; // частичный список лучше, чем ничего
    }
    total = data.total || 0;
    const batch = Array.isArray(data.data) ? data.data : [];
    all = all.concat(batch);
    offset += batch.length;
    if (!batch.length) break;
  }
  const groupCounts = {};
  all.forEach(c => {
    const a = (c && c.attributes) || {};
    if (!a.pages || a.externalUrl) return;
    (Array.isArray(c.relationships) ? c.relationships : []).forEach(r => {
      if (r && r.type === "scanlation_group" && r.attributes && r.attributes.name) {
        groupCounts[r.attributes.name] = (groupCounts[r.attributes.name] || 0) + 1;
      }
    });
  });
  feedGroupsCache[mangaId + "|" + langs.join(",")] =
    Object.entries(groupCounts).sort((a, b) => b[1] - a[1]).map(([n]) => n);
  const byKey = {};
  const chapters = [];
  all.forEach(c => {
    if (!c) return;
    const a = c.attributes || {};
    if (!a.pages || a.externalUrl) return;
    const num = a.chapter == null ? "" : String(a.chapter);
    const key = num
      ? (a.volume || "") + "|" + num + "|" + a.translatedLanguage
      : "oneshot|" + c.id;
    let group = "";
    (Array.isArray(c.relationships) ? c.relationships : []).forEach(r => {
      if (r && r.type === "scanlation_group" && r.attributes) group = r.attributes.name || "";
    });
    const chapter = {
      id: c.id, chapter: num, volume: a.volume || "",
      title: a.title || "", lang: a.translatedLanguage,
      pages: a.pages, group, publishAt: a.publishAt || ""
    };
    const existing = byKey[key];
    if (!existing) {
      byKey[key] = chapter;
      chapters.push(chapter);
    } else if (preferredGroup && group === preferredGroup &&
        existing.group !== preferredGroup) {
      // Предпочитаемая команда перевода побеждает дубли той же главы.
      chapters[chapters.indexOf(existing)] = chapter;
      byKey[key] = chapter;
    }
  });
  chapters.sort((x, y) => chapterSort(x, y) ||
    String(x.lang).localeCompare(String(y.lang)));
  return chapters;
}
async function fetchGroups(mangaId, langs) {
  const cached = feedGroupsCache[mangaId + "|" + langs.join(",")];
  if (cached) return cached;
  // Список команд перевода, у которых есть читаемые главы этой манги.
  const p = new URLSearchParams();
  p.set("limit", 500);
  p.set("order[chapter]", "asc");
  p.append("includes[]", "scanlation_group");
  langs.forEach(l => p.append("translatedLanguage[]", l));
  ratingList().forEach(r => p.append("contentRating[]", r));
  const data = await api("/manga/" + mangaId + "/feed?" + p.toString());
  const groups = {};
  (data.data || []).forEach(c => {
    const a = c.attributes || {};
    if (!a.pages || a.externalUrl) return;
    (c.relationships || []).forEach(r => {
      if (r.type === "scanlation_group" && r.attributes && r.attributes.name) {
        groups[r.attributes.name] = (groups[r.attributes.name] || 0) + 1;
      }
    });
  });
  return Object.entries(groups).sort((a, b) => b[1] - a[1]).map(([name]) => name);
}
async function chapterPageUrls(chapter, meta) {
  // chapter — объект главы; строка — легаси-вызов с MangaDex chapterId.
  if (chapter && typeof chapter === "object" && chapter.source === "mangalib") {
    return libChapterPageUrls(chapter, meta);
  }
  if (chapter && typeof chapter === "object" && chapter.source === "remanga") {
    return remangaChapterPageUrls(chapter);
  }
  if (chapter && typeof chapter === "object" && chapter.source === "senkuro") {
    return senkuroChapterPageUrls(chapter);
  }
  if (chapter && typeof chapter === "object" && chapter.source === "comick") {
    return comickChapterPageUrls(chapter);
  }
  if (chapter && typeof chapter === "object" &&
      String(chapter.source || "").startsWith("madara:")) {
    return madaraChapterPageUrls(chapter, meta);
  }
  const chapterId = typeof chapter === "string" ? chapter : chapter.id;
  const data = await api("/at-home/server/" + encodeURIComponent(chapterId));
  const ch = data.chapter || {};
  const files = (state.settings.quality === "saver" ? ch.dataSaver : ch.data) || [];
  if (!files.length || !data.baseUrl || !ch.hash) {
    throw new Error("MangaDex не отдал страницы главы");
  }
  const kind = state.settings.quality === "saver" ? "data-saver" : "data";
  return files.map(f => data.baseUrl + "/" + kind + "/" + ch.hash + "/" + f);
}

/* ---------------- MangaLib API (api.cdnlibs.org) ----------------
 * Второй источник: русский каталог, которого нет на MangaDex
 * (например «Свинарник» / Dwaeji Uri). Формы ответов — по публичным
 * исходникам libsocial-sdk и расширений Mihon (libgroup):
 *   GET /api/manga?site_id[]=1&q=&page=&limit=&sort_by=&genres[]=
 *     -> {data:[{id,name,rus_name,eng_name,slug_url,cover:{default,md,thumbnail},
 *                 status:{id,label}, ageRestriction:{id,label}, type:{label}}],
 *         meta:{has_next_page,current_page}}
 *   GET /api/manga/{slug_url}?fields[]=summary&fields[]=genres&...
 *     -> {data:{..., summary (prosemirror или строка), genres:[{name}],
 *               authors/artists:[{name}], items_count:{uploaded}}}
 *   GET /api/manga/{slug_url}/chapters
 *     -> {data:[{volume,number,name,branches:[{branch_id,teams:[{name}],
 *                 restricted_view?:{is_open}}]}]}
 *   GET /api/manga/{slug_url}/chapter?number=&volume=&branch_id=
 *     -> {data:{pages:[{slug,url:"//manga/..."}], restricted_view?}}
 * Заголовки Site-Id/Referer/UA ставит нативный мост (fetchText).
 * ID неймспейсятся: манга lib:{slug_url}, глава lib:{slug_url}:{volume}:{number},
 * чтобы не пересекаться с MangaDex UUID в библиотеке/прогрессе/синхронизации. */
const SOURCES = [
  ["mangadex", "MangaDex", "международный каталог"],
  ["mangalib", "MangaLib", "русский каталог"],
  ["remanga", "ReManga", "русский каталог"],
  ["senkuro", "Senkuro", "русский каталог, поиск по-английски"],
  ["comick", "Comick", "английский каталог"],
  ["madara:mangaread", "MangaRead", "английский, Madara"],
  ["madara:manhuaplus", "ManhuaPlus", "английский, Madara"],
  ["madara:zazamanga", "ZazaManga", "английский, Madara"]
];
const SOURCE_LABELS = Object.fromEntries(SOURCES.map(([id, label]) => [id, label]));
function sourceOf(meta) {
  if (!meta) return "mangadex";
  if (meta.source) return meta.source;
  const id = String(meta.id || "");
  if (id.startsWith("lib:")) return "mangalib";
  if (id.startsWith("remanga:")) return "remanga";
  if (id.startsWith("senkuro:")) return "senkuro";
  if (id.startsWith("comick:")) return "comick";
  if (id.startsWith("madara:")) return "madara:" + id.split(":")[1];
  return "mangadex";
}
const LIB_API = "https://api.cdnlibs.org/api";
const LIB_IMG = "https://img3.cdnlibs.org";
async function libApi(path) {
  const url = LIB_API + path;
  if (window.Android && Android.fetchText) {
    let res = await nativeCall("fetchText", [url], 12000);
    if (!res.ok && !/HTTP 404/.test(res.error || "")) {
      // Запасной адрес того же API: основной хост иногда целиком
      // отвечает 403, второй в это время может работать. 404 не
      // маскируем вторым запросом.
      res = await nativeCall("fetchText",
        ["https://api2.mangalib.me/api" + path], 10000);
    }
    if (!res.ok) throw new Error("MangaLib недоступен: " + humanError(res.error));
    return parseJsonText(res.text, "MangaLib");
  }
  const r = await webFetch(url);
  if (!r.ok) throw new Error("MangaLib недоступен: " + humanError("HTTP " + r.status));
  return parseJsonText(await r.text(), "MangaLib");
}
function isLibId(id) { return typeof id === "string" && id.startsWith("lib:"); }
function libSlugOf(metaOrId) {
  if (metaOrId && typeof metaOrId === "object") {
    if (metaOrId.slug) return metaOrId.slug;
    return libSlugOf(metaOrId.id);
  }
  const id = String(metaOrId || "");
  if (!id.startsWith("lib:")) return "";
  const rest = id.slice(4);
  const parts = rest.split(":");
  // глава lib:{slug}:{volume}:{number} — slug может содержать только
  // буквы/цифры/дефисы/подчёркивания, двоеточий в нём нет.
  return parts.length >= 3 ? parts.slice(0, -2).join(":") : rest;
}
function libStatusKey(label) {
  const l = String(label || "").toLowerCase();
  if (l.includes("онгоинг") || l.includes("процессе")) return "ongoing";
  if (l.includes("заверш")) return "completed";
  if (l.includes("приостанов")) return "hiatus";
  if (l.includes("прекращ") || l.includes("закрыт")) return "cancelled";
  return "";
}
function libText(value) {
  // summary бывает строкой, HTML или prosemirror-doc JSON.
  if (!value) return "";
  if (typeof value === "string") {
    return value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  }
  const walk = node => {
    if (!node || typeof node !== "object") return "";
    if (node.type === "text") return node.text || "";
    return (node.content || []).map(walk).join("");
  };
  return (value.content || []).map(walk).filter(Boolean).join("\n\n").trim();
}
function parseLibManga(m) {
  m = isPlainObject(m) ? m : {};
  const slug = m.slug_url || ((m.id || "") + "--" + (m.slug || ""));
  const coverObj = isPlainObject(m.cover) ? m.cover : {};
  let cover = coverObj.default || coverObj.md || coverObj.thumbnail || "";
  if (typeof cover !== "string") cover = "";
  if (cover.startsWith("//")) cover = "https:" + cover;
  else if (cover.startsWith("/")) cover = "https://mangalib.me" + cover;
  const title = m.rus_name || m.name || m.eng_name || "Без названия";
  const altTitle = [m.eng_name, m.name].find(t => t && t !== title) || "";
  const yearMatch = String(m.releaseDate || m.releaseDateString || "").match(/(\d{4})/);
  const tags = []
    .concat((m.genres || []).map(g => g && g.name))
    .concat((m.tags || []).map(t => t && t.name))
    .filter(Boolean);
  if (m.type && m.type.label && !tags.includes(m.type.label)) tags.unshift(m.type.label);
  const authors = []
    .concat((m.authors || []).map(a => a && (a.rus_name || a.name)))
    .concat((m.artists || []).map(a => a && (a.rus_name || a.name)))
    .filter(Boolean);
  return {
    id: "lib:" + slug, source: "mangalib", slug,
    title, altTitle, cover,
    desc: libText(m.summary),
    status: libStatusKey(m.status && m.status.label),
    year: yearMatch ? parseInt(yearMatch[1], 10) : null,
    tags: Array.from(new Set(tags)),
    authors: Array.from(new Set(authors)),
    ageLabel: (m.ageRestriction && m.ageRestriction.label) || "",
    contentRating: /18\+/.test((m.ageRestriction && m.ageRestriction.label) || "")
      ? "erotica"
      : /16\+/.test((m.ageRestriction && m.ageRestriction.label) || "")
        ? "suggestive" : "safe",
    licensed: !!m.is_licensed,
    lastChapter: m.items_count && m.items_count.uploaded
      ? String(m.items_count.uploaded) : ""
  };
}
// Алиасы поиска: MangaLib ищет по rus_name/eng_name/name, корейская
// романизация в названиях может отсутствовать.
const LIB_SEARCH_ALIASES = {
  "dwaeji uri": "Свинарник", "dwaejiuri": "Свинарник",
  "pigpen": "Свинарник", "pig pen": "Свинарник"
};
function libSearchQuery(q) {
  const key = String(q || "").trim().toLowerCase().replace(/\s+/g, " ");
  return LIB_SEARCH_ALIASES[key] || q;
}
const LIB_SORTS = [["views", "Популярные"], ["last_chapter_at", "Свежие главы"],
  ["created_at", "Новые"], ["rate_avg", "По рейтингу"]];
async function fetchLibCatalog(opts) {
  const p = new URLSearchParams();
  p.append("site_id[]", "1");
  p.set("page", opts.page || 1);
  p.set("limit", 24);
  p.set("sort_by", opts.sort || "views");
  const q = libSearchQuery(opts.q || "");
  if (q) p.set("q", q);
  if (opts.genreId) p.append("genres[]", opts.genreId);
  const d = await libApi("/manga?" + p.toString());
  const items = applyRatingFilter(
    (Array.isArray(d.data) ? d.data : []).map(parseLibManga)
      .filter(m => m.slug && m.slug !== "--"));
  return { items, hasNext: !!(d.meta && d.meta.has_next_page) };
}
let libGenresCache = null;
async function fetchLibGenres() {
  if (libGenresCache) return libGenresCache;
  const d = await libApi("/constants?fields[]=genres");
  const all = (d.data && d.data.genres) || [];
  libGenresCache = all
    .filter(g => Array.isArray(g.site_ids) && g.site_ids.includes(1) && !g.adult)
    .map(g => ({ id: String(g.id), name: g.name }));
  return libGenresCache;
}
async function fetchLibTitle(meta) {
  const fields = ["summary", "genres", "tags", "authors", "artists",
    "eng_name", "otherNames", "releaseDate", "chap_count", "is_licensed"];
  const p = new URLSearchParams();
  fields.forEach(f => p.append("fields[]", f));
  const d = await libApi("/manga/" + encodeURIComponent(libSlugOf(meta)) +
    "?" + p.toString());
  return parseLibManga(d.data || {});
}
async function fetchLibChapters(meta) {
  const slug = libSlugOf(meta);
  const d = await libApi("/manga/" + encodeURIComponent(slug) + "/chapters");
  const chapters = (Array.isArray(d.data) ? d.data : [])
    .filter(c => isPlainObject(c)).map(c => {
    const branches = Array.isArray(c.branches) ? c.branches : [];
    const open = branches.find(b =>
      !b.restricted_view || b.restricted_view.is_open);
    const branch = open || branches[0] || null;
    const locked = !!branch && !!branch.restricted_view &&
      !branch.restricted_view.is_open;
    const group = branch && Array.isArray(branch.teams)
      ? branch.teams.map(t => t && t.name).filter(Boolean).join(", ") : "";
    const volume = c.volume == null ? "1" : String(c.volume);
    const number = c.number == null ? "" : String(c.number);
    return {
      id: "lib:" + slug + ":" + volume + ":" + number,
      source: "mangalib", chapter: number, volume,
      title: c.name || "", lang: "ru", pages: 0, group,
      branchId: branch && branch.branch_id != null ? branch.branch_id : null,
      locked,
      publishAt: (branch && branch.created_at) || ""
    };
  });
  const seen = new Set();
  const deduped = chapters.filter(c => {
    if (seen.has(c.id)) return false;
    seen.add(c.id);
    return true;
  });
  deduped.sort(chapterSort);
  return deduped;
}
async function libChapterPageUrls(chapter, meta) {
  const slug = libSlugOf(meta || chapter.id);
  const p = new URLSearchParams();
  p.set("number", chapter.chapter);
  p.set("volume", chapter.volume || "1");
  if (chapter.branchId != null) p.set("branch_id", chapter.branchId);
  const d = await libApi("/manga/" + encodeURIComponent(slug) +
    "/chapter?" + p.toString());
  const data = d.data || {};
  if (data.restricted_view && !data.restricted_view.is_open) {
    throw new Error("Глава закрыта на MangaLib (платная или ранний доступ)");
  }
  const pages = Array.isArray(data.pages) ? data.pages.slice() : [];
  pages.sort((a, b) => (a.slug || 0) - (b.slug || 0));
  const urls = pages.map(page => {
    const path = String(page.url || "");
    if (!path) return "";
    if (/^https?:\/\//.test(path)) return encodeURI(path);
    return LIB_IMG + "/" + path.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
  }).filter(Boolean);
  if (!urls.length) throw new Error("MangaLib не отдал страницы главы");
  return urls;
}
/* Единая точка получения глав для обоих источников. */
async function fetchChaptersFor(meta, langs, preferredGroup) {
  const source = sourceOf(meta);
  if (source === "mangalib") return fetchLibChapters(meta);
  if (source === "remanga") return fetchRemangaChapters(meta);
  if (source === "senkuro") return fetchSenkuroChapters(meta);
  if (source === "comick") return fetchComickChapters(meta);
  if (source.startsWith("madara:")) return fetchMadaraChapters(meta);
  return fetchFeed(meta.id, langs, preferredGroup);
}
function mangaShareUrl(meta) {
  const source = sourceOf(meta);
  if (source === "mangalib") return "https://mangalib.me/ru/manga/" + libSlugOf(meta);
  if (source === "remanga") return "https://remanga.org/manga/" + meta.slug;
  if (source === "senkuro") return "https://senkuro.com/manga/" + meta.slug;
  if (source === "comick") return "https://comick.dev/comic/" + (meta.slug || meta.hid);
  if (source.startsWith("madara:")) {
    return MADARA_SITES[source.slice(7)].base +
      madaraPath(source.slice(7), meta.slug);
  }
  return "https://mangadex.org/title/" + meta.id;
}
/* Обогащение карточки из источника (описание, жанры, авторы). */
async function fetchTitleDetail(meta) {
  const source = sourceOf(meta);
  if (source === "mangalib") return fetchLibTitle(meta);
  if (source === "remanga") return fetchRemangaTitle(meta);
  if (source === "senkuro") return fetchSenkuroTitle(meta);
  if (source === "comick") return fetchComickTitle(meta);
  if (source.startsWith("madara:")) return fetchMadaraTitle(meta);
  return null;
}


/* ---------------- ReManga API (api.remanga.org, v2) ----------------
 * Формы — по исходникам расширения ReManga для Mihon (ichinya/mihon-remanga):
 *   каталог GET /api/v2/search/catalog/?page&count&ordering=-views|-chapter_date
 *     -> {next, results:[{dir,main_name,secondary_name,cover:{high}}]}
 *   поиск   GET /api/v2/search/?query&page&count
 *     -> {meta:{page,total_pages}, results:[...]}
 *   тайтл   GET /api/v2/titles/{dir}/ -> {id,main_name,secondary_name,description,
 *     status:{id},genres:[{name}],categories,creators,branches:[{id,publishers}]}
 *   главы   GET /api/v2/titles/chapters/?branch_id&ordering=-index&page&count=100
 *     -> {next, results:[{id,tome,chapter,name,is_paid,is_bought,publishers}]}
 *   глава   GET /api/v2/titles/chapters/{id}/
 *     -> {server:{link,fallback_link}, pages:[[{id,link}]]}
 * Картинки на *.reimg.org / *.reimg2.org (зеркала, прокси в нативе).
 * ID: манга remanga:{dir}, глава remanga:{chapterId}.
 * С VM api.remanga.org геоблочится DDoS-Guard; с телефона в РФ должен отвечать. */
const REMANGA_API = "https://api.remanga.org/api";
async function remangaApi(path) {
  const url = REMANGA_API + path;
  if (window.Android && Android.fetchText) {
    const res = await nativeCall("fetchText", [url]);
    if (!res.ok) throw new Error("ReManga недоступна: " + humanError(res.error));
    return parseJsonText(res.text, "ReManga");
  }
  const r = await webFetch(url);
  if (!r.ok) throw new Error("ReManga недоступна: " + humanError("HTTP " + r.status));
  return parseJsonText(await r.text(), "ReManga");
}
function remangaCover(cover) {
  const high = cover && cover.high;
  if (!high || typeof high !== "string") return "";
  if (/^https?:\/\//.test(high)) return high;
  return "https://remanga.org" + (high.startsWith("/") ? high : "/" + high);
}
function parseRemangaManga(m) {
  m = isPlainObject(m) ? m : {};
  return {
    id: "remanga:" + m.dir, source: "remanga", slug: m.dir,
    title: m.main_name || m.secondary_name || m.dir,
    altTitle: m.secondary_name && m.secondary_name !== m.main_name
      ? m.secondary_name : "",
    cover: remangaCover(m.cover),
    desc: "", status: "", year: null, tags: [], authors: [],
    ageLabel: "", contentRating: "unknown", lastChapter: ""
  };
}
const REMANGA_SORTS = [["-views", "Популярные"], ["-chapter_date", "Свежие главы"],
  ["-rating", "По рейтингу"]];
async function fetchRemangaCatalog(opts) {
  const p = new URLSearchParams();
  p.set("page", opts.page || 1);
  p.set("count", 24);
  let d;
  if (opts.q) {
    p.set("query", opts.q);
    d = await remangaApi("/v2/search/?" + p.toString());
    const meta = d.meta || {};
    return {
      items: (Array.isArray(d.results) ? d.results : [])
        .map(parseRemangaManga).filter(m => m.slug),
      hasNext: meta.total_pages
        ? (meta.page || 1) < meta.total_pages
        : (Array.isArray(d.results) && d.results.length >= 24)
    };
  }
  p.set("ordering", opts.sort || "-views");
  d = await remangaApi("/v2/search/catalog/?" + p.toString());
  return {
    items: (Array.isArray(d.results) ? d.results : [])
      .map(parseRemangaManga).filter(m => m.slug),
    hasNext: d.next != null && d.next !== "" && d.next !== "null"
  };
}
const REMANGA_STATUS = { 1: "completed", 2: "ongoing", 3: "hiatus",
  4: "cancelled", 5: "cancelled" };
async function fetchRemangaTitleRaw(dir) {
  return remangaApi("/v2/titles/" + encodeURIComponent(dir) + "/");
}
async function fetchRemangaTitle(meta) {
  const d = await fetchRemangaTitleRaw(meta.slug);
  const creators = Array.isArray(d.creators) ? d.creators
    : [].concat((d.creators || {})["1"] || [], (d.creators || {})["2"] || []);
  return {
    id: meta.id, source: "remanga", slug: meta.slug,
    title: d.main_name || meta.title,
    altTitle: d.secondary_name && d.secondary_name !== d.main_name
      ? d.secondary_name : (meta.altTitle || ""),
    cover: remangaCover(d.cover || d.img) || meta.cover,
    desc: libText(d.description),
    status: REMANGA_STATUS[d.status && d.status.id] || "",
    year: meta.year || null,
    tags: Array.from(new Set([].concat(d.genres || [], d.categories || [])
      .map(g => g && g.name).filter(Boolean))),
    authors: Array.from(new Set(creators.map(c => c && c.name).filter(Boolean))),
    ageLabel: "", contentRating: "unknown", lastChapter: ""
  };
}
async function fetchRemangaChapters(meta) {
  const title = await fetchRemangaTitleRaw(meta.slug);
  const branches = Array.isArray(title.branches) ? title.branches : [];
  const byKey = {};
  let branchError = null;
  for (const branch of branches) {
   try {
    const publisher = branch.publishers && branch.publishers[0]
      ? branch.publishers[0].name : "";
    let page = 1;
    while (page <= 30) {
      const p = new URLSearchParams();
      p.set("branch_id", branch.id);
      p.set("ordering", "-index");
      p.set("page", page);
      p.set("count", 100);
      const d = await remangaApi("/v2/titles/chapters/?" + p.toString());
      const items = d.results || [];
      if (!items.length) break;
      items.forEach(item => {
        const locked = item.is_paid === true && !item.is_bought;
        const chapter = {
          id: "remanga:" + item.id, source: "remanga",
          chapter: item.chapter == null ? "" : String(item.chapter),
          volume: item.tome == null ? "" : String(item.tome),
          title: item.name || "", lang: "ru", pages: 0,
          group: (item.publishers && item.publishers[0] &&
            item.publishers[0].name) || publisher,
          locked, publishAt: item.upload_date || item.pub_date || ""
        };
        const key = chapter.chapter
          ? chapter.volume + "|" + chapter.chapter
          : "oneshot|" + chapter.id;
        const existing = byKey[key];
        if (!existing || (existing.locked && !locked)) byKey[key] = chapter;
      });
      if (!(d.next != null && d.next !== "" && d.next !== "null")) break;
      page++;
    }
   } catch (e) { branchError = e; }
  }
  const chapters = Object.values(byKey);
  if (!chapters.length && branchError) throw branchError;
  return chapters.sort(chapterSort);
}
async function remangaChapterPageUrls(chapter) {
  const chapterId = String(chapter.id).replace(/^remanga:/, "");
  const d = await remangaApi("/v2/titles/chapters/" +
    encodeURIComponent(chapterId) + "/");
  const base = (d.server && (d.server.link || d.server.fallback_link)) ||
    "https://img.reimg.org";
  const pages = [].concat.apply([], d.pages || [])
    .sort((a, b) => (a.id || 0) - (b.id || 0));
  const urls = pages.map(page => {
    const link = String(page.link || "");
    if (!link) return "";
    if (/^https?:\/\//.test(link)) return encodeURI(link);
    return base.replace(/\/$/, "") + "/" + link.replace(/^\//, "");
  }).filter(Boolean);
  if (!urls.length) {
    throw new Error(chapter.locked
      ? "Глава закрыта на ReManga (платная)"
      : "ReManga не отдала страницы главы");
  }
  return urls;
}

/* ---------------- Comick API (api.comick.dev) ----------------
 * Старый api.comick.fun мёртв; живой домен api.comick.dev, тот же v1.0:
 *   поиск/каталог GET /v1.0/search?q&sort=follow|uploaded&page&limit&tachiyomi=true
 *     -> [{hid,slug,title,desc,status,year,cover_url,md_titles,content_rating}]
 *        (проверено вживую с VM: PIGPEN находится)
 *   тайтл  GET /comic/{slug}?tachiyomi=true -> {comic,authors,artists,genres}
 *   главы  GET /comic/{hid}/chapters?lang=en&limit&page&tachiyomi=true
 *     -> {chapters:[{hid,chap,vol,title,lang,group_name}], total}
 *   глава  GET /chapter/{hid}?tachiyomi=true -> {chapter:{images:[{url}]}}
 * Формы глав/страниц — по коду расширений (Mangayomi/Tachiyomi); с VM эти
 * эндпоинты за Cloudflare-челленджем дата-центра, поиск при этом открыт.
 * ID: манга comick:{hid}, глава comick:{chapterHid}. */
const COMICK_API = "https://api.comick.dev";
async function comickApi(path, timeoutMs) {
  const url = COMICK_API + path;
  if (window.Android && Android.fetchText) {
    const res = await nativeCall("fetchText", [url], timeoutMs || 15000);
    if (!res.ok) throw new Error("Comick недоступен: " + humanError(res.error));
    return parseJsonText(res.text, "Comick");
  }
  const r = await webFetch(url);
  if (!r.ok) throw new Error("Comick недоступен: " + humanError("HTTP " + r.status));
  return parseJsonText(await r.text(), "Comick");
}
const COMICK_STATUS = { 1: "ongoing", 2: "completed", 3: "hiatus", 4: "cancelled" };
function parseComickManga(m) {
  m = isPlainObject(m) ? m : {};
  const titles = (Array.isArray(m.md_titles) ? m.md_titles : [])
    .filter(t => isPlainObject(t));
  const alt = titles.find(t => t.lang === "ko-ro") ||
    titles.find(t => t.title && t.title !== m.title);
  return {
    id: "comick:" + m.hid, source: "comick", hid: m.hid, slug: m.slug,
    title: m.title || "Без названия",
    altTitle: alt && alt.title !== m.title ? alt.title : "",
    cover: m.cover_url || (Array.isArray(m.md_covers) && m.md_covers[0] &&
        m.md_covers[0].b2key
      ? "https://meo.comick.pictures/" +
        String(m.md_covers[0].b2key).replace(/^\//, "") : ""),
    desc: (m.desc || "").replace(/\[[^\]]*\]\([^)]*\)/g, "").trim(),
    status: COMICK_STATUS[m.status] || "",
    year: m.year || null, tags: [], authors: [],
    ageLabel: m.content_rating === "erotica" ? "18+" : "",
    contentRating: m.content_rating || "safe",
    lastChapter: m.last_chapter != null ? String(m.last_chapter) : ""
  };
}
const COMICK_SORTS = [["follow", "Популярные"], ["uploaded", "Свежие главы"],
  ["rating", "По рейтингу"]];
async function fetchComickCatalog(opts) {
  const p = new URLSearchParams();
  p.set("page", opts.page || 1);
  p.set("limit", 24);
  p.set("sort", opts.sort || "follow");
  p.set("tachiyomi", "true");
  if (opts.q) p.set("q", opts.q);
  const d = await comickApi("/v1.0/search?" + p.toString());
  const raw = (Array.isArray(d) ? d : []).map(parseComickManga)
    .filter(m => m.hid);
  return { items: applyRatingFilter(raw), hasNext: raw.length >= 24 };
}
async function fetchComickTitle(meta) {
  const d = await comickApi("/comic/" + encodeURIComponent(meta.slug || meta.hid) +
    "?tachiyomi=true");
  const comic = d.comic || d;
  const parsed = parseComickManga(Object.assign({}, comic,
    { hid: meta.hid, slug: meta.slug }));
  parsed.tags = (d.genres || comic.genres || [])
    .map(g => g && g.name).filter(Boolean);
  parsed.authors = Array.from(new Set([]
    .concat(d.authors || [], d.artists || [])
    .map(a => a && a.name).filter(Boolean)));
  if (!parsed.cover) parsed.cover = meta.cover;
  if (!parsed.desc) parsed.desc = meta.desc;
  return parsed;
}
async function fetchComickChapters(meta) {
  let lastError = null;
  for (const lang of ["en", "ru"]) {
   try {
    const p = new URLSearchParams();
    p.set("lang", lang);
    p.set("limit", 10000);
    p.set("page", 1);
    p.set("tachiyomi", "true");
    const d = await comickApi("/comic/" + encodeURIComponent(meta.hid) +
      "/chapters?" + p.toString());
    const list = Array.isArray(d.chapters) ? d.chapters : [];
    if (!list.length) continue;
    const byChap = {};
    list.filter(c => isPlainObject(c) && c.hid).forEach(c => {
      const chapter = {
        id: "comick:" + c.hid, source: "comick",
        chapter: c.chap == null ? "" : String(c.chap),
        volume: c.vol == null ? "" : String(c.vol),
        title: c.title || "", lang: c.lang || lang, pages: 0,
        group: Array.isArray(c.group_name) ? c.group_name.join(", ")
          : (c.group_name || ""),
        locked: false, publishAt: c.created_at || ""
      };
      const key = chapter.chapter
        ? chapter.volume + "|" + chapter.chapter
        : "oneshot|" + chapter.id;
      if (!byChap[key]) byChap[key] = chapter;
    });
    return Object.values(byChap).sort(chapterSort);
   } catch (e) { lastError = e; }
  }
  if (lastError) throw lastError;
  return [];
}
async function comickChapterPageUrls(chapter) {
  const hid = String(chapter.id).replace(/^comick:/, "");
  const d = await comickApi("/chapter/" + encodeURIComponent(hid) +
    "?tachiyomi=true", 12000);
  const images = (d.chapter && d.chapter.images) || d.images || [];
  const urls = images.map(img => {
    const url = typeof img === "string" ? img : (img.url || "");
    if (!url) return "";
    if (/^https?:\/\//.test(url)) return encodeURI(url);
    return "https://meo.comick.pictures/" + url.replace(/^\//, "");
  }).filter(Boolean);
  if (!urls.length) throw new Error("Comick не отдал страницы главы");
  return urls;
}


/* ---------------- Senkuro (api.senkuro.com, GraphQL) ----------------
 * Русский каталог, где «Свинарник» (Pigpen) реально есть с главами:
 * проверено вживую 2026-12-22 — slug dwaejiuri, 68 глав RU, страницы
 * отдаются с mirai.senkuro.org. Поиск индексирует английские/оригинальные
 * названия (по-русски не ищет), поэтому aliasQuery подставляет dwaeji.
 *   поиск/каталог: mangas(first, search | orderBy{field,direction}, after)
 *   тайтл: manga(slug) { titles, status, type, rating, score, chapters,
 *     cover{original{url}}, labels{titles}, branches{id,lang,chapters} }
 *   главы: mangaChapters(branchId, first, after) -> edges{node{id,number,
 *     name,volume,createdAt}}, pageInfo{hasNextPage,endCursor}
 *   страницы: mangaChapter(slug: <числовой id главы>) { pages{number,
 *     image{original{url}}} } — числовой id декодируется из base64
 *     ("MANGA_CHAPTER:<id>").
 * ID: манга senkuro:{slug}, глава senkuro:{numericId}.
 * Запросы — POST через нативный httpRequest (хост api.senkuro.com
 * в белом списке моста), в вебе — fetch. */
const SENKURO_API = "https://api.senkuro.com/graphql";
async function senkuroGql(query, variables) {
  const body = JSON.stringify({ query, variables: variables || {} });
  let text;
  if (window.Android && Android.httpRequest) {
    const res = await nativeCall("httpRequest",
      ["POST", SENKURO_API, JSON.stringify({ "Content-Type": "application/json" }), body],
      15000);
    if (!res.ok) throw new Error("Senkuro недоступен: " + humanError(res.error));
    if (res.status >= 400) {
      throw new Error("Senkuro недоступен: " + humanError("HTTP " + res.status));
    }
    text = res.text;
  } else {
    const r = await webFetch(SENKURO_API, {
      method: "POST", headers: { "Content-Type": "application/json" }, body
    }, 20000);
    if (!r.ok) throw new Error("Senkuro недоступен: " + humanError("HTTP " + r.status));
    text = await r.text();
  }
  let d;
  try { d = JSON.parse(text); }
  catch (e) { throw new Error("Senkuro недоступен: антибот-заглушка вместо данных"); }
  if (d.errors && d.errors.length) {
    console.warn("Senkuro GraphQL:", d.errors[0].message);
    throw new Error("Senkuro недоступен: источник отклонил запрос");
  }
  return d.data || {};
}
const SENKURO_STATUS = { ONGOING: "ongoing", FINISHED: "completed",
  COMPLETED: "completed", HIATUS: "hiatus", CANCELLED: "cancelled",
  ANNOUNCED: "ongoing" };
const SENKURO_TYPE = { MANGA: "Манга", MANHWA: "Манхва", MANHUA: "Маньхуа",
  COMICS: "Комикс", OEL: "Комикс", OEL_MANGA: "Комикс" };
function senkuroTitle(titles, lang) {
  const t = (Array.isArray(titles) ? titles : [])
    .find(x => x && x.lang === lang);
  return t ? t.content : "";
}
function parseSenkuroManga(m) {
  m = isPlainObject(m) ? m : {};
  const title = senkuroTitle(m.titles, "RU") ||
    senkuroTitle(m.titles, "EN") || m.slug;
  const altTitle = senkuroTitle(m.titles, "EN");
  const tags = [];
  if (SENKURO_TYPE[m.type]) tags.push(SENKURO_TYPE[m.type]);
  (Array.isArray(m.labels) ? m.labels : []).forEach(l => {
    if (!l) return;
    const name = senkuroTitle(l.titles, "RU") || senkuroTitle(l.titles, "EN");
    if (name && !tags.includes(name)) tags.push(name);
  });
  return {
    id: "senkuro:" + m.slug, source: "senkuro", slug: m.slug,
    title, altTitle: altTitle && altTitle !== title ? altTitle : "",
    cover: (m.cover && m.cover.original && m.cover.original.url) || "",
    desc: "", status: SENKURO_STATUS[m.status] || "",
    year: null, tags, authors: [],
    ageLabel: m.rating === "EXPLICIT" ? "18+" :
      m.rating === "QUESTIONABLE" ? "16+" : "",
    contentRating: m.rating === "EXPLICIT" ? "erotica" :
      (m.rating === "QUESTIONABLE" || m.rating === "SENSITIVE")
        ? "suggestive" : "safe",
    lastChapter: m.chapters ? String(m.chapters) : "",
    score: m.score || null
  };
}
const SENKURO_SORTS = [["VIEWS", "Популярные"], ["SCORE", "По рейтингу"],
  ["CHAPTERS", "Больше глав"]];
const SENKURO_FIELDS = `slug titles { lang content } status type rating score
  chapters cover { original { url } }`;
async function fetchSenkuroCatalog(opts) {
  const sortField = ["VIEWS", "SCORE", "CHAPTERS"].includes(opts.sort)
    ? opts.sort : "VIEWS";
  const args = opts.q
    ? "first: 24, search: $search"
    : "first: 24, orderBy: { field: " + sortField + ", direction: DESC }";
  const query = "query(" + (opts.q ? "$search: String, " : "") +
    "$after: String) { mangas(" + args +
    ", after: $after) { edges { node { " + SENKURO_FIELDS +
    " } } pageInfo { hasNextPage endCursor } } }";
  const d = await senkuroGql(query,
    { search: opts.q || null, after: opts.cursor || null });
  const conn = d.mangas || {};
  const items = applyRatingFilter((Array.isArray(conn.edges) ? conn.edges : [])
    .map(e => e && parseSenkuroManga(e.node)).filter(m => m && m.slug));
  return { items,
    hasNext: !!(conn.pageInfo && conn.pageInfo.hasNextPage),
    cursor: (conn.pageInfo && conn.pageInfo.endCursor) || null };
}
async function fetchSenkuroTitle(meta) {
  const d = await senkuroGql(
    "query($slug: String) { manga(slug: $slug) { " + SENKURO_FIELDS +
    " labels { titles { lang content } } } }",
    { slug: meta.slug });
  if (!d.manga) return meta;
  const parsed = parseSenkuroManga(d.manga);
  if (!parsed.cover) parsed.cover = meta.cover;
  return parsed;
}
function senkuroChapterNumericId(nodeId) {
  try {
    const b64 = String(nodeId).replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - b64.length % 4) % 4);
    const decoded = atob(padded);
    const num = decoded.split(":")[1];
    return num && /^\d+$/.test(num) ? num : "";
  } catch (e) { return ""; }
}
async function fetchSenkuroChapters(meta) {
  const d = await senkuroGql(
    "query($slug: String) { manga(slug: $slug) { branches { id lang chapters } } }",
    { slug: meta.slug });
  const branches = ((d.manga && d.manga.branches) || [])
    .filter(b => b && b.id);
  const ru = branches.find(b => b.lang === "RU");
  const branch = (ru && ru.chapters > 0) ? ru
    : branches.slice().sort((a, b) => (b.chapters || 0) - (a.chapters || 0))[0];
  if (!branch) return [];
  const chapters = [];
  let after = null;
  for (let i = 0; i < 20; i++) {
    const page = await senkuroGql(
      "query($branchId: ID, $after: String) { mangaChapters(branchId: $branchId," +
      " first: 100, after: $after) { edges { node { id number name volume" +
      " createdAt } } pageInfo { hasNextPage endCursor } } }",
      { branchId: branch.id, after });
    const conn = page.mangaChapters || {};
    (Array.isArray(conn.edges) ? conn.edges : []).forEach(e => {
      const n = e && e.node;
      if (!n) return;
      const numericId = senkuroChapterNumericId(n.id);
      if (!numericId) return;
      chapters.push({
        id: "senkuro:" + numericId, source: "senkuro",
        chapter: n.number == null ? "" : String(n.number),
        volume: n.volume == null ? "" : String(n.volume),
        title: n.name || "", lang: (branch.lang || "ru").toLowerCase(),
        pages: 0, group: "Senkuro", locked: false,
        publishAt: n.createdAt || ""
      });
    });
    if (!(conn.pageInfo && conn.pageInfo.hasNextPage)) break;
    after = conn.pageInfo.endCursor;
  }
  const seen = new Set();
  const deduped = chapters.filter(c => {
    if (seen.has(c.id)) return false;
    seen.add(c.id);
    return true;
  });
  deduped.sort(chapterSort);
  return deduped;
}
async function senkuroChapterPageUrls(chapter) {
  const numericId = String(chapter.id).replace(/^senkuro:/, "");
  const d = await senkuroGql(
    "query($slug: String) { mangaChapter(slug: $slug) { pages { number" +
    " image { original { url } } } } }",
    { slug: numericId });
  const pages = ((d.mangaChapter && d.mangaChapter.pages) || []).slice()
    .sort((a, b) => (a.number || 0) - (b.number || 0));
  const urls = pages.map(p =>
    (p.image && p.image.original && p.image.original.url) || "")
    .filter(u => /^https?:\/\//.test(u)).map(u => encodeURI(u));
  if (!urls.length) throw new Error("Senkuro не отдал страницы главы");
  return urls;
}

/* ---------------- Madara (WordPress-тема манга-сайтов) ----------------
 * Один парсер на несколько доменов. Структура проверена вживую с VM
 * на всех трёх (поиск Pigpen, карточка, глава со страницами):
 *   каталог {base}/manga/page/{n}/?m_orderby=views|latest|new-manga|rating
 *   поиск   {base}/?s={q}&post_type=wp-manga
 *   карточка {base}/manga/{slug}/ — h1, og:image, .summary__content,
 *     главы li.wp-manga-chapter a
 *   глава   {base}/manga/{slug}/{chapterSlug}/ — .reading-content img
 * ID: манга madara:{site}:{slug}, глава madara:{site}:{slug}:{chapterSlug}. */
const MADARA_SITES = {
  mangaread: { base: "https://www.mangaread.org", label: "MangaRead", slash: "/" },
  manhuaplus: { base: "https://manhuaplus.com", label: "ManhuaPlus", slash: "/" },
  // ZazaManga на URL со слешем отвечает 301 на http:// без слеша,
  // HttpURLConnection такой редирект не проходит — ей слеш не нужен.
  zazamanga: { base: "https://www.zazamanga.com", label: "ZazaManga", slash: "" }
};
function madaraPath(site, slug, chapterSlug) {
  const slash = MADARA_SITES[site].slash;
  let path = "/manga/" + encodeURIComponent(slug);
  if (chapterSlug) path += "/" + encodeURIComponent(chapterSlug);
  return path + slash;
}
const MADARA_SORTS = [["views", "Популярные"], ["latest", "Свежие главы"],
  ["new-manga", "Новые"], ["rating", "По рейтингу"]];
async function madaraHtml(site, path, timeoutMs) {
  const url = MADARA_SITES[site].base + path;
  if (window.Android && Android.fetchText) {
    const res = await nativeCall("fetchText", [url], timeoutMs || 15000);
    if (!res.ok) {
      throw new Error(MADARA_SITES[site].label + " недоступен: " +
        humanError(res.error));
    }
    return res.text;
  }
  const r = await webFetch(url, null, timeoutMs || 20000);
  if (!r.ok) throw new Error(MADARA_SITES[site].label + " недоступен: " + humanError("HTTP " + r.status));
  return r.text();
}
function madaraDoc(html) {
  return new DOMParser().parseFromString(html, "text/html");
}
function madaraSlugFromHref(href, site) {
  try {
    const u = new URL(href, MADARA_SITES[site].base);
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts[0] !== "manga" || !parts[1]) return null;
    if (["page", "feed"].includes(parts[1])) return null;
    return { slug: parts[1], chapterSlug: parts[2] || "" };
  } catch (e) { return null; }
}
function parseMadaraCatalog(html, site) {
  const doc = madaraDoc(html);
  const bySlug = {};
  const cards = $$(".page-item-detail, .c-tabs-item__content, " +
    ".manga-item, .row.c-tabs-item__content", doc);
  const scope = cards.length ? cards : [doc];
  const links = [];
  scope.forEach(root => $$("a[href]", root).forEach(a => {
    if (!a.closest("aside, .widget, .sidebar, footer, header, nav")) {
      links.push(a);
    }
  }));
  links.forEach(a => {
    const parsed = madaraSlugFromHref(a.getAttribute("href"), site);
    if (!parsed || parsed.chapterSlug) return;
    const slug = parsed.slug;
    const entry = bySlug[slug] || (bySlug[slug] = {
      id: "madara:" + site + ":" + slug, source: "madara:" + site,
      slug, title: "", altTitle: "", cover: "", desc: "", status: "",
      year: null, tags: [], authors: [], ageLabel: "",
      contentRating: "unknown", lastChapter: ""
    });
    const img = a.querySelector("img");
    if (img && !entry.cover) {
      entry.cover = img.getAttribute("data-src") || img.getAttribute("src") || "";
      if (!entry.title) entry.title = img.getAttribute("alt") || "";
    }
    const text = (a.textContent || "").trim()
      .replace(/\s+on\s+(ZazaManga|MangaRead|ManhuaPlus)$/i, "");
    if (text && text.length > 1 && !/^chapter\b/i.test(text) &&
        text.length > entry.title.length) {
      entry.title = text;
    }
    if (!entry.title && a.getAttribute("title")) {
      entry.title = a.getAttribute("title")
        .replace(/\s+on\s+(ZazaManga|MangaRead|ManhuaPlus)$/i, "");
    }
    if (!entry.cover) {
      const card = a.closest(".c-tabs-item__content, .page-item-detail, .manga-item, .item-thumb");
      const cardImg = card && card.querySelector("img");
      if (cardImg) {
        entry.cover = cardImg.getAttribute("data-src") ||
          cardImg.getAttribute("src") || "";
      }
    }
  });
  return Object.values(bySlug)
    .filter(m => m.title && !/^(top|new|latest|home)$/i.test(m.title))
    .slice(0, 30);
}
async function fetchMadaraCatalog(site, opts) {
  const page = opts.page || 1;
  let path;
  if (opts.q) {
    path = (page > 1 ? "/page/" + page + "/" : "/") +
      "?s=" + encodeURIComponent(opts.q) + "&post_type=wp-manga";
  } else {
    const slash = MADARA_SITES[site].slash;
    path = "/manga" + (page > 1 ? "/page/" + page : "") + slash +
      "?m_orderby=" + (opts.sort || "views");
  }
  const html = await madaraHtml(site, path, 12000);
  if (/captcha|cloudflare|attention required|just a moment/i.test(html) &&
      !/wp-manga|page-item-detail/i.test(html)) {
    throw new Error(MADARA_SITES[site].label +
      " недоступен: антибот-заглушка вместо каталога");
  }
  const items = parseMadaraCatalog(html, site);
  return { items, hasNext: items.length >= 12 };
}
function madaraDetailDoc(html, site, meta) {
  const doc = madaraDoc(html);
  const h1 = doc.querySelector("h1");
  const og = doc.querySelector('meta[property="og:image"]');
  const summaryImg = doc.querySelector(".summary_image img, .tab-summary img");
  const descEl = doc.querySelector(
    ".description-summary .summary__content, .description-summary, .summary__content");
  const tags = $$(".genres-content a, .post-content_item .genres-content a", doc)
    .map(a => a.textContent.trim()).filter(Boolean);
  let status = "", authors = [];
  $$(".post-content_item", doc).forEach(row => {
    const head = (row.querySelector(".summary-heading") || {}).textContent || "";
    const val = (row.querySelector(".summary-content") || {}).textContent || "";
    const v = val.trim();
    if (/status/i.test(head)) {
      if (/ongoing|on going/i.test(v)) status = "ongoing";
      else if (/completed/i.test(v)) status = "completed";
      else if (/hiatus/i.test(v)) status = "hiatus";
      else if (/cancel/i.test(v)) status = "cancelled";
    }
    if (/author|artist/i.test(head) && v) authors.push(v);
  });
  return {
    id: meta.id, source: meta.source, slug: meta.slug,
    title: h1 ? h1.textContent.trim() : meta.title,
    altTitle: meta.altTitle || "",
    cover: (summaryImg &&
      (summaryImg.getAttribute("data-src") || summaryImg.getAttribute("src"))) ||
      (og && og.getAttribute("content")) || meta.cover,
    desc: descEl ? descEl.textContent.replace(/\s+/g, " ").trim() : meta.desc,
    status: status || meta.status, year: meta.year || null,
    tags: Array.from(new Set(tags)), authors,
    ageLabel: "", contentRating: "unknown", lastChapter: ""
  };
}
async function fetchMadaraTitle(meta) {
  const site = meta.source.slice(7);
  const html = await madaraHtml(site, madaraPath(site, meta.slug));
  return madaraDetailDoc(html, site, meta);
}
async function fetchMadaraChapters(meta) {
  const site = meta.source.slice(7);
  const html = await madaraHtml(site, madaraPath(site, meta.slug));
  const doc = madaraDoc(html);
  const bySlug = {};
  $$("li.wp-manga-chapter a, .wp-manga-chapter a", doc).forEach(a => {
    const parsed = madaraSlugFromHref(a.getAttribute("href"), site);
    if (!parsed || !parsed.chapterSlug) return;
    const text = (a.textContent || "").trim()
      .replace(/\s+on\s+(ZazaManga|MangaRead|ManhuaPlus)$/i, "");
    const numMatch = text.match(/chapter\s*([\d.]+)/i) ||
      parsed.chapterSlug.match(/chapter-([\d.]+)/i);
    bySlug[parsed.chapterSlug] = {
      id: "madara:" + site + ":" + meta.slug + ":" + parsed.chapterSlug,
      source: meta.source, chapterSlug: parsed.chapterSlug,
      chapter: numMatch ? numMatch[1] : "",
      volume: "", title: text.replace(/^chapter\s*[\d.]+\s*[-:]?\s*/i, ""),
      lang: "en", pages: 0, group: MADARA_SITES[site].label,
      locked: false, publishAt: ""
    };
  });
  return Object.values(bySlug)
    .filter(c => c.chapter || /prologue|extra|special|oneshot/i.test(c.chapterSlug))
    .sort(chapterSort);
}
async function madaraChapterPageUrls(chapter, meta) {
  const site = String(chapter.source).slice(7);
  const slug = meta && meta.slug
    ? meta.slug : String(chapter.id).split(":")[2];
  const chapterSlug = chapter.chapterSlug ||
    String(chapter.id).split(":").slice(3).join(":");
  const html = await madaraHtml(site, madaraPath(site, slug, chapterSlug));
  const doc = madaraDoc(html);
  const imgs = $$(".reading-content img, .page-break img", doc);
  const urls = imgs.map(img =>
    (img.getAttribute("data-src") || img.getAttribute("src") || "").trim())
    .filter(u => /^https?:\/\//.test(u))
    .map(u => encodeURI(u));
  if (!urls.length) {
    throw new Error(MADARA_SITES[site].label + " не отдал страницы главы");
  }
  return urls;
}

/* ---------------- downloads queue ---------------- */
const dlQueue = [];
let dlActive = null;
let dlBatch = null; // {done, failed, total, quiet}
function dlKnown(id) {
  return !!state.downloads[id] ||
    (dlActive && dlActive.chapter.id === id) ||
    dlQueue.some(j => j.chapter.id === id);
}
function queueDownload(manga, chapter, opts) {
  opts = opts || {};
  if (chapter.locked) {
    if (!opts.quiet) toast("Глава закрыта на источнике, скачать нельзя");
    return false;
  }
  if (state.downloads[chapter.id]) {
    if (!opts.quiet) toast("Глава уже скачана");
    return false;
  }
  if (dlKnown(chapter.id)) {
    if (!opts.quiet) toast("Глава уже в очереди");
    return false;
  }
  dlQueue.push({ manga, chapter, queuedAt: Date.now(),
    quiet: !!opts.quiet, cancelled: false });
  if (!opts.quiet) {
    toast("Глава " + (chapter.chapter || "—") + " в очереди на скачивание");
  }
  if (!opts.batch) refreshDownloadButtons();
  processQueue();
  return true;
}
function queueDownloadBatch(manga, chapters) {
  const fresh = chapters.filter(c => !c.locked && !dlKnown(c.id));
  if (!fresh.length) return 0;
  if (!dlBatch) dlBatch = { done: 0, failed: 0, total: 0, failedJobs: [] };
  dlBatch.total += fresh.length;
  fresh.forEach(c => queueDownload(manga, c, { quiet: true, batch: true }));
  refreshDownloadButtons();
  toast("В очереди глав: " + dlBatch.total +
    ". Отменить можно в «Ещё» → скачивание.");
  return fresh.length;
}
function cancelDownloads(mangaId) {
  let removed = 0;
  for (let i = dlQueue.length - 1; i >= 0; i--) {
    if (!mangaId || dlQueue[i].manga.id === mangaId) {
      dlQueue.splice(i, 1);
      removed++;
    }
  }
  if (dlActive && (!mangaId || dlActive.manga.id === mangaId)) {
    dlActive.cancelled = true;
    removed++;
  }
  if (dlBatch) dlBatch.total = Math.max(0, dlBatch.total - removed);
  refreshDownloadButtons();
  return removed;
}
async function processQueue() {
  if (dlActive) return;
  const job = dlQueue.shift();
  if (!job) {
    refreshDownloadButtons();
    if (dlBatch && dlBatch.total > 0) {
      const b = dlBatch;
      dlBatch = null;
      toast("Скачивание завершено: готово " + b.done +
        (b.failed ? ", ошибок " + b.failed : ""));
      if (b.failedJobs.length) {
        const sheet = openSheet(`<h3>Не скачались главы</h3>
          <p class="muted">${b.failedJobs.length} глав не удалось скачать
          (сеть или источник).</p>
          <div class="row"><button class="btn" id="dl-retry-no">Закрыть</button>
          <button class="btn primary" id="dl-retry-yes">Повторить</button></div>`);
        $("#dl-retry-no", sheet).onclick = closeSheet;
        $("#dl-retry-yes", sheet).onclick = () => {
          closeSheet();
          b.failedJobs.forEach(j => queueDownload(j.manga, j.chapter,
            { quiet: true, batch: true }));
          if (!dlBatch) dlBatch = { done: 0, failed: 0,
            total: b.failedJobs.length, failedJobs: [] };
          refreshDownloadButtons();
          processQueue();
        };
      }
    } else dlBatch = null;
    return;
  }
  dlActive = job;
  refreshDownloadButtons();
  try {
    const urls = await chapterPageUrls(job.chapter, job.manga);
    if (job.cancelled) throw new Error("cancelled");
    const res = await nativeCall("downloadChapter",
      [job.chapter.id, JSON.stringify(urls)]);
    if (!res.ok) throw new Error(res.error || "download failed");
    if (job.cancelled) {
      if (window.Android && Android.deleteChapter) {
        Android.deleteChapter(job.chapter.id);
      }
      throw new Error("cancelled");
    }
    state.downloads[job.chapter.id] = {
      mangaId: job.manga.id, title: job.manga.title, cover: job.manga.cover,
      chapter: job.chapter.chapter, pages: (res.pages || []).length,
      size: res.size || 0, updated: Date.now(),
      source: sourceOf(job.manga)
    };
    const deletedAt = state.libraryDeleted[job.manga.id] || 0;
    if (!state.library[job.manga.id] && deletedAt <= job.queuedAt &&
        !state.settings.incognito) {
      state.library[job.manga.id] = Object.assign({}, job.manga,
        { shelf: "reading", updatedAt: Date.now() });
      delete state.libraryDeleted[job.manga.id];
    }
    save();
    if (dlBatch) dlBatch.done++;
    else if (!job.quiet) {
      toast("Глава " + (job.chapter.chapter || "—") +
        " скачана, читается офлайн");
    }
  } catch (e) {
    if (String(e && e.message) !== "cancelled") {
      if (dlBatch) {
        dlBatch.failed++;
        dlBatch.failedJobs.push(job);
      } else if (!job.quiet) {
        toast("Не удалось скачать главу: " + humanError(e));
      }
    }
  }
  dlActive = null;
  refreshDownloadButtons();
  processQueue();
}
function refreshDownloadButtons() {
  $$("[data-dl-btn]").forEach(btn => {
    const id = btn.getAttribute("data-dl-btn");
    const done = !!state.downloads[id];
    const active = dlActive && dlActive.chapter.id === id;
    const queued = active || dlQueue.some(j => j.chapter.id === id);
    const stateKey = done ? "done" : queued ? "queued" : "idle";
    if (btn.dataset.dlState === stateKey) return;
    btn.dataset.dlState = stateKey;
    btn.classList.toggle("done", done);
    btn.classList.toggle("busy", queued);
    btn.innerHTML = done ? pix("check")
      : queued ? `<span data-dl="${esc(id)}" class="small">…</span>`
        : pix("download");
  });
}
function fmtSize(bytes) {
  if (!bytes) return "0 МБ";
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " КБ";
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " МБ";
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + " ГБ";
}

/* ---------------- chrome: tabbar, sheets, overlays ---------------- */
const TABS = [
  ["home", "home", "Главная"],
  ["catalog", "search", "Каталог"],
  ["library", "book", "Библиотека"],
  ["more", "more", "Ещё"]
];
function renderTabbar() {
  $("#tabbar").innerHTML = TABS.map(([id, icon, label]) =>
    `<button data-tab="${id}" class="${tab === id ? "on" : ""}">${pix(icon)}<span>${label}</span></button>`
  ).join("");
  $$("#tabbar button").forEach(b => b.onclick = () => {
    tab = b.getAttribute("data-tab");
    window.scrollTo(0, 0);
    render();
  });
}
let sheetOpen = false;
let suppressPop = false;
function openSheet(html) {
  const wasOpen = sheetOpen;
  closeSheet(true);
  const root = $("#sheet-root");
  root.innerHTML = `<div class="sheet-back"></div><div class="sheet" role="dialog" aria-modal="true"><div class="grab"></div>${html}</div>`;
  sheetOpen = true;
  if (!wasOpen) history.pushState({ sheet: true }, "");
  $(".sheet-back", root).onclick = () => closeSheet();
  return $(".sheet", root);
}
function closeSheet(fromPop) {
  if (!sheetOpen) { $("#sheet-root").innerHTML = ""; return; }
  sheetOpen = false;
  $("#sheet-root").innerHTML = "";
  if (!fromPop) { suppressPop = true; history.back(); }
}

function pushOverlay(kind, el, onClose) {
  $("#overlay-root").appendChild(el);
  overlayStack.push({ kind, el, onClose });
  history.pushState({ overlay: kind }, "");
}
function closeTopOverlay(fromPop) {
  closeSheet(true);
  const top = overlayStack.pop();
  if (!top) return false;
  if (top.onClose) top.onClose();
  top.el.remove();
  if (!fromPop) { suppressPop = true; history.back(); }
  return true;
}
window.addEventListener("popstate", () => {
  if (suppressPop) { suppressPop = false; return; }
  if (sheetOpen) { closeSheet(true); return; }
  closeTopOverlay(true);
});

function coverCard(m, delay) {
  const inLib = !!state.library[m.id];
  const fresh = state.newChapters[m.id];
  return `<button class="card" data-manga="${esc(m.id)}" style="animation-delay:${(Math.min(delay || 0, 11)) * 40}ms">
    <span class="cover">
      ${m.cover ? `<img loading="lazy" src="${esc(m.cover)}" alt="" data-cover-title="${esc(m.title)}">` : genCover(m.title)}
      ${inLib ? `<span class="badge">${esc(shelfLabel(state.library[m.id].shelf) || "в библиотеке")}</span>` : ""}
      ${fresh ? `<span class="badge new">+${fresh}</span>` : ""}
    </span>
    <span class="t">${esc(m.title)}</span>
    <span class="s">${esc([m.year, STATUS_RU[m.status] || "",
      sourceOf(m) !== "mangadex" ? SOURCE_LABELS[sourceOf(m)] : ""]
      .filter(Boolean).join(" · "))}</span>
  </button>`;
}
document.addEventListener("error", e => {
  const img = e.target;
  if (img && img.tagName === "IMG" && img.hasAttribute("data-cover-title")) {
    coverImgError(img);
  }
}, true);
function bindCards(root, metas) {
  $$("[data-manga]", root).forEach(card => {
    card.onclick = () => {
      const m = metas[card.getAttribute("data-manga")] ||
        state.library[card.getAttribute("data-manga")];
      if (m) openDetail(m);
    };
  });
}
function skeletonGrid(n) {
  return `<div class="grid">${Array.from({ length: n || 9 }, () =>
    `<div><div class="skel"></div></div>`).join("")}</div>`;
}

/* ---------------- офлайн-кэш каталога ---------------- */
function catalogCacheKey(parts) { return JSON.stringify(parts); }
function cacheCatalog(key, items) {
  try {
    const all = JSON.parse(localStorage.getItem("tush.catalogCache") || "{}");
    all[key] = { items: items.slice(0, 30), ts: Date.now() };
    const keys = Object.keys(all);
    if (keys.length > 12) {
      keys.sort((a, b) => (all[a].ts || 0) - (all[b].ts || 0));
      keys.slice(0, keys.length - 12).forEach(k => delete all[k]);
    }
    localStorage.setItem("tush.catalogCache", JSON.stringify(all));
  } catch (e) { /* кэш не критичен */ }
}
function readCatalogCache(key) {
  try {
    const all = JSON.parse(localStorage.getItem("tush.catalogCache") || "{}");
    const entry = all[key];
    if (!entry || !Array.isArray(entry.items)) return null;
    const items = entry.items.filter(m => m && m.id && m.title);
    return items.length ? { items, ts: entry.ts || 0 } : null;
  } catch (e) { return null; }
}
let randomBusy = false;
async function openRandomManga() {
  if (randomBusy) return;
  randomBusy = true;
  toast("Кручу рулетку…");
  try {
    const source = state.settings.source;
    if (source !== "mangadex") {
      const sorts = catalogSortsFor(source);
      const sort = sorts.length ? sorts[0][0] : "";
      let res;
      if (source === "senkuro") {
        // Курсорная пагинация: проходим несколько страниц локально,
        // каталог не трогаем.
        let cursor = null;
        const steps = 1 + Math.floor(Math.random() * 6);
        for (let i = 0; i < steps; i++) {
          res = await fetchSourceCatalog(source,
            { page: i + 1, q: "", sort, cursor, genreId: "" });
          cursor = res.cursor;
          if (!res.hasNext || !cursor) break;
        }
      } else {
        let page = 1 + Math.floor(Math.random() * 10);
        res = await fetchSourceCatalog(source, { page, q: "", sort, genreId: "" });
        if (!res.items.length && page > 1) {
          res = await fetchSourceCatalog(source, { page: 1, q: "", sort, genreId: "" });
        }
      }
      if (!res || !res.items.length) {
        toast("Рулетка пустая, попробуй ещё раз");
        return;
      }
      openDetail(res.items[Math.floor(Math.random() * res.items.length)]);
      return;
    }
    const offset = Math.floor(Math.random() * 400);
    const d = await api(mangaQuery({
      limit: 24, offset,
      lang: state.settings.lang === "all" ? "ru" : state.settings.lang,
      sort: state.settings.sort
    }));
    const items = (Array.isArray(d.data) ? d.data : []).map(parseManga);
    if (!items.length) { toast("Рулетка пустая, попробуй ещё раз"); return; }
    openDetail(items[Math.floor(Math.random() * items.length)]);
  } catch (e) {
    toast("Случайная манга не открылась: " + humanError(e));
  } finally {
    randomBusy = false;
  }
}

/* ---------------- home ---------------- */
let popularCache = null;
function greeting() {
  const h = new Date().getHours();
  if (h < 5) return "Ночь, а ты читаешь";
  if (h < 12) return "Доброе утро, Максим";
  if (h < 18) return "Добрый день, Максим";
  return "Добрый вечер, Максим";
}
function renderHome(app) {
  const progEntries = Object.entries(state.progress)
    .sort((a, b) => ((b[1].updatedAt || b[1].updated || 0) -
      (a[1].updatedAt || a[1].updated || 0)));
  const cont = progEntries.length ? progEntries[0] : null;
  const contMeta = cont ? (state.library[cont[0]] ||
    state.imports.find(i => i.id === cont[0])) : null;
  const lib = sortedLibrary().slice(0, 6);
  app.innerHTML = `
    <div class="banner"><canvas id="banner-canvas"></canvas>
      <div class="banner-in">
        <h1>${esc(greeting())}</h1>
        <p>Манга онлайн: MangaDex, MangaLib, ReManga, Comick и ещё. Офлайн — скачанные главы и твои файлы.</p>
      </div>
    </div>
    ${cont && contMeta ? `
    <div class="section">
      <div class="section-head"><h2>Продолжить</h2></div>
      <button class="continue-card" id="continue-btn">
        ${contMeta.cover || (contMeta.pages && contMeta.pages[0])
          ? `<img src="${esc(contMeta.cover || contMeta.pages[0])}" alt="" data-cover-title="${esc(contMeta.title)}">`
          : genCover(contMeta.title)}
        <span style="flex:1;min-width:0">
          <span class="t">${esc(contMeta.title)}</span>
          <span class="muted small" style="display:block;margin-top:3px">
            Глава ${esc(cont[1].chapter || "—")} · страница ${(cont[1].page || 0) + 1} из ${cont[1].pages || "?"}
          </span>
          <span class="progress"><i style="width:${cont[1].pages ? Math.round(((cont[1].page || 0) + 1) * 100 / cont[1].pages) : 0}%"></i></span>
        </span>
        ${pix("play")}
      </button>
    </div>` : ""}
    ${lib.length ? `
    <div class="section">
      <div class="section-head"><h2>Твоя библиотека</h2>
        <button class="more" data-goto="library">Вся библиотека</button></div>
      <div class="grid" id="home-lib">${lib.map((m, i) => coverCard(m, i)).join("")}</div>
    </div>` : ""}
    <div class="section">
      <div class="section-head"><h2>Популярное на русском · MangaDex</h2>
        <button class="more" data-goto="catalog">Каталог</button></div>
      <div id="home-popular">${popularCache ? "" : skeletonGrid(12)}</div>
    </div>
    ${state.history.length ? `
    <div class="section">
      <div class="section-head"><h2>История</h2>
        <button class="more" id="home-history">Вся история</button></div>
      ${state.history.slice(0, 3).map(h => historyRow(h)).join("")}
    </div>` : ""}
    <div class="section" style="padding-bottom:8px">
      <div class="row">
        <button class="btn" id="home-random">${pix("dice")} Случайная манга</button>
        <button class="btn" id="home-import">${pix("plus")} Импорт файла</button>
      </div>
    </div>`;
  drawBanner();
  $$("[data-goto]", app).forEach(b => b.onclick = () => {
    tab = b.getAttribute("data-goto");
    window.scrollTo(0, 0);
    render();
  });
  $("#home-import", app).onclick = importManga;
  $("#home-random", app).onclick = openRandomManga;
  const histBtn = $("#home-history", app);
  if (histBtn) histBtn.onclick = openHistoryScreen;
  bindHistoryRows(app);
  bindCards(app, {});
  if (cont && contMeta) {
    $("#continue-btn", app).onclick = () => continueReading(cont[0], cont[1]);
  }
  const popEl = $("#home-popular", app);
  const showPopular = items => {
    const metas = {};
    items.forEach(m => metas[m.id] = m);
    popEl.innerHTML = `<div class="grid">${items.map((m, i) => coverCard(m, i)).join("")}</div>`;
    bindCards(popEl, metas);
  };
  const popularKey = catalogCacheKey(["popular-ru", state.settings.rating]);
  if (popularCache && popularCache.key === popularKey) {
    showPopular(popularCache.items);
  } else {
    popularCache = null;
    const cached = readCatalogCache(popularKey);
    if (cached) {
      popularCache = { key: popularKey, items: cached.items };
      showPopular(cached.items);
    }
    api(mangaQuery({ limit: 12, lang: "ru" }))
      .then(d => {
        const items = (Array.isArray(d.data) ? d.data : []).map(parseManga);
        popularCache = { key: popularKey, items };
        cacheCatalog(popularKey, items);
        if (document.body.contains(popEl)) showPopular(items);
      })
      .catch(() => {
        if (!cached && document.body.contains(popEl)) {
          popEl.innerHTML = `<div class="empty"><div class="big">Нет сети</div>
            Популярное подгрузится, когда появится интернет. Скачанное и импортированное читается офлайн из библиотеки.<br><br>
            <button class="btn" data-pop-retry>${pix("refresh")} Повторить</button></div>`;
          const retry = $("[data-pop-retry]", popEl);
          if (retry) retry.onclick = () => renderHome(app);
        }
      });
  }
}
async function continueReading(mangaId, prog) {
  const imp = state.imports.find(i => i.id === mangaId);
  if (imp) { openImportReader(imp, prog.page || 0); return; }
  const meta = state.library[mangaId];
  if (!meta) return;
  toast("Открываю главу…");
  try {
    const pref = state.mangaPrefs[mangaId] || {};
    const prefLang = pref.lang && pref.lang !== "both" ? pref.lang : null;
    const langs = prefLang ? [prefLang, prefLang === "ru" ? "en" : "ru"]
      : state.settings.lang === "en" ? ["en", "ru"] : ["ru", "en"];
    const chapters = await fetchChaptersFor(meta, langs, pref.group || "");
    const idx = chapters.findIndex(c => c.id === prog.chapterId);
    if (idx < 0) { openDetail(meta); return; }
    openReader(meta, chapters, idx, prog.page || 0);
  } catch (e) {
    if (state.downloads[prog.chapterId]) {
      const dl = state.downloads[prog.chapterId];
      openReader(meta, [{ id: prog.chapterId, chapter: dl.chapter, title: "",
        lang: "", pages: dl.pages, group: "",
        source: dl.source || sourceOf(meta) }], 0, prog.page || 0);
    } else {
      toast("Нет сети, а глава не скачана");
    }
  }
}
let bannerAnim = 0;
function drawBanner() {
  const canvas = $("#banner-canvas");
  if (!canvas) return;
  cancelAnimationFrame(bannerAnim);
  const ctx = canvas.getContext("2d");
  const fg = getComputedStyle(document.documentElement).getPropertyValue("--fg").trim() || "#fff";
  let t = 0;
  const reduced = window.matchMedia &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const frame = () => {
    if (!document.body.contains(canvas)) return;
    if (overlayStack.length || document.hidden) {
      bannerAnim = requestAnimationFrame(frame);
      return;
    }
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== w * 2) { canvas.width = w * 2; canvas.height = h * 2; }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = fg;
    const step = 22;
    for (let y = step / 2; y < canvas.height; y += step) {
      for (let x = step / 2; x < canvas.width; x += step) {
        const v = 0.5 + 0.5 * Math.sin(x * 0.004 + y * 0.006 + t * 0.02);
        const edge = Math.max(0, (x / canvas.width - 0.35)) * 1.4;
        const r = (0.6 + v * 3.2) * Math.min(1, edge + 0.12);
        ctx.globalAlpha = 0.10 + v * 0.5 * Math.min(1, edge + 0.1);
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    t++;
    if (!reduced) bannerAnim = requestAnimationFrame(frame);
  };
  frame();
}

/* ---------------- catalog ---------------- */
const GENRES = [
  ["Все", ""], ["Экшен", "Action"], ["Приключения", "Adventure"],
  ["Комедия", "Comedy"], ["Драма", "Drama"], ["Фэнтези", "Fantasy"],
  ["Фантастика", "Sci-Fi"], ["Романтика", "Romance"], ["Повседневность", "Slice of Life"],
  ["Ужасы", "Horror"], ["Триллер", "Thriller"], ["Психология", "Psychological"],
  ["Мистика", "Supernatural"], ["Боевые искусства", "Martial Arts"],
  ["Школа", "School Life"], ["Спорт", "Sports"], ["История", "Historical"],
  ["Магия", "Magic"], ["Исекай", "Isekai"], ["Реинкарнация", "Reincarnation"],
  ["Выживание", "Survival"], ["Криминал", "Crime"], ["Меха", "Mecha"],
  ["Музыка", "Music"], ["Вампиры", "Vampires"], ["Зомби", "Zombies"],
  ["Ваншот", "Oneshot"]
];
let tagIds = null;
const catalog = { q: "", genre: "", offset: 0, items: [], metas: {},
  loading: false, done: false, libGenre: "", libSort: "views",
  libGenres: null, libGenresFailed: false, srcSort: "", gen: 0,
  nextPage: 1, cursor: null };
function catalogSortsFor(source) {
  if (source === "mangalib") return LIB_SORTS;
  if (source === "remanga") return REMANGA_SORTS;
  if (source === "comick") return COMICK_SORTS;
  if (source === "senkuro") return SENKURO_SORTS;
  if (source.startsWith("madara:")) return MADARA_SORTS;
  return [];
}
function renderCatalog(app) {
  const source = state.settings.source;
  const isDex = source === "mangadex";
  const isLib = source === "mangalib";
  const sorts = catalogSortsFor(source);
  if (sorts.length && !sorts.some(([v]) => v === catalog.srcSort)) {
    catalog.srcSort = isLib ? catalog.libSort : sorts[0][0];
  }
  const genreChips = isLib
    ? (catalog.libGenres
        ? [["", "Все"]].concat(catalog.libGenres.map(g => [g.id, g.name]))
            .map(([id, name]) =>
              `<button class="chip ${catalog.libGenre === id ? "on" : ""}" data-lib-genre="${esc(id)}">${esc(name)}</button>`).join("")
        : `<span class="chip on" aria-disabled="true">Жанры грузятся…</span>`)
    : isDex
      ? GENRES.map(([ru, en]) =>
          `<button class="chip ${catalog.genre === en ? "on" : ""}" data-genre="${esc(en)}">${esc(ru)}</button>`).join("")
      : "";
  const sourceHint = (SOURCES.find(([id]) => id === source) || [])[2] || "";
  app.innerHTML = `
    <div class="chips" style="padding-top:14px">
      ${SOURCES.map(([v, l]) =>
        `<button class="chip ${source === v ? "on" : ""}" data-source="${v}">${l}</button>`).join("")}
    </div>
    <p class="muted small" style="margin:8px 16px 0">${esc(SOURCE_LABELS[source] || "")} — ${esc(sourceHint)}. Поиск идёт по выбранному источнику.</p>
    ${(source === "mangalib" || source === "remanga") &&
      window.Android && Android.isVpn && Android.isVpn()
      ? `<p class="muted small" style="margin:8px 16px 0">Включён VPN: ${esc(SOURCE_LABELS[source])} режет зарубежные IP, главы могут не открываться. Выключи VPN или добавь «Тушь» в исключения VPN (раздельное туннелирование).</p>`
      : ""}
    <div class="search">${pix("search")}
      <input id="cat-q" type="search" placeholder="${isLib
        ? "Название: Свинарник, Pigpen, Dwaeji Uri…"
        : source === "senkuro"
          ? "Поиск по-английски: Pigpen, Dwaeji…"
          : "Название манги"}"
        value="${esc(catalog.q)}" autocomplete="off">
    </div>
    ${genreChips ? `<div class="chips" id="cat-genres">${genreChips}</div>` : ""}
    <div class="chips">
      ${isDex
        ? [["ru", "На русском"], ["en", "In English"], ["all", "Любой язык"]].map(([v, l]) =>
            `<button class="chip ${state.settings.lang === v ? "on" : ""}" data-lang="${v}">${l}</button>`).join("") +
          [["followedCount", "Популярные"], ["latestUploadedChapter", "Свежие главы"],
           ["createdAt", "Новые"], ["year", "По году"]].map(([v, l]) =>
            `<button class="chip ${state.settings.sort === v ? "on" : ""}" data-sort="${v}">${l}</button>`).join("")
        : (catalog.q && ["remanga", "senkuro"].includes(source) ||
            (catalog.q && source.startsWith("madara:"))
            ? `<span class="muted small" style="padding:6px 2px">Поиск по ${esc(SOURCE_LABELS[source] || "")} идёт по релевантности, сортировка тут не работает.</span>`
            : sorts.map(([v, l]) =>
            `<button class="chip ${catalog.srcSort === v ? "on" : ""}" data-src-sort="${v}">${l}</button>`).join(""))}
    </div>
    <div class="section"><div id="cat-grid">${skeletonGrid(9)}</div>
      <div id="cat-more" style="margin-top:16px"></div>
    </div>`;
  let debounce = 0;
  $("#cat-q", app).addEventListener("input", e => {
    catalog.q = e.target.value.trim();
    clearTimeout(debounce);
    const value = catalog.q;
    debounce = setTimeout(() => {
      if (catalog.q === value && document.body.contains(app)) {
        loadCatalog(true);
      }
    }, 450);
  });
  $$("[data-source]", app).forEach(b => b.onclick = () => {
    if (state.settings.source === b.getAttribute("data-source")) return;
    state.settings.source = b.getAttribute("data-source");
    catalog.srcSort = "";
    catalog.loading = false;
    saveSettings();
    renderCatalog(app);
  });
  $$("[data-genre]", app).forEach(b => b.onclick = () => {
    catalog.genre = b.getAttribute("data-genre");
    $$("[data-genre]", app).forEach(x => x.classList.toggle("on", x === b));
    loadCatalog(true);
  });
  $$("[data-lib-genre]", app).forEach(b => b.onclick = () => {
    catalog.libGenre = b.getAttribute("data-lib-genre");
    $$("[data-lib-genre]", app).forEach(x => x.classList.toggle("on", x === b));
    loadCatalog(true);
  });
  $$("[data-lang]", app).forEach(b => b.onclick = () => {
    state.settings.lang = b.getAttribute("data-lang"); saveSettings();
    renderCatalog(app);
  });
  $$("[data-sort]", app).forEach(b => b.onclick = () => {
    state.settings.sort = b.getAttribute("data-sort"); saveSettings();
    renderCatalog(app);
  });
  $$("[data-src-sort]", app).forEach(b => b.onclick = () => {
    catalog.srcSort = b.getAttribute("data-src-sort");
    if (isLib) catalog.libSort = catalog.srcSort;
    renderCatalog(app);
  });
  if (isLib && !catalog.libGenres && !catalog.libGenresFailed) {
    fetchLibGenres().then(genres => {
      catalog.libGenres = genres;
      if (tab === "catalog" && state.settings.source === "mangalib") {
        const wrap = $("#cat-genres");
        if (wrap) {
          wrap.innerHTML = [["", "Все"]].concat(genres.map(g => [g.id, g.name]))
            .map(([id, name]) =>
              `<button class="chip ${catalog.libGenre === id ? "on" : ""}" data-lib-genre="${esc(id)}">${esc(name)}</button>`).join("");
          $$("[data-lib-genre]", wrap).forEach(b => b.onclick = () => {
            catalog.libGenre = b.getAttribute("data-lib-genre");
            $$("[data-lib-genre]", wrap).forEach(x => x.classList.toggle("on", x === b));
            loadCatalog(true);
          });
        }
      }
    }).catch(() => {
      catalog.libGenresFailed = true;
      if (tab !== "catalog" || state.settings.source !== "mangalib") return;
      const wrap = $("#cat-genres");
      if (wrap) {
        wrap.innerHTML = `<span class="chip" aria-disabled="true">Жанры MangaLib недоступны</span>`;
      }
    });
  }
  loadCatalog(true);
}
function aliasQuery(source, q) {
  const key = String(q || "").trim().toLowerCase()
    .replace(/[\s_-]+/g, " ").replace(/[!?.]+$/, "");
  if (!["свинарник", "dwaeji uri", "dwaejiuri", "dwaeji",
        "pigpen", "pig pen"].includes(key)) {
    return q;
  }
  if (source === "mangalib" || source === "remanga") return "Свинарник";
  if (source === "madara:zazamanga" || source === "senkuro") return "dwaeji";
  return "Pigpen";
}
async function fetchSourceCatalog(source, opts) {
  opts = Object.assign({}, opts, { q: aliasQuery(source, opts.q) });
  if (source === "mangalib") {
    return fetchLibCatalog({ page: opts.page, q: opts.q,
      genreId: opts.genreId != null ? opts.genreId : catalog.libGenre,
      sort: opts.sort });
  }
  if (source === "remanga") return fetchRemangaCatalog(opts);
  if (source === "comick") return fetchComickCatalog(opts);
  if (source === "senkuro") return fetchSenkuroCatalog(opts);
  if (source.startsWith("madara:")) {
    return fetchMadaraCatalog(source.slice(7), opts);
  }
  throw new Error("Неизвестный источник");
}
function catalogMoreHtml() {
  return catalog.done ? "" :
    `<button class="btn wide" id="cat-more-btn">Показать ещё</button>`;
}
function bindCatalogMore(grid) {
  const more = $("#cat-more");
  if (!more) return;
  more.innerHTML = catalogMoreHtml();
  const btn = $("#cat-more-btn", more);
  if (btn) btn.onclick = () => {
    btn.disabled = true;
    btn.textContent = "Загружаю…";
    loadCatalog(false);
  };
}
function appendCatalogItems(grid, newItems, reset) {
  const seen = new Set(catalog.items.map(m => m.id));
  const fresh = newItems.filter(m => m && m.id && !seen.has(m.id));
  fresh.forEach(m => catalog.metas[m.id] = m);
  catalog.items = catalog.items.concat(fresh);
  if (!catalog.items.length) return fresh;
  if (reset || !$(".grid", grid)) {
    grid.innerHTML = `<div class="grid">${catalog.items
      .map((m, i) => coverCard(m, i % 12)).join("")}</div>`;
    bindCards(grid, catalog.metas);
  } else if (fresh.length) {
    const gridEl = $(".grid", grid);
    const startIdx = catalog.items.length - fresh.length;
    gridEl.insertAdjacentHTML("beforeend",
      fresh.map((m, i) => coverCard(m, (startIdx + i) % 12)).join(""));
    bindCards(gridEl, catalog.metas);
  }
  return fresh;
}
function catalogEmptyHtml(label, message, withRetry) {
  return `<div class="empty"><div class="big">${esc(label)}</div>
    ${esc(message)}<br><br>
    ${withRetry ? `<button class="btn" data-cat-retry>${pix("refresh")} Повторить</button> ` : ""}
    ${catalog.q ? `<button class="btn" data-cat-reset>Сбросить поиск</button>` : ""}
    </div>`;
}
function bindCatalogEmpty(grid) {
  const retry = $("[data-cat-retry]", grid);
  if (retry) retry.onclick = () => loadCatalog(true);
  const reset = $("[data-cat-reset]", grid);
  if (reset) reset.onclick = () => {
    catalog.q = "";
    catalog.genre = "";
    catalog.libGenre = "";
    if (tab === "catalog") render();
    else loadCatalog(true);
  };
}
async function loadSourceCatalog(reset, grid, gen) {
  const source = state.settings.source;
  const label = SOURCE_LABELS[source] || source;
  const cacheKey = catalogCacheKey(["srccat", source, catalog.q,
    source === "mangalib" ? catalog.libGenre : "", catalog.srcSort,
    state.settings.rating]);
  try {
    const res = await fetchSourceCatalog(source, {
      page: catalog.nextPage, q: catalog.q, sort: catalog.srcSort,
      cursor: catalog.cursor
    });
    if (gen !== catalog.gen) return;
    catalog.nextPage++;
    if (res.cursor !== undefined) catalog.cursor = res.cursor;
    if (reset && res.items.length) cacheCatalog(cacheKey, res.items);
    const fresh = appendCatalogItems(grid, res.items, reset);
    catalog.done = !res.hasNext || !res.items.length ||
      (!fresh.length && reset);
    if (!catalog.items.length) {
      grid.innerHTML = catalogEmptyHtml("Ничего не нашлось: " + label,
        "Попробуй другое название или другой источник выше.", false);
      bindCatalogEmpty(grid);
    }
    bindCatalogMore(grid);
  } catch (e) {
    if (gen !== catalog.gen) return;
    const cached = !catalog.items.length && readCatalogCache(cacheKey);
    if (cached) {
      catalog.items = [];
      appendCatalogItems(grid, cached.items, true);
      grid.insertAdjacentHTML("afterbegin",
        `<p class="muted small" style="margin:0 0 12px">
        ${esc(label)} недоступен — показываю сохранённый каталог от ${new Date(cached.ts).toLocaleDateString("ru")}.
        <button class="more" data-cat-retry>Попробовать снова</button></p>`);
      bindCatalogEmpty(grid);
      const more = $("#cat-more");
      if (more) more.innerHTML = "";
    } else if (!catalog.items.length) {
      grid.innerHTML = catalogEmptyHtml(label + " недоступен",
        humanError(e) + ". Скачанные главы читаются офлайн из библиотеки.",
        true);
      bindCatalogEmpty(grid);
      const more = $("#cat-more");
      if (more) more.innerHTML = "";
    } else {
      toast(label + " недоступен, не удалось подгрузить ещё: " +
        humanError(e));
      bindCatalogMore(grid);
    }
  }
}
async function ensureTags() {
  if (tagIds) return tagIds;
  try {
    const d = await api("/manga/tag");
    tagIds = {};
    (Array.isArray(d.data) ? d.data : []).forEach(t => {
      const name = t && t.attributes && t.attributes.name &&
        t.attributes.name.en;
      if (name) tagIds[name] = t.id;
    });
  } catch (e) {
    tagIds = {};
    toast("Жанры MangaDex не загрузились, показываю без фильтра");
  }
  return tagIds;
}
async function loadCatalog(reset) {
  const grid = $("#cat-grid");
  if (!grid || (catalog.loading && !reset)) return;
  const gen = reset ? ++catalog.gen : catalog.gen;
  if (reset) {
    catalog.offset = 0; catalog.items = []; catalog.metas = {};
    catalog.done = false; catalog.nextPage = 1; catalog.cursor = null;
    const more = $("#cat-more");
    if (more) more.innerHTML = "";
  }
  catalog.loading = true;
  if (reset) grid.innerHTML = skeletonGrid(9);
  if (state.settings.source !== "mangadex") {
    await loadSourceCatalog(reset, grid, gen);
    if (gen === catalog.gen) catalog.loading = false;
    return;
  }
  try {
    let tagId = "";
    if (catalog.genre) {
      const tags = await ensureTags();
      if (gen !== catalog.gen) return;
      tagId = tags[catalog.genre] || "";
      if (!tagId && Object.keys(tags).length) {
        toast("Жанр не нашёлся на MangaDex, показываю без фильтра");
      }
    }
    const d = await api(mangaQuery({
      limit: 24, offset: catalog.offset, lang: state.settings.lang,
      title: catalog.q, sort: state.settings.sort, tagId
    }));
    if (gen !== catalog.gen) return;
    const items = (Array.isArray(d.data) ? d.data : []).map(parseManga);
    if (reset && items.length) {
      cacheCatalog(catalogCacheKey(["cat", catalog.q, catalog.genre,
        state.settings.lang, state.settings.sort, state.settings.rating]), items);
    }
    catalog.offset += items.length;
    catalog.done = items.length < 24 || catalog.offset >= (d.total || 0);
    appendCatalogItems(grid, items, reset);
    if (!catalog.items.length) {
      grid.innerHTML = catalogEmptyHtml("Ничего не нашлось",
        "Попробуй другое название или язык. Английские названия находятся надёжнее русских.",
        false);
      bindCatalogEmpty(grid);
    }
    bindCatalogMore(grid);
  } catch (e) {
    if (gen !== catalog.gen) return;
    const cached = !catalog.items.length && readCatalogCache(catalogCacheKey(
      ["cat", catalog.q, catalog.genre, state.settings.lang,
       state.settings.sort, state.settings.rating]));
    if (cached) {
      catalog.items = [];
      appendCatalogItems(grid, cached.items, true);
      grid.insertAdjacentHTML("afterbegin",
        `<p class="muted small" style="margin:0 0 12px">
        Нет сети — показываю сохранённый каталог от ${new Date(cached.ts).toLocaleDateString("ru")}.
        <button class="more" data-cat-retry>Попробовать снова</button></p>`);
      bindCatalogEmpty(grid);
      const more = $("#cat-more");
      if (more) more.innerHTML = "";
    } else if (!catalog.items.length) {
      grid.innerHTML = catalogEmptyHtml("Не удалось загрузить каталог",
        humanError(e) + ". Офлайн-главы лежат в библиотеке.", true);
      bindCatalogEmpty(grid);
      const more = $("#cat-more");
      if (more) more.innerHTML = "";
    } else {
      toast("Не удалось подгрузить ещё: " + humanError(e));
      bindCatalogMore(grid);
    }
  }
  if (gen === catalog.gen) catalog.loading = false;
}

/* ---------------- library ---------------- */
const libraryView = { shelf: "all", sort: "recent" };
function sortedLibrary() {
  let lib = Object.values(state.library);
  if (libraryView.shelf !== "all") {
    lib = lib.filter(m => (m.shelf || "reading") === libraryView.shelf);
  }
  const prog = id => state.progress[id];
  if (libraryView.sort === "title") {
    lib.sort((a, b) => String(a.title).localeCompare(String(b.title), "ru"));
  } else if (libraryView.sort === "progress") {
    lib.sort((a, b) => {
      const pa = prog(a.id), pb = prog(b.id);
      const va = pa && pa.pages ? pa.page / pa.pages : -1;
      const vb = pb && pb.pages ? pb.page / pb.pages : -1;
      return vb - va;
    });
  } else if (libraryView.sort === "new") {
    lib.sort((a, b) => (state.newChapters[b.id] || 0) - (state.newChapters[a.id] || 0));
  } else {
    lib.sort((a, b) => {
      const ta = Math.max((prog(a.id) || {}).updatedAt || 0, a.updatedAt || 0);
      const tb = Math.max((prog(b.id) || {}).updatedAt || 0, b.updatedAt || 0);
      return tb - ta;
    });
  }
  return lib;
}
function renderLibrary(app) {
  const lib = sortedLibrary();
  const libTotal = Object.keys(state.library).length;
  const dlCount = Object.keys(state.downloads).length;
  const dlSize = Object.values(state.downloads).reduce((s, d) => s + (d.size || 0), 0);
  app.innerHTML = `
    <div class="section">
      <div class="section-head"><h2>Библиотека</h2>
        <button class="more" id="lib-check">Проверить обновления</button></div>
      ${libTotal ? `
      <div class="chips" style="padding:0 0 10px" id="lib-shelves">
        ${[["all", "Все"]].concat(SHELVES).map(([v, l]) =>
          `<button class="chip ${libraryView.shelf === v ? "on" : ""}" data-shelf="${v}">${l}</button>`).join("")}
      </div>
      <div class="chips" style="padding:0 0 14px" id="lib-sort">
        ${[["recent", "Недавние"], ["title", "По названию"],
           ["progress", "По прогрессу"], ["new", "Новые главы"]].map(([v, l]) =>
          `<button class="chip ${libraryView.sort === v ? "on" : ""}" data-lib-sort="${v}">${l}</button>`).join("")}
      </div>` : ""}
      ${lib.length ? `<div class="grid" id="lib-grid">${lib.map((m, i) => coverCard(m, i)).join("")}</div>`
        : `<div class="empty"><div class="big">${libTotal ? "На этой полке пусто" : "Пока пусто"}</div>
           ${libTotal ? "Переложи сюда мангу из её карточки." :
             "Найди мангу в каталоге и добавь сердечком — или импортируй свой файл."}</div>`}
    </div>
    <div class="section">
      <div class="section-head"><h2>Мои файлы</h2></div>
      ${state.imports.length ? state.imports.map(imp => `
        <div class="list-row">
          <img src="${esc(imp.pages[0] || "")}" alt="" data-cover-title="${esc(imp.title)}" style="width:44px;height:62px;object-fit:cover;border-radius:7px;background:var(--bg2);flex-shrink:0">
          <span class="grow"><span class="a">${esc(imp.title)}</span>
            <span class="b" style="display:block">${imp.pages.length} стр. · ${fmtSize(imp.size)} · офлайн</span></span>
          <button class="icon-btn" data-imp-del="${esc(imp.id)}" aria-label="Удалить">${pix("trash")}</button>
          <button class="btn primary" data-imp-open="${esc(imp.id)}" style="flex-shrink:0">${pix("play")} Читать</button>
        </div>`).join("")
        : `<p class="muted small">CBZ, ZIP, PDF или картинка — любая манга с телефона будет читаться здесь офлайн.</p>`}
      <button class="btn wide" id="lib-import" style="margin-top:6px">${pix("plus")} Импортировать файл</button>
    </div>
    <div class="section" style="padding-bottom:10px">
      <div class="section-head"><h2>Скачанное</h2></div>
      <p class="muted small">${dlCount} глав · ${fmtSize(dlSize)}. Скачанные главы открываются без интернета —
        удобно там, где связь глушат.</p>
      ${dlCount ? `<button class="btn wide" id="lib-dl-manage">${pix("download")} Управление скачанным</button>` : ""}
    </div>`;
  bindCards(app, {});
  $$("[data-shelf]", app).forEach(b => b.onclick = () => {
    libraryView.shelf = b.getAttribute("data-shelf");
    renderLibrary(app);
  });
  $$("[data-lib-sort]", app).forEach(b => b.onclick = () => {
    libraryView.sort = b.getAttribute("data-lib-sort");
    renderLibrary(app);
  });
  $("#lib-import", app).onclick = importManga;
  $$("[data-imp-open]", app).forEach(b => b.onclick = () => {
    const imp = state.imports.find(i => i.id === b.getAttribute("data-imp-open"));
    if (imp) {
      const prog = state.progress[imp.id];
      openImportReader(imp, prog ? prog.page || 0 : 0);
    }
  });
  $$("[data-imp-del]", app).forEach(b => b.onclick = () => {
    const id = b.getAttribute("data-imp-del");
    const sheet = openSheet(`<h3>Удалить импорт?</h3>
      <p class="muted">Файл и его страницы будут удалены с телефона.</p>
      <div class="row"><button class="btn" id="del-no">Отмена</button>
      <button class="btn primary" id="del-yes">Удалить</button></div>`);
    $("#del-no", sheet).onclick = closeSheet;
    $("#del-yes", sheet).onclick = () => {
      let nativeOk = true;
      if (window.Android && Android.deleteImport) {
        try { nativeOk = Android.deleteImport(id) !== false; }
        catch (e) { nativeOk = false; }
      }
      state.imports = state.imports.filter(i => i.id !== id);
      delete state.progress[id];
      state.progressDeleted[id] = Date.now();
      state.bookmarks.filter(b => b.mangaId === id)
        .forEach(b => state.bookmarksDeleted[b.id] = Date.now());
      state.bookmarks = state.bookmarks.filter(b => b.mangaId !== id);
      state.history = state.history.filter(h => h.mangaId !== id);
      Object.keys(state.notes).forEach(cid => {
        if (state.notes[cid].mangaId === id) {
          delete state.notes[cid];
          state.notesDeleted[cid] = Date.now();
        }
      });
      save(); closeSheet(); render();
      toast(nativeOk ? "Импорт удалён"
        : "Импорт убран из списка, файлы удалить не удалось");
    };
  });
  $("#lib-check", app).onclick = checkLibraryUpdates;
  const manage = $("#lib-dl-manage", app);
  if (manage) manage.onclick = openDownloadsManager;
}
let checkUpdatesBusy = false;
async function checkLibraryUpdates() {
  if (checkUpdatesBusy) { toast("Проверка уже идёт"); return; }
  const lib = Object.values(state.library)
    .filter(m => (m.shelf || "reading") !== "done" &&
      m.status !== "completed");
  if (!lib.length) {
    toast(Object.keys(state.library).length
      ? "В библиотеке только завершённое и прочитанное"
      : "Библиотека пустая");
    return;
  }
  checkUpdatesBusy = true;
  toast("Проверяю новые главы: " + lib.length + " тайтлов…");
  let found = 0, errors = 0, checked = 0;
  const queue = lib.slice();
  async function worker() {
    while (queue.length) {
      const m = queue.shift();
      try {
        const pref = state.mangaPrefs[m.id] || {};
        const langs = pref.lang && pref.lang !== "both" ? [pref.lang]
          : state.settings.lang === "en" ? ["en"]
          : state.settings.lang === "ru" ? ["ru"] : ["ru", "en"];
        const chapters = (await fetchChaptersFor(m, langs, pref.group || ""))
          .filter(c => !c.locked);
        checked++;
        if (!chapters.length) continue;
        const nums = chapters.map(c => parseFloat(c.chapter))
          .filter(n => Number.isFinite(n));
        if (!nums.length) continue;
        const latest = Math.max.apply(null, nums);
        const known = state.knownLatest[m.id];
        if (known != null && latest > known) {
          const seenNums = new Set();
          chapters.forEach(c => {
            const n = parseFloat(c.chapter);
            if (Number.isFinite(n) && n > known) seenNums.add(n);
          });
          state.newChapters[m.id] = seenNums.size;
          found += seenNums.size;
        } else if (known != null) {
          delete state.newChapters[m.id];
        }
        state.knownLatest[m.id] = known == null
          ? latest : Math.max(known, latest);
      } catch (e) { errors++; }
    }
  }
  try {
    await Promise.all([worker(), worker(), worker()]);
  } finally {
    checkUpdatesBusy = false;
  }
  save();
  if (errors && !checked) {
    toast("Не удалось проверить: нет сети или источники недоступны");
  } else if (found) {
    toast("Новых глав: " + found +
      (errors ? " (не проверено тайтлов: " + errors + ")" : ""));
  } else {
    toast(errors
      ? "Новых глав нет у проверенных, не удалось проверить: " + errors
      : "Новых глав нет");
  }
  if (tab === "library") render();
}
function openDownloadsManager() {
  const byManga = {};
  Object.entries(state.downloads).forEach(([cid, d]) => {
    (byManga[d.mangaId] = byManga[d.mangaId] || []).push([cid, d]);
  });
  const sheet = openSheet(`<h3>Скачанные главы</h3>` +
    Object.entries(byManga).map(([mid, list]) => {
      const size = list.reduce((s, [, d]) => s + (d.size || 0), 0);
      return `<div class="opt-row"><span style="flex:1;min-width:0">
        <b>${esc(list[0][1].title)}</b><br>
        <span class="muted small">${list.length} глав · ${fmtSize(size)}</span></span>
        <button class="icon-btn" data-dl-del="${esc(mid)}" aria-label="Удалить">${pix("trash")}</button></div>`;
    }).join(""));
  $$("[data-dl-del]", sheet).forEach(b => b.onclick = () => {
    const mid = b.getAttribute("data-dl-del");
    const list = Object.entries(state.downloads)
      .filter(([, d]) => d.mangaId === mid);
    const confirm = openSheet(`<h3>Удалить скачанное?</h3>
      <p class="muted">${esc(list.length ? list[0][1].title : "")}:
      ${list.length} глав будет удалено с телефона. Прогресс чтения сохранится.</p>
      <div class="row"><button class="btn" id="dl-del-no">Отмена</button>
      <button class="btn primary" id="dl-del-yes">Удалить</button></div>`);
    $("#dl-del-no", confirm).onclick = closeSheet;
    $("#dl-del-yes", confirm).onclick = () => {
      cancelDownloads(mid);
      list.forEach(([cid]) => {
        if (window.Android && Android.deleteChapter) {
          Android.deleteChapter(cid);
        }
        delete state.downloads[cid];
      });
      save(); closeSheet(); render();
      toast("Скачанные главы удалены");
    };
  });
}
let importBusy = false;
async function importManga() {
  if (importBusy) { toast("Импорт уже идёт"); return; }
  importBusy = true;
  try {
    const res = await nativeCall("importFile", []);
    if (!res.ok) {
      if (res.error !== "cancelled") {
        toast("Не удалось импортировать: " + humanError(res.error));
      }
      return;
    }
    if (!res.id || !Array.isArray(res.pages) || !res.pages.length) {
      toast("Не удалось импортировать: файл не содержит страниц");
      return;
    }
    if (state.imports.some(i => i.id === res.id)) {
      toast("Этот файл уже импортирован");
      return;
    }
    state.imports.unshift({
      id: res.id, title: String(res.title || "Импорт"),
      pages: res.pages.filter(u => typeof u === "string"),
      size: res.size || 0, updated: Date.now()
    });
    if (!save()) {
      toast("Импорт добавлен, но состояние не сохранилось — " +
        "освободи место в приложении");
    } else {
      toast("«" + String(res.title || "Импорт") + "» добавлено: " +
        res.pages.length + " страниц");
    }
    tab = "library";
    render();
  } finally {
    importBusy = false;
  }
}

/* ---------------- manga detail ---------------- */
async function openDetail(meta) {
  const source = sourceOf(meta);
  meta.source = source;
  const isDex = source === "mangadex";
  const isLib = !isDex; // не-MangaDex: без языкового сегмента и команд
  const sourceLabel = SOURCE_LABELS[source] || source;
  const el = document.createElement("div");
  el.className = "overlay";
  const inLib = !!state.library[meta.id];
  el.innerHTML = `
    <div class="overlay-bar">
      <button class="icon-btn" data-close aria-label="Назад">${pix("back")}</button>
      <span class="title">${esc(meta.title)}</span>
      <span style="flex:1"></span>
      <button class="icon-btn ${inLib ? "on" : ""}" data-fav aria-label="${inLib ? "Убрать из библиотеки" : "В библиотеку"}">${pix("heart")}</button>
      <button class="icon-btn" data-share aria-label="Поделиться">${pix("share")}</button>
    </div>
    <div class="detail-head">
      ${meta.cover ? `<img src="${esc(meta.cover)}" alt="" data-cover-title="${esc(meta.title)}">` : genCover(meta.title)}
      <div style="flex:1;min-width:0">
        <h1 data-detail-title>${esc(meta.title)}</h1>
        <div class="meta-line" data-alt>${esc(meta.altTitle || "")}</div>
        <div class="meta-line" data-meta-line>${esc([meta.year, STATUS_RU[meta.status] || "",
          !isDex ? sourceLabel : "", meta.ageLabel || ""].filter(Boolean).join(" · "))}</div>
        <div class="meta-line" data-stats>${esc((meta.authors || []).join(", "))}</div>
        <div class="tag-row" data-tags>${(meta.tags || []).slice(0, 8).map(t =>
          `<span class="tag">${esc(t)}</span>`).join("")}</div>
      </div>
    </div>
    <div data-desc-wrap>${meta.desc ? `<div class="desc clamp" data-desc>${esc(meta.desc)}</div>
      ${meta.desc.length > 220 ? `<div style="padding:4px 16px"><button class="muted small" data-desc-more>Читать полностью</button></div>` : ""}` : ""}</div>
    <div class="detail-actions">
      <div class="row">
        <button class="btn primary" data-read>${pix("play")} Читать</button>
        <button class="btn" data-fav2>${pix("heart")} ${inLib ? "В библиотеке" : "В библиотеку"}</button>
      </div>
      <div class="row">
        <button class="btn" data-dl-next>${pix("download")} Следующие 5 глав</button>
        <button class="btn" data-dl-all>${pix("download")} Скачать всё</button>
      </div>
      ${isLib ? `<p class="muted small" style="margin:2px 2px 0">Источник: ${esc(sourceLabel)}.</p>` : `
      <div class="seg" data-lang-seg>
        ${[["ru", "Русский"], ["en", "English"], ["both", "Оба"]].map(([v, l]) =>
          `<button data-dlang="${v}" class="${detailLang() === v ? "on" : ""}">${l}</button>`).join("")}
      </div>`}
      <div data-shelf-wrap></div>
      <div data-group-wrap></div>
    </div>
    <div class="section">
      <div class="section-head"><h2>Главы</h2>
        <button class="more" data-sort-chapters>Сначала новые</button></div>
      <div data-chapters><div class="dots"><i></i><i></i><i></i></div></div>
    </div>`;
  pushOverlay("detail", el);
  $("[data-close]", el).onclick = () => closeTopOverlay(false);
  const drawShelf = () => {
    const wrap = $("[data-shelf-wrap]", el);
    if (!wrap) return;
    const entry = state.library[meta.id];
    if (!entry) { wrap.innerHTML = ""; return; }
    wrap.innerHTML = `<div class="set-label" style="margin-top:6px">Полка</div>
      <div class="seg">${SHELVES.map(([v, l]) =>
        `<button data-shelf-set="${v}" class="${(entry.shelf || "reading") === v ? "on" : ""}">${l}</button>`).join("")}
      </div>`;
    $$("[data-shelf-set]", wrap).forEach(b => b.onclick = () => {
      entry.shelf = b.getAttribute("data-shelf-set");
      entry.updatedAt = Date.now();
      save();
      drawShelf();
      if (tab === "library" || tab === "home") render();
    });
  };
  const toggleFav = () => {
    if (state.library[meta.id]) {
      delete state.library[meta.id];
      state.libraryDeleted[meta.id] = Date.now();
      toast("Убрано из библиотеки");
    } else {
      state.library[meta.id] = Object.assign({}, meta,
        { shelf: "reading", updatedAt: Date.now() });
      delete state.libraryDeleted[meta.id];
      toast("Добавлено в библиотеку");
    }
    save();
    $("[data-fav2]", el).innerHTML = pix("heart") +
      (state.library[meta.id] ? " В библиотеке" : " В библиотеку");
    const favBtn = $("[data-fav]", el);
    favBtn.classList.toggle("on", !!state.library[meta.id]);
    favBtn.setAttribute("aria-label", state.library[meta.id]
      ? "Убрать из библиотеки" : "В библиотеку");
    drawShelf();
    if (tab === "home" || tab === "library") render();
  };
  drawShelf();
  $("[data-fav]", el).onclick = toggleFav;
  $("[data-fav2]", el).onclick = toggleFav;
  $("[data-share]", el).onclick = () => {
    const text = meta.title + " — читаю в «Туши». " + mangaShareUrl(meta);
    if (window.Android && Android.shareText) {
      Android.shareText(meta.title, text);
    } else toast("Поделиться можно из приложения на телефоне");
  };
  el.addEventListener("click", e => {
    const btn = e.target.closest("[data-desc-more]");
    if (!btn) return;
    const d = $("[data-desc]", el);
    if (!d) return;
    d.classList.toggle("clamp");
    btn.textContent = d.classList.contains("clamp") ? "Читать полностью" : "Свернуть";
  });
  if (isLib) {
    fetchTitleDetail(meta).then(full => {
      if (!full) return;
      const merged = Object.assign({}, meta);
      ["title", "altTitle", "cover", "desc", "status", "year", "ageLabel",
       "lastChapter", "slug", "hid", "licensed"].forEach(k => {
        if (full[k]) merged[k] = full[k];
      });
      ["tags", "authors"].forEach(k => {
        if (Array.isArray(full[k]) && full[k].length) merged[k] = full[k];
      });
      merged.id = meta.id;
      merged.source = source;
      Object.assign(meta, merged);
      const entry = state.library[meta.id];
      if (entry) {
        const shelf = entry.shelf;
        Object.assign(entry, merged, { source, shelf,
          updatedAt: Date.now() });
        save();
      }
      if (!document.body.contains(el)) return;
      $("[data-detail-title]", el).textContent = meta.title;
      const coverImg = $(".detail-head img", el);
      if (coverImg && meta.cover && coverImg.getAttribute("src") !== meta.cover) {
        coverImg.setAttribute("src", meta.cover);
      } else if (!coverImg && meta.cover) {
        const gen = $(".detail-head .gen-cover", el);
        if (gen) {
          const img = document.createElement("img");
          img.src = meta.cover;
          img.alt = "";
          img.setAttribute("data-cover-title", meta.title);
          gen.replaceWith(img);
        }
      }
      $("[data-alt]", el).textContent = meta.altTitle || "";
      $("[data-meta-line]", el).textContent = [meta.year,
        STATUS_RU[meta.status] || "", sourceLabel, meta.ageLabel || "",
        meta.lastChapter ? meta.lastChapter + " глав" : ""]
        .filter(Boolean).join(" · ");
      $("[data-stats]", el).textContent = (meta.authors || []).join(", ");
      $("[data-tags]", el).innerHTML = (meta.tags || []).slice(0, 8).map(t =>
        `<span class="tag">${esc(t)}</span>`).join("");
      if (meta.desc) {
        $("[data-desc-wrap]", el).innerHTML =
          `<div class="desc clamp" data-desc>${esc(meta.desc)}</div>` +
          (meta.desc.length > 220
            ? `<div style="padding:4px 16px"><button class="muted small" data-desc-more>Читать полностью</button></div>`
            : "");
      }
    }).catch(() => { /* карточка из каталога и так читаема */ });
  } else api("/statistics/manga/" + encodeURIComponent(meta.id)).then(d => {
    const st = d.statistics && d.statistics[meta.id];
    if (!st) return;
    const rating = st.rating && st.rating.average;
    const follows = st.follows;
    const elStats = $("[data-stats]", el);
    if (elStats) elStats.textContent =
      [rating ? "★ " + rating.toFixed(2) : "",
       follows ? follows.toLocaleString("ru") + " читателей" : ""].filter(Boolean).join(" · ");
  }).catch(() => {});

  let chapters = [];
  let chaptersState = "loading"; // loading | ready | error | empty
  let chaptersGen = 0;
  let showAllChapters = false;
  let reversed = false;
  const listEl = $("[data-chapters]", el);
  async function loadChapters() {
    const gen = ++chaptersGen;
    chaptersState = "loading";
    listEl.innerHTML = `<div class="dots"><i></i><i></i><i></i></div>`;
    const lang = detailLang();
    const langs = lang === "both" ? ["ru", "en"] : [lang];
    try {
      const pref = state.mangaPrefs[meta.id] || {};
      const fetched = await fetchChaptersFor(meta, langs, pref.group || "");
      if (gen !== chaptersGen) return;
      chapters = fetched;
      chaptersState = chapters.length ? "ready" : "empty";
    } catch (e) {
      if (gen !== chaptersGen) return;
      const local = Object.entries(state.downloads)
        .filter(([, d]) => d.mangaId === meta.id)
        .map(([cid, d]) => ({ id: cid, chapter: d.chapter, title: "",
          lang: "", pages: d.pages, group: "скачано" }))
        .sort((a, b) => (parseFloat(a.chapter) || 0) - (parseFloat(b.chapter) || 0));
      chapters = local;
      chaptersState = local.length ? "ready" : "error";
      if (!local.length) {
        if (!document.body.contains(el)) return;
        listEl.innerHTML = `<div class="empty"><div class="big">Главы не загрузились</div>
          ${esc(humanError(e))}
          Скачанные главы открывались бы здесь офлайн.<br><br>
          <button class="btn" data-retry-chapters>${pix("refresh")} Повторить</button>
          <div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-top:16px">
            ${SOURCES.filter(([id]) => id !== source).map(([id, label]) =>
              `<button class="chip" data-find-source="${id}">${label}</button>`).join("")}
          </div></div>`;
        const retry = $("[data-retry-chapters]", listEl);
        if (retry) retry.onclick = loadChapters;
        $$("[data-find-source]", listEl).forEach(b => b.onclick = () =>
          findInSource(b.getAttribute("data-find-source"), meta));
        return;
      }
      toast("Офлайн: показываю скачанные главы");
    }
    if (chapters.length && chaptersState === "ready") {
      const nums = chapters.map(c => parseFloat(c.chapter))
        .filter(n => Number.isFinite(n));
      if (nums.length) {
        const latest = Math.max.apply(null, nums);
        const known = state.knownLatest[meta.id];
        state.knownLatest[meta.id] = known == null
          ? latest : Math.max(known, latest);
        delete state.newChapters[meta.id];
        save();
      }
    }
    if (document.body.contains(el)) drawChapters();
  }
  function drawChapters() {
    if (!chapters.length) {
      listEl.innerHTML = `<div class="empty"><div class="big">Читаемых глав нет</div>
        ${source === "mangalib"
          ? (meta.licensed
            ? "Тайтл лицензирован, и главы с MangaLib убрали — аккаунт тут не поможет. Попробуй Senkuro: там русский перевод обычно остаётся."
            : "На MangaLib у этого тайтла нет открытых глав — похоже, их убрали (например, после лицензирования печатного издания). Попробуй Senkuro или другой источник:")
          : isLib ? "На " + sourceLabel + " у этого тайтла пока нет открытых глав. Попробуй другой источник:"
          : "На MangaDex эта манга может быть только по внешним ссылкам правообладателей или без перевода на выбранный язык. Попробуй другой язык выше — или найди её в другом источнике:"}
        <div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-top:16px">
          ${SOURCES.filter(([id]) => id !== (meta.source || "mangadex")).map(([id, label]) =>
            `<button class="chip" data-find-source="${id}">${label}</button>`).join("")}
        </div></div>`;
      $$("[data-find-source]", listEl).forEach(b => b.onclick = () =>
        findInSource(b.getAttribute("data-find-source"), meta));
      return;
    }
    const prog = state.progress[meta.id];
    const fullList = reversed ? chapters.slice().reverse() : chapters;
    const list = showAllChapters ? fullList : fullList.slice(0, 300);
    listEl.innerHTML = `<div class="chapter-list" style="padding:0">` + list.map(c => {
      const isRead = !!state.read[c.id];
      const isCurrent = prog && prog.chapterId === c.id;
      return `<div class="chapter ${isRead ? "read" : ""}">
        <button style="display:flex;align-items:center;gap:11px;flex:1;min-width:0;text-align:left"
          data-open-chapter="${esc(c.id)}">
          <span class="num">${c.chapter ? esc(c.chapter) : "—"}</span>
          <span class="ct">
            <span class="a">${esc(c.title || (c.chapter ? "Глава " + c.chapter : "Ваншот"))}${isCurrent ? " · читаешь" : ""}</span>
            <span class="b" style="display:block">${esc([(c.lang || "").toUpperCase(),
              c.pages ? c.pages + " стр." : "", c.group,
              c.locked ? "закрыта на источнике" : "",
              state.notes[c.id] ? "есть заметка" : ""].filter(Boolean).join(" · "))}</span>
          </span>
        </button>
        <button class="dl" data-dl-btn="${esc(c.id)}" aria-label="Скачать главу" ${c.locked ? "disabled" : ""}>${pix("download")}</button>
      </div>`;
    }).join("") + `</div>` +
      (!showAllChapters && fullList.length > list.length
        ? `<button class="btn wide" data-show-all-chapters style="margin-top:12px">
           Показать все главы (${fullList.length})</button>` : "");
    const showAll = $("[data-show-all-chapters]", listEl);
    if (showAll) showAll.onclick = () => {
      showAllChapters = true;
      drawChapters();
    };
    listEl.onclick = e => {
      const openBtn = e.target.closest("[data-open-chapter]");
      const dlBtn = e.target.closest("[data-dl-btn]");
      if (dlBtn) {
        const c = chapters.find(x => x.id === dlBtn.getAttribute("data-dl-btn"));
        if (c) queueDownload(meta, c);
        return;
      }
      if (openBtn) {
        const idx = chapters.findIndex(c =>
          c.id === openBtn.getAttribute("data-open-chapter"));
        if (idx < 0) return;
        if (chapters[idx].locked) {
          toast("Глава закрыта на источнике (платная или ранний доступ)");
          return;
        }
        const prog2 = state.progress[meta.id];
        const startPage = prog2 && prog2.chapterId === chapters[idx].id
          ? prog2.page || 0 : 0;
        openReader(meta, chapters, idx, startPage);
      }
    };
    refreshDownloadButtons();
  }
  $$("[data-dlang]", el).forEach(b => b.onclick = () => {
    // Язык запоминается отдельно для этой манги, глобальный не трогаем.
    const pref = state.mangaPrefs[meta.id] || (state.mangaPrefs[meta.id] = {});
    pref.lang = b.getAttribute("data-dlang");
    pref.updatedAt = Date.now();
    el.dataset.lang = pref.lang;
    $$("[data-dlang]", el).forEach(x => x.classList.toggle("on", x === b));
    save();
    loadChapters();
    loadGroups();
  });
  function detailLang() {
    const pref = state.mangaPrefs[meta.id];
    return el.dataset.lang || (pref && pref.lang) ||
      (state.settings.lang === "all" ? "both" : state.settings.lang);
  }
  let groupsGen = 0;
  async function loadGroups() {
    if (isLib) return;
    const gen = ++groupsGen;
    const wrap = $("[data-group-wrap]", el);
    if (!wrap) return;
    const lang = detailLang();
    const langs = lang === "both" ? ["ru", "en"] : [lang];
    try {
      const groups = await fetchGroups(meta.id, langs);
      if (gen !== groupsGen || !document.body.contains(wrap)) return;
      if (groups.length < 2) { wrap.innerHTML = ""; return; }
      const pref = state.mangaPrefs[meta.id] || {};
      wrap.innerHTML = `<div class="set-label" style="margin-top:6px">Команда перевода</div>
        <div class="chips" style="padding:0">
          <button class="chip ${!pref.group ? "on" : ""}" data-group-set="">Любая</button>
          ${groups.map(g =>
            `<button class="chip ${pref.group === g ? "on" : ""}" data-group-set="${esc(g)}">${esc(g)}</button>`).join("")}
        </div>`;
      $$("[data-group-set]", wrap).forEach(b => b.onclick = () => {
        const p2 = state.mangaPrefs[meta.id] || (state.mangaPrefs[meta.id] = {});
        p2.group = b.getAttribute("data-group-set") || "";
        p2.updatedAt = Date.now();
        save();
        loadGroups();
        loadChapters();
      });
    } catch (e) { /* офлайн — выбор команды недоступен */ }
  }
  $("[data-sort-chapters]", el).onclick = e => {
    reversed = !reversed;
    e.target.textContent = reversed ? "Сначала старые" : "Сначала новые";
    drawChapters();
  };
  $("[data-read]", el).onclick = () => {
    if (chaptersState === "loading") { toast("Главы ещё грузятся"); return; }
    if (!chapters.length) {
      toast(chaptersState === "error"
        ? "Главы не загрузились — нажми «Повторить» ниже"
        : "Читаемых глав нет, попробуй другой источник ниже");
      return;
    }
    const prog = state.progress[meta.id];
    let idx = prog ? chapters.findIndex(c => c.id === prog.chapterId) : -1;
    if (idx < 0) idx = chapters.findIndex(c => !state.read[c.id] && !c.locked);
    if (idx < 0) idx = chapters.findIndex(c => !c.locked);
    if (idx < 0) { toast("Все главы закрыты на источнике"); return; }
    const startPage = prog && prog.chapterId === chapters[idx].id ? prog.page || 0 : 0;
    openReader(meta, chapters, idx, startPage);
  };
  $("[data-dl-next]", el).onclick = () => {
    if (chaptersState === "loading") { toast("Главы ещё грузятся"); return; }
    if (!chapters.length) { toast("Глав нет — скачивать нечего"); return; }
    const prog = state.progress[meta.id];
    let start = prog ? chapters.findIndex(c => c.id === prog.chapterId) : -1;
    if (start < 0) {
      start = chapters.findIndex(c => !state.read[c.id]);
      if (start < 0) start = 0;
    }
    const next = chapters.slice(start)
      .filter(c => !c.locked && !dlKnown(c.id)).slice(0, 5);
    if (!next.length) {
      toast("Следующие главы уже скачаны или закрыты");
      return;
    }
    queueDownloadBatch(meta, next);
  };
  $("[data-dl-all]", el).onclick = () => {
    if (chaptersState === "loading") { toast("Главы ещё грузятся"); return; }
    if (!chapters.length) { toast("Глав нет — скачивать нечего"); return; }
    const all = chapters.filter(c => !c.locked && !dlKnown(c.id));
    if (!all.length) { toast("Всё уже скачано или закрыто"); return; }
    const sheet = openSheet(`<h3>Скачать все главы?</h3>
      <p class="muted">${all.length} глав в очередь. Это может занять время и место —
      лучше по Wi-Fi. Скачивание идёт по очереди, приложение можно не закрывать.</p>
      <div class="row"><button class="btn" id="da-no">Отмена</button>
      <button class="btn primary" id="da-yes">Скачать ${all.length}</button></div>`);
    $("#da-no", sheet).onclick = closeSheet;
    $("#da-yes", sheet).onclick = () => {
      closeSheet();
      queueDownloadBatch(meta, all);
    };
  };
  loadChapters();
  loadGroups();
}

/* ---------------- reader ---------------- */
let reader = null;
function openImportReader(imp, startPage) {
  const meta = { id: imp.id, title: imp.title, cover: imp.pages[0] || "" };
  const chapters = [{ id: imp.id, chapter: "", title: imp.title, lang: "",
    pages: imp.pages.length, group: "импорт", directPages: imp.pages }];
  openReader(meta, chapters, 0, startPage || 0);
}
async function openReader(meta, chapters, chapterIdx, startPage) {
  if (reader) return; // двойной тап не плодит вторую читалку
  if (!chapters || !chapters[chapterIdx]) {
    toast("Глава недоступна");
    return;
  }
  const el = document.createElement("div");
  el.className = "reader";
  el.innerHTML = `
    <div class="page-wrap"><span class="loading-page">Открываю главу…</span></div>
    <div class="reader-chrome top">
      <button class="r-btn" data-r-close aria-label="Назад">${pix("back")}</button>
      <div class="r-title"><div class="a">${esc(meta.title)}</div><div class="b" data-r-sub></div></div>
      <button class="r-btn" data-r-bookmark aria-label="Закладка на страницу">${pix("bookmark")}</button>
      <button class="r-btn" data-r-list aria-label="Главы">${pix("list")}</button>
      <button class="r-btn" data-r-settings aria-label="Настройки чтения">${pix("sliders")}</button>
    </div>
    <div class="reader-chrome bottom">
      <div class="r-progress">
        <span data-r-page>–</span>
        <input type="range" min="0" max="0" value="0" data-r-slider aria-label="Страница">
        <span data-r-total>–</span>
      </div>
      <div class="row">
        <button class="r-btn wide" data-r-prev-ch style="flex:1">← Глава</button>
        <button class="r-btn wide" data-r-mode style="flex:1"></button>
        <button class="r-btn wide" data-r-next-ch style="flex:1">Глава →</button>
      </div>
    </div>
    <div data-r-dim style="position:absolute;inset:0;background:#000;opacity:${state.settings.dim || 0};pointer-events:none;z-index:4"></div>`;
  const self = {
    meta, chapters, chapterIdx, page: startPage || 0, pages: [],
    el, scale: 1, tx: 0, ty: 0, dim: state.settings.dim || 0,
    loading: true, loadGen: 0, error: "", forceScroll: false,
    forceScrollChapterId: "", seenPages: new Set(),
    incognitoSession: !!state.settings.incognito,
    autoscroll: false, autoscrollRaf: 0, sleepTimer: 0, sleepWarnTimer: 0,
    sleepUntil: 0, lastTick: Date.now(), preloads: []
  };
  reader = self;
  pushOverlay("reader", el, () => {
    if (window.Android && Android.setReaderActive) Android.setReaderActive(false);
    if (reader === self) {
      stopAutoscroll();
      if (self.sleepTimer) clearTimeout(self.sleepTimer);
      if (self.sleepWarnTimer) clearTimeout(self.sleepWarnTimer);
      saveReaderProgress();
      scheduleSyncPush(true);
      reader = null;
    }
    // Карточка/главная под читалкой должны показать свежий прогресс.
    if (tab === "home" || tab === "library") render();
  });
  if (window.Android && Android.setReaderActive) Android.setReaderActive(true);
  $("[data-r-close]", el).onclick = () => closeTopOverlay(false);
  $("[data-r-list]", el).onclick = openChapterSheet;
  $("[data-r-bookmark]", el).onclick = toggleBookmark;
  $("[data-r-settings]", el).onclick = openReaderSettings;
  $("[data-r-prev-ch]", el).onclick = () => {
    if (reader === self && !self.loading) gotoChapter(self.chapterIdx - 1);
  };
  $("[data-r-next-ch]", el).onclick = () => {
    if (reader === self && !self.loading) gotoChapter(self.chapterIdx + 1);
  };
  $("[data-r-mode]", el).onclick = () => {
    if (reader !== self) return;
    const modes = ["rtl", "ltr", "scroll"];
    const current = effectiveMode();
    const next = modes[(modes.indexOf(current) + 1) % modes.length];
    state.settings.mode = next; saveSettings();
    self.forceScroll = false;
    self.forceScrollChapterId = "";
    if (next !== "scroll") stopAutoscroll();
    toast("Режим: " + modeLabel(next));
    renderReaderPage(true);
  };
  $("[data-r-slider]", el).addEventListener("input", e => {
    if (reader !== self || self.loading) return;
    gotoPage(parseInt(e.target.value, 10) || 0);
  });
  await loadChapterPages();
}
function modeLabel(m) {
  return m === "rtl" ? "RTL →" : m === "ltr" ? "← LTR" : "Лента ↓";
}
function effectiveMode() {
  if (!reader) return state.settings.mode;
  return reader.forceScroll ? "scroll" : state.settings.mode;
}
async function loadChapterPages() {
  if (!reader) return;
  const self = reader;
  const gen = ++self.loadGen;
  const chapter = self.chapters[self.chapterIdx];
  self.loading = true;
  self.error = "";
  self.pages = [];
  self.seenPages = new Set();
  if (self.forceScrollChapterId !== chapter.id) {
    self.forceScroll = false;
    self.forceScrollChapterId = "";
  }
  stopAutoscroll();
  renderReaderPage(true);
  updateReaderChrome();
  const alive = () => reader === self && self.loadGen === gen;
  try {
    if (chapter.locked) {
      throw new Error("Глава закрыта на источнике (платная или ранний доступ)");
    }
    let pages;
    if (chapter.directPages) {
      pages = chapter.directPages;
    } else if (state.downloads[chapter.id]) {
      const res = await nativeCall("localPages", [chapter.id]);
      if (!alive()) return;
      if (res.ok && Array.isArray(res.pages) && res.pages.length) {
        pages = res.pages;
      } else {
        // Локальные файлы повреждены: честно говорим и пробуем сеть
        // с правильным источником главы.
        toast("Скачанные страницы повреждены, пробую загрузить онлайн");
        const withSource = Object.assign({}, chapter,
          { source: chapter.source ||
            (state.downloads[chapter.id] || {}).source ||
            sourceOf(self.meta) });
        pages = await chapterPageUrls(withSource, self.meta);
      }
    } else {
      pages = await chapterPageUrls(chapter, self.meta);
    }
    if (!alive()) return;
    if (!Array.isArray(pages) || !pages.length) {
      throw new Error("Источник не отдал страницы главы");
    }
    self.pages = pages;
  } catch (e) {
    if (!alive()) return;
    self.pages = [];
    self.error = humanError(e);
    toast("Не удалось открыть главу: " + self.error);
  }
  if (!alive()) return;
  self.loading = false;
  self.page = Math.min(self.page, Math.max(0, self.pages.length - 1));
  renderReaderPage(true);
  if (self.pages.length) {
    saveReaderProgress();
    maybeAutoDownloadNext();
  }
}
function maybeAutoDownloadNext() {
  // Тихо докачиваем следующую главу, если текущая уже скачана (офлайн-цепочка).
  if (!reader || reader.loading || !reader.pages.length) return;
  const cur = reader.chapters[reader.chapterIdx];
  const next = reader.chapters[reader.chapterIdx + 1];
  if (next && !next.locked && state.downloads[cur.id] &&
      !dlKnown(next.id) && !next.directPages) {
    queueDownload(reader.meta, next, { quiet: true });
  }
}
function updateReaderChrome() {
  if (!reader) return;
  const el = reader.el;
  const chapter = reader.chapters[reader.chapterIdx];
  $("[data-r-sub]", el).textContent =
    "Глава " + (chapter.chapter || "—") +
    (chapter.title ? " · " + chapter.title : "") +
    (state.downloads[chapter.id] ? " · офлайн" : "") +
    (state.settings.incognito ? " · инкогнито" : "");
  $("[data-r-page]", el).textContent = reader.pages.length ? reader.page + 1 : "–";
  $("[data-r-total]", el).textContent = reader.pages.length || "–";
  const slider = $("[data-r-slider]", el);
  slider.max = Math.max(0, reader.pages.length - 1);
  slider.value = reader.page;
  $("[data-r-mode]", el).textContent = modeLabel(effectiveMode());
  slider.style.direction = effectiveMode() === "rtl" ? "rtl" : "ltr";
  const bmBtn = $("[data-r-bookmark]", el);
  if (bmBtn) bmBtn.classList.toggle("on", isBookmarked());
  const prevBtn = $("[data-r-prev-ch]", el);
  const nextBtn = $("[data-r-next-ch]", el);
  prevBtn.style.opacity = reader.chapterIdx > 0 ? 1 : .35;
  prevBtn.disabled = reader.chapterIdx <= 0;
  nextBtn.style.opacity =
    reader.chapterIdx < reader.chapters.length - 1 ? 1 : .35;
  nextBtn.disabled = reader.chapterIdx >= reader.chapters.length - 1;
}
let progressSaveTimer = 0;
function saveReaderProgress(immediate) {
  if (!reader || !reader.pages.length || reader.loading) return;
  if (state.settings.incognito || reader.incognitoSession) return;
  const self = reader;
  const chapter = self.chapters[self.chapterIdx];
  const existing = state.progress[self.meta.id];
  if (existing && existing.chapterId !== chapter.id) {
    const existingIdx = self.chapters
      .findIndex(c => c.id === existing.chapterId);
    // Заглянул в старую главу — точку продолжения назад не двигаем.
    if (existingIdx > self.chapterIdx) return;
  }
  const now = Date.now();
  state.progress[self.meta.id] = {
    chapterId: chapter.id, chapter: chapter.chapter,
    page: self.page, pages: self.pages.length,
    updated: now, updatedAt: now
  };
  delete state.progressDeleted[self.meta.id];
  state.history = state.history.filter(h => h.mangaId !== self.meta.id);
  state.history.unshift({
    id: self.meta.id + "|" + chapter.id,
    mangaId: self.meta.id, title: self.meta.title,
    cover: self.meta.cover || "", chapterId: chapter.id,
    chapter: chapter.chapter, page: self.page, updatedAt: now
  });
  state.history = state.history.slice(0, 200);
  clearTimeout(progressSaveTimer);
  if (immediate) save();
  else progressSaveTimer = setTimeout(() => save(), 800);
}
function markChapterRead(chapter) {
  if (!reader || state.settings.incognito || reader.incognitoSession) return;
  if (!state.read[chapter.id]) {
    state.read[chapter.id] = true;
    bumpStats("chapters");
  }
}
function countPageSeen(page) {
  if (!reader || reader.seenPages.has(page)) return;
  reader.seenPages.add(page);
  bumpStats("pages");
}
function pageFilterCss() {
  if (state.settings.pageFilter === "sepia") {
    return "sepia(.55) contrast(1.02) brightness(.98)";
  }
  if (state.settings.pageFilter === "invert") return "invert(1) hue-rotate(180deg)";
  if (state.settings.pageFilter === "contrast") {
    return "contrast(1.28) brightness(1.04) saturate(1.08)";
  }
  return "";
}
function toggleBookmark() {
  if (!reader || reader.loading || !reader.pages.length) {
    toast("Страница ещё не загрузилась");
    return;
  }
  const chapter = reader.chapters[reader.chapterIdx];
  const existing = state.bookmarks.find(b =>
    b.mangaId === reader.meta.id && b.chapterId === chapter.id &&
    b.page === reader.page);
  if (existing) {
    state.bookmarks = state.bookmarks.filter(b => b.id !== existing.id);
    state.bookmarksDeleted[existing.id] = Date.now();
    toast("Закладка убрана");
  } else {
    state.bookmarks.unshift({
      id: "bm-" + Date.now() + "-" + Math.floor(Math.random() * 1e6),
      mangaId: reader.meta.id, title: reader.meta.title,
      cover: reader.meta.cover || "", chapterId: chapter.id,
      chapter: chapter.chapter, page: reader.page, createdAt: Date.now()
    });
    toast("Закладка: глава " + (chapter.chapter || "—") +
      ", страница " + (reader.page + 1));
  }
  save();
  updateReaderChrome();
}
function isBookmarked() {
  if (!reader) return false;
  const chapter = reader.chapters[reader.chapterIdx];
  return state.bookmarks.some(b => b.mangaId === reader.meta.id &&
    b.chapterId === chapter.id && b.page === reader.page);
}
function renderReaderPage(resetScroll) {
  if (!reader) return;
  const self = reader;
  const el = self.el;
  const old = $(".page-wrap, .scroll-wrap, .end-card", el);
  const mode = effectiveMode();
  let wrap;
  if (!self.pages.length) {
    wrap = document.createElement("div");
    wrap.className = "page-wrap";
    if (self.loading) {
      wrap.innerHTML = `<span class="loading-page">Открываю главу…</span>`;
    } else {
      const hasNext = self.chapterIdx < self.chapters.length - 1;
      wrap.innerHTML = `<div class="end-card" style="position:static">
        <div style="font-size:26px;font-weight:800">Глава не открылась</div>
        <div class="muted">${esc(self.error || "Страниц нет")}</div>
        <button class="btn primary" data-r-retry style="min-width:220px">${pix("refresh")} Повторить</button>
        ${hasNext ? `<button class="btn" data-r-skip style="min-width:220px">Следующая глава →</button>` : ""}
        <button class="btn" data-r-close2 style="min-width:220px">Закрыть читалку</button>
      </div>`;
      $("[data-r-retry]", wrap).onclick = () => {
        if (reader === self) loadChapterPages();
      };
      const skip = $("[data-r-skip]", wrap);
      if (skip) skip.onclick = () => gotoChapter(self.chapterIdx + 1);
      $("[data-r-close2]", wrap).onclick = () => closeTopOverlay(false);
    }
  } else if (mode === "scroll") {
    wrap = document.createElement("div");
    wrap.className = "scroll-wrap";
    const filter = pageFilterCss();
    wrap.innerHTML = self.pages.map((u, i) =>
      `<img loading="${i < 3 ? "eager" : "lazy"}" src="${esc(u)}" alt="Страница ${i + 1}" data-page="${i}"${filter ? ` style="filter:${filter}"` : ""}>`).join("");
    $$("img", wrap).forEach(img => {
      img.addEventListener("error", () => {
        if (reader !== self) return;
        img.alt = "Страница не загрузилась — тап, чтобы повторить";
        img.style.minHeight = "180px";
        img.onclick = () => {
          const src = img.getAttribute("src");
          img.removeAttribute("src");
          setTimeout(() => img.setAttribute("src", src), 50);
        };
      });
      img.addEventListener("load", () => {
        if (reader !== self) return;
        if (resetScroll && self.page > 0 &&
            Number(img.getAttribute("data-page")) <= self.page) {
          const target = wrap.querySelector(
            `img[data-page="${self.page}"]`);
          if (target) wrap.scrollTop = target.offsetTop;
        }
      });
    });
    let scrollTick = false;
    wrap.addEventListener("scroll", () => {
      if (scrollTick) return;
      scrollTick = true;
      requestAnimationFrame(() => {
        scrollTick = false;
        if (reader !== self || !document.body.contains(wrap)) return;
        const imgs = $$("img", wrap);
        const mid = wrap.scrollTop + wrap.clientHeight / 2;
        let current = 0;
        imgs.forEach((img, i) => { if (img.offsetTop <= mid) current = i; });
        if (current !== self.page) {
          const forward = current > self.page;
          self.page = current;
          if (forward) countPageSeen(current);
          if (current >= self.pages.length - 1 && forward) {
            markChapterRead(self.chapters[self.chapterIdx]);
          }
          updateReaderChrome();
          saveReaderProgress();
        }
        const atBottom = wrap.scrollHeight > wrap.clientHeight &&
          wrap.scrollTop + wrap.clientHeight >= wrap.scrollHeight - 60;
        if (atBottom && state.settings.autoNext !== false &&
            self.chapterIdx < self.chapters.length - 1 &&
            !self.autoNextTimer) {
          self.autoNextTimer = setTimeout(() => {
            self.autoNextTimer = 0;
            if (reader === self && document.body.contains(wrap) &&
                wrap.scrollTop + wrap.clientHeight >=
                  wrap.scrollHeight - 120) {
              autoAdvanceChapter();
            }
          }, 900);
        } else if (!atBottom && self.autoNextTimer) {
          clearTimeout(self.autoNextTimer);
          self.autoNextTimer = 0;
        }
      });
    }, { passive: true });
    let downX = 0, downY = 0, downT = 0;
    wrap.addEventListener("touchstart", e => {
      if (e.touches.length === 1) {
        downX = e.touches[0].clientX;
        downY = e.touches[0].clientY;
        downT = Date.now();
      }
    }, { passive: true });
    wrap.addEventListener("click", e => {
      if (reader !== self) return;
      if (Date.now() - downT > 350) return;
      if (Math.abs(e.clientX - downX) > 12 ||
          Math.abs(e.clientY - downY) > 12) return;
      if (self.autoscroll) {
        stopAutoscroll();
        toast("Автопрокрутка остановлена");
        return;
      }
      el.classList.toggle("hide-chrome");
    });
  } else {
    wrap = document.createElement("div");
    wrap.className = "page-wrap";
    const filter = pageFilterCss();
    wrap.innerHTML =
      `<span class="loading-page" data-page-loading>Загружаю страницу…</span>` +
      `<img src="${esc(self.pages[self.page])}" alt="Страница ${self.page + 1}"${filter ? ` style="filter:${filter}"` : ""}>`;
    const pageImg = wrap.querySelector("img");
    const loadingEl = wrap.querySelector("[data-page-loading]");
    if (pageImg) {
      pageImg.onload = () => {
        if (loadingEl) loadingEl.remove();
        if (reader !== self) return;
        if (!self.forceScroll && pageImg.naturalWidth &&
            pageImg.naturalHeight / pageImg.naturalWidth > 2.2) {
          self.forceScroll = true;
          self.forceScrollChapterId =
            self.chapters[self.chapterIdx].id;
          toast("Длинная лента — включил прокрутку вниз");
          renderReaderPage(true);
          updateReaderChrome();
        }
      };
      pageImg.onerror = () => {
        if (reader !== self) return;
        if (loadingEl) {
          loadingEl.innerHTML =
            `Страница не загрузилась.<br><br>` +
            `<button class="btn" data-page-retry>Повторить</button>`;
          const retry = $("[data-page-retry]", wrap);
          if (retry) retry.onclick = () => renderReaderPage(false);
        }
      };
    }
    bindPagedGestures(wrap);
    self.preloads.forEach(im => { im.src = ""; });
    self.preloads = [];
    const preloadIdx = state.settings.quality === "saver"
      ? [self.page + 1] : [self.page + 1, self.page + 2, self.page - 1];
    preloadIdx.forEach(i => {
      if (self.pages[i]) {
        const im = new Image();
        im.src = self.pages[i];
        self.preloads.push(im);
      }
    });
  }
  if (old) old.replaceWith(wrap);
  else el.insertBefore(wrap, el.firstChild);
  if (mode === "scroll" && resetScroll && self.page > 0) {
    requestAnimationFrame(() => {
      const img = wrap.querySelector(`img[data-page="${self.page}"]`);
      if (img) wrap.scrollTop = img.offsetTop;
    });
  }
  self.scale = 1; self.tx = 0; self.ty = 0;
  updateReaderChrome();
  if (mode === "scroll" && self.autoscroll) startAutoscroll();
}
function startAutoscroll() {
  if (!reader || effectiveMode() !== "scroll") return;
  stopAutoscroll();
  reader.autoscroll = true;
  const wrap = $(".scroll-wrap", reader.el);
  if (!wrap) return;
  let last = performance.now();
  const step = now => {
    if (!reader || !reader.autoscroll) return;
    const w = $(".scroll-wrap", reader.el);
    if (!w) { reader.autoscroll = false; return; }
    const dt = Math.min(100, now - last) / 1000;
    last = now;
    w.scrollTop += (state.settings.autoscrollSpeed || 60) * dt;
    const lastImg = w.querySelector("img:last-of-type");
    const lastLoaded = lastImg && lastImg.complete &&
      lastImg.naturalWidth > 0;
    if (lastLoaded &&
        w.scrollTop + w.clientHeight >= w.scrollHeight - 4) {
      reader.autoscroll = false;
      if (!autoAdvanceChapter()) showChapterEnd();
      return;
    }
    reader.autoscrollRaf = requestAnimationFrame(step);
  };
  reader.autoscrollRaf = requestAnimationFrame(step);
}
function stopAutoscroll() {
  if (!reader) return;
  reader.autoscroll = false;
  if (reader.autoscrollRaf) cancelAnimationFrame(reader.autoscrollRaf);
  reader.autoscrollRaf = 0;
}
function gotoPage(page) {
  if (!reader || reader.loading || !reader.pages.length) return;
  const self = reader;
  const clamped = Math.max(0, Math.min(self.pages.length - 1, page));
  const onEndCard = !!$(".end-card", self.el);
  if (clamped === self.page && effectiveMode() !== "scroll" && !onEndCard) {
    updateReaderChrome();
    return;
  }
  const forward = clamped > self.page;
  self.page = clamped;
  if (forward) countPageSeen(clamped);
  if (forward && clamped >= self.pages.length - 1) {
    markChapterRead(self.chapters[self.chapterIdx]);
  }
  if (effectiveMode() === "scroll" && !onEndCard) {
    const wrap = $(".scroll-wrap", self.el);
    const img = wrap && wrap.querySelector(`img[data-page="${clamped}"]`);
    if (img) wrap.scrollTop = img.offsetTop;
    updateReaderChrome();
  } else {
    renderReaderPage(effectiveMode() === "scroll");
  }
  saveReaderProgress();
}
function autoAdvanceChapter() {
  if (!reader || reader.loading) return false;
  const self = reader;
  if (state.settings.autoNext === false) return false;
  if (self.chapterIdx >= self.chapters.length - 1) return false;
  const next = self.chapters[self.chapterIdx + 1];
  markChapterRead(self.chapters[self.chapterIdx]);
  saveReaderProgress(true);
  toast("Следующая глава: " + (next.chapter || "—"));
  gotoChapter(self.chapterIdx + 1);
  return true;
}
function nextPage() {
  if (!reader || reader.loading) return;
  if (!reader.pages.length) return;
  if (reader.page < reader.pages.length - 1) gotoPage(reader.page + 1);
  else if (!autoAdvanceChapter()) showChapterEnd();
}
function prevPage() {
  if (!reader || reader.loading) return;
  if ($(".end-card", reader.el) && reader.pages.length) {
    renderReaderPage(true);
    return;
  }
  if (reader.page > 0) gotoPage(reader.page - 1);
  else if (reader.chapterIdx > 0) gotoChapter(reader.chapterIdx - 1, true);
  else toast("Это первая глава");
}
async function gotoChapter(idx, toEnd) {
  if (!reader) return;
  const self = reader;
  if (idx < 0) { toast("Это первая глава"); return; }
  if (idx >= self.chapters.length) {
    toast("Это последняя доступная глава");
    return;
  }
  if (idx === self.chapterIdx && !toEnd && self.pages.length) return;
  self.chapterIdx = idx;
  self.page = 0;
  self.forceScroll = false;
  self.forceScrollChapterId = "";
  self.el.classList.remove("hide-chrome");
  await loadChapterPages();
  if (reader !== self) return;
  if (toEnd && self.pages.length) {
    self.page = self.pages.length - 1;
    renderReaderPage(true);
    updateReaderChrome();
  }
}
function showChapterEnd() {
  if (!reader || reader.loading || !reader.pages.length) return;
  const self = reader;
  markChapterRead(self.chapters[self.chapterIdx]);
  saveReaderProgress(true);
  const el = self.el;
  el.classList.remove("hide-chrome");
  const hasNext = self.chapterIdx < self.chapters.length - 1;
  const old = $(".page-wrap, .scroll-wrap, .end-card", el);
  const card = document.createElement("div");
  card.className = "end-card";
  card.innerHTML = `
    <div style="font-size:34px;font-weight:800">Глава прочитана</div>
    <div class="muted">${esc(self.meta.title)} · глава ${esc(self.chapters[self.chapterIdx].chapter || "—")}</div>
    ${hasNext ? `<button class="btn primary" data-end-next style="min-width:220px">Следующая глава →</button>`
      : `<div class="muted">Дальше глав пока нет. Загляни позже или проверь обновления в библиотеке.</div>`}
    <button class="btn" data-end-back style="min-width:220px">Вернуться к странице</button>
    <button class="btn" data-end-close style="min-width:220px">Закрыть читалку</button>`;
  if (old) old.replaceWith(card);
  const next = $("[data-end-next]", card);
  if (next) next.onclick = () => gotoChapter(self.chapterIdx + 1);
  $("[data-end-back]", card).onclick = () => renderReaderPage(true);
  $("[data-end-close]", card).onclick = () => closeTopOverlay(false);
}
function bindPagedGestures(wrap) {
  const self = reader;
  const img = $("img", wrap);
  if (!img) return;
  let startX = 0, startY = 0, startT = 0, moved = false;
  let pinchDist = 0, pinchScale = 1, lastTap = 0, tapSeq = 0;
  let gestureWasPinch = false;
  const clampPan = () => {
    const maxX = wrap.clientWidth * (self.scale - 1) / 2 + 40;
    const maxY = wrap.clientHeight * (self.scale - 1) / 2 + 40;
    self.tx = Math.max(-maxX, Math.min(maxX, self.tx));
    self.ty = Math.max(-maxY, Math.min(maxY, self.ty));
  };
  const applyTransform = () => {
    clampPan();
    img.style.transform =
      `translate(${self.tx}px,${self.ty}px) scale(${self.scale})`;
  };
  const resetGesture = () => {
    pinchDist = 0;
    wrap._panDx = wrap._panDy = null;
    moved = false;
  };
  wrap.addEventListener("touchstart", e => {
    if (e.touches.length === 2) {
      gestureWasPinch = true;
      pinchDist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY);
      pinchScale = self.scale;
      wrap._panDx = wrap._panDy = null;
    } else if (e.touches.length === 1) {
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      startT = Date.now();
      moved = false;
    }
  }, { passive: true });
  wrap.addEventListener("touchmove", e => {
    if (reader !== self) return;
    if (e.touches.length === 2 && pinchDist > 0) {
      const d = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY);
      self.scale = Math.max(1, Math.min(4, pinchScale * d / pinchDist));
      if (self.scale === 1) { self.tx = 0; self.ty = 0; }
      applyTransform();
      moved = true;
    } else if (e.touches.length === 1 && self.scale > 1 &&
        !gestureWasPinch) {
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      if (Math.abs(dx) + Math.abs(dy) > 4) moved = true;
      const keepTx = self.tx, keepTy = self.ty;
      self.tx += dx; self.ty += dy;
      clampPan();
      img.style.transform =
        `translate(${self.tx}px,${self.ty}px) scale(${self.scale})`;
      wrap._panDx = self.tx - keepTx;
      wrap._panDy = self.ty - keepTy;
      self.tx = keepTx; self.ty = keepTy;
    } else if (e.touches.length === 1) {
      if (Math.abs(e.touches[0].clientX - startX) > 12 ||
          Math.abs(e.touches[0].clientY - startY) > 12) moved = true;
    }
  }, { passive: true });
  wrap.addEventListener("touchcancel", resetGesture, { passive: true });
  wrap.addEventListener("touchend", e => {
    if (reader !== self) return;
    if (e.touches.length > 0) return; // ждём, пока отпустят все пальцы
    if (gestureWasPinch) {
      gestureWasPinch = false;
      resetGesture();
      applyTransform();
      return;
    }
    if (self.scale > 1 && wrap._panDx != null) {
      self.tx += wrap._panDx;
      self.ty += wrap._panDy;
      wrap._panDx = wrap._panDy = null;
      applyTransform();
      if (moved) return;
    }
    if (e.changedTouches.length !== 1) return;
    const x = e.changedTouches[0].clientX;
    const y = e.changedTouches[0].clientY;
    const dx = x - startX;
    const dy = y - startY;
    const dt = Date.now() - startT;
    if (self.scale === 1 && Math.abs(dx) > 56 &&
        Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 600) {
      const forward = state.settings.mode === "rtl" ? dx > 0 : dx < 0;
      if (forward) nextPage(); else prevPage();
      return;
    }
    if (moved) return;
    const now = Date.now();
    if (now - lastTap < 300) {
      tapSeq++; // отменяем отложенный одиночный тап
      lastTap = 0;
      if (self.scale > 1) {
        self.scale = 1; self.tx = 0; self.ty = 0;
      } else {
        self.scale = 2.2;
        self.tx = (wrap.clientWidth / 2 - x) * 0.6;
        self.ty = (wrap.clientHeight / 2 - y) * 0.6;
      }
      img.style.transition = "transform .22s";
      applyTransform();
      setTimeout(() => img.style.transition = "", 240);
      return;
    }
    lastTap = now;
    const myTap = ++tapSeq;
    setTimeout(() => {
      if (myTap !== tapSeq || reader !== self) return;
      const w = wrap.clientWidth;
      const rtl = state.settings.mode === "rtl";
      if (x < w * 0.32) { rtl ? nextPage() : prevPage(); }
      else if (x > w * 0.68) { rtl ? prevPage() : nextPage(); }
      else self.el.classList.toggle("hide-chrome");
    }, 310);
  }, { passive: true });
}
window.onVolumeKey = function (dir) {
  if (!reader || reader.loading || sheetOpen) return;
  if (dir !== "down" && dir !== "up") return;
  if (effectiveMode() === "scroll" && reader.pages.length &&
      !$(".end-card", reader.el)) {
    const wrap = $(".scroll-wrap", reader.el);
    if (wrap) {
      const atBottom = wrap.scrollTop + wrap.clientHeight >=
        wrap.scrollHeight - 4;
      if (dir === "down" && atBottom) { if (!autoAdvanceChapter()) showChapterEnd(); return; }
      wrap.scrollBy({ top: (dir === "down" ? 1 : -1) *
        wrap.clientHeight * 0.9, behavior: "smooth" });
      return;
    }
  }
  if (dir === "down") nextPage(); else prevPage();
};
function openChapterSheet() {
  if (!reader) return;
  const self = reader;
  const total = self.chapters.length;
  const from = Math.max(0, Math.min(self.chapterIdx - 60,
    Math.max(0, total - 160)));
  const to = Math.min(total, from + 160);
  const rows = [];
  if (from > 0) {
    rows.push(`<button class="opt-row" data-sheet-all>
      <span>Показать все главы (${total})</span></button>`);
  }
  for (let i = from; i < to; i++) {
    const c = self.chapters[i];
    rows.push(`<button class="opt-row" data-sheet-chapter="${i}">
      <span><b>${c.chapter ? "Глава " + esc(c.chapter) : esc(c.title || "Ваншот")}</b>
      ${c.title && c.chapter ? `<br><span class="muted small">${esc(c.title)}</span>` : ""}
      <br><span class="muted small">${esc([(c.lang || "").toUpperCase(),
        c.pages ? c.pages + " стр." : "", c.locked ? "закрыта" : "",
        state.downloads[c.id] ? "скачана" : "",
        state.read[c.id] ? "прочитана" : ""]
        .filter(Boolean).join(" · "))}</span></span>
      ${i === self.chapterIdx ? `<span class="check">●</span>` : ""}
    </button>`);
  }
  if (to < total) {
    rows.push(`<button class="opt-row" data-sheet-all>
      <span>Показать все главы (${total})</span></button>`);
  }
  const sheet = openSheet(`<h3>Главы</h3>` + rows.join(""));
  const current = $(`[data-sheet-chapter="${self.chapterIdx}"]`, sheet);
  if (current) current.scrollIntoView({ block: "center" });
  $$("[data-sheet-all]", sheet).forEach(b => b.onclick = () => {
    const allRows = self.chapters.map((c, i) =>
      `<button class="opt-row" data-sheet-chapter="${i}">
        <span><b>${c.chapter ? "Глава " + esc(c.chapter) : esc(c.title || "Ваншот")}</b>
        <br><span class="muted small">${esc([(c.lang || "").toUpperCase(),
          c.locked ? "закрыта" : "",
          state.downloads[c.id] ? "скачана" : "",
          state.read[c.id] ? "прочитана" : ""]
          .filter(Boolean).join(" · "))}</span></span>
        ${i === self.chapterIdx ? `<span class="check">●</span>` : ""}
      </button>`).join("");
    sheet.innerHTML = `<div class="grab"></div><h3>Главы</h3>` + allRows;
    bindSheetChapters(sheet, self);
    const cur = $(`[data-sheet-chapter="${self.chapterIdx}"]`, sheet);
    if (cur) cur.scrollIntoView({ block: "center" });
  });
  bindSheetChapters(sheet, self);
}
function bindSheetChapters(sheet, self) {
  sheet.onclick = e => {
    const b = e.target.closest("[data-sheet-chapter]");
    if (!b || reader !== self) return;
    const idx = parseInt(b.getAttribute("data-sheet-chapter"), 10);
    closeSheet();
    if (idx !== self.chapterIdx) gotoChapter(idx);
  };
}
function openReaderSettings() {
  if (!reader) return;
  const self = reader;
  const chapter = self.chapters[self.chapterIdx];
  const snapshotPage = self.page;
  const snapshotSrc = self.pages[self.page] || "";
  const alive = () => reader === self;
  const note = state.notes[chapter.id];
  const sleepLeft = self.sleepUntil
    ? Math.max(0, Math.ceil((self.sleepUntil - Date.now()) / 60000)) : 0;
  const sheet = openSheet(`
    <h3>Чтение</h3>
    <div class="set-label">Режим листания</div>
    <div class="seg" data-seg-mode>
      ${[["rtl", "RTL"], ["ltr", "LTR"], ["scroll", "Лента"]].map(([v, l]) =>
        `<button data-v="${v}" class="${state.settings.mode === v ? "on" : ""}">${l}</button>`).join("")}
    </div>
    <div class="set-label">Фильтр страницы</div>
    <div class="seg" data-seg-filter>
      ${[["none", "Нет"], ["sepia", "Сепия"], ["invert", "Инверсия"],
         ["contrast", "Контраст"]].map(([v, l]) =>
        `<button data-v="${v}" class="${state.settings.pageFilter === v ? "on" : ""}">${l}</button>`).join("")}
    </div>
    <div class="set-label">Качество страниц</div>
    <div class="seg" data-seg-quality>
      ${[["data", "Полное"], ["saver", "Экономное"]].map(([v, l]) =>
        `<button data-v="${v}" class="${state.settings.quality === v ? "on" : ""}">${l}</button>`).join("")}
    </div>
    <div class="set-label">Автопрокрутка ленты</div>
    <div class="row">
      <button class="btn" data-autoscroll>${self.autoscroll ? "Стоп" : "Старт"}</button>
    </div>
    <input type="range" min="15" max="220" step="5"
      value="${state.settings.autoscrollSpeed || 60}" data-autoscroll-speed
      style="width:100%;accent-color:var(--fg);margin-top:10px"
      aria-label="Скорость автопрокрутки">
    <p class="muted small">Скорость: <span data-autoscroll-val>${state.settings.autoscrollSpeed || 60}</span> px/сек.
      Работает в режиме «Лента», тап по странице ставит на паузу.</p>
    <div class="set-label">Таймер сна${sleepLeft ? " · осталось ~" + sleepLeft + " мин" : ""}</div>
    <div class="seg" data-seg-sleep>
      ${[[0, "Выкл"], [15, "15 мин"], [30, "30 мин"], [60, "60 мин"]].map(([v, l]) =>
        `<button data-v="${v}">${l}</button>`).join("")}
    </div>
    <div class="set-label">Затемнение</div>
    <input type="range" min="0" max="70" value="${Math.round(self.dim * 100)}" data-dim
      style="width:100%;accent-color:var(--fg)" aria-label="Затемнение">
    <button class="opt-row" data-autonext>
      <span><b>Автопереход к следующей главе</b><br>
      <span class="muted small">В конце главы сразу открывается следующая</span></span>
      <span class="switch ${state.settings.autoNext !== false ? "on" : ""}"></span>
    </button>
    <button class="opt-row" data-incognito>
      <span><b>Режим инкогнито</b><br>
      <span class="muted small">Не записывать историю, прогресс и статистику</span></span>
      <span class="switch ${state.settings.incognito ? "on" : ""}"></span>
    </button>
    <div class="set-label">Заметка к главе ${esc(chapter.chapter || "—")}</div>
    <textarea data-note rows="3" placeholder="Мысль, теория, на чём остановился…"
      style="width:100%;background:var(--bg2);border:1px solid var(--line);
      border-radius:12px;padding:12px;color:var(--fg);font:inherit;resize:vertical">${esc(note ? note.text : "")}</textarea>
    <div class="row" style="margin-top:10px">
      <button class="btn" data-note-save>${pix("note")} Сохранить заметку</button>
    </div>
    <div class="set-label">Поделиться</div>
    <div class="row">
      ${chapter.directPages ? "" :
        `<button class="btn" data-share-link>${pix("share")} Ссылка на мангу</button>`}
      <button class="btn" data-share-page>${pix("share")} Эта страница</button>
    </div>
    <p class="muted small">Тап по центру прячет панели, двойной тап — зум, кнопки громкости листают страницы.</p>`);
  $$("[data-seg-mode] button", sheet).forEach(b => b.onclick = () => {
    if (!alive()) return;
    state.settings.mode = b.getAttribute("data-v"); saveSettings();
    self.forceScroll = false;
    self.forceScrollChapterId = "";
    if (state.settings.mode !== "scroll") stopAutoscroll();
    $$("[data-seg-mode] button", sheet).forEach(x => x.classList.toggle("on", x === b));
    renderReaderPage(true);
  });
  $$("[data-seg-filter] button", sheet).forEach(b => b.onclick = () => {
    if (!alive()) return;
    state.settings.pageFilter = b.getAttribute("data-v"); saveSettings();
    $$("[data-seg-filter] button", sheet).forEach(x => x.classList.toggle("on", x === b));
    // Фильтр применяем к существующим картинкам, позицию не теряем.
    $$(".scroll-wrap img, .page-wrap img", self.el).forEach(img => {
      img.style.filter = pageFilterCss();
    });
  });
  $$("[data-seg-quality] button", sheet).forEach(b => b.onclick = () => {
    state.settings.quality = b.getAttribute("data-v"); saveSettings();
    $$("[data-seg-quality] button", sheet).forEach(x => x.classList.toggle("on", x === b));
    toast("Качество применится к следующим главам");
  });
  $("[data-autoscroll]", sheet).onclick = e => {
    if (!alive()) return;
    if (effectiveMode() !== "scroll") {
      toast("Автопрокрутка работает в режиме «Лента»");
      return;
    }
    if (self.autoscroll) { stopAutoscroll(); e.target.textContent = "Старт"; }
    else {
      closeSheet();
      self.el.classList.add("hide-chrome");
      startAutoscroll();
      toast("Автопрокрутка включена, тап по странице — пауза");
    }
  };
  let speedSaveTimer = 0;
  $("[data-autoscroll-speed]", sheet).addEventListener("input", e => {
    state.settings.autoscrollSpeed = parseInt(e.target.value, 10) || 60;
    $("[data-autoscroll-val]", sheet).textContent = state.settings.autoscrollSpeed;
    clearTimeout(speedSaveTimer);
    speedSaveTimer = setTimeout(saveSettings, 600);
  });
  $$("[data-seg-sleep] button", sheet).forEach(b => b.onclick = () => {
    if (!alive()) return;
    const minutes = parseInt(b.getAttribute("data-v"), 10) || 0;
    if (self.sleepTimer) clearTimeout(self.sleepTimer);
    if (self.sleepWarnTimer) clearTimeout(self.sleepWarnTimer);
    self.sleepTimer = 0;
    self.sleepWarnTimer = 0;
    self.sleepUntil = 0;
    if (minutes > 0) {
      self.sleepUntil = Date.now() + minutes * 60000;
      if (minutes > 1) {
        self.sleepWarnTimer = setTimeout(() => {
          if (reader === self) toast("Таймер сна: читалка закроется через минуту");
        }, (minutes - 1) * 60000);
      }
      self.sleepTimer = setTimeout(() => {
        if (reader !== self) return;
        const noteEl = $("[data-note]");
        if (noteEl && noteEl.value.trim() &&
            noteEl.value.trim() !== ((state.notes[chapter.id] || {}).text || "")) {
          toast("Таймер сна отложен: есть несохранённая заметка");
          return;
        }
        toast("Таймер сна: закрываю читалку");
        closeSheet();
        closeTopOverlay(false);
      }, minutes * 60000);
      toast("Читалка закроется через " + minutes + " мин");
    } else {
      toast("Таймер сна выключен");
    }
    closeSheet();
  });
  let dimSaveTimer = 0;
  $("[data-dim]", sheet).addEventListener("input", e => {
    if (!alive()) return;
    self.dim = (parseInt(e.target.value, 10) || 0) / 100;
    state.settings.dim = self.dim;
    $("[data-r-dim]", self.el).style.opacity = self.dim;
    clearTimeout(dimSaveTimer);
    dimSaveTimer = setTimeout(saveSettings, 600);
  });
    $("[data-autonext]", sheet).onclick = e => {
    state.settings.autoNext = state.settings.autoNext === false;
    saveSettings();
    e.currentTarget.querySelector(".switch")
      .classList.toggle("on", state.settings.autoNext);
    toast(state.settings.autoNext
      ? "Автопереход к следующей главе включён"
      : "Автопереход выключен, в конце главы будет экран конца");
  };
$("[data-incognito]", sheet).onclick = () => {
    if (!alive()) return;
    state.settings.incognito = !state.settings.incognito;
    if (state.settings.incognito) self.incognitoSession = true;
    saveSettings();
    $(".switch", sheet).classList.toggle("on", state.settings.incognito);
    updateReaderChrome();
    toast(state.settings.incognito
      ? "Инкогнито: история и прогресс не пишутся"
      : "Инкогнито выключено");
  };
  $("[data-note-save]", sheet).onclick = () => {
    if (!alive()) return;
    const text = $("[data-note]", sheet).value.trim();
    if (text) {
      state.notes[chapter.id] = {
        text, mangaId: self.meta.id, title: self.meta.title,
        chapter: chapter.chapter, updatedAt: Date.now()
      };
      delete state.notesDeleted[chapter.id];
      toast("Заметка сохранена");
    } else {
      delete state.notes[chapter.id];
      state.notesDeleted[chapter.id] = Date.now();
      toast("Заметка удалена");
    }
    save();
    closeSheet();
  };
  const shareLinkBtn = $("[data-share-link]", sheet);
  if (shareLinkBtn) shareLinkBtn.onclick = () => {
    const text = self.meta.title + ", глава " + (chapter.chapter || "—") +
      " — читаю в «Туши». " + mangaShareUrl(self.meta);
    if (window.Android && Android.shareText) {
      Android.shareText(self.meta.title, text);
    } else toast("Поделиться можно из приложения на телефоне");
  };
  let shareBusy = false;
  $("[data-share-page]", sheet).onclick = async () => {
    if (shareBusy) return;
    if (!snapshotSrc || self.loading) {
      toast("Страница ещё не загрузилась");
      return;
    }
    if (window.Android && Android.sharePageImage) {
      shareBusy = true;
      toast("Готовлю страницу…");
      try {
        const res = await nativeCall("sharePageImage",
          [snapshotSrc, self.meta.title + " · глава " +
            (chapter.chapter || "—") + ", страница " + (snapshotPage + 1)]);
        if (!res.ok) toast("Не удалось поделиться страницей: " +
          humanError(res.error));
      } finally {
        shareBusy = false;
      }
    } else {
      toast("Шаринг страницы доступен в приложении");
    }
  };
}

/* ---------------- аккаунты и синхронизация Supabase ----------------
 * REST без SDK: Auth (signup / token / refresh) + PostgREST (tush_state).
 * Запросы идут через нативный мост httpRequest (хост *.supabase.co),
 * в вебе — обычным fetch. Ошибки сети приложение не ломают: работаем
 * локально, push повторится при следующем изменении или вручную. */
let auth = null;
try {
  const parsedAuth = JSON.parse(localStorage.getItem("tush.auth") || "null");
  if (parsedAuth && parsedAuth.accessToken && parsedAuth.refreshToken &&
      parsedAuth.userId) {
    auth = parsedAuth;
  } else if (parsedAuth) {
    localStorage.removeItem("tush.auth");
  }
} catch (e) {
  try { localStorage.removeItem("tush.auth"); } catch (e2) {}
}
let syncBusy = false;
let syncQueued = false;
let syncTimer = 0;
let syncStatusText = "";

function supabaseConfigured() {
  return !!(SUPABASE_URL && SUPABASE_ANON_KEY);
}
function saveAuth() {
  try {
    if (auth) localStorage.setItem("tush.auth", JSON.stringify(auth));
    else localStorage.removeItem("tush.auth");
    return true;
  } catch (e) {
    toast("Не удалось сохранить сессию: память приложения переполнена");
    return false;
  }
}
async function supabaseRequest(method, path, body, useAccessToken) {
  const headers = {
    "apikey": SUPABASE_ANON_KEY,
    "Authorization": "Bearer " + (useAccessToken && auth
      ? auth.accessToken : SUPABASE_ANON_KEY),
    "Content-Type": "application/json"
  };
  if (method === "POST" && path.indexOf("/rest/v1/") === 0) {
    headers["Prefer"] = "resolution=merge-duplicates,return=minimal";
  }
  const url = SUPABASE_URL.replace(/\/+$/, "") + path;
  if (window.Android && Android.httpRequest) {
    const res = await nativeCall("httpRequest",
      [method, url, JSON.stringify(headers), body ? JSON.stringify(body) : ""]);
    if (!res.ok) throw new Error(res.error || "network");
    let json = null;
    try { json = res.text ? JSON.parse(res.text) : null; } catch (e) {}
    return { status: res.status, json };
  }
  const r = await webFetch(url, {
    method, headers, body: body ? JSON.stringify(body) : undefined
  }, 30000);
  let json = null;
  try { json = await r.json(); } catch (e) {}
  return { status: r.status, json };
}
function authErrorText(json, status) {
  const msg = json && (json.msg || json.message || json.error_description ||
    json.error || "");
  if (/already registered|already exists/i.test(msg)) {
    return "Эта почта уже зарегистрирована — попробуй войти";
  }
  if (/invalid login|invalid credentials/i.test(msg)) {
    return "Неверная почта или пароль";
  }
  if (/password/i.test(msg) && /short|least/i.test(msg)) {
    return "Пароль слишком короткий (нужно минимум 6 символов)";
  }
  if (/email/i.test(msg) && /confirm/i.test(msg)) {
    return "Сначала подтверди почту по ссылке из письма";
  }
  return msg || ("Ошибка сервера (" + status + ")");
}
function storeSession(json, email) {
  if (!json || !json.access_token || !json.refresh_token ||
      !json.user || !json.user.id) {
    throw new Error("Сервер вернул неполную сессию, попробуй ещё раз");
  }
  auth = {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    userId: json.user && json.user.id,
    email: (json.user && json.user.email) || email || "",
    expiresAt: Date.now() + ((json.expires_in || 3600) * 1000),
    lastSyncAt: (auth && auth.lastSyncAt) || 0
  };
  saveAuth();
}
async function authSignUp(email, password) {
  const res = await supabaseRequest("POST", "/auth/v1/signup",
    { email, password }, false);
  if (res.status >= 400) throw new Error(authErrorText(res.json, res.status));
  if (res.json && res.json.access_token) {
    storeSession(res.json, email);
    return "registered";
  }
  // В проекте включено подтверждение почты: сессии пока нет.
  return "confirm-email";
}
async function authSignIn(email, password) {
  const res = await supabaseRequest("POST",
    "/auth/v1/token?grant_type=password", { email, password }, false);
  if (res.status >= 400 || !res.json || !res.json.access_token) {
    throw new Error(authErrorText(res.json, res.status));
  }
  storeSession(res.json, email);
}
async function authRefresh() {
  if (!auth || !auth.refreshToken) return false;
  try {
  const res = await supabaseRequest("POST",
    "/auth/v1/token?grant_type=refresh_token",
    { refresh_token: auth.refreshToken }, false);
  if (res.status >= 400 || !res.json || !res.json.access_token) return false;
  const lastSyncAt = auth.lastSyncAt;
  storeSession(res.json, auth.email);
  auth.lastSyncAt = lastSyncAt;
  saveAuth();
  return true;
  } catch (e) { return false; }
}
async function authSignOut() {
  try {
    if (auth) await supabaseRequest("POST", "/auth/v1/logout", {}, true);
  } catch (e) { /* выход локально важнее */ }
  auth = null;
  saveAuth();
  syncStatusText = "";
}

/* Синхронизируемое подмножество состояния: без скачанных глав и импортов
 * (это локальные файлы), только метаданные и прогресс по ним. */
function syncPayload() {
  const settings = Object.assign({}, state.settings);
  delete settings.incognito; // инкогнито — локальный режим устройства
  return {
    library: state.library,
    libraryDeleted: state.libraryDeleted,
    progress: state.progress,
    read: state.read,
    history: state.history,
    bookmarks: state.bookmarks,
    bookmarksDeleted: state.bookmarksDeleted,
    notes: state.notes,
    notesDeleted: state.notesDeleted,
    mangaPrefs: state.mangaPrefs,
    knownLatest: state.knownLatest,
    newChapters: state.newChapters,
    historyClearedAt: state.historyClearedAt,
    progressDeleted: state.progressDeleted,
    stats: state.stats,
    settings,
    settingsUpdatedAt: state.settingsUpdatedAt,
    updatedAt: state.updatedAt
  };
}
function newerEntry(a, b) {
  const ta = clampTs(a && (a.updatedAt || a.updated));
  const tb = clampTs(b && (b.updatedAt || b.updated));
  if (tb !== ta) return tb > ta ? b : a;
  if (!a) return b;
  if (!b) return a;
  // Детерминированный тайбрейк при равной метке: оба устройства
  // выберут одну и ту же копию.
  return JSON.stringify(a) >= JSON.stringify(b) ? a : b;
}
function mergeTombstones(local, remote) {
  const out = {};
  [remote || {}, local || {}].forEach(src => {
    Object.entries(src).forEach(([id, ts]) => {
      out[id] = Math.max(out[id] || 0, clampTs(ts));
    });
  });
  return out;
}
function mergeSyncedState(remoteRaw) {
  if (!isPlainObject(remoteRaw)) return;
  const remote = sanitizeState(remoteRaw);
  const deleted = mergeTombstones(state.libraryDeleted,
    remote.libraryDeleted);
  const library = {};
  const libIds = new Set([].concat(Object.keys(state.library),
    Object.keys(remote.library || {})));
  libIds.forEach(id => {
    const entry = newerEntry(state.library[id], (remote.library || {})[id]);
    if (!entry) return;
    if (deleted[id] && deleted[id] >= clampTs(entry.updatedAt || entry.updated)) return;
    library[id] = entry;
  });
  state.library = library;
  state.libraryDeleted = deleted;
  // Прогресс по каждой манге — свежайший, с надгробиями удалений.
  const progressDeleted = mergeTombstones(state.progressDeleted,
    remote.progressDeleted);
  const progress = {};
  new Set([].concat(Object.keys(state.progress),
    Object.keys(remote.progress || {}))).forEach(id => {
    const entry = newerEntry(state.progress[id], (remote.progress || {})[id]);
    if (!entry) return;
    if (progressDeleted[id] &&
        progressDeleted[id] >= clampTs(entry.updatedAt || entry.updated)) return;
    progress[id] = entry;
  });
  state.progress = progress;
  state.progressDeleted = progressDeleted;
  // Прочитанные главы — объединение.
  state.read = Object.assign({}, remote.read || {}, state.read);
  // История — объединение по манге с учётом очистки.
  state.historyClearedAt = Math.max(state.historyClearedAt || 0,
    remote.historyClearedAt || 0);
  const histByManga = {};
  [].concat(state.history, remote.history || []).forEach(h => {
    if (!h || !h.mangaId) return;
    if (clampTs(h.updatedAt) <= state.historyClearedAt) return;
    histByManga[h.mangaId] = newerEntry(histByManga[h.mangaId], h);
  });
  state.history = Object.values(histByManga)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 200);
  // Закладки + надгробия.
  const bmDeleted = mergeTombstones(state.bookmarksDeleted,
    remote.bookmarksDeleted);
  const bmById = {};
  [].concat(state.bookmarks, remote.bookmarks || []).forEach(b => {
    if (!b || !b.id) return;
    if (bmDeleted[b.id] && bmDeleted[b.id] >= clampTs(b.createdAt)) return;
    bmById[b.id] = b;
  });
  state.bookmarks = Object.values(bmById)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  state.bookmarksDeleted = bmDeleted;
  // Заметки по главам — свежайшие, с надгробиями.
  const notesDeleted = mergeTombstones(state.notesDeleted,
    remote.notesDeleted);
  const notes = {};
  new Set([].concat(Object.keys(state.notes),
    Object.keys(remote.notes || {}))).forEach(id => {
    const note = newerEntry(state.notes[id], (remote.notes || {})[id]);
    if (!note) return;
    if (notesDeleted[id] && notesDeleted[id] >= clampTs(note.updatedAt)) return;
    notes[id] = note;
  });
  state.notes = notes;
  state.notesDeleted = notesDeleted;
  // Настройки по мангам — свежайшие.
  const prefs = {};
  new Set([].concat(Object.keys(state.mangaPrefs),
    Object.keys(remote.mangaPrefs || {}))).forEach(id => {
    prefs[id] = newerEntry(state.mangaPrefs[id], (remote.mangaPrefs || {})[id]);
  });
  state.mangaPrefs = prefs;
  // Известные последние главы — максимум; бейдж новых не воскресает,
  // если известная глава уже догнала его.
  const knownMerged = Object.assign({}, remote.knownLatest);
  Object.entries(state.knownLatest).forEach(([id, v]) => {
    knownMerged[id] = Math.max(knownMerged[id] || 0, v || 0);
  });
  state.knownLatest = knownMerged;
  const newMerged = {};
  new Set([].concat(Object.keys(state.newChapters),
    Object.keys(remote.newChapters))).forEach(id => {
    const localKnown = state.knownLatest[id];
    const count = Math.max(state.newChapters[id] || 0,
      remote.newChapters[id] || 0);
    // Если локально уже видели последнюю главу, бейдж не нужен.
    if (count > 0 && !(localKnown != null &&
        (remote.knownLatest[id] || 0) <= localKnown &&
        !state.newChapters[id])) {
      newMerged[id] = count;
    }
  });
  state.newChapters = newMerged;
  // Статистика — максимум по каждому счётчику и дню (без двойного счёта).
  const rs = remote.stats;
  ["pages", "chapters", "seconds"].forEach(f => {
    state.stats[f] = Math.max(finiteNum(state.stats[f]), finiteNum(rs[f]));
  });
  Object.entries(rs.days).forEach(([day, vals]) => {
    const local = state.stats.days[day] ||
      (state.stats.days[day] = { pages: 0, chapters: 0, seconds: 0 });
    ["pages", "chapters", "seconds"].forEach(f => {
      local[f] = Math.max(finiteNum(local[f]), finiteNum(vals && vals[f]));
    });
  });
  // Настройки целиком — по общему settingsUpdatedAt.
  if (remote.settingsUpdatedAt > state.settingsUpdatedAt) {
    const incognito = state.settings.incognito;
    state.settings = Object.assign({}, remote.settings, { incognito });
    state.settingsUpdatedAt = remote.settingsUpdatedAt;
  }
  state.updatedAt = Math.max(state.updatedAt || 0, remote.updatedAt || 0);
  save({ noSync: true });
}
async function syncPull() {
  const path = "/rest/v1/tush_state?user_id=eq." +
    encodeURIComponent(auth.userId) + "&select=state,updated_at";
  let res = await supabaseRequest("GET", path, null, true);
  if (res.status === 401 && await authRefresh()) {
    res = await supabaseRequest("GET", path, null, true);
  }
  if (res.status >= 400) {
    throw new Error(authErrorText(res.json, res.status));
  }
  const rows = Array.isArray(res.json) ? res.json : [];
  if (rows.length && rows[0].state) mergeSyncedState(rows[0].state);
}
async function syncPush() {
  const body = {
    user_id: auth.userId,
    state: syncPayload(),
    updated_at: new Date().toISOString()
  };
  let res = await supabaseRequest("POST", "/rest/v1/tush_state", body, true);
  if (res.status === 401 && await authRefresh()) {
    res = await supabaseRequest("POST", "/rest/v1/tush_state", body, true);
  }
  if (res.status >= 400) {
    throw new Error(authErrorText(res.json, res.status));
  }
}
async function syncNow(manual) {
  if (!supabaseConfigured() || !auth) return false;
  if (syncBusy) { syncQueued = true; return false; }
  syncBusy = true;
  syncStatusText = "Синхронизирую…";
  updateSyncStatusUi();
  try {
    if (auth.expiresAt && auth.expiresAt - Date.now() < 60000) {
      const refreshed = await authRefresh();
      if (!refreshed && auth.expiresAt < Date.now()) {
        auth = null;
        saveAuth();
        syncStatusText = "Сессия истекла — войди заново";
        if (manual) toast("Сессия истекла, войди заново");
        if (tab === "more") render();
        return false;
      }
    }
    let pullError = null;
    try {
      await syncPull();
    } catch (e) {
      pullError = e;
      if (/401|jwt|token|unauthor/i.test(e.message || "")) throw e;
    }
    await syncPush();
    auth.lastSyncAt = Date.now();
    saveAuth();
    if (pullError) {
      syncStatusText = "Отправил локальные данные, но не смог скачать облачные";
      if (manual) toast(syncStatusText);
      return false;
    }
    syncStatusText = "";
    if (manual) toast("Синхронизировано");
    if (tab === "home" || tab === "library" || tab === "more") render();
    return true;
  } catch (e) {
    if (/401|jwt|token|unauthor/i.test(e.message || "")) {
      auth = null;
      saveAuth();
      syncStatusText = "Сессия истекла — войди заново";
      if (manual) toast("Сессия истекла, войди заново");
      if (tab === "more") render();
    } else {
      syncStatusText = "Нет связи с облаком — данные сохранены на телефоне";
      if (manual) toast("Синхронизация не удалась: " + humanError(e));
    }
    return false;
  } finally {
    syncBusy = false;
    updateSyncStatusUi();
    if (syncQueued) {
      syncQueued = false;
      scheduleSyncPush(true);
    }
  }
}
let syncFirstPendingAt = 0;
function scheduleSyncPush(immediate) {
  if (!supabaseConfigured() || !auth) return;
  if (!syncFirstPendingAt) syncFirstPendingAt = Date.now();
  clearTimeout(syncTimer);
  // Дебаунс 5 с, но не голодаем: максимум 30 с от первой правки.
  const wait = immediate ? 0
    : Math.min(5000, Math.max(0,
        30000 - (Date.now() - syncFirstPendingAt)));
  syncTimer = setTimeout(() => {
    syncFirstPendingAt = 0;
    syncNow(false);
  }, wait);
}
function updateSyncStatusUi() {
  const el = $("#sync-status");
  if (el) el.textContent = syncStatusLine();
}
function syncStatusLine() {
  if (syncStatusText) return syncStatusText;
  if (auth && auth.lastSyncAt) {
    return "Последняя синхронизация: " +
      new Date(auth.lastSyncAt).toLocaleString("ru",
        { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  }
  return "Ещё не синхронизировалось";
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) scheduleSyncPush(true);
  else if (supabaseConfigured() && auth) syncNow(false);
});
window.addEventListener("pagehide", () => scheduleSyncPush(true));
window.addEventListener("online", () => {
  if (supabaseConfigured() && auth) syncNow(false);
});

/* ---------------- резервная копия: импорт ---------------- */
async function importBackup() {
  if (!window.Android || !Android.pickBackupFile) {
    toast("Восстановление из файла доступно в приложении");
    return;
  }
  const res = await nativeCall("pickBackupFile", []);
  if (!res.ok) {
    if (res.error !== "cancelled") toast("Не удалось открыть файл: " + humanError(res.error));
    return;
  }
  let parsed;
  try { parsed = JSON.parse(res.text); }
  catch (e) { toast("Это не файл резервной копии «Туши»"); return; }
  if (!parsed || parsed.app !== "tush" || !isPlainObject(parsed.state)) {
    toast("Это не файл резервной копии «Туши»");
    return;
  }
  if (parsed.version > 2) {
    toast("Копия сделана более новой версией приложения, обнови «Тушь»");
    return;
  }
  const incoming = sanitizeState(parsed.state);
  const libCount = Object.keys(incoming.library).length;
  const sheet = openSheet(`<h3>Восстановить копию?</h3>
    <p class="muted" style="line-height:1.55">В файле: манги в библиотеке — ${libCount},
      записей прогресса — ${Object.keys(incoming.progress).length}.
      Данные сольются с текущими: по каждой манге победит более свежий прогресс,
      прочитанные главы объединятся. Скачанные главы и импорты на телефоне не тронутся.</p>
    <div class="row"><button class="btn" id="bk-no">Отмена</button>
    <button class="btn primary" id="bk-yes">Восстановить</button></div>`);
  $("#bk-no", sheet).onclick = closeSheet;
  $("#bk-yes", sheet).onclick = () => {
    mergeSyncedState(incoming);
    save();
    closeSheet();
    render();
    toast("Копия восстановлена");
  };
}

/* ---------------- история / закладки / заметки ---------------- */
function fmtWhen(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const today = dayKey() === dayKey(ts);
  const yesterday = dayKey(Date.now() - 86400000) === dayKey(ts);
  const time = d.toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" });
  if (today) return "сегодня, " + time;
  if (yesterday) return "вчера, " + time;
  return d.toLocaleDateString("ru", { day: "numeric", month: "short" }) + ", " + time;
}
function historyRow(h) {
  return `<button class="list-row" data-history="${esc(h.mangaId)}">
    ${h.cover ? `<img src="${esc(h.cover)}" alt="" data-cover-title="${esc(h.title)}"
      style="width:44px;height:62px;object-fit:cover;border-radius:7px;background:var(--bg2);flex-shrink:0">`
      : genCover(h.title)}
    <span class="grow"><span class="a">${esc(h.title)}</span>
      <span class="b" style="display:block">Глава ${esc(h.chapter || "—")} ·
        страница ${(h.page || 0) + 1} · ${esc(fmtWhen(h.updatedAt))}</span></span>
    ${pix("play")}
  </button>`;
}
function bindHistoryRows(root) {
  $$("[data-history]", root).forEach(b => b.onclick = () => {
    const id = b.getAttribute("data-history");
    const prog = state.progress[id];
    if (prog) continueReading(id, prog);
    else if (state.library[id]) openDetail(state.library[id]);
    else if (state.imports.find(i => i.id === id)) {
      openImportReader(state.imports.find(i => i.id === id), 0);
    } else toast("Манга удалена из библиотеки, открыть нечего");
  });
}
function openListOverlay(title, bodyHtml, bind) {
  const el = document.createElement("div");
  el.className = "overlay";
  el.innerHTML = `
    <div class="overlay-bar">
      <button class="icon-btn" data-close aria-label="Назад">${pix("back")}</button>
      <span class="title">${esc(title)}</span>
    </div>
    <div class="section">${bodyHtml}</div>`;
  pushOverlay("list", el);
  $("[data-close]", el).onclick = () => closeTopOverlay(false);
  if (bind) bind(el);
  return el;
}
function openHistoryScreen() {
  const body = state.history.length
    ? state.history.map(h => historyRow(h)).join("") +
      `<button class="btn wide" id="hist-clear" style="margin-top:6px">
        ${pix("trash")} Очистить историю</button>`
    : `<div class="empty"><div class="big">История пустая</div>
       Открывай главы — здесь появятся последние прочитанные.</div>`;
  openListOverlay("История чтения", body, el => {
    bindHistoryRows(el);
    const clear = $("#hist-clear", el);
    if (clear) clear.onclick = () => {
      const sheet = openSheet(`<h3>Очистить историю?</h3>
        <p class="muted">История чтения будет удалена и на других
        устройствах после синхронизации. Прогресс «Продолжить» останется.</p>
        <div class="row"><button class="btn" id="hist-no">Отмена</button>
        <button class="btn primary" id="hist-yes">Очистить</button></div>`);
      $("#hist-no", sheet).onclick = closeSheet;
      $("#hist-yes", sheet).onclick = () => {
        state.history = [];
        state.historyClearedAt = Date.now();
        save();
        closeSheet();
        closeTopOverlay(false);
        if (tab === "home") render();
        toast("История очищена");
      };
    };
  });
}
async function openBookmark(bm) {
  const imp = state.imports.find(i => i.id === bm.mangaId);
  if (imp) { openImportReader(imp, bm.page || 0); return; }
  const meta = state.library[bm.mangaId] ||
    { id: bm.mangaId, title: bm.title, cover: bm.cover };
  toast("Открываю закладку…");
  try {
    const pref = state.mangaPrefs[bm.mangaId] || {};
    const prefLang = pref.lang && pref.lang !== "both" ? pref.lang : null;
    const langs = prefLang ? [prefLang, prefLang === "ru" ? "en" : "ru"]
      : ["ru", "en"];
    const chapters = await fetchChaptersFor(meta, langs, pref.group || "");
    const idx = chapters.findIndex(c => c.id === bm.chapterId);
    if (idx < 0) { openDetail(meta); return; }
    openReader(meta, chapters, idx, bm.page || 0);
  } catch (e) {
    if (state.downloads[bm.chapterId]) {
      const dl = state.downloads[bm.chapterId];
      openReader(meta, [{ id: bm.chapterId, chapter: dl.chapter, title: "",
        lang: "", pages: dl.pages, group: "",
        source: dl.source || sourceOf(meta) }], 0, bm.page || 0);
    } else {
      toast("Нет сети, а глава не скачана");
    }
  }
}
function openBookmarksScreen() {
  const body = state.bookmarks.length
    ? state.bookmarks.map(bm => `
      <div class="list-row">
        ${bm.cover ? `<img src="${esc(bm.cover)}" alt="" data-cover-title="${esc(bm.title)}"
          style="width:44px;height:62px;object-fit:cover;border-radius:7px;background:var(--bg2);flex-shrink:0">`
          : genCover(bm.title)}
        <span class="grow"><span class="a">${esc(bm.title)}</span>
          <span class="b" style="display:block">Глава ${esc(bm.chapter || "—")} ·
            страница ${(bm.page || 0) + 1} · ${esc(fmtWhen(bm.createdAt))}</span></span>
        <button class="icon-btn" data-bm-del="${esc(bm.id)}" aria-label="Удалить закладку">${pix("trash")}</button>
        <button class="btn primary" data-bm-open="${esc(bm.id)}" style="flex-shrink:0">${pix("play")} Открыть</button>
      </div>`).join("")
    : `<div class="empty"><div class="big">Закладок нет</div>
       В читалке кнопка-закладка сверху сохраняет точную страницу.</div>`;
  openListOverlay("Закладки", body, el => {
    $$("[data-bm-open]", el).forEach(b => b.onclick = () => {
      const bm = state.bookmarks.find(x => x.id === b.getAttribute("data-bm-open"));
      if (bm) openBookmark(bm);
    });
    $$("[data-bm-del]", el).forEach(b => b.onclick = () => {
      const id = b.getAttribute("data-bm-del");
      state.bookmarks = state.bookmarks.filter(x => x.id !== id);
      state.bookmarksDeleted[id] = Date.now();
      save();
      const row = b.closest(".list-row");
      if (row) row.remove();
      toast("Закладка удалена");
    });
  });
}
function openNotesScreen() {
  const notes = Object.entries(state.notes)
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  const body = notes.length
    ? notes.map(([cid, n]) => `
      <div class="list-row">
        <span class="grow"><span class="a">${esc(n.title || "Манга")} ·
          глава ${esc(n.chapter || "—")}</span>
          <span class="b" style="display:block;white-space:pre-wrap">${esc(n.text)}</span>
          <span class="b" style="display:block">${esc(fmtWhen(n.updatedAt))}</span></span>
        <button class="icon-btn" data-note-del="${esc(cid)}" aria-label="Удалить заметку">${pix("trash")}</button>
      </div>`).join("")
    : `<div class="empty"><div class="big">Заметок нет</div>
       Заметка к главе пишется в настройках читалки (ползунки сверху справа).</div>`;
  openListOverlay("Заметки к главам", body, el => {
    $$("[data-note-del]", el).forEach(b => b.onclick = () => {
      const cid = b.getAttribute("data-note-del");
      delete state.notes[cid];
      state.notesDeleted[cid] = Date.now();
      save();
      const row = b.closest(".list-row");
      if (row) row.remove();
      toast("Заметка удалена");
    });
  });
}

/* ---------------- статистика ---------------- */
function fmtDuration(seconds) {
  const s = Math.round(seconds || 0);
  if (s < 60) return s + " сек";
  const m = Math.floor(s / 60);
  if (m < 60) return m + " мин";
  const h = Math.floor(m / 60);
  return h + " ч " + (m % 60) + " мин";
}
function pluralDays(n) {
  const mod10 = n % 10, mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return "день";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "дня";
  return "дней";
}
function readingStreak() {
  let streak = 0;
  const cursor = new Date();
  const active = key => {
    const d = state.stats.days[key];
    return d && ((d.pages || 0) > 0 || (d.seconds || 0) > 0 ||
      (d.chapters || 0) > 0);
  };
  if (!active(dayKey(cursor.getTime()))) cursor.setDate(cursor.getDate() - 1);
  while (active(dayKey(cursor.getTime()))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}
function weekBarsHtml() {
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const date = new Date();
    date.setDate(date.getDate() - i);
    const ts = date.getTime();
    const key = dayKey(ts);
    const d = state.stats.days[key] || { pages: 0, seconds: 0 };
    days.push({
      label: new Date(ts).toLocaleDateString("ru", { weekday: "short" }),
      pages: d.pages || 0, minutes: Math.round((d.seconds || 0) / 60)
    });
  }
  const max = Math.max(1, ...days.map(d => d.pages));
  return `<div class="week-bars">${days.map(d => `
    <div class="week-day">
      <div class="week-bar-wrap"><i style="height:${d.pages ? Math.max(3, Math.round(d.pages * 100 / max)) : 0}%"></i></div>
      <span>${esc(d.label)}</span>
      <b>${d.pages}</b>
    </div>`).join("")}</div>
    <p class="muted small" style="margin-top:8px">Страниц за последние 7 дней.</p>`;
}
function openStatsScreen() {
  const streak = readingStreak();
  const body = `
    <div class="stats-grid">
      <div class="stat-cell"><b>${state.stats.chapters}</b><span>глав прочитано</span></div>
      <div class="stat-cell"><b>${state.stats.pages}</b><span>страниц пролистано</span></div>
      <div class="stat-cell"><b>${esc(fmtDuration(state.stats.seconds))}</b><span>время чтения</span></div>
      <div class="stat-cell"><b>${streak} ${pluralDays(streak)}</b>
        <span>серия подряд ${pix("fire")}</span></div>
    </div>
    <div class="set-label">Неделя</div>
    ${weekBarsHtml()}
    <p class="muted small" style="line-height:1.55;margin-top:14px">
      Время считается, пока открыта читалка. В режиме инкогнито статистика не пишется.</p>`;
  openListOverlay("Статистика", body, null);
}
/* Время чтения: тик каждые 10 секунд, пока открыта читалка. */
setInterval(() => {
  if (!reader || document.hidden || state.settings.incognito ||
      reader.incognitoSession || reader.loading) return;
  bumpStats("seconds", 10);
  save();
}, 10000);

/* ---------------- more / settings ---------------- */
function accountHtml() {
  if (!supabaseConfigured()) {
    return `<div class="list-row"><span class="grow">
      <span class="a">Аккаунт и синхронизация</span>
      <span class="b" style="display:block">Синхронизация ещё не настроена.
        Приложение работает в гостевом режиме: всё хранится на этом телефоне.</span>
    </span>${pix("user")}</div>`;
  }
  if (auth) {
    return `<div class="list-row"><span class="grow">
        <span class="a">${esc(auth.email || "Аккаунт")}</span>
        <span class="b" style="display:block" id="sync-status">${esc(syncStatusLine())}</span>
      </span>${pix("user")}</div>
      <div class="row" style="margin-bottom:10px">
        <button class="btn primary" id="acc-sync">${pix("refresh")} Синхронизировать сейчас</button>
        <button class="btn" id="acc-logout">Выйти</button>
      </div>`;
  }
  return `<div class="list-row" style="display:block">
      <span class="a">Аккаунт и синхронизация</span>
      <span class="b" style="display:block;margin-bottom:12px">Библиотека, прогресс,
        история и настройки в облаке — восстановишь на любом телефоне.
        Гостевой режим без аккаунта тоже работает, данные при входе не потеряются.</span>
      <input id="acc-email" type="email" placeholder="Почта" autocomplete="email"
        class="text-input">
      <input id="acc-password" type="password" placeholder="Пароль (минимум 6 символов)"
        autocomplete="current-password" class="text-input">
      <div class="row" style="margin-top:10px">
        <button class="btn primary" id="acc-login">Войти</button>
        <button class="btn" id="acc-register">Регистрация</button>
      </div>
    </div>`;
}
async function afterAuth(app) {
  const owner = state.stateOwnerId;
  if (owner && auth && owner !== auth.userId) {
    // Чужие локальные данные нельзя молча заливать в новый аккаунт.
    const sheet = openSheet(`<h3>Другой аккаунт</h3>
      <p class="muted" style="line-height:1.55">На телефоне данные другого
      аккаунта. Если слить, библиотека и история объединятся и уедут в облако
      нового аккаунта. Если начать с чистого листа, локальная библиотека,
      прогресс и история очистятся (скачанные главы и импорты останутся),
      а из облака подтянутся данные этого аккаунта.</p>
      <div class="row"><button class="btn" id="acc-switch-cancel">Отмена</button>
      <button class="btn" id="acc-switch-clean">Чистый лист</button>
      <button class="btn primary" id="acc-switch-merge">Слить</button></div>`);
    $("#acc-switch-cancel", sheet).onclick = async () => {
      closeSheet();
      await authSignOut();
      renderMore(app);
      toast("Вход отменён, локальные данные не тронуты");
    };
    $("#acc-switch-clean", sheet).onclick = async () => {
      closeSheet();
      const downloads = state.downloads;
      const imports = state.imports;
      const settings = state.settings;
      state = sanitizeState({});
      state.downloads = downloads;
      state.imports = imports;
      state.settings = settings;
      state.stateOwnerId = auth.userId;
      save({ noSync: true });
      renderMore(app);
      await syncNow(false);
      if (tab === "more") render();
    };
    $("#acc-switch-merge", sheet).onclick = async () => {
      closeSheet();
      state.stateOwnerId = auth.userId;
      save({ noSync: true });
      renderMore(app);
      await syncNow(false);
      if (tab === "more") render();
    };
    return;
  }
  if (auth) {
    state.stateOwnerId = auth.userId;
    save({ noSync: true });
  }
  renderMore(app);
  await syncNow(false);
  if (tab === "more") render();
}
function bindAccount(app) {
  const syncBtn = $("#acc-sync", app);
  if (syncBtn) syncBtn.onclick = async () => {
    syncBtn.disabled = true;
    await syncNow(true);
    syncBtn.disabled = false;
  };
  const logoutBtn = $("#acc-logout", app);
  if (logoutBtn) logoutBtn.onclick = async () => {
    logoutBtn.disabled = true;
    await authSignOut();
    renderMore(app);
    toast("Вышел из аккаунта. Данные на телефоне остались");
  };
  const loginBtn = $("#acc-login", app);
  const registerBtn = $("#acc-register", app);
  if (!loginBtn || !registerBtn) return;
  const credentials = () => {
    const email = $("#acc-email", app).value.trim();
    const password = $("#acc-password", app).value;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      toast("Проверь адрес почты");
      return null;
    }
    if (password.length < 6) {
      toast("Пароль минимум 6 символов");
      return null;
    }
    return { email, password };
  };
  const setBusy = busy => {
    loginBtn.disabled = busy;
    registerBtn.disabled = busy;
  };
  const submit = async register => {
    const cred = credentials();
    if (!cred) return;
    setBusy(true);
    try {
      if (register) {
        const result = await authSignUp(cred.email, cred.password);
        if (result === "confirm-email") {
          toast("Проверь почту: подтверди регистрацию по ссылке, потом войди");
          setBusy(false);
          return;
        }
        toast("Аккаунт создан. Синхронизирую…");
      } else {
        await authSignIn(cred.email, cred.password);
        toast("Вошёл. Синхронизирую…");
      }
      await afterAuth(app);
    } catch (e) {
      toast(e.message);
      setBusy(false);
    }
  };
  loginBtn.onclick = () => submit(false);
  registerBtn.onclick = () => submit(true);
  [$("#acc-email", app), $("#acc-password", app)].forEach(input => {
    if (input) input.addEventListener("keydown", e => {
      if (e.key === "Enter") submit(false);
    });
  });
}
function renderMore(app) {
  const version = window.Android && Android.getVersion ? Android.getVersion() : "0|веб";
  const dlSize = Object.values(state.downloads).reduce((s, d) => s + (d.size || 0), 0);
  const impSize = state.imports.reduce((s, i) => s + (i.size || 0), 0);
  app.innerHTML = `
    <div class="section">
      <div class="section-head"><h2>Ещё</h2></div>
      ${accountHtml()}
      <button class="list-row" id="more-stats"><span class="grow">
        <span class="a">Твоя статистика</span>
        <span class="b" style="display:block">Глав: ${state.stats.chapters} · страниц: ${state.stats.pages} ·
          время: ${esc(fmtDuration(state.stats.seconds))} · серия: ${readingStreak()} дн.</span>
      </span>${pix("fire")}</button>
      <button class="list-row" id="more-history"><span class="grow">
        <span class="a">История чтения</span>
        <span class="b" style="display:block">${state.history.length} записей, продолжение с точной страницы</span>
      </span>${pix("clock")}</button>
      <button class="list-row" id="more-bookmarks"><span class="grow">
        <span class="a">Закладки</span>
        <span class="b" style="display:block">${state.bookmarks.length} сохранённых страниц</span>
      </span>${pix("bookmark")}</button>
      <button class="list-row" id="more-notes"><span class="grow">
        <span class="a">Заметки к главам</span>
        <span class="b" style="display:block">${Object.keys(state.notes).length} заметок</span>
      </span>${pix("note")}</button>
      <button class="list-row" id="more-random"><span class="grow">
        <span class="a">Случайная манга</span>
        <span class="b" style="display:block">Рулетка по выбранному источнику каталога</span>
      </span>${pix("dice")}</button>
      <div class="set-label">Тема приложения</div>
      <div class="seg" data-seg-theme>
        ${[["black", "Чёрная"], ["gray", "Серая"], ["white", "Белая"]].map(([v, l]) =>
          `<button data-v="${v}" class="${state.settings.theme === v ? "on" : ""}">${l}</button>`).join("")}
      </div>
      <div class="set-label">Листание по умолчанию</div>
      <div class="seg" data-seg-mode>
        ${[["rtl", "RTL"], ["ltr", "LTR"], ["scroll", "Лента"]].map(([v, l]) =>
          `<button data-v="${v}" class="${state.settings.mode === v ? "on" : ""}">${l}</button>`).join("")}
      </div>
      <div class="set-label">Качество страниц</div>
      <div class="seg" data-seg-quality>
        ${[["data", "Полное"], ["saver", "Экономное"]].map(([v, l]) =>
          `<button data-v="${v}" class="${state.settings.quality === v ? "on" : ""}">${l}</button>`).join("")}
      </div>
      <div class="set-label">Возрастной рейтинг каталога</div>
      <div class="seg" data-seg-rating>
        ${[["safe", "Безопасная"], ["suggestive", "+ намекающая"],
           ["all", "Вся, 18+"]].map(([v, l]) =>
          `<button data-v="${v}" class="${state.settings.rating === v ? "on" : ""}">${l}</button>`).join("")}
      </div>
      <button class="opt-row" id="more-incognito" style="margin-top:8px">
        <span><b>Режим инкогнито</b><br>
        <span class="muted small">Чтение без истории, прогресса и статистики</span></span>
        <span class="switch ${state.settings.incognito ? "on" : ""}"></span>
      </button>
      <div style="height:18px"></div>
      <button class="list-row" id="more-import"><span class="grow">
        <span class="a">Импортировать мангу</span>
        <span class="b" style="display:block">CBZ, ZIP, PDF или картинка с телефона — читается офлайн</span>
      </span>${pix("plus")}</button>
      <button class="list-row" id="more-storage"><span class="grow">
        <span class="a">Место на телефоне</span>
        <span class="b" style="display:block">Скачанные главы: ${fmtSize(dlSize)} · импорты: ${fmtSize(impSize)}</span>
      </span>${pix("download")}</button>
      <button class="list-row" id="more-backup"><span class="grow">
        <span class="a">Резервная копия</span>
        <span class="b" style="display:block">Библиотека, прогресс и настройки одним файлом через «Поделиться». Скачанные главы и импорты в копию не входят</span>
      </span>${pix("share")}</button>
      <button class="list-row" id="more-restore"><span class="grow">
        <span class="a">Восстановить из копии</span>
        <span class="b" style="display:block">Импорт файла резервной копии, данные сольются с текущими</span>
      </span>${pix("download")}</button>
      <button class="list-row" id="more-update"><span class="grow">
        <span class="a">Проверить обновление</span>
        <span class="b" style="display:block">Версия ${esc(version.split("|")[1] || "")} · новые версии ставит Скиф</span>
      </span>${pix("refresh")}</button>
      <p class="muted small" style="line-height:1.6;margin-top:16px">
        «Тушь» — сестра «Свечи». Онлайн-каталоги и главы: MangaDex, MangaLib, ReManga, Senkuro, Comick, MangaRead, ManhuaPlus, ZazaManga.
        Часть лицензионной манги там недоступна — для неё есть импорт файлов.
        Скачанные главы и импорты хранятся на телефоне; библиотека, прогресс,
        история и настройки синхронизируются с аккаунтом, если он подключён.</p>
    </div>`;
  const segBind = (sel, key, after) => {
    $$("[" + sel + "] button", app).forEach(b => b.onclick = () => {
      state.settings[key] = b.getAttribute("data-v"); saveSettings();
      $$("[" + sel + "] button", app).forEach(x => x.classList.toggle("on", x === b));
      if (after) after();
    });
  };
  segBind("data-seg-theme", "theme", applyTheme);
  segBind("data-seg-mode", "mode");
  segBind("data-seg-quality", "quality");
  segBind("data-seg-rating", "rating", () => {
    catalog.items = [];
    popularCache = null;
  });
  bindAccount(app);
  $("#more-stats", app).onclick = openStatsScreen;
  $("#more-history", app).onclick = openHistoryScreen;
  $("#more-bookmarks", app).onclick = openBookmarksScreen;
  $("#more-notes", app).onclick = openNotesScreen;
  $("#more-random", app).onclick = openRandomManga;
  $("#more-incognito", app).onclick = e => {
    state.settings.incognito = !state.settings.incognito;
    saveSettings();
    const sw = $(".switch", e.currentTarget);
    if (sw) sw.classList.toggle("on", state.settings.incognito);
    toast(state.settings.incognito
      ? "Инкогнито включено: чтение не пишется в историю"
      : "Инкогнито выключено");
  };
  $("#more-restore", app).onclick = importBackup;
  $("#more-import", app).onclick = importManga;
  $("#more-storage", app).onclick = async () => {
    const res = await nativeCall("storageInfo", []);
    if (res.ok) {
      toast("Главы: " + fmtSize(res.chapters) + " · импорты: " +
        fmtSize(res.imports) +
        ((res.imgcache || res.cache) ? " · кэш обложек: " + fmtSize(res.imgcache || res.cache) : ""));
    } else {
      toast("Главы: " + fmtSize(dlSize) + " · импорты: " + fmtSize(impSize));
    }
    if (Object.keys(state.downloads).length) openDownloadsManager();
  };
  $("#more-backup", app).onclick = () => {
    const backup = JSON.stringify(
      { app: "tush", version: 2, exportedAt: Date.now(), state: syncPayload() },
      null, 1);
    if (backup.length > 900000) {
      toast("Копия большая (" + fmtSize(backup.length) +
        "), часть приложений может не принять её через «Поделиться»");
    }
    if (window.Android && Android.shareText) {
      Android.shareText("Тушь — резервная копия", backup);
    } else toast("Резервная копия доступна в приложении");
  };
  let updateBusy = false;
  $("#more-update", app).onclick = () => {
    if (updateBusy) { toast("Проверка обновления уже идёт"); return; }
    if (window.Android && Android.checkUpdate) {
      updateBusy = true;
      setTimeout(() => { updateBusy = false; }, 60000);
      toast("Проверяю обновление…");
      Android.checkUpdate();
    } else toast("Обновления проверяются в приложении");
  };
}
window.onUpdateResult = function (payload) {
  let r;
  try { r = JSON.parse(payload); } catch (e) { return; }
  if (r.status === "latest") toast("У тебя самая свежая версия");
  else if (r.status === "not_configured") toast("Канал обновлений ещё не настроен");
  else if (r.status === "error") {
    toast("Не удалось проверить обновление" +
      (r.message ? ": " + humanError(r.message) : ""));
  }
  else if (r.status === "install_permission") {
    toast("Разреши установку из «Туши» в открывшихся настройках, " +
      "потом вернись — установка продолжится");
  }
  else if (r.status === "busy") toast("Обновление уже скачивается");
  else if (r.status === "downloading") toast("Скачиваю обновление: " + r.percent + "%");
  else if (r.status === "installing") toast("Ставлю обновление…");
  else if (r.status === "available") {
    const sheet = openSheet(`<h3>Новая версия ${esc(r.versionName)}</h3>
      <p class="muted" style="line-height:1.55">${esc(r.notes || "")}</p>
      <div class="row"><button class="btn" id="up-no">Позже</button>
      <button class="btn primary" id="up-yes">Обновить</button></div>`);
    $("#up-no", sheet).onclick = closeSheet;
    $("#up-yes", sheet).onclick = () => {
      closeSheet();
      if (window.Android && Android.downloadUpdate) Android.downloadUpdate(r.apkUrl);
    };
  }
};

/* ---------------- root render ---------------- */
function applyTheme() {
  document.documentElement.setAttribute("data-theme", state.settings.theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content",
      { black: "#050505", gray: "#1c1c1e", white: "#f4f4f2" }
        [state.settings.theme] || "#050505");
  }
}
function render() {
  applyTheme();
  renderTabbar();
  const app = $("#app");
  app.innerHTML = `<div class="topbar">
      <span class="logo"><span class="dot"></span>Тушь</span>
      <span class="spacer"></span>
      <button class="icon-btn" id="top-import" aria-label="Импорт">${pix("plus")}</button>
    </div><div id="screen"></div>`;
  $("#top-import", app).onclick = importManga;
  const screen = $("#screen", app);
  if (tab === "home") renderHome(screen);
  else if (tab === "catalog") renderCatalog(screen);
  else if (tab === "library") renderLibrary(screen);
  else renderMore(screen);
}
render();
if (stateCorruptBackup) {
  setTimeout(() => toast("Сохранённые данные были повреждены и сброшены. " +
    "Битый файл сохранён отдельно, библиотека подтянется из облака, " +
    "если ты в аккаунте"), 600);
}
if (supabaseConfigured() && auth) {
  if (!state.stateOwnerId) {
    state.stateOwnerId = auth.userId;
    save({ noSync: true });
  }
  syncNow(false);
}

function genCover(title) {
  return `<span class="gen-cover"><span>Тушь</span><b>${esc(title)}</b></span>`;
}
window.coverImgError = function (img) {
  const title = img.getAttribute("data-cover-title") ||
    img.getAttribute("data-title") || "";
  const div = document.createElement("span");
  div.className = "gen-cover";
  div.innerHTML = "<span>Тушь</span><b></b>";
  div.querySelector("b").textContent = title;
  img.replaceWith(div);
};

function findInSource(source, meta) {
  state.settings.source = source;
  const englishSources = ["senkuro", "comick"];
  catalog.q = typeof meta === "string" ? meta
    : (englishSources.includes(source) || source.startsWith("madara:"))
      ? (meta.altTitle || meta.title || "")
      : (meta.title || "");
  catalog.offset = 0;
  catalog.srcSort = "";
  catalog.genre = "";
  catalog.libGenre = "";
  catalog.loading = false;
  saveSettings();
  closeTopOverlay(false);
  tab = "catalog";
  window.scrollTo(0, 0);
  render();
}
