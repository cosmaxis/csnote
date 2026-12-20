//! Unit tests for search engine internals beyond the golden-vector corpus.

use lattis_core::search::{
    damerau_levenshtein, generate_trigrams, normalize_category, parse_search_query, tokenize,
    LattisSearchEngine,
};
use lattis_core::types::{Note, NoteCategory, NoteSecurityMeta};

fn make_note(id: &str, title: &str, content: &str) -> Note {
    Note {
        id: id.to_string(),
        title: title.to_string(),
        content: content.to_string(),
        summary: String::new(),
        category: NoteCategory::Uncategorized,
        tags: Vec::new(),
        pinned: false,
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_000_000,
        deleted_at: None,
        sort_rank: None,
        sync_version: None,
        sync_account_uid: None,
        sync_content_incomplete: None,
        ai_status: "raw".to_string(),
        security: NoteSecurityMeta::default(),
    }
}

fn trigram_strings(token: &str) -> Vec<String> {
    generate_trigrams(token)
        .iter()
        .map(|t| String::from_utf16_lossy(t))
        .collect()
}

#[test]
fn trigram_generation() {
    assert_eq!(trigram_strings("ab"), vec!["ab"]);
    assert_eq!(trigram_strings("abc"), vec![" ab", "abc", "bc "]);
    assert_eq!(
        trigram_strings("abcd"),
        vec![" ab", "abc", "bcd", "cd "]
    );
    // UTF-16-unit semantics: an astral character is two units, so a
    // two-scalar token of astral characters takes the padded-window path
    // (unit length 4) instead of the short-token path (scalar length 2).
    let astral = generate_trigrams("\u{1F600}\u{1F600}");
    assert!(astral.len() > 1, "astral pair must window in UTF-16 units");
    // Windows can carry lone surrogate halves; they stay exact as u16 units.
    let units: Vec<u16> = "\u{1F600}\u{1F600}".encode_utf16().collect();
    assert_eq!(astral[0], {
        let mut v = vec![0x20u16];
        v.extend_from_slice(&units[..2]);
        v
    });
}

#[test]
fn damerau_transposition_and_threshold() {
    assert_eq!(damerau_levenshtein("ab", "ba", 2), 1); // transposition
    assert_eq!(damerau_levenshtein("abc", "abc", 2), 0);
    assert_eq!(damerau_levenshtein("abc", "xyz", 2), 3);
    // Early exit: length difference beyond threshold returns maxDist + 1.
    assert_eq!(damerau_levenshtein("a", "abcdef", 2), 3);
}

#[test]
fn tokenize_edge_cases() {
    assert!(tokenize("").is_empty());
    assert!(tokenize("   ").is_empty());
    // Leading/trailing dashes, underscores, hashes stripped; inner kept.
    assert_eq!(tokenize("--keep-this--"), vec!["keep-this"]);
    assert_eq!(tokenize("#tag"), vec!["tag"]);
    assert_eq!(tokenize("_under_"), vec!["under"]);
}

#[test]
fn operators_do_not_leak_into_terms() {
    let parsed = parse_search_query("cat:architecture is:pinned starknet");
    assert_eq!(parsed.terms, vec!["starknet"]);
    assert_eq!(parsed.operators.category.as_deref(), Some("architecture"));
    assert_eq!(parsed.operators.pinned, Some(true));
}

#[test]
fn normalize_category_mapping() {
    assert_eq!(normalize_category(Some("arch")), NoteCategory::Architecture);
    assert_eq!(normalize_category(Some("TODO")), NoteCategory::Tasks);
    assert_eq!(normalize_category(Some("strategy")), NoteCategory::Ideas);
    assert_eq!(normalize_category(Some("sql")), NoteCategory::Code);
    assert_eq!(normalize_category(Some("sync")), NoteCategory::Meetings);
    assert_eq!(normalize_category(Some("research")), NoteCategory::Reference);
    assert_eq!(normalize_category(Some("unknown-string")), NoteCategory::Uncategorized);
    assert_eq!(normalize_category(None), NoteCategory::Uncategorized);
    assert_eq!(normalize_category(Some("   ")), NoteCategory::Uncategorized);
}

#[test]
fn empty_engine_returns_no_hits() {
    let engine = LattisSearchEngine::new(&[]);
    let result = engine.search("anything", 50);
    assert!(result.hits.is_empty());
    assert_eq!(result.total_indexed, 0);
}

#[test]
fn rebuild_reindexes_corpus() {
    let mut engine = LattisSearchEngine::new(&[make_note("n1", "alpha", "first body")]);
    assert_eq!(engine.search("alpha", 50).hits.len(), 1);
    engine.rebuild(&[make_note("n2", "beta", "second body")]);
    assert!(engine.search("alpha", 50).hits.is_empty());
    assert_eq!(engine.search("beta", 50).hits.len(), 1);
}

#[test]
fn multi_term_coverage_ranks_full_matches_first() {
    let notes = vec![
        make_note("full", "alpha beta", "alpha beta gamma"),
        make_note("partial", "alpha only", "alpha"),
    ];
    let engine = LattisSearchEngine::new(&notes);
    let result = engine.search("alpha beta", 50);
    assert_eq!(result.hits.len(), 2);
    assert_eq!(result.hits[0].note.id, "full");
}

