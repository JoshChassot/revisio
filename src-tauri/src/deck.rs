//! Deck format: conversion of every supported JSON shape to the common v2 format,
//! validation of items and the v2 serializer (one item per line).

use serde::Serialize;
use serde_json::{Map, Value};
use unicode_normalization::UnicodeNormalization;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Flashcards,
    Quiz,
}

impl Kind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Kind::Flashcards => "flashcards",
            Kind::Quiz => "quiz",
        }
    }
    pub fn parse(s: &str) -> Option<Kind> {
        match s {
            "flashcards" => Some(Kind::Flashcards),
            "quiz" => Some(Kind::Quiz),
            _ => None,
        }
    }
}

/// A deck in memory, items already converted to v2.
#[derive(Clone, Debug)]
pub struct DeckDoc {
    pub kind: Kind,
    pub id: Option<String>,
    pub title: String,
    pub subject: String,
    pub tags: Vec<String>,
    pub extra: Map<String, Value>,
    pub items: Vec<Map<String, Value>>,
}

/// An entry that could not be kept, with a reason code (translated by the UI).
#[derive(Serialize, Clone, Debug)]
pub struct Invalid {
    pub index: usize,
    pub id: String,
    pub code: String,
}

#[derive(Debug)]
pub struct Converted {
    pub doc: DeckDoc,
    pub src: &'static str,
    pub issues: Vec<String>,
    pub invalid: Vec<Invalid>,
}

const ROOT_LEGACY: [&str; 11] = [
    "format", "type", "id", "title", "subject", "items", "deckName", "testName", "cards", "questions", "tags",
];
const ITEM_ORDER: [&str; 9] = ["id", "kind", "front", "back", "question", "options", "answer", "explanation", "source"];

/* ---------- small helpers (same semantics as the original web app) ---------- */

/// String value of a JSON field, trimmed. null or missing gives "".
pub fn s(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(x)) => x.trim().to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(other) => other.to_string().trim().to_string(),
    }
}

fn pick<'a>(o: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().find_map(|k| o.get(*k).filter(|v| !v.is_null()))
}

