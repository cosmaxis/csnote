use lattis_core::pq::{
    build_starknet_merkle_batch, compute_canonical_note_digest, is_fips203_key_pair, now_millis,
    seal_note_with_pq_vault, unseal_note_with_pq_vault, verify_merkle_root_slh_dsa_signature,
    BuildBatchOptions,
};
use lattis_core::types::AI_STATUS_RAW;
use lattis_core::{
    LattisSearchEngine, Note, NoteCategory, NoteSecurityMeta, StarknetIntegrityBatch,
};
use std::io::{IsTerminal, Read};
use zeroize::Zeroize;

use crate::cli::{
    AuthCommands, CaptureArgs, Cli, Commands, SearchArgs, StrkAnchorArgs, StrkCommands, SyncArgs,
    VaultCommands, VaultSealArgs, DEFAULT_SYNC_URL,
};
use crate::envelope::envelope_from_security;
use crate::error::{CliError, Result};
use crate::sync::{sync_vault, SyncClient};
use crate::vault::{TokenSource, Vault, VaultNoteRecord};

pub fn run(cli: Cli) -> Result<String> {
    match cli.command {
        Commands::Capture(args) => capture(args),
        Commands::Search(args) => search(args),
        Commands::Vault { command } => match command {
            VaultCommands::Seal(args) => vault_seal(args),
            VaultCommands::Verify => vault_verify(),
        },
        Commands::Sync(args) => sync(args),
        Commands::Strk { command } => match command {
            StrkCommands::Anchor(args) => strk_anchor(args),
        },
        Commands::Auth { command } => match command {
            AuthCommands::SetToken => auth_set_token(),
            AuthCommands::ClearToken => auth_clear_token(),
            AuthCommands::Status => auth_status(),
        },
    }
}

fn capture(args: CaptureArgs) -> Result<String> {
    let vault = Vault::open_default()?;
    let now = now_millis();
    let title = args.title.unwrap_or_else(|| {
        args.text
            .lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(56)
            .collect()
    });
    let tags: Vec<String> = args
        .tags
        .iter()
        .map(|tag| tag.trim())
        .filter(|tag| !tag.is_empty())
        .take(12)
        .map(|tag| tag.chars().take(48).collect())
        .collect();

    let mut note = Note {
        id: new_note_id(now),
        title,
        content: args.text,
        summary: String::new(),
        category: NoteCategory::Uncategorized,
        tags,
        pinned: false,
        created_at: now,
        updated_at: now,
        deleted_at: None,
        sort_rank: None,
        sync_version: None,
        sync_account_uid: None,
        sync_content_incomplete: None,
        ai_status: AI_STATUS_RAW.to_string(),
        security: NoteSecurityMeta::default(),
    };

    if args.seal {
        let keypair = vault.get_or_create_keypair()?;
        note.security = seal_note_with_pq_vault(&note, &keypair)?;
    }

    vault.put_note(&VaultNoteRecord::new(note.clone(), true))?;
    let queued = if args.queue_ai {
        vault.enqueue_ai_note(&note.id)?
    } else {
        0
    };

    let mut attributes = Vec::new();
    if note.security.sealed {
        attributes.push("sealed");
    }
    if args.queue_ai {
        attributes.push("queued for AI review");
    }
    let suffix = if attributes.is_empty() {
        String::new()
    } else {
        format!(" ({})", attributes.join(", "))
    };
    let queue_suffix = if args.queue_ai {
        format!("; local AI queue depth {queued}")
    } else {
        String::new()
    };
    Ok(format!("captured {}{suffix}{queue_suffix}", note.id))
}

