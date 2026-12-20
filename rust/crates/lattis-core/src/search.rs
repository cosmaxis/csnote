//! Lattis Search Engine — a faithful Rust port of `core/lattisSearch.ts`.
//!
//! The port mirrors the TypeScript implementation exactly:
//! 1. Structured operator parser (`cat:`, `tag:`, `is:pinned`, `pq:sealed`, `status:raw`)
//! 2. Inverted token index + prefix lookup + character trigram index
//! 3. BM25F multi-field ranking (Title 3.0x, Tags 2.5x, Summary 2.0x, Category 1.8x, Content 1.0x)
//! 4. Damerau-Levenshtein fuzzy tolerance (edit distance <= 2) pruned via trigrams
//! 5. Safe segment highlighting
//!
//! Floating-point operations are performed in the same order as the
//! TypeScript implementation so scores match bit-for-bit before rounding.
//!
//! Known deviation: JavaScript strings are UTF-16, so `length`, indexing and
//! slicing in the original operate on UTF-16 code units. This port operates
//! on Unicode scalar values (`char`). Behavior is identical for every BMP
//! character; astral-plane characters (e.g. emoji) inside tokens can produce
//! marginally different trigrams, edit distances and snippet offsets.

use crate::ordmap::{OrderedMap, OrderedSet};
use crate::types::{Note, NoteCategory, SearchHit, SearchQueryResult, SearchSegment};
use std::collections::{HashMap, HashSet};
use web_time::Instant;

const FIELD_WEIGHTS: [(FieldKey, f64); 5] = [
    (FieldKey::Title, 3.0),
    (FieldKey::Tags, 2.5),
    (FieldKey::Summary, 2.0),
    (FieldKey::Category, 1.8),
    (FieldKey::Content, 1.0),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FieldKey {
    Title,
    Tags,
    Summary,
    Category,
    Content,
}

impl FieldKey {
    pub fn as_str(self) -> &'static str {
        match self {
            FieldKey::Title => "title",
            FieldKey::Tags => "tags",
            FieldKey::Summary => "summary",
            FieldKey::Category => "category",
            FieldKey::Content => "content",
        }
    }
}

const BM25_K1: f64 = 1.2;
const BM25_B: f64 = 0.75;

/// Characters replaced with a space during tokenization, mirroring the
/// character class in `tokenize()` in `lattisSearch.ts`.
fn is_token_separator(c: char) -> bool {
    matches!(
        c,
        '`' | '\''
            | '"'
            | '\u{201C}'
            | '\u{201D}'
            | '\u{2018}'
            | '\u{2019}'
            | '('
            | ')'
            | '['
            | ']'
            | '{'
            | '}'
            | '<'
            | '>'
            | '.'
            | ','
            | ';'
            | ':'
            | '!'
            | '?'
            | '\\'
            | '/'
            | '+'
            | '='
            | '|'
            | '*'
            | '~'
    )
}

pub fn tokenize(input: &str) -> Vec<String> {
    if input.is_empty() {
        return Vec::new();
    }
    let lowered = input.to_lowercase();
    let spaced: String = lowered
        .chars()
        .map(|c| if is_token_separator(c) { ' ' } else { c })
        .collect();
    // `.split(/\s+/)` uses the JavaScript whitespace set, which differs from
    // Unicode White_Space at U+0085 (not whitespace in JS) and U+FEFF
    // (whitespace in JS) — `split_whitespace` would get both wrong.
    spaced
        .split(is_js_whitespace)
        .map(|t| {
            t.trim_start_matches(|c| c == '-' || c == '_' || c == '#')
                .trim_end_matches(|c| c == '-' || c == '_')
        })
        .filter(|t| !t.is_empty())
        .map(|t| t.to_string())
        .collect()
}

/// UTF-16-unit trigrams of the space-padded token, mirroring
/// `generateTrigrams` in `lattisSearch.ts` exactly: JavaScript measures
/// `token.length` and slices in UTF-16 code units, so astral characters
/// count double and windows can contain lone surrogate halves. Trigrams are
/// purely internal index keys — they never cross an output boundary — so the
/// unrepresentable-in-`String` unit sequences are kept as `Vec<u16>`.
pub fn generate_trigrams(token: &str) -> Vec<Vec<u16>> {
    let units: Vec<u16> = token.encode_utf16().collect();
    if units.len() < 3 {
        return vec![units];
    }
    let mut padded = Vec::with_capacity(units.len() + 2);
    padded.push(0x20u16);
    padded.extend_from_slice(&units);
    padded.push(0x20u16);
    let mut out = Vec::new();
    let mut i = 0;
    while i + 3 <= padded.len() {
        out.push(padded[i..i + 3].to_vec());
        i += 1;
    }
    out
}

