//! Revisio: desktop flashcards and quizzes. The window talks to this module through Tauri commands.

pub mod apikey;
pub mod claude;
pub mod db;
pub mod deck;
pub mod desktop;
pub mod mcp;

use db::{Db, ErrStr, R};
use deck::{Converted, Invalid, Kind};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::{AppHandle, State};

pub struct AppState {
    db: Mutex<Db>,
    cancel: Arc<AtomicBool>,
}

fn lock<'a>(s: &'a State<AppState>) -> R<MutexGuard<'a, Db>> {
    s.db.lock().map_err(|_| "db_locked".to_string())
}

/// What the import sheet shows before anything is written.
#[derive(Serialize)]
pub struct Preview {
    name: String,
    path: String,
    error: Option<String>,
    deck: Option<Value>,
    kind: String,
    title: String,
    subject: String,
    count: usize,
    invalid: Vec<Invalid>,
    issues: Vec<String>,
    src: String,
    conflict: Option<String>,
}

fn preview_of(db: &Db, c: &Converted, name: &str, path: &str) -> Preview {
    let conflict = c
        .doc
        .id
        .as_deref()
        .and_then(|id| db.deck_row(id).ok())
        .map(|row| row.title);
    Preview {
        name: name.into(),
        path: path.into(),
        error: None,
        deck: Some(deck::to_value(&c.doc)),
        kind: c.doc.kind.as_str().into(),
        title: c.doc.title.clone(),
        subject: c.doc.subject.clone(),
        count: c.doc.items.len(),
        invalid: c.invalid.clone(),
        issues: c.issues.clone(),
        src: c.src.into(),
        conflict,
    }
}

fn preview_error(name: &str, path: &str, err: String) -> Preview {
    Preview {
        name: name.into(),
        path: path.into(),
        error: Some(err),
        deck: None,
        kind: String::new(),
        title: String::new(),
        subject: String::new(),
        count: 0,
        invalid: vec![],
        issues: vec![],
        src: String::new(),
        conflict: None,
    }
}

/* ---------- library ---------- */

#[tauri::command]
fn load_all(state: State<AppState>) -> R<Value> {
    lock(&state)?.load_all()
}

#[tauri::command]
fn data_version(state: State<AppState>) -> R<i64> {
    lock(&state)?.data_version()
}

#[tauri::command]
fn app_info(state: State<AppState>) -> R<Value> {
    let db = lock(&state)?;
    Ok(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "dataDir": db::data_dir().to_string_lossy(),
        "dbPath": db.path.to_string_lossy(),
        "os": std::env::consts::OS
    }))
}

#[tauri::command]
fn open_data_dir() -> R<()> {
    let dir = db::data_dir();
    let cmd = if cfg!(windows) {
        "explorer"
    } else if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    std::process::Command::new(cmd).arg(dir).spawn().s()?;
    Ok(())
}

#[tauri::command]
fn create_collection(state: State<AppState>, name: String, parent: Option<String>) -> R<String> {
    lock(&state)?.create_collection(&name, parent)
}

#[tauri::command]
fn rename_collection(state: State<AppState>, id: String, name: String) -> R<()> {
    lock(&state)?.rename_collection(&id, &name)
}

#[tauri::command]
fn move_collection(state: State<AppState>, id: String, parent: Option<String>) -> R<()> {
    lock(&state)?.move_collection(&id, parent)
}

#[tauri::command]
fn reorder_collection(state: State<AppState>, id: String, dir: i64) -> R<()> {
    lock(&state)?.reorder_collection(&id, dir)
}

#[tauri::command]
fn delete_collection(state: State<AppState>, id: String) -> R<()> {
    lock(&state)?.delete_collection(&id)
}

#[tauri::command]
fn create_deck(state: State<AppState>, kind: String, title: String, subject: String, collection: Option<String>, tags: Vec<String>) -> R<String> {
    let k = Kind::parse(&kind).ok_or("bad_type")?;
    lock(&state)?.create_deck(k, &title, &subject, collection, &tags)
}

#[tauri::command]
fn update_deck(state: State<AppState>, key: String, title: String, subject: String, collection: Option<String>, tags: Vec<String>) -> R<()> {
    lock(&state)?.update_deck(&key, &title, &subject, collection, &tags)
}

#[tauri::command]
fn delete_deck(state: State<AppState>, key: String) -> R<()> {
    lock(&state)?.delete_deck(&key)
}

#[tauri::command]
fn duplicate_deck(state: State<AppState>, key: String, title: String) -> R<String> {
    lock(&state)?.duplicate_deck(&key, &title)
}

