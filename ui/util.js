/* Pure helpers: text, light Markdown, quiz logic, icons. No access to app state here. */
'use strict';
(function (root) {
  const pad = n => String(n).padStart(2, '0');
  const ymd = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const today = () => ymd(new Date());
  function parseYmd(s) {
    const [y, m, d] = String(s).split('-').map(Number);
    return new Date(y, (m || 1) - 1, d || 1);
  }

  const normText = t => String(t == null ? '' : t).replace(/\s+/g, ' ').trim().toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '');
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const naturalCompare = (a, b) => collator.compare(String(a || ''), String(b || ''));

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* Light Markdown: **bold**, *italic*, `code`, line breaks, "- " and "1. " lists. */
  function inlineMd(text) {
    return String(text == null ? '' : text).split(/(`[^`\n]+`)/g).map(part => {
      if (/^`[^`\n]+`$/.test(part)) return '<code>' + esc(part.slice(1, -1)) + '</code>';
      return esc(part)
        .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^\w*])\*([^*\s][^*\n]*?)\*(?![\w*])/g, '$1<em>$2</em>');
    }).join('');
  }
  function md(text) {
    const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
    let html = '', list = null;
    const para = [];
    const flush = () => { if (para.length) { html += '<p>' + para.map(inlineMd).join('<br>') + '</p>'; para.length = 0; } };
    const close = () => { if (list) { html += '</' + list + '>'; list = null; } };
    for (const raw of lines) {
      const l = raw.replace(/\s+$/, '');
      let m;
      if ((m = l.match(/^\s*[-•]\s+(.*)$/)) || (m = l.match(/^\s*\*\s+(.*)$/))) {
        flush(); if (list !== 'ul') { close(); html += '<ul>'; list = 'ul'; }
        html += '<li>' + inlineMd(m[1]) + '</li>';
      } else if ((m = l.match(/^\s*\d+[.)]\s+(.*)$/))) {
        flush(); if (list !== 'ol') { close(); html += '<ol>'; list = 'ol'; }
        html += '<li>' + inlineMd(m[1]) + '</li>';
      } else if (!l.trim()) { flush(); close(); }
      else { close(); para.push(l); }
    }
    flush(); close();
    return html;
  }
  const plain = t => String(t == null ? '' : t).replace(/[*`]/g, '').replace(/\s+/g, ' ').trim();

  /* ---------- quiz and progress ---------- */
  function normMulti(v) {
    if (!Array.isArray(v)) v = Number.isInteger(v) ? [v] : [];
    return [...new Set(v.filter(Number.isInteger))].sort((a, b) => a - b);
  }
  function isCorrect(item, response) {
    if (item.kind === 'truefalse') return response === item.answer;
    if (item.kind === 'multi') {
      const a = normMulti(response), b = normMulti(item.answer);
      return a.length === b.length && a.every((x, i) => x === b[i]);
    }
    return response === item.answer;
  }
  function shuffled(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  /* rec.res: string of 0/1, newest last. "To review" = last answer wrong or success below 70 %. */
  function isWeak(rec) {
    if (!rec || !rec.n) return false;
    return String(rec.res || '').slice(-1) === '0' || rec.ok / rec.n < 0.7;
  }
  function nextRecord(prev, ok, day) {
    const p = prev && prev.n ? prev : { n: 0, ok: 0, res: '' };
    return { n: p.n + 1, ok: p.ok + (ok ? 1 : 0), res: (String(p.res || '') + (ok ? '1' : '0')).slice(-8), last: day };
  }

  /* ---------- icons (inline, no network) ---------- */
  const ICONS = {
    library: '<rect x="3.5" y="9" width="17" height="11.5" rx="2.5"/><path d="M6 5.75h12M8.5 2.75h7"/>',
    star: '<path d="M12 3.3l2.6 5.4 5.9.8-4.3 4.1 1.1 5.9L12 16.7l-5.3 2.8 1.1-5.9-4.3-4.1 5.9-.8z"/>',
    sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    chev: '<path d="M9 5l7 7-7 7"/>',
    down: '<path d="M5 9l7 7 7-7"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    undo: '<path d="M9 6L4 11l5 5"/><path d="M4.5 11H15a5 5 0 010 10h-3"/>',
    pencil: '<path d="M4 20l1-4.5L16.5 4a2.1 2.1 0 013 3L8 18.5z"/><path d="M14.5 6l3.5 3.5"/>',
    trash: '<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13"/>',
    cards: '<rect x="3" y="7.5" width="14" height="12.5" rx="2.5"/><path d="M7 4.5h11A2.5 2.5 0 0120.5 7v10"/>',
    quiz: '<circle cx="12" cy="12" r="8.5"/><path d="M9.6 9.6a2.5 2.5 0 114 2c-.9.6-1.6 1.1-1.6 2.2"/><path d="M12 16.9h.01"/>',
    folder: '<path d="M3.5 7.5a2 2 0 012-2h4l2 2h7a2 2 0 012 2v8a2 2 0 01-2 2h-13a2 2 0 01-2-2z"/>',
    folderPlus: '<path d="M3.5 7.5a2 2 0 012-2h4l2 2h7a2 2 0 012 2v8a2 2 0 01-2 2h-13a2 2 0 01-2-2z"/><path d="M12 11v5M9.5 13.5h5"/>',
    inbox: '<path d="M4 13.5l2.2-7.2A2 2 0 018.1 5h7.8a2 2 0 011.9 1.3l2.2 7.2V18a2 2 0 01-2 2H6a2 2 0 01-2-2z"/><path d="M4 13.5h4.5l1 2h5l1-2H20"/>',
    stack: '<path d="M12 3.5l8.5 4.5L12 12.5 3.5 8z"/><path d="M3.5 12L12 16.5 20.5 12M3.5 16L12 20.5 20.5 16"/>',
    refresh: '<path d="M19.5 12a7.5 7.5 0 11-2.2-5.3"/><path d="M19.5 4.5v4.2h-4.2"/>',
    shuffle: '<path d="M4 7h3c2 0 3 1 4.5 3.5S14.5 17 16.5 17H20M4 17h3c1.2 0 2-.4 2.8-1.2M13.8 8C14.6 7.4 15.5 7 16.5 7H20M17.5 4.5L20 7l-2.5 2.5M17.5 14.5L20 17l-2.5 2.5"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    bulb: '<path d="M9.5 18h5M10.5 21h3"/><path d="M12 3a6 6 0 00-3.6 10.8c.6.5 1.1 1.2 1.1 2V16h5v-.2c0-.8.5-1.5 1.1-2A6 6 0 0012 3z"/>',
    alert: '<path d="M12 4L2.8 19.5h18.4z"/><path d="M12 10v4.5M12 17.2h.01"/>',
    download: '<path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14"/>',
    upload: '<path d="M12 15V4M7.5 8.5L12 4l4.5 4.5M5 19.5h14"/>',
    swap: '<path d="M7 4L3.5 7.5 7 11M3.5 7.5H17M17 13l3.5 3.5L17 20M20.5 16.5H7"/>',
    target: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r=".9"/>',
    doc: '<path d="M6 3.5h8l4 4V20a.5.5 0 01-.5.5h-11A.5.5 0 016 20z"/><path d="M14 3.5V8h4"/>',
    info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.8h.01"/>',
    play: '<path d="M8 5.5v13l10-6.5z"/>',
    timer: '<circle cx="12" cy="13" r="7.5"/><path d="M12 9.5V13l2.5 1.5M9.5 2.5h5"/>',
    more: '<circle cx="5.5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18.5" cy="12" r="1.3"/>',
    sparkle: '<path d="M12 3.5l1.8 5.2 5.2 1.8-5.2 1.8L12 17.5l-1.8-5.2L5 10.5l5.2-1.8z"/><path d="M18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/>',
    copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2.2"/><path d="M15.5 8.5V6a1.5 1.5 0 00-1.5-1.5H6A1.5 1.5 0 004.5 6v8A1.5 1.5 0 006 15.5h2.5"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8.5-8.5M16.5 6.5l2.5 2.5M14.5 8.5l2 2"/>',
    plug: '<path d="M9 3.5v4M15 3.5v4M6.5 7.5h11v3a5.5 5.5 0 01-11 0zM12 16v4.5"/>',
    book: '<path d="M4.5 5.5A2 2 0 016.5 3.5H19v15H6.5a2 2 0 00-2 2z"/><path d="M4.5 20.5v-15M8.5 7.5h6.5"/>',
    tag: '<path d="M3.5 12.2V4.5a1 1 0 011-1h7.7l8.3 8.3a1.5 1.5 0 010 2.1l-6.2 6.2a1.5 1.5 0 01-2.1 0z"/><circle cx="8" cy="8" r="1.4"/>',
    link: '<path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1"/>',
    up: '<path d="M5 15l7-7 7 7"/>',
    move: '<path d="M3.5 7.5a2 2 0 012-2h4l2 2h7a2 2 0 012 2v8a2 2 0 01-2 2h-13a2 2 0 01-2-2z"/><path d="M9 13.5h6M13 11l2.5 2.5L13 16"/>'
  };
  const icon = (n, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n] || ''}</svg>`;

  root.U = { ymd, today, parseYmd, normText, naturalCompare, esc, inlineMd, md, plain, normMulti, isCorrect, shuffled, isWeak, nextRecord, icon };
})(window);
