//! Claude connector (Model Context Protocol, stdio transport).
//! Claude Desktop starts `revisio --mcp`; this loop answers JSON-RPC messages, one per line,
//! and reads/writes the same database as the window, which picks up changes on its own.

use crate::db::{Db, R};
use crate::deck::{self, Kind};
use serde_json::{json, Map, Value};
use std::io::{BufRead, Write};

pub const FORMAT_GUIDE: &str = r#"Revisio deck format (JSON, "format": 2)

Root object:
{"format": 2, "type": "flashcards" | "quiz", "title": "...", "subject": "...", "tags": ["..."], "items": [ ... ]}
"subject" and "tags" are optional.

Flashcard item:
{"front": "question or term", "back": "answer"}

Quiz items:
- single choice:   {"kind": "single", "question": "...", "options": ["A", "B", "C", "D"], "answer": 2, "explanation": "..."}
  "answer" is the index of the correct option, starting at 0.
- multiple choice: {"kind": "multi", "question": "...", "options": ["A", "B", "C"], "answer": [0, 2], "explanation": "..."}
- true/false:      {"kind": "truefalse", "question": "...", "answer": true, "explanation": "..."}
"explanation" and "source" (e.g. "Slides 3, p. 12") are optional. "id" is optional: Revisio assigns c001…/q001….

Text can use light Markdown: **bold**, *italic*, `code`, line breaks, lines starting with "- " or "1. " for lists.

Good decks: one idea per card, short fronts, answers of 1 to 3 sentences; 3 to 5 quiz options of similar length with plausible distractors; explanations say why the answer is right; stay faithful to the source material, do not invent facts."#;

const INSTRUCTIONS: &str = "Revisio is the user's flashcard and quiz app. Use these tools to turn documents the user shares (PDF, notes, slides) into study decks, and to complete or fix existing decks. Call list_library first to reuse an existing collection path and avoid duplicates. Write decks in the language of the source material unless the user asks otherwise. Prefer one flashcards deck and/or one quiz deck per chapter. Call format_guide if you are unsure about the JSON format.";

fn tools() -> Value {
    let item_schema = json!({
        "type": "object",
        "description": "Flashcard: {front, back}. Quiz: {kind: single|multi|truefalse, question, options, answer, explanation?, source?}. See format_guide."
    });
    json!([
        {
            "name": "list_library",
            "title": "List the Revisio library",
            "description": "List the user's collections (as 'Parent / Child' paths) and decks with their key, type, title, number of items and tags. Call this before creating decks.",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "get_deck",
            "title": "Read a deck",
            "description": "Return one deck in Revisio JSON format v2, with item ids.",
            "inputSchema": {"type": "object", "properties": {"key": {"type": "string", "description": "Deck key from list_library"}}, "required": ["key"]},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "create_deck",
            "title": "Create a deck",
            "description": "Create a flashcards or quiz deck in Revisio. The deck follows Revisio JSON format v2 (call format_guide for details). Invalid items are skipped and reported. The collection path is created if needed.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "deck": {
                        "type": "object",
                        "description": "{\"type\": \"flashcards\"|\"quiz\", \"title\": \"...\", \"subject\": \"...\", \"items\": [...]}",
                        "properties": {
                            "type": {"type": "string", "enum": ["flashcards", "quiz"]},
                            "title": {"type": "string"},
                            "subject": {"type": "string"},
                            "items": {"type": "array", "items": item_schema}
                        },
                        "required": ["type", "title", "items"]
                    },
                    "collection": {"type": "string", "description": "Collection path such as 'Semester 3 / Marketing'. Empty or missing: no collection."},
                    "tags": {"type": "array", "items": {"type": "string"}},
                    "replace": {"type": "boolean", "description": "If deck.id matches an existing deck key, replace that deck (keeps progress). Default false."}
                },
                "required": ["deck"]
            }
        },
        {
            "name": "add_items",
            "title": "Add cards or questions",
            "description": "Append items to an existing deck. Items must match the deck type.",
            "inputSchema": {"type": "object", "properties": {"key": {"type": "string"}, "items": {"type": "array", "items": item_schema}}, "required": ["key", "items"]}
        },
        {
            "name": "update_items",
            "title": "Edit cards or questions",
            "description": "Update existing items of a deck. Each item needs its \"id\"; the fields given replace the old ones.",
            "inputSchema": {"type": "object", "properties": {"key": {"type": "string"}, "items": {"type": "array", "items": item_schema}}, "required": ["key", "items"]}
        },
        {
            "name": "delete_items",
            "title": "Delete cards or questions",
            "description": "Delete items of a deck by id.",
            "inputSchema": {"type": "object", "properties": {"key": {"type": "string"}, "ids": {"type": "array", "items": {"type": "string"}}}, "required": ["key", "ids"]},
            "annotations": {"destructiveHint": true}
        },
        {
            "name": "format_guide",
            "title": "Deck format guide",
            "description": "Explain the Revisio JSON deck format with examples and quality guidelines.",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false},
            "annotations": {"readOnlyHint": true}
        }
    ])
}

