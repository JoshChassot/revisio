/* Revisio interface. Data lives in the Rust backend (SQLite); this file renders it and sends changes back. */
'use strict';
const { esc, icon, md, inlineMd, plain } = U;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const T = () => U.today();
const NBSP = ' ';
const LETTERS = 'ABCDEFGHIJKL';

/* ---------- Tauri bridge ---------- */
const TAURI = window.__TAURI__ || null;
function invoke(cmd, args) {
  if (!TAURI) return Promise.reject('no_tauri');
  return TAURI.core.invoke(cmd, args || {});
}
async function pickOpen(options) {
  const d = TAURI && TAURI.dialog;
  const res = d && d.open ? await d.open(options) : await invoke('plugin:dialog|open', { options });
  if (!res) return [];
  return (Array.isArray(res) ? res : [res]).map(p => (typeof p === 'string' ? p : p.path)).filter(Boolean);
}
async function pickSave(options) {
  const d = TAURI && TAURI.dialog;
  const res = d && d.save ? await d.save(options) : await invoke('plugin:dialog|save', { options });
  return typeof res === 'string' ? res : (res && res.path) || null;
}
function openUrl(url) {
  return invoke('plugin:opener|open_url', { url }).catch(() => copyText(url).then(() => toast(t('toast.urlCopied'))));
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
    ta.remove();
    return ok;
  }
}
/* Errors from Rust are codes like "api_error:400 detail". */
function errText(e) {
  const raw = String((e && e.message) || e || '');
  const i = raw.indexOf(':');
  const code = i > 0 ? raw.slice(0, i) : raw;
  const detail = i > 0 ? raw.slice(i + 1).trim() : '';
  const key = 'err.' + code;
  if (hasT(key)) return t(key) + (detail ? ' (' + detail + ')' : '');
  if (hasT('reason.' + code)) return reasonText(code);
  return raw || t('err.unknown');
}
const reasonText = code => (hasT('reason.' + code) ? t('reason.' + code) : code);
function issueText(s) {
  const m = String(s).match(/^dup_id:(.*)$/);
  return m ? t('issue.dupId', { id: m[1] }) : s;
}

/* ---------- local storage ---------- */
function lsGet(k, fb) { try { const v = localStorage.getItem(k); return v == null ? fb : JSON.parse(v); } catch (e) { return fb; } }
function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } }

/* ---------- state ---------- */
const DEFAULTS = { shuffleQuestions: true, shuffleOptions: true, shuffleCards: true, claudeModel: 'claude-opus-5-5' };
const S = {
  decks: new Map(), cols: new Map(), kids: new Map(), index: new Map(),
  P: { progress: {}, fav: {}, attempts: {}, sessions: {}, settings: {} },
  view: { name: 'library', params: {} }, session: null, result: null, loaded: false,
  ui: Object.assign({ sel: '', collapsed: {}, libType: 'all', libSort: 'name', tags: [], libSearch: '', mode: {}, reverse: {}, quizExam: {} }, lsGet('revisio.ui', {})),
  info: null, key: { set: false, storage: null }, desktop: null, dv: null
};
const saveUi = () => lsSet('revisio.ui', S.ui);
const refOf = (deck, item) => deck.key + '|' + item.id;
const lookup = ref => S.index.get(ref) || null;
const setting = k => (Object.prototype.hasOwnProperty.call(S.P.settings, k) ? S.P.settings[k] : DEFAULTS[k]);
function setSetting(k, v) {
  S.P.settings[k] = v;
  invoke('set_setting', { name: k, value: v }).catch(e => toast(errText(e), 'err'));
}

function applySnapshot(snap) {
  S.decks = new Map((snap.decks || []).map(d => [d.key, d]));
  S.cols = new Map((snap.collections || []).map(c => [c.id, c]));
  S.kids = new Map();
  for (const c of snap.collections || []) {
    const p = c.parent && S.cols.has(c.parent) ? c.parent : '';
    if (!S.kids.has(p)) S.kids.set(p, []);
    S.kids.get(p).push(c);
  }
  for (const list of S.kids.values()) list.sort((a, b) => (a.pos - b.pos) || U.naturalCompare(a.name, b.name));
  S.P = { progress: snap.progress || {}, fav: snap.fav || {}, attempts: snap.attempts || {}, sessions: snap.sessions || {}, settings: snap.settings || {} };
  S.index = new Map();
  for (const d of S.decks.values()) for (const it of d.items) S.index.set(refOf(d, it), { deck: d, item: it });
  if (S.ui.sel && S.ui.sel !== '_none' && !S.cols.has(S.ui.sel)) { S.ui.sel = ''; saveUi(); }
  S.loaded = true;
}
async function reload() { applySnapshot(await invoke('load_all')); }
async function refresh() { await reload(); render(); }

/* ---------- collections ---------- */
const kidsOf = id => S.kids.get(id || '') || [];
function colPath(id) {
  const out = [];
  let cur = id, guard = 0;
  while (cur && S.cols.has(cur) && guard++ < 100) { const c = S.cols.get(cur); out.unshift(c.name); cur = c.parent; }
  return out;
}
const colPathText = id => colPath(id).join(' / ');
function subtree(id) {
  const out = new Set([id]);
  const walk = p => { for (const c of kidsOf(p)) { out.add(c.id); walk(c.id); } };
  walk(id);
  return out;
}
function subtreeCount(id) {
  const ids = subtree(id);
  let n = 0;
  for (const d of S.decks.values()) if (d.collection && ids.has(d.collection)) n++;
  return n;
}
/* <option> list of the tree. exclude: ids that cannot be chosen (a collection and its descendants). */
function colOptions(selected, opts) {
  opts = opts || {};
  let h = '<option value=""' + (!selected ? ' selected' : '') + '>' + esc(opts.noneLabel || t('col.noneOption')) + '</option>';
  const walk = (p, depth) => {
    for (const c of kidsOf(p)) {
      if (opts.exclude && opts.exclude.has(c.id)) continue;
      h += '<option value="' + esc(c.id) + '"' + (selected === c.id ? ' selected' : '') + '>' + ' '.repeat(depth) + esc(c.name) + '</option>';
      walk(c.id, depth + 1);
    }
  };
  walk('', 0);
  return h;
}
const currentCol = () => (S.ui.sel && S.ui.sel !== '_none' && S.cols.has(S.ui.sel) ? S.ui.sel : null);

/* ---------- progress ---------- */
const rec = ref => S.P.progress[ref] || null;
const isFav = ref => !!S.P.fav[ref];
function record(ref, ok) {
  const r = U.nextRecord(rec(ref), ok, T());
  S.P.progress[ref] = r;
  invoke('set_progress', { itemRef: ref, data: r }).catch(e => toast(errText(e), 'err'));
  return r;
}
function restoreRecord(ref, prev) {
  if (prev) S.P.progress[ref] = prev; else delete S.P.progress[ref];
  invoke('set_progress', { itemRef: ref, data: prev || null }).catch(() => {});
}
function toggleFav(ref) {
  const on = !isFav(ref);
  if (on) S.P.fav[ref] = Date.now(); else delete S.P.fav[ref];
  invoke('set_fav', { itemRef: ref, on }).catch(e => toast(errText(e), 'err'));
  return on;
}
function deckStats(d) {
  const s = { total: d.items.length, seen: 0, weak: 0, known: 0, fav: 0, unseen: 0, attempts: [], best: null };
  for (const it of d.items) {
    const ref = refOf(d, it);
    const r = rec(ref);
    if (r && r.n) { s.seen++; if (U.isWeak(r)) s.weak++; else s.known++; }
    if (isFav(ref)) s.fav++;
  }
  s.unseen = s.total - s.seen;
  if (d.type === 'quiz') {
    s.attempts = S.P.attempts[d.key] || [];
    const pct = a => (a.n ? a.sc / a.n : 0);
    const full = s.attempts.filter(a => a.mode === 'all' || a.mode === 'exam');
    s.best = full.length ? full.reduce((b, a) => (pct(a) > pct(b) ? a : b)) : null;
  }
  return s;
}
const MODES = ['all', 'weak', 'unseen', 'fav'];
function modeTest(d, mode) {
  if (mode === 'weak') return it => U.isWeak(rec(refOf(d, it)));
  if (mode === 'unseen') return it => !(rec(refOf(d, it)) || {}).n;
  if (mode === 'fav') return it => isFav(refOf(d, it));
  return () => true;
}
/* A filter that no longer matches anything falls back to everything. */
function deckMode(d) {
  const m = S.ui.mode[d.key] || 'all';
  return m !== 'all' && !d.items.some(modeTest(d, m)) ? 'all' : m;
}

/* ---------- formatting ---------- */
const locale = () => (LANG === 'fr' ? 'fr-CH' : 'en-GB');
function fmtDay(s, opts) { try { return new Intl.DateTimeFormat(locale(), opts || { day: 'numeric', month: 'short' }).format(U.parseYmd(s)); } catch (e) { return s; } }
function fmtDate(ms) { try { return new Intl.DateTimeFormat(locale(), { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(ms)); } catch (e) { return ''; } }
function fmtDur(ms) {
  const s = Math.round((ms || 0) / 1000);
  if (s < 60) return s + NBSP + 's';
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return m + NBSP + 'min' + (r ? ' ' + r + NBSP + 's' : '');
  return Math.floor(m / 60) + NBSP + 'h ' + (m % 60) + NBSP + 'min';
}
const pct = (a, b) => (b ? Math.round(a / b * 100) : 0);

/* ---------- layers: sheets and alerts ---------- */
const topLayer = () => { const ls = $$('#layers .layer'); return ls[ls.length - 1] || null; };
function openLayer(html, opts) {
  opts = opts || {};
  const layer = document.createElement('div');
  layer.className = 'layer';
  layer.innerHTML = '<div class="scrim" data-act="layer-close"></div><div class="panel' + (opts.alert ? ' alert' : '') + (opts.wide ? ' wide' : '') + '" role="' + (opts.alert ? 'alertdialog' : 'dialog') + '" aria-modal="true"' + (opts.label ? ' aria-label="' + esc(opts.label) + '"' : '') + '>' + html + '</div>';
  layer._onClose = opts.onClose;
  layer._prevFocus = document.activeElement;
  $('#layers').appendChild(layer);
  const f = layer.querySelector('[autofocus]') || layer.querySelector('.panel input:not([type=checkbox]), .panel textarea') || layer.querySelector('.panel button');
  if (f) f.focus({ preventScroll: true });
  return layer;
}
function closeLayer(layer) {
  layer = layer || topLayer();
  if (!layer) return;
  layer.remove();
  if (layer === S.editorLayer) { S.editorLayer = null; ED = null; }
  if (layer._onClose) layer._onClose();
  const pf = layer._prevFocus;
  if (pf && document.contains(pf) && pf.focus) pf.focus({ preventScroll: true });
}
function closeAllLayers() { while (topLayer()) closeLayer(); }
function trapFocus(layer, e) {
  const els = $$('button:not(:disabled), input, textarea, select, [tabindex]:not([tabindex="-1"])', layer.querySelector('.panel'));
  if (!els.length) return;
  const first = els[0], last = els[els.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}
function confirmDialog(o) {
  return new Promise(res => {
    const layer = openLayer(
      '<h3>' + esc(o.title) + '</h3>' + (o.message ? '<p>' + esc(o.message) + '</p>' : '') +
      '<div class="btn-row"><button class="btn gray" data-act="dlg" data-v="0">' + esc(o.cancel || t('btn.cancel')) + '</button>' +
      '<button class="btn filled' + (o.danger ? ' danger' : '') + '" data-act="dlg" data-v="1">' + esc(o.ok || t('btn.confirm')) + '</button></div>',
      { alert: true, onClose: () => res(layer._val === true) });
  });
}
let toastTimer = null;
function toast(msg, type) {
  const el = $('#toast');
  el.className = 'toast show' + (type === 'err' ? ' err' : '');
  el.innerHTML = (type === 'err' ? icon('alert', 'sm') : icon('check', 'sm')) + '<span>' + esc(msg) + '</span>';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), type === 'err' ? 7000 : 3200);
}
const announce = msg => { const l = $('#live'); l.textContent = ''; setTimeout(() => { l.textContent = msg; }, 30); };

