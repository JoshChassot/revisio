//! Deck generation from a document (PDF, text, Markdown) with the Claude API.
//! Rust has no official Anthropic SDK, so this module speaks HTTP + server-sent events directly.

use crate::db::R;
use crate::deck::{self, Converted};
use base64::Engine;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

pub const API_BASE: &str = "https://api.anthropic.com/v1";
pub const API_VERSION: &str = "2026-10-21";
pub const DEFAULT_MODEL: &str = "claude-opus-5-5";
pub const MODELS: [&str; 3] = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
/// A request is limited to 32 MB, and base64 makes a PDF about a third larger.
const MAX_PDF_BYTES: u64 = 23 * 1024 * 1024;
const MAX_TEXT_CHARS: usize = 1_500_000;

#[derive(Deserialize, Clone, Debug)]
pub struct GenOptions {
    /// "flashcards", "quiz" or "both"
    pub kinds: String,
    /// "auto" or a number of items per deck
    pub count: String,
    /// "auto" (language of the document), "fr" or "en"
    pub lang: String,
    /// One deck per chapter when the document has several.
    pub split: bool,
    #[serde(default)]
    pub instructions: String,
}

const SYSTEM: &str = "You turn course material into study decks for Revisio, a flashcard and quiz app used by students.

Rules:
- Cover the important ideas of the document faithfully. Never add facts that are not in the document.
- Flashcards: one idea per card. The front is a short question or a term; the back is a concise answer (1 to 3 sentences, or a short list).
- Quiz questions test understanding, not trivia. Use 3 to 5 options of similar length with plausible distractors.
  - kind \"single\": exactly one correct option; put its index (starting at 0) in `correct`.
  - kind \"multi\": two or more correct options; put all their indexes in `correct`.
  - kind \"truefalse\": leave `options` and `correct` empty and put the answer in `truth`.
  - For single and multi questions, set `truth` to false (it is ignored).
- `explanation` says briefly why the answer is right. `source` names the page, slide or section when you can identify it, otherwise an empty string.
- Text may use light Markdown: **bold**, *italic*, `code`, and lines starting with \"- \" for lists. No headings, no tables.
- In a flashcards deck leave `questions` empty; in a quiz deck leave `cards` empty.
- `title` is short and specific. `subject` names the course and chapter when known.";

fn schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["decks"],
        "properties": {
            "decks": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["type", "title", "subject", "cards", "questions"],
                    "properties": {
                        "type": {"type": "string", "enum": ["flashcards", "quiz"]},
                        "title": {"type": "string"},
                        "subject": {"type": "string"},
                        "cards": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "additionalProperties": false,
                                "required": ["front", "back"],
                                "properties": {"front": {"type": "string"}, "back": {"type": "string"}}
                            }
                        },
                        "questions": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "additionalProperties": false,
                                "required": ["kind", "question", "options", "correct", "truth", "explanation", "source"],
                                "properties": {
                                    "kind": {"type": "string", "enum": ["single", "multi", "truefalse"]},
                                    "question": {"type": "string"},
                                    "options": {"type": "array", "items": {"type": "string"}},
                                    "correct": {"type": "array", "items": {"type": "integer"}},
                                    "truth": {"type": "boolean"},
                                    "explanation": {"type": "string"},
                                    "source": {"type": "string"}
                                }
                            }
                        }
                    }
                }
            }
        }
    })
}

