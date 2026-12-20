use snforge_std::{
    ContractClassTrait, DeclareResultTrait, declare, spy_events, start_cheat_block_timestamp,
    start_cheat_caller_address, stop_cheat_caller_address, EventSpyAssertionsTrait,
};
use starknet::{ContractAddress, SyscallResultTrait};

use lattis_contracts::lattis_integrity_registry::{
    ILattisIntegrityRegistryDispatcher, ILattisIntegrityRegistryDispatcherTrait,
    ILattisIntegrityRegistrySafeDispatcher, ILattisIntegrityRegistrySafeDispatcherTrait,
    LattisIntegrityRegistry,
};

fn owner_a() -> ContractAddress {
    'owner_a'.try_into().unwrap()
}

fn owner_b() -> ContractAddress {
    'owner_b'.try_into().unwrap()
}

fn deploy_registry() -> (ContractAddress, ILattisIntegrityRegistryDispatcher) {
    let contract = declare("LattisIntegrityRegistry").unwrap_syscall().contract_class();
    let (address, _) = contract.deploy(@ArrayTrait::new()).unwrap_syscall();
    (address, ILattisIntegrityRegistryDispatcher { contract_address: address })
}

#[test]
fn happy_path_anchor_and_history() {
    let (address, registry) = deploy_registry();
    start_cheat_caller_address(address, owner_a());
    start_cheat_block_timestamp(address, 1_700_000_000);

    let nonce0 = registry.anchor_merkle_root('root0', 4);
    assert(nonce0 == 0, 'first nonce must be 0');
    start_cheat_block_timestamp(address, 1_700_000_100);
    let nonce1 = registry.anchor_merkle_root('root1', 8);
    assert(nonce1 == 1, 'nonce must be monotonic');

    assert(registry.get_latest_root(owner_a()) == 'root1', 'latest root mismatch');
    assert(registry.get_batch_count(owner_a()) == 2, 'batch count mismatch');
    assert(registry.get_root_by_nonce(owner_a(), 0) == 'root0', 'nonce 0 mismatch');
    assert(registry.get_root_by_nonce(owner_a(), 1) == 'root1', 'nonce 1 mismatch');
    assert(registry.get_root_by_nonce(owner_a(), 2) == 0, 'unassigned nonce must be 0');
    assert(
        registry.get_root_timestamp(owner_a(), 'root0') == 1_700_000_000,
        'root0 timestamp mismatch',
    );
    assert(
        registry.get_root_timestamp(owner_a(), 'root1') == 1_700_000_100,
        'root1 timestamp mismatch',
    );
    assert(registry.get_root_leaf_count(owner_a(), 'root1') == 8, 'leaf count mismatch');
    stop_cheat_caller_address(address);
}

#[test]
fn multi_owner_isolation() {
    let (address, registry) = deploy_registry();
    start_cheat_block_timestamp(address, 1_700_000_000);

    start_cheat_caller_address(address, owner_a());
    registry.anchor_merkle_root('shared_root', 4);
    stop_cheat_caller_address(address);

    start_cheat_caller_address(address, owner_b());
    // The same root is a distinct record per owner and must not clash.
    let nonce_b = registry.anchor_merkle_root('shared_root', 9);
    assert(nonce_b == 0, 'owner_b first nonce must be 0');
    registry.anchor_merkle_root('b_other', 2);
    stop_cheat_caller_address(address);

    assert(registry.get_batch_count(owner_a()) == 1, 'owner_a count wrong');
    assert(registry.get_batch_count(owner_b()) == 2, 'owner_b count wrong');
    assert(registry.get_root_leaf_count(owner_a(), 'shared_root') == 4, 'owner_a leaf wrong');
    assert(registry.get_root_leaf_count(owner_b(), 'shared_root') == 9, 'owner_b leaf wrong');
    assert(registry.get_latest_root(owner_a()) == 'shared_root', 'owner_a latest wrong');
    assert(registry.get_latest_root(owner_b()) == 'b_other', 'owner_b latest wrong');
}