fn search(args: SearchArgs) -> Result<String> {
    let vault = Vault::open_default()?;
    let notes: Vec<Note> = vault
        .list_notes()?
        .into_iter()
        .filter(|note| note.deleted_at.is_none())
        .collect();
    let engine = LattisSearchEngine::new(&notes);
    let result = engine.search(&args.query, args.limit);
    if args.json {
        return Ok(serde_json::to_string(&result)?);
    }

    if result.hits.is_empty() {
        return Ok(format!(
            "no hits ({} indexed, {:.2}ms)",
            result.total_indexed, result.elapsed_ms
        ));
    }
    let mut lines = Vec::new();
    for hit in &result.hits {
        let title = if hit.note.title.is_empty() {
            "Untitled thought"
        } else {
            hit.note.title.as_str()
        };
        let flags = [
            if hit.note.pinned { "pinned" } else { "" },
            if hit.note.security.sealed {
                "pq-sealed"
            } else {
                ""
            },
        ]
        .into_iter()
        .filter(|flag| !flag.is_empty())
        .collect::<Vec<_>>()
        .join(",");
        let flag_suffix = if flags.is_empty() {
            String::new()
        } else {
            format!(" [{flags}]")
        };
        lines.push(format!(
            "{:.3}  {}  {}{}",
            hit.score, hit.note.id, title, flag_suffix
        ));
    }
    lines.push(format!(
        "{} hits · {} indexed · {:.2}ms",
        result.hits.len(),
        result.total_indexed,
        result.elapsed_ms
    ));
    Ok(lines.join("\n"))
}

fn vault_seal(args: VaultSealArgs) -> Result<String> {
    let _algorithm = args.pq;
    let vault = Vault::open_default()?;
    let keypair = vault.get_or_create_keypair()?;
    if !is_fips203_key_pair(&keypair) {
        return Err(CliError::new(
            "Workspace keypair is not a complete FIPS 203/205 keypair; delete the vault keypair and retry.",
        ));
    }

    let mut records = vault.list_note_records()?;
    let selected: std::collections::HashSet<&str> =
        args.note_ids.iter().map(String::as_str).collect();
    if !selected.is_empty() {
        for note_id in &selected {
            let Some(record) = records.iter().find(|record| record.note.id == *note_id) else {
                return Err(CliError::new(format!(
                    "Note not found in local vault: {note_id}"
                )));
            };
            if record.note.security.locked == Some(true) {
                return Err(CliError::new(format!(
                    "Note is locked on this device and cannot be resealed: {note_id}"
                )));
            }
        }
    }

    let mut sealed_count = 0usize;
    let mut already_sealed = 0usize;
    let now = now_millis();
    for record in &mut records {
        if record.note.deleted_at.is_some() || record.note.security.locked == Some(true) {
            continue;
        }
        if !selected.is_empty() && !selected.contains(record.note.id.as_str()) {
            continue;
        }
        if record.note.security.sealed && !seal_needs_refresh(&record.note, &keypair) {
            already_sealed += 1;
            continue;
        }
        record.note.security = seal_note_with_pq_vault(&record.note, &keypair)?;
        record.note.updated_at = now;
        record.pending_upload = true;
        vault.put_note(record)?;
        sealed_count += 1;
    }

    Ok(format!(
        "sealed {sealed_count} notes with ML-KEM-768 ({already_sealed} already sealed)"
    ))
}

fn vault_verify() -> Result<String> {
    let vault = Vault::open_default()?;
    let records = vault.list_note_records()?;
    let keypair = vault.load_keypair()?.ok_or_else(|| {
        CliError::new("No workspace PQ keypair exists yet; run `lattis vault seal` first.")
    })?;
    if !is_fips203_key_pair(&keypair) {
        return Err(CliError::new(
            "Workspace keypair is incomplete or not FIPS 203/205 verified.",
        ));
    }

    let mut plaintext_notes = 0usize;
    let mut locked_notes = 0usize;
    let mut verified = 0usize;
    let mut failures: Vec<String> = Vec::new();

    for record in &records {
        let note = &record.note;
        if !note.security.sealed {
            plaintext_notes += 1;
            continue;
        }
        if note.security.locked == Some(true) {
            locked_notes += 1;
        }
        let result = verify_sealed_note(note, &keypair);
        match result {
            Ok(()) => verified += 1,
            Err(error) => failures.push(format!("{}: {}", note.id, error)),
        }
    }

    if !failures.is_empty() {
        return Err(CliError::new(format!(
            "vault verification failed for {} sealed notes\n{}",
            failures.len(),
            failures.join("\n")
        )));
    }

    Ok(format!(
        "vault verified: {verified} sealed envelopes, {plaintext_notes} unsealed notes, {locked_notes} locked placeholders; key storage {}",
        vault.key_storage().label()
    ))
}

