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

#[test]
fn trigram_generation() {
    assert_eq!(generate_trigrams("ab"), vec!["ab"]);
    assert_eq!(generate_trigrams("abc"), vec![" ab", "abc", "bc "]);
    assert_eq!(
        generate_trigrams("abcd"),
        vec![" ab", "abc", "bcd", "cd "]
    );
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
