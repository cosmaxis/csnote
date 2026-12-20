//! Golden-vector parity tests for the search engine. Fixtures were produced
//! by running the real TypeScript `LattisSearchEngine` from
//! `core/lattisSearch.ts`; see `rust/scripts/generate_golden_vectors.ts`.
//!
//! Scores are compared as exact `f64` bit patterns after the same
//! `toFixed(3)` rounding the TypeScript applies, and hit ordering/segments/
//! matched-field ordering must be identical.

use lattis_core::search::{
    damerau_levenshtein, parse_search_query, tokenize, LattisSearchEngine,
};
use lattis_core::types::Note;

fn fixture() -> serde_json::Value {
    serde_json::from_str(include_str!("fixtures/search_vectors.json"))
        .expect("valid search fixture json")
}

#[test]
fn tokenize_parity() {
    let v = fixture();
    for case in v["tokenizeCases"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        let expected: Vec<String> = serde_json::from_value(case["output"].clone()).unwrap();
        assert_eq!(tokenize(input), expected, "tokenize mismatch for {input:?}");
    }
}

#[test]
fn damerau_levenshtein_parity() {
    let v = fixture();
    for case in v["damerauCases"].as_array().unwrap() {
        let a = case["a"].as_str().unwrap();
        let b = case["b"].as_str().unwrap();
        let max_dist = case["maxDist"].as_u64().unwrap() as usize;
        let expected = case["output"].as_u64().unwrap() as usize;
        assert_eq!(
            damerau_levenshtein(a, b, max_dist),
            expected,
            "damerauLevenshtein({a:?}, {b:?}, {max_dist}) mismatch"
        );
    }
}

#[test]
fn parse_query_parity() {
    let v = fixture();
    for case in v["parseCases"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        let out = &case["output"];
        let parsed = parse_search_query(input);

        let expected_terms: Vec<String> = serde_json::from_value(out["terms"].clone()).unwrap();
        let expected_phrases: Vec<String> = serde_json::from_value(out["phrases"].clone()).unwrap();
        let expected_labels: Vec<String> =
            serde_json::from_value(out["operatorLabels"].clone()).unwrap();

        assert_eq!(parsed.terms, expected_terms, "terms mismatch for {input:?}");
        assert_eq!(parsed.phrases, expected_phrases, "phrases mismatch for {input:?}");
        assert_eq!(
            parsed.operator_labels, expected_labels,
            "operator labels mismatch for {input:?}"
        );

        let ops = &out["operators"];
        let expected_category = ops["category"].as_str().map(|s| s.to_string());
        let expected_tag = ops["tag"].as_str().map(|s| s.to_string());
        let expected_pinned = ops["pinned"].as_bool();
        let expected_sealed = ops["sealed"].as_bool();
        let expected_ai_status = ops["aiStatus"].as_str().map(|s| s.to_string());

        assert_eq!(
            parsed.operators.category, expected_category,
            "category operator mismatch for {input:?}"
        );
        assert_eq!(parsed.operators.tag, expected_tag, "tag operator mismatch for {input:?}");
        assert_eq!(
            parsed.operators.pinned, expected_pinned,
            "pinned operator mismatch for {input:?}"
        );
        assert_eq!(
            parsed.operators.sealed, expected_sealed,
            "sealed operator mismatch for {input:?}"
        );
        assert_eq!(
            parsed.operators.ai_status, expected_ai_status,
            "aiStatus operator mismatch for {input:?}"
        );
    }
}