#[tauri::command]
fn move_decks(state: State<AppState>, keys: Vec<String>, collection: Option<String>) -> R<()> {
    lock(&state)?.move_decks(&keys, collection)
}

#[tauri::command]
fn touch_deck(state: State<AppState>, key: String) -> R<()> {
    lock(&state)?.touch_deck(&key)
}

#[tauri::command]
fn save_item(state: State<AppState>, key: String, item: Value) -> R<Value> {
    lock(&state)?.save_item(&key, &item)
}

#[tauri::command]
fn delete_item(state: State<AppState>, key: String, id: String) -> R<()> {
    lock(&state)?.delete_item(&key, &id)
}

/* ---------- progress ---------- */

#[tauri::command]
fn set_progress(state: State<AppState>, item_ref: String, data: Option<Value>) -> R<()> {
    lock(&state)?.set_progress(&item_ref, data.as_ref())
}

#[tauri::command]
fn reset_deck_progress(state: State<AppState>, key: String) -> R<()> {
    lock(&state)?.reset_deck_progress(&key)
}

#[tauri::command]
fn set_fav(state: State<AppState>, item_ref: String, on: bool) -> R<()> {
    lock(&state)?.set_fav(&item_ref, on)
}

#[tauri::command]
fn add_attempt(state: State<AppState>, key: String, data: Value) -> R<()> {
    lock(&state)?.add_attempt(&key, &data)
}

#[tauri::command]
fn save_session(state: State<AppState>, key: String, data: Option<Value>) -> R<()> {
    lock(&state)?.save_session(&key, data.as_ref())
}

#[tauri::command]
fn set_setting(state: State<AppState>, name: String, value: Value) -> R<()> {
    if name.starts_with("secret.") {
        return Err("forbidden".into());
    }
    lock(&state)?.set_setting(&name, &value)
}

#[tauri::command]
fn reset_all_progress(state: State<AppState>) -> R<()> {
    lock(&state)?.reset_all_progress()
}

/* ---------- import / export ---------- */

fn file_name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
}

#[tauri::command]
fn parse_files(state: State<AppState>, paths: Vec<String>) -> R<Vec<Preview>> {
    let db = lock(&state)?;
    let mut out = Vec::new();
    for p in paths {
        let path = PathBuf::from(&p);
        let name = file_name(&path);
        let stem = path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        // A file holds one deck, or an array of decks (what AIs often return).
        let res = (|| -> R<Vec<Converted>> {
            let meta = std::fs::metadata(&path).map_err(|e| format!("read:{e}"))?;
            if meta.len() > 20 * 1024 * 1024 {
                return Err("file_too_large".into());
            }
            let bytes = std::fs::read(&path).map_err(|e| format!("read:{e}"))?;
            let text = String::from_utf8(bytes).map_err(|_| "not_utf8".to_string())?;
            let raw = deck::parse_json_text(&text)?;
            match raw {
                Value::Array(list) if !list.is_empty() && list.iter().all(Value::is_object) => {
                    list.iter().enumerate().map(|(i, d)| deck::convert(d, &format!("{stem} {}", i + 1))).collect()
                }
                other => Ok(vec![deck::convert(&other, &stem)?]),
            }
        })();
        match res {
            Ok(list) => out.extend(list.iter().map(|c| preview_of(&db, c, &name, &p))),
            Err(e) => out.push(preview_error(&name, &p, e)),
        }
    }
    Ok(out)
}

#[derive(Deserialize)]
pub struct ImportReq {
    deck: Value,
    mode: String,
    title: Option<String>,
}

#[tauri::command]
fn import_decks(state: State<AppState>, decks: Vec<ImportReq>, collection: Option<String>, tags: Vec<String>) -> R<Vec<String>> {
    let db = lock(&state)?;
    let mut keys = Vec::new();
    for req in decks {
        if req.mode == "skip" {
            continue;
        }
        let mut c = deck::convert(&req.deck, "Deck")?;
        if let Some(t) = req.title.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) {
            c.doc.title = t;
        }
        for t in &tags {
            let t = t.trim();
            if !t.is_empty() && !c.doc.tags.iter().any(|x| x.eq_ignore_ascii_case(t)) {
                c.doc.tags.push(t.to_string());
            }
        }
        keys.push(db.import_doc(&c.doc, collection.clone(), &req.mode)?);
    }
    Ok(keys)
}

#[tauri::command]
fn deck_json(state: State<AppState>, key: String) -> R<String> {
    Ok(deck::serialize(&lock(&state)?.deck_doc(&key)?))
}