fn user_prompt(opts: &GenOptions) -> String {
    let what = match opts.kinds.as_str() {
        "flashcards" => "flashcard decks only (no quiz)",
        "quiz" => "quiz decks only (no flashcards)",
        _ => "both a flashcards deck and a quiz deck",
    };
    let count = match opts.count.trim().parse::<u32>() {
        Ok(n) if n > 0 => format!("about {n} items per deck"),
        _ => "as many items as the content deserves (usually 15 to 40 per deck), without padding".to_string(),
    };
    let split = if opts.split {
        "If the document has several chapters or major sections, make separate decks for each of them (for each requested type). Otherwise make one deck per type."
    } else {
        "Make one deck per requested type covering the whole document."
    };
    let lang = match opts.lang.as_str() {
        "fr" => "Write everything in French.",
        "en" => "Write everything in English.",
        _ => "Write in the language of the document.",
    };
    let mut p = format!("Create {what} from the attached document.\nSize: {count}.\n{split}\n{lang}");
    let extra = opts.instructions.trim();
    if !extra.is_empty() {
        p.push_str("\n\nAdditional instructions from the student:\n<instructions>\n");
        p.push_str(extra);
        p.push_str("\n</instructions>");
    }
    p
}

fn model_ok(model: &str) -> &str {
    if MODELS.contains(&model) {
        model
    } else {
        DEFAULT_MODEL
    }
}

fn document_block(path: &Path) -> R<Value> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    match ext.as_str() {
        "pdf" => {
            let len = std::fs::metadata(path).map_err(|e| format!("read:{e}"))?.len();
            if len > MAX_PDF_BYTES {
                return Err("pdf_too_large".into());
            }
            let bytes = std::fs::read(path).map_err(|e| format!("read:{e}"))?;
            let data = base64::engine::general_purpose::STANDARD.encode(bytes);
            Ok(json!({"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": data}, "title": name}))
        }
        "txt" | "md" | "markdown" => {
            let bytes = std::fs::read(path).map_err(|e| format!("read:{e}"))?;
            let text = String::from_utf8_lossy(&bytes);
            if text.chars().count() > MAX_TEXT_CHARS {
                return Err("text_too_large".into());
            }
            Ok(json!({"type": "text", "text": format!("<document name=\"{}\">\n{}\n</document>", name.replace('"', "'"), text)}))
        }
        _ => Err("unsupported_file".into()),
    }
}

pub fn build_body(model: &str, doc: Value, opts: &GenOptions) -> Value {
    let model = model_ok(model);
    let mut body = json!({
        "model": model,
        "max_tokens": 64000,
        "stream": true,
        "thinking": {"type": "adaptive"},
        "output_config": {"effort": "medium", "format": {"type": "json_schema", "schema": schema()}},
        "system": SYSTEM,
        "messages": [{"role": "user", "content": [doc, {"type": "text", "text": user_prompt(opts)}]}]
    });
    if uses_fallbacks(model) {
        // If a safety classifier declines, the API retries on a fallback model inside the same call.
        body["fallbacks"] = json!("default");
    }
    body
}

fn uses_fallbacks(model: &str) -> bool {
    model == "claude-opus-5-5" || model == "claude-sonnet-5-5"
}

fn client() -> R<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(240))
        .build()
        .map_err(|e| format!("network:{e}"))
}

async fn http_error(resp: reqwest::Response) -> String {
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    let msg = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().map(String::from))
        .unwrap_or_else(|| body.chars().take(300).collect());
    match status {
        401 => "api_key_invalid".into(),
        403 => format!("api_forbidden:{msg}"),
        413 => "too_large".into(),
        429 => "rate_limited".into(),
        500 | 502 | 503 | 529 => "overloaded".into(),
        400 if msg.to_lowercase().contains("credit") => format!("api_credit:{msg}"),
        _ => format!("api_error:{status} {msg}"),
    }
}

/// Checks a key without spending tokens (lists the models).
pub async fn test_key(key: &str) -> R<()> {
    let resp = client()?
        .get(format!("{API_BASE}/models?limit=1"))
        .header("x-api-key", key)
        .header("anthropic-version", API_VERSION)
        .send()
        .await
        .map_err(|e| format!("network:{e}"))?;
    if resp.status().is_success() {
        Ok(())
    } else {
        Err(http_error(resp).await)
    }
}

fn emit(app: &AppHandle, phase: &str, chars: usize) {
    let _ = app.emit("gen-progress", json!({"phase": phase, "chars": chars}));
}