#[test]
fn typo_tolerance_finds_fuzzy_match() {
    let notes = vec![make_note("n", "encryption design", "encryption")];
    let engine = LattisSearchEngine::new(&notes);
    let result = engine.search("encrytpion", 50);
    assert_eq!(result.hits.len(), 1);
    assert!(result.hits[0].fuzzy_matched);
}

#[test]
fn untitled_notes_fall_back_to_placeholder() {
    let notes = vec![make_note("n", "", "some content with keywordfind")];
    let engine = LattisSearchEngine::new(&notes);
    let result = engine.search("keywordfind", 50);
    assert_eq!(result.hits.len(), 1);
    assert_eq!(result.hits[0].title_segments[0].text, "Untitled thought");
}

#[test]
fn limit_truncates_results() {
    let notes: Vec<Note> = (0..10)
        .map(|i| make_note(&format!("n{i}"), "common title", "common body"))
        .collect();
    let engine = LattisSearchEngine::new(&notes);
    assert_eq!(engine.search("common", 3).hits.len(), 3);
    assert_eq!(engine.search("common", 50).hits.len(), 10);
}

#[test]
fn js_to_fixed3_rounding_matches_tofixed_semantics() {
    use lattis_core::search::js_to_fixed3;
    assert_eq!(js_to_fixed3(11.1424), 11.142);
    // Exact ties (1/16 = 0.0625, 17/16 = 1.0625 exactly representable) round
    // to the larger numerator, matching ECMAScript toFixed semantics.
    assert_eq!(js_to_fixed3(0.0625), 0.063);
    assert_eq!(js_to_fixed3(1.0625), 1.063);
    assert_eq!(js_to_fixed3(0.0), 0.0);
    assert_eq!(js_to_fixed3(2.0), 2.0);
    assert_eq!(js_to_fixed3(1.0004999999999), 1.0);
    assert_eq!(js_to_fixed3(99.9999), 100.0);
    assert_eq!(js_to_fixed3(2.675), 2.675);
}

// -- Regression tests for lowercase-expansion/astral snippet handling -------
// The contract is the observable behavior of `core/lattisSearch.ts`: match
// offsets computed in the lowercased string slice the original string with
// JavaScript's clamping (never-throwing) semantics. These tests pin both the
// absence of panics and the exact TypeScript outputs.

#[test]
fn expansion_trap_does_not_panic_and_matches_typescript() {
    // "İ".repeat(200) + " target": lowercasing doubles the dotted-I region,
    // so the match offset in the lowercased buffer overshoots the original
    // string entirely. TypeScript returns the single-character snippet "…";
    // the pre-fix Rust port panicked slicing the char vector.
    let notes = vec![make_note("trap", "t", &format!("{} target", "\u{0130}".repeat(200)))];
    let engine = LattisSearchEngine::new(&notes);
    let result = engine.search("target", 50);
    assert_eq!(result.hits.len(), 1);
    let snippet: String = result.hits[0]
        .snippet_segments
        .iter()
        .map(|s| s.text.as_str())
        .collect();
    assert_eq!(snippet, "\u{2026}", "must reproduce the degenerate TS window");
}

#[test]
fn astral_window_boundaries_do_not_panic() {
    // Astral filler pushes the target word beyond the window cutoff; every
    // boundary computation is in UTF-16 units, so this must never panic even
    // when the window edge lands inside a surrogate pair.
    for reps in [30, 48, 49, 50, 51, 60, 100] {
        let content = format!(
            "{}terminal targetword deep inside",
            "\u{1F600}\u{1F389}\u{1F680} filler words. ".repeat(reps)
        );
        let notes = vec![make_note("astral", "t", &content)];
        let engine = LattisSearchEngine::new(&notes);
        let result = engine.search("targetword", 50);
        assert_eq!(result.hits.len(), 1, "reps={reps}");
        // Concatenated segments always reassemble the snippet string.
        let snippet: String = result.hits[0]
            .snippet_segments
            .iter()
            .map(|s| s.text.as_str())
            .collect();
        assert!(!snippet.is_empty(), "reps={reps}");
    }
}

#[test]
fn js_whitespace_semantics_in_snippets() {
    // U+FEFF is whitespace in JavaScript but not in Unicode White_Space;
    // U+0085 is the reverse. Compaction must follow the JavaScript set.
    use lattis_core::search::tokenize as tok;
    assert_eq!(tok("mid\u{0085}embedded"), vec!["mid\u{0085}embedded"]);
    assert_eq!(tok("nel\u{FEFF}and"), vec!["nel", "and"]);
}

#[test]
fn astral_trigram_candidate_gathering() {
    // Query terms containing astral characters must still reach the indexed
    // astral token through the UTF-16-unit trigram index.
    let notes = vec![make_note("n", "t", "prefix \u{1F600}\u{1F389}\u{1F680} suffix")];
    let engine = LattisSearchEngine::new(&notes);
    let result = engine.search("\u{1F600}\u{1F389}\u{1F680}", 50);
    assert_eq!(result.hits.len(), 1);
    assert_eq!(result.hits[0].note.id, "n");
}

#[test]
fn damerau_utf16_unit_semantics() {
    // 😀 (U+1F600) vs 😁 (U+1F601) differ only in the trailing surrogate:
    // one substitution in UTF-16 units.
    assert_eq!(damerau_levenshtein("\u{1F600}", "\u{1F601}", 2), 1);
    assert_eq!(damerau_levenshtein("\u{1F600}", "\u{1F600}", 2), 0);
}
