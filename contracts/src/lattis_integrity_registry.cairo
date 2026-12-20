// Cosmaxis Lattis — Starknet Integrity Registry (Cairo 1 / scarb 2.x)
// Stores ONLY SHA-256 Merkle roots of ML-KEM-768 encrypted notes.
// Zero plaintext ever touches Starknet.
//
// Hardening invariants:
// - Zero `merkle_root` and zero `leaf_count` are rejected, so `0` is an
//   unambiguous "absent" sentinel for every getter.
// - Each anchor is assigned a monotonic per-owner `batch_nonce`; history is
//   never overwritten, so past timestamps cannot be rewritten by re-anchoring.
// - Re-anchoring an already-anchored (owner, root) pair reverts, because the
//   first timestamp is the only trustworthy one. Existence is tracked via the
//   leaf-count slot rather than the timestamp slot so a block timestamp of 0
//   can never masquerade as "not anchored".

#[starknet::interface]
pub trait ILattisIntegrityRegistry<TContractState> {
    /// Anchor a Merkle root for the caller. Returns the assigned batch nonce.
    fn anchor_merkle_root(
        ref self: TContractState,
        merkle_root: felt252,
        leaf_count: u32,
    ) -> u64;
    fn get_latest_root(self: @TContractState, owner: starknet::ContractAddress) -> felt252;
    fn get_root_timestamp(
        self: @TContractState,
        owner: starknet::ContractAddress,
        merkle_root: felt252,
    ) -> u64;
    fn get_root_leaf_count(
        self: @TContractState,
        owner: starknet::ContractAddress,
        merkle_root: felt252,
    ) -> u32;
    /// Number of batches the owner has ever anchored (next nonce to be assigned).
    fn get_batch_count(self: @TContractState, owner: starknet::ContractAddress) -> u64;
    /// Root anchored at `nonce` for `owner`; 0 when the nonce was never assigned.
    fn get_root_by_nonce(
        self: @TContractState,
        owner: starknet::ContractAddress,
        nonce: u64,
    ) -> felt252;
}

#[starknet::contract]
pub mod LattisIntegrityRegistry {
    use starknet::{ContractAddress, get_block_timestamp, get_caller_address};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess,
    };

    #[storage]
    struct Storage {
        latest_root: Map<ContractAddress, felt252>,
        root_timestamps: Map<(ContractAddress, felt252), u64>,
        root_leaf_counts: Map<(ContractAddress, felt252), u32>,
        batch_counts: Map<ContractAddress, u64>,
        roots_by_nonce: Map<(ContractAddress, u64), felt252>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        MerkleRootAnchored: MerkleRootAnchored,
    }

    #[derive(Drop, starknet::Event)]
    pub struct MerkleRootAnchored {
        #[key]
        pub owner: ContractAddress,
        pub merkle_root: felt252,
        pub leaf_count: u32,
        pub batch_nonce: u64,
        pub anchored_at: u64,
    }

    #[abi(embed_v0)]
    impl LattisIntegrityRegistryImpl of super::ILattisIntegrityRegistry<ContractState> {
        fn anchor_merkle_root(
            ref self: ContractState,
            merkle_root: felt252,
            leaf_count: u32,
        ) -> u64 {
            assert(merkle_root != 0, 'zero merkle root');
            assert(leaf_count != 0, 'zero leaf count');

            let caller = get_caller_address();
            // leaf_count doubles as the existence marker: it can only be
            // non-zero if this (owner, root) pair was anchored before.
            assert(
                self.root_leaf_counts.read((caller, merkle_root)) == 0,
                'root already anchored',
            );

            let now = get_block_timestamp();
            let nonce = self.batch_counts.read(caller);

            self.latest_root.write(caller, merkle_root);
            self.root_timestamps.write((caller, merkle_root), now);
            self.root_leaf_counts.write((caller, merkle_root), leaf_count);
            self.roots_by_nonce.write((caller, nonce), merkle_root);
            self.batch_counts.write(caller, nonce + 1);

            self.emit(MerkleRootAnchored {
                owner: caller,
                merkle_root,
                leaf_count,
                batch_nonce: nonce,
                anchored_at: now,
            });

            nonce
        }

        fn get_latest_root(self: @ContractState, owner: ContractAddress) -> felt252 {
            self.latest_root.read(owner)
        }

        fn get_root_timestamp(
            self: @ContractState,
            owner: ContractAddress,
            merkle_root: felt252,
        ) -> u64 {
            self.root_timestamps.read((owner, merkle_root))
        }

        fn get_root_leaf_count(
            self: @ContractState,
            owner: ContractAddress,
            merkle_root: felt252,
        ) -> u32 {
            self.root_leaf_counts.read((owner, merkle_root))
        }

        fn get_batch_count(self: @ContractState, owner: ContractAddress) -> u64 {
            self.batch_counts.read(owner)
        }

        fn get_root_by_nonce(
            self: @ContractState,
            owner: ContractAddress,
            nonce: u64,
        ) -> felt252 {
            self.roots_by_nonce.read((owner, nonce))
        }
    }
}