/* ---------- routing ---------- */
const NAV = [
  { id: 'library', key: 'nav.library', icon: 'library' },
  { id: 'favorites', key: 'nav.favorites', icon: 'star' },
  { id: 'instructions', key: 'nav.instructions', icon: 'book' },
  { id: 'settings', key: 'nav.settings', icon: 'sliders' }
];
const ROOTS = NAV.map(n => n.id);
const SESSION_VIEWS = ['study', 'quiz', 'result'];
function hashFor(name, params) { return '#/' + name + (params && params.key ? '/' + encodeURIComponent(params.key) : ''); }
function routeFromHash() {
  const raw = (location.hash || '').replace(/^#\/?/, '');
  const i = raw.indexOf('/');
  const name = i < 0 ? raw : raw.slice(0, i);
  const arg = i < 0 ? '' : decodeURIComponent(raw.slice(i + 1));
  if (name === 'deck' && arg) return { name: 'deck', params: { key: arg } };
  if (ROOTS.concat(SESSION_VIEWS).includes(name)) return { name, params: {} };
  return { name: 'library', params: {} };
}
function go(name, params) {
  params = params || {};
  const h = hashFor(name, params);
  if (location.hash !== h) { S.navDepth = (S.navDepth || 0) + 1; location.hash = h; }
  else { S.view = { name, params }; render(); runAfterRoute(); }
}
/* Something to do once the next page is shown (e.g. open the editor on a new deck). */
function runAfterRoute() { if (S.afterRoute) { const f = S.afterRoute; S.afterRoute = null; f(); } }
function onRoute() {
  const r = routeFromHash();
  if (r.name === 'study' && !(S.session && S.session.kind === 'flash')) r.name = 'library';
  if (r.name === 'quiz' && !(S.session && S.session.kind === 'quiz')) r.name = 'library';
  if (r.name === 'result' && !S.result) r.name = 'library';
  if (S.session && r.name !== 'study' && r.name !== 'quiz') leaveSession();
  if (r.name !== 'result') S.result = null;
  const prev = S.view ? S.view.name : null;
  if (prev === 'library') S.libScrollY = window.scrollY;
  S.prevRoute = prev;
  if (r.name === 'deck' && !SESSION_VIEWS.includes(prev) && prev !== 'deck') S.deckFrom = prev;
  if (r.name === 'deck' && r.params.key) invoke('touch_deck', { key: r.params.key }).then(() => { const d = S.decks.get(r.params.key); if (d) d.opened = Date.now(); }).catch(() => {});
  S.view = r;
  closeAllLayers();
  render();
  if (r.name === 'library' && prev === 'deck' && S.libScrollY != null) window.scrollTo(0, S.libScrollY);
  else window.scrollTo(0, 0);
  runAfterRoute();
}
function deckBackTarget() { return ROOTS.includes(S.deckFrom) ? S.deckFrom : 'library'; }
function deckBack() {
  const to = deckBackTarget();
  if (S.prevRoute === to && S.navDepth > 0) { S.navDepth--; history.back(); } else go(to);
}
function selectCollection(id) {
  S.ui.sel = id || '';
  S.ui.libSearch = '';
  saveUi();
  if (S.view.name !== 'library') go('library'); else { render(); window.scrollTo(0, 0); }
}

/* ---------- shell ---------- */
function renderNav() {
  const cur = S.view.name === 'deck' ? deckBackTarget() : S.view.name;
  $('#sideNav').innerHTML = NAV.map(n =>
    '<button class="side-item" data-act="nav" data-v="' + n.id + '"' + (cur === n.id ? ' aria-current="page"' : '') + '>' + icon(n.icon) + '<span>' + esc(t(n.key)) + '</span>' +
    (n.id === 'favorites' && Object.keys(S.P.fav).length ? '<span class="count">' + Object.keys(S.P.fav).filter(r => lookup(r)).length + '</span>' : '') + '</button>').join('');
  $('#tabbar').innerHTML = NAV.map(n =>
    '<button class="tab" data-act="nav" data-v="' + n.id + '"' + (cur === n.id ? ' aria-current="page"' : '') + '>' + icon(n.icon) + '<span>' + esc(t(n.key)) + '</span></button>').join('');
  $('#brandLogo').innerHTML = icon('cards');
  $('#sideIndex').innerHTML = treeHtml();
  $('#sideFoot').innerHTML = S.loaded ? '<div class="status-line" style="margin:0">' + icon('cards', 'xs') + '<span>' + esc(tn('n.decks', S.decks.size)) + '</span></div>' : '';
}
function treeHtml() {
  if (!S.loaded) return '';
  const onLib = S.view.name === 'library' || (S.view.name === 'deck' && deckBackTarget() === 'library');
  const cur = onLib ? S.ui.sel : null;
  const row = (id, lead, name, n, depth) =>
    '<div class="tree-row" role="button" tabindex="0" data-act="sel-col" data-id="' + esc(id) + '" style="--d:' + depth + '"' + (cur === id ? ' aria-current="true"' : '') + '>' +
    lead + '<span class="tree-name">' + esc(name) + '</span><span class="tree-n">' + n + '</span></div>';
  let h = '<div class="side-sec"><span>' + esc(t('side.collections')) + '</span><button class="iconbtn" data-act="new-col" title="' + esc(t('col.new')) + '" aria-label="' + esc(t('col.new')) + '">' + icon('folderPlus') + '</button></div>';
  h += row('', '<span class="lead">' + icon('stack') + '</span>', t('lib.all'), S.decks.size, 0);
  const none = [...S.decks.values()].filter(d => !d.collection).length;
  if (none && S.cols.size) h += row('_none', '<span class="lead">' + icon('inbox') + '</span>', t('lib.none'), none, 0);
  const walk = (p, depth) => {
    for (const c of kidsOf(p)) {
      const has = kidsOf(c.id).length > 0;
      const open = !S.ui.collapsed[c.id];
      const lead = has
        ? '<button class="tree-tog" data-act="tog-col" data-id="' + esc(c.id) + '" aria-expanded="' + open + '" aria-label="' + esc(open ? t('col.collapse') : t('col.expand')) + '">' + icon('down') + '</button>'
        : '<span class="lead">' + icon('folder') + '</span>';
      h += row(c.id, lead, c.name, subtreeCount(c.id), depth);
      if (has && open) walk(c.id, depth + 1);
    }
  };
  walk('', 0);
  return '<nav aria-label="' + esc(t('side.collections')) + '">' + h + '</nav>';
}
function render() {
  document.body.classList.toggle('focus', SESSION_VIEWS.includes(S.view.name));
  renderNav();
  const fn = VIEWS[S.view.name] || VIEWS.library;
  $('#main').innerHTML = fn(S.view.params || {});
  if (SESSION_VIEWS.includes(S.view.name)) $('#main').focus({ preventScroll: true });
  syncTimer();
}
function head(title, sub, actions, back) {
  return '<div class="topbar">' + (back || '') + '<div class="tb-trail">' + (actions || '') + '</div></div>' +
    '<header class="head"><h1>' + esc(title) + (sub ? '<span class="sub">' + sub + '</span>' : '') + '</h1></header>';
}
const tile = (label, value) => '<div class="tile"><div class="tl">' + esc(label) + '</div><div class="tv">' + value + '</div></div>';
function switchRow(label, sub, ch, on, extra) {
  return '<label class="row"><span class="main-txt"><span class="t1">' + esc(label) + '</span>' + (sub ? '<span class="t2">' + esc(sub) + '</span>' : '') + '</span><span class="switch"><input type="checkbox" data-ch="' + ch + '"' + (extra || '') + (on ? ' checked' : '') + ' aria-label="' + esc(label) + '"><i></i></span></label>';
}
const VIEWS = {};

/* ---------- library ---------- */
function allTags() {
  const m = new Map();
  for (const d of S.decks.values()) for (const tg of d.tags || []) { const k = tg.toLowerCase(); if (!m.has(k)) m.set(k, tg); }
  return [...m.values()].sort(U.naturalCompare);
}
function sortDecks(list) {
  const by = S.ui.libSort;
  return list.sort((a, b) => by === 'opened' ? (b.opened - a.opened) || U.naturalCompare(a.title, b.title)
    : by === 'updated' ? (b.updated - a.updated) || U.naturalCompare(a.title, b.title)
      : U.naturalCompare(a.title, b.title));
}
function libDecks() {
  let list = [...S.decks.values()];
  const sel = S.ui.sel;
  if (sel === '_none') list = list.filter(d => !d.collection);
  else if (sel) list = list.filter(d => d.collection === sel);
  return list;
}
function filterDecks(list) {
  if (S.ui.libType !== 'all') list = list.filter(d => d.type === S.ui.libType);
  const tags = (S.ui.tags || []).map(x => x.toLowerCase());
  if (tags.length) list = list.filter(d => tags.every(tg => (d.tags || []).some(x => x.toLowerCase() === tg)));
  return sortDecks(list);
}
function deckRow(d, showWhere) {
  const s = deckStats(d);
  const isFc = d.type === 'flashcards';
  const where = showWhere && d.collection ? colPathText(d.collection) : '';
  const sub = [tn(isFc ? 'n.cards' : 'n.questions', s.total), where || d.subject].filter(Boolean).join(' · ');
  const tags = (d.tags || []).length ? ' <span class="tags-inline">' + d.tags.slice(0, 4).map(tg => '<span class="pill indigo">' + esc(tg) + '</span>').join('') + '</span>' : '';
  let pill = '';
  if (s.weak) pill = '<span class="pill red">' + esc(tn('pill.weak', s.weak)) + '</span>';
  else if (!s.seen && s.total) pill = '<span class="pill blue">' + esc(t('pill.new')) + '</span>';
  else if (s.total && s.known === s.total) pill = '<span class="pill green">' + icon('check', 'xs') + esc(t('pill.done')) + '</span>';
  return '<button class="row ind" data-act="open-deck" data-key="' + esc(d.key) + '"><span class="badge-ic ' + (isFc ? 'tint-blue' : 'tint-indigo') + '">' + icon(isFc ? 'cards' : 'quiz') + '</span>' +
    '<span class="main-txt"><span class="t1">' + esc(d.title) + '</span><span class="t2">' + esc(sub) + tags + '</span></span>' +
    '<span class="trail">' + pill + icon('chev', 'chev') + '</span></button>';
}
function libActions(col) {
  return '<button class="btn tinted sm" data-act="import" title="' + esc(t('lib.importTip')) + '">' + icon('upload', 'xs') + esc(t('btn.import')) + '</button>' +
    '<button class="btn tinted sm" data-act="generate" title="' + esc(t('gen.title')) + '">' + icon('sparkle', 'xs') + 'Claude</button>' +
    '<button class="btn filled sm" data-act="new-deck" title="' + esc(t('deck.newTip')) + '">' + icon('plus', 'xs') + esc(t('btn.new')) + '</button>' +
    (col ? '<button class="iconbtn" data-act="col-menu" data-id="' + esc(col.id) + '" aria-label="' + esc(t('col.menu')) + '" title="' + esc(t('col.menu')) + '">' + icon('more') + '</button>' : '');
}
VIEWS.library = () => {
  if (!S.loaded) return head(t('nav.library'), '') + '<div class="empty"><div class="spinner" style="margin:0 auto"></div></div>';
  const sel = S.ui.sel;
  const col = currentCol() ? S.cols.get(currentCol()) : null;
  const title = col ? col.name : sel === '_none' ? t('lib.none') : t('lib.all');
  const back = col ? '<button class="navback" data-act="sel-col" data-id="' + esc(col.parent || '') + '">' + icon('back') + esc(col.parent && S.cols.has(col.parent) ? S.cols.get(col.parent).name : t('lib.all')) + '</button>' : '';
  const sub = col ? esc(colPath(col.parent).concat([]).join(' / ')) : '';
  let html = head(title, sub, libActions(col), back);
  if (!S.decks.size && !S.cols.size) return html + welcomeCard();
  html += '<div class="col-pick"><select class="field" data-ch="col-pick" aria-label="' + esc(t('side.collections')) + '"><option value=""' + (!sel ? ' selected' : '') + '>' + esc(t('lib.all')) + '</option>' +
    '<option value="_none"' + (sel === '_none' ? ' selected' : '') + '>' + esc(t('lib.none')) + '</option>' + colOptions(col ? col.id : '__', { noneLabel: '—' }).replace(/^<option value=""[^>]*>[^<]*<\/option>/, '') + '</select>' +
    '<button class="iconbtn" data-act="new-col" aria-label="' + esc(t('col.new')) + '">' + icon('folderPlus') + '</button></div>';
  html += '<div class="search">' + icon('search') + '<input id="libSearch" class="field" type="search" placeholder="' + esc(t('lib.search')) + '" value="' + esc(S.ui.libSearch || '') + '" data-in="libSearch" aria-label="' + esc(t('lib.search')) + '"></div>';
  html += '<div id="libResults">' + libResults() + '</div>';
  return html;
};
function libToolbar(base) {
  const n = { all: base.length, flashcards: base.filter(d => d.type === 'flashcards').length, quiz: base.filter(d => d.type === 'quiz').length };
  const ty = S.ui.libType;
  let h = '<div class="lib-tools"><div class="seg lib-type" role="group" aria-label="' + esc(t('lib.type')) + '">' +
    [['all', t('lib.typeAll')], ['flashcards', t('lib.typeCards')], ['quiz', t('lib.typeQuiz')]].map(([v, l]) =>
      '<button data-act="lib-type" data-v="' + v + '" aria-pressed="' + (ty === v) + '">' + esc(l) + ' <span class="seg-n">' + n[v] + '</span></button>').join('') + '</div>' +
    '<select class="field lib-sort" data-ch="lib-sort" aria-label="' + esc(t('lib.sort')) + '">' +
    [['name', t('lib.sortName')], ['opened', t('lib.sortOpened')], ['updated', t('lib.sortUpdated')]].map(([v, l]) => '<option value="' + v + '"' + (S.ui.libSort === v ? ' selected' : '') + '>' + esc(l) + '</option>').join('') + '</select></div>';
  const tags = allTags();
  if (tags.length) {
    const on = new Set((S.ui.tags || []).map(x => x.toLowerCase()));
    h += '<div class="tagrow" role="group" aria-label="' + esc(t('lib.tags')) + '">' + tags.map(tg =>
      '<button class="tag" data-act="lib-tag" data-v="' + esc(tg) + '" aria-pressed="' + on.has(tg.toLowerCase()) + '">' + icon('tag', 'xs') + esc(tg) + '</button>').join('') +
      (on.size ? '<button class="btn plain sm" data-act="lib-tags-clear">' + esc(t('lib.clearTags')) + '</button>' : '') + '</div>';
  }
  return h;
}
function libResults() {
  const q = U.normText(S.ui.libSearch || '');
  if (q) {
    const match = s => U.normText(s).includes(q);
    const hits = [];
    for (const d of S.decks.values()) {
      for (const it of d.items) {
        const txt = d.type === 'flashcards' ? [it.front, it.back] : [it.question].concat(it.options || [], [it.explanation || '']);
        if (txt.some(match)) hits.push({ d, it });
        if (hits.length >= 80) break;
      }
      if (hits.length >= 80) break;
    }
    const decks = sortDecks([...S.decks.values()].filter(d => match(d.title) || match(d.subject) || (d.tags || []).some(match) || match(colPathText(d.collection))));
    const cols = [...S.cols.values()].filter(c => match(c.name));
    let h = '';
    if (cols.length) h += '<h2 class="sec-title">' + esc(t('side.collections')) + '</h2><div class="group">' + cols.map(colRow).join('') + '</div>';
    if (decks.length) h += '<h2 class="sec-title">' + esc(t('lib.decks')) + '<span class="aside">' + decks.length + '</span></h2><div class="group">' + decks.map(d => deckRow(d, true)).join('') + '</div>';
    if (hits.length) {
      h += '<h2 class="sec-title">' + esc(t('lib.content')) + '<span class="aside">' + (hits.length >= 80 ? '80+' : hits.length) + '</span></h2><div class="group">' + hits.map(({ d, it }) =>
        '<button class="row" data-act="edit-item" data-key="' + esc(d.key) + '" data-id="' + esc(it.id) + '"><span class="main-txt"><span class="t1 clamp2">' + esc(plain(d.type === 'flashcards' ? it.front : it.question)) + '</span><span class="t2">' + esc(d.title) + '</span></span><span class="trail">' + icon('pencil', 'sm') + '</span></button>').join('') + '</div>';
    }
    return h || '<div class="empty">' + icon('search', 'lg') + '<h3>' + esc(t('lib.noResult')) + '</h3><p>' + esc(t('lib.noResultText')) + '</p></div>';
  }
  const base = libDecks();
  const decks = filterDecks(base);
  const col = currentCol() ? S.cols.get(currentCol()) : null;
  let h = base.length ? libToolbar(base) : '';
  if (col && kidsOf(col.id).length) {
    h += '<h2 class="sec-title">' + esc(t('col.subs')) + '</h2><div class="group">' + kidsOf(col.id).map(colRow).join('') + '</div>';
  }
  const filtering = S.ui.libType !== 'all' || (S.ui.tags || []).length;
  if (!S.ui.sel && !filtering && S.decks.size > 6) {
    const recent = [...S.decks.values()].filter(d => d.opened > 0).sort((a, b) => b.opened - a.opened).slice(0, 4);
    if (recent.length) h += '<h2 class="sec-title">' + esc(t('lib.recent')) + '</h2><div class="group">' + recent.map(d => deckRow(d, true)).join('') + '</div>';
  }
  if (decks.length) {
    h += '<h2 class="sec-title">' + esc(t('lib.decks')) + '<span class="aside">' + decks.length + '</span></h2><div class="group">' + decks.map(d => deckRow(d, !S.ui.sel)).join('') + '</div>';
  } else if (base.length) {
    h += '<div class="empty">' + icon('search', 'lg') + '<h3>' + esc(t('lib.noMatch')) + '</h3><p>' + esc(t('lib.noMatchText')) + '</p></div>';
  } else if (col && kidsOf(col.id).length) {
    h += '<p class="foot-note">' + esc(t('lib.noDirect')) + '</p>';
  } else {
    h += '<section class="card empty" style="margin-top:16px">' + icon('folder', 'lg') + '<h3>' + esc(t('lib.emptyCol')) + '</h3><p>' + esc(t('lib.emptyColText')) + '</p>' +
      '<div class="btn-row" style="justify-content:center"><button class="btn tinted" data-act="import">' + icon('upload', 'sm') + esc(t('btn.import')) + '</button><button class="btn tinted" data-act="new-deck">' + icon('plus', 'sm') + esc(t('deck.new')) + '</button></div></section>';
  }
  return h;
}
function colRow(c) {
  const n = subtreeCount(c.id);
  const path = colPath(c.parent);
  return '<button class="row ind" data-act="sel-col" data-id="' + esc(c.id) + '"><span class="badge-ic tint-gray">' + icon('folder') + '</span><span class="main-txt"><span class="t1">' + esc(c.name) + '</span><span class="t2">' + esc([tn('n.decks', n), path.join(' / ')].filter(Boolean).join(' · ')) + '</span></span><span class="trail">' + icon('chev', 'chev') + '</span></button>';
}
function welcomeCard() {
  return '<section class="card welcome"><div class="logo-big">' + icon('cards') + '</div><h3>' + esc(t('welcome.title')) + '</h3><p>' + esc(t('welcome.text')) + '</p>' +
    '<div class="btn-row"><button class="btn filled" data-act="import">' + icon('upload', 'sm') + esc(t('btn.import')) + '</button>' +
    '<button class="btn tinted" data-act="generate">' + icon('sparkle', 'sm') + esc(t('welcome.claude')) + '</button>' +
    '<button class="btn gray" data-act="new-deck">' + icon('plus', 'sm') + esc(t('deck.new')) + '</button></div>' +
    '<p style="margin:18px auto 0;font-size:.875rem">' + esc(t('welcome.drop')) + ' <button class="btn plain sm" data-act="nav" data-v="instructions">' + esc(t('welcome.format')) + '</button></p></section>';
}

/* ---------- deck page ---------- */
VIEWS.deck = ({ key }) => {
  const d = S.decks.get(key);
  const to = deckBackTarget();
  const backLabel = to === 'library' ? (currentCol() ? S.cols.get(currentCol()).name : t('nav.library')) : t(NAV.find(n => n.id === to).key);
  const back = '<button class="navback" data-act="back">' + icon('back') + esc(backLabel) + '</button>';
  if (!d) return head(t('deck.notFound'), '', '', back) + '<div class="empty">' + icon('alert', 'lg') + '<p>' + esc(t('deck.notFoundText')) + '</p></div>';
  const where = [d.collection ? colPathText(d.collection) : '', d.subject].filter(Boolean).map(esc).join(' · ');
  const actions = '<button class="iconbtn" data-act="edit-meta" data-key="' + esc(d.key) + '" aria-label="' + esc(t('deck.edit')) + '" title="' + esc(t('deck.edit')) + '">' + icon('pencil') + '</button>' +
    '<button class="iconbtn" data-act="export-deck" data-key="' + esc(d.key) + '" aria-label="' + esc(t('deck.export')) + '" title="' + esc(t('deck.export')) + '">' + icon('download') + '</button>' +
    '<button class="iconbtn" data-act="deck-menu" data-key="' + esc(d.key) + '" aria-label="' + esc(t('deck.more')) + '" title="' + esc(t('deck.more')) + '">' + icon('more') + '</button>';
  let html = head(d.title, where, actions, back);
  if ((d.tags || []).length) html += '<div class="deck-tags">' + d.tags.map(tg => '<span class="tag static">' + icon('tag', 'xs') + esc(tg) + '</span>').join('') + '</div>';
  html += d.type === 'flashcards' ? flashBody(d) : quizBody(d);
  html += itemsSection(d);
  html += '<div class="meta-box"><div>' + esc(t(d.type === 'flashcards' ? 'deck.typeCards' : 'deck.typeQuiz')) + ' · ' + esc(t('deck.created', { d: fmtDate(d.created) })) + ' · ' + esc(t('deck.updated', { d: fmtDate(d.updated) })) + '</div><div class="path" style="margin-top:6px">id ' + esc(d.key) + '</div></div>';
  return html;
};
function modeSeg(d, s, actName) {
  const mode = deckMode(d);
  const cnt = { all: s.total, weak: s.weak, unseen: s.unseen, fav: s.fav };
  return '<div class="seg quiz-seg" role="group" aria-label="' + esc(t('mode.label')) + '">' + MODES.map(v =>
    '<button data-act="' + actName + '" data-key="' + esc(d.key) + '" data-v="' + v + '" aria-pressed="' + (mode === v) + '"' + (cnt[v] ? '' : ' disabled') + '>' + esc(t('mode.' + v)) + ' <span class="seg-n">' + cnt[v] + '</span></button>').join('') + '</div>';
}
function flashBody(d) {
  const s = deckStats(d);
  const mode = deckMode(d);
  const n = mode === 'all' ? s.total : d.items.filter(modeTest(d, mode)).length;
  let html = '<div class="tiles" style="margin-top:6px">' + tile(t('tile.cards'), s.total) +
    '<div class="tile"><div class="tl"><span class="dot mature"></span>' + esc(t('tile.known')) + '</div><div class="tv">' + s.known + '</div></div>' +
    '<div class="tile"><div class="tl"><span class="dot learning"></span>' + esc(t('tile.weak')) + '</div><div class="tv">' + s.weak + '</div></div>' +
    '<div class="tile"><div class="tl"><span class="dot" style="background:var(--fill2)"></span>' + esc(t('tile.unseen')) + '</div><div class="tv">' + s.unseen + '</div></div></div>';
  html += '<div class="label">' + esc(t('mode.cardsLabel')) + '</div>' + modeSeg(d, s, 'deck-mode');
  html += '<div class="group" style="margin-top:12px">' +
    '<label class="row"><span class="badge-ic tint-gray">' + icon('swap') + '</span><span class="main-txt"><span class="t1">' + esc(t('flash.reverse')) + '</span><span class="t2">' + esc(t('flash.reverseSub')) + '</span></span><span class="switch"><input type="checkbox" data-ch="toggle-reverse" data-key="' + esc(d.key) + '"' + (S.ui.reverse[d.key] ? ' checked' : '') + ' aria-label="' + esc(t('flash.reverse')) + '"><i></i></span></label>' +
    '<label class="row"><span class="badge-ic tint-gray">' + icon('shuffle') + '</span><span class="main-txt"><span class="t1">' + esc(t('flash.shuffle')) + '</span></span><span class="switch"><input type="checkbox" data-ch="set-shuffleC"' + (setting('shuffleCards') ? ' checked' : '') + ' aria-label="' + esc(t('flash.shuffle')) + '"><i></i></span></label></div>';
  html += '<div class="btn-row" style="margin-top:14px"><button class="btn filled lg" data-act="study-deck" data-key="' + esc(d.key) + '"' + (n ? '' : ' disabled') + '>' + icon('play', 'fill') + esc(t('flash.start', { n: tn('n.cards', n) })) + '</button></div>';
  return html;
}
const MODE_LABEL = m => (hasT('attempt.' + m) ? t('attempt.' + m) : m);
function quizBody(d) {
  const s = deckStats(d);
  const mode = deckMode(d);
  const exam = !!S.ui.quizExam[d.key];
  const sess = S.P.sessions[d.key];
  const n = mode === 'all' ? s.total : d.items.filter(modeTest(d, mode)).length;
  let html = '<div class="tiles" style="margin-top:6px">' + tile(t('tile.questions'), s.total) + tile(t('tile.seen'), s.seen) + tile(t('tile.weakQ'), s.weak) +
    tile(t('tile.best'), s.best ? pct(s.best.sc, s.best.n) + '<small>%</small>' : '–') + '</div>';
  if (sess && !sess.done && Array.isArray(sess.refs)) {
    const answered = Object.keys(sess.answers || {}).length;
    html += '<div class="banner info" style="margin-top:14px">' + icon('clock') + '<div class="txt"><b>' + esc(t('quiz.paused')) + '</b>' + esc(t('quiz.pausedSub', { a: answered, n: sess.refs.length })) + (sess.exam ? ' · ' + esc(t('quiz.examMode')) : '') + '</div><button class="btn filled sm" data-act="quiz-resume" data-key="' + esc(d.key) + '">' + esc(t('btn.resume')) + '</button></div>';
  }
  html += '<div class="label">' + esc(t('mode.questionsLabel')) + '</div>' + modeSeg(d, s, 'deck-mode');
  html += '<div class="group" style="margin-top:12px"><label class="row"><span class="badge-ic tint-gray">' + icon('timer') + '</span><span class="main-txt"><span class="t1">' + esc(t('quiz.examMode')) + '</span><span class="t2">' + esc(t('quiz.examSub')) + '</span></span><span class="switch"><input type="checkbox" data-ch="toggle-exam" data-key="' + esc(d.key) + '"' + (exam ? ' checked' : '') + ' aria-label="' + esc(t('quiz.examMode')) + '"><i></i></span></label></div>';
  html += '<div class="btn-row" style="margin-top:14px"><button class="btn filled lg" data-act="quiz-start" data-key="' + esc(d.key) + '"' + (n ? '' : ' disabled') + '>' + icon('play', 'fill') + esc((sess && !sess.done ? t('quiz.newQuiz') : t('quiz.start')) + ' · ' + tn('n.questions', n)) + '</button></div>';
  if (s.attempts.length) {
    const last = s.attempts.slice(-5).reverse();
    html += '<div class="sec-cap">' + esc(t('quiz.attempts')) + '</div><div class="group">' + last.map(a => {
      const p = pct(a.sc, a.n);
      return '<div class="row"><span class="ring" style="--p:' + p + ';--c:' + (p >= 80 ? 'var(--green-fill)' : p >= 50 ? 'var(--orange-fill)' : 'var(--red-fill)') + '"><span>' + p + '</span></span>' +
        '<span class="main-txt"><span class="t1">' + a.sc + ' / ' + a.n + '</span><span class="t2">' + esc(fmtDay(a.d, { weekday: 'short', day: 'numeric', month: 'short' })) + ' · ' + esc(MODE_LABEL(a.mode)) + (a.ms ? ' · ' + esc(fmtDur(a.ms)) : '') + '</span></span></div>';
    }).join('') + '</div>';
  }
  return html;
}
function itemsSection(d) {
  const isFc = d.type === 'flashcards';
  const mode = deckMode(d);
  const shown = mode === 'all' ? d.items.length : d.items.filter(modeTest(d, mode)).length;
  let html = '<h2 class="sec-title">' + esc(t(isFc ? 'items.cards' : 'items.questions')) + (mode !== 'all' ? ' · ' + esc(t('mode.' + mode)) : '') + '<span class="aside">' + (mode === 'all' ? shown : t('items.of', { a: shown, b: d.items.length })) + '</span>' +
    '<button class="btn tinted sm" data-act="add-item" data-key="' + esc(d.key) + '">' + icon('plus', 'xs') + esc(t('btn.add')) + '</button></h2>';
  if (shown > 8) html += '<div class="search">' + icon('search') + '<input class="field" type="search" placeholder="' + esc(t('items.filter')) + '" data-in="deckSearch" data-key="' + esc(d.key) + '" aria-label="' + esc(t('items.filter')) + '"></div>';
  html += '<div class="group" id="deckItems">' + itemRows(d, '') + '</div>';
  return html;
}
function itemRows(d, q) {
  q = U.normText(q);
  const isFc = d.type === 'flashcards';
  const keep = modeTest(d, deckMode(d));
  const rows = d.items.filter(keep).filter(it => !q || U.normText(isFc ? it.front + ' ' + it.back : it.question + ' ' + (it.options || []).join(' ')).includes(q)).map(it => {
    const ref = refOf(d, it);
    const r = rec(ref);
    const lead = r && r.n
      ? (String(r.res).slice(-1) === '1' ? '<span style="color:var(--green)">' + icon('check', 'sm') + '</span>' : '<span style="color:var(--red)">' + icon('x', 'sm') + '</span>')
      : '<span class="dot" style="background:var(--fill2);margin:0 4px"></span>';
    let sub;
    if (isFc) sub = plain(it.back);
    else {
      sub = it.kind === 'truefalse' ? t('kind.tfShort') : it.kind === 'multi' ? t('kind.multiShort', { n: it.options.length }) : t('kind.singleShort', { n: it.options.length });
    }
    if (r && r.n) sub += ' · ' + t('items.score', { ok: r.ok, n: r.n });
    return '<button class="row" data-act="edit-item" data-key="' + esc(d.key) + '" data-id="' + esc(it.id) + '">' + lead +
      '<span class="main-txt"><span class="t1 clamp2">' + esc(plain(isFc ? it.front : it.question)) + '</span><span class="t2 clamp2">' + esc(sub) + '</span></span>' +
      '<span class="trail">' + (isFav(ref) ? '<span style="color:var(--star)">' + icon('star', 'fill sm') + '</span>' : '') + icon('chev', 'chev') + '</span></button>';
  });
  return rows.join('') || '<div class="row"><span class="main-txt t2">' + esc(d.items.length ? t('items.noneMatch') : t('items.none')) + '</span></div>';
}

/* ---------- favorites ---------- */
VIEWS.favorites = () => {
  let html = head(t('nav.favorites'), '');
  const cards = [], qs = [];
  for (const ref of Object.keys(S.P.fav)) {
    const hit = lookup(ref);
    if (hit) (hit.deck.type === 'flashcards' ? cards : qs).push(hit);
  }
  if (!cards.length && !qs.length) return html + '<div class="empty">' + icon('star', 'lg') + '<h3>' + esc(t('fav.none')) + '</h3><p>' + esc(t('fav.noneText')) + '</p></div>';
  const section = (list, label, act, btn) => {
    if (!list.length) return '';
    const byDeck = new Map();
    list.forEach(h => { if (!byDeck.has(h.deck.key)) byDeck.set(h.deck.key, []); byDeck.get(h.deck.key).push(h); });
    let s = '<h2 class="sec-title">' + esc(label) + '<span class="aside"><button class="btn filled sm" data-act="' + act + '">' + icon('play', 'fill xs') + esc(btn) + '</button></span></h2>';
    for (const [, hs] of byDeck) {
      s += '<div class="sec-cap">' + esc(hs[0].deck.title) + '</div><div class="group">' + hs.map(({ deck, item }) =>
        '<div class="row"><button class="row-main" data-act="edit-item" data-key="' + esc(deck.key) + '" data-id="' + esc(item.id) + '"><span class="t1 clamp2">' + esc(plain(deck.type === 'flashcards' ? item.front : item.question)) + '</span><span class="t2 clamp2">' + esc(plain(deck.type === 'flashcards' ? item.back : (item.explanation || ''))) + '</span></button>' +
        '<button class="iconbtn on" data-act="unfav" data-ref="' + esc(refOf(deck, item)) + '" aria-label="' + esc(t('fav.remove')) + '">' + icon('star', 'fill') + '</button></div>').join('') + '</div>';
    }
    return s;
  };
  html += section(cards, t('fav.cards', { n: cards.length }), 'fav-study', t('fav.study'));
  html += section(qs, t('fav.questions', { n: qs.length }), 'quiz-fav', t('fav.quiz'));
  return html;
};

/* ---------- instructions ---------- */
function codeBlock(text, id) {
  return '<div class="code"><pre id="' + id + '">' + esc(text) + '</pre><button class="btn gray sm copy" data-act="copy-pre" data-id="' + id + '">' + icon('copy', 'xs') + esc(t('btn.copy')) + '</button></div>';
}
VIEWS.instructions = () => {
  const ex = EXAMPLES[LANG] || EXAMPLES.en;
  let html = head(t('nav.instructions'), esc(t('ins.sub')));
  html += '<div class="card ai-card">' + '<span class="badge-ic tint-indigo" style="width:44px;height:44px;border-radius:12px">' + icon('sparkle') + '</span><div class="txt"><b>' + esc(t('ins.aiTitle')) + '</b>' + esc(t('ins.aiText')) + '</div><button class="btn filled" data-act="copy-ai-prompt">' + icon('copy', 'sm') + esc(t('ins.aiBtn')) + '</button></div>';
  html += '<h2 class="sec-title">' + esc(t('ins.shortTitle')) + '</h2><div class="prose"><ul>' + t('ins.shortList').split('\n').map(l => '<li>' + inlineMd(l) + '</li>').join('') + '</ul></div>';
  html += '<h2 class="sec-title">' + esc(t('ins.structTitle')) + '</h2><table class="spec"><thead><tr><th>' + esc(t('ins.field')) + '</th><th>' + esc(t('ins.value')) + '</th></tr></thead><tbody>' +
    t('ins.structRows').split('\n').map(l => { const [k, v] = l.split('|'); return '<tr><td>' + esc(k) + '</td><td>' + inlineMd(v) + '</td></tr>'; }).join('') + '</tbody></table>';
  html += '<h2 class="sec-title">' + esc(t('ins.cardsTitle')) + '</h2><div class="prose"><p>' + inlineMd(t('ins.cardsText')) + '</p></div>' + codeBlock(ex.cards, 'exCards');
  html += '<h2 class="sec-title">' + esc(t('ins.quizTitle')) + '</h2><div class="prose"><ul>' + t('ins.quizList').split('\n').map(l => '<li>' + inlineMd(l) + '</li>').join('') + '</ul></div>' + codeBlock(ex.quiz, 'exQuiz');
  html += '<h2 class="sec-title">' + esc(t('ins.mdTitle')) + '</h2><div class="prose"><p>' + inlineMd(t('ins.mdText')) + '</p></div>';
  html += '<h2 class="sec-title">' + esc(t('ins.claudeTitle')) + '</h2><div class="prose"><ul>' + t('ins.claudeList').split('\n').map(l => '<li>' + inlineMd(l) + '</li>').join('') + '</ul></div>' +
    '<div class="btn-row" style="margin-top:4px"><button class="btn tinted" data-act="generate">' + icon('sparkle', 'sm') + esc(t('gen.title')) + '</button><button class="btn gray" data-act="goto-claude-settings">' + icon('sliders', 'sm') + esc(t('ins.claudeSettings')) + '</button></div>';
  html += '<h2 class="sec-title">' + esc(t('ins.keysTitle')) + '</h2><table class="spec keys"><tbody>' + t('ins.keys').split('\n').map(l => { const [k, v] = l.split('|'); return '<tr><td>' + k.split(' ').map(x => x === '·' || x === '…' ? esc(x) : '<kbd>' + esc(x) + '</kbd>').join(' ') + '</td><td>' + esc(v) + '</td></tr>'; }).join('') + '</tbody></table>';
  return html;
};

/* ---------- settings ---------- */
const MODEL_OPTS = [['claude-opus-5-5', 'model.opus'], ['claude-sonnet-5-5', 'model.sonnet'], ['claude-haiku-5-5', 'model.haiku']];
VIEWS.settings = () => {
  let html = head(t('nav.settings'), '');
  html += '<div class="sec-cap">' + esc(t('set.general')) + '</div><div class="group">' +
    '<div class="row"><span class="main-txt"><span class="t1">' + esc(t('set.lang')) + '</span></span><div class="seg" style="width:220px">' + [['fr', 'Français'], ['en', 'English']].map(([k, l]) => '<button data-act="set-lang" data-v="' + k + '" aria-pressed="' + (LANG === k) + '">' + l + '</button>').join('') + '</div></div>' +
    '<div class="row"><span class="main-txt"><span class="t1">' + esc(t('set.theme')) + '</span></span><div class="seg" style="width:240px">' + [['auto', t('set.themeAuto')], ['light', t('set.themeLight')], ['dark', t('set.themeDark')]].map(([k, l]) => '<button data-act="set-theme" data-v="' + k + '" aria-pressed="' + (lsGet('revisio.theme', 'auto') === k) + '">' + esc(l) + '</button>').join('') + '</div></div></div>';

  html += '<div class="sec-cap">' + esc(t('set.study')) + '</div><div class="group">' +
    switchRow(t('flash.shuffle'), '', 'set-shuffleC', setting('shuffleCards')) +
    switchRow(t('set.shuffleQ'), '', 'set-shuffleQ', setting('shuffleQuestions')) +
    switchRow(t('set.shuffleO'), t('set.shuffleOSub'), 'set-shuffleO', setting('shuffleOptions')) + '</div>';

  const k = S.key;
  html += '<div class="sec-cap" id="claude-api">' + esc(t('set.claude')) + '</div><div class="group">' +
    '<div class="row"><span class="badge-ic tint-indigo">' + icon('key') + '</span><span class="main-txt"><span class="t1">' + esc(t('set.apiKey')) + '</span><span class="t2">' + esc(k.set ? t(k.storage === 'keychain' ? 'set.keyKeychain' : 'set.keyLocal') : t('set.keyNone')) + '</span></span>' +
    '<div class="inline-actions">' + (k.set ? '<button class="btn plain sm danger" data-act="clear-key">' + esc(t('btn.remove')) + '</button>' : '') + '<button class="btn tinted sm" data-act="key-sheet">' + esc(k.set ? t('btn.replace') : t('btn.addKey')) + '</button></div></div>' +
    '<div class="row"><span class="main-txt"><span class="t1">' + esc(t('set.model')) + '</span><span class="t2">' + esc(t('set.modelSub')) + '</span></span><select class="field" data-ch="set-model" aria-label="' + esc(t('set.model')) + '">' +
    MODEL_OPTS.map(([v, l]) => '<option value="' + v + '"' + (setting('claudeModel') === v ? ' selected' : '') + '>' + esc(t(l)) + '</option>').join('') + '</select></div></div>' +
    '<p class="foot-note">' + inlineMd(t('set.claudeNote')) + ' <button class="btn plain sm" data-act="open-url" data-url="https://console.anthropic.com/settings/keys">console.anthropic.com</button></p>';

  const ds = S.desktop || {};
  let dsStatus, dsBtn = '';
  if (!S.desktop) dsStatus = t('desk.checking');
  else if (!ds.found) { dsStatus = t('desk.notFound'); dsBtn = '<button class="btn plain sm" data-act="open-url" data-url="https://claude.ai/download">' + esc(t('desk.download')) + '</button>'; }
  else if (ds.installed && ds.current) { dsStatus = '<span class="status-ok">' + icon('check', 'xs') + esc(t('desk.connected')) + '</span>'; dsBtn = '<button class="btn plain sm danger" data-act="desk-remove">' + esc(t('btn.remove')) + '</button>'; }
  else if (ds.installed) { dsStatus = '<span class="status-warn">' + esc(t('desk.otherCopy')) + '</span>'; dsBtn = '<button class="btn tinted sm" data-act="desk-install">' + esc(t('desk.update')) + '</button>'; }
  else { dsStatus = esc(t('desk.notConnected')); dsBtn = '<button class="btn filled sm" data-act="desk-install">' + esc(t('desk.connect')) + '</button>'; }
  html += '<div class="sec-cap" id="claude-desktop">' + esc(t('desk.title')) + '</div><div class="group">' +
    '<div class="row"><span class="badge-ic tint-indigo">' + icon('plug') + '</span><span class="main-txt"><span class="t1">' + esc(t('desk.row')) + '</span><span class="t2">' + (S.desktop ? (ds.found && ds.installed && ds.current ? dsStatus : (ds.found ? dsStatus : esc(dsStatus))) : esc(dsStatus)) + '</span></span><div class="inline-actions">' + dsBtn + '</div></div>' +
    '<button class="row" data-act="desk-snippet"><span class="badge-ic tint-gray">' + icon('copy') + '</span><span class="main-txt"><span class="t1">' + esc(t('desk.snippet')) + '</span><span class="t2">' + esc(t('desk.snippetSub')) + '</span></span></button></div>' +
    '<p class="foot-note">' + inlineMd(t('desk.howto')) + (ds.path ? '<br><span class="path">' + esc(ds.path) + '</span>' : '') + '</p>';

  html += '<div class="sec-cap">' + esc(t('set.data')) + '</div><div class="group">' +
    '<button class="row" data-act="export-all"><span class="badge-ic tint-gray">' + icon('download') + '</span><span class="main-txt"><span class="t1">' + esc(t('set.exportAll')) + '</span><span class="t2">' + esc(t('set.exportAllSub')) + '</span></span></button>' +
    '<button class="row" data-act="export-backup"><span class="badge-ic tint-gray">' + icon('stack') + '</span><span class="main-txt"><span class="t1">' + esc(t('set.backup')) + '</span><span class="t2">' + esc(t('set.backupSub')) + '</span></span></button>' +
    '<button class="row" data-act="import-backup"><span class="badge-ic tint-gray">' + icon('upload') + '</span><span class="main-txt"><span class="t1">' + esc(t('set.restore')) + '</span><span class="t2">' + esc(t('set.restoreSub')) + '</span></span></button>' +
    '<button class="row" data-act="open-data"><span class="badge-ic tint-gray">' + icon('folder') + '</span><span class="main-txt"><span class="t1">' + esc(t('set.openData')) + '</span><span class="t2">' + esc(t('set.openDataSub')) + '</span></span></button></div>' +
    (S.info ? '<p class="foot-note"><span class="path">' + esc(S.info.dbPath) + '</span></p>' : '');

  html += '<div class="sec-cap">' + esc(t('set.danger')) + '</div><div class="group"><button class="row" data-act="reset-all"><span class="main-txt"><span class="t1 danger-txt">' + esc(t('set.resetAll')) + '</span><span class="t2">' + esc(t('set.resetAllSub')) + '</span></span></button></div>';
  html += '<p class="foot-note">Revisio ' + esc((S.info && S.info.version) || '') + ' · ' + esc(t('set.about')) + '</p>';
  return html;
};

/* ---------- editor (cards and questions) ---------- */
let ED = null;
function openEditor(deckKey, itemId, opts) {
  const deck = S.decks.get(deckKey);
  if (!deck) return;
  const it = itemId ? deck.items.find(i => i.id === itemId) : null;
  if (itemId && !it) { toast(t('err.item_not_found'), 'err'); return; }
  ED = {
    deckKey, id: itemId || null, isNew: !it, type: deck.type, onSaved: opts && opts.onSaved, orig: it ? JSON.parse(JSON.stringify(it)) : {},
    front: it ? it.front : '', back: it ? it.back : '',
    question: it ? it.question : '', kind: it ? it.kind : 'single',
    options: it && it.options ? it.options.slice() : ['', '', '', ''],
    answer: it ? (Array.isArray(it.answer) ? it.answer.slice() : it.answer) : 0,
    explanation: (it && it.explanation) || '', source: (it && it.source) || ''
  };
  if (ED.kind === 'truefalse' && typeof ED.answer !== 'boolean') ED.answer = true;
  ED.memo = { [ED.kind]: { answer: Array.isArray(ED.answer) ? ED.answer.slice() : ED.answer } };
  const title = t((ED.isNew ? 'ed.new' : 'ed.edit') + (deck.type === 'flashcards' ? 'Card' : 'Question'));
  S.editorLayer = openLayer(
    '<div class="panel-head"><button class="btn plain" data-act="layer-close">' + esc(t('btn.cancel')) + '</button><h2>' + esc(title) + '</h2>' +
    '<button class="btn plain" style="font-weight:600" data-act="ed-save">' + esc(t('btn.save')) + '</button></div>' +
    '<div id="edBody">' + editorBody(deck) + '</div>', { label: title });
}
function editorBody(deck) {
  let h = '';
  if (ED.type === 'flashcards') {
    h += '<label class="label" for="edFront">' + esc(t('ed.front')) + '</label><textarea id="edFront" class="field" rows="3" data-in="ed" data-f="front" autofocus>' + esc(ED.front) + '</textarea>';
    h += '<label class="label" for="edBack">' + esc(t('ed.back')) + '</label><textarea id="edBack" class="field" rows="6" data-in="ed" data-f="back">' + esc(ED.back) + '</textarea>';
  } else {
    h += '<label class="label" for="edQ">' + esc(t('ed.question')) + '</label><textarea id="edQ" class="field" rows="3" data-in="ed" data-f="question" autofocus>' + esc(ED.question) + '</textarea>';
    h += '<div class="label">' + esc(t('ed.type')) + '</div><div class="seg" role="group" aria-label="' + esc(t('ed.type')) + '">' +
      [['single', t('kind.single')], ['multi', t('kind.multi')], ['truefalse', t('kind.tf')]].map(([k, l]) => '<button data-act="ed-kind" data-v="' + k + '" aria-pressed="' + (ED.kind === k) + '">' + esc(l) + '</button>').join('') + '</div>';
    h += '<div id="edOpts">' + optsEditor() + '</div>';
    h += '<label class="label" for="edExp">' + esc(t('ed.explanation')) + '</label><textarea id="edExp" class="field" rows="3" data-in="ed" data-f="explanation" placeholder="' + esc(t('ed.explanationPh')) + '">' + esc(ED.explanation) + '</textarea>';
    h += '<label class="label" for="edSrc">' + esc(t('ed.source')) + '</label><input id="edSrc" class="field" data-in="ed" data-f="source" placeholder="' + esc(t('ed.sourcePh')) + '" value="' + esc(ED.source) + '">';
  }
  h += '<p class="help">' + inlineMd(t('ed.mdHelp')) + '</p>';
  h += '<p class="help" id="edErr" role="alert" style="color:var(--red);font-weight:600"></p>';
  if (!ED.isNew) {
    const ref = deck.key + '|' + ED.id;
    const r = rec(ref);
    const info = r && r.n ? t(ED.type === 'flashcards' ? 'ed.statsCard' : 'ed.statsQ', { n: r.n, ok: r.ok }) : t(ED.type === 'flashcards' ? 'ed.neverCard' : 'ed.neverQ');
    const fav = isFav(ref);
    h += '<div class="meta-box"><div>' + esc(info) + '</div><div class="btn-row" style="margin-top:12px">' +
      '<button class="btn gray sm" data-act="ed-fav" aria-pressed="' + fav + '">' + icon('star', fav ? 'fill xs' : 'xs') + esc(fav ? t('ed.fav') : t('ed.addFav')) + '</button>' +
      '<button class="btn gray sm" data-act="ed-reset">' + icon('refresh', 'xs') + esc(t('ed.reset')) + '</button>' +
      '<button class="btn gray sm danger" data-act="ed-delete">' + icon('trash', 'xs') + esc(t('btn.delete')) + '</button></div>' +
      '<div class="path" style="margin-top:10px">' + esc(deck.title) + ' · id ' + esc(ED.id) + '</div></div>';
  }
  return h;
}
function optsEditor() {
  if (ED.kind === 'truefalse') {
    return '<div class="label">' + esc(t('ed.correct')) + '</div><div class="seg" role="group"><button data-act="ed-tf" data-v="1" aria-pressed="' + (ED.answer === true) + '">' + esc(t('quiz.true')) + '</button><button data-act="ed-tf" data-v="0" aria-pressed="' + (ED.answer === false) + '">' + esc(t('quiz.false')) + '</button></div>';
  }
  const multi = ED.kind === 'multi';
  const isRight = i => (multi ? (Array.isArray(ED.answer) && ED.answer.includes(i)) : ED.answer === i);
  return '<div class="label">' + esc(t(multi ? 'ed.optionsMulti' : 'ed.optionsSingle')) + '</div>' +
    ED.options.map((o, i) => '<div class="opt-edit"><button class="mark-btn" data-act="ed-mark" data-i="' + i + '" aria-pressed="' + isRight(i) + '" aria-label="' + esc(t('ed.markCorrect', { l: LETTERS[i] })) + '">' + icon('check', 'sm') + '</button>' +
      '<input class="field" data-in="ed" data-f="opt" data-i="' + i + '" value="' + esc(o) + '" placeholder="' + esc(t('ed.option', { l: LETTERS[i] })) + '">' +
      '<button class="iconbtn" data-act="ed-opt-del" data-i="' + i + '" aria-label="' + esc(t('ed.delOption', { l: LETTERS[i] })) + '"' + (ED.options.length <= 2 ? ' disabled' : '') + '>' + icon('trash', 'sm') + '</button></div>').join('') +
    (ED.options.length < 8 ? '<button class="btn plain sm" data-act="ed-opt-add">' + icon('plus', 'xs') + esc(t('ed.addOption')) + '</button>' : '');
}
function edRefreshOpts() { const el = $('#edOpts'); if (el) el.innerHTML = optsEditor(); }
function edError(msg) { const el = $('#edErr'); if (el) el.textContent = msg; }
function edFields() {
  if (ED.type === 'flashcards') return { front: ED.front.trim(), back: ED.back.trim() };
  const f = { kind: ED.kind, question: ED.question.trim(), explanation: ED.explanation.trim(), source: ED.source.trim() };
  if (ED.kind === 'truefalse') { f.answer = !!ED.answer; return f; }
  const keep = [], map = {};
  ED.options.forEach((o, i) => { if (o.trim()) { map[i] = keep.length; keep.push(o.trim()); } });
  f.options = keep;
  if (ED.kind === 'multi') f.answer = (Array.isArray(ED.answer) ? ED.answer : []).filter(i => i in map).map(i => map[i]).sort((a, b) => a - b);
  else f.answer = ED.answer in map ? map[ED.answer] : null;
  return f;
}
async function edSave() {
  if (!ED) return;
  const deck = S.decks.get(ED.deckKey);
  if (!deck) return;
  const fields = edFields();
  const item = Object.assign({}, ED.orig, fields);
  if (ED.type === 'quiz' && ED.kind === 'truefalse') delete item.options;
  if (!item.explanation) delete item.explanation;
  if (!item.source) delete item.source;
  if (ED.id) item.id = ED.id; else delete item.id;
  const ed = ED;
  try {
    const saved = await invoke('save_item', { key: deck.key, item });
    closeLayer(S.editorLayer);
    await reload();
    toast(t(ed.isNew ? 'toast.added' : 'toast.saved'));
    if (ed.onSaved) ed.onSaved(saved.id);
    render();
  } catch (e) {
    edError(errText(e) + '.');
  }
}
async function edDelete() {
  const ed = ED;
  const deck = S.decks.get(ed.deckKey);
  const ok = await confirmDialog({ title: t(deck.type === 'flashcards' ? 'ed.delCardQ' : 'ed.delQuestionQ'), message: t('ed.delText'), ok: t('btn.delete'), danger: true });
  if (!ok) return;
  try {
    await invoke('delete_item', { key: deck.key, id: ed.id });
    closeLayer(S.editorLayer);
    if (S.session) dropFromSession(deck.key + '|' + ed.id);
    await reload();
    toast(t('toast.deleted'));
    render();
  } catch (e) { edError(errText(e)); }
}

/* ---------- deck sheets: new, edit, menu ---------- */
function tagsInput(value, id) {
  const tags = allTags();
  return '<input id="' + id + '" class="field" value="' + esc(value) + '" placeholder="' + esc(t('deck.tagsPh')) + '">' +
    (tags.length ? '<div class="tagrow">' + tags.slice(0, 24).map(tg => '<button class="tag" data-act="tag-add" data-for="' + id + '" data-v="' + esc(tg) + '">+ ' + esc(tg) + '</button>').join('') + '</div>' : '');
}
const parseTags = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);
function openNewDeck(type) {
  const col = currentCol();
  S.newDeckType = type || 'flashcards';
  S.metaLayer = openLayer('<div class="panel-head"><button class="btn plain" data-act="layer-close">' + esc(t('btn.cancel')) + '</button><h2>' + esc(t('deck.new')) + '</h2><button class="btn plain" style="font-weight:600" data-act="new-deck-save">' + esc(t('btn.create')) + '</button></div>' +
    '<div class="label">' + esc(t('deck.type')) + '</div><div class="seg" role="group" id="ndType">' + [['flashcards', t('lib.typeCards')], ['quiz', t('lib.typeQuiz')]].map(([v, l]) => '<button data-act="nd-type" data-v="' + v + '" aria-pressed="' + (S.newDeckType === v) + '">' + esc(l) + '</button>').join('') + '</div>' +
    '<label class="label" for="mTitle">' + esc(t('deck.title')) + '</label><input id="mTitle" class="field" autofocus>' +
    '<label class="label" for="mSub">' + esc(t('deck.subject')) + '</label><input id="mSub" class="field" placeholder="' + esc(t('deck.subjectPh')) + '">' +
    '<label class="label" for="mCol">' + esc(t('deck.collection')) + '</label><select id="mCol" class="field">' + colOptions(col) + '</select>' +
    '<label class="label" for="mTags">' + esc(t('deck.tags')) + '</label>' + tagsInput('', 'mTags') +
    '<p class="help" id="mErr" style="color:var(--red)"></p>', { label: t('deck.new') });
}
function openMetaEditor(key) {
  const d = S.decks.get(key);
  if (!d) return;
  S.metaLayer = openLayer('<div class="panel-head"><button class="btn plain" data-act="layer-close">' + esc(t('btn.cancel')) + '</button><h2>' + esc(t('deck.edit')) + '</h2><button class="btn plain" style="font-weight:600" data-act="meta-save" data-key="' + esc(d.key) + '">' + esc(t('btn.save')) + '</button></div>' +
    '<label class="label" for="mTitle">' + esc(t('deck.title')) + '</label><input id="mTitle" class="field" value="' + esc(d.title) + '" autofocus>' +
    '<label class="label" for="mSub">' + esc(t('deck.subject')) + '</label><input id="mSub" class="field" value="' + esc(d.subject) + '" placeholder="' + esc(t('deck.subjectPh')) + '">' +
    '<label class="label" for="mCol">' + esc(t('deck.collection')) + '</label><select id="mCol" class="field">' + colOptions(d.collection) + '</select>' +
    '<label class="label" for="mTags">' + esc(t('deck.tags')) + '</label>' + tagsInput((d.tags || []).join(', '), 'mTags') +
    '<p class="help" id="mErr" style="color:var(--red)"></p>', { label: t('deck.edit') });
}
function openDeckMenu(key) {
  const d = S.decks.get(key);
  if (!d) return;
  const row = (act, ic, label, sub, danger) => '<button class="row" data-act="' + act + '" data-key="' + esc(d.key) + '"><span class="badge-ic ' + (danger ? 'tint-red' : 'tint-gray') + '">' + icon(ic) + '</span><span class="main-txt"><span class="t1' + (danger ? ' danger-txt' : '') + '">' + esc(label) + '</span>' + (sub ? '<span class="t2">' + esc(sub) + '</span>' : '') + '</span></button>';
  openLayer('<div class="panel-head"><button class="btn plain" data-act="layer-close">' + esc(t('btn.close')) + '</button><h2>' + esc(d.title) + '</h2><span style="min-width:84px"></span></div>' +
    '<div class="group">' + row('edit-meta', 'pencil', t('deck.edit'), t('deck.editSub')) + row('move-deck', 'move', t('deck.move'), d.collection ? colPathText(d.collection) : t('col.noneOption')) +
    row('dup-deck', 'copy', t('deck.duplicate'), '') + row('export-deck', 'download', t('deck.export'), t('deck.exportSub')) + row('copy-deck-json', 'doc', t('deck.copyJson'), t('deck.copyJsonSub')) + '</div>' +
    '<div class="group" style="margin-top:14px">' + row('reset-deck', 'refresh', t('deck.resetProgress'), t('deck.resetProgressSub')) + row('delete-deck', 'trash', t('deck.delete'), t('deck.deleteSub'), true) + '</div>', { label: d.title });
}
function openMoveDeck(key) {
  const d = S.decks.get(key);
  openLayer('<div class="panel-head"><button class="btn plain" data-act="layer-close">' + esc(t('btn.cancel')) + '</button><h2>' + esc(t('deck.move')) + '</h2><button class="btn plain" style="font-weight:600" data-act="move-deck-save" data-key="' + esc(key) + '">' + esc(t('btn.move')) + '</button></div>' +
    '<label class="label" for="mvCol">' + esc(t('deck.collection')) + '</label><select id="mvCol" class="field" autofocus>' + colOptions(d.collection) + '</select>', { label: t('deck.move') });
}