#[test]
#[feature("safe_dispatcher")]
fn rejects_zero_merkle_root() {
    let (address, _) = deploy_registry();
    let safe = ILattisIntegrityRegistrySafeDispatcher { contract_address: address };
    match safe.anchor_merkle_root(0, 4) {
        Result::Ok(_) => core::panic_with_felt252('should have panicked'),
        Result::Err(panic_data) => assert(*panic_data.at(0) == 'zero merkle root', *panic_data.at(0)),
    };
}

#[test]
#[feature("safe_dispatcher")]
fn rejects_zero_leaf_count() {
    let (address, _) = deploy_registry();
    let safe = ILattisIntegrityRegistrySafeDispatcher { contract_address: address };
    match safe.anchor_merkle_root('root', 0) {
        Result::Ok(_) => core::panic_with_felt252('should have panicked'),
        Result::Err(panic_data) => assert(*panic_data.at(0) == 'zero leaf count', *panic_data.at(0)),
    };
}

#[test]
#[feature("safe_dispatcher")]
fn duplicate_root_cannot_overwrite_history() {
    let (address, registry) = deploy_registry();
    start_cheat_caller_address(address, owner_a());
    start_cheat_block_timestamp(address, 1_700_000_000);
    registry.anchor_merkle_root('root', 4);

    // Re-anchoring must revert, so the original timestamp can never be rewritten.
    start_cheat_block_timestamp(address, 1_700_099_999);
    let safe = ILattisIntegrityRegistrySafeDispatcher { contract_address: address };
    match safe.anchor_merkle_root('root', 4) {
        Result::Ok(_) => core::panic_with_felt252('should have panicked'),
        Result::Err(panic_data) => assert(
            *panic_data.at(0) == 'root already anchored', *panic_data.at(0),
        ),
    };

    assert(
        registry.get_root_timestamp(owner_a(), 'root') == 1_700_000_000,
        'timestamp was rewritten',
    );
    assert(registry.get_batch_count(owner_a()) == 1, 'nonce consumed by failed anchor');
    stop_cheat_caller_address(address);
}

#[test]
fn emits_merkle_root_anchored_event() {
    let (address, registry) = deploy_registry();
    let mut spy = spy_events();
    start_cheat_caller_address(address, owner_a());
    start_cheat_block_timestamp(address, 1_700_000_000);

    registry.anchor_merkle_root('root0', 4);

    spy.assert_emitted(
        @array![
            (
                address,
                LattisIntegrityRegistry::Event::MerkleRootAnchored(
                    LattisIntegrityRegistry::MerkleRootAnchored {
                        owner: owner_a(),
                        merkle_root: 'root0',
                        leaf_count: 4,
                        batch_nonce: 0,
                        anchored_at: 1_700_000_000,
                    },
                ),
            ),
        ],
    );
    stop_cheat_caller_address(address);
}

#[test]
#[fuzzer]
fn fuzz_anchor_preserves_full_history(root_a: felt252, root_b: felt252, leaves_a: u32, leaves_b: u32) {
    if root_a == 0 || root_b == 0 || root_a == root_b || leaves_a == 0 || leaves_b == 0 {
        return;
    }
    let (address, registry) = deploy_registry();
    start_cheat_caller_address(address, owner_a());
    start_cheat_block_timestamp(address, 1_700_000_000);

    let nonce_a = registry.anchor_merkle_root(root_a, leaves_a);
    let nonce_b = registry.anchor_merkle_root(root_b, leaves_b);
    assert(nonce_b == nonce_a + 1, 'nonces not monotonic');

    assert(registry.get_root_by_nonce(owner_a(), nonce_a) == root_a, 'history a lost');
    assert(registry.get_root_by_nonce(owner_a(), nonce_b) == root_b, 'history b lost');
    assert(registry.get_root_leaf_count(owner_a(), root_a) == leaves_a, 'leaf a wrong');
    assert(registry.get_root_leaf_count(owner_a(), root_b) == leaves_b, 'leaf b wrong');
    assert(registry.get_latest_root(owner_a()) == root_b, 'latest wrong');
    assert(registry.get_batch_count(owner_a()) == 2, 'count wrong');
    stop_cheat_caller_address(address);
}
