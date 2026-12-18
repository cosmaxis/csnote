// Cosmaxis Lattis — Starknet Integrity Registry (Cairo 2.x)
// Stores ONLY quantum-resistant SHA-256 Merkle roots of ML-KEM-768 encrypted notes.
// Zero plaintext ever touches Starknet.

#[starknet::interface]
pub trait ILattisIntegrityRegistry<TContractState> {
    fn anchor_merkle_root(
        ref self: TContractState,
        merkle_root: felt252,
        leaf_count: u32,
    );
    fn get_latest_root(self: @TContractState, owner: starknet::ContractAddress) -> felt252;
    fn get_root_timestamp(
        self: @TContractState,
        owner: starknet::ContractAddress,
        merkle_root: felt252,
    ) -> u64;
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
        pub anchored_at: u64,
    }

    #[abi(embed_v0)]
    impl LattisIntegrityRegistryImpl of super::ILattisIntegrityRegistry<ContractState> {
        fn anchor_merkle_root(
            ref self: ContractState,
            merkle_root: felt252,
            leaf_count: u32,
        ) {
            let caller = get_caller_address();
            let now = get_block_timestamp();
            self.latest_root.write(caller, merkle_root);
            self.root_timestamps.write((caller, merkle_root), now);
            self.root_leaf_counts.write((caller, merkle_root), leaf_count);
            self.emit(MerkleRootAnchored {
                owner: caller,
                merkle_root,
                leaf_count,
                anchored_at: now,
            });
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
    }
}