/// Sends the document, streams the answer and returns the decks, converted and validated like an import.
pub async fn generate(app: &AppHandle, key: &str, model: &str, path: &Path, opts: &GenOptions, cancel: Arc<AtomicBool>) -> R<Vec<Converted>> {
    emit(app, "upload", 0);
    let doc = document_block(path)?;
    let body = build_body(model, doc, opts);
    let mut req = client()?
        .post(format!("{API_BASE}/messages"))
        .header("x-api-key", key)
        .header("anthropic-version", API_VERSION)
        .header("content-type", "application/json");
    if uses_fallbacks(model_ok(model)) {
        req = req.header("anthropic-beta", "server-side-fallback-2026-07-01");
    }
    let resp = req.json(&body).send().await.map_err(|e| format!("network:{e}"))?;
    if !resp.status().is_success() {
        return Err(http_error(resp).await);
    }
    emit(app, "thinking", 0);

    // Content blocks in arrival order: (type, text). A "fallback" block marks a switch of model.
    let mut blocks: Vec<(String, String)> = Vec::new();
    let mut index_of: std::collections::HashMap<u64, usize> = std::collections::HashMap::new();
    let mut stop_reason = String::new();
    let mut chars = 0usize;
    let mut last_emit = Instant::now();
    let mut buf: Vec<u8> = Vec::new();
    let mut stream = resp.bytes_stream();

    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::Relaxed) {
            return Err("cancelled".into());
        }
        let chunk = chunk.map_err(|e| format!("network:{e}"))?;
        buf.extend_from_slice(&chunk);
        while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let raw: Vec<u8> = buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&raw);
            let line = line.trim_end_matches(['\r', '\n']);
            let Some(data) = line.strip_prefix("data:") else { continue };
            let Ok(ev) = serde_json::from_str::<Value>(data.trim_start()) else { continue };
            match ev["type"].as_str().unwrap_or("") {
                "content_block_start" => {
                    let t = ev["content_block"]["type"].as_str().unwrap_or("").to_string();
                    let text = ev["content_block"]["text"].as_str().unwrap_or("").to_string();
                    chars += text.len();
                    blocks.push((t, text));
                    index_of.insert(ev["index"].as_u64().unwrap_or(0), blocks.len() - 1);
                }
                "content_block_delta" => {
                    let idx = ev["index"].as_u64().unwrap_or(0);
                    if ev["delta"]["type"] == "text_delta" {
                        let piece = ev["delta"]["text"].as_str().unwrap_or("");
                        if let Some(&b) = index_of.get(&idx) {
                            blocks[b].1.push_str(piece);
                        }
                        chars += piece.len();
                        if last_emit.elapsed() > Duration::from_millis(250) {
                            emit(app, "writing", chars);
                            last_emit = Instant::now();
                        }
                    }
                }
                "message_delta" => {
                    if let Some(r) = ev["delta"]["stop_reason"].as_str() {
                        stop_reason = r.to_string();
                    }
                }
                "error" => {
                    let t = ev["error"]["type"].as_str().unwrap_or("");
                    let m = ev["error"]["message"].as_str().unwrap_or("");
                    return Err(if t == "overloaded_error" { "overloaded".into() } else { format!("api_error:{t} {m}") });
                }
                _ => {}
            }
        }
    }
    emit(app, "checking", chars);

    match stop_reason.as_str() {
        "refusal" => return Err("refusal".into()),
        "max_tokens" => return Err("max_tokens".into()),
        _ => {}
    }
    let all: String = blocks.iter().filter(|b| b.0 == "text").map(|b| b.1.as_str()).collect();
    let after_fallback: String = match blocks.iter().rposition(|b| b.0 == "fallback") {
        Some(i) => blocks[i + 1..].iter().filter(|b| b.0 == "text").map(|b| b.1.as_str()).collect(),
        None => String::new(),
    };
    let parsed = serde_json::from_str::<Value>(all.trim())
        .or_else(|_| serde_json::from_str::<Value>(after_fallback.trim()))
        .map_err(|_| "bad_output".to_string())?;
    let decks = output_to_decks(&parsed);
    if decks.is_empty() {
        return Err("no_deck".into());
    }
    Ok(decks)
}

