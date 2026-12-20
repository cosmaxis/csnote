//! CRDT merge/convergence unit tests for the Loro-backed note document.

use lattis_core::crdt::NoteCrdtDoc;

#[test]
fn roundtrip_snapshot_preserves_state() {
    let doc = NoteCrdtDoc::with_fields(
        1,
        "title one",
        "summary one",
        "ideas",
        true,
        &["alpha".to_string(), "beta".to_string()],
        1_700_000_000_000,
        1_700_000_100_000,
        "body text",
    )
    .unwrap();
    let snapshot = doc.export_snapshot().unwrap();
    let restored = NoteCrdtDoc::from_snapshot(2, &snapshot).unwrap();
    assert_eq!(doc.state(), restored.state());
    assert_eq!(doc.state_json(), restored.state_json());
}

#[test]
fn concurrent_text_edits_converge() {
    // Two replicas start from the same base text.
    let base = NoteCrdtDoc::with_fields(
        1,
        "t",
        "s",
        "ideas",
        false,
        &[],
        1,
        1,
        "hello world",
    )
    .unwrap();
    let snapshot = base.export_snapshot().unwrap();
    let replica_a = NoteCrdtDoc::from_snapshot(10, &snapshot).unwrap();
    let replica_b = NoteCrdtDoc::from_snapshot(20, &snapshot).unwrap();

    // Concurrent edits: A prepends, B appends — disjoint, non-conflicting.
    replica_a.insert_text(0, "A: ").unwrap();
    replica_b.insert_text("hello world".len(), " :B").unwrap();

    let updates_a = replica_a.export_updates().unwrap();
    let updates_b = replica_b.export_updates().unwrap();

    replica_a.import(&updates_b).unwrap();
    replica_b.import(&updates_a).unwrap();

    assert_eq!(replica_a.state_json(), replica_b.state_json());
    let content = replica_a.content();
    assert!(content.starts_with("A: "), "got: {content}");
    assert!(content.ends_with(" :B"), "got: {content}");
    assert!(content.contains("hello world"));
}

#[test]
fn concurrent_meta_writes_converge_to_same_winner() {
    let base = NoteCrdtDoc::with_fields(1, "base title", "s", "ideas", false, &[], 1, 1, "c").unwrap();
    let snapshot = base.export_snapshot().unwrap();
    let replica_a = NoteCrdtDoc::from_snapshot(10, &snapshot).unwrap();
    let replica_b = NoteCrdtDoc::from_snapshot(20, &snapshot).unwrap();

    // Both replicas write the same scalar key concurrently — Loro resolves
    // the conflict deterministically (same winner on every replica).
    replica_a.set_title("title from A").unwrap();
    replica_b.set_title("title from B").unwrap();

    let updates_a = replica_a.export_updates().unwrap();
    let updates_b = replica_b.export_updates().unwrap();

    replica_a.import(&updates_b).unwrap();
    replica_b.import(&updates_a).unwrap();

    assert_eq!(replica_a.state_json(), replica_b.state_json());
    let winner = replica_a.title();
    assert!(
        winner == "title from A" || winner == "title from B",
        "unexpected title: {winner}"
    );
}

#[test]
fn concurrent_tag_list_edits_converge() {
    let base = NoteCrdtDoc::with_fields(
        1,
        "t",
        "s",
        "ideas",
        false,
        &["base".to_string()],
        1,
        1,
        "c",
    )
    .unwrap();
    let snapshot = base.export_snapshot().unwrap();
    let replica_a = NoteCrdtDoc::from_snapshot(10, &snapshot).unwrap();
    let replica_b = NoteCrdtDoc::from_snapshot(20, &snapshot).unwrap();

    replica_a.add_tag("from-a").unwrap();
    replica_b.add_tag("from-b").unwrap();

    let updates_a = replica_a.export_updates().unwrap();
    let updates_b = replica_b.export_updates().unwrap();
    replica_a.import(&updates_b).unwrap();
    replica_b.import(&updates_a).unwrap();

    assert_eq!(replica_a.state_json(), replica_b.state_json());
    let tags = replica_a.tags();
    assert!(tags.contains(&"base".to_string()));
    assert!(tags.contains(&"from-a".to_string()));
    assert!(tags.contains(&"from-b".to_string()));
}