/* ---------- collection sheets ---------- */
function openNewCollection(parent) {
  openLayer('<div class="panel-head"><button class="btn plain" data-act="layer-close">' + esc(t('btn.cancel')) + '</button><h2>' + esc(t('col.new')) + '</h2><button class="btn plain" style="font-weight:600" data-act="col-create">' + esc(t('btn.create')) + '</button></div>' +
    '<label class="label" for="cName">' + esc(t('col.name')) + '</label><input id="cName" class="field" autofocus placeholder="' + esc(t('col.namePh')) + '">' +
    '<label class="label" for="cParent">' + esc(t('col.parent')) + '</label><select id="cParent" class="field">' + colOptions(parent || null, { noneLabel: t('col.root') }) + '</select>' +
    '<p class="help">' + esc(t('col.help')) + '</p><p class="help" id="cErr" style="color:var(--red)"></p>', { label: t('col.new') });
}
function openColMenu(id) {
  const c = S.cols.get(id);
  if (!c) return;
  const ex = subtree(id);
  const row = (act, ic, label, sub, danger) => '<button class="row" data-act="' + act + '" data-id="' + esc(id) + '"><span class="badge-ic ' + (danger ? 'tint-red' : 'tint-gray') + '">' + icon(ic) + '</span><span class="main-txt"><span class="t1' + (danger ? ' danger-txt' : '') + '">' + esc(label) + '</span>' + (sub ? '<span class="t2">' + esc(sub) + '</span>' : '') + '</span></button>';
  openLayer('<div class="panel-head"><button class="btn plain" data-act="layer-close">' + esc(t('btn.cancel')) + '</button><h2>' + esc(t('col.title')) + '</h2><button class="btn plain" style="font-weight:600" data-act="col-save" data-id="' + esc(id) + '">' + esc(t('btn.save')) + '</button></div>' +
    '<label class="label" for="cName">' + esc(t('col.name')) + '</label><input id="cName" class="field" value="' + esc(c.name) + '" autofocus>' +
    '<label class="label" for="cParent">' + esc(t('col.parent')) + '</label><select id="cParent" class="field">' + colOptions(c.parent || null, { noneLabel: t('col.root'), exclude: ex }) + '</select>' +
    '<p class="help" id="cErr" style="color:var(--red)"></p>' +
    '<div class="group" style="margin-top:14px">' + row('col-sub', 'folderPlus', t('col.newSub'), '') + row('col-up', 'up', t('col.up'), '') + row('col-down', 'down', t('col.down'), '') +
    row('col-export', 'download', t('col.export'), t('col.exportSub')) + '</div>' +
    '<div class="group" style="margin-top:14px">' + row('col-delete', 'trash', t('col.delete'), t('col.deleteSub'), true) + '</div>', { label: t('col.title') });
}