#[tauri::command]
fn export_deck(state: State<AppState>, key: String, path: String) -> R<()> {
    let text = deck::serialize(&lock(&state)?.deck_doc(&key)?);
    std::fs::write(path, text).map_err(|e| format!("write:{e}"))
}

#[tauri::command]
fn export_collection(state: State<AppState>, id: Option<String>, dir: String) -> R<usize> {
    lock(&state)?.export_collection(id, Path::new(&dir))
}

#[tauri::command]
fn export_backup(state: State<AppState>, path: String) -> R<()> {
    let b = lock(&state)?.export_backup()?;
    std::fs::write(path, serde_json::to_string(&b).s()?).map_err(|e| format!("write:{e}"))
}

#[tauri::command]
fn import_backup(state: State<AppState>, path: String) -> R<usize> {
    let text = std::fs::read_to_string(&path).map_err(|e| format!("read:{e}"))?;
    let v = deck::parse_json_text(&text)?;
    lock(&state)?.import_backup(&v)
}

/* ---------- Claude ---------- */

#[tauri::command]
fn api_key_status(state: State<AppState>) -> R<Value> {
    let db = lock(&state)?;
    let storage = apikey::storage(&db);
    Ok(json!({"set": storage.is_some(), "storage": storage}))
}

#[tauri::command]
fn set_api_key(state: State<AppState>, key: String) -> R<String> {
    let db = lock(&state)?;
    Ok(apikey::set(&db, &key)?.to_string())
}

#[tauri::command]
fn clear_api_key(state: State<AppState>) -> R<()> {
    let db = lock(&state)?;
    apikey::clear(&db)
}

#[tauri::command]
async fn test_api_key(state: State<'_, AppState>, key: Option<String>) -> R<()> {
    let key = match key.filter(|k| !k.trim().is_empty()) {
        Some(k) => k.trim().to_string(),
        None => {
            let db = lock(&state)?;
            apikey::get(&db).ok_or("no_api_key")?
        }
    };
    claude::test_key(&key).await
}

#[tauri::command]
async fn claude_generate(app: AppHandle, state: State<'_, AppState>, path: String, opts: claude::GenOptions) -> R<Vec<Preview>> {
    let (key, model) = {
        let db = lock(&state)?;
        let key = apikey::get(&db).ok_or("no_api_key")?;
        let model = db
            .get_setting("claudeModel")?
            .and_then(|v| v.as_str().map(String::from))
            .unwrap_or_else(|| claude::DEFAULT_MODEL.to_string());
        (key, model)
    };
    state.cancel.store(false, Ordering::Relaxed);
    let decks = claude::generate(&app, &key, &model, Path::new(&path), &opts, state.cancel.clone()).await?;
    let db = lock(&state)?;
    let name = file_name(Path::new(&path));
    Ok(decks.iter().map(|c| preview_of(&db, c, &name, &path)).collect())
}

#[tauri::command]
fn claude_cancel(state: State<AppState>) {
    state.cancel.store(true, Ordering::Relaxed);
}

#[tauri::command]
fn claude_desktop_status() -> Value {
    desktop::status()
}

#[tauri::command]
fn claude_desktop_install() -> R<String> {
    desktop::install()
}

#[tauri::command]
fn claude_desktop_remove() -> R<()> {
    desktop::remove()
}

#[tauri::command]
fn claude_desktop_snippet() -> String {
    desktop::snippet()
}

pub fn run() {
    if let Err(e) = db::migrate_legacy() {
        eprintln!("revisio: cannot copy the old library: {e}");
    }
    let db = Db::open(&db::db_path()).expect("cannot open the Revisio library");
    let _ = db.daily_backup();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState { db: Mutex::new(db), cancel: Arc::new(AtomicBool::new(false)) })
        .invoke_handler(tauri::generate_handler![
            load_all,
            data_version,
            app_info,
            open_data_dir,
            create_collection,
            rename_collection,
            move_collection,
            reorder_collection,
            delete_collection,
            create_deck,
            update_deck,
            delete_deck,
            duplicate_deck,
            move_decks,
            touch_deck,
            save_item,
            delete_item,
            set_progress,
            reset_deck_progress,
            set_fav,
            add_attempt,
            save_session,
            set_setting,
            reset_all_progress,
            parse_files,
            import_decks,
            deck_json,
            export_deck,
            export_collection,
            export_backup,
            import_backup,
            api_key_status,
            set_api_key,
            clear_api_key,
            test_api_key,
            claude_generate,
            claude_cancel,
            claude_desktop_status,
            claude_desktop_install,
            claude_desktop_remove,
            claude_desktop_snippet
        ])
        .run(tauri::generate_context!())
        .expect("error while running Revisio");
}