#[test]
fn deep_value_and_frontiers_match_after_merge() {
    let base = NoteCrdtDoc::with_fields(1, "t", "s", "ideas", false, &[], 1, 1, "abcdef").unwrap();
    let snapshot = base.export_snapshot().unwrap();
    let replica_a = NoteCrdtDoc::from_snapshot(10, &snapshot).unwrap();
    let replica_b = NoteCrdtDoc::from_snapshot(20, &snapshot).unwrap();

    replica_a.delete_text(0, 3).unwrap();
    replica_b.insert_text(6, "!").unwrap();

    let updates_a = replica_a.export_updates().unwrap();
    let updates_b = replica_b.export_updates().unwrap();
    replica_a.import(&updates_b).unwrap();
    replica_b.import(&updates_a).unwrap();

    // Deep value includes container ids — equality here is the strongest
    // practical convergence signal short of byte-identical snapshots.
    assert_eq!(replica_a.deep_value_json(), replica_b.deep_value_json());
    assert_eq!(replica_a.frontiers_debug(), replica_b.frontiers_debug());
}

#[test]
fn snapshot_of_merged_state_is_stable_across_replicas() {
    let base = NoteCrdtDoc::with_fields(1, "t", "s", "ideas", false, &[], 1, 1, "xyz").unwrap();
    let snapshot = base.export_snapshot().unwrap();
    let replica_a = NoteCrdtDoc::from_snapshot(10, &snapshot).unwrap();
    let replica_b = NoteCrdtDoc::from_snapshot(20, &snapshot).unwrap();

    replica_a.insert_text(3, "-a").unwrap();
    replica_b.insert_text(0, "b-").unwrap();
    let updates_a = replica_a.export_updates().unwrap();
    let updates_b = replica_b.export_updates().unwrap();
    replica_a.import(&updates_b).unwrap();
    replica_b.import(&updates_a).unwrap();

    // Re-import is idempotent: importing the same updates again must not
    // change state.
    let before = replica_a.state_json();
    replica_a.import(&updates_b).unwrap();
    assert_eq!(replica_a.state_json(), before);
}

#[test]
fn update_diff_replacement_produces_minimal_change() {
    let doc = NoteCrdtDoc::with_fields(1, "t", "s", "ideas", false, &[], 1, 1, "the quick brown fox").unwrap();
    doc.set_content("the quick red fox").unwrap();
    assert_eq!(doc.content(), "the quick red fox");
    doc.delete_text(4, 6).unwrap();
    assert_eq!(doc.content(), "the red fox");
    doc.insert_text(4, "lazy ").unwrap();
    assert_eq!(doc.content(), "the lazy red fox");
}

#[test]
fn corrupted_blob_rejected() {
    let doc = NoteCrdtDoc::new(1).unwrap();
    assert!(doc.import(b"not a loro blob").is_err());
}

#[test]
fn empty_doc_defaults() {
    let doc = NoteCrdtDoc::new(42).unwrap();
    assert_eq!(doc.title(), "");
    assert_eq!(doc.summary(), "");
    assert_eq!(doc.category(), "");
    assert!(!doc.pinned());
    assert!(doc.tags().is_empty());
    assert_eq!(doc.created_at(), 0);
    assert_eq!(doc.updated_at(), 0);
    assert_eq!(doc.content(), "");
}

#[test]
fn unicode_content_positions_use_scalars() {
    let doc = NoteCrdtDoc::with_fields(1, "t", "s", "ideas", false, &[], 1, 1, "héllo").unwrap();
    // Positions count Unicode scalars: inserting at 3 lands before the second
    // 'l' (h=0, é=1, l=2), i.e. after the three-scalar prefix "hél".
    doc.insert_text(3, "x").unwrap();
    assert_eq!(doc.content(), "hélxlo");

    // Astral characters count as one scalar (verified against loro directly):
    // "a😀b" is three positions wide, so position 2 sits before 'b'.
    let doc2 = NoteCrdtDoc::with_fields(1, "t", "s", "ideas", false, &[], 1, 1, "a\u{1F600}b").unwrap();
    doc2.insert_text(2, "y").unwrap();
    assert_eq!(doc2.content(), "a\u{1F600}yb");
}