/* ---------- import ---------- */
let IMP = null;
async function pickImport() {
  const paths = await pickOpen({ multiple: true, title: t('imp.pick'), filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (paths.length) await importPaths(paths);
}
async function importPaths(paths) {
  try {
    const previews = await invoke('parse_files', { paths });
    openImportSheet(previews, 'files');
  } catch (e) { toast(errText(e), 'err'); }
}
function openImportSheet(previews, source) {
  closeAllLayers();
  IMP = {
    source, collection: currentCol(), tags: '',
    rows: previews.map((p, i) => ({ i, p, mode: p.error ? 'skip' : p.conflict ? 'replace' : 'new', title: p.title }))
  };
  S.impLayer = openLayer('<div id="impBody">' + impBody() + '</div>', { label: t('imp.title'), wide: true, onClose: () => { IMP = null; } });
}
function impBody() {
  const n = IMP.rows.filter(r => r.mode !== 'skip').length;
  let h = '<div class="panel-head"><button class="btn plain" data-act="layer-close">' + esc(t('btn.cancel')) + '</button><h2>' + esc(t(IMP.source === 'claude' ? 'imp.titleClaude' : 'imp.title')) + '</h2><span style="min-width:84px"></span></div>';
  h += '<div class="group">' + IMP.rows.map(r => {
    const p = r.p;
    if (p.error) {
      return '<div class="imp off"><div class="imp-top"><span class="badge-ic tint-red">' + icon('alert') + '</span><span class="main-txt"><span class="t1">' + esc(p.name) + '</span></span></div><div class="imp-meta err">' + esc(errText(p.error)) + '</div></div>';
    }
    const isFc = p.kind === 'flashcards';
    const ctrl = p.conflict
      ? '<div class="seg" role="group" aria-label="' + esc(t('imp.conflictLabel')) + '">' + [['replace', t('imp.replace')], ['copy', t('imp.copy')], ['skip', t('imp.skip')]].map(([v, l]) => '<button data-act="imp-mode" data-i="' + r.i + '" data-v="' + v + '" aria-pressed="' + (r.mode === v) + '">' + esc(l) + '</button>').join('') + '</div>'
      : '<span class="switch"><input type="checkbox" data-ch="imp-inc" data-i="' + r.i + '"' + (r.mode !== 'skip' ? ' checked' : '') + ' aria-label="' + esc(t('imp.include')) + '"><i></i></span>';
    let meta = esc(tn(isFc ? 'n.cards' : 'n.questions', p.count)) + (IMP.source === 'files' ? ' · ' + esc(p.name) : '') + (p.subject ? ' · ' + esc(p.subject) : '');
    if (p.src && p.src !== 'v2') meta += ' · ' + esc(t('imp.legacy'));
    if (p.conflict) meta += '<br>' + esc(t('imp.conflict', { title: p.conflict }));
    let more = '';
    if (p.invalid.length) {
      more += '<details><summary>' + esc(tn('imp.invalid', p.invalid.length)) + '</summary><ul>' + p.invalid.slice(0, 30).map(x => '<li>' + esc(t('imp.entry', { n: x.index + 1 })) + ' : ' + esc(reasonText(x.code)) + '</li>').join('') + '</ul></details>';
    }
    if (p.issues.length) more += '<div class="imp-meta">' + p.issues.map(issueText).map(esc).join('<br>') + '</div>';
    if (IMP.source === 'claude' && p.deck) {
      more += '<details><summary>' + esc(t('imp.preview')) + '</summary><ul>' + p.deck.items.slice(0, 8).map(it => '<li>' + esc(plain(isFc ? it.front : it.question)) + (isFc ? ' → <i>' + esc(plain(it.back)) + '</i>' : '') + '</li>').join('') + (p.deck.items.length > 8 ? '<li>…</li>' : '') + '</ul></details>';
    }
    return '<div class="imp' + (r.mode === 'skip' ? ' off' : '') + '"><div class="imp-top"><span class="badge-ic ' + (isFc ? 'tint-blue' : 'tint-indigo') + '">' + icon(isFc ? 'cards' : 'quiz') + '</span>' +
      '<input class="field" data-in="imp-title" data-i="' + r.i + '" value="' + esc(r.title) + '" aria-label="' + esc(t('deck.title')) + '">' + ctrl + '</div><div class="imp-meta">' + meta + '</div>' + more + '</div>';
  }).join('') + '</div>';
  h += '<div class="panel-foot"><label class="label" for="impCol" style="margin-top:0">' + esc(t('imp.into')) + '</label><select id="impCol" class="field" data-ch="imp-col">' + colOptions(IMP.collection) + '</select>' +
    '<label class="label" for="impTags">' + esc(t('imp.tags')) + '</label><input id="impTags" class="field" data-in="imp-tags" value="' + esc(IMP.tags) + '" placeholder="' + esc(t('deck.tagsPh')) + '">' +
    (IMP.rows.some(r => r.p.conflict) ? '<p class="help">' + esc(t('imp.replaceHelp')) + '</p>' : '') +
    '<div class="btn-row"><button class="btn gray" data-act="layer-close">' + esc(t('btn.cancel')) + '</button><button class="btn filled" data-act="imp-commit"' + (n ? '' : ' disabled') + '>' + icon('download', 'sm') + esc(tn('imp.commit', n)) + '</button></div></div>';
  return h;
}
function impRefresh() {
  const box = $('#impBody');
  if (!box) return;
  const y = box.closest('.panel').scrollTop;
  box.innerHTML = impBody();
  box.closest('.panel').scrollTop = y;
}
async function impCommit() {
  if (!IMP) return;
  const rows = IMP.rows.filter(r => r.mode !== 'skip' && r.p.deck);
  try {
    const keys = await invoke('import_decks', { decks: rows.map(r => ({ deck: r.p.deck, mode: r.mode, title: r.title })), collection: IMP.collection || null, tags: parseTags(IMP.tags) });
    const col = IMP.collection;
    closeAllLayers();
    await reload();
    toast(tn('toast.imported', keys.length));
    if (keys.length === 1) go('deck', { key: keys[0] });
    else { if (col) S.ui.sel = col; saveUi(); if (S.view.name !== 'library') go('library'); else render(); }
  } catch (e) { toast(errText(e), 'err'); }
}

/* ---------- Claude: generation, key, desktop connector ---------- */
let GEN = null;
const DOC_EXT = ['pdf', 'txt', 'md', 'markdown'];
function openGenerate(path) {
  if (!S.key.set) { openClaudeHelp(path); return; }
  closeAllLayers();
  GEN = { path: path || null, kinds: 'both', count: 'auto', lang: 'auto', split: true, instructions: '', running: false, phase: '', chars: 0, error: '' };
  S.genLayer = openLayer('<div id="genBody">' + genBody() + '</div>', { label: t('gen.title'), onClose: () => { if (GEN && GEN.running) invoke('claude_cancel').catch(() => {}); GEN = null; } });
}
function genBody() {
  const g = GEN;
  const name = g.path ? g.path.split(/[\\/]/).pop() : '';
  const seg = (field, opts) => '<div class="seg" role="group">' + opts.map(([v, l]) => '<button data-act="gen-opt" data-f="' + field + '" data-v="' + v + '" aria-pressed="' + (String(g[field]) === v) + '"' + (g.running ? ' disabled' : '') + '>' + esc(l) + '</button>').join('') + '</div>';
  const model = MODEL_OPTS.find(m => m[0] === setting('claudeModel')) || MODEL_OPTS[0];
  let h = '<div class="panel-head"><button class="btn plain" data-act="layer-close">' + esc(t('btn.cancel')) + '</button><h2>' + esc(t('gen.title')) + '</h2><button class="btn plain" style="font-weight:600" data-act="gen-run"' + (g.path && !g.running ? '' : ' disabled') + '>' + esc(t('gen.run')) + '</button></div>';
  h += '<div class="group">' + (g.path
    ? '<div class="gen-file"><span class="badge-ic tint-red">' + icon('doc') + '</span><span class="main-txt"><span class="t1">' + esc(name) + '</span><span class="t2 path">' + esc(g.path) + '</span></span><button class="btn plain sm" data-act="gen-pick"' + (g.running ? ' disabled' : '') + '>' + esc(t('btn.change')) + '</button></div>'
    : '<button class="row" data-act="gen-pick"><span class="badge-ic tint-blue">' + icon('upload') + '</span><span class="main-txt"><span class="t1">' + esc(t('gen.pick')) + '</span><span class="t2">' + esc(t('gen.pickSub')) + '</span></span>' + icon('chev', 'chev') + '</button>') + '</div>';
  h += '<div class="label">' + esc(t('gen.kinds')) + '</div>' + seg('kinds', [['flashcards', t('lib.typeCards')], ['quiz', t('lib.typeQuiz')], ['both', t('gen.both')]]);
  h += '<div class="label">' + esc(t('gen.count')) + '</div>' + seg('count', [['auto', t('gen.auto')], ['10', '10'], ['20', '20'], ['30', '30'], ['50', '50']]);
  h += '<div class="label">' + esc(t('gen.lang')) + '</div>' + seg('lang', [['auto', t('gen.langAuto')], ['fr', 'Français'], ['en', 'English']]);
  h += '<div class="group" style="margin-top:14px">' + switchRow(t('gen.split'), t('gen.splitSub'), 'gen-split', g.split, g.running ? ' disabled' : '') + '</div>';
  h += '<label class="label" for="genInstr">' + esc(t('gen.instructions')) + '</label><textarea id="genInstr" class="field" rows="3" data-in="gen-instr" placeholder="' + esc(t('gen.instructionsPh')) + '"' + (g.running ? ' disabled' : '') + '>' + esc(g.instructions) + '</textarea>';
  h += '<p class="help">' + esc(t('gen.note', { model: t(model[1]) })) + '</p>';
  if (g.running) h += '<div class="card gen-run" id="genRun" style="margin-top:14px">' + genRunInner() + '</div>';
  if (g.error) h += '<div class="err-box" role="alert">' + esc(g.error) + '</div>';
  return h;
}
function genRunInner() {
  const g = GEN;
  const phase = g.phase === 'writing' ? t('gen.phaseWriting', { n: g.chars.toLocaleString(locale()) }) : t('gen.phase.' + (g.phase || 'upload'));
  return '<div class="spinner"></div><div class="txt"><b>' + esc(t('gen.running')) + '</b>' + esc(phase) + '</div><button class="btn gray sm" data-act="gen-cancel">' + esc(t('btn.stop')) + '</button>';
}
function genRefresh() { const b = $('#genBody'); if (b) b.innerHTML = genBody(); }
async function genRun() {
  const g = GEN;
  if (!g || !g.path || g.running) return;
  g.running = true; g.cancelled = false; g.error = ''; g.phase = 'upload'; g.chars = 0;
  genRefresh();
  try {
    const previews = await invoke('claude_generate', { path: g.path, opts: { kinds: g.kinds, count: g.count, lang: g.lang, split: g.split, instructions: g.instructions } });
    if (GEN !== g || g.cancelled) return;
    g.running = false;
    openImportSheet(previews, 'claude');
  } catch (e) {
    if (GEN !== g || g.cancelled) return;
    g.running = false;
    g.error = String(e) === 'cancelled' ? t('gen.cancelled') : errText(e);
    genRefresh();
  }
}
function openClaudeHelp(path) {
  closeAllLayers();
  S.pendingDoc = path || null;
  const card = (act, ic, title, text) => '<button class="opt-card" data-act="' + act + '"><span class="badge-ic tint-indigo">' + icon(ic) + '</span><span><span class="t1">' + esc(title) + '</span><span class="t2">' + esc(text) + '</span></span></button>';
  openLayer('<div class="panel-head"><button class="btn plain" data-act="layer-close">' + esc(t('btn.close')) + '</button><h2>' + esc(t('gen.title')) + '</h2><span style="min-width:84px"></span></div>' +
    '<p class="help" style="font-size:.9375rem">' + esc(t('help.intro')) + '</p><div class="opt-cards">' +
    card('key-sheet', 'key', t('help.apiTitle'), t('help.apiText')) +
    card('goto-claude-settings', 'plug', t('help.deskTitle'), t('help.deskText')) +
    card('copy-ai-prompt', 'copy', t('help.anyTitle'), t('help.anyText')) + '</div>', { label: t('gen.title') });
}
function openKeySheet() {
  closeAllLayers();
  openLayer('<div class="panel-head"><button class="btn plain" data-act="layer-close">' + esc(t('btn.cancel')) + '</button><h2>' + esc(t('key.title')) + '</h2><button class="btn plain" style="font-weight:600" data-act="key-save">' + esc(t('btn.save')) + '</button></div>' +
    '<div class="prose" style="margin-top:6px"><ol>' + t('key.steps').split('\n').map(l => '<li>' + inlineMd(l) + '</li>').join('') + '</ol></div>' +
    '<button class="btn tinted sm" data-act="open-url" data-url="https://console.anthropic.com/settings/keys">' + icon('link', 'xs') + esc(t('key.openConsole')) + '</button>' +
    '<label class="label" for="kInput">' + esc(t('set.apiKey')) + '</label><input id="kInput" class="field mono" type="password" autocomplete="off" spellcheck="false" placeholder="sk-ant-…" autofocus>' +
    '<p class="help">' + esc(t('key.privacy')) + '</p><div id="kMsg"></div>', { label: t('key.title') });
}
async function keySave(force) {
  const inp = $('#kInput');
  const msg = $('#kMsg');
  const key = inp ? inp.value.trim() : '';
  if (!key) { msg.innerHTML = '<div class="err-box">' + esc(t('err.api_key_empty')) + '</div>'; return; }
  msg.innerHTML = '<div class="gen-run"><div class="spinner"></div><div class="txt">' + esc(t('key.testing')) + '</div></div>';
  try {
    if (!force) await invoke('test_api_key', { key });
    const where = await invoke('set_api_key', { key });
    await refreshKey();
    closeAllLayers();
    toast(t(where === 'keychain' ? 'key.savedKeychain' : 'key.savedLocal'));
    if (S.view.name === 'settings') render();
    if (S.pendingDoc) { const p = S.pendingDoc; S.pendingDoc = null; openGenerate(p); }
  } catch (e) {
    const net = String(e).startsWith('network');
    msg.innerHTML = '<div class="err-box">' + esc(errText(e)) + '</div>' + (net ? '<button class="btn plain sm" data-act="key-save-force">' + esc(t('key.saveAnyway')) + '</button>' : '');
  }
}
async function refreshKey() { S.key = await invoke('api_key_status').catch(() => ({ set: false, storage: null })); }
async function refreshDesktop() { S.desktop = await invoke('claude_desktop_status').catch(() => null); }
function aiPrompt() { return t('ai.prompt') + '\n\n' + t('ai.examples') + '\n' + (EXAMPLES[LANG] || EXAMPLES.en).cards + '\n' + (EXAMPLES[LANG] || EXAMPLES.en).quiz; }

/* ---------- flashcard sessions ---------- */
function startFlash(o) {
  let refs = o.refs.filter(r => lookup(r));
  if (!refs.length) { toast(t('toast.noCards')); return; }
  if (setting('shuffleCards')) refs = U.shuffled(refs);
  S.session = { kind: 'flash', reverse: !!o.reverse, title: o.title, queue: refs, idx: 0, shown: false, history: [], done: 0, known: 0, again: 0, firstOk: 0, firstSeen: new Set(), missed: new Set(), start: Date.now(), from: o.from || S.view };
  go('study');
}
function sessionBar(title, progress, extra) {
  return '<div class="sbar"><button class="iconbtn" data-act="close-session" aria-label="' + esc(t('btn.quit')) + '">' + icon('x') + '</button>' +
    '<div class="mid"><div class="tt">' + esc(title) + '</div><div class="pbar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + Math.round(progress * 100) + '"><i style="width:' + (progress * 100).toFixed(1) + '%"></i></div></div>' + extra + '</div>';
}
VIEWS.study = () => {
  const s = S.session;
  if (!s) return '';
  while (s.idx < s.queue.length && !lookup(s.queue[s.idx])) s.queue.splice(s.idx, 1);
  if (s.idx >= s.queue.length) return flashDone(s);
  const ref = s.queue[s.idx];
  const { deck, item } = lookup(ref);
  const fav = isFav(ref);
  const r = rec(ref);
  const front = s.reverse ? item.back : item.front;
  const back = s.reverse ? item.front : item.back;
  const extra = '<button class="iconbtn" data-act="undo" aria-label="' + esc(t('study.undo')) + '" title="' + esc(t('study.undo')) + ' (U)"' + (s.history.length ? '' : ' disabled') + '>' + icon('undo') + '</button>' +
    '<button class="iconbtn" data-act="edit-current" aria-label="' + esc(t('study.edit')) + '" title="' + esc(t('study.edit')) + ' (E)">' + icon('pencil') + '</button>' +
    '<button class="iconbtn' + (fav ? ' on' : '') + '" data-act="fav-current" aria-pressed="' + fav + '" aria-label="' + esc(t('study.fav')) + '" title="' + esc(t('study.fav')) + ' (S)">' + icon('star', fav ? 'fill' : '') + '</button>';
  let html = sessionBar(s.title, s.idx / s.queue.length, extra);
  html += '<div class="counts"><span>' + esc(tn('study.left', s.queue.length - s.idx)) + '</span><span class="c-rev">' + icon('check', 'xs') + ' ' + s.known + '</span><span class="c-learn">' + icon('x', 'xs') + ' ' + s.again + '</span></div>';
  const pill = !r || !r.n ? '<span class="pill blue">' + esc(t('status.new')) + '</span>' : U.isWeak(r) ? '<span class="pill red">' + esc(t('status.weak')) + '</span>' : '<span class="pill green">' + esc(t('status.known')) + '</span>';
  html += '<article class="study-card"><div class="deckname">' + icon('cards', 'xs') + '<span>' + esc(deck.title) + (s.reverse ? ' · ' + esc(t('study.reversed')) : '') + '</span>' + pill + '</div>' +
    '<div class="prompt">' + md(front) + '</div>' + (s.shown ? '<div class="answer" id="answer">' + md(back) + '</div>' : '') + '</article>';
  if (!s.shown) {
    html += '<div class="reveal-zone"><button class="btn filled lg wide" data-act="reveal">' + esc(t('study.reveal')) + '</button></div>';
    html += '<div class="kbd-hints"><span><kbd>' + esc(t('key.space')) + '</kbd> ' + esc(t('study.hintReveal')) + '</span><span><kbd>E</kbd> ' + esc(t('study.edit')) + '</span><span><kbd>S</kbd> ' + esc(t('study.fav')) + '</span><span><kbd>' + esc(t('key.esc')) + '</kbd> ' + esc(t('btn.quit')) + '</span></div>';
  } else {
    html += '<div class="grades two"><button class="grade g1" data-act="grade" data-g="1">' + esc(t('study.again')) + '<small>' + esc(t('study.againSub')) + '</small></button><button class="grade g3" data-act="grade" data-g="2">' + esc(t('study.knew')) + '<small>' + esc(t('study.knewSub')) + '</small></button></div>';
    html += '<div class="kbd-hints"><span><kbd>1</kbd> ' + esc(t('study.again')) + '</span><span><kbd>2</kbd> / <kbd>' + esc(t('key.space')) + '</kbd> ' + esc(t('study.knew')) + '</span><span><kbd>U</kbd> ' + esc(t('study.undo')) + '</span></div>';
  }
  return html;
};
function flashDone(s) {
  const seen = s.firstSeen.size;
  let html = sessionBar(s.title, 1, '');
  html += '<section class="card" style="margin-top:12px"><div class="empty" style="padding:16px 8px 8px"><span style="color:var(--green)">' + icon('check', 'lg') + '</span><h3>' + esc(t('study.done')) + '</h3><p>' +
    esc(t('study.doneText', { n: tn('n.cards', seen), d: fmtDur(Date.now() - s.start), p: pct(s.firstOk, seen) })) + '</p></div>';
  html += '<div class="tiles">' + tile(t('study.knew'), s.known) + tile(t('study.again'), s.again) + '</div>';
  html += '<div class="btn-row" style="margin-top:18px">' + (s.missed.size ? '<button class="btn gray lg" data-act="study-missed">' + esc(tn('study.redoMissed', s.missed.size)) + '</button>' : '') +
    '<button class="btn filled lg" data-act="close-session">' + esc(t('btn.finish')) + '</button></div></section>';
  return html;
}
function grade(g) {
  const s = S.session;
  if (!s || s.kind !== 'flash' || !s.shown || s.idx >= s.queue.length) return;
  const ref = s.queue[s.idx];
  if (!lookup(ref)) return;
  const ok = g === 2;
  const prev = rec(ref) ? JSON.parse(JSON.stringify(rec(ref))) : null;
  const first = !s.firstSeen.has(ref);
  s.history.push({ ref, prev, idx: s.idx, queue: s.queue.slice(), ok, first, missedBefore: s.missed.has(ref) });
  if (s.history.length > 50) s.history.shift();
  record(ref, ok);
  if (first) { s.firstSeen.add(ref); if (ok) s.firstOk++; }
  s.done++;
  if (ok) s.known++; else s.again++;
  if (!ok) { s.missed.add(ref); s.queue.splice(Math.min(s.queue.length, s.idx + 4), 0, ref); }
  s.idx++;
  s.shown = false;
  render();
}
function undo() {
  const s = S.session;
  const h = s && s.kind === 'flash' ? s.history.pop() : null;
  if (!h) return;
  restoreRecord(h.ref, h.prev);
  if (h.first) { s.firstSeen.delete(h.ref); if (h.ok) s.firstOk--; }
  s.done--;
  if (h.ok) s.known--; else s.again--;
  if (!h.missedBefore) s.missed.delete(h.ref);
  s.queue = h.queue;
  s.idx = h.idx;
  s.shown = true;
  render();
  announce(t('study.undone'));
}
function dropFromSession(ref) {
  const s = S.session;
  if (!s) return;
  if (s.kind === 'flash') s.queue = s.queue.filter((r, i) => i < s.idx || r !== ref);
  else {
    const i = s.refs.indexOf(ref);
    if (i >= 0) { s.refs.splice(i, 1); delete s.answers[ref]; if (i < s.idx) s.idx--; }
  }
}
function leaveSession() {
  const s = S.session;
  S.session = null;
  if (s && s.kind === 'quiz' && s.deckKey && s.idx < s.refs.length && Object.keys(s.answers).length) {
    saveQuizSession(s);
    toast(t('quiz.pausedToast'));
  }
}
function closeSession() {
  const s = S.session;
  const from = (s && s.from) || { name: 'library', params: {} };
  go(SESSION_VIEWS.includes(from.name) ? 'library' : from.name, from.params);
}

/* ---------- quiz sessions ---------- */
function startQuiz(o) {
  const refs = o.refs.filter(r => lookup(r));
  if (!refs.length) { toast(t('toast.noQuestions'), 'err'); return; }
  const order = setting('shuffleQuestions') ? U.shuffled(refs) : refs.slice();
  const perms = {};
  if (setting('shuffleOptions')) for (const r of order) { const it = lookup(r).item; if (it.kind !== 'truefalse') perms[r] = U.shuffled(it.options.map((_, i) => i)); }
  S.session = { kind: 'quiz', key: o.key, deckKey: o.deckKey || null, title: o.title, mode: o.mode || 'all', exam: !!o.exam, refs: order, perms, idx: 0, answers: {}, sel: [], elapsed: 0, resumedAt: Date.now(), from: o.from || S.view };
  if (S.session.deckKey) saveQuizSession(S.session);
  go('quiz');
}
function saveQuizSession(s) {
  if (!s.deckKey) return;
  const data = { title: s.title, deckKey: s.deckKey, mode: s.mode, exam: s.exam, refs: s.refs, perms: s.perms, idx: s.idx, answers: s.answers, elapsed: s.elapsed + (Date.now() - s.resumedAt) };
  S.P.sessions[s.key] = data;
  invoke('save_session', { key: s.key, data }).catch(() => {});
}
function resumeQuiz(key) {
  const ss = S.P.sessions[key];
  if (!ss || ss.done || !Array.isArray(ss.refs)) return;
  const refs = ss.refs.filter(r => lookup(r));
  const answers = {}, perms = {};
  for (const r of refs) {
    if (ss.answers && ss.answers[r]) answers[r] = ss.answers[r];
    const it = lookup(r).item;
    const p = ss.perms && ss.perms[r];
    if (p && it.options && p.length === it.options.length) perms[r] = p;
    else if (p && it.kind !== 'truefalse') perms[r] = U.shuffled(it.options.map((_, i) => i));
  }
  let idx = refs.findIndex(r => !answers[r]);
  if (idx < 0) idx = refs.length;
  S.session = { kind: 'quiz', key, deckKey: ss.deckKey, title: ss.title, mode: ss.mode, exam: !!ss.exam, refs, perms, idx, answers, sel: [], elapsed: ss.elapsed || 0, resumedAt: Date.now(), from: S.view };
  if (idx >= refs.length) { finishQuiz(); return; }
  go('quiz');
}
function answerText(item, resp) {
  if (resp == null) return '–';
  if (item.kind === 'truefalse') return resp ? t('quiz.true') : t('quiz.false');
  const arr = Array.isArray(resp) ? resp : [resp];
  if (!arr.length) return '–';
  return arr.map(i => (item.options[i] != null ? plain(item.options[i]) : '?')).join(' ; ');
}
VIEWS.quiz = () => {
  const s = S.session;
  if (!s) return '';
  const n = s.refs.length;
  const ref = s.refs[s.idx];
  const hit = lookup(ref);
  const ans = s.answers[ref];
  const showFb = !!ans && !s.exam;
  const fav = hit ? isFav(ref) : false;
  const extra = (s.exam ? '<span class="timer" id="qTimer">' + clockText(s) + '</span>' : '') +
    '<button class="iconbtn" data-act="edit-current" aria-label="' + esc(t('study.edit')) + '" title="' + esc(t('study.edit')) + ' (E)"' + (hit ? '' : ' disabled') + '>' + icon('pencil') + '</button>' +
    '<button class="iconbtn' + (fav ? ' on' : '') + '" data-act="fav-current" aria-pressed="' + fav + '" aria-label="' + esc(t('study.fav')) + '" title="' + esc(t('study.fav')) + ' (S)"' + (hit ? '' : ' disabled') + '>' + icon('star', fav ? 'fill' : '') + '</button>';
  let html = sessionBar(s.title, (s.idx + (ans ? 1 : 0)) / n, extra);
  html += '<div class="counts"><span>' + esc(t('quiz.qOf', { i: s.idx + 1, n })) + (s.exam ? ' · ' + esc(t('quiz.examMode')) : '') + '</span></div>';
  if (!hit) return html + '<section class="q-card"><p class="q-text">' + esc(t('quiz.deleted')) + '</p><div class="btn-row" style="margin-top:16px"><button class="btn filled lg" data-act="q-next">' + esc(t('quiz.next')) + '</button></div></section>';
  const item = hit.item;
  html += '<section class="q-card"><div class="q-text">' + md(item.question) + '</div>';
  if (item.kind === 'multi') html += '<div class="q-hint">' + icon('check', 'xs') + esc(t('quiz.multiHint')) + '</div>';
  const optCls = orig => {
    if (!showFb) return (s.sel.includes(orig) ? 'sel' : '');
    const right = item.kind === 'multi' ? item.answer.includes(orig) : item.answer === orig;
    const chosen = item.kind === 'multi' ? ans.resp.includes(orig) : ans.resp === orig;
    if (right && chosen) return 'right';
    if (right) return item.kind === 'multi' ? 'right missed' : 'right';
    if (chosen) return 'wrong';
    return 'dim';
  };
  if (item.kind === 'truefalse') {
    html += '<div class="tf">' + [[true, t('quiz.true'), t('quiz.trueKey')], [false, t('quiz.false'), t('quiz.falseKey')]].map(([v, l, k]) =>
      '<button class="opt ' + optCls(v) + '" data-act="q-tf" data-v="' + (v ? 1 : 0) + '"' + (showFb ? ' disabled' : '') + ' aria-pressed="' + (showFb ? ans.resp === v : s.sel.includes(v)) + '"><span class="key">' + esc(k) + '</span>' + esc(l) + optMark(optCls(v)) + '</button>').join('') + '</div>';
  } else {
    const perm = s.perms[ref] || item.options.map((_, i) => i);
    html += '<div class="opts">' + perm.map((orig, k) =>
      '<button class="opt ' + optCls(orig) + '" data-act="q-opt" data-o="' + orig + '"' + (showFb ? ' disabled' : '') + ' aria-pressed="' + (showFb ? (Array.isArray(ans.resp) ? ans.resp.includes(orig) : ans.resp === orig) : s.sel.includes(orig)) + '">' +
      '<span class="key">' + (k + 1) + '</span><span class="otxt">' + inlineMd(item.options[orig]) + '</span>' + optMark(optCls(orig)) + '</button>').join('') + '</div>';
  }
  if (showFb) {
    let correct;
    if (item.kind === 'truefalse') correct = item.answer ? t('quiz.true') : t('quiz.false');
    else {
      const perm = s.perms[ref] || item.options.map((_, i) => i);
      const right = item.kind === 'multi' ? item.answer : [item.answer];
      correct = right.map(o => perm.indexOf(o) + 1).sort((a, b) => a - b).join(', ');
    }
    html += '<div class="feedback ' + (ans.ok ? 'ok' : 'ko') + '" role="status">' + icon(ans.ok ? 'check' : 'x') + esc(ans.ok ? t('quiz.correct') : t('quiz.incorrect', { a: correct })) + '</div>';
    if (item.explanation) html += '<div class="expl">' + icon('bulb') + '<div>' + md(item.explanation) + '</div></div>';
    if (item.source) html += '<div class="src">' + esc(t('quiz.source')) + ' : ' + esc(item.source) + '</div>';
  }
  html += '</section>';
  const last = s.idx + 1 >= n;
  if (showFb) html += '<div class="reveal-zone"><button class="btn filled lg wide" data-act="q-next">' + esc(last ? t('quiz.seeResult') : t('quiz.nextQ')) + '</button></div>';
  else if (item.kind === 'multi' || s.exam) html += '<div class="reveal-zone"><button class="btn filled lg wide" data-act="q-check"' + (s.sel.length ? '' : ' disabled') + '>' + esc(s.exam ? (last ? t('quiz.checkFinish') : t('quiz.checkNext')) : t('quiz.check')) + '</button></div>';
  html += '<div class="kbd-hints"><span><kbd>1</kbd>–<kbd>' + (item.kind === 'truefalse' ? 2 : Math.min(9, (item.options || []).length)) + '</kbd> ' + esc(t('quiz.hintAnswer')) + '</span>' + (item.kind === 'truefalse' ? '<span><kbd>' + esc(t('quiz.trueKey')) + '</kbd> / <kbd>' + esc(t('quiz.falseKey')) + '</kbd></span>' : '') + '<span><kbd>' + esc(t('key.enter')) + '</kbd> ' + esc(showFb ? t('quiz.next') : t('quiz.check')) + '</span><span><kbd>' + esc(t('key.esc')) + '</kbd> ' + esc(t('quiz.pause')) + '</span></div>';
  return html;
};
function optMark(cls) {
  if (/\bwrong\b/.test(cls)) return '<span class="mark">' + icon('x', 'sm') + '</span>';
  if (/\bright\b/.test(cls)) return '<span class="mark">' + icon('check', 'sm') + '</span>';
  return '';
}
function clockText(s) {
  const sec = Math.floor((s.elapsed + (Date.now() - s.resumedAt)) / 1000);
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
}
let timerId = null;
function syncTimer() {
  const on = S.view.name === 'quiz' && S.session && S.session.kind === 'quiz' && S.session.exam;
  if (on && !timerId) timerId = setInterval(() => { const el = $('#qTimer'); if (el && S.session) el.textContent = clockText(S.session); }, 1000);
  if (!on && timerId) { clearInterval(timerId); timerId = null; }
}
function quizPick(orig) {
  const s = S.session;
  if (!s || s.kind !== 'quiz') return;
  const ref = s.refs[s.idx];
  const hit = lookup(ref);
  if (!hit || (s.answers[ref] && !s.exam)) return;
  if (hit.item.kind === 'multi') { s.sel = s.sel.includes(orig) ? s.sel.filter(x => x !== orig) : s.sel.concat(orig); render(); }
  else if (s.exam) { s.sel = [orig]; render(); }
  else commitAnswer(orig);
}
function quizCheck() {
  const s = S.session;
  if (!s || s.kind !== 'quiz' || !s.sel.length) return;
  const hit = lookup(s.refs[s.idx]);
  if (!hit) return;
  commitAnswer(hit.item.kind === 'multi' ? s.sel.slice().sort((a, b) => a - b) : s.sel[0]);
}
function commitAnswer(resp) {
  const s = S.session;
  const ref = s.refs[s.idx];
  const { item } = lookup(ref);
  const ok = U.isCorrect(item, resp);
  s.answers[ref] = { resp, ok };
  s.sel = [];
  record(ref, ok);
  if (s.exam) { quizNext(); return; }
  saveQuizSession(s);
  render();
  announce(ok ? t('quiz.correct') : t('quiz.incorrectShort'));
}
function quizNext() {
  const s = S.session;
  if (!s || s.kind !== 'quiz') return;
  s.idx++;
  s.sel = [];
  if (s.idx >= s.refs.length) { finishQuiz(); return; }
  saveQuizSession(s);
  render();
  window.scrollTo(0, 0);
}
function finishQuiz() {
  const s = S.session;
  const sc = s.refs.filter(r => s.answers[r] && s.answers[r].ok).length;
  const attempt = { ts: Date.now(), d: T(), sc, n: s.refs.length, mode: s.exam ? 'exam' : s.mode, ms: s.elapsed + (Date.now() - s.resumedAt) };
  let prevSame = null;
  if (s.deckKey) {
    const prevAll = S.P.attempts[s.deckKey] || [];
    prevSame = prevAll.slice().reverse().find(a => a.mode === attempt.mode) || null;
    S.P.attempts[s.deckKey] = prevAll.concat(attempt).slice(-60);
    invoke('add_attempt', { key: s.deckKey, data: attempt }).catch(() => {});
    delete S.P.sessions[s.key];
    invoke('save_session', { key: s.key, data: null }).catch(() => {});
  }
  S.result = { title: s.title, key: s.key, deckKey: s.deckKey, mode: s.mode, exam: s.exam, refs: s.refs, answers: s.answers, attempt, prevSame, filter: 'all', from: s.from };
  S.session = null;
  go('result');
}
VIEWS.result = () => {
  const r = S.result;
  if (!r) return '';
  const a = r.attempt;
  const p = a.n ? a.sc / a.n : 0;
  const col = p >= 0.8 ? 'var(--green-fill)' : p >= 0.5 ? 'var(--orange-fill)' : 'var(--red-fill)';
  const wrong = r.refs.filter(x => r.answers[x] && !r.answers[x].ok);
  const right = r.refs.filter(x => r.answers[x] && r.answers[x].ok);
  let delta = '';
  if (r.prevSame && r.prevSame.n) {
    const d = Math.round((p - r.prevSame.sc / r.prevSame.n) * 100);
    delta = '<span class="delta ' + (d > 0 ? 'up' : d < 0 ? 'down' : '') + '">' + (d > 0 ? '+' : '') + d + ' pts</span> ' + esc(t('result.vsLast'));
  }
  let html = sessionBar(r.title, 1, '');
  html += '<section class="card" style="margin-top:12px"><div class="result-top"><span class="ring xl" style="--p:' + Math.round(p * 100) + ';--c:' + col + '"><span>' + Math.round(p * 100) + '%</span></span>' +
    '<div class="facts"><div class="big">' + a.sc + ' / ' + a.n + '</div><div class="meta">' + esc(MODE_LABEL(a.mode)) + ' · ' + esc(fmtDur(a.ms)) + '</div>' + (delta ? '<div class="meta">' + delta + '</div>' : '') + '</div></div>' +
    '<div class="btn-row" style="margin-top:18px">' + (wrong.length ? '<button class="btn filled lg" data-act="res-retry">' + icon('target') + esc(tn('result.retry', wrong.length)) + '</button>' : '') +
    '<button class="btn gray lg" data-act="res-restart">' + icon('refresh') + esc(t('result.restart')) + '</button><button class="btn gray lg" data-act="res-done">' + esc(t('btn.finish')) + '</button></div></section>';
  const f = r.filter;
  html += '<h2 class="sec-title">' + esc(t('result.review')) + '</h2><div class="seg" role="group">' +
    [['all', t('result.all', { n: r.refs.length })], ['wrong', t('result.wrong', { n: wrong.length })], ['right', t('result.right', { n: right.length })]].map(([k, l]) => '<button data-act="res-filter" data-v="' + k + '" aria-pressed="' + (f === k) + '">' + esc(l) + '</button>').join('') + '</div>';
  const list = f === 'wrong' ? wrong : f === 'right' ? right : r.refs;
  html += '<div class="group" style="margin-top:12px">' + (list.map(ref => {
    const hit = lookup(ref);
    if (!hit) return '';
    const it = hit.item, ans = r.answers[ref] || { resp: null, ok: false };
    const fav = isFav(ref);
    return '<div class="rev-item"><div class="rq">' + icon(ans.ok ? 'check' : 'x', ans.ok ? 'ok' : 'ko') + '<div style="flex:1;min-width:0">' + inlineMd(it.question) + '</div>' +
      '<button class="iconbtn' + (fav ? ' on' : '') + '" data-act="res-fav" data-ref="' + esc(ref) + '" aria-pressed="' + fav + '" aria-label="' + esc(t('study.fav')) + '">' + icon('star', fav ? 'fill sm' : 'sm') + '</button>' +
      '<button class="iconbtn" data-act="res-edit" data-ref="' + esc(ref) + '" aria-label="' + esc(t('study.edit')) + '">' + icon('pencil', 'sm') + '</button></div>' +
      '<div class="ra">' + esc(t('result.yours')) + ' : <b>' + esc(answerText(it, ans.resp)) + '</b>' + (ans.ok ? '' : '<br>' + esc(t('result.good')) + ' : <b>' + esc(answerText(it, it.answer)) + '</b>') + '</div>' +
      (it.explanation ? '<div class="expl">' + icon('bulb', 'sm') + '<div>' + md(it.explanation) + '</div></div>' : '') + '</div>';
  }).join('') || '<div class="row"><span class="t2">' + esc(t('result.nothing')) + '</span></div>') + '</div>';
  return html;
};

/* ---------- actions ---------- */
async function exportDeck(key) {
  const d = S.decks.get(key);
  if (!d) return;
  const path = await pickSave({ title: t('deck.export'), defaultPath: slug(d.title) + '.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (!path) return;
  try { await invoke('export_deck', { key, path }); toast(t('toast.exported')); } catch (e) { toast(errText(e), 'err'); }
}
async function exportCollection(id) {
  const dirs = await pickOpen({ directory: true, title: t('col.exportPick') });
  if (!dirs.length) return;
  try { const n = await invoke('export_collection', { id: id || null, dir: dirs[0] }); toast(tn('toast.exportedN', n)); } catch (e) { toast(errText(e), 'err'); }
}
function slug(s) {
  return String(s || 'deck').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'deck';
}
const ACT = {
  nav: d => { if (d.v === 'library' && S.view.name === 'library') return; go(d.v); },
  back: () => (S.view.name === 'deck' ? deckBack() : go('library')),
  'sel-col': d => selectCollection(d.id),
  'tog-col': (d, el, e) => { e.stopPropagation(); S.ui.collapsed[d.id] = !S.ui.collapsed[d.id]; saveUi(); renderNav(); },
  'new-col': () => openNewCollection(currentCol()),
  'col-create': async () => {
    const name = $('#cName').value.trim();
    if (!name) { $('#cErr').textContent = t('err.name_empty'); return; }
    try { const id = await invoke('create_collection', { name, parent: $('#cParent').value || null }); closeAllLayers(); await reload(); selectCollection(id); }
    catch (e) { $('#cErr').textContent = errText(e); }
  },
  'col-menu': d => openColMenu(d.id),
  'col-save': async d => {
    const c = S.cols.get(d.id);
    const name = $('#cName').value.trim(), parent = $('#cParent').value || null;
    if (!name) { $('#cErr').textContent = t('err.name_empty'); return; }
    try {
      if (name !== c.name) await invoke('rename_collection', { id: d.id, name });
      if ((parent || null) !== (c.parent || null)) await invoke('move_collection', { id: d.id, parent });
      closeAllLayers(); await refresh();
    } catch (e) { $('#cErr').textContent = errText(e); }
  },
  'col-sub': d => { closeAllLayers(); openNewCollection(d.id); },
  'col-up': async d => { await invoke('reorder_collection', { id: d.id, dir: -1 }); await refresh(); },
  'col-down': async d => { await invoke('reorder_collection', { id: d.id, dir: 1 }); await refresh(); },
  'col-export': d => { closeAllLayers(); exportCollection(d.id); },
  'col-delete': async d => {
    const c = S.cols.get(d.id);
    const ok = await confirmDialog({ title: t('col.deleteQ', { name: c.name }), message: t('col.deleteText'), ok: t('btn.delete'), danger: true });
    if (!ok) return;
    try { await invoke('delete_collection', { id: d.id }); closeAllLayers(); if (S.ui.sel === d.id) S.ui.sel = c.parent || ''; saveUi(); await refresh(); toast(t('toast.colDeleted')); }
    catch (e) { toast(errText(e), 'err'); }
  },
  'lib-type': d => { S.ui.libType = d.v; saveUi(); const box = $('#libResults'); if (box) box.innerHTML = libResults(); },
  'lib-tag': d => {
    const k = d.v.toLowerCase();
    const cur = S.ui.tags || [];
    S.ui.tags = cur.some(x => x.toLowerCase() === k) ? cur.filter(x => x.toLowerCase() !== k) : cur.concat(d.v);
    saveUi(); const box = $('#libResults'); if (box) box.innerHTML = libResults();
  },
  'lib-tags-clear': () => { S.ui.tags = []; saveUi(); const box = $('#libResults'); if (box) box.innerHTML = libResults(); },
  'open-deck': d => go('deck', { key: d.key }),
  import: () => pickImport(),
  generate: () => openGenerate(null),
  'new-deck': () => openNewDeck(S.ui.libType === 'quiz' ? 'quiz' : 'flashcards'),
  'nd-type': d => { S.newDeckType = d.v; $$('#ndType button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === d.v))); },
  'new-deck-save': async () => {
    const title = $('#mTitle').value.trim();
    if (!title) { $('#mErr').textContent = t('err.title_empty'); return; }
    try {
      const key = await invoke('create_deck', { kind: S.newDeckType, title, subject: $('#mSub').value.trim(), collection: $('#mCol').value || null, tags: parseTags($('#mTags').value) });
      closeAllLayers(); await reload();
      S.afterRoute = () => openEditor(key, null);
      go('deck', { key });
    } catch (e) { $('#mErr').textContent = errText(e); }
  },
  'edit-meta': d => { closeAllLayers(); openMetaEditor(d.key); },
  'meta-save': async d => {
    const title = $('#mTitle').value.trim();
    if (!title) { $('#mErr').textContent = t('err.title_empty'); return; }
    try { await invoke('update_deck', { key: d.key, title, subject: $('#mSub').value.trim(), collection: $('#mCol').value || null, tags: parseTags($('#mTags').value) }); closeAllLayers(); await refresh(); toast(t('toast.saved')); }
    catch (e) { $('#mErr').textContent = errText(e); }
  },
  'tag-add': d => {
    const inp = document.getElementById(d.for);
    if (!inp) return;
    const cur = parseTags(inp.value);
    if (!cur.some(x => x.toLowerCase() === d.v.toLowerCase())) cur.push(d.v);
    inp.value = cur.join(', ');
  },
  'deck-menu': d => openDeckMenu(d.key),
  'move-deck': d => { closeAllLayers(); openMoveDeck(d.key); },
  'move-deck-save': async d => {
    try { await invoke('move_decks', { keys: [d.key], collection: $('#mvCol').value || null }); closeAllLayers(); await refresh(); toast(t('toast.moved')); }
    catch (e) { toast(errText(e), 'err'); }
  },
  'dup-deck': async d => {
    const deck = S.decks.get(d.key);
    try { const key = await invoke('duplicate_deck', { key: d.key, title: t('deck.copyOf', { title: deck.title }) }); closeAllLayers(); await reload(); go('deck', { key }); toast(t('toast.duplicated')); }
    catch (e) { toast(errText(e), 'err'); }
  },
  'export-deck': d => { closeAllLayers(); exportDeck(d.key); },
  'copy-deck-json': async d => { const text = await invoke('deck_json', { key: d.key }); await copyText(text); closeAllLayers(); toast(t('toast.copied')); },
  'reset-deck': async d => {
    const ok = await confirmDialog({ title: t('deck.resetQ'), message: t('deck.resetText'), ok: t('btn.reset'), danger: true });
    if (!ok) return;
    await invoke('reset_deck_progress', { key: d.key }); closeAllLayers(); await refresh(); toast(t('toast.reset'));
  },
  'delete-deck': async d => {
    const deck = S.decks.get(d.key);
    const ok = await confirmDialog({ title: t('deck.deleteQ', { title: deck.title }), message: t('deck.deleteText'), ok: t('btn.delete'), danger: true });
    if (!ok) return;
    await invoke('delete_deck', { key: d.key }); closeAllLayers(); await reload(); toast(t('toast.deckDeleted')); go('library');
  },
  'deck-mode': d => { S.ui.mode[d.key] = d.v; saveUi(); render(); },
  'study-deck': d => {
    const deck = S.decks.get(d.key);
    if (!deck) return;
    const items = deck.items.filter(modeTest(deck, deckMode(deck)));
    startFlash({ refs: items.map(it => refOf(deck, it)), title: deck.title, reverse: !!S.ui.reverse[deck.key] });
  },
  'study-missed': () => { const s = S.session; if (s) startFlash({ refs: [...s.missed], title: s.title + ' · ' + t('study.missedSuffix'), reverse: s.reverse, from: s.from }); },
  'fav-study': () => startFlash({ refs: Object.keys(S.P.fav).filter(r => lookup(r) && lookup(r).deck.type === 'flashcards'), title: t('fav.cardsTitle') }),
  reveal: () => { if (S.session && S.session.kind === 'flash') { S.session.shown = true; render(); const a = $('#answer'); if (a) a.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } },
  grade: d => grade(+d.g),
  undo: () => undo(),
  'close-session': () => closeSession(),
  'edit-current': () => {
    const s = S.session;
    if (!s) return;
    const hit = lookup(s.kind === 'flash' ? s.queue[s.idx] : s.refs[s.idx]);
    if (hit) openEditor(hit.deck.key, hit.item.id, { onSaved: () => render() });
  },
  'fav-current': () => {
    const s = S.session;
    if (!s) return;
    const ref = s.kind === 'flash' ? s.queue[s.idx] : s.refs[s.idx];
    if (!lookup(ref)) return;
    const on = toggleFav(ref);
    render();
    announce(on ? t('toast.favOn') : t('toast.favOff'));
  },
  'quiz-start': d => {
    const deck = S.decks.get(d.key);
    if (!deck) return;
    const mode = deckMode(deck);
    startQuiz({ key: deck.key, deckKey: deck.key, title: deck.title, refs: deck.items.filter(modeTest(deck, mode)).map(it => refOf(deck, it)), mode, exam: !!S.ui.quizExam[deck.key] });
  },
  'quiz-resume': d => resumeQuiz(d.key),
  'quiz-fav': () => startQuiz({ key: 'mix:fav', title: t('fav.questionsTitle'), refs: Object.keys(S.P.fav).filter(r => lookup(r) && lookup(r).deck.type === 'quiz'), mode: 'fav' }),
  'q-opt': d => quizPick(+d.o),
  'q-tf': d => quizPick(d.v === '1'),
  'q-check': () => quizCheck(),
  'q-next': () => quizNext(),
  'res-filter': d => { if (S.result) { S.result.filter = d.v; render(); } },
  'res-retry': () => { const r = S.result; startQuiz({ key: r.key, deckKey: r.deckKey, title: r.title, refs: r.refs.filter(x => r.answers[x] && !r.answers[x].ok), mode: 'retry', exam: false, from: r.from }); },
  'res-restart': () => { const r = S.result; startQuiz({ key: r.key, deckKey: r.deckKey, title: r.title, refs: r.refs, mode: r.mode === 'retry' ? 'all' : r.mode, exam: r.exam, from: r.from }); },
  'res-done': () => { const r = S.result; const from = (r && r.from) || { name: 'library', params: {} }; go(SESSION_VIEWS.includes(from.name) ? 'library' : from.name, from.params); },
  'res-fav': d => { toggleFav(d.ref); render(); },
  'res-edit': d => { const hit = lookup(d.ref); if (hit) openEditor(hit.deck.key, hit.item.id, { onSaved: () => render() }); },
  unfav: d => { toggleFav(d.ref); render(); },
  'edit-item': d => openEditor(d.key, d.id),
  'add-item': d => openEditor(d.key, null),
  'layer-close': () => closeLayer(),
  dlg: d => { const l = topLayer(); if (l) { l._val = d.v === '1'; closeLayer(l); } },
  'ed-save': () => edSave(),
  'ed-delete': () => edDelete(),
  'ed-kind': d => {
    if (!ED || ED.kind === d.v) return;
    const was = ED.kind, to = d.v;
    const copy = v => (Array.isArray(v) ? v.slice() : v);
    ED.memo = ED.memo || {};
    ED.memo[was] = { answer: copy(ED.answer) };
    const m = ED.memo[to];
    if (to === 'truefalse') ED.answer = m && typeof m.answer === 'boolean' ? m.answer : true;
    else {
      if (ED.options.length < 2) ED.options = ['', '', '', ''];
      const n = ED.options.length;
      if (m && to === 'multi') ED.answer = (Array.isArray(m.answer) ? m.answer : []).filter(i => i < n);
      else if (m) ED.answer = Number.isInteger(m.answer) && m.answer < n ? m.answer : null;
      else if (to === 'multi') ED.answer = was === 'single' && Number.isInteger(ED.answer) ? [ED.answer] : [];
      else ED.answer = was === 'multi' && Array.isArray(ED.answer) && ED.answer.length ? ED.answer[0] : 0;
    }
    ED.kind = to;
    $('#edBody').innerHTML = editorBody(S.decks.get(ED.deckKey));
    const seg = $('[data-act="ed-kind"][data-v="' + to + '"]');
    if (seg) seg.focus({ preventScroll: true });
  },
  'ed-mark': d => {
    const i = +d.i;
    if (ED.kind === 'multi') { const a = Array.isArray(ED.answer) ? ED.answer : []; ED.answer = a.includes(i) ? a.filter(x => x !== i) : a.concat(i).sort((x, y) => x - y); }
    else ED.answer = i;
    edRefreshOpts();
  },
  'ed-tf': d => { ED.answer = d.v === '1'; edRefreshOpts(); },
  'ed-opt-add': () => { ED.options.push(''); edRefreshOpts(); const ins = $$('#edOpts input'); if (ins.length) ins[ins.length - 1].focus(); },
  'ed-opt-del': d => {
    const i = +d.i;
    if (ED.options.length <= 2) return;
    ED.options.splice(i, 1);
    const shift = a => (Array.isArray(a) ? a.filter(x => x !== i).map(x => (x > i ? x - 1 : x)) : a === i ? null : Number.isInteger(a) && a > i ? a - 1 : a);
    ED.answer = shift(ED.answer);
    for (const k of ['single', 'multi']) if (ED.memo && ED.memo[k]) ED.memo[k].answer = shift(ED.memo[k].answer);
    edRefreshOpts();
  },
  'ed-fav': () => { if (!ED || ED.isNew) return; toggleFav(ED.deckKey + '|' + ED.id); $('#edBody').innerHTML = editorBody(S.decks.get(ED.deckKey)); },
  'ed-reset': async () => {
    const ed = ED;
    const ok = await confirmDialog({ title: t('ed.resetQ'), message: t('ed.resetText'), ok: t('btn.reset'), danger: true });
    if (!ok || !ED) return;
    restoreRecord(ed.deckKey + '|' + ed.id, null);
    $('#edBody').innerHTML = editorBody(S.decks.get(ed.deckKey));
    toast(t('toast.reset'));
  },
  'imp-mode': d => { const r = IMP && IMP.rows[+d.i]; if (r) { r.mode = d.v; impRefresh(); } },
  'imp-commit': () => impCommit(),
  'gen-pick': async () => {
    const paths = await pickOpen({ multiple: false, title: t('gen.pick'), filters: [{ name: t('gen.docs'), extensions: DOC_EXT }] });
    if (paths.length && GEN) { GEN.path = paths[0]; GEN.error = ''; genRefresh(); }
  },
  'gen-opt': d => { if (GEN && !GEN.running) { GEN[d.f] = d.v; genRefresh(); } },
  'gen-run': () => genRun(),
  'gen-cancel': () => {
    invoke('claude_cancel').catch(() => {});
    if (GEN && GEN.running) { GEN.cancelled = true; GEN.running = false; GEN.error = t('gen.cancelled'); genRefresh(); }
  },
  'key-sheet': () => openKeySheet(),
  'key-save': () => keySave(false),
  'key-save-force': () => keySave(true),
  'clear-key': async () => {
    const ok = await confirmDialog({ title: t('key.removeQ'), message: t('key.removeText'), ok: t('btn.remove'), danger: true });
    if (!ok) return;
    await invoke('clear_api_key'); await refreshKey(); render(); toast(t('key.removed'));
  },
  'goto-claude-settings': () => { closeAllLayers(); go('settings'); setTimeout(() => { const el = document.getElementById('claude-desktop'); if (el) el.scrollIntoView({ block: 'start' }); }, 50); },
  'copy-ai-prompt': async () => { await copyText(aiPrompt()); toast(t('toast.promptCopied')); },
  'copy-pre': async d => { const el = document.getElementById(d.id); if (el) { await copyText(el.textContent); toast(t('toast.copied')); } },
  'open-url': d => openUrl(d.url),
  'desk-install': async () => {
    const st = S.desktop || {};
    const ok = await confirmDialog({ title: t('desk.confirmTitle'), message: t('desk.confirmText', { path: st.path || '' }), ok: t('desk.connect') });
    if (!ok) return;
    try { await invoke('claude_desktop_install'); await refreshDesktop(); render(); toast(t('desk.installed')); }
    catch (e) { toast(errText(e), 'err'); }
  },
  'desk-remove': async () => {
    const ok = await confirmDialog({ title: t('desk.removeQ'), message: t('desk.removeText'), ok: t('btn.remove'), danger: true });
    if (!ok) return;
    try { await invoke('claude_desktop_remove'); await refreshDesktop(); render(); toast(t('desk.removed')); }
    catch (e) { toast(errText(e), 'err'); }
  },
  'desk-snippet': async () => { await copyText(await invoke('claude_desktop_snippet')); toast(t('desk.snippetCopied')); },
  'set-lang': d => { setLang(d.v); setDropTexts(); render(); },
  'set-theme': d => { lsSet('revisio.theme', d.v); applyTheme(); render(); },
  'export-all': () => exportCollection(null),
  'export-backup': async () => {
    const path = await pickSave({ title: t('set.backup'), defaultPath: 'revisio-' + T() + '.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (!path) return;
    try { await invoke('export_backup', { path }); toast(t('toast.backupDone')); } catch (e) { toast(errText(e), 'err'); }
  },
  'import-backup': async () => {
    const paths = await pickOpen({ multiple: false, title: t('set.restore'), filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (!paths.length) return;
    const ok = await confirmDialog({ title: t('set.restoreQ'), message: t('set.restoreText'), ok: t('set.restoreBtn') });
    if (!ok) return;
    try { const n = await invoke('import_backup', { path: paths[0] }); await refresh(); toast(tn('toast.restored', n)); } catch (e) { toast(errText(e), 'err'); }
  },
  'open-data': () => invoke('open_data_dir').catch(e => toast(errText(e), 'err')),
  'reset-all': async () => {
    const ok = await confirmDialog({ title: t('set.resetAllQ'), message: t('set.resetAllText'), ok: t('set.resetAllBtn'), danger: true });
    if (!ok) return;
    await invoke('reset_all_progress'); await refresh(); toast(t('toast.reset'));
  }
};
const INPUT = {
  libSearch: el => { S.ui.libSearch = el.value; saveUi(); const box = $('#libResults'); if (box) box.innerHTML = libResults(); },
  deckSearch: el => { const deck = S.decks.get(el.dataset.key); const box = $('#deckItems'); if (deck && box) box.innerHTML = itemRows(deck, el.value); },
  ed: el => { if (!ED) return; if (el.dataset.f === 'opt') ED.options[+el.dataset.i] = el.value; else ED[el.dataset.f] = el.value; edError(''); },
  'imp-title': el => { const r = IMP && IMP.rows[+el.dataset.i]; if (r) r.title = el.value; },
  'imp-tags': el => { if (IMP) IMP.tags = el.value; },
  'gen-instr': el => { if (GEN) GEN.instructions = el.value; }
};
const CHANGE = {
  'col-pick': el => selectCollection(el.value),
  'lib-sort': el => { S.ui.libSort = el.value; saveUi(); const box = $('#libResults'); if (box) box.innerHTML = libResults(); },
  'toggle-reverse': el => { S.ui.reverse[el.dataset.key] = el.checked; saveUi(); },
  'toggle-exam': el => { S.ui.quizExam[el.dataset.key] = el.checked; saveUi(); },
  'set-shuffleC': el => setSetting('shuffleCards', el.checked),
  'set-shuffleQ': el => setSetting('shuffleQuestions', el.checked),
  'set-shuffleO': el => setSetting('shuffleOptions', el.checked),
  'set-model': el => setSetting('claudeModel', el.value),
  'imp-inc': el => { const r = IMP && IMP.rows[+el.dataset.i]; if (r) { r.mode = el.checked ? 'new' : 'skip'; impRefresh(); } },
  'imp-col': el => { if (IMP) IMP.collection = el.value || null; },
  'gen-split': el => { if (GEN) GEN.split = el.checked; }
};
document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const fn = ACT[el.dataset.act];
  if (!fn) return;
  e.preventDefault();
  Promise.resolve(fn(el.dataset, el, e)).catch(err => { console.error(err); toast(errText(err), 'err'); });
});
document.addEventListener('input', e => { const el = e.target.closest('[data-in]'); if (el && INPUT[el.dataset.in]) INPUT[el.dataset.in](el, e); });
document.addEventListener('change', e => {
  const el = e.target.closest('[data-ch]');
  if (el && CHANGE[el.dataset.ch]) Promise.resolve(CHANGE[el.dataset.ch](el, e)).catch(err => toast(errText(err), 'err'));
});

/* ---------- keyboard ---------- */
document.addEventListener('keydown', e => {
  const layer = topLayer();
  if (layer) {
    if (e.key === 'Escape') { e.preventDefault(); closeLayer(layer); }
    else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      const primary = layer.querySelector('[data-act="ed-save"], [data-act="meta-save"], [data-act="new-deck-save"], [data-act="col-create"], [data-act="col-save"], [data-act="imp-commit"], [data-act="gen-run"], [data-act="key-save"], [data-act="move-deck-save"]');
      if (primary && !primary.disabled) primary.click();
    } else if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') {
      const primary = layer.querySelector('[data-act="col-create"], [data-act="col-save"], [data-act="key-save"], [data-act="new-deck-save"], [data-act="meta-save"]');
      if (primary) { e.preventDefault(); primary.click(); }
    } else if (e.key === 'Tab') trapFocus(layer, e);
    return;
  }
  const tag = (e.target && e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') { if (e.key === 'Escape') e.target.blur(); return; }
  if (e.key === 'Enter' && e.target && e.target.getAttribute && e.target.getAttribute('role') === 'button') { e.preventDefault(); e.target.click(); return; }
  const v = S.view.name;
  const s = S.session;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !e.altKey && !SESSION_VIEWS.includes(v)) {
    const k = e.key.toLowerCase();
    if (k === 'o') { e.preventDefault(); pickImport(); return; }
    if (k === 'n') { e.preventDefault(); openNewDeck('flashcards'); return; }
    if (k === 'f') { e.preventDefault(); if (v !== 'library') go('library'); setTimeout(() => { const i = $('#libSearch'); if (i) i.focus(); }, 30); return; }
  }
  if (mod && e.key.toLowerCase() === 'z' && v === 'study') { e.preventDefault(); undo(); return; }
  if (mod || e.altKey) return;
  const k = e.key;
  if (v === 'study' && s) {
    if (k === 'Escape') { e.preventDefault(); closeSession(); return; }
    if (s.idx >= s.queue.length) { if (k === 'Enter') { e.preventDefault(); closeSession(); } return; }
    if (k === ' ' || k === 'Enter') { e.preventDefault(); if (!s.shown) ACT.reveal(); else grade(2); return; }
    if ((k === '1' || k === '2') && s.shown) { e.preventDefault(); grade(+k); return; }
    if (k === 'u' || k === 'U') { e.preventDefault(); undo(); return; }
    if (k === 'e' || k === 'E') { e.preventDefault(); ACT['edit-current'](); return; }
    if (k === 's' || k === 'S') { e.preventDefault(); ACT['fav-current'](); return; }
  } else if (v === 'quiz' && s) {
    if (k === 'Escape') { e.preventDefault(); closeSession(); return; }
    const hit = lookup(s.refs[s.idx]);
    const answered = !!s.answers[s.refs[s.idx]] && !s.exam;
    if (k === 'Enter') { e.preventDefault(); if (answered || !hit) quizNext(); else quizCheck(); return; }
    if (k === 'e' || k === 'E') { e.preventDefault(); ACT['edit-current'](); return; }
    if (k === 's' || k === 'S') { e.preventDefault(); ACT['fav-current'](); return; }
    if (!hit || answered) return;
    const it = hit.item;
    if (it.kind === 'truefalse') {
      const tk = t('quiz.trueKey').toLowerCase(), fk = t('quiz.falseKey').toLowerCase();
      if (k === '1' || k.toLowerCase() === tk || k.toLowerCase() === 'v' || k.toLowerCase() === 't') { e.preventDefault(); quizPick(true); }
      else if (k === '2' || k.toLowerCase() === fk) { e.preventDefault(); quizPick(false); }
      return;
    }
    if (/^[1-9]$/.test(k)) {
      const perm = s.perms[s.refs[s.idx]] || it.options.map((_, i) => i);
      const orig = perm[+k - 1];
      if (orig != null) { e.preventDefault(); quizPick(orig); }
    }
  } else if (v === 'result') {
    if (k === 'Escape' || k === 'Enter') { e.preventDefault(); ACT['res-done'](); }
  } else if (k === '/' && v === 'library') {
    const inp = $('#libSearch');
    if (inp) { e.preventDefault(); inp.focus(); }
  }
});

/* ---------- drag and drop (files from the system) ---------- */
function setupDrop() {
  if (!TAURI || !TAURI.event) return;
  const ov = $('#drop');
  const show = on => ov.classList.toggle('on', on);
  TAURI.event.listen('tauri://drag-enter', () => { if (!SESSION_VIEWS.includes(S.view.name)) show(true); });
  TAURI.event.listen('tauri://drag-leave', () => show(false));
  TAURI.event.listen('tauri://drag-drop', async ev => {
    show(false);
    if (SESSION_VIEWS.includes(S.view.name)) return;
    const paths = (ev.payload && ev.payload.paths) || [];
    const ext = p => (p.split('.').pop() || '').toLowerCase();
    const json = paths.filter(p => ext(p) === 'json');
    const docs = paths.filter(p => DOC_EXT.includes(ext(p)));
    if (json.length) await importPaths(json);
    else if (docs.length) {
      if (docs.length > 1) toast(t('toast.oneDoc'));
      openGenerate(docs[0]);
    } else if (paths.length) toast(t('toast.dropUnsupported'), 'err');
  });
}

/* ---------- changes made by the Claude connector ---------- */
async function poll() {
  if (document.hidden) return;
  let dv;
  try { dv = await invoke('data_version'); } catch (e) { return; }
  if (S.dv != null && dv !== S.dv) {
    const before = new Set(S.decks.keys());
    try { await reload(); } catch (e) { return; }
    const added = [...S.decks.values()].filter(d => !before.has(d.key));
    if (added.length === 1) toast(t('toast.claudeAdded', { title: added[0].title }));
    else if (added.length > 1) toast(tn('toast.claudeAddedN', added.length));
    else toast(t('toast.libUpdated'));
    if (!S.editorLayer) render();
  }
  S.dv = dv;
}

/* ---------- theme ---------- */
const darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
function applyTheme() {
  const m = lsGet('revisio.theme', 'auto');
  const dark = m === 'dark' || (m !== 'light' && darkQuery && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
if (darkQuery && darkQuery.addEventListener) darkQuery.addEventListener('change', applyTheme);

/* ---------- boot ---------- */
function setDropTexts() {
  $('#dropTitle').textContent = t('drop.title');
  $('#dropText').innerHTML = esc(t('drop.json')) + '<br>' + esc(t('drop.doc'));
}
async function boot() {
  applyTheme();
  setLang(lsGet('revisio.lang', 'fr'));
  setDropTexts();
  const r = routeFromHash();
  if (SESSION_VIEWS.includes(r.name)) { history.replaceState(null, '', '#/library'); S.view = { name: 'library', params: {} }; } else S.view = r;
  window.addEventListener('hashchange', onRoute);
  render();
  if (!TAURI) { $('#main').innerHTML = '<div class="empty">' + icon('alert', 'lg') + '<h3>Revisio</h3><p>' + esc(t('err.no_tauri')) + '</p></div>'; return; }
  try { await reload(); } catch (e) { toast(errText(e), 'err'); }
  render();
  setupDrop();
  TAURI.event.listen('gen-progress', ev => {
    if (!GEN || !GEN.running) return;
    GEN.phase = ev.payload.phase; GEN.chars = ev.payload.chars;
    const box = $('#genRun'); if (box) box.innerHTML = genRunInner();
  });
  S.info = await invoke('app_info').catch(() => null);
  await refreshKey();
  await refreshDesktop();
  S.dv = await invoke('data_version').catch(() => null);
  if (S.view.name === 'settings') render();
  setInterval(poll, 2000);
  window.addEventListener('focus', () => { poll(); refreshDesktop(); });
}
boot();