/// Turns the structured answer into v2 decks (same validation as a file import).
pub fn output_to_decks(out: &Value) -> Vec<Converted> {
    let mut res = Vec::new();
    for d in out["decks"].as_array().cloned().unwrap_or_default() {
        let kind = if d["type"] == "quiz" { "quiz" } else { "flashcards" };
        let items: Vec<Value> = if kind == "quiz" {
            d["questions"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .map(|q| {
                    let k = q["kind"].as_str().unwrap_or("single");
                    let mut o = json!({"kind": k, "question": q["question"]});
                    if k == "truefalse" {
                        o["answer"] = q["truth"].clone();
                    } else {
                        o["options"] = q["options"].clone();
                        o["answer"] = if k == "multi" { q["correct"].clone() } else { q["correct"].get(0).cloned().unwrap_or(Value::Null) };
                    }
                    for f in ["explanation", "source"] {
                        if q[f].as_str().map_or(false, |x| !x.trim().is_empty()) {
                            o[f] = q[f].clone();
                        }
                    }
                    o
                })
                .collect()
        } else {
            d["cards"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .map(|c| json!({"front": c["front"], "back": c["back"]}))
                .collect()
        };
        let raw = json!({"format": 2, "type": kind, "title": d["title"], "subject": d["subject"], "items": items});
        if let Ok(c) = deck::convert(&raw, "Deck") {
            if !c.doc.items.is_empty() {
                res.push(c);
            }
        }
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_conversion() {
        let out = json!({"decks": [
            {"type": "quiz", "title": "Q", "subject": "S", "cards": [], "questions": [
                {"kind": "single", "question": "A?", "options": ["x", "y", "z"], "correct": [1], "truth": false, "explanation": "because", "source": ""},
                {"kind": "multi", "question": "B?", "options": ["x", "y", "z"], "correct": [2, 0], "truth": false, "explanation": "", "source": "p. 3"},
                {"kind": "truefalse", "question": "C?", "options": [], "correct": [], "truth": true, "explanation": "", "source": ""},
                {"kind": "single", "question": "Broken", "options": ["x"], "correct": [0], "truth": false, "explanation": "", "source": ""}
            ]},
            {"type": "flashcards", "title": "F", "subject": "", "cards": [{"front": "f", "back": "b"}], "questions": []},
            {"type": "flashcards", "title": "Empty", "subject": "", "cards": [], "questions": []}
        ]});
        let decks = output_to_decks(&out);
        assert_eq!(decks.len(), 2);
        let q = &decks[0];
        assert_eq!(q.doc.items.len(), 3);
        assert_eq!(q.invalid.len(), 1);
        assert_eq!(q.doc.items[0]["answer"], 1);
        assert_eq!(q.doc.items[1]["answer"], json!([0, 2]));
        assert_eq!(q.doc.items[1]["source"], "p. 3");
        assert_eq!(q.doc.items[2]["answer"], true);
        assert!(q.doc.items[2].get("options").is_none());
    }

    #[test]
    fn body_shape() {
        let opts = GenOptions { kinds: "both".into(), count: "20".into(), lang: "fr".into(), split: false, instructions: "Focus on definitions".into() };
        let b = build_body("claude-opus-5-5", json!({"type": "text", "text": "doc"}), &opts);
        assert_eq!(b["fallbacks"], "default");
        assert_eq!(b["output_config"]["format"]["type"], "json_schema");
        let text = b["messages"][0]["content"][1]["text"].as_str().unwrap();
        assert!(text.contains("about 20 items"));
        assert!(text.contains("French"));
        assert!(text.contains("Focus on definitions"));
        let h = build_body("claude-haiku-5-5", json!({}), &opts);
        assert!(h.get("fallbacks").is_none());
        let unknown = build_body("gpt", json!({}), &opts);
        assert_eq!(unknown["model"], DEFAULT_MODEL);
    }
}