fn to_int(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Some(i)
            } else {
                n.as_f64().filter(|f| f.fract() == 0.0 && f.is_finite()).map(|f| f as i64)
            }
        }
        Value::String(t) if !t.trim().is_empty() => {
            let f: f64 = t.trim().parse().ok()?;
            if f.fract() == 0.0 && f.is_finite() {
                Some(f as i64)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn norm_multi(v: Option<&Value>) -> Vec<i64> {
    let mut out: Vec<i64> = match v {
        Some(Value::Array(a)) => a.iter().filter_map(to_int).collect(),
        Some(x) => to_int(x).into_iter().collect(),
        None => vec![],
    };
    out.sort_unstable();
    out.dedup();
    out
}

fn to_bool(v: Option<&Value>) -> bool {
    if let Some(Value::Bool(b)) = v {
        return *b;
    }
    let t = s(v).to_lowercase();
    matches!(t.as_str(), "true" | "vrai" | "yes" | "oui" | "1")
}

fn is_true_false_str(v: &Value) -> bool {
    match v {
        Value::Bool(_) => true,
        Value::String(t) => {
            let t = t.trim().to_lowercase();
            t == "true" || t == "false"
        }
        _ => false,
    }
}

fn copy_extra(src: &Map<String, Value>, dst: &mut Map<String, Value>, skip: &[&str]) {
    for (k, v) in src {
        if !skip.contains(&k.as_str()) && !dst.contains_key(k) {
            dst.insert(k.clone(), v.clone());
        }
    }
}

/// FNV-1a over UTF-16 code units, like `charCodeAt` in JavaScript.
pub fn fnv1a(text: &str) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    for u in text.encode_utf16() {
        h ^= u as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    h
}

pub fn base36(mut n: u64) -> String {
    const D: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(D[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

pub fn norm_text(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

fn hash_id(t: &str) -> String {
    format!("h{}", base36(fnv1a(&norm_text(t)) as u64))
}

/// ASCII slug for keys and file names.
pub fn slugify(text: &str, max: usize) -> String {
    let folded: String = text
        .nfd()
        .filter(|c| !('\u{0300}'..='\u{036f}').contains(c))
        .collect::<String>()
        .to_lowercase()
        .replace('&', " and ");
    let mut out = String::new();
    let mut dash = false;
    for c in folded.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
    }
    let mut out: String = out.trim_matches('-').chars().take(max).collect();
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "deck".into()
    } else {
        out
    }
}

fn infer_type(items: &[Value]) -> Kind {
    let fc = items
        .iter()
        .any(|i| i.as_object().map_or(false, |o| o.contains_key("front") || o.contains_key("back")));
    if fc {
        Kind::Flashcards
    } else {
        Kind::Quiz
    }
}

/* ---------- conversion ---------- */

/// Converts one entry to v2. None when the entry is not an object.
pub fn convert_item(it: &Value, kind: Kind) -> Option<Map<String, Value>> {
    let src = it.as_object()?;
    let mut o = Map::new();
    let id = s(src.get("id"));
    if !id.is_empty() {
        o.insert("id".into(), Value::String(id));
    }
    match kind {
        Kind::Flashcards => {
            o.insert("front".into(), Value::String(s(pick(src, &["front", "question", "term"]))));
            o.insert("back".into(), Value::String(s(pick(src, &["back", "definition", "answer"]))));
            copy_extra(src, &mut o, &["id", "front", "back", "term", "definition", "question", "answer", "fav"]);
        }
        Kind::Quiz => {
            let declared = s(pick(src, &["kind", "type"])).to_lowercase();
            let answer = pick(src, &["answer", "correctIndex", "correctIndices"]);
            let has_options = src.get("options").and_then(Value::as_array).map_or(false, |a| !a.is_empty());
            let k = if ["truefalse", "tf", "boolean", "true_false", "vraifaux"].contains(&declared.as_str()) {
                "truefalse"
            } else if ["multi", "multiple", "mcq-multi", "checkbox"].contains(&declared.as_str()) {
                "multi"
            } else if matches!(answer, Some(Value::Array(_))) {
                "multi"
            } else if !has_options && answer.map_or(false, is_true_false_str) {
                "truefalse"
            } else {
                "single"
            };
            o.insert("kind".into(), Value::String(k.into()));
            o.insert("question".into(), Value::String(s(pick(src, &["question", "front"]))));
            if k == "truefalse" {
                o.insert("answer".into(), Value::Bool(to_bool(answer)));
            } else {
                let opts: Vec<Value> = if has_options {
                    src["options"].as_array().unwrap().iter().map(|x| Value::String(s(Some(x)))).collect()
                } else {
                    vec![]
                };
                o.insert("options".into(), Value::Array(opts));
                let a = if k == "multi" {
                    Value::Array(norm_multi(answer).into_iter().map(Value::from).collect())
                } else {
                    answer.and_then(to_int).map(Value::from).unwrap_or(Value::Null)
                };
                o.insert("answer".into(), a);
            }
            let ex = s(src.get("explanation"));
            if !ex.is_empty() {
                o.insert("explanation".into(), Value::String(ex));
            }
            copy_extra(
                src,
                &mut o,
                &["id", "kind", "type", "question", "front", "options", "answer", "correctIndex", "correctIndices", "explanation", "fav"],
            );
        }
    }
    if let Some(Value::String(src_txt)) = o.get("source") {
        if src_txt.trim().is_empty() {
            o.remove("source");
        }
    }
    Some(o)
}

fn item_text(it: &Map<String, Value>, kind: Kind) -> String {
    let k = if kind == Kind::Flashcards { "front" } else { "question" };
    s(it.get(k))
}

/// Gives every item an id. Explicit ids win, the others get a content hash.
pub fn assign_ids(items: &mut [Map<String, Value>], kind: Kind) -> Vec<String> {
    let mut used = std::collections::HashSet::new();
    let mut issues = Vec::new();
    let mut want: Vec<Option<String>> = items.iter().map(|it| it.get("id").and_then(Value::as_str).map(String::from)).collect();
    for w in want.iter_mut() {
        if let Some(id) = w.clone() {
            if used.contains(&id) {
                issues.push(format!("dup_id:{id}"));
                *w = None;
            } else {
                used.insert(id);
            }
        }
    }
    for (i, it) in items.iter_mut().enumerate() {
        let id = match &want[i] {
            Some(id) => id.clone(),
            None => {
                let base = hash_id(&item_text(it, kind));
                let mut id = base.clone();
                let mut n = 2;
                while used.contains(&id) {
                    id = format!("{base}-{n}");
                    n += 1;
                }
                used.insert(id.clone());
                id
            }
        };
        it.insert("id".into(), Value::String(id));
    }
    issues
}

/// Reason code when an item cannot be used, None when it is valid.
pub fn validate_item(it: &Map<String, Value>, kind: Kind) -> Option<&'static str> {
    if kind == Kind::Flashcards {
        if s(it.get("front")).is_empty() {
            return Some("front_empty");
        }
        if s(it.get("back")).is_empty() {
            return Some("back_empty");
        }
        return None;
    }
    if s(it.get("question")).is_empty() {
        return Some("question_empty");
    }
    let k = s(it.get("kind"));
    if k == "truefalse" {
        return if it.get("answer").map_or(false, Value::is_boolean) { None } else { Some("tf_missing") };
    }
    let opts = match it.get("options").and_then(Value::as_array) {
        Some(a) if a.len() >= 2 => a,
        _ => return Some("options_lt2"),
    };
    if opts.iter().any(|o| s(Some(o)).is_empty()) {
        return Some("option_empty");
    }
    let n = opts.len() as i64;
    if k == "multi" {
        let a = norm_multi(it.get("answer"));
        if a.is_empty() {
            return Some("no_correct");
        }
        if a.iter().any(|i| *i < 0 || *i >= n) {
            return Some("answer_oob");
        }
        return None;
    }
    match it.get("answer").and_then(to_int) {
        Some(i) if i >= 0 && i < n => None,
        _ => Some("answer_invalid"),
    }
}

/// English text for a reason code (used by the MCP connector, the UI translates codes itself).
pub fn reason_en(code: &str) -> &'static str {
    match code {
        "unreadable" => "entry is not an object",
        "front_empty" => "front is empty",
        "back_empty" => "back is empty",
        "question_empty" => "question is empty",
        "tf_missing" => "true/false answer missing (answer must be true or false)",
        "options_lt2" => "fewer than 2 options",
        "option_empty" => "an option is empty",
        "no_correct" => "no correct answer",
        "answer_oob" => "answer index out of range (indexes start at 0)",
        "answer_invalid" => "invalid answer index (indexes start at 0)",
        _ => "invalid entry",
    }
}

fn tags_of(v: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(Value::Array(a)) = v {
        for t in a {
            let t = s(Some(t));
            if !t.is_empty() && !out.iter().any(|x| x.eq_ignore_ascii_case(&t)) {
                out.push(t);
            }
        }
    }
    out
}

/// Converts any supported JSON deck (v2, legacy flashcards, legacy quiz) to v2.
pub fn convert(raw: &Value, fallback_title: &str) -> Result<Converted, String> {
    let obj = raw.as_object().ok_or_else(|| "not_object".to_string())?;
    let (kind, items, src): (Kind, &Vec<Value>, &'static str) = if let Some(arr) = obj.get("items").and_then(Value::as_array) {
        let k = match obj.get("type").and_then(Value::as_str) {
            Some("quiz") => Kind::Quiz,
            Some("flashcards") => Kind::Flashcards,
            _ => infer_type(arr),
        };
        (k, arr, "v2")
    } else if let Some(arr) = obj.get("cards").and_then(Value::as_array) {
        (Kind::Flashcards, arr, "cards")
    } else if let Some(arr) = obj.get("questions").and_then(Value::as_array) {
        let skill = arr.iter().any(|q| q.get("correctIndex").map_or(false, |v| !v.is_null()));
        (Kind::Quiz, arr, if skill { "skill-quiz" } else { "questions" })
    } else {
        return Err("unknown_format".into());
    };

    let id = s(obj.get("id"));
    let mut title = s(pick(obj, &["title", "deckName", "testName"]));
    if title.is_empty() {
        title = fallback_title.trim().to_string();
    }
    if title.is_empty() {
        title = "Deck".into();
    }
    let mut extra = Map::new();
    for (k, v) in obj {
        if !ROOT_LEGACY.contains(&k.as_str()) && !k.starts_with('_') {
            extra.insert(k.clone(), v.clone());
        }
    }

    let mut invalid = Vec::new();
    let mut conv: Vec<Map<String, Value>> = Vec::new();
    let mut origin: Vec<usize> = Vec::new();
    for (i, it) in items.iter().enumerate() {
        match convert_item(it, kind) {
            Some(m) => {
                conv.push(m);
                origin.push(i);
            }
            None => invalid.push(Invalid { index: i, id: format!("#{}", i + 1), code: "unreadable".into() }),
        }
    }
    let issues = assign_ids(&mut conv, kind);
    let mut kept = Vec::new();
    for (j, it) in conv.into_iter().enumerate() {
        match validate_item(&it, kind) {
            None => kept.push(it),
            Some(code) => invalid.push(Invalid {
                index: origin[j],
                id: s(it.get("id")),
                code: code.into(),
            }),
        }
    }
    invalid.sort_by_key(|x| x.index);

    Ok(Converted {
        doc: DeckDoc {
            kind,
            id: if id.is_empty() { None } else { Some(id) },
            title,
            subject: s(obj.get("subject")),
            tags: tags_of(obj.get("tags")),
            extra,
            items: kept,
        },
        src,
        issues,
        invalid,
    })
}

/// Normalizes one item coming from the editor or the connector, and validates it.
pub fn normalize_item(raw: &Value, kind: Kind) -> Result<Map<String, Value>, String> {
    let it = convert_item(raw, kind).ok_or_else(|| "unreadable".to_string())?;
    match validate_item(&it, kind) {
        Some(code) => Err(code.into()),
        None => Ok(it),
    }
}

/// Next free id: c001… for cards, q001… for questions.
pub fn next_item_id<'a>(existing: impl Iterator<Item = &'a str>, kind: Kind) -> String {
    let pre = if kind == Kind::Flashcards { 'c' } else { 'q' };
    let mut max = 0u64;
    let mut count = 0u64;
    let mut used = std::collections::HashSet::new();
    for id in existing {
        count += 1;
        used.insert(id.to_string());
        let mut ch = id.chars();
        if let Some(first) = ch.next() {
            if first.is_ascii_alphabetic() {
                if let Ok(n) = ch.as_str().parse::<u64>() {
                    max = max.max(n);
                }
            }
        }
    }
    let mut n = max.max(count) + 1;
    loop {
        let id = format!("{pre}{n:03}");
        if !used.contains(&id) {
            return id;
        }
        n += 1;
    }
}

pub fn order_item(it: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for k in ITEM_ORDER {
        if let Some(v) = it.get(k) {
            out.insert(k.into(), v.clone());
        }
    }
    for (k, v) in it {
        if !out.contains_key(k) && !k.starts_with('_') {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

/// Root object of a deck in v2, without items.
fn root_entries(doc: &DeckDoc) -> Vec<(String, Value)> {
    let mut v: Vec<(String, Value)> = vec![
        ("format".into(), Value::from(2)),
        ("type".into(), Value::String(doc.kind.as_str().into())),
    ];
    if let Some(id) = &doc.id {
        v.push(("id".into(), Value::String(id.clone())));
    }
    v.push(("title".into(), Value::String(doc.title.clone())));
    v.push(("subject".into(), Value::String(doc.subject.clone())));
    if !doc.tags.is_empty() {
        v.push(("tags".into(), Value::Array(doc.tags.iter().cloned().map(Value::String).collect())));
    }
    for (k, val) in &doc.extra {
        if !k.starts_with('_') && !v.iter().any(|(x, _)| x == k) {
            v.push((k.clone(), val.clone()));
        }
    }
    v
}

/// The deck as a JSON value (v2).
pub fn to_value(doc: &DeckDoc) -> Value {
    let mut m = Map::new();
    for (k, v) in root_entries(doc) {
        m.insert(k, v);
    }
    m.insert("items".into(), Value::Array(doc.items.iter().map(|i| Value::Object(order_item(i))).collect()));
    Value::Object(m)
}

/// v2 text, one item per line: compact, readable, clean diffs.
pub fn serialize(doc: &DeckDoc) -> String {
    let mut lines: Vec<String> = root_entries(doc)
        .into_iter()
        .map(|(k, v)| format!("  {}: {}", Value::String(k), v))
        .collect();
    let items: Vec<String> = doc.items.iter().map(|it| Value::Object(order_item(it)).to_string()).collect();
    if items.is_empty() {
        lines.push("  \"items\": []".into());
    } else {
        lines.push(format!("  \"items\": [\n    {}\n  ]", items.join(",\n    ")));
    }
    format!("{{\n{}\n}}\n", lines.join(",\n"))
}

/// Parses JSON text, ignoring a UTF-8 byte order mark.
pub fn parse_json_text(text: &str) -> Result<Value, String> {
    serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("json:{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn converts_v2_quiz_and_keeps_order() {
        let raw = json!({
            "format": 2, "type": "quiz", "id": "demo", "title": "Demo", "subject": "S",
            "items": [
                {"id": "q001", "kind": "single", "question": "Q?", "options": ["a", "b", "c"], "answer": 2, "explanation": "E"},
                {"id": "q002", "kind": "truefalse", "question": "TF?", "answer": false},
                {"id": "q003", "kind": "multi", "question": "M?", "options": ["a", "b", "c"], "answer": [2, 0]}
            ]
        });
        let c = convert(&raw, "file").unwrap();
        assert_eq!(c.doc.kind, Kind::Quiz);
        assert_eq!(c.doc.items.len(), 3);
        assert!(c.invalid.is_empty());
        assert_eq!(c.doc.items[2]["answer"], json!([0, 2]));
        let text = serialize(&c.doc);
        assert!(text.starts_with("{\n  \"format\": 2,\n  \"type\": \"quiz\",\n  \"id\": \"demo\""));
        assert!(text.contains("\n    {\"id\":\"q001\",\"kind\":\"single\",\"question\":\"Q?\""));
        let back = convert(&parse_json_text(&text).unwrap(), "x").unwrap();
        assert_eq!(back.doc.items, c.doc.items);
    }

    #[test]
    fn converts_legacy_formats() {
        let cards = json!({"deckName": "Old", "cards": [{"front": "A", "back": "B"}, {"term": "T", "definition": "D"}]});
        let c = convert(&cards, "f").unwrap();
        assert_eq!(c.doc.kind, Kind::Flashcards);
        assert_eq!(c.doc.title, "Old");
        assert_eq!(c.doc.items.len(), 2);
        assert!(c.doc.items[0]["id"].as_str().unwrap().starts_with('h'));

        let quiz = json!({"testName": "T", "questions": [
            {"question": "Q", "options": ["x", "y"], "correctIndex": 1},
            {"question": "Vrai ?", "answer": "vrai"},
            {"question": "Bad", "options": ["x"], "correctIndex": 0}
        ]});
        let q = convert(&quiz, "f").unwrap();
        assert_eq!(q.src, "skill-quiz");
        assert_eq!(q.doc.items.len(), 1);
        assert_eq!(q.invalid.len(), 2);
        assert_eq!(q.invalid[1].code, "options_lt2");
        // "vrai" with no options is a single-choice question without options: rejected.
        assert_eq!(q.invalid[0].code, "options_lt2");
    }

    #[test]
    fn true_false_inferred_from_boolean() {
        let quiz = json!({"title": "T", "items": [{"question": "Q", "answer": true}]});
        let q = convert(&quiz, "f").unwrap();
        assert_eq!(q.doc.items[0]["kind"], "truefalse");
        assert_eq!(q.doc.items[0]["answer"], true);
    }

    #[test]
    fn duplicate_ids_are_reported() {
        let raw = json!({"type": "flashcards", "items": [{"id": "a", "front": "1", "back": "1"}, {"id": "a", "front": "2", "back": "2"}]});
        let c = convert(&raw, "f").unwrap();
        assert_eq!(c.issues, vec!["dup_id:a".to_string()]);
        assert_ne!(c.doc.items[0]["id"], c.doc.items[1]["id"]);
    }

    #[test]
    fn unknown_format_rejected() {
        assert_eq!(convert(&json!({"foo": 1}), "f").unwrap_err(), "unknown_format");
        assert_eq!(convert(&json!([1, 2]), "f").unwrap_err(), "not_object");
    }

    #[test]
    fn slug_and_ids() {
        assert_eq!(slugify("Économie & Gestion (IHRM)", 48), "economie-and-gestion-ihrm");
        assert_eq!(slugify("***", 48), "deck");
        let ids = ["c001", "c007", "x"];
        assert_eq!(next_item_id(ids.iter().copied(), Kind::Flashcards), "c008");
        assert_eq!(next_item_id(std::iter::empty(), Kind::Quiz), "q001");
    }

    #[test]
    fn tags_and_extra_preserved() {
        let raw = json!({"type": "flashcards", "title": "T", "tags": ["a", "A", " b "], "level": 3, "items": [{"front": "f", "back": "b", "hint": "h"}]});
        let c = convert(&raw, "f").unwrap();
        assert_eq!(c.doc.tags, vec!["a", "b"]);
        assert_eq!(c.doc.extra["level"], 3);
        assert_eq!(c.doc.items[0]["hint"], "h");
    }
}