/// Accepts an object or a JSON string (some clients send nested objects as text).
fn obj_arg(v: Option<&Value>) -> Option<Value> {
    match v {
        Some(Value::String(t)) => serde_json::from_str(t).ok(),
        Some(x) if !x.is_null() => Some(x.clone()),
        _ => None,
    }
}

fn items_arg(args: &Value) -> Vec<Value> {
    match obj_arg(args.get("items")) {
        Some(Value::Array(a)) => a,
        _ => vec![],
    }
}

fn kind_label(k: Kind, n: usize) -> String {
    match (k, n == 1) {
        (Kind::Flashcards, true) => "1 card".into(),
        (Kind::Flashcards, false) => format!("{n} cards"),
        (Kind::Quiz, true) => "1 question".into(),
        (Kind::Quiz, false) => format!("{n} questions"),
    }
}

fn invalid_text(list: &[deck::Invalid]) -> String {
    if list.is_empty() {
        return String::new();
    }
    let parts: Vec<String> = list.iter().take(20).map(|x| format!("item {} ({})", x.index + 1, deck::reason_en(&x.code))).collect();
    format!("\nSkipped {} invalid item(s): {}.", list.len(), parts.join("; "))
}

fn list_library(db: &Db) -> R<String> {
    let cols = db.collection_rows()?;
    let decks = db.deck_rows()?;
    let mut out_cols = Vec::new();
    for c in &cols {
        out_cols.push(json!({"path": db.collection_path(&Some(c.0.clone()))?}));
    }
    let mut out_decks = Vec::new();
    for d in &decks {
        let n: i64 = db.conn.query_row("SELECT COUNT(*) FROM items WHERE deck_key=?1", [&d.key], |r| r.get(0)).unwrap_or(0);
        out_decks.push(json!({
            "key": d.key, "type": d.kind.as_str(), "title": d.title, "subject": d.subject,
            "collection": db.collection_path(&d.collection)?, "tags": d.tags, "items": n
        }));
    }
    Ok(serde_json::to_string_pretty(&json!({"collections": out_cols, "decks": out_decks})).unwrap_or_default())
}