/// Optimal String Alignment / Damerau-Levenshtein distance with the same
/// early-exit threshold behavior as `lattisSearch.ts`.
pub fn damerau_levenshtein(a: &str, b: &str, max_dist: usize) -> usize {
    // JavaScript indexes strings by UTF-16 code unit, so the edit matrix is
    // unit-based: an astral character is two editable positions.
    let ca: Vec<u16> = a.encode_utf16().collect();
    let cb: Vec<u16> = b.encode_utf16().collect();
    let len_a = ca.len();
    let len_b = cb.len();
    if len_a.abs_diff(len_b) > max_dist {
        return max_dist + 1;
    }
    if a == b {
        return 0;
    }
    if len_a == 0 {
        return len_b;
    }
    if len_b == 0 {
        return len_a;
    }

    let mut dp = vec![vec![0usize; len_b + 1]; len_a + 1];
    for i in 0..=len_a {
        dp[i][0] = i;
    }
    for j in 0..=len_b {
        dp[0][j] = j;
    }

    for i in 1..=len_a {
        let mut row_min = max_dist + 1;
        for j in 1..=len_b {
            let cost = if ca[i - 1] == cb[j - 1] { 0 } else { 1 };
            let mut val = (dp[i - 1][j] + 1)
                .min(dp[i][j - 1] + 1)
                .min(dp[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && ca[i - 1] == cb[j - 2] && ca[i - 2] == cb[j - 1] {
                val = val.min(dp[i - 2][j - 2] + 1);
            }
            dp[i][j] = val;
            if val < row_min {
                row_min = val;
            }
        }
        if row_min > max_dist {
            return max_dist + 1;
        }
    }

    dp[len_a][len_b]
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ParsedOperators {
    pub category: Option<String>,
    pub tag: Option<String>,
    pub pinned: Option<bool>,
    pub sealed: Option<bool>,
    pub ai_status: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ParsedQuery {
    pub terms: Vec<String>,
    pub phrases: Vec<String>,
    pub operators: ParsedOperators,
    pub operator_labels: Vec<String>,
}

/// Everything after the first `:` — `lower.split(':').slice(1).join(':')`.
fn after_first_colon(s: &str) -> String {
    match s.find(':') {
        Some(pos) => s[pos + 1..].to_string(),
        None => String::new(),
    }
}

/// The second `:`-separated segment only — `lower.split(':')[1]`.
fn second_colon_segment(s: &str) -> Option<&str> {
    s.split(':').nth(1)
}

pub fn parse_search_query(raw_query: &str) -> ParsedQuery {
    let mut operators = ParsedOperators::default();
    let mut operator_labels: Vec<String> = Vec::new();
    let mut phrases: Vec<String> = Vec::new();

    let trimmed = js_trim(raw_query);

    // Extract quoted exact phrases, replacing each `"..."` with a single space,
    // mirroring `working.replace(/"([^"]+)"/g, ...)` left-to-right semantics.
    let mut working = String::with_capacity(trimmed.len());
    let chars: Vec<char> = trimmed.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '"' {
            let mut j = i + 1;
            while j < chars.len() && chars[j] != '"' {
                j += 1;
            }
            if j < chars.len() && j > i + 1 {
                let phrase: String = chars[i + 1..j].iter().collect();
                let clean = js_trim(&phrase).to_lowercase();
                if !clean.is_empty() {
                    phrases.push(clean);
                }
                working.push(' ');
                i = j + 1;
                continue;
            }
            // No closing quote, or an empty `""` which the regex cannot match.
            working.push(chars[i]);
            i += 1;
        } else {
            working.push(chars[i]);
            i += 1;
        }
    }

    let free_tokens: Vec<String> = Vec::new();
    let mut free_tokens = free_tokens;

    for part in working.split(is_js_whitespace).filter(|p| !p.is_empty()) {
        let lower = part.to_lowercase();
        if lower.starts_with("cat:") || lower.starts_with("category:") {
            let val = after_first_colon(&lower);
            if !val.is_empty() {
                operators.category = Some(val.clone());
                operator_labels.push(format!("cat:{val}"));
                continue;
            }
        }
        if lower.starts_with("tag:") || (lower.starts_with('#') && lower.chars().count() > 1) {
            let val = if lower.starts_with('#') {
                lower[1..].to_string()
            } else {
                after_first_colon(&lower)
            };
            if !val.is_empty() {
                operators.tag = Some(val.clone());
                operator_labels.push(format!("tag:{val}"));
                continue;
            }
        }
        if lower == "is:pinned" || lower == "pinned:true" {
            operators.pinned = Some(true);
            operator_labels.push("is:pinned".to_string());
            continue;
        }
        if lower == "pq:sealed" || lower == "is:sealed" || lower == "pq:verified" {
            operators.sealed = Some(true);
            operator_labels.push("pq:sealed".to_string());
            continue;
        }
        if lower == "pq:unsealed" || lower == "is:unsealed" {
            operators.sealed = Some(false);
            operator_labels.push("pq:unsealed".to_string());
            continue;
        }
        if lower.starts_with("status:") {
            if let Some(val) = second_colon_segment(&lower) {
                if !val.is_empty() {
                    operators.ai_status = Some(val.to_string());
                    operator_labels.push(format!("status:{val}"));
                    continue;
                }
            }
        }
        free_tokens.extend(tokenize(part));
    }

    let mut seen = HashSet::new();
    let mut terms = Vec::new();
    for t in free_tokens {
        if seen.insert(t.clone()) {
            terms.push(t);
        }
    }

    ParsedQuery {
        terms,
        phrases,
        operators,
        operator_labels,
    }
}

/// Case-insensitive check of whether `text` starts with `prefix` at char
/// position `at`. Emulates the `gi` regex without the `u` flag: JavaScript
/// canonicalizes each UTF-16 code unit independently, so astral characters
/// (whose case mappings live on whole code points) never fold — they match
/// only exactly. BMP characters fold per lowercase expansion.
fn matches_at(text: &[char], at: usize, word_lower: &[char]) -> bool {
    if at + word_lower.len() > text.len() {
        return false;
    }
    for (k, wc) in word_lower.iter().enumerate() {
        let tc = text[at + k];
        if (tc as u32) > 0xFFFF || (*wc as u32) > 0xFFFF {
            if tc != *wc {
                return false;
            }
            continue;
        }
        let tc_lower: Vec<char> = tc.to_lowercase().collect();
        if tc_lower.len() != 1 || tc_lower[0] != *wc {
            return false;
        }
    }
    true
}

/// Port of `buildSegments`: splits `text` around case-insensitive occurrences
/// of any match word (longest words win at a given position, earliest position
/// wins overall — the behavior of the `(w1|w2|...)` regex with `gi` flags).
fn build_segments(text: &str, match_words: &[String]) -> Vec<SearchSegment> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut clean_words: Vec<Vec<char>> = Vec::new();
    let mut word_utf16_lens: Vec<usize> = Vec::new();
    let mut seen = HashSet::new();
    for w in match_words {
        let trimmed = js_trim(w).to_lowercase();
        // The TypeScript gates and orders by `w.length` — UTF-16 units.
        let len = trimmed.encode_utf16().count();
        if len >= 2 && seen.insert(trimmed.clone()) {
            word_utf16_lens.push(len);
            clean_words.push(trimmed.chars().collect());
        }
    }

    if clean_words.is_empty() {
        return vec![SearchSegment {
            text: text.to_string(),
            matched: false,
        }];
    }

    // Stable sort by descending UTF-16 length, mirroring
    // `.sort((a, b) => b.length - a.length)` — tie order is insertion order,
    // as V8's sort is stable.
    let mut indexed: Vec<(usize, usize, Vec<char>)> = clean_words
        .into_iter()
        .zip(word_utf16_lens)
        .enumerate()
        .map(|(i, (w, l))| (i, l, w))
        .collect();
    indexed.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    let words: Vec<Vec<char>> = indexed.into_iter().map(|(_, _, w)| w).collect();

    let text_chars: Vec<char> = text.chars().collect();
    let mut segments: Vec<SearchSegment> = Vec::new();
    let mut pos = 0;
    let mut plain_start = 0;
    while pos < text_chars.len() {
        let mut matched_len = 0;
        for w in &words {
            if matches_at(&text_chars, pos, w) {
                matched_len = w.len();
                break;
            }
        }
        if matched_len > 0 {
            if plain_start < pos {
                segments.push(SearchSegment {
                    text: text_chars[plain_start..pos].iter().collect(),
                    matched: false,
                });
            }
            segments.push(SearchSegment {
                text: text_chars[pos..pos + matched_len].iter().collect(),
                matched: true,
            });
            pos += matched_len;
            plain_start = pos;
        } else {
            pos += 1;
        }
    }
    if plain_start < text_chars.len() {
        segments.push(SearchSegment {
            text: text_chars[plain_start..].iter().collect(),
            matched: false,
        });
    }
    segments
}

/// ECMAScript whitespace — the set matched by `\s` and stripped by
/// `trim`/`trimEnd`: differs from Unicode `White_Space` (Rust's
/// `char::is_whitespace`) at U+0085 (whitespace in Rust, not in JS) and
/// U+FEFF (whitespace in JS, not in Rust).
fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// UTF-16 unit-level variant of [`is_js_whitespace`]; every JavaScript
/// whitespace character is in the BMP, so trimming never has to look inside
/// a surrogate pair.
fn is_js_whitespace_unit(u: u16) -> bool {
    matches!(
        u,
        0x0009..=0x000D
            | 0x0020
            | 0x00A0
            | 0x1680
            | 0x2000..=0x200A
            | 0x2028
            | 0x2029
            | 0x202F
            | 0x205F
            | 0x3000
            | 0xFEFF
    )
}

/// `String.prototype.trim` with the JavaScript whitespace set.
fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

fn compact_whitespace(text: &str) -> String {
    // `text.replace(/\s+/g, ' ').trim()` with JavaScript's whitespace set.
    // Collapsing per Unicode scalar is equivalent to per UTF-16 unit because
    // no whitespace character is astral.
    let mut out = String::new();
    let mut pending_space = false;
    let mut started = false;
    for c in text.chars() {
        if is_js_whitespace(c) {
            if started {
                pending_space = true;
            }
        } else {
            if pending_space {
                out.push(' ');
                pending_space = false;
            }
            out.push(c);
            started = true;
        }
    }
    out
}

/// Full lowercase rendered as UTF-16 code units, mirroring
/// `String.prototype.toLowerCase` on valid Unicode input. Rust's
/// `str::to_lowercase` implements the same Unicode default string casing —
/// including the context-sensitive final sigma — and per-character
/// expansion (`İ` → `i` + U+0307) can make the result longer than the input.
fn lowercase_utf16(s: &str) -> Vec<u16> {
    s.to_lowercase().encode_utf16().collect()
}

/// Decodes possibly-unpaired UTF-16. Windows can end inside a surrogate
/// pair (JavaScript strings carry the lone half happily); Rust `String`
/// cannot, so the lone half degrades to U+FFFD — the only place in this
/// crate where exact parity is unrepresentable in the type system.
fn decode_utf16_lossy(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

fn trim_end_units(units: &[u16]) -> &[u16] {
    let mut end = units.len();
    while end > 0 && is_js_whitespace_unit(units[end - 1]) {
        end -= 1;
    }
    &units[..end]
}

fn trim_units(units: &[u16]) -> &[u16] {
    let mut start = 0;
    let mut end = units.len();
    while start < end && is_js_whitespace_unit(units[start]) {
        start += 1;
    }
    while end > start && is_js_whitespace_unit(units[end - 1]) {
        end -= 1;
    }
    &units[start..end]
}

/// Port of `extractSnippet` with exact UTF-16-unit arithmetic.
///
/// The TypeScript original computes match offsets in the *lowercased* string
/// but slices the *original* string with them. When lowercasing expands a
/// character (`İ` → two code units) those offsets drift rightward, and the
/// TypeScript happily returns the misaligned (clamped, possibly empty)
/// window. That observable behavior — not the "corrected" alignment — is the
/// parity contract, so this port reproduces it exactly: same unit system,
/// same clamping, same empty window, no panics.
fn extract_snippet(text: &str, match_words: &[String], max_len: usize) -> String {
    let compact = compact_whitespace(text);
    let compact16: Vec<u16> = compact.encode_utf16().collect();
    if compact16.len() <= max_len {
        return compact;
    }

    let lower16 = lowercase_utf16(&compact);
    let mut best_idx: Option<usize> = None;
    for word in match_words {
        if word.encode_utf16().count() < 2 {
            continue;
        }
        let needle = lowercase_utf16(word);
        if needle.is_empty() || needle.len() > lower16.len() {
            continue;
        }
        let mut found: Option<usize> = None;
        for i in 0..=(lower16.len() - needle.len()) {
            if lower16[i..i + needle.len()] == needle[..] {
                found = Some(i);
                break;
            }
        }
        if let Some(idx) = found {
            if best_idx.is_none() || idx < best_idx.unwrap() {
                best_idx = Some(idx);
            }
        }
    }

    let len = compact16.len();
    match best_idx {
        None => {
            // `${compact.slice(0, maxLen).trimEnd()}…`
            let to = max_len.min(len);
            let slice = trim_end_units(&compact16[..to]);
            format!("{}…", decode_utf16_lossy(slice))
        }
        Some(best) => {
            let start = best.saturating_sub(48);
            let end = (start + max_len).min(len);
            let prefix = if start > 0 { "…" } else { "" };
            let suffix = if end < len { "…" } else { "" };
            // `String.prototype.slice` clamps both bounds into [0, len] and
            // yields the empty string when from >= to — it never throws.
            let from = start.min(len);
            let to = end.min(len);
            let slice: &[u16] = if from >= to { &[] } else { &compact16[from..to] };
            let trimmed = trim_units(slice);
            format!("{prefix}{}{suffix}", decode_utf16_lossy(trimmed))
        }
    }
}

/// Emulates ECMAScript `Number(x.toFixed(3))`: round the exact decimal value
/// of `x` to 3 fractional digits, ties going to the larger magnitude integer
/// numerator, then parse back.
pub fn js_to_fixed3(x: f64) -> f64 {
    if !x.is_finite() {
        return x;
    }
    // Exact decimal expansion of the double, enough digits to capture it fully.
    let exact = format!("{x:.20}");
    let neg = exact.starts_with('-');
    let digits: String = exact.trim_start_matches('-').chars().collect();
    let (int_part, frac_part) = match digits.split_once('.') {
        Some((i, f)) => (i.to_string(), f.to_string()),
        None => (digits.clone(), String::new()),
    };
    // Round the exact decimal at 3 fractional digits, half-up.
    let frac_bytes = frac_part.as_bytes();
    let mut kept: Vec<u8> = frac_bytes[..3.min(frac_bytes.len())].to_vec();
    while kept.len() < 3 {
        kept.push(b'0');
    }
    let round_up = frac_bytes.len() > 3 && frac_bytes[3] >= b'5';
    let mut int_digits: Vec<u8> = int_part.as_bytes().to_vec();
    if round_up {
        let mut i = kept.len();
        loop {
            if i == 0 {
                // Carry into the integer part.
                let mut j = int_digits.len();
                loop {
                    if j == 0 {
                        int_digits.insert(0, b'1');
                        break;
                    }
                    j -= 1;
                    if int_digits[j] == b'9' {
                        int_digits[j] = b'0';
                    } else {
                        int_digits[j] += 1;
                        break;
                    }
                }
                break;
            }
            i -= 1;
            if kept[i] == b'9' {
                kept[i] = b'0';
            } else {
                kept[i] += 1;
                break;
            }
        }
    }
    let assembled = format!(
        "{}{}.{}",
        if neg { "-" } else { "" },
        std::str::from_utf8(&int_digits).unwrap_or("0"),
        std::str::from_utf8(&kept).unwrap_or("000")
    );
    assembled.parse::<f64>().unwrap_or(x)
}

struct IndexedDoc {
    note: Note,
    field_tokens: [Vec<String>; 5],
    term_freqs: [HashMap<String, usize>; 5],
    normalized_full_text: String,
    /// Kept for parity with the TypeScript `IndexedDoc` shape; only read
    /// during indexing, like the original.
    #[allow(dead_code)]
    unique_terms: OrderedSet<String>,
}

impl IndexedDoc {
    fn tokens(&self, field: FieldKey) -> &Vec<String> {
        &self.field_tokens[field as usize]
    }

    fn freq(&self, field: FieldKey, term: &str) -> usize {
        self.term_freqs[field as usize].get(term).copied().unwrap_or(0)
    }
}

#[derive(Clone, Debug)]
struct Expansion {
    term: String,
    boost: f64,
    is_fuzzy: bool,
}

pub struct LattisSearchEngine {
    docs: OrderedMap<String, IndexedDoc>,
    inverted_index: OrderedMap<String, OrderedSet<String>>,
    trigram_to_terms: OrderedMap<Vec<u16>, OrderedSet<String>>,
    avg_field_lengths: [f64; 5],
}

const AVG_FIELD_DEFAULTS: [f64; 5] = [4.0, 3.0, 16.0, 1.0, 60.0];

impl Default for LattisSearchEngine {
    fn default() -> Self {
        Self::new(&[])
    }
}

impl LattisSearchEngine {
    pub fn new(initial_notes: &[Note]) -> Self {
        let mut engine = Self {
            docs: OrderedMap::new(),
            inverted_index: OrderedMap::new(),
            trigram_to_terms: OrderedMap::new(),
            avg_field_lengths: AVG_FIELD_DEFAULTS,
        };
        engine.rebuild(initial_notes);
        engine
    }

    pub fn rebuild(&mut self, notes: &[Note]) {
        self.docs = OrderedMap::new();
        self.inverted_index = OrderedMap::new();
        self.trigram_to_terms = OrderedMap::new();

        let mut totals = [0usize; 5];
        for note in notes {
            let lengths = self.index_note_internal(note.clone());
            for f in 0..5 {
                totals[f] += lengths[f];
            }
        }

        let count = notes.len().max(1) as f64;
        for f in 0..5 {
            self.avg_field_lengths[f] = (totals[f] as f64 / count).max(1.0);
        }
    }

    /// Indexes one note and returns its per-field token counts (used by
    /// `rebuild` to compute average field lengths).
    fn index_note_internal(&mut self, note: Note) -> [usize; 5] {
        let field_tokens = [
            tokenize(&note.title),
            tokenize(&note.tags.join(" ")),
            tokenize(&note.summary),
            tokenize(note.category.as_str()),
            tokenize(&note.content),
        ];

        let mut term_freqs: [HashMap<String, usize>; 5] = Default::default();
        for (f, tokens) in field_tokens.iter().enumerate() {
            for t in tokens {
                *term_freqs[f].entry(t.clone()).or_insert(0) += 1;
            }
        }

        let mut unique_terms = OrderedSet::new();
        for tokens in &field_tokens {
            for t in tokens {
                unique_terms.add(t.clone());
            }
        }

        let normalized_full_text = format!(
            "{} {} {} {} {}",
            note.title,
            note.summary,
            note.tags.join(" "),
            note.category.as_str(),
            note.content
        )
        .to_lowercase();

        let field_lengths: [usize; 5] = [
            field_tokens[0].len(),
            field_tokens[1].len(),
            field_tokens[2].len(),
            field_tokens[3].len(),
            field_tokens[4].len(),
        ];
        let terms_for_index: Vec<String> = unique_terms.iter().cloned().collect();

        let doc = IndexedDoc {
            note: note.clone(),
            field_tokens,
            term_freqs,
            normalized_full_text,
            unique_terms,
        };

        self.docs.insert(note.id.clone(), doc);

        for term in terms_for_index {
            if !self.inverted_index.contains_key(&term) {
                self.inverted_index.insert(term.clone(), OrderedSet::new());
            }
            self.inverted_index
                .get_mut(&term)
                .expect("postings set just inserted")
                .add(note.id.clone());

            for tri in generate_trigrams(&term) {
                if !self.trigram_to_terms.contains_key(&tri) {
                    self.trigram_to_terms.insert(tri.clone(), OrderedSet::new());
                }
                self.trigram_to_terms
                    .get_mut(&tri)
                    .expect("trigram set just inserted")
                    .add(term.clone());
            }
        }

        field_lengths
    }

    fn expand_term(&self, q_term: &str) -> Vec<Expansion> {
        let mut matches: OrderedMap<String, (f64, bool)> = OrderedMap::new();

        // 1. Exact match
        if self.inverted_index.contains_key(q_term) {
            matches.insert(q_term.to_string(), (1.0, false));
        }

        // 2. Prefix match + trigram candidate gathering
        let mut candidate_terms: OrderedSet<String> = OrderedSet::new();
        let trigrams = generate_trigrams(q_term);
        for tri in &trigrams {
            if let Some(set) = self.trigram_to_terms.get(tri) {
                for t in set.iter() {
                    candidate_terms.add(t.clone());
                }
            }
        }

        let q_chars: Vec<char> = q_term.chars().collect();
        // `qTerm.length` in the TypeScript original is a UTF-16 unit count:
        // astral query characters count double for the branch thresholds.
        let q_len = q_term.encode_utf16().count();

        if q_len <= 2 {
            for vocab_term in self.inverted_index.keys() {
                if starts_with_chars(vocab_term, &q_chars) {
                    matches.insert(vocab_term.clone(), (0.85, false));
                }
            }
        } else {
            let max_edits = if q_len >= 6 { 2 } else { 1 };
            for vocab_term in candidate_terms.iter() {
                if matches.contains_key(vocab_term) {
                    continue;
                }
                if starts_with_chars(vocab_term, &q_chars) {
                    matches.insert(vocab_term.clone(), (0.88, false));
                    continue;
                }
                if contains_chars(vocab_term, &q_chars) && q_len >= 3 {
                    matches.insert(vocab_term.clone(), (0.72, false));
                    continue;
                }
                let dist = damerau_levenshtein(q_term, vocab_term, max_edits);
                if dist <= max_edits {
                    let boost = if dist == 1 { 0.65 } else { 0.45 };
                    matches.insert(vocab_term.clone(), (boost, true));
                }
            }
        }

        matches
            .iter()
            .map(|(term, (boost, is_fuzzy))| Expansion {
                term: term.clone(),
                boost: *boost,
                is_fuzzy: *is_fuzzy,
            })
            .collect()
    }

    fn matches_operators(&self, note: &Note, ops: &ParsedOperators) -> bool {
        if let Some(cat) = &ops.category {
            let cat_lower = note.category.as_str().to_lowercase();
            if !cat_lower.contains(cat.as_str()) {
                return false;
            }
        }
        if let Some(tag) = &ops.tag {
            let has_tag = note
                .tags
                .iter()
                .any(|t| t.to_lowercase().contains(tag.as_str()));
            if !has_tag {
                return false;
            }
        }
        if let Some(pinned) = ops.pinned {
            if note.pinned != pinned {
                return false;
            }
        }
        if let Some(sealed) = ops.sealed {
            if note.security.sealed != sealed {
                return false;
            }
        }
        if let Some(ai_status) = &ops.ai_status {
            let normalized = if ai_status == "pending" {
                crate::types::AI_STATUS_PENDING_REVIEW
            } else {
                ai_status.as_str()
            };
            if note.ai_status != normalized {
                return false;
            }
        }
        true
    }

    pub fn search(&self, raw_query: &str, limit: usize) -> SearchQueryResult {
        let start = Instant::now();
        let parsed = parse_search_query(raw_query);
        let total_docs = self.docs.len();

        let has_free_terms = !parsed.terms.is_empty() || !parsed.phrases.is_empty();
        let has_operators = !parsed.operator_labels.is_empty();

        if !has_free_terms && !has_operators {
            let mut all_hits: Vec<SearchHit> = self
                .docs
                .iter()
                .map(|(_, doc)| {
                    let title = if doc.note.title.is_empty() {
                        "Untitled thought".to_string()
                    } else {
                        doc.note.title.clone()
                    };
                    let body = if !doc.note.summary.is_empty() {
                        doc.note.summary.clone()
                    } else {
                        doc.note.content.clone()
                    };
                    SearchHit {
                        note: doc.note.clone(),
                        score: if doc.note.pinned { 2.0 } else { 1.0 },
                        matched_fields: Vec::new(),
                        title_segments: vec![SearchSegment {
                            text: title,
                            matched: false,
                        }],
                        snippet_segments: vec![SearchSegment {
                            text: extract_snippet(&body, &[], 150),
                            matched: false,
                        }],
                        fuzzy_matched: false,
                    }
                })
                .collect();
            all_hits.sort_by(|a, b| {
                if a.note.pinned != b.note.pinned {
                    return if a.note.pinned {
                        std::cmp::Ordering::Less
                    } else {
                        std::cmp::Ordering::Greater
                    };
                }
                b.note.updated_at.cmp(&a.note.updated_at)
            });
            let hits = all_hits.into_iter().take(limit).collect();
            return SearchQueryResult {
                hits,
                elapsed_ms: elapsed_ms(start),
                total_indexed: total_docs,
                parsed_operators: parsed.operator_labels.clone(),
                query_terms: Vec::new(),
            };
        }

        if !has_free_terms && has_operators {
            let mut filtered: Vec<SearchHit> = Vec::new();
            for (_, doc) in self.docs.iter() {
                if !self.matches_operators(&doc.note, &parsed.operators) {
                    continue;
                }
                let title = if doc.note.title.is_empty() {
                    "Untitled thought".to_string()
                } else {
                    doc.note.title.clone()
                };
                let body = if !doc.note.summary.is_empty() {
                    doc.note.summary.clone()
                } else {
                    doc.note.content.clone()
                };
                filtered.push(SearchHit {
                    note: doc.note.clone(),
                    score: if doc.note.pinned { 12.0 } else { 10.0 },
                    matched_fields: parsed.operator_labels.clone(),
                    title_segments: vec![SearchSegment {
                        text: title,
                        matched: false,
                    }],
                    snippet_segments: vec![SearchSegment {
                        text: extract_snippet(&body, &[], 150),
                        matched: false,
                    }],
                    fuzzy_matched: false,
                });
            }
            filtered.sort_by(|a, b| b.note.updated_at.cmp(&a.note.updated_at));
            let hits = filtered.into_iter().take(limit).collect();
            return SearchQueryResult {
                hits,
                elapsed_ms: elapsed_ms(start),
                total_indexed: total_docs,
                parsed_operators: parsed.operator_labels.clone(),
                query_terms: Vec::new(),
            };
        }

        // Hybrid BM25F + fuzzy + phrase scoring.
        struct Acc {
            score: f64,
            matched_terms_count: usize,
            matched_vocab_words: OrderedSet<String>,
            matched_fields: OrderedSet<String>,
            fuzzy_matched: bool,
        }

        let mut doc_scores: OrderedMap<String, Acc> = OrderedMap::new();

        for q_term in &parsed.terms {
            let expansions = self.expand_term(q_term);
            let mut docs_hit_for_this_query_term: HashSet<String> = HashSet::new();

            for exp in &expansions {
                let postings = match self.inverted_index.get(&exp.term) {
                    Some(p) => p,
                    None => continue,
                };
                let df = postings.len() as f64;
                let idf = ((total_docs as f64 - df + 0.5) / (df + 0.5) + 1.0).ln();

                for doc_id in postings.iter() {
                    let doc = match self.docs.get(doc_id) {
                        Some(d) => d,
                        None => continue,
                    };
                    if !self.matches_operators(&doc.note, &parsed.operators) {
                        continue;
                    }

                    let mut bm25_sum = 0.0f64;
                    let mut hit_fields: Vec<FieldKey> = Vec::new();

                    for (field, weight) in FIELD_WEIGHTS {
                        let tf = doc.freq(field, &exp.term) as f64;
                        if tf > 0.0 {
                            let dl = doc.tokens(field).len().max(1) as f64;
                            let avgdl = self.avg_field_lengths[field as usize];
                            let tf_norm = (tf * (BM25_K1 + 1.0))
                                / (tf + BM25_K1 * (1.0 - BM25_B + BM25_B * (dl / avgdl)));
                            bm25_sum += weight * tf_norm;
                            hit_fields.push(field);
                        }
                    }

                    let term_score = idf * bm25_sum * exp.boost;
                    let acc = doc_scores.get_mut(doc_id);
                    let acc = match acc {
                        Some(a) => a,
                        None => {
                            doc_scores.insert(
                                doc_id.clone(),
                                Acc {
                                    score: 0.0,
                                    matched_terms_count: 0,
                                    matched_vocab_words: OrderedSet::new(),
                                    matched_fields: OrderedSet::new(),
                                    fuzzy_matched: false,
                                },
                            );
                            doc_scores
                                .get_mut(doc_id)
                                .expect("inserted accumulator must be present")
                        }
                    };

                    acc.score += term_score;
                    if !docs_hit_for_this_query_term.contains(doc_id) {
                        acc.matched_terms_count += 1;
                        docs_hit_for_this_query_term.insert(doc_id.clone());
                    }
                    acc.matched_vocab_words.add(exp.term.clone());
                    if exp.is_fuzzy {
                        acc.fuzzy_matched = true;
                    }
                    for f in &hit_fields {
                        acc.matched_fields.add(f.as_str().to_string());
                    }
                }
            }
        }

        // Exact phrase evaluation & boost.
        if !parsed.phrases.is_empty() {
            let doc_ids: Vec<String> = self.docs.keys().cloned().collect();
            for doc_id in doc_ids {
                let doc = self.docs.get(&doc_id).expect("doc list is stable");
                if !self.matches_operators(&doc.note, &parsed.operators) {
                    continue;
                }
                let mut all_phrases_hit = true;
                for phrase in &parsed.phrases {
                    if !doc.normalized_full_text.contains(phrase.as_str()) {
                        all_phrases_hit = false;
                        break;
                    }
                }
                if all_phrases_hit {
                    if !doc_scores.contains_key(&doc_id) {
                        doc_scores.insert(
                            doc_id.clone(),
                            Acc {
                                score: 0.0,
                                matched_terms_count: parsed.terms.len(),
                                matched_vocab_words: OrderedSet::new(),
                                matched_fields: {
                                    let mut s = OrderedSet::new();
                                    s.add("phrase".to_string());
                                    s
                                },
                                fuzzy_matched: false,
                            },
                        );
                    }
                    let acc = doc_scores
                        .get_mut(&doc_id)
                        .expect("inserted accumulator must be present");
                    acc.score += 12.0;
                    for p in &parsed.phrases {
                        acc.matched_vocab_words.add(p.clone());
                    }
                } else if doc_scores.contains_key(&doc_id) {
                    doc_scores.remove(&doc_id);
                }
            }
        }

        // Build final ranked hits.
        let mut hits: Vec<SearchHit> = Vec::new();
        for (doc_id, acc) in doc_scores.iter() {
            let doc = match self.docs.get(doc_id) {
                Some(d) => d,
                None => continue,
            };

            let coverage = if !parsed.terms.is_empty() {
                acc.matched_terms_count as f64 / parsed.terms.len() as f64
            } else {
                1.0
            };
            let pin_bonus = if doc.note.pinned { 0.35 } else { 0.0 };
            let final_score = acc.score * (0.4 + 0.6 * coverage) + pin_bonus;

            let mut highlight_words: Vec<String> = Vec::new();
            highlight_words.extend(parsed.terms.iter().cloned());
            highlight_words.extend(parsed.phrases.iter().cloned());
            highlight_words.extend(acc.matched_vocab_words.iter().cloned());

            let body_source = if !doc.note.summary.is_empty()
                && acc.matched_fields.contains(&"summary".to_string())
                && !acc.matched_fields.contains(&"content".to_string())
            {
                doc.note.summary.clone()
            } else if !doc.note.content.is_empty() {
                doc.note.content.clone()
            } else {
                doc.note.summary.clone()
            };

            let snippet_text = extract_snippet(&body_source, &highlight_words, 155);

            let title = if doc.note.title.is_empty() {
                "Untitled thought".to_string()
            } else {
                doc.note.title.clone()
            };

            hits.push(SearchHit {
                note: doc.note.clone(),
                score: js_to_fixed3(final_score),
                matched_fields: acc.matched_fields.iter().cloned().collect(),
                title_segments: build_segments(&title, &highlight_words),
                snippet_segments: build_segments(&snippet_text, &highlight_words),
                fuzzy_matched: acc.fuzzy_matched,
            });
        }

        hits.sort_by(|a, b| {
            if b.score != a.score {
                return b
                    .score
                    .partial_cmp(&a.score)
                    .unwrap_or(std::cmp::Ordering::Equal);
            }
            b.note.updated_at.cmp(&a.note.updated_at)
        });

        let mut query_terms = parsed.terms.clone();
        query_terms.extend(parsed.phrases.iter().cloned());

        SearchQueryResult {
            hits: hits.into_iter().take(limit).collect(),
            elapsed_ms: elapsed_ms(start),
            total_indexed: total_docs,
            parsed_operators: parsed.operator_labels.clone(),
            query_terms,
        }
    }
}

fn elapsed_ms(start: Instant) -> f64 {
    let ms = start.elapsed().as_secs_f64() * 1000.0;
    (ms.max(0.05) * 100.0).round() / 100.0
}

/// `vocabTerm.startsWith(qTerm)` on chars.
fn starts_with_chars(vocab: &str, prefix: &[char]) -> bool {
    let v: Vec<char> = vocab.chars().collect();
    v.len() >= prefix.len() && v[..prefix.len()] == prefix[..]
}

/// `vocabTerm.includes(qTerm)` on chars.
fn contains_chars(vocab: &str, needle: &[char]) -> bool {
    if needle.is_empty() {
        return true;
    }
    let v: Vec<char> = vocab.chars().collect();
    if v.len() < needle.len() {
        return false;
    }
    (0..=(v.len() - needle.len())).any(|i| v[i..i + needle.len()] == needle[..])
}

pub fn get_suggested_search_operators() -> Vec<(String, String)> {
    vec![
        ("cat:architecture".to_string(), "Architecture notes".to_string()),
        ("status:raw".to_string(), "Unorganized brain-dumps".to_string()),
        ("pq:sealed".to_string(), "PQ encrypted notes".to_string()),
        ("is:pinned".to_string(), "Pinned notes".to_string()),
        ("tag:starknet".to_string(), "Starknet tagged".to_string()),
    ]
}

/// Port of `normalizeCategory`.
pub fn normalize_category(input: Option<&str>) -> NoteCategory {
    let input = match input {
        Some(s) if !js_trim(s).is_empty() => js_trim(s).to_lowercase(),
        _ => return NoteCategory::Uncategorized,
    };
    match input.as_str() {
        "architecture" | "arch" | "engineering" | "systems" => NoteCategory::Architecture,
        "tasks" | "task" | "checklist" | "todo" => NoteCategory::Tasks,
        "ideas" | "idea" | "product" | "strategy" => NoteCategory::Ideas,
        "code" | "snippet" | "sql" => NoteCategory::Code,
        "meetings" | "meeting" | "sync" => NoteCategory::Meetings,
        "reference" | "reading" | "research" => NoteCategory::Reference,
        "uncategorized" => NoteCategory::Uncategorized,
        _ => NoteCategory::Uncategorized,
    }
}
