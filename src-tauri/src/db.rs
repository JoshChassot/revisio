//! Local library: collections, decks, items, progress and settings in one SQLite file.
//! The desktop window and the Claude connector (`--mcp`) open the same file (see `data_dir`).

use crate::deck::{self, DeckDoc, Kind};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const APP_ID: &str = "ch.revisio.desktop";

pub type R<T> = Result<T, String>;

pub trait ErrStr<T> {
    fn s(self) -> R<T>;
}
impl<T, E: std::fmt::Display> ErrStr<T> for Result<T, E> {
    fn s(self) -> R<T> {
        self.map_err(|e| e.to_string())
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Calendar date (UTC) as YYYY-MM-DD, without extra dependencies.
pub fn today_utc() -> String {
    let days = now_ms().div_euclid(86_400_000);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    format!("{:04}-{:02}-{:02}", if m <= 2 { y + 1 } else { y }, m, d)
}

static COUNTER: AtomicU32 = AtomicU32::new(0);

/// Short unique id: prefix + time + counter, base36.
pub fn new_id(prefix: &str) -> String {
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
    let mix = deck::fnv1a(&format!("{nanos}:{n}:{}", std::process::id())) as u64;
    format!("{prefix}{}{}", deck::base36(now_ms() as u64), &deck::base36(mix)[..4.min(deck::base36(mix).len())])
}

/// Library folder. On Windows it sits in the user folder (`%USERPROFILE%\.revisio`), not in AppData:
/// Claude Desktop from the Microsoft Store is an MSIX package, and Windows silently redirects the
/// AppData writes of every process it starts (the `--mcp` connector included) to a private copy
/// inside the package folder, which the window never sees.
pub fn data_dir() -> PathBuf {
    if cfg!(windows) {
        if let Some(home) = dirs::home_dir() {
            return home.join(".revisio");
        }
    }
    dirs::data_dir().unwrap_or_else(|| PathBuf::from(".")).join(APP_ID)
}

pub fn db_path() -> PathBuf {
    data_dir().join("revisio.db")
}

/// Location used by Revisio 1.0.0 on Windows, inside AppData.
pub fn legacy_db_path() -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    dirs::data_dir().map(|d| d.join(APP_ID).join("revisio.db"))
}

fn norm(p: &Path) -> String {
    p.to_string_lossy().to_lowercase().replace('/', "\\").trim_end_matches('\\').to_string()
}

/// True on Windows for a path inside AppData (Roaming or Local), where MSIX redirection applies.
pub fn in_app_data(p: &Path) -> bool {
    if !cfg!(windows) {
        return false;
    }
    let s = norm(p);
    [dirs::data_dir(), dirs::data_local_dir()].into_iter().flatten().any(|d| s.starts_with(&(norm(&d) + "\\")))
}

/// Copies the AppData library of Revisio 1.0.0 to the new folder, once, when the new one does not
/// exist yet. Only the window calls this: the connector may see a redirected copy of the old file.
/// The old file is left in place.
pub fn migrate_legacy() -> R<bool> {
    let new = db_path();
    let Some(old) = legacy_db_path() else { return Ok(false) };
    if new.exists() || !old.is_file() || norm(&old) == norm(&new) {
        return Ok(false);
    }
    if let Some(p) = new.parent() {
        std::fs::create_dir_all(p).s()?;
    }
    let conn = Connection::open(&old).s()?;
    conn.busy_timeout(Duration::from_secs(8)).s()?;
    if let Err(e) = conn.execute("VACUUM INTO ?1", params![new.to_string_lossy()]) {
        let _ = std::fs::remove_file(&new);
        return Err(e.to_string());
    }
    Ok(true)
}

fn jparse(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or(Value::Null)
}

fn ref_prefix(key: &str) -> String {
    format!("{key}|")
}

pub struct Db {
    pub conn: Connection,
    pub path: PathBuf,
}

#[derive(Debug, Clone)]
pub struct DeckRow {
    pub key: String,
    pub kind: Kind,
    pub title: String,
    pub subject: String,
    pub collection: Option<String>,
    pub tags: Vec<String>,
    pub extra: Map<String, Value>,
    pub created: i64,
    pub updated: i64,
    pub opened: i64,
}

impl Db {
    pub fn open(path: &Path) -> R<Db> {
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p).s()?;
        }
        let conn = Connection::open(path).s()?;
        Self::init(conn, path.to_path_buf())
    }

    pub fn open_memory() -> R<Db> {
        let conn = Connection::open_in_memory().s()?;
        Self::init(conn, PathBuf::from(":memory:"))
    }

    fn init(conn: Connection, path: PathBuf) -> R<Db> {
        conn.busy_timeout(Duration::from_secs(8)).s()?;
        let _: String = conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0)).s()?;
        conn.execute_batch("PRAGMA synchronous=NORMAL;").s()?;
        let db = Db { conn, path };
        db.migrate()?;
        Ok(db)
    }

    fn migrate(&self) -> R<()> {
        let v: i64 = self.conn.query_row("PRAGMA user_version", [], |r| r.get(0)).s()?;
        if v < 1 {
            self.conn
                .execute_batch(
                    "BEGIN;
                CREATE TABLE IF NOT EXISTS collections(id TEXT PRIMARY KEY, parent_id TEXT, name TEXT NOT NULL, pos INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS decks(key TEXT PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', collection_id TEXT, tags TEXT NOT NULL DEFAULT '[]', extra TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, opened_at INTEGER NOT NULL DEFAULT 0);
                CREATE TABLE IF NOT EXISTS items(deck_key TEXT NOT NULL, id TEXT NOT NULL, pos INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(deck_key, id));
                CREATE INDEX IF NOT EXISTS items_pos ON items(deck_key, pos);
                CREATE TABLE IF NOT EXISTS progress(ref TEXT PRIMARY KEY, data TEXT NOT NULL, t INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS favorites(ref TEXT PRIMARY KEY, t INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS attempts(id INTEGER PRIMARY KEY AUTOINCREMENT, deck_key TEXT NOT NULL, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS sessions(key TEXT PRIMARY KEY, data TEXT NOT NULL, t INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT NOT NULL);
                PRAGMA user_version = 1;
                COMMIT;",
                )
                .s()?;
        }
        Ok(())
    }

    /// Changes whenever another connection (the Claude connector) commits.
    pub fn data_version(&self) -> R<i64> {
        self.conn.query_row("PRAGMA data_version", [], |r| r.get(0)).s()
    }

    /// One copy of the database per day, the 10 most recent are kept.
    pub fn daily_backup(&self) -> R<()> {
        if self.path.to_string_lossy() == ":memory:" {
            return Ok(());
        }
        let dir = self.path.parent().map(|p| p.join("backups")).ok_or("no dir")?;
        std::fs::create_dir_all(&dir).s()?;
        let file = dir.join(format!("revisio-{}.db", today_utc()));
        if !file.exists() {
            self.conn.execute("VACUUM INTO ?1", params![file.to_string_lossy()]).s()?;
        }
        let mut names: Vec<_> = std::fs::read_dir(&dir)
            .s()?
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with("revisio-") && n.ends_with(".db"))
            .collect();
        names.sort();
        while names.len() > 10 {
            let n = names.remove(0);
            let _ = std::fs::remove_file(dir.join(n));
        }
        Ok(())
    }

    /* ---------- snapshot for the interface ---------- */

    pub fn load_all(&self) -> R<Value> {
        let mut cols = Vec::new();
        {
            let mut st = self.conn.prepare("SELECT id, parent_id, name, pos FROM collections ORDER BY pos, name").s()?;
            let rows = st
                .query_map([], |r| {
                    Ok(json!({"id": r.get::<_, String>(0)?, "parent": r.get::<_, Option<String>>(1)?, "name": r.get::<_, String>(2)?, "pos": r.get::<_, i64>(3)?}))
                })
                .s()?;
            for row in rows {
                cols.push(row.s()?);
            }
        }
        let mut items_by: std::collections::HashMap<String, Vec<Value>> = std::collections::HashMap::new();
        {
            let mut st = self.conn.prepare("SELECT deck_key, data FROM items ORDER BY deck_key, pos").s()?;
            let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).s()?;
            for row in rows {
                let (k, d) = row.s()?;
                items_by.entry(k).or_default().push(jparse(&d));
            }
        }
        let mut decks = Vec::new();
        for d in self.deck_rows()? {
            let items = items_by.remove(&d.key).unwrap_or_default();
            decks.push(json!({
                "key": d.key, "type": d.kind.as_str(), "title": d.title, "subject": d.subject,
                "collection": d.collection, "tags": d.tags, "extra": d.extra,
                "created": d.created, "updated": d.updated, "opened": d.opened, "items": items
            }));
        }
        let mut progress = Map::new();
        {
            let mut st = self.conn.prepare("SELECT ref, data, t FROM progress").s()?;
            let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))).s()?;
            for row in rows {
                let (k, d, t) = row.s()?;
                let mut v = jparse(&d);
                if let Some(o) = v.as_object_mut() {
                    o.insert("t".into(), json!(t));
                }
                progress.insert(k, v);
            }
        }
        let mut fav = Map::new();
        {
            let mut st = self.conn.prepare("SELECT ref, t FROM favorites").s()?;
            let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))).s()?;
            for row in rows {
                let (k, t) = row.s()?;
                fav.insert(k, json!(t));
            }
        }
        let mut attempts: Map<String, Value> = Map::new();
        {
            let mut st = self.conn.prepare("SELECT deck_key, data FROM attempts ORDER BY id").s()?;
            let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).s()?;
            for row in rows {
                let (k, d) = row.s()?;
                let e = attempts.entry(k).or_insert_with(|| json!([]));
                if let Some(a) = e.as_array_mut() {
                    a.push(jparse(&d));
                }
            }
        }
        let mut sessions = Map::new();
        {
            let mut st = self.conn.prepare("SELECT key, data FROM sessions").s()?;
            let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).s()?;
            for row in rows {
                let (k, d) = row.s()?;
                sessions.insert(k, jparse(&d));
            }
        }
        let mut settings = Map::new();
        {
            let mut st = self.conn.prepare("SELECT k, v FROM settings WHERE k NOT LIKE 'secret.%'").s()?;
            let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).s()?;
            for row in rows {
                let (k, v) = row.s()?;
                settings.insert(k, jparse(&v));
            }
        }
        Ok(json!({
            "collections": cols, "decks": decks, "progress": progress, "fav": fav,
            "attempts": attempts, "sessions": sessions, "settings": settings
        }))
    }

    /* ---------- collections ---------- */

    fn collection_exists(&self, id: &str) -> R<bool> {
        Ok(self.conn.query_row("SELECT 1 FROM collections WHERE id=?1", params![id], |_| Ok(())).optional().s()?.is_some())
    }

    fn check_collection(&self, id: &Option<String>) -> R<Option<String>> {
        match id.as_deref().filter(|x| !x.is_empty()) {
            None => Ok(None),
            Some(c) if self.collection_exists(c)? => Ok(Some(c.to_string())),
            Some(_) => Err("collection_not_found".into()),
        }
    }

    pub fn create_collection(&self, name: &str, parent: Option<String>) -> R<String> {
        let name = name.trim();
        if name.is_empty() {
            return Err("name_empty".into());
        }
        let parent = self.check_collection(&parent)?;
        let pos: i64 = self
            .conn
            .query_row("SELECT COALESCE(MAX(pos), -1) + 1 FROM collections WHERE parent_id IS ?1", params![parent], |r| r.get(0))
            .s()?;
        let id = new_id("c");
        self.conn
            .execute("INSERT INTO collections(id, parent_id, name, pos, created_at) VALUES (?1, ?2, ?3, ?4, ?5)", params![id, parent, name, pos, now_ms()])
            .s()?;
        Ok(id)
    }

    pub fn rename_collection(&self, id: &str, name: &str) -> R<()> {
        let name = name.trim();
        if name.is_empty() {
            return Err("name_empty".into());
        }
        self.conn.execute("UPDATE collections SET name=?2 WHERE id=?1", params![id, name]).s()?;
        Ok(())
    }

    fn parent_of(&self, id: &str) -> R<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT parent_id FROM collections WHERE id=?1", params![id], |r| r.get::<_, Option<String>>(0))
            .optional()
            .s()?
            .flatten())
    }

    pub fn move_collection(&self, id: &str, parent: Option<String>) -> R<()> {
        let parent = self.check_collection(&parent)?;
        // Refuse to move a collection inside itself or one of its descendants.
        let mut cur = parent.clone();
        let mut guard = 0;
        while let Some(c) = cur {
            if c == id {
                return Err("collection_cycle".into());
            }
            cur = self.parent_of(&c)?;
            guard += 1;
            if guard > 200 {
                return Err("collection_cycle".into());
            }
        }
        let pos: i64 = self
            .conn
            .query_row("SELECT COALESCE(MAX(pos), -1) + 1 FROM collections WHERE parent_id IS ?1", params![parent], |r| r.get(0))
            .s()?;
        self.conn.execute("UPDATE collections SET parent_id=?2, pos=?3 WHERE id=?1", params![id, parent, pos]).s()?;
        Ok(())
    }

    /// Moves a collection up (-1) or down (+1) among its siblings.
    pub fn reorder_collection(&self, id: &str, dir: i64) -> R<()> {
        let parent = self.parent_of(id)?;
        let mut st = self.conn.prepare("SELECT id FROM collections WHERE parent_id IS ?1 ORDER BY pos, name").s()?;
        let mut ids: Vec<String> = st.query_map(params![parent], |r| r.get(0)).s()?.filter_map(|x| x.ok()).collect();
        let i = ids.iter().position(|x| x == id).ok_or("collection_not_found")?;
        let j = i as i64 + dir.signum();
        if j < 0 || j >= ids.len() as i64 {
            return Ok(());
        }
        ids.swap(i, j as usize);
        let tx = self.conn.unchecked_transaction().s()?;
        for (p, cid) in ids.iter().enumerate() {
            tx.execute("UPDATE collections SET pos=?2 WHERE id=?1", params![cid, p as i64]).s()?;
        }
        tx.commit().s()
    }

    /// Deletes a collection. Its decks and sub-collections move up to its parent: nothing is lost.
    pub fn delete_collection(&self, id: &str) -> R<()> {
        let parent = self.parent_of(id)?;
        let tx = self.conn.unchecked_transaction().s()?;
        tx.execute("UPDATE collections SET parent_id=?2 WHERE parent_id=?1", params![id, parent]).s()?;
        tx.execute("UPDATE decks SET collection_id=?2 WHERE collection_id=?1", params![id, parent]).s()?;
        tx.execute("DELETE FROM collections WHERE id=?1", params![id]).s()?;
        tx.commit().s()
    }

    pub fn collection_rows(&self) -> R<Vec<(String, Option<String>, String)>> {
        let mut st = self.conn.prepare("SELECT id, parent_id, name FROM collections ORDER BY pos, name").s()?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).s()?;
        Ok(rows.filter_map(|x| x.ok()).collect())
    }

    /// "Parent / Child" path of a collection.
    pub fn collection_path(&self, id: &Option<String>) -> R<String> {
        let rows = self.collection_rows()?;
        let mut parts = Vec::new();
        let mut cur = id.clone();
        let mut guard = 0;
        while let Some(c) = cur {
            match rows.iter().find(|r| r.0 == c) {
                Some(r) => {
                    parts.push(r.2.clone());
                    cur = r.1.clone();
                }
                None => break,
            }
            guard += 1;
            if guard > 200 {
                break;
            }
        }
        parts.reverse();
        Ok(parts.join(" / "))
    }

    /// Finds or creates the collections of a "A / B / C" path. Empty path gives no collection.
    pub fn ensure_collection_path(&self, path: &str) -> R<Option<String>> {
        let mut parent: Option<String> = None;
        for part in path.split('/').map(str::trim).filter(|p| !p.is_empty()) {
            let found: Option<String> = self
                .conn
                .query_row(
                    "SELECT id FROM collections WHERE parent_id IS ?1 AND lower(name)=lower(?2) ORDER BY pos LIMIT 1",
                    params![parent, part],
                    |r| r.get(0),
                )
                .optional()
                .s()?;
            parent = Some(match found {
                Some(id) => id,
                None => self.create_collection(part, parent.clone())?,
            });
        }
        Ok(parent)
    }

    /* ---------- decks ---------- */

    fn row_to_deck(r: &rusqlite::Row) -> rusqlite::Result<DeckRow> {
        let kind: String = r.get(1)?;
        let tags: String = r.get(5)?;
        let extra: String = r.get(6)?;
        Ok(DeckRow {
            key: r.get(0)?,
            kind: Kind::parse(&kind).unwrap_or(Kind::Flashcards),
            title: r.get(2)?,
            subject: r.get(3)?,
            collection: r.get(4)?,
            tags: serde_json::from_str(&tags).unwrap_or_default(),
            extra: serde_json::from_str(&extra).unwrap_or_default(),
            created: r.get(7)?,
            updated: r.get(8)?,
            opened: r.get(9)?,
        })
    }

    const DECK_COLS: &'static str = "key, type, title, subject, collection_id, tags, extra, created_at, updated_at, opened_at";

    pub fn deck_rows(&self) -> R<Vec<DeckRow>> {
        let mut st = self.conn.prepare(&format!("SELECT {} FROM decks ORDER BY title COLLATE NOCASE", Self::DECK_COLS)).s()?;
        let rows = st.query_map([], Self::row_to_deck).s()?;
        Ok(rows.filter_map(|x| x.ok()).collect())
    }

    pub fn deck_row(&self, key: &str) -> R<DeckRow> {
        self.conn
            .query_row(&format!("SELECT {} FROM decks WHERE key=?1", Self::DECK_COLS), params![key], Self::row_to_deck)
            .optional()
            .s()?
            .ok_or_else(|| "deck_not_found".to_string())
    }

    pub fn deck_exists(&self, key: &str) -> R<bool> {
        Ok(self.conn.query_row("SELECT 1 FROM decks WHERE key=?1", params![key], |_| Ok(())).optional().s()?.is_some())
    }

    pub fn deck_items(&self, key: &str) -> R<Vec<Map<String, Value>>> {
        let mut st = self.conn.prepare("SELECT data FROM items WHERE deck_key=?1 ORDER BY pos").s()?;
        let rows = st.query_map(params![key], |r| r.get::<_, String>(0)).s()?;
        Ok(rows
            .filter_map(|x| x.ok())
            .filter_map(|d| serde_json::from_str::<Map<String, Value>>(&d).ok())
            .collect())
    }

    /// The deck as a v2 document (its key becomes the `id`).
    pub fn deck_doc(&self, key: &str) -> R<DeckDoc> {
        let d = self.deck_row(key)?;
        Ok(DeckDoc {
            kind: d.kind,
            id: Some(d.key.clone()),
            title: d.title,
            subject: d.subject,
            tags: d.tags,
            extra: d.extra,
            items: self.deck_items(key)?,
        })
    }

    fn unique_key(&self, title: &str) -> R<String> {
        loop {
            let k = format!("{}-{}", deck::slugify(title, 40), &new_id("")[..].chars().rev().take(5).collect::<String>());
            if !self.deck_exists(&k)? {
                return Ok(k);
            }
        }
    }

    fn clean_tags(tags: &[String]) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for t in tags {
            let t = t.trim();
            if !t.is_empty() && !out.iter().any(|x| x.eq_ignore_ascii_case(t)) {
                out.push(t.to_string());
            }
        }
        out
    }

    pub fn create_deck(&self, kind: Kind, title: &str, subject: &str, collection: Option<String>, tags: &[String]) -> R<String> {
        let title = title.trim();
        if title.is_empty() {
            return Err("title_empty".into());
        }
        let collection = self.check_collection(&collection)?;
        let key = self.unique_key(title)?;
        let now = now_ms();
        self.conn
            .execute(
                "INSERT INTO decks(key, type, title, subject, collection_id, tags, extra, created_at, updated_at, opened_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, '{}', ?7, ?7, ?7)",
                params![key, kind.as_str(), title, subject.trim(), collection, serde_json::to_string(&Self::clean_tags(tags)).s()?, now],
            )
            .s()?;
        Ok(key)
    }

    pub fn update_deck(&self, key: &str, title: &str, subject: &str, collection: Option<String>, tags: &[String]) -> R<()> {
        let title = title.trim();
        if title.is_empty() {
            return Err("title_empty".into());
        }
        let collection = self.check_collection(&collection)?;
        let n = self
            .conn
            .execute(
                "UPDATE decks SET title=?2, subject=?3, collection_id=?4, tags=?5, updated_at=?6 WHERE key=?1",
                params![key, title, subject.trim(), collection, serde_json::to_string(&Self::clean_tags(tags)).s()?, now_ms()],
            )
            .s()?;
        if n == 0 {
            return Err("deck_not_found".into());
        }
        Ok(())
    }

    pub fn move_decks(&self, keys: &[String], collection: Option<String>) -> R<()> {
        let collection = self.check_collection(&collection)?;
        let tx = self.conn.unchecked_transaction().s()?;
        for k in keys {
            tx.execute("UPDATE decks SET collection_id=?2 WHERE key=?1", params![k, collection]).s()?;
        }
        tx.commit().s()
    }

    pub fn touch_deck(&self, key: &str) -> R<()> {
        self.conn.execute("UPDATE decks SET opened_at=?2 WHERE key=?1", params![key, now_ms()]).s()?;
        Ok(())
    }

    pub fn delete_deck(&self, key: &str) -> R<()> {
        let p = ref_prefix(key);
        let tx = self.conn.unchecked_transaction().s()?;
        tx.execute("DELETE FROM items WHERE deck_key=?1", params![key]).s()?;
        tx.execute("DELETE FROM progress WHERE substr(ref, 1, length(?1))=?1", params![p]).s()?;
        tx.execute("DELETE FROM favorites WHERE substr(ref, 1, length(?1))=?1", params![p]).s()?;
        tx.execute("DELETE FROM attempts WHERE deck_key=?1", params![key]).s()?;
        tx.execute("DELETE FROM sessions WHERE key=?1", params![key]).s()?;
        tx.execute("DELETE FROM decks WHERE key=?1", params![key]).s()?;
        tx.commit().s()
    }

    pub fn duplicate_deck(&self, key: &str, title: &str) -> R<String> {
        let mut doc = self.deck_doc(key)?;
        let row = self.deck_row(key)?;
        doc.title = title.to_string();
        doc.id = None;
        self.import_doc(&doc, row.collection, "new")
    }

    fn write_items(tx: &rusqlite::Transaction, key: &str, items: &[Map<String, Value>]) -> R<()> {
        tx.execute("DELETE FROM items WHERE deck_key=?1", params![key]).s()?;
        for (pos, it) in items.iter().enumerate() {
            let id = deck::s(it.get("id"));
            tx.execute(
                "INSERT OR REPLACE INTO items(deck_key, id, pos, data) VALUES (?1, ?2, ?3, ?4)",
                params![key, id, pos as i64, Value::Object(deck::order_item(it)).to_string()],
            )
            .s()?;
        }
        Ok(())
    }

    /// Stores a converted deck. mode: "new" (keeps the id when free), "copy" (always a new key),
    /// "replace" (overwrites the deck with the same id, keeping its place and its progress).
    pub fn import_doc(&self, doc: &DeckDoc, collection: Option<String>, mode: &str) -> R<String> {
        let collection = self.check_collection(&collection)?;
        let now = now_ms();
        let tags = Self::clean_tags(&doc.tags);
        let extra = serde_json::to_string(&doc.extra).s()?;
        let tx = self.conn.unchecked_transaction().s()?;
        if mode == "replace" {
            if let Some(id) = doc.id.as_deref().filter(|k| self.deck_exists(k).unwrap_or(false)) {
                let old = self.deck_row(id)?;
                let tags = if tags.is_empty() { old.tags.clone() } else { tags.clone() };
                tx.execute(
                    "UPDATE decks SET type=?2, title=?3, subject=?4, tags=?5, extra=?6, updated_at=?7 WHERE key=?1",
                    params![id, doc.kind.as_str(), doc.title, doc.subject, serde_json::to_string(&tags).s()?, extra, now],
                )
                .s()?;
                Self::write_items(&tx, id, &doc.items)?;
                tx.commit().s()?;
                return Ok(id.to_string());
            }
        }
        let key = match doc.id.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
            Some(id) if mode != "copy" && !self.deck_exists(id)? && !id.contains('|') => id.to_string(),
            _ => self.unique_key(&doc.title)?,
        };
        tx.execute(
            "INSERT INTO decks(key, type, title, subject, collection_id, tags, extra, created_at, updated_at, opened_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, 0)",
            params![key, doc.kind.as_str(), doc.title, doc.subject, collection, serde_json::to_string(&tags).s()?, extra, now],
        )
        .s()?;
        Self::write_items(&tx, &key, &doc.items)?;
        tx.commit().s()?;
        Ok(key)
    }

    /* ---------- items ---------- */

    /// Adds (no id, or unknown id) or updates an item. Returns the stored item.
    pub fn save_item(&self, key: &str, raw: &Value) -> R<Value> {
        let d = self.deck_row(key)?;
        let mut it = deck::normalize_item(raw, d.kind)?;
        let items = self.deck_items(key)?;
        let id = deck::s(it.get("id"));
        let exists = !id.is_empty() && items.iter().any(|x| deck::s(x.get("id")) == id);
        if exists {
            self.conn
                .execute(
                    "UPDATE items SET data=?3 WHERE deck_key=?1 AND id=?2",
                    params![key, id, Value::Object(deck::order_item(&it)).to_string()],
                )
                .s()?;
        } else {
            let new_id = if id.is_empty() {
                let ids: Vec<String> = items.iter().map(|x| deck::s(x.get("id"))).collect();
                deck::next_item_id(ids.iter().map(String::as_str), d.kind)
            } else {
                id
            };
            it.insert("id".into(), Value::String(new_id.clone()));
            let pos: i64 = self
                .conn
                .query_row("SELECT COALESCE(MAX(pos), -1) + 1 FROM items WHERE deck_key=?1", params![key], |r| r.get(0))
                .s()?;
            self.conn
                .execute(
                    "INSERT INTO items(deck_key, id, pos, data) VALUES (?1, ?2, ?3, ?4)",
                    params![key, new_id, pos, Value::Object(deck::order_item(&it)).to_string()],
                )
                .s()?;
        }
        self.conn.execute("UPDATE decks SET updated_at=?2 WHERE key=?1", params![key, now_ms()]).s()?;
        Ok(Value::Object(deck::order_item(&it)))
    }

    pub fn delete_item(&self, key: &str, id: &str) -> R<()> {
        let r = format!("{key}|{id}");
        let tx = self.conn.unchecked_transaction().s()?;
        let n = tx.execute("DELETE FROM items WHERE deck_key=?1 AND id=?2", params![key, id]).s()?;
        tx.execute("DELETE FROM progress WHERE ref=?1", params![r]).s()?;
        tx.execute("DELETE FROM favorites WHERE ref=?1", params![r]).s()?;
        tx.execute("UPDATE decks SET updated_at=?2 WHERE key=?1", params![key, now_ms()]).s()?;
        tx.commit().s()?;
        if n == 0 {
            return Err("item_not_found".into());
        }
        Ok(())
    }

    /* ---------- progress, favorites, attempts, sessions, settings ---------- */

    pub fn set_progress(&self, r: &str, data: Option<&Value>) -> R<()> {
        match data {
            Some(v) => {
                let mut v = v.clone();
                if let Some(o) = v.as_object_mut() {
                    o.remove("t");
                }
                self.conn
                    .execute("INSERT OR REPLACE INTO progress(ref, data, t) VALUES (?1, ?2, ?3)", params![r, v.to_string(), now_ms()])
                    .s()?;
            }
            None => {
                self.conn.execute("DELETE FROM progress WHERE ref=?1", params![r]).s()?;
            }
        }
        Ok(())
    }

    pub fn reset_deck_progress(&self, key: &str) -> R<()> {
        let p = ref_prefix(key);
        self.conn.execute("DELETE FROM progress WHERE substr(ref, 1, length(?1))=?1", params![p]).s()?;
        self.conn.execute("DELETE FROM attempts WHERE deck_key=?1", params![key]).s()?;
        self.conn.execute("DELETE FROM sessions WHERE key=?1", params![key]).s()?;
        Ok(())
    }

    pub fn set_fav(&self, r: &str, on: bool) -> R<()> {
        if on {
            self.conn.execute("INSERT OR REPLACE INTO favorites(ref, t) VALUES (?1, ?2)", params![r, now_ms()]).s()?;
        } else {
            self.conn.execute("DELETE FROM favorites WHERE ref=?1", params![r]).s()?;
        }
        Ok(())
    }

    pub fn add_attempt(&self, key: &str, data: &Value) -> R<()> {
        self.conn.execute("INSERT INTO attempts(deck_key, data) VALUES (?1, ?2)", params![key, data.to_string()]).s()?;
        // Keep the 60 most recent attempts per deck.
        self.conn
            .execute(
                "DELETE FROM attempts WHERE deck_key=?1 AND id NOT IN (SELECT id FROM attempts WHERE deck_key=?1 ORDER BY id DESC LIMIT 60)",
                params![key],
            )
            .s()?;
        Ok(())
    }

    pub fn save_session(&self, key: &str, data: Option<&Value>) -> R<()> {
        match data {
            Some(v) => self
                .conn
                .execute("INSERT OR REPLACE INTO sessions(key, data, t) VALUES (?1, ?2, ?3)", params![key, v.to_string(), now_ms()])
                .s()?,
            None => self.conn.execute("DELETE FROM sessions WHERE key=?1", params![key]).s()?,
        };
        Ok(())
    }

    pub fn set_setting(&self, k: &str, v: &Value) -> R<()> {
        self.conn.execute("INSERT OR REPLACE INTO settings(k, v) VALUES (?1, ?2)", params![k, v.to_string()]).s()?;
        Ok(())
    }

    pub fn get_setting(&self, k: &str) -> R<Option<Value>> {
        let v: Option<String> = self.conn.query_row("SELECT v FROM settings WHERE k=?1", params![k], |r| r.get(0)).optional().s()?;
        Ok(v.map(|t| jparse(&t)))
    }

    pub fn delete_setting(&self, k: &str) -> R<()> {
        self.conn.execute("DELETE FROM settings WHERE k=?1", params![k]).s()?;
        Ok(())
    }

    pub fn reset_all_progress(&self) -> R<()> {
        self.conn.execute_batch("DELETE FROM progress; DELETE FROM favorites; DELETE FROM attempts; DELETE FROM sessions;").s()
    }

    /* ---------- export ---------- */

    /// Writes every deck of a collection (and its sub-collections, as sub-folders) to `dir`.
    /// `None` exports the whole library. Returns the number of files written.
    pub fn export_collection(&self, id: Option<String>, dir: &Path) -> R<usize> {
        let cols = self.collection_rows()?;
        let decks = self.deck_rows()?;
        fn walk(db: &Db, cols: &[(String, Option<String>, String)], decks: &[DeckRow], cur: &Option<String>, dir: &Path) -> R<usize> {
            std::fs::create_dir_all(dir).s()?;
            let mut n = 0;
            let mut used = std::collections::HashSet::new();
            for d in decks.iter().filter(|d| &d.collection == cur) {
                let base = deck::slugify(&d.title, 60);
                let mut name = format!("{base}.json");
                let mut i = 2;
                while used.contains(&name) || dir.join(&name).exists() {
                    name = format!("{base}-{i}.json");
                    i += 1;
                }
                used.insert(name.clone());
                std::fs::write(dir.join(&name), deck::serialize(&db.deck_doc(&d.key)?)).s()?;
                n += 1;
            }
            for c in cols.iter().filter(|c| &c.1 == cur) {
                let mut sub = safe_dir_name(&c.2);
                let mut i = 2;
                while used.contains(&sub) {
                    sub = format!("{} ({i})", safe_dir_name(&c.2));
                    i += 1;
                }
                used.insert(sub.clone());
                n += walk(db, cols, decks, &Some(c.0.clone()), &dir.join(sub))?;
            }
            Ok(n)
        }
        let root = match &id {
            Some(cid) => {
                let name = cols.iter().find(|c| &c.0 == cid).map(|c| c.2.clone()).ok_or("collection_not_found")?;
                dir.join(safe_dir_name(&name))
            }
            None => dir.join("Revisio"),
        };
        walk(self, &cols, &decks, &id, &root)
    }

    /* ---------- full backup ---------- */

    pub fn export_backup(&self) -> R<Value> {
        let mut snap = self.load_all()?;
        let o = snap.as_object_mut().unwrap();
        o.insert("app".into(), json!("revisio"));
        o.insert("backup".into(), json!(1));
        o.insert("exported".into(), json!(now_ms()));
        Ok(snap)
    }

    /// Merges a backup: collections and decks with the same id are replaced, progress keeps the most recent entry.
    pub fn import_backup(&self, b: &Value) -> R<usize> {
        if b.get("app").and_then(Value::as_str) != Some("revisio") {
            return Err("not_backup".into());
        }
        let tx = self.conn.unchecked_transaction().s()?;
        let now = now_ms();
        for c in b["collections"].as_array().cloned().unwrap_or_default() {
            tx.execute(
                "INSERT OR REPLACE INTO collections(id, parent_id, name, pos, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![deck::s(c.get("id")), c.get("parent").and_then(Value::as_str), deck::s(c.get("name")), c["pos"].as_i64().unwrap_or(0), now],
            )
            .s()?;
        }
        let mut n = 0;
        for d in b["decks"].as_array().cloned().unwrap_or_default() {
            let key = deck::s(d.get("key"));
            let kind = Kind::parse(&deck::s(d.get("type"))).ok_or("not_backup")?;
            if key.is_empty() {
                continue;
            }
            tx.execute(
                "INSERT OR REPLACE INTO decks(key, type, title, subject, collection_id, tags, extra, created_at, updated_at, opened_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    key,
                    kind.as_str(),
                    deck::s(d.get("title")),
                    deck::s(d.get("subject")),
                    d.get("collection").and_then(Value::as_str),
                    d.get("tags").cloned().unwrap_or(json!([])).to_string(),
                    d.get("extra").cloned().unwrap_or(json!({})).to_string(),
                    d["created"].as_i64().unwrap_or(now),
                    d["updated"].as_i64().unwrap_or(now),
                    d["opened"].as_i64().unwrap_or(0)
                ],
            )
            .s()?;
            let items: Vec<Map<String, Value>> = d["items"].as_array().cloned().unwrap_or_default().into_iter().filter_map(|v| v.as_object().cloned()).collect();
            Self::write_items(&tx, &key, &items)?;
            n += 1;
        }
        if let Some(p) = b["progress"].as_object() {
            for (r, v) in p {
                let t = v["t"].as_i64().unwrap_or(0);
                let cur: Option<i64> = tx.query_row("SELECT t FROM progress WHERE ref=?1", params![r], |x| x.get(0)).optional().s()?;
                if cur.map_or(true, |c| c < t) {
                    let mut v = v.clone();
                    if let Some(o) = v.as_object_mut() {
                        o.remove("t");
                    }
                    tx.execute("INSERT OR REPLACE INTO progress(ref, data, t) VALUES (?1, ?2, ?3)", params![r, v.to_string(), t]).s()?;
                }
            }
        }
        if let Some(f) = b["fav"].as_object() {
            for (r, t) in f {
                tx.execute("INSERT OR IGNORE INTO favorites(ref, t) VALUES (?1, ?2)", params![r, t.as_i64().unwrap_or(now)]).s()?;
            }
        }
        if let Some(a) = b["attempts"].as_object() {
            for (k, list) in a {
                let existing: Vec<i64> = {
                    let mut st = tx.prepare("SELECT data FROM attempts WHERE deck_key=?1").s()?;
                    let rows = st.query_map(params![k], |r| r.get::<_, String>(0)).s()?;
                    rows.filter_map(|x| x.ok()).filter_map(|d| jparse(&d)["ts"].as_i64()).collect()
                };
                for at in list.as_array().cloned().unwrap_or_default() {
                    if !existing.contains(&at["ts"].as_i64().unwrap_or(-1)) {
                        tx.execute("INSERT INTO attempts(deck_key, data) VALUES (?1, ?2)", params![k, at.to_string()]).s()?;
                    }
                }
            }
        }
        if let Some(s) = b["settings"].as_object() {
            for (k, v) in s {
                tx.execute("INSERT OR REPLACE INTO settings(k, v) VALUES (?1, ?2)", params![k, v.to_string()]).s()?;
            }
        }
        tx.commit().s()?;
        Ok(n)
    }
}

