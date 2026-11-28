/* Development only: a fake Tauri backend kept in memory, to try the interface in a normal browser.
   Open dev/mock.html through a local web server (see README). Not shipped with the app. */
'use strict';
(function () {
  let now = Date.now();
  const tick = () => ++now;
  let n = 0;
  const id = p => p + (++n).toString(36) + Math.random().toString(36).slice(2, 5);
  const db = {
    collections: [
      { id: 'c1', parent: null, name: 'Semestre 3', pos: 0 },
      { id: 'c2', parent: 'c1', name: 'Marketing', pos: 0 },
      { id: 'c3', parent: 'c1', name: 'Comptabilité', pos: 1 }
    ],
    decks: [
      { key: 'mkt-cards', type: 'flashcards', title: 'Mix marketing', subject: 'Marketing – Chapitre 3', collection: 'c2', tags: ['examen'], extra: {}, created: now - 9e7, updated: now - 5e6, opened: now - 1e6,
        items: [
          { id: 'c001', front: 'Que désignent les **4P** ?', back: 'Produit, Prix, Place, Promotion.' },
          { id: 'c002', front: 'Positionnement', back: 'La place qu’une marque veut occuper dans l’esprit des clients.' },
          { id: 'c003', front: 'Segmentation', back: '- Découper le marché\n- en groupes homogènes' }
        ] },
      { key: 'mkt-quiz', type: 'quiz', title: 'Quiz marketing', subject: 'Marketing – Chapitre 3', collection: 'c2', tags: ['examen', 'quiz'], extra: {}, created: now - 9e7, updated: now - 4e6, opened: 0,
        items: [
          { id: 'q001', kind: 'single', question: 'Lequel n’est pas un des 4P ?', options: ['Produit', 'Prix', 'Personnel', 'Promotion'], answer: 2, explanation: 'Les 4P sont Produit, Prix, Place, Promotion.' },
          { id: 'q002', kind: 'multi', question: 'Quels éléments relèvent de la promotion ?', options: ['Publicité', 'Packaging', 'Relations presse'], answer: [0, 2] },
          { id: 'q003', kind: 'truefalse', question: 'Le prix fait partie du mix marketing.', answer: true, source: 'Slides 3, p. 4' }
        ] },
      { key: 'compta', type: 'flashcards', title: 'Bilan et compte de résultat', subject: '', collection: 'c3', tags: [], extra: {}, created: now - 8e7, updated: now - 8e7, opened: 0,
        items: [{ id: 'c001', front: 'Actif', back: 'Ce que l’entreprise possède.' }] },
      { key: 'vrac', type: 'quiz', title: 'Culture générale', subject: '', collection: null, tags: [], extra: {}, created: now - 7e7, updated: now - 7e7, opened: 0,
        items: [{ id: 'q001', kind: 'single', question: 'Capitale de la Suisse ?', options: ['Zurich', 'Berne', 'Genève'], answer: 1 }] }
    ],
    progress: { 'mkt-cards|c001': { n: 2, ok: 2, res: '11', last: '2026-11-27', t: now }, 'mkt-cards|c002': { n: 1, ok: 0, res: '0', last: '2026-11-27', t: now } },
    fav: { 'mkt-quiz|q002': now },
    attempts: { 'mkt-quiz': [{ ts: now - 2e6, d: '2026-11-26', sc: 2, n: 3, mode: 'all', ms: 65000 }] },
    sessions: {}, settings: {}
  };
  const deck = k => { const d = db.decks.find(x => x.key === k); if (!d) throw 'deck_not_found'; return d; };
  let key = { set: false, storage: null };
  let dv = 1;
  const clone = v => JSON.parse(JSON.stringify(v));
  const sample = (title, type) => ({ format: 2, type, title, subject: 'Importé', items: type === 'quiz'
    ? [{ id: 'q001', kind: 'single', question: 'Question importée ?', options: ['A', 'B'], answer: 0 }]
    : [{ id: 'c001', front: 'Recto importé', back: 'Verso importé' }, { id: 'c002', front: 'Deuxième', back: 'carte' }] });
  const cmds = {
    load_all: () => clone(db),
    data_version: () => dv,
    app_info: () => ({ version: '1.0.0-mock', dataDir: 'C:/mock', dbPath: 'C:/mock/revisio.db', os: 'windows' }),
    open_data_dir: () => null,
    create_collection: ({ name, parent }) => { if (!name) throw 'name_empty'; const c = { id: id('c'), parent: parent || null, name, pos: 99 }; db.collections.push(c); return c.id; },
    rename_collection: ({ id: cid, name }) => { db.collections.find(c => c.id === cid).name = name; },
    move_collection: ({ id: cid, parent }) => { db.collections.find(c => c.id === cid).parent = parent; },
    reorder_collection: () => null,
    delete_collection: ({ id: cid }) => {
      const c = db.collections.find(x => x.id === cid);
      db.collections.forEach(x => { if (x.parent === cid) x.parent = c.parent; });
      db.decks.forEach(d => { if (d.collection === cid) d.collection = c.parent; });
      db.collections = db.collections.filter(x => x.id !== cid);
    },
    create_deck: ({ kind, title, subject, collection, tags }) => { const k = id('d'); db.decks.push({ key: k, type: kind, title, subject, collection, tags, extra: {}, created: tick(), updated: now, opened: now, items: [] }); return k; },
    update_deck: ({ key: k, title, subject, collection, tags }) => Object.assign(deck(k), { title, subject, collection, tags, updated: tick() }),
    delete_deck: ({ key: k }) => { db.decks = db.decks.filter(d => d.key !== k); },
    duplicate_deck: ({ key: k, title }) => { const d = clone(deck(k)); d.key = id('d'); d.title = title; db.decks.push(d); return d.key; },
    move_decks: ({ keys, collection }) => keys.forEach(k => { deck(k).collection = collection; }),
    touch_deck: ({ key: k }) => { deck(k).opened = tick(); },
    save_item: ({ key: k, item }) => {
      const d = deck(k);
      if (d.type === 'flashcards' && (!item.front || !item.back)) throw item.front ? 'back_empty' : 'front_empty';
      if (item.id) { const i = d.items.findIndex(x => x.id === item.id); if (i >= 0) { d.items[i] = item; return item; } }
      item.id = (d.type === 'quiz' ? 'q' : 'c') + String(d.items.length + 1).padStart(3, '0');
      d.items.push(item);
      return item;
    },
    delete_item: ({ key: k, id: iid }) => { const d = deck(k); d.items = d.items.filter(x => x.id !== iid); },
    set_progress: ({ itemRef, data }) => { if (data) db.progress[itemRef] = data; else delete db.progress[itemRef]; },
    reset_deck_progress: ({ key: k }) => { for (const r of Object.keys(db.progress)) if (r.startsWith(k + '|')) delete db.progress[r]; },
    set_fav: ({ itemRef, on }) => { if (on) db.fav[itemRef] = now; else delete db.fav[itemRef]; },
    add_attempt: ({ key: k, data }) => { (db.attempts[k] = db.attempts[k] || []).push(data); },
    save_session: ({ key: k, data }) => { if (data) db.sessions[k] = data; else delete db.sessions[k]; },
    set_setting: ({ name, value }) => { db.settings[name] = value; },
    reset_all_progress: () => { db.progress = {}; db.fav = {}; db.attempts = {}; db.sessions = {}; },
    parse_files: ({ paths }) => paths.map((p, i) => i === 2
      ? { name: p, path: p, error: 'json:expected value at line 1', deck: null, kind: '', title: '', subject: '', count: 0, invalid: [], issues: [], src: '', conflict: null }
      : { name: p, path: p, error: null, deck: Object.assign(sample('Deck ' + (i + 1), i ? 'quiz' : 'flashcards'), i ? {} : { id: 'mkt-cards' }), kind: i ? 'quiz' : 'flashcards', title: 'Deck ' + (i + 1), subject: 'Importé', count: i ? 1 : 2, invalid: i ? [{ index: 3, id: 'q004', code: 'options_lt2' }] : [], issues: [], src: i ? 'skill-quiz' : 'v2', conflict: i ? null : 'Mix marketing' }),
    import_decks: ({ decks, collection, tags }) => decks.map(r => {
      const d = r.deck;
      let k = d.id && r.mode !== 'copy' ? d.id : id('d');
      if (r.mode === 'replace' && db.decks.some(x => x.key === k)) { Object.assign(deck(k), { title: r.title, items: d.items }); return k; }
      if (db.decks.some(x => x.key === k)) k = id('d');
      db.decks.push({ key: k, type: d.type, title: r.title || d.title, subject: d.subject, collection, tags, extra: {}, created: tick(), updated: now, opened: 0, items: d.items });
      return k;
    }),
    deck_json: ({ key: k }) => JSON.stringify(deck(k), null, 2),
    export_deck: () => null, export_collection: () => 3, export_backup: () => null, import_backup: () => 2,
    api_key_status: () => key,
    set_api_key: () => { key = { set: true, storage: 'keychain' }; return 'keychain'; },
    clear_api_key: () => { key = { set: false, storage: null }; },
    test_api_key: ({ key: k }) => { if (k && k.includes('bad')) throw 'api_key_invalid'; },
    claude_generate: async () => {
      for (const [phase, chars] of [['thinking', 0], ['writing', 1200], ['writing', 4800], ['checking', 6000]]) {
        await new Promise(r => setTimeout(r, 500));
        listeners['gen-progress'] && listeners['gen-progress'].forEach(f => f({ payload: { phase, chars } }));
      }
      return [
        { name: 'cours.pdf', path: 'C:/cours.pdf', error: null, deck: sample('Chapitre 1 – Bases', 'flashcards'), kind: 'flashcards', title: 'Chapitre 1 – Bases', subject: 'Cours', count: 2, invalid: [], issues: [], src: 'v2', conflict: null },
        { name: 'cours.pdf', path: 'C:/cours.pdf', error: null, deck: sample('Chapitre 1 – Quiz', 'quiz'), kind: 'quiz', title: 'Chapitre 1 – Quiz', subject: 'Cours', count: 1, invalid: [], issues: [], src: 'v2', conflict: null }
      ];
    },
    claude_cancel: () => null,
    claude_desktop_status: () => ({ found: true, installed: false, current: false, path: 'C:/Users/me/AppData/Roaming/Claude/claude_desktop_config.json' }),
    claude_desktop_install: () => 'ok', claude_desktop_remove: () => null,
    claude_desktop_snippet: () => '{ "mcpServers": { "revisio": { "command": "revisio.exe", "args": ["--mcp"] } } }',
    'plugin:dialog|open': ({ options }) => (options.directory ? 'C:/export' : options.multiple ? ['a.json', 'b.json', 'c.json'] : 'C:/cours.pdf'),
    'plugin:dialog|save': () => 'C:/out.json',
    'plugin:opener|open_url': () => null
  };
  const listeners = {};
  window.__mockDb = db;
  window.__mockBump = () => { dv++; };
  window.__TAURI__ = {
    core: {
      invoke: async (cmd, args) => {
        const f = cmds[cmd];
        if (!f) { console.warn('mock: unknown command', cmd); throw 'unknown command ' + cmd; }
        return f(args || {});
      }
    },
    event: { listen: async (name, fn) => { (listeners[name] = listeners[name] || []).push(fn); return () => {}; } }
  };
  window.__mockEmit = (name, payload) => (listeners[name] || []).forEach(f => f({ payload }));
})();