fn call_tool(db: &Db, name: &str, args: &Value) -> Result<String, String> {
    match name {
        "list_library" => list_library(db),
        "format_guide" => Ok(FORMAT_GUIDE.to_string()),
        "get_deck" => {
            let key = deck::s(args.get("key"));
            let doc = db.deck_doc(&key).map_err(|_| format!("No deck with key \"{key}\". Call list_library to see the keys."))?;
            Ok(deck::serialize(&doc))
        }
        "create_deck" => {
            let raw = obj_arg(args.get("deck")).ok_or("Missing \"deck\" object.")?;
            let mut conv = deck::convert(&raw, "Deck").map_err(|e| match e.as_str() {
                "not_object" => "\"deck\" must be an object.".to_string(),
                "unknown_format" => "\"deck\" needs an \"items\" array (see format_guide).".to_string(),
                other => other.to_string(),
            })?;
            if conv.doc.items.is_empty() {
                return Err(format!("No valid item, nothing was created.{}", invalid_text(&conv.invalid)));
            }
            if let Some(Value::Array(tags)) = obj_arg(args.get("tags")) {
                for t in tags {
                    let t = deck::s(Some(&t));
                    if !t.is_empty() && !conv.doc.tags.iter().any(|x| x.eq_ignore_ascii_case(&t)) {
                        conv.doc.tags.push(t);
                    }
                }
            }
            let path = deck::s(args.get("collection"));
            let col = db.ensure_collection_path(&path)?;
            let mode = if args.get("replace").and_then(Value::as_bool).unwrap_or(false) { "replace" } else { "new" };
            let key = db.import_doc(&conv.doc, col.clone(), mode)?;
            let where_ = db.collection_path(&col)?;
            Ok(format!(
                "Created deck \"{}\" ({}) in {}. Key: {key}. It is now visible in Revisio.{}",
                conv.doc.title,
                kind_label(conv.doc.kind, conv.doc.items.len()),
                if where_.is_empty() { "the library (no collection)".to_string() } else { format!("collection \"{where_}\"") },
                invalid_text(&conv.invalid)
            ))
        }
        "add_items" | "update_items" => {
            let key = deck::s(args.get("key"));
            let row = db.deck_row(&key).map_err(|_| format!("No deck with key \"{key}\"."))?;
            let existing = db.deck_items(&key)?;
            let mut ok = 0;
            let mut errors = Vec::new();
            for (i, it) in items_arg(args).into_iter().enumerate() {
                let mut it = match it {
                    Value::Object(m) => m,
                    _ => {
                        errors.push(format!("item {} (not an object)", i + 1));
                        continue;
                    }
                };
                if name == "add_items" {
                    it.remove("id");
                } else {
                    let id = deck::s(it.get("id"));
                    match existing.iter().find(|x| deck::s(x.get("id")) == id) {
                        Some(old) => {
                            let mut merged: Map<String, Value> = old.clone();
                            for (k, v) in it {
                                merged.insert(k, v);
                            }
                            it = merged;
                        }
                        None => {
                            errors.push(format!("item {} (unknown id \"{id}\")", i + 1));
                            continue;
                        }
                    }
                }
                match db.save_item(&key, &Value::Object(it)) {
                    Ok(_) => ok += 1,
                    Err(code) => errors.push(format!("item {} ({})", i + 1, deck::reason_en(&code))),
                }
            }
            let verb = if name == "add_items" { "Added" } else { "Updated" };
            let mut text = format!("{verb} {} in \"{}\".", kind_label(row.kind, ok), row.title);
            if !errors.is_empty() {
                text.push_str(&format!("\nNot saved: {}.", errors.join("; ")));
            }
            if ok == 0 {
                Err(text)
            } else {
                Ok(text)
            }
        }
        "delete_items" => {
            let key = deck::s(args.get("key"));
            let row = db.deck_row(&key).map_err(|_| format!("No deck with key \"{key}\"."))?;
            let ids: Vec<String> = match obj_arg(args.get("ids")) {
                Some(Value::Array(a)) => a.iter().map(|v| deck::s(Some(v))).collect(),
                _ => vec![],
            };
            let mut n = 0;
            for id in &ids {
                if db.delete_item(&key, id).is_ok() {
                    n += 1;
                }
            }
            Ok(format!("Deleted {} from \"{}\".", kind_label(row.kind, n), row.title))
        }
        _ => Err(format!("Unknown tool: {name}")),
    }
}