fn seal_needs_refresh(note: &Note, keypair: &lattis_core::PqKeyPairMeta) -> bool {
    if envelope_from_security(&note.security).is_err() {
        return true;
    }
    if note.security.kem_key_id.as_deref() != Some(keypair.key_id.as_str()) {
        return true;
    }
    let digest = compute_canonical_note_digest(note);
    note.security.content_digest.as_deref() != Some(digest.as_str())
}

fn verify_sealed_note(note: &Note, keypair: &lattis_core::PqKeyPairMeta) -> Result<()> {
    envelope_from_security(&note.security)?;
    let clear = unseal_note_with_pq_vault(&note.security, keypair)?;
    if note.security.locked != Some(true)
        && (clear.title != note.title
            || clear.content != note.content
            || clear.summary != note.summary
            || clear.tags != note.tags
            || clear.category != note.category.as_str())
    {
        return Err(CliError::new(
            "sealed plaintext does not match the local note fields",
        ));
    }
    let mut candidate = note.clone();
    candidate.title = clear.title;
    candidate.content = clear.content;
    candidate.summary = clear.summary;
    candidate.tags = clear.tags;
    candidate.category =
        NoteCategory::from_str_exact(&clear.category).unwrap_or(NoteCategory::Uncategorized);
    let digest = compute_canonical_note_digest(&candidate);
    if note.security.content_digest.as_deref() != Some(digest.as_str()) {
        return Err(CliError::new("sealed content digest mismatch"));
    }
    Ok(())
}

fn sync(args: SyncArgs) -> Result<String> {
    let outcome = sync_vault(&Vault::open_default()?, &args.url)?;
    let summary = outcome.summary;
    let mut lines = vec![format!(
        "sync: {} downloaded ({} merged), {} uploaded, {} conflicts, {} tombstoned, {} expired removed, {} locked skipped across {} pages",
        summary.downloaded,
        summary.merged,
        summary.uploaded,
        summary.conflicts,
        summary.tombstoned,
        summary.expired_removed,
        summary.skipped_locked,
        summary.pages
    )];
    if outcome.failures.is_empty() {
        return Ok(lines.join("\n"));
    }
    for failure in &outcome.failures {
        lines.push(format!("{}: {}", failure.note_id, failure.message));
    }
    Err(CliError::new(format!(
        "sync completed with {} failed note uploads\n{}",
        outcome.failures.len(),
        lines.join("\n")
    )))
}

