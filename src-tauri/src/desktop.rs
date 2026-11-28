//! Registers the Revisio connector in Claude Desktop's configuration file
//! (`claude_desktop_config.json`, key `mcpServers.revisio`). Other entries are left untouched.

use crate::db::{ErrStr, R};
use serde_json::{json, Map, Value};
use std::path::PathBuf;

const FILE: &str = "claude_desktop_config.json";
const NAME: &str = "revisio";

/// Possible locations, most specific first.
fn candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        if let Some(local) = dirs::data_local_dir() {
            // Store (MSIX) installs keep their data in a package folder.
            for base in [local.join("Claude-Data"), local.join("Packages")] {
                if let Ok(rd) = std::fs::read_dir(&base) {
                    let mut dirs: Vec<PathBuf> = rd
                        .filter_map(|e| e.ok())
                        .filter(|e| e.file_name().to_string_lossy().to_lowercase().starts_with("claude"))
                        .map(|e| e.path())
                        .collect();
                    dirs.sort();
                    for d in dirs {
                        if base.ends_with("Packages") {
                            out.push(d.join("LocalCache").join("Roaming").join("Claude").join(FILE));
                        } else {
                            out.push(d.join(FILE));
                        }
                    }
                }
            }
        }
    }
    if let Some(cfg) = dirs::config_dir() {
        out.push(cfg.join("Claude").join(FILE));
    }
    out
}

/// The config file in use: an existing file first, otherwise one whose folder exists.
pub fn find() -> Option<PathBuf> {
    let c = candidates();
    c.iter().find(|p| p.is_file()).cloned().or_else(|| c.iter().find(|p| p.parent().map_or(false, |d| d.is_dir())).cloned())
}

pub fn exe_path() -> String {
    let p = std::env::current_exe().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    p.strip_prefix(r"\\?\").map(String::from).unwrap_or(p)
}

pub fn server_entry() -> Value {
    json!({"command": exe_path(), "args": ["--mcp", "--db", crate::db::db_path().to_string_lossy()]})
}

/// Snippet to paste by hand into the config file.
pub fn snippet() -> String {
    let mut servers = Map::new();
    servers.insert(NAME.into(), server_entry());
    let mut root = Map::new();
    root.insert("mcpServers".into(), Value::Object(servers));
    serde_json::to_string_pretty(&Value::Object(root)).unwrap_or_default()
}

fn read(path: &PathBuf) -> R<Map<String, Value>> {
    if !path.exists() {
        return Ok(Map::new());
    }
    let text = std::fs::read_to_string(path).s()?;
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
        Ok(Value::Object(m)) => Ok(m),
        _ => Err("claude_config_invalid".into()),
    }
}

pub fn status() -> Value {
    match find() {
        None => json!({"found": false, "installed": false, "current": false, "path": null}),
        Some(path) => {
            let cfg = read(&path).unwrap_or_default();
            let entry = cfg.get("mcpServers").and_then(|m| m.get(NAME)).cloned();
            // Same executable and same library path (1.0.0 entries point into AppData).
            let want = server_entry();
            let current = entry.as_ref().map_or(false, |e| e["command"] == want["command"] && e["args"] == want["args"]);
            json!({"found": true, "installed": entry.is_some(), "current": current, "path": path.to_string_lossy()})
        }
    }
}

fn write(path: &PathBuf, cfg: Map<String, Value>) -> R<()> {
    if path.exists() {
        let backup = path.with_file_name(format!("{FILE}.revisio-backup"));
        std::fs::copy(path, backup).s()?;
    } else if let Some(d) = path.parent() {
        std::fs::create_dir_all(d).s()?;
    }
    let text = serde_json::to_string_pretty(&Value::Object(cfg)).s()?;
    std::fs::write(path, text).s()
}

pub fn install() -> R<String> {
    let path = find().ok_or("claude_desktop_not_found")?;
    let mut cfg = read(&path)?;
    let servers = cfg.entry("mcpServers").or_insert_with(|| json!({}));
    if !servers.is_object() {
        *servers = json!({});
    }
    servers.as_object_mut().unwrap().insert(NAME.into(), server_entry());
    write(&path, cfg)?;
    Ok(path.to_string_lossy().to_string())
}

pub fn remove() -> R<()> {
    let path = find().ok_or("claude_desktop_not_found")?;
    let mut cfg = read(&path)?;
    if let Some(m) = cfg.get_mut("mcpServers").and_then(Value::as_object_mut) {
        m.remove(NAME);
    }
    write(&path, cfg)
}