fn handle(db: &Db, msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    // Notifications (no id) get no answer.
    let id = id?;
    let result: Result<Value, (i64, String)> = match method {
        "initialize" => {
            let pv = msg["params"]["protocolVersion"].as_str().unwrap_or("2025-06-18").to_string();
            Ok(json!({
                "protocolVersion": pv,
                "capabilities": {"tools": {"listChanged": false}},
                "serverInfo": {"name": "revisio", "title": "Revisio", "version": env!("CARGO_PKG_VERSION")},
                "instructions": INSTRUCTIONS
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({"tools": tools()})),
        "tools/call" => {
            let name = msg["params"]["name"].as_str().unwrap_or("");
            let args = msg["params"].get("arguments").cloned().unwrap_or(json!({}));
            let (text, is_error) = match call_tool(db, name, &args) {
                Ok(t) => (t, false),
                Err(e) => (e, true),
            };
            Ok(json!({"content": [{"type": "text", "text": text}], "isError": is_error}))
        }
        "resources/list" => Ok(json!({"resources": []})),
        "prompts/list" => Ok(json!({"prompts": []})),
        _ => Err((-32601, format!("Method not found: {method}"))),
    };
    Some(match result {
        Ok(r) => json!({"jsonrpc": "2.0", "id": id, "result": r}),
        Err((code, m)) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": m}}),
    })
}

/// Runs the connector until stdin closes. Returns the process exit code.
pub fn run(path: &std::path::Path) -> i32 {
    let db = match Db::open(path) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("revisio: cannot open the library: {e}");
            return 1;
        }
    };
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let replies: Vec<Value> = match serde_json::from_str::<Value>(&line) {
            Ok(Value::Array(batch)) => batch.iter().filter_map(|m| handle(&db, m)).collect(),
            Ok(m) => handle(&db, &m).into_iter().collect(),
            Err(e) => vec![json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": format!("Parse error: {e}")}})],
        };
        for r in replies {
            if writeln!(out, "{r}").is_err() || out.flush().is_err() {
                return 0;
            }
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_and_tools() {
        let db = Db::open_memory().unwrap();
        let init = handle(&db, &json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}})).unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
        assert!(handle(&db, &json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).is_none());
        let list = handle(&db, &json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})).unwrap();
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 7);

        let created = handle(&db, &json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "create_deck", "arguments": {
            "deck": {"type": "quiz", "title": "Marketing mix", "items": [
                {"id": "q001", "kind": "single", "question": "4P?", "options": ["Price", "Pizza"], "answer": 0},
                {"kind": "single", "question": "Bad", "options": ["x"], "answer": 0}
            ]},
            "collection": "S3 / Marketing", "tags": ["exam"]
        }}})).unwrap();
        let text = created["result"]["content"][0]["text"].as_str().unwrap();
        assert_eq!(created["result"]["isError"], false);
        assert!(text.contains("1 question"), "{text}");
        assert!(text.contains("S3 / Marketing"));
        assert!(text.contains("Skipped 1"));

        let key = db.deck_rows().unwrap()[0].key.clone();
        let add = handle(&db, &json!({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "add_items", "arguments": {
            "key": key, "items": [{"kind": "truefalse", "question": "Place is a P", "answer": true}]
        }}})).unwrap();
        assert_eq!(add["result"]["isError"], false);
        assert_eq!(db.deck_items(&key).unwrap().len(), 2);

        let upd = handle(&db, &json!({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "update_items", "arguments": {
            "key": key, "items": [{"id": "q002", "question": "Place is one of the 4P"}]
        }}})).unwrap();
        assert_eq!(upd["result"]["isError"], false, "{upd}");
        assert_eq!(db.deck_items(&key).unwrap()[1]["question"], "Place is one of the 4P");

        let unknown = handle(&db, &json!({"jsonrpc": "2.0", "id": 6, "method": "nope"})).unwrap();
        assert_eq!(unknown["error"]["code"], -32601);
    }
}