fn strk_anchor(args: StrkAnchorArgs) -> Result<String> {
    let vault = Vault::open_default()?;
    let keypair = vault.get_or_create_keypair()?;
    let records = vault.list_note_records()?;
    let active_notes: Vec<Note> = records
        .iter()
        .map(|record| record.note.clone())
        .filter(|note| note.deleted_at.is_none())
        .collect();
    let anchored_at = now_millis();
    let options = BuildBatchOptions {
        key_pair: Some(&keypair),
        sepolia_block_number: None,
        sepolia_block_hash: None,
        on_chain_tx_hash: None,
        signer_address: None,
        anchored_at,
        sign_entropy: None,
    };
    let mut batch: StarknetIntegrityBatch =
        build_starknet_merkle_batch(&active_notes, false, &options)?;
    let local_strk_fee = batch.strk_fee;

    let mut forwarded = false;
    let mut forwarding_error: Option<CliError> = None;
    let mut warning: Option<String> = None;
    if args.paymaster {
        match vault.resolve_sync_token()? {
            Some(resolved) => {
                batch.sponsored_by_paymaster = true;
                batch.strk_fee = 0.0;
                let forward_result = (|| -> Result<()> {
                    let state = vault.load_sync_state()?;
                    let base_url = std::env::var("LATTIS_SYNC_URL")
                        .ok()
                        .filter(|value| !value.trim().is_empty())
                        .unwrap_or_else(|| DEFAULT_SYNC_URL.to_string());
                    let client = SyncClient::new(&base_url, &resolved.token, &state.device_id)?;
                    client.forward_starknet_batch(&batch)
                })();
                match forward_result {
                    Ok(()) => forwarded = true,
                    Err(error) => {
                        batch.sponsored_by_paymaster = false;
                        batch.strk_fee = local_strk_fee;
                        warning = Some(
                            "paymaster forwarding failed; kept a local non-sponsored proof"
                                .to_string(),
                        );
                        forwarding_error = Some(error);
                    }
                }
            }
            None => {
                warning = Some(
                    "paymaster forwarding is not configured; kept a local non-sponsored proof (set LATTIS_SYNC_TOKEN or run `lattis auth set-token`)"
                        .to_string(),
                );
            }
        }
    }

    vault.save_batch(&batch)?;
    for mut record in records {
        if batch.proofs.contains_key(&record.note.id) {
            record.note.security.merkle_batch_id = Some(batch.batch_id.clone());
            record.pending_upload = true;
            vault.put_note(&record)?;
        }
    }

    let signature_valid = match (&batch.pq_signature_hex, &batch.pq_public_key_hex) {
        (Some(signature), Some(public_key)) => verify_merkle_root_slh_dsa_signature(
            &batch.merkle_root,
            signature,
            public_key,
            batch.sepolia_block_hash.as_deref(),
        ),
        _ => false,
    };
    let mut lines = vec![format!(
        "anchored {} sealed notes in {} · root {} · SLH-DSA signature {}",
        batch.leaf_count,
        batch.batch_id,
        batch.merkle_root,
        if signature_valid {
            "verified locally"
        } else {
            "unavailable"
        }
    )];
    lines.push(if forwarded {
        "paymaster batch forwarded to /api/starknet/sepolia/anchor".to_string()
    } else if let Some(warning) = warning {
        format!("warning: {warning}")
    } else {
        "local SLH-DSA merkle proof stored in the encrypted vault".to_string()
    });
    let output = lines.join("\n");
    if let Some(error) = forwarding_error {
        return Err(CliError::new(format!(
            "paymaster forwarding failed; local proof remains in the encrypted vault\n{output}\ncause: {error}"
        )));
    }
    Ok(output)
}

fn auth_set_token() -> Result<String> {
    let vault = Vault::open_default()?;
    let mut token = read_token_secret()?;
    let mut trimmed = token.trim().to_string();
    token.zeroize();
    if trimmed.is_empty() {
        return Err(CliError::new("No bearer token was provided."));
    }
    let storage = vault.store_sync_token(&trimmed);
    trimmed.zeroize();
    let storage = storage?;
    Ok(format!("sync bearer token stored in {}", storage.label()))
}

fn auth_clear_token() -> Result<String> {
    let vault = Vault::open_default()?;
    vault.clear_sync_token()?;
    Ok("stored sync bearer token removed".to_string())
}

fn auth_status() -> Result<String> {
    let vault = Vault::open_default()?;
    let token_status = match vault.resolve_sync_token()? {
        Some(resolved) => match resolved.source {
            TokenSource::Environment => {
                "configured via LATTIS_SYNC_TOKEN (environment takes precedence)".to_string()
            }
            source => format!("configured in {}", source.label()),
        },
        None => "not configured".to_string(),
    };
    Ok(format!(
        "vault key: {}\nsync token: {token_status}",
        vault.key_storage().label()
    ))
}

fn read_token_secret() -> Result<String> {
    let mut stdin = std::io::stdin();
    if stdin.is_terminal() {
        return rpassword::prompt_password("Bearer token: ").map_err(CliError::from);
    }
    let mut input = String::new();
    stdin.read_to_string(&mut input)?;
    Ok(input)
}

fn new_note_id(now: i64) -> String {
    format!("note-{now}-{}", random_base36(6))
}

fn random_base36(len: usize) -> String {
    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut random = [0u8; 16];
    let _ = getrandom::fill(&mut random);
    random
        .iter()
        .take(len)
        .map(|byte| ALPHABET[(byte % ALPHABET.len() as u8) as usize] as char)
        .collect()
}
