'use strict';

// ─── bibweb 静的モード ────────────────────────────────────────────────────────
// GitHub Pages など、Python のサーバーなしで bibweb の画面を動かすためのバックエンド。
// app.js がサーバーに送る /api/... の要求を、ここで sql.js（ブラウザの中の SQLite）に
// 対して処理し、サーバーと同じ形の Response を返す（app.js の apiFetch が呼ぶ）。
//
// - DB はブラウザの IndexedDB に保存し、次に開いたときはそこから読み込む。
//   サーバーには一切送らない。
// - 画面から DB を開く（差し替え）・保存（ダウンロード）・空の DB から始めることができる。
// - 別の DB との統合（bibdb import / dedup）はしない。必要ならメインの bibweb と bibdb を使う。
// - local_extras（DB の置き場所に紐づくローカルのパス）は扱わない（get_entry は常に空）。
// - 図表メモの画像の PNG パレット削減（サーバーでは Pillow）はしない。貼った画像をそのまま保存する。
//
// 処理の中身は bibweb（Python）の同名の関数を写したもの。サーバー側を変えたら、ここも揃える。

(function () {
  const SQL_JS_BASE = 'https://cdn.jsdelivr.net/npm/sql.js@1.12.0/dist/';
  const IDB_NAME = 'bibweb-static';
  const IDB_STORE = 'db';
  const IDB_KEY = 'current';
  const TAB_ID = Math.random().toString(36).slice(2);

  // 新しい空の DB と、選んだエントリの .db 書き出しに使うスキーマ（bibweb の _BIBDB_SCHEMA と同じ）
  const BIBDB_SCHEMA = `
CREATE TABLE entries (
    id         INTEGER  PRIMARY KEY AUTOINCREMENT,
    cite_key   TEXT     UNIQUE NOT NULL,
    entry_type TEXT     NOT NULL,
    added_at   DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE fields (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id    INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    field_key   TEXT    NOT NULL,
    field_value TEXT,
    UNIQUE(entry_id, field_key)
);
CREATE TABLE extras (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id    INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    extra_key   TEXT    NOT NULL,
    extra_value TEXT,
    note        TEXT
);
CREATE TABLE figure_notes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id    INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    label       TEXT,
    memo        TEXT,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE figure_images (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    figure_id   INTEGER NOT NULL REFERENCES figure_notes(id) ON DELETE CASCADE,
    image_data  BLOB    NOT NULL,
    image_mime  TEXT,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

  let SQL = null;   // sql.js のモジュール
  let db = null;    // 開いている DB（SQL.Database）

  // 画面に出す状態（Vue の reactive。app.js のテンプレートから読む）
  const state = Vue.reactive({
    name: '',          // DB の名前（開いたファイル名。空の DB は「新しい DB」）
    modifiedAt: null,  // 最後に変更した時刻（ISO）
    savedAt: null,     // 最後にファイルに保存（ダウンロード）した時刻（ISO）
    persistError: '',  // ブラウザへの保存に失敗したときの内容
    stale: false,      // 別のタブで DB が変わった
  });
  const dirty = Vue.computed(() =>
    !!state.modifiedAt && (!state.savedAt || state.modifiedAt > state.savedAt));

  // ── IndexedDB ────────────────────────────────────────────────────────────
  function idbOpen() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbGet() {
    const idb = await idbOpen();
    try {
      return await new Promise((resolve, reject) => {
        const req = idb.transaction(IDB_STORE).objectStore(IDB_STORE).get(IDB_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } finally { idb.close(); }
  }
  async function idbPut(record) {
    const idb = await idbOpen();
    try {
      await new Promise((resolve, reject) => {
        const tx = idb.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(record, IDB_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally { idb.close(); }
  }

  // ── 別のタブとの行き違い ─────────────────────────────────────────────────
  // 同じブラウザの 2 つのタブがそれぞれ DB を持つと、あとで保存した方だけが残る。
  // 片方が変えたら、もう片方には再読み込みを求める（app.js の「再起動されました」と同じ扱い）。
  const channel = ('BroadcastChannel' in window) ? new BroadcastChannel('bibweb-static') : null;
  if (channel) {
    channel.onmessage = (ev) => {
      if (ev.data && ev.data.tab !== TAB_ID) state.stale = true;
    };
  }

  // ── ブラウザへの保存 ─────────────────────────────────────────────────────
  // 書き込みのたびに DB 全体を IndexedDB に書く（少し待って、続けて来た書き込みはまとめる）。
  let persistTimer = null;
  let persistChain = Promise.resolve();
  function schedulePersist() {
    state.modifiedAt = new Date().toISOString();
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persistNow, 300);
  }
  function persistNow() {
    clearTimeout(persistTimer);
    persistTimer = null;
    const record = {
      data: db.export(),
      name: state.name,
      modifiedAt: state.modifiedAt,
      savedAt: state.savedAt,
    };
    persistChain = persistChain.then(() => idbPut(record)).then(() => {
      state.persistError = '';
      if (channel) channel.postMessage({ tab: TAB_ID });
    }).catch((e) => {
      state.persistError = String(e && e.message || e);
    });
    return persistChain;
  }
  // タブを閉じる・隠すときに、待っている保存を済ませる
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && persistTimer) persistNow();
  });
  window.addEventListener('pagehide', () => { if (persistTimer) persistNow(); });

  // ── DB の用意 ────────────────────────────────────────────────────────────
  function tableExists(name) {
    return one("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", [name]) !== null;
  }
  function columnExists(table, column) {
    return all(`PRAGMA table_info(${table})`).some(c => c.name === column);
  }
  // bibdb の DB かを確かめ、古い DB に足りないテーブル・列を足す
  // （サーバーの ensure_figure_notes_table と、README の「既存 DB への追加が必要」の note 列）
  function prepareDb(d) {
    const prev = db;
    db = d;
    try {
      for (const t of ['entries', 'fields', 'extras']) {
        if (!tableExists(t)) throw new Error(`bibdb の DB ではありません（${t} テーブルがありません）`);
      }
      if (!columnExists('extras', 'note')) db.run('ALTER TABLE extras ADD COLUMN note TEXT');
      db.run(`CREATE TABLE IF NOT EXISTS figure_notes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                entry_id INTEGER NOT NULL,
                label TEXT,
                memo TEXT,
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(entry_id) REFERENCES entries(id) ON DELETE CASCADE
              )`);
      db.run(`CREATE TABLE IF NOT EXISTS figure_images (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                figure_id INTEGER NOT NULL,
                image_data BLOB NOT NULL,
                image_mime TEXT,
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(figure_id) REFERENCES figure_notes(id) ON DELETE CASCADE
              )`);
    } catch (e) {
      db = prev;
      throw e;
    }
  }

  function newEmptyDb() {
    const d = new SQL.Database();
    d.run(BIBDB_SCHEMA);
    return d;
  }

  async function init() {
    SQL = await initSqlJs({ locateFile: f => SQL_JS_BASE + f });
    let record = null;
    try { record = await idbGet(); } catch (e) { state.persistError = String(e && e.message || e); }
    if (record && record.data) {
      prepareDb(new SQL.Database(record.data));
      state.name = record.name || '';
      state.modifiedAt = record.modifiedAt || null;
      state.savedAt = record.savedAt || null;
    } else {
      prepareDb(newEmptyDb());
      state.name = '';
    }
    // ブラウザの容量が足りなくなったときに、保存した DB を勝手に消さないよう頼む
    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(() => {});
    }
  }

  // ── SQL の小道具 ─────────────────────────────────────────────────────────
  function all(sql, params = []) {
    const st = db.prepare(sql);
    try {
      st.bind(params);
      const rows = [];
      while (st.step()) rows.push(st.getAsObject());
      return rows;
    } finally { st.free(); }
  }
  function one(sql, params = []) {
    const rows = all(sql, params);
    return rows.length ? rows[0] : null;
  }
  function run(sql, params = []) {
    db.run(sql, params);
  }
  function lastId() {
    return one('SELECT last_insert_rowid() AS id').id;
  }
  // 書き込みを 1 つのトランザクションにまとめる（サーバーの with get_conn(...) と同じ）
  function tx(fn) {
    db.run('BEGIN');
    try {
      const r = fn();
      db.run('COMMIT');
      schedulePersist();
      return r;
    } catch (e) {
      db.run('ROLLBACK');
      throw e;
    }
  }
  function isUnique(e) {
    return /UNIQUE constraint failed/.test(String(e && e.message || e));
  }
  function entryId(citeKey) {
    const r = one('SELECT id FROM entries WHERE cite_key = ?', [citeKey]);
    return r ? r.id : null;
  }

  // ── 一覧の並び（bibweb の _sort_name・_entry_sort_key と同じ） ─────────────
  const CJK_RE = /[぀-ヿ一-鿿･-ﾟ]/;
  function sortName(e) {
    const yomi = (e.yomi || '').trim();
    if (yomi) return yomi;
    const author = (e.author || '').trim();
    if (!author) return '';
    const first = author.split(/\s+and\s+/i)[0].trim();
    let last;
    if (first.includes(',')) {
      last = first.split(',', 1)[0].trim();
    } else {
      const parts = first.split(/\s+/).filter(Boolean);
      last = parts.length ? parts[parts.length - 1] : first;
    }
    if (CJK_RE.test(last)) return last;
    return last.toLowerCase().replace(/[^a-z0-9]/g, '');
  }
  function sortKey(e) {
    return [sortName(e), e.year || '9999',
            (e.title || '').toLowerCase().replace(/[^a-z0-9]/g, '')];
  }
  // Python の文字列比較（コードポイント順）に合わせる
  function cmpStr(a, b) {
    const A = Array.from(a), B = Array.from(b);
    const n = Math.min(A.length, B.length);
    for (let i = 0; i < n; i++) {
      const d = A[i].codePointAt(0) - B[i].codePointAt(0);
      if (d) return d;
    }
    return A.length - B.length;
  }
  function cmpKey(a, b) {
    for (let i = 0; i < a.length; i++) {
      const d = cmpStr(a[i], b[i]);
      if (d) return d;
    }
    return 0;
  }

  // ── 処理（bibweb の同名の関数を写したもの） ───────────────────────────────
  const ENTRY_SUMMARY_SQL = `
    SELECT e.id, e.cite_key, e.entry_type, e.added_at,
           MAX(CASE WHEN f.field_key = 'title'    THEN f.field_value END) AS title,
           MAX(CASE WHEN f.field_key = 'author'   THEN f.field_value END) AS author,
           MAX(CASE WHEN f.field_key = 'year'     THEN f.field_value END) AS year,
           MAX(CASE WHEN f.field_key = 'yomi'     THEN f.field_value END) AS yomi,
           MAX(CASE WHEN f.field_key = 'language' THEN f.field_value END) AS language,
           MAX(CASE WHEN f.field_key = 'doi'      THEN f.field_value END) AS doi,
           MAX(CASE WHEN f.field_key = 'journal'  THEN f.field_value END) AS journal
    FROM entries e
    LEFT JOIN fields f ON f.entry_id = e.id
  `;

  // 優先度（extras の priority）: 行がない・整数でないものは 0、2 行以上なら大きいもの
  function parsePriority(values) {
    const nums = values.filter(v => /^\s*[+-]?[0-9]{1,9}\s*$/.test(v ?? '')).map(v => parseInt(v, 10));
    return nums.length ? Math.max(...nums) : 0;
  }

  function listEntries() {
    const entries = all(ENTRY_SUMMARY_SQL + ' GROUP BY e.id');
    const tagsById = new Map();
    for (const r of all("SELECT entry_id, extra_value FROM extras WHERE extra_key = 'tags'")) {
      if (!tagsById.has(r.entry_id)) tagsById.set(r.entry_id, []);
      tagsById.get(r.entry_id).push(r.extra_value);
    }
    for (const e of entries) e.tags = (tagsById.get(e.id) || []).sort(cmpStr);
    const prioById = new Map();
    for (const r of all("SELECT entry_id, extra_value FROM extras WHERE extra_key = 'priority'")) {
      if (!prioById.has(r.entry_id)) prioById.set(r.entry_id, []);
      prioById.get(r.entry_id).push(r.extra_value);
    }
    for (const e of entries) e.priority = parsePriority(prioById.get(e.id) || []);
    const keyed = entries.map(e => [sortKey(e), e]);
    keyed.sort((a, b) => cmpKey(a[0], b[0]));
    return keyed.map(x => x[1]);
  }

  function getEntrySummary(citeKey) {
    const e = one(ENTRY_SUMMARY_SQL + ' WHERE e.cite_key = ? GROUP BY e.id', [citeKey]);
    if (!e) return null;
    e.tags = all("SELECT extra_value FROM extras WHERE entry_id = ? AND extra_key = 'tags'", [e.id])
      .map(r => r.extra_value).sort(cmpStr);
    e.priority = parsePriority(
      all("SELECT extra_value FROM extras WHERE entry_id = ? AND extra_key = 'priority'", [e.id])
        .map(r => r.extra_value));
    return e;
  }

  function getEntry(citeKey) {
    const e = one('SELECT * FROM entries WHERE cite_key = ?', [citeKey]);
    if (!e) return null;
    e.fields = all('SELECT id, field_key, field_value FROM fields WHERE entry_id = ? ORDER BY field_key', [e.id]);
    e.extras = all('SELECT id, extra_key, extra_value, note FROM extras WHERE entry_id = ? ORDER BY extra_key', [e.id]);
    e.local_extras = [];  // 静的モードでは扱わない
    return e;
  }

  function exportBib(keys) {
    const blocks = [];
    for (const key of keys) {
      const row = one('SELECT * FROM entries WHERE cite_key = ?', [key]);
      if (!row) continue;
      const lines = [`@${row.entry_type}{${row.cite_key},`];
      for (const f of all('SELECT field_key, field_value FROM fields WHERE entry_id = ?', [row.id])) {
        lines.push(`  ${f.field_key} = {${f.field_value}},`);
      }
      lines.push('}');
      blocks.push(lines.join('\n'));
    }
    return blocks.join('\n\n');
  }

  function exportDb(keys) {
    const dst = new SQL.Database();
    try {
      dst.run(BIBDB_SCHEMA);
      dst.run('BEGIN');
      for (const key of keys) {
        const row = one('SELECT * FROM entries WHERE cite_key = ?', [key]);
        if (!row) continue;
        dst.run('INSERT INTO entries (id, cite_key, entry_type, added_at) VALUES (?, ?, ?, ?)',
                [row.id, row.cite_key, row.entry_type, row.added_at]);
        for (const f of all('SELECT field_key, field_value FROM fields WHERE entry_id = ?', [row.id])) {
          dst.run('INSERT INTO fields (entry_id, field_key, field_value) VALUES (?, ?, ?)',
                  [row.id, f.field_key, f.field_value]);
        }
        for (const x of all('SELECT extra_key, extra_value, note FROM extras WHERE entry_id = ?', [row.id])) {
          dst.run('INSERT INTO extras (entry_id, extra_key, extra_value, note) VALUES (?, ?, ?, ?)',
                  [row.id, x.extra_key, x.extra_value, x.note]);
        }
        for (const fn of all('SELECT id, label, memo, sort_order, created_at FROM figure_notes ' +
                             'WHERE entry_id = ? ORDER BY sort_order, id', [row.id])) {
          dst.run('INSERT INTO figure_notes (entry_id, label, memo, sort_order, created_at) VALUES (?, ?, ?, ?, ?)',
                  [row.id, fn.label, fn.memo, fn.sort_order, fn.created_at]);
          const noteId = dst.exec('SELECT last_insert_rowid()')[0].values[0][0];
          for (const im of all('SELECT image_data, image_mime, sort_order, created_at FROM figure_images ' +
                               'WHERE figure_id = ? ORDER BY sort_order, id', [fn.id])) {
            dst.run('INSERT INTO figure_images (figure_id, image_data, image_mime, sort_order, created_at) ' +
                    'VALUES (?, ?, ?, ?, ?)',
                    [noteId, im.image_data, im.image_mime, im.sort_order, im.created_at]);
          }
        }
      }
      dst.run('COMMIT');
      return dst.export();
    } finally { dst.close(); }
  }

  function updateField(citeKey, fieldKey, value) {
    return tx(() => {
      const id = entryId(citeKey);
      if (id === null) return false;
      run('UPDATE fields SET field_value = ? WHERE entry_id = ? AND field_key = ?', [value, id, fieldKey]);
      return true;
    });
  }
  function deleteField(citeKey, fieldKey) {
    return tx(() => {
      const id = entryId(citeKey);
      if (id === null) return false;
      run('DELETE FROM fields WHERE entry_id = ? AND field_key = ?', [id, fieldKey]);
      return true;
    });
  }
  function addField(citeKey, fieldKey, value) {
    const id = entryId(citeKey);
    if (id === null) return [false, 'Entry not found'];
    try {
      tx(() => run('INSERT INTO fields (entry_id, field_key, field_value) VALUES (?, ?, ?)', [id, fieldKey, value]));
      return [true, null];
    } catch (e) {
      if (isUnique(e)) return [false, `Field '${fieldKey}' already exists`];
      throw e;
    }
  }
  function createEntry(citeKey, entryType, fields) {
    try {
      tx(() => {
        run('INSERT INTO entries (cite_key, entry_type) VALUES (?, ?)', [citeKey, entryType]);
        const id = lastId();
        for (const [k, v] of Object.entries(fields)) {
          run('INSERT INTO fields (entry_id, field_key, field_value) VALUES (?, ?, ?)', [id, k, v]);
        }
      });
      return [true, null];
    } catch (e) {
      if (isUnique(e)) return [false, `citekey '${citeKey}' はすでに存在します`];
      throw e;
    }
  }
  function updateExtra(id, value, note) {
    return tx(() => { run('UPDATE extras SET extra_value = ?, note = ? WHERE id = ?', [value, note, id]); return true; });
  }
  function deleteExtra(id) {
    return tx(() => { run('DELETE FROM extras WHERE id = ?', [id]); return true; });
  }
  function addExtra(citeKey, key, value, note) {
    return tx(() => {
      const id = entryId(citeKey);
      if (id === null) return false;
      run('INSERT INTO extras (entry_id, extra_key, extra_value, note) VALUES (?, ?, ?, ?)', [id, key, value, note]);
      return true;
    });
  }

  function listFigureNotes(citeKey) {
    const id = entryId(citeKey);
    if (id === null) return null;
    const notes = all('SELECT id, label, memo, sort_order, created_at FROM figure_notes ' +
                      'WHERE entry_id = ? ORDER BY sort_order, id', [id]);
    for (const n of notes) {
      n.images = all('SELECT id, image_mime FROM figure_images WHERE figure_id = ? ORDER BY sort_order, id', [n.id]);
    }
    return notes;
  }
  function addFigureNote(citeKey, label, memo, imageBytes, imageMime) {
    return tx(() => {
      const id = entryId(citeKey);
      if (id === null) return [false, null];
      const max = one('SELECT MAX(sort_order) AS m FROM figure_notes WHERE entry_id = ?', [id]).m;
      run('INSERT INTO figure_notes (entry_id, label, memo, sort_order) VALUES (?, ?, ?, ?)',
          [id, label, memo, max === null ? 0 : max + 1]);
      const noteId = lastId();
      if (imageBytes) {
        run('INSERT INTO figure_images (figure_id, image_data, image_mime, sort_order) VALUES (?, ?, ?, 0)',
            [noteId, imageBytes, imageMime]);
      }
      return [true, noteId];
    });
  }
  function addFigureImage(noteId, imageBytes, imageMime) {
    return tx(() => {
      if (!one('SELECT 1 AS x FROM figure_notes WHERE id = ?', [noteId])) return [false, null];
      const max = one('SELECT MAX(sort_order) AS m FROM figure_images WHERE figure_id = ?', [noteId]).m;
      run('INSERT INTO figure_images (figure_id, image_data, image_mime, sort_order) VALUES (?, ?, ?, ?)',
          [noteId, imageBytes, imageMime, max === null ? 0 : max + 1]);
      return [true, lastId()];
    });
  }
  function deleteFigureImage(imageId) {
    return tx(() => { run('DELETE FROM figure_images WHERE id = ?', [imageId]); return true; });
  }
  function updateFigureNote(noteId, label, memo) {
    return tx(() => { run('UPDATE figure_notes SET label = ?, memo = ? WHERE id = ?', [label, memo, noteId]); return true; });
  }
  function deleteFigureNote(noteId) {
    return tx(() => {
      run('DELETE FROM figure_images WHERE figure_id = ?', [noteId]);
      run('DELETE FROM figure_notes WHERE id = ?', [noteId]);
      return true;
    });
  }
  function reorderFigureNotes(citeKey, ids) {
    return tx(() => {
      const id = entryId(citeKey);
      if (id === null) return false;
      ids.forEach((noteId, idx) => {
        run('UPDATE figure_notes SET sort_order = ? WHERE id = ? AND entry_id = ?', [idx, noteId, id]);
      });
      return true;
    });
  }

  function listTags() {
    return all("SELECT extra_value AS name, COUNT(*) AS count FROM extras WHERE extra_key = 'tags' " +
               'GROUP BY extra_value ORDER BY extra_value');
  }
  function checkTagName(name) {
    if (!name) return 'タグ名が空です';
    if (name.length > 50) return 'タグは50文字以内にしてください';
    if (name.includes(',')) return 'タグにカンマは使えません';
    return null;
  }
  function addTag(citeKey, name) {
    name = (name || '').trim();
    const err = checkTagName(name);
    if (err) return [false, err];
    const id = entryId(citeKey);
    if (id === null) return [false, 'Entry not found'];
    if (one("SELECT id FROM extras WHERE entry_id = ? AND extra_key = 'tags' AND extra_value = ?", [id, name])) {
      return [false, 'すでに同じタグが付いています'];
    }
    tx(() => run("INSERT INTO extras (entry_id, extra_key, extra_value) VALUES (?, 'tags', ?)", [id, name]));
    return [true, null];
  }
  function deleteTag(citeKey, name) {
    return tx(() => {
      const id = entryId(citeKey);
      if (id === null) return false;
      run("DELETE FROM extras WHERE entry_id = ? AND extra_key = 'tags' AND extra_value = ?", [id, name]);
      return true;
    });
  }
  function bulkAddTag(keys, name) {
    name = (name || '').trim();
    const err = checkTagName(name);
    if (err) return [false, err];
    tx(() => {
      for (const key of keys) {
        const id = entryId(key);
        if (id === null) continue;
        if (one("SELECT id FROM extras WHERE entry_id = ? AND extra_key = 'tags' AND extra_value = ?", [id, name])) continue;
        run("INSERT INTO extras (entry_id, extra_key, extra_value) VALUES (?, 'tags', ?)", [id, name]);
      }
    });
    return [true, null];
  }

  function setPriority(keys, priority) {
    if (!Number.isInteger(priority) || priority < -1 || priority > 999) {
      return [false, '優先度は -1 以上の整数にしてください'];
    }
    tx(() => {
      const wanted = new Set(keys);
      const ids = all('SELECT id, cite_key FROM entries').filter(r => wanted.has(r.cite_key)).map(r => r.id);
      // extras に entry_id の索引がなく 1 件ずつ消すと遅いので、500 件ずつまとめて消す
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        run("DELETE FROM extras WHERE extra_key = 'priority' " +
            `AND entry_id IN (${chunk.map(() => '?').join(',')})`, chunk);
      }
      if (priority !== 0) {
        for (const id of ids) {
          run("INSERT INTO extras (entry_id, extra_key, extra_value) VALUES (?, 'priority', ?)", [id, String(priority)]);
        }
      }
    });
    return [true, null];
  }

  // ── /api/... の振り分け（bibweb の do_GET・do_POST・do_PUT・do_DELETE と同じ） ─
  function json(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
  function error(status, message) {
    return json({ error: message }, status);
  }
  function decodeBase64(b64) {
    const bin = atob(b64 || '');
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function toInt(s) {
    return /^-?\d+$/.test(s) ? parseInt(s, 10) : null;
  }

  async function handle(url, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase();
    const u = new URL(url, location.href);
    const path = method === 'GET' ? (u.pathname.replace(/\/+$/, '') || '/') : u.pathname;
    const parts = path.split('/');
    const dec = s => decodeURIComponent(s);
    let body = {};
    if (opts.body) { try { body = JSON.parse(opts.body); } catch (_) { body = {}; } }

    if (method === 'GET') {
      if (path === '/api/db') return json({ path: state.name || '新しい DB' });
      if (path === '/api/tags') return json(listTags());
      if (path === '/api/entries') return json(listEntries());
      if (parts[2] === 'entries' && parts.length === 4) {
        const e = getEntry(dec(parts[3]));
        return e ? json(e) : error(404, 'Entry not found');
      }
      if (parts[2] === 'entries' && parts.length === 5 && parts[4] === 'figures') {
        const f = listFigureNotes(dec(parts[3]));
        return f === null ? error(404, 'Entry not found') : json(f);
      }
      if (parts[2] === 'entries' && parts.length === 5 && parts[4] === 'summary') {
        const s = getEntrySummary(dec(parts[3]));
        return s ? json(s) : error(404, 'Entry not found');
      }
      return error(404, 'Not found');
    }

    if (method === 'POST') {
      if (path === '/api/tags/bulk') {
        const [ok, err] = bulkAddTag(body.keys || [], body.name || '');
        return ok ? json({ ok: true }) : error(409, err);
      }
      if (path === '/api/priority') {
        const [ok, err] = setPriority(body.keys || [], body.priority);
        return ok ? json({ ok: true }) : error(400, err);
      }
      if (path === '/api/export') {
        return new Response(exportBib(body.keys || []),
          { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
      if (path === '/api/export/db') {
        return new Response(exportDb(body.keys || []),
          { status: 200, headers: { 'Content-Type': 'application/x-sqlite3' } });
      }
      if (path === '/api/entries') {
        const citeKey = (body.cite_key || '').trim();
        const entryType = (body.entry_type || '').trim();
        if (!citeKey) return error(400, 'citekey が空です');
        if (!entryType) return error(400, 'entry_type が空です');
        const [ok, err] = createEntry(citeKey, entryType, body.fields || {});
        return ok ? json({ ok: true, cite_key: citeKey }, 201) : error(409, err);
      }
      if (parts.length === 5 && parts[2] === 'entries') {
        const citeKey = dec(parts[3]);
        if (parts[4] === 'fields') {
          const [ok, err] = addField(citeKey, body.field_key || '', body.field_value || '');
          return ok ? json({ ok: true }) : error(409, err);
        }
        if (parts[4] === 'extras') {
          return json({ ok: addExtra(citeKey, body.extra_key || '', body.extra_value || '', body.note || null) });
        }
        if (parts[4] === 'tags') {
          const [ok, err] = addTag(citeKey, body.name || '');
          return ok ? json({ ok: true }) : error(409, err);
        }
        if (parts[4] === 'figures') {
          let bytes = null, mime = null;
          if (body.image_base64) {
            try { bytes = decodeBase64(body.image_base64); } catch (_) { return error(400, 'image_base64 のデコードに失敗しました'); }
            mime = body.image_mime || 'application/octet-stream';
          }
          const [ok, noteId] = addFigureNote(citeKey, body.label || '', body.memo || '', bytes, mime);
          return ok ? json({ ok: true, id: noteId }, 201) : error(404, 'Entry not found');
        }
      }
      if (parts.length === 5 && parts[2] === 'figures' && parts[4] === 'images') {
        const noteId = toInt(parts[3]);
        if (noteId === null) return error(400, 'Invalid id');
        if (!body.image_base64) return error(400, 'image_base64 が空です');
        let bytes;
        try { bytes = decodeBase64(body.image_base64); } catch (_) { return error(400, 'image_base64 のデコードに失敗しました'); }
        const [ok, imageId] = addFigureImage(noteId, bytes, body.image_mime || 'application/octet-stream');
        return ok ? json({ ok: true, id: imageId }, 201) : error(404, 'Figure not found');
      }
      return error(404, 'Not found');
    }

    if (method === 'PUT') {
      if (parts.length === 6 && parts[2] === 'entries' && parts[4] === 'fields') {
        return json({ ok: updateField(dec(parts[3]), dec(parts[5]), body.field_value || '') });
      }
      if (parts.length === 4 && parts[2] === 'extras') {
        const id = toInt(parts[3]);
        if (id === null) return error(400, 'Invalid id');
        return json({ ok: updateExtra(id, body.extra_value || '', body.note || null) });
      }
      if (parts.length === 6 && parts[2] === 'entries' && parts[4] === 'figures' && parts[5] === 'order') {
        return json({ ok: reorderFigureNotes(dec(parts[3]), body.ids || []) });
      }
      if (parts.length === 4 && parts[2] === 'figures') {
        const id = toInt(parts[3]);
        if (id === null) return error(400, 'Invalid id');
        return json({ ok: updateFigureNote(id, body.label || '', body.memo || '') });
      }
      return error(404, 'Not found');
    }

    if (method === 'DELETE') {
      if (parts.length === 6 && parts[2] === 'entries' && parts[4] === 'fields') {
        return json({ ok: deleteField(dec(parts[3]), dec(parts[5])) });
      }
      if (parts.length === 4 && parts[2] === 'extras') {
        const id = toInt(parts[3]);
        if (id === null) return error(400, 'Invalid id');
        return json({ ok: deleteExtra(id) });
      }
      if (parts.length === 6 && parts[2] === 'entries' && parts[4] === 'tags') {
        return json({ ok: deleteTag(dec(parts[3]), dec(parts[5])) });
      }
      if (parts.length === 4 && parts[2] === 'figures') {
        const id = toInt(parts[3]);
        if (id === null) return error(400, 'Invalid id');
        return json({ ok: deleteFigureNote(id) });
      }
      if (parts.length === 4 && parts[2] === 'figure-images') {
        const id = toInt(parts[3]);
        if (id === null) return error(400, 'Invalid id');
        return json({ ok: deleteFigureImage(id) });
      }
      return error(404, 'Not found');
    }
    return error(405, 'Method not allowed');
  }

  async function staticFetch(url, opts) {
    try {
      return await handle(url, opts);
    } catch (e) {
      console.error(e);
      return error(500, String(e && e.message || e));
    }
  }

  // ── 図表メモの画像 ───────────────────────────────────────────────────────
  // サーバーでは <img src="/api/figure-images/{id}">。ここでは画像ごとに Blob URL を作る
  // （同じ id は作り直さない。画像は消すことはあっても書き換えはしない）。
  const imageUrls = new Map();
  function figureImageUrl(imageId) {
    if (imageUrls.has(imageId)) return imageUrls.get(imageId);
    const row = one('SELECT image_data, image_mime FROM figure_images WHERE id = ?', [imageId]);
    if (!row || !row.image_data) return '';
    const url = URL.createObjectURL(new Blob([row.image_data], { type: row.image_mime || 'application/octet-stream' }));
    imageUrls.set(imageId, url);
    return url;
  }

  // ── 画面の操作: 開く・保存・空の DB ──────────────────────────────────────
  function confirmDiscard(action) {
    if (!dirty.value) return true;
    return confirm(`「${state.name || '新しい DB'}」には、ファイルに保存していない変更があります。\n` +
                   `${action}と、その変更は失われます。先に「DB を保存」しますか？\n\n` +
                   'OK: 保存せずに続ける / キャンセル: やめる');
  }

  async function replaceDb(d, name) {
    prepareDb(d);
    state.name = name;
    state.modifiedAt = null;
    state.savedAt = null;
    await persistNow();
    location.reload();
  }

  async function openFile(file) {
    if (!file) return;
    if (!confirmDiscard('別の DB を開く')) return;
    let d;
    try {
      d = new SQL.Database(new Uint8Array(await file.arrayBuffer()));
      // 開けるかどうかをここで確かめる（SQLite でないファイルはここで失敗する）
      d.exec('SELECT count(*) FROM sqlite_master');
    } catch (e) {
      alert(`${file.name} は SQLite の DB として開けませんでした。\n(${e && e.message || e})`);
      return;
    }
    try {
      await replaceDb(d, file.name);
    } catch (e) {
      d.close();
      alert(`${file.name} を開けませんでした: ${e && e.message || e}`);
    }
  }

  function openFilePicker() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.db,.sqlite,.sqlite3,application/x-sqlite3,application/vnd.sqlite3';
    input.onchange = () => openFile(input.files && input.files[0]);
    input.click();
  }

  async function newDb() {
    if (!confirmDiscard('空の DB を始める')) return;
    if (!dirty.value && !confirm('いまの DB を閉じて、空の DB を始めますか？\n（いまの DB は、保存したファイルから開き直せます）')) return;
    await replaceDb(newEmptyDb(), '');
  }

  function defaultFileName() {
    if (state.name) return state.name;
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `bibweb-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.db`;
  }

  async function saveDb() {
    const name = defaultFileName();
    const blob = new Blob([db.export()], { type: 'application/x-sqlite3' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    state.name = name;
    state.savedAt = new Date().toISOString();
    if (!state.modifiedAt) state.modifiedAt = state.savedAt;
    await persistNow();
  }

  // .db ファイルをページに落としたら開く（Exhibits の画像の貼り付けなど、ほかの落とし先は邪魔しない）
  function isDbFile(f) {
    return f && /\.(db|sqlite3?)$/i.test(f.name);
  }
  window.addEventListener('dragover', (ev) => {
    const items = ev.dataTransfer && ev.dataTransfer.items;
    if (items && [...items].some(it => it.kind === 'file')) ev.preventDefault();
  });
  window.addEventListener('drop', (ev) => {
    if (ev.defaultPrevented) return;  // 画面のほかの落とし先が受け取った
    const files = ev.dataTransfer && ev.dataTransfer.files;
    if (!files || files.length !== 1 || !isDbFile(files[0])) return;
    ev.preventDefault();
    openFile(files[0]);
  });

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  window.BIBWEB_STATIC = {
    ready: init(),
    fetch: staticFetch,
    figureImageUrl,
    state,
    dirty,
    openFilePicker,
    saveDb,
    newDb,
    formatTime,
    reload: () => location.reload(),
  };
})();
