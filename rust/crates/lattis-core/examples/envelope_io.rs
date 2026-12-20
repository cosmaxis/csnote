//! JSON-in/JSON-out harness for cross-implementation envelope verification
//! with `core/pqVault.ts`. Driven by `rust/scripts/cross_verify_envelope.ts`.
//!
//!   envelope_io seal   '{"note": ..., "keyPair": ...}'   -> NoteSecurityMeta JSON
//!   envelope_io unseal '{"security": ..., "keyPair": ...}' -> plaintext JSON

use lattis_core::pq;
use lattis_core::types::{Note, NoteSecurityMeta, PqKeyPairMeta};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 3 {
        eprintln!("usage: envelope_io <seal|unseal> <json>");
        std::process::exit(2);
    }
    let mode = &args[1];
    let input = &args[2];

    match mode.as_str() {
        "seal" => {
            let v: serde_json::Value = serde_json::from_str(input).expect("input json");
            let note: Note = serde_json::from_value(v["note"].clone()).expect("note");
            let key_pair: PqKeyPairMeta =
                serde_json::from_value(v["keyPair"].clone()).expect("keyPair");
            let security = pq::seal_note_with_pq_vault(&note, &key_pair).expect("seal");
            println!("{}", serde_json::to_string(&security).unwrap());
        }
        "unseal" => {
            let v: serde_json::Value = serde_json::from_str(input).expect("input json");
            let security: NoteSecurityMeta =
                serde_json::from_value(v["security"].clone()).expect("security");
            let key_pair: PqKeyPairMeta =
                serde_json::from_value(v["keyPair"].clone()).expect("keyPair");
            let plain = pq::unseal_note_with_pq_vault(&security, &key_pair).expect("unseal");
            println!("{}", serde_json::to_string(&plain).unwrap());
        }
        other => {
            eprintln!("unknown mode {other}");
            std::process::exit(2);
        }
    }
}
