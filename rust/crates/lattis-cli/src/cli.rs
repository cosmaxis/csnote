use clap::{Parser, Subcommand, ValueEnum};

pub const DEFAULT_SYNC_URL: &str = "https://notes.cosmaxis.com";

#[derive(Debug, Parser)]
#[command(
    name = "lattis",
    version,
    about = "Local-first encrypted Lattis vault, search, sync, and PQ anchoring CLI"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Debug, Subcommand)]
pub enum Commands {
    /// Capture a note into the encrypted local vault.
    Capture(CaptureArgs),
    /// Search the local vault with BM25F/trigram Lattis search.
    Search(SearchArgs),
    /// Post-quantum vault operations.
    Vault {
        #[command(subcommand)]
        command: VaultCommands,
    },
    /// Bidirectionally synchronize with the Lattis cloud API.
    Sync(SyncArgs),
    /// Starknet integrity operations.
    Strk {
        #[command(subcommand)]
        command: StrkCommands,
    },
    /// Manage the bearer token used for cloud sync.
    Auth {
        #[command(subcommand)]
        command: AuthCommands,
    },
}

#[derive(Debug, Parser)]
pub struct CaptureArgs {
    /// Note body text.
    pub text: String,
    /// Optional title; defaults to the first line of the body.
    #[arg(long)]
    pub title: Option<String>,
    /// Tag to attach; repeat for multiple tags.
    #[arg(long = "tag")]
    pub tags: Vec<String>,
    /// Queue the capture for later AI review and keep it in raw status.
    #[arg(long)]
    pub queue_ai: bool,
    /// Seal the capture with the workspace ML-KEM-768 key before storing it.
    #[arg(long)]
    pub seal: bool,
}

#[derive(Debug, Parser)]
pub struct SearchArgs {
    /// Query text. Supports cat:, tag:, is:pinned, pq:sealed, and status:raw.
    pub query: String,
    /// Emit the complete SearchQueryResult as JSON.
    #[arg(long)]
    pub json: bool,
    /// Maximum number of hits.
    #[arg(long, default_value_t = 20)]
    pub limit: usize,
}

#[derive(Debug, Subcommand)]
pub enum VaultCommands {
    /// Seal notes with the workspace post-quantum key.
    Seal(VaultSealArgs),
    /// Verify sealed envelopes, plaintext digests, and vault key integrity.
    Verify,
}

#[derive(Debug, Parser)]
pub struct VaultSealArgs {
    /// Post-quantum KEM algorithm. ML-KEM-768 is currently the only supported primitive.
    #[arg(long, value_enum, default_value_t = PqAlgorithm::MlKem768)]
    pub pq: PqAlgorithm,
    /// Seal only this note ID; repeat for multiple notes. Defaults to every unsealed active note.
    #[arg(long = "note-id")]
    pub note_ids: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum PqAlgorithm {
    #[value(name = "ml-kem-768")]
    MlKem768,
}

#[derive(Debug, Parser)]
pub struct SyncArgs {
    /// Base URL of the Lattis server.
    #[arg(long, default_value = DEFAULT_SYNC_URL)]
    pub url: String,
}

#[derive(Debug, Subcommand)]
pub enum StrkCommands {
    /// Build a local SLH-DSA-signed Merkle batch over eligible sealed notes.
    Anchor(StrkAnchorArgs),
}

#[derive(Debug, Parser)]
pub struct StrkAnchorArgs {
    /// Mark the batch as paymaster-sponsored and forward it to the configured server endpoint.
    #[arg(long)]
    pub paymaster: bool,
}

#[derive(Debug, Subcommand)]
pub enum AuthCommands {
    /// Store a bearer token in the OS keychain, falling back to an encrypted 0600 file.
    SetToken,
    /// Remove the stored bearer token. LATTIS_SYNC_TOKEN is never modified.
    ClearToken,
    /// Show which token source is configured without printing the token.
    Status,
}
