//! CRDT layer for conflict-free note text & metadata merges, built on Loro.
//!
//! Document layout (root containers):
//! - `content`: `LoroText` — the note body (rich text capable).
//! - `meta`: `LoroMap` — scalar metadata (`title`, `summary`, `category`,
//!   `pinned`, `createdAt`, `updatedAt`).
//! - `tags`: `LoroList` — ordered tag strings.
//!
//! Serialization contract: `export_snapshot()` bytes fully capture state +
//! history; `import()` applies snapshots or update blobs exported by any
//! replica. Concurrent edits merged through update exchange converge to the
//! same deep state on every replica (Loro's CRDT guarantees), and
//! `state_json()` renders that state in a deterministic shape.

use loro::{ExportMode, LoroDoc, LoroList, LoroMap, LoroText, LoroValue, ValueOrContainer};
use serde::Serialize;

#[derive(Clone, Debug, PartialEq)]
pub struct CrdtError(pub String);

impl std::fmt::Display for CrdtError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for CrdtError {}

fn err(msg: String) -> CrdtError {
    CrdtError(msg)
}

/// Deterministic snapshot of the user-visible note state inside a document.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct NoteCrdtState {
    pub title: String,
    pub summary: String,
    pub category: String,
    pub pinned: bool,
    pub tags: Vec<String>,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
    #[serde(rename = "updatedAt")]
    pub updated_at: i64,
    pub content: String,
}

/// A conflict-free replicated note document.
pub struct NoteCrdtDoc {
    doc: LoroDoc,
}

impl NoteCrdtDoc {
    /// Creates an empty document owned by `peer_id`. The peer id must be
    /// unique per replica for correct CRDT merging.
    pub fn new(peer_id: u64) -> Result<Self, CrdtError> {
        let doc = LoroDoc::new();
        doc.set_peer_id(peer_id)
            .map_err(|e| err(format!("invalid peer id: {e}")))?;
        Ok(Self { doc })
    }

    /// Creates a document initialized with the given note fields.
    #[allow(clippy::too_many_arguments)]
    pub fn with_fields(
        peer_id: u64,
        title: &str,
        summary: &str,
        category: &str,
        pinned: bool,
        tags: &[String],
        created_at: i64,
        updated_at: i64,
        content: &str,
    ) -> Result<Self, CrdtError> {
        let doc = Self::new(peer_id)?;
        doc.set_title(title)?;
        doc.set_summary(summary)?;
        doc.set_category(category)?;
        doc.set_pinned(pinned)?;
        doc.set_tags(tags)?;
        doc.set_created_at(created_at)?;
        doc.set_updated_at(updated_at)?;
        doc.set_content(content)?;
        doc.commit();
        Ok(doc)
    }

    fn text(&self) -> LoroText {
        self.doc.get_text("content")
    }

    fn meta(&self) -> LoroMap {
        self.doc.get_map("meta")
    }

    fn tags_list(&self) -> LoroList {
        self.doc.get_list("tags")
    }

    fn commit(&self) {
        self.doc.commit();
    }

    // -- content -----------------------------------------------------------

    pub fn content(&self) -> String {
        self.text().to_string()
    }

    /// Replaces the whole body using Loro's diff-based text update, so the
    /// resulting change is minimal and merge-friendly.
    pub fn set_content(&self, content: &str) -> Result<(), CrdtError> {
        self.text()
            .update(content, Default::default())
            .map_err(|e| err(format!("text update failed: {e}")))?;
        self.commit();
        Ok(())
    }

    /// Inserts `s` at Unicode-scalar position `pos` in the body.
    pub fn insert_text(&self, pos: usize, s: &str) -> Result<(), CrdtError> {
        self.text()
            .insert(pos, s)
            .map_err(|e| err(format!("text insert failed: {e}")))?;
        self.commit();
        Ok(())
    }

    /// Deletes `len` Unicode scalars starting at `pos` in the body.
    pub fn delete_text(&self, pos: usize, len: usize) -> Result<(), CrdtError> {
        self.text()
            .delete(pos, len)
            .map_err(|e| err(format!("text delete failed: {e}")))?;
        self.commit();
        Ok(())
    }

    // -- metadata ----------------------------------------------------------

    fn meta_get(&self, key: &str) -> Option<LoroValue> {
        match self.meta().get(key) {
            Some(ValueOrContainer::Value(v)) => Some(v),
            _ => None,
        }
    }

    fn meta_get_string(&self, key: &str) -> String {
        match self.meta_get(key) {
            Some(LoroValue::String(s)) => s.to_string(),
            _ => String::new(),
        }
    }

    fn meta_get_bool(&self, key: &str) -> bool {
        match self.meta_get(key) {
            Some(LoroValue::Bool(b)) => b,
            _ => false,
        }
    }

    fn meta_get_i64(&self, key: &str) -> i64 {
        match self.meta_get(key) {
            Some(LoroValue::I64(n)) => n,
            _ => 0,
        }
    }

    fn meta_set(&self, key: &str, value: impl Into<LoroValue>) -> Result<(), CrdtError> {
        self.meta()
            .insert(key, value)
            .map_err(|e| err(format!("meta insert failed: {e}")))?;
        self.commit();
        Ok(())
    }