/// Folder name safe on every system.
pub fn safe_dir_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control() { '-' } else { c })
        .collect();
    let t = cleaned.trim().trim_end_matches('.').trim();
    if t.is_empty() {
        "Collection".into()
    } else {
        t.chars().take(80).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn library_outside_app_data() {
        assert!(!in_app_data(&db_path()));
        if cfg!(windows) {
            let roaming = dirs::data_dir().unwrap();
            assert!(in_app_data(&roaming.join(APP_ID).join("revisio.db")));
            assert!(in_app_data(&dirs::data_local_dir().unwrap().join("x").join("y.db")));
            assert!(!in_app_data(&roaming));
            assert!(legacy_db_path().map_or(false, |p| in_app_data(&p)));
        }
    }

    fn sample() -> DeckDoc {
        deck::convert(
            &json!({"type": "flashcards", "id": "bio-1", "title": "Bio", "items": [{"id": "c001", "front": "A", "back": "B"}, {"id": "c009", "front": "C", "back": "D"}]}),
            "x",
        )
        .unwrap()
        .doc
    }

    #[test]
    fn import_save_delete_cycle() {
        let db = Db::open_memory().unwrap();
        let col = db.create_collection("S3", None).unwrap();
        let key = db.import_doc(&sample(), Some(col.clone()), "new").unwrap();
        assert_eq!(key, "bio-1");
        // Same id again: a new key, unless replace is asked.
        let k2 = db.import_doc(&sample(), None, "new").unwrap();
        assert_ne!(k2, "bio-1");
        let k3 = db.import_doc(&sample(), None, "replace").unwrap();
        assert_eq!(k3, "bio-1");
        assert_eq!(db.deck_row("bio-1").unwrap().collection, Some(col));

        let it = db.save_item(&key, &json!({"front": "New", "back": "Card"})).unwrap();
        assert_eq!(it["id"], "c010");
        let upd = db.save_item(&key, &json!({"id": "c010", "front": "Edited", "back": "Card"})).unwrap();
        assert_eq!(upd["front"], "Edited");
        assert_eq!(db.deck_items(&key).unwrap().len(), 3);
        assert_eq!(db.save_item(&key, &json!({"front": "", "back": "x"})).unwrap_err(), "front_empty");

        db.set_progress(&format!("{key}|c010"), Some(&json!({"n": 1, "ok": 1, "res": "1"}))).unwrap();
        db.set_fav(&format!("{key}|c010"), true).unwrap();
        db.delete_item(&key, "c010").unwrap();
        let snap = db.load_all().unwrap();
        assert!(snap["progress"].as_object().unwrap().is_empty());
        assert!(snap["fav"].as_object().unwrap().is_empty());

        db.delete_deck(&key).unwrap();
        assert!(!db.deck_exists(&key).unwrap());
    }

    #[test]
    fn collections_tree() {
        let db = Db::open_memory().unwrap();
        let a = db.create_collection("A", None).unwrap();
        let b = db.create_collection("B", Some(a.clone())).unwrap();
        assert_eq!(db.move_collection(&a, Some(b.clone())).unwrap_err(), "collection_cycle");
        assert_eq!(db.collection_path(&Some(b.clone())).unwrap(), "A / B");
        let c = db.ensure_collection_path("a / B / C").unwrap().unwrap();
        assert_eq!(db.collection_path(&Some(c.clone())).unwrap(), "A / B / C");
        let key = db.create_deck(Kind::Quiz, "Quiz", "", Some(c.clone()), &["x".into(), "X".into()]).unwrap();
        assert_eq!(db.deck_row(&key).unwrap().tags, vec!["x"]);
        db.delete_collection(&c).unwrap();
        assert_eq!(db.deck_row(&key).unwrap().collection, Some(b));
    }

    #[test]
    fn backup_roundtrip() {
        let db = Db::open_memory().unwrap();
        let key = db.import_doc(&sample(), None, "new").unwrap();
        db.set_fav(&format!("{key}|c009"), true).unwrap();
        let b = db.export_backup().unwrap();
        let other = Db::open_memory().unwrap();
        assert_eq!(other.import_backup(&b).unwrap(), 1);
        assert_eq!(other.deck_items(&key).unwrap().len(), 2);
        assert_eq!(other.load_all().unwrap()["fav"].as_object().unwrap().len(), 1);
    }

    #[test]
    fn date_format() {
        let d = today_utc();
        assert_eq!(d.len(), 10);
        assert_eq!(&d[4..5], "-");
    }
}