#[test]
fn search_results_parity() {
    let v = fixture();
    let corpus: Vec<Note> = serde_json::from_value(v["corpus"].clone()).expect("corpus parses");
    let engine = LattisSearchEngine::new(&corpus);

    let mut failures: Vec<String> = Vec::new();

    for case in v["queries"].as_array().unwrap() {
        let query = case["query"].as_str().unwrap();
        let limit = case["limit"].as_u64().unwrap() as usize;
        let expected = &case["result"];

        let result = engine.search(query, limit);

        assert_eq!(
            result.total_indexed,
            expected["totalIndexed"].as_u64().unwrap() as usize,
            "totalIndexed mismatch for query {query:?}"
        );
        let expected_operators: Vec<String> =
            serde_json::from_value(expected["parsedOperators"].clone()).unwrap();
        assert_eq!(
            result.parsed_operators, expected_operators,
            "parsedOperators mismatch for query {query:?}"
        );
        let expected_terms: Vec<String> =
            serde_json::from_value(expected["queryTerms"].clone()).unwrap();
        assert_eq!(result.query_terms, expected_terms, "queryTerms mismatch for query {query:?}");

        let expected_hits = expected["hits"].as_array().unwrap();
        if result.hits.len() != expected_hits.len() {
            failures.push(format!(
                "query {query:?}: hit count {} != expected {}",
                result.hits.len(),
                expected_hits.len()
            ));
            continue;
        }

        for (i, (hit, expected_hit)) in result.hits.iter().zip(expected_hits.iter()).enumerate() {
            let expected_note: Note = serde_json::from_value(expected_hit["note"].clone()).unwrap();
            if hit.note != expected_note {
                failures.push(format!("query {query:?} hit {i}: note payload mismatch"));
            }
            let expected_score = expected_hit["score"].as_f64().unwrap();
            if hit.score.to_bits() != expected_score.to_bits() {
                failures.push(format!(
                    "query {query:?} hit {i} ({}): score {:.17} != expected {:.17}",
                    hit.note.id, hit.score, expected_score
                ));
            }
            let expected_fields: Vec<String> =
                serde_json::from_value(expected_hit["matchedFields"].clone()).unwrap();
            if hit.matched_fields != expected_fields {
                failures.push(format!(
                    "query {query:?} hit {i} ({}): matchedFields {:?} != {:?}",
                    hit.note.id, hit.matched_fields, expected_fields
                ));
            }
            let expected_title_segs: Vec<lattis_core::types::SearchSegment> =
                serde_json::from_value(expected_hit["titleSegments"].clone()).unwrap();
            if hit.title_segments != expected_title_segs {
                failures.push(format!(
                    "query {query:?} hit {i} ({}): titleSegments {:?} != {:?}",
                    hit.note.id, hit.title_segments, expected_title_segs
                ));
            }
            let expected_snippet_segs: Vec<lattis_core::types::SearchSegment> =
                serde_json::from_value(expected_hit["snippetSegments"].clone()).unwrap();
            if hit.snippet_segments != expected_snippet_segs {
                failures.push(format!(
                    "query {query:?} hit {i} ({}): snippetSegments {:?} != {:?}",
                    hit.note.id, hit.snippet_segments, expected_snippet_segs
                ));
            }
            let expected_fuzzy = expected_hit["fuzzyMatched"].as_bool().unwrap();
            if hit.fuzzy_matched != expected_fuzzy {
                failures.push(format!(
                    "query {query:?} hit {i} ({}): fuzzyMatched {} != {}",
                    hit.note.id, hit.fuzzy_matched, expected_fuzzy
                ));
            }
        }
    }

    assert!(failures.is_empty(), "search parity failures:\n{}", failures.join("\n"));
}

/// Ranking-order parity: hit ids in exact TypeScript order, so multi-term
/// coverage multipliers and tie-breaking are proven identical.
#[test]
fn search_ranking_order_parity() {
    let v = fixture();
    let corpus: Vec<Note> = serde_json::from_value(v["corpus"].clone()).unwrap();
    let engine = LattisSearchEngine::new(&corpus);

    for case in v["queries"].as_array().unwrap() {
        let query = case["query"].as_str().unwrap();
        let limit = case["limit"].as_u64().unwrap() as usize;
        let result = engine.search(query, limit);
        let rust_order: Vec<&str> = result.hits.iter().map(|h| h.note.id.as_str()).collect();
        let ts_order: Vec<&str> = case["result"]["hits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["note"]["id"].as_str().unwrap())
            .collect();
        assert_eq!(rust_order, ts_order, "ranking order mismatch for query {query:?}");
    }
}
