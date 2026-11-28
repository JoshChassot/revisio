//! Claude API key storage: the system keychain (Windows Credential Manager, macOS Keychain,
//! Secret Service on Linux). If the keychain is unavailable, the key is kept in the local database.

use crate::db::{Db, R};
use serde_json::Value;

const SERVICE: &str = "ch.revisio.desktop";
const USER: &str = "anthropic-api-key";
const FALLBACK: &str = "secret.apiKey";

fn entry() -> Option<keyring::Entry> {
    keyring::Entry::new(SERVICE, USER).ok()
}

pub fn get(db: &Db) -> Option<String> {
    if let Some(e) = entry() {
        if let Ok(k) = e.get_password() {
            if !k.trim().is_empty() {
                return Some(k);
            }
        }
    }
    db.get_setting(FALLBACK).ok().flatten().and_then(|v| v.as_str().map(String::from)).filter(|k| !k.is_empty())
}

/// Stores the key and says where: "keychain" or "local".
pub fn set(db: &Db, key: &str) -> R<&'static str> {
    let key = key.trim();
    if key.is_empty() {
        return Err("api_key_empty".into());
    }
    if let Some(e) = entry() {
        if e.set_password(key).is_ok() && e.get_password().map(|k| k == key).unwrap_or(false) {
            db.delete_setting(FALLBACK)?;
            return Ok("keychain");
        }
    }
    db.set_setting(FALLBACK, &Value::String(key.to_string()))?;
    Ok("local")
}

pub fn clear(db: &Db) -> R<()> {
    if let Some(e) = entry() {
        let _ = e.delete_credential();
    }
    db.delete_setting(FALLBACK)
}

pub fn storage(db: &Db) -> Option<&'static str> {
    if let Some(e) = entry() {
        if e.get_password().map(|k| !k.trim().is_empty()).unwrap_or(false) {
            return Some("keychain");
        }
    }
    if db.get_setting(FALLBACK).ok().flatten().is_some() {
        return Some("local");
    }
    None
}