    pub fn title(&self) -> String {
        self.meta_get_string("title")
    }

    pub fn set_title(&self, title: &str) -> Result<(), CrdtError> {
        self.meta_set("title", title)
    }

    pub fn summary(&self) -> String {
        self.meta_get_string("summary")
    }

    pub fn set_summary(&self, summary: &str) -> Result<(), CrdtError> {
        self.meta_set("summary", summary)
    }

    pub fn category(&self) -> String {
        self.meta_get_string("category")
    }

    pub fn set_category(&self, category: &str) -> Result<(), CrdtError> {
        self.meta_set("category", category)
    }

    pub fn pinned(&self) -> bool {
        self.meta_get_bool("pinned")
    }

    pub fn set_pinned(&self, pinned: bool) -> Result<(), CrdtError> {
        self.meta_set("pinned", pinned)
    }

    pub fn created_at(&self) -> i64 {
        self.meta_get_i64("createdAt")
    }

    pub fn set_created_at(&self, ts: i64) -> Result<(), CrdtError> {
        self.meta_set("createdAt", ts)
    }

    pub fn updated_at(&self) -> i64 {
        self.meta_get_i64("updatedAt")
    }

    pub fn set_updated_at(&self, ts: i64) -> Result<(), CrdtError> {
        self.meta_set("updatedAt", ts)
    }

    // -- tags --------------------------------------------------------------

    pub fn tags(&self) -> Vec<String> {
        let list = self.tags_list();
        let mut out = Vec::new();
        for i in 0..list.len() {
            if let Some(ValueOrContainer::Value(LoroValue::String(s))) = list.get(i) {
                out.push(s.to_string());
            }
        }
        out
    }

    pub fn set_tags(&self, tags: &[String]) -> Result<(), CrdtError> {
        let list = self.tags_list();
        while list.len() > 0 {
            list
                .delete(list.len() - 1, 1)
                .map_err(|e| err(format!("tag delete failed: {e}")))?;
        }
        for tag in tags {
            list
                .push(LoroValue::String(tag.clone().into()))
                .map_err(|e| err(format!("tag push failed: {e}")))?;
        }
        self.commit();
        Ok(())
    }

    pub fn add_tag(&self, tag: &str) -> Result<(), CrdtError> {
        self.tags_list()
            .push(LoroValue::String(tag.to_string().into()))
            .map_err(|e| err(format!("tag push failed: {e}")))?;
        self.commit();
        Ok(())
    }

    // -- serialization & merge ----------------------------------------------

    /// Exports state + full history as a deterministic snapshot blob.
    pub fn export_snapshot(&self) -> Result<Vec<u8>, CrdtError> {
        self.doc
            .export(ExportMode::Snapshot)
            .map_err(|e| err(format!("snapshot export failed: {e}")))
    }

    /// Exports every local update — the blob other replicas import to merge.
    pub fn export_updates(&self) -> Result<Vec<u8>, CrdtError> {
        self.doc
            .export(ExportMode::all_updates())
            .map_err(|e| err(format!("update export failed: {e}")))
    }

    /// Imports a snapshot or update blob produced by any replica.
    pub fn import(&self, bytes: &[u8]) -> Result<(), CrdtError> {
        self.doc
            .import(bytes)
            .map_err(|e| err(format!("import failed: {e}")))?;
        Ok(())
    }

    /// Merges another replica by importing its exported updates.
    pub fn merge_updates_from(&self, updates: &[u8]) -> Result<(), CrdtError> {
        self.import(updates)
    }

    /// Rebuilds a document of the same layout from a snapshot blob. The
    /// replica adopts a fresh random peer id; ownership of future edits is
    /// the caller's responsibility via [`set_peer_id`](Self::set_peer_id).
    pub fn from_snapshot(peer_id: u64, bytes: &[u8]) -> Result<Self, CrdtError> {
        let doc = Self::new(peer_id)?;
        doc.import(bytes)?;
        Ok(doc)
    }

    /// Current deep state in a deterministic shape.
    pub fn state(&self) -> NoteCrdtState {
        NoteCrdtState {
            title: self.title(),
            summary: self.summary(),
            category: self.category(),
            pinned: self.pinned(),
            tags: self.tags(),
            created_at: self.created_at(),
            updated_at: self.updated_at(),
            content: self.content(),
        }
    }

    /// Deterministic JSON rendering of [`state`](Self::state) (keys are
    /// emitted in struct declaration order).
    pub fn state_json(&self) -> String {
        serde_json::to_string(&self.state()).expect("state JSON serialization is infallible")
    }

    /// The doc-level deep value including container ids — useful for deep
    /// convergence assertions beyond the projected note state.
    pub fn deep_value_json(&self) -> String {
        serde_json::to_string(&self.doc.get_deep_value_with_id())
            .expect("deep value JSON serialization is infallible")
    }

    /// Debug rendering of the current version frontiers — used by tests that
    /// assert version convergence across replicas.
    pub fn frontiers_debug(&self) -> String {
        format!("{:?}", self.doc.state_frontiers())
    }
}
