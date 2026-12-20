use snforge_std::{
    ContractClassTrait, DeclareResultTrait, declare, spy_events, start_cheat_block_timestamp,
    start_cheat_caller_address, stop_cheat_caller_address, EventSpyAssertionsTrait,
};
use starknet::{ContractAddress, SyscallResultTrait};

use lattis_contracts::lattis_ai_compute_billing::{
    ILattisAIComputeBillingDispatcher, ILattisAIComputeBillingDispatcherTrait,
    ILattisAIComputeBillingSafeDispatcher, ILattisAIComputeBillingSafeDispatcherTrait,
    LattisAIComputeBilling,
};
use lattis_contracts::mocks::{
    IMockERC20Dispatcher, IMockERC20DispatcherTrait,
};
use lattis_contracts::mocks::ReentrantToken::{
    IReentrantConfigDispatcher, IReentrantConfigDispatcherTrait,
};

fn owner() -> ContractAddress {
    'owner'.try_into().unwrap()
}

fn user() -> ContractAddress {
    'user'.try_into().unwrap()
}

fn settler() -> ContractAddress {
    'settler'.try_into().unwrap()
}

fn attacker() -> ContractAddress {
    'attacker'.try_into().unwrap()
}

fn deploy_token() -> (ContractAddress, IMockERC20Dispatcher) {
    let contract = declare("MockERC20").unwrap_syscall().contract_class();
    let (address, _) = contract.deploy(@ArrayTrait::new()).unwrap_syscall();
    (address, IMockERC20Dispatcher { contract_address: address })
}

fn deploy_billing(token: ContractAddress) -> (ContractAddress, ILattisAIComputeBillingDispatcher) {
    let contract = declare("LattisAIComputeBilling").unwrap_syscall().contract_class();
    let calldata = array![owner().into(), token.into()];
    let (address, _) = contract.deploy(@calldata).unwrap_syscall();
    (address, ILattisAIComputeBillingDispatcher { contract_address: address })
}

/// Deploy token + billing, mint `amount` to `user`, approve and deposit it.
fn setup_funded(
    amount: u256,
) -> (ContractAddress, IMockERC20Dispatcher, ContractAddress, ILattisAIComputeBillingDispatcher) {
    let (token_address, token) = deploy_token();
    let (billing_address, billing) = deploy_billing(token_address);
    token.mint(user(), amount);
    start_cheat_caller_address(token_address, user());
    token.approve(billing_address, amount);
    stop_cheat_caller_address(token_address);
    start_cheat_caller_address(billing_address, user());
    billing.deposit(amount);
    stop_cheat_caller_address(billing_address);
    (token_address, token, billing_address, billing)
}

fn authorize(billing_address: ContractAddress, who: ContractAddress) {
    start_cheat_caller_address(billing_address, owner());
    let billing = ILattisAIComputeBillingDispatcher { contract_address: billing_address };
    billing.authorize_settler(who);
    stop_cheat_caller_address(billing_address);
}

#[test]
fn deposit_withdraw_roundtrip() {
    let (token_address, token, billing_address, billing) = setup_funded(1_000);

    assert(billing.get_credit_balance(user()) == 1_000, 'credit mismatch');
    assert(token.balance_of(billing_address) == 1_000, 'custody mismatch');

    start_cheat_caller_address(billing_address, user());
    billing.withdraw(400);
    stop_cheat_caller_address(billing_address);

    assert(billing.get_credit_balance(user()) == 600, 'post-withdraw credit wrong');
    assert(token.balance_of(user()) == 400, 'wallet balance wrong');
    assert(token.balance_of(billing_address) == 600, 'custody after withdraw wrong');
    assert(billing.get_owner() == owner(), 'owner wrong');
    assert(billing.get_strk_token() == token_address, 'token wrong');
}

#[test]
fn full_session_lifecycle_with_settlement() {
    let (_, token, billing_address, billing) = setup_funded(1_000);
    authorize(billing_address, settler());
    start_cheat_block_timestamp(billing_address, 1_700_000_000);

    start_cheat_caller_address(billing_address, user());
    let session_id = billing.open_session(600);
    assert(session_id == 0, 'first session id must be 0');
    assert(billing.get_credit_balance(user()) == 400, 'cap not locked');
    stop_cheat_caller_address(billing_address);

    start_cheat_caller_address(billing_address, settler());
    billing.settle_session(user(), session_id, 250, 'receipt_1');
    billing.settle_session(user(), session_id, 350, 'receipt_2');
    stop_cheat_caller_address(billing_address);

    let (cap, spent, open) = billing.get_session(user(), session_id);
    assert(cap == 600 && spent == 600 && open, 'session state wrong');
    assert(billing.is_receipt_anchored('receipt_1'), 'receipt 1 not anchored');
    assert(billing.get_receipt_timestamp('receipt_2') == 1_700_000_000, 'receipt ts wrong');
    assert(token.balance_of(settler()) == 600, 'settler not paid');

    start_cheat_caller_address(billing_address, user());
    billing.close_session(session_id);
    stop_cheat_caller_address(billing_address);

    let (_, _, open_after) = billing.get_session(user(), session_id);
    assert(!open_after, 'session still open');
    // Fully spent cap: nothing refunded.
    assert(billing.get_credit_balance(user()) == 400, 'refund wrong');
    assert(token.balance_of(billing_address) == 400, 'custody wrong');
}

#[test]
fn close_session_refunds_unspent_cap() {
    let (_, _, billing_address, billing) = setup_funded(1_000);
    authorize(billing_address, settler());

    start_cheat_caller_address(billing_address, user());
    let session_id = billing.open_session(500);
    stop_cheat_caller_address(billing_address);

    start_cheat_caller_address(billing_address, settler());
    billing.settle_session(user(), session_id, 200, 'receipt');
    stop_cheat_caller_address(billing_address);

    start_cheat_caller_address(billing_address, user());
    billing.close_session(session_id);
    stop_cheat_caller_address(billing_address);

    assert(billing.get_credit_balance(user()) == 800, 'remainder not refunded');
}

#[test]
fn settler_authorization_management() {
    let (_, _, billing_address, billing) = setup_funded(1_000);

    start_cheat_caller_address(billing_address, owner());
    billing.authorize_settler(settler());
    assert(billing.is_settler(settler()), 'not authorized');
    billing.revoke_settler(settler());
    assert(!billing.is_settler(settler()), 'still authorized');
    stop_cheat_caller_address(billing_address);
}

// ---------------- adversarial suite ----------------

#[test]
#[feature("safe_dispatcher")]
fn deposit_without_allowance_reverts() {
    let (token_address, token) = deploy_token();
    let (billing_address, _) = deploy_billing(token_address);
    token.mint(user(), 1_000);
    // No approve(): transfer_from must fail and nothing is credited.
    start_cheat_caller_address(billing_address, user());
    let safe = ILattisAIComputeBillingSafeDispatcher { contract_address: billing_address };
    match safe.deposit(500) {
        Result::Ok(_) => core::panic_with_felt252('should have panicked'),
        Result::Err(panic_data) => assert(
            *panic_data.at(0) == 'insufficient allowance', *panic_data.at(0),
        ),
    };
    stop_cheat_caller_address(billing_address);
    let billing = ILattisAIComputeBillingDispatcher { contract_address: billing_address };
    assert(billing.get_credit_balance(user()) == 0, 'credited without funds');
}

#[test]
#[feature("safe_dispatcher")]
fn withdraw_more_than_balance_reverts() {
    let (_, _, billing_address, _) = setup_funded(1_000);
    start_cheat_caller_address(billing_address, user());
    let safe = ILattisAIComputeBillingSafeDispatcher { contract_address: billing_address };
    match safe.withdraw(1_001) {
        Result::Ok(_) => core::panic_with_felt252('should have panicked'),
        Result::Err(panic_data) => assert(
            *panic_data.at(0) == 'insufficient credits', *panic_data.at(0),
        ),
    };
    stop_cheat_caller_address(billing_address);
}

#[test]
#[feature("safe_dispatcher")]
fn unauthorized_settler_cannot_debit() {
    let (_, token, billing_address, billing) = setup_funded(1_000);

    start_cheat_caller_address(billing_address, user());
    let session_id = billing.open_session(500);
    stop_cheat_caller_address(billing_address);

    start_cheat_caller_address(billing_address, attacker());
    let safe = ILattisAIComputeBillingSafeDispatcher { contract_address: billing_address };
    match safe.settle_session(user(), session_id, 500, 'stolen_receipt') {
        Result::Ok(_) => core::panic_with_felt252('should have panicked'),
        Result::Err(panic_data) => assert(
            *panic_data.at(0) == 'not authorized settler', *panic_data.at(0),
        ),
    };
    stop_cheat_caller_address(billing_address);

    let (_, spent, _) = billing.get_session(user(), session_id);
    assert(spent == 0, 'unauthorized debit succeeded');
    assert(token.balance_of(attacker()) == 0, 'attacker paid');
}

#[test]
#[feature("safe_dispatcher")]
fn settlement_cap_overflow_reverts() {
    let (_, _, billing_address, billing) = setup_funded(1_000);
    authorize(billing_address, settler());

    start_cheat_caller_address(billing_address, user());
    let session_id = billing.open_session(500);
    stop_cheat_caller_address(billing_address);

    start_cheat_caller_address(billing_address, settler());
    billing.settle_session(user(), session_id, 400, 'receipt_a');
    let safe = ILattisAIComputeBillingSafeDispatcher { contract_address: billing_address };
    // Only 100 of cap remains; 101 must be rejected.
    match safe.settle_session(user(), session_id, 101, 'receipt_b') {
        Result::Ok(_) => core::panic_with_felt252('should have panicked'),
        Result::Err(panic_data) => assert(
            *panic_data.at(0) == 'amount exceeds cap', *panic_data.at(0),
        ),
    };
    stop_cheat_caller_address(billing_address);

    let (_, spent, _) = billing.get_session(user(), session_id);
    assert(spent == 400, 'overflow partially applied');
}

#[test]
#[feature("safe_dispatcher")]
fn settle_on_closed_session_reverts() {
    let (_, _, billing_address, billing) = setup_funded(1_000);
    authorize(billing_address, settler());

    start_cheat_caller_address(billing_address, user());
    let session_id = billing.open_session(500);
    billing.close_session(session_id);
    stop_cheat_caller_address(billing_address);

    start_cheat_caller_address(billing_address, settler());
    let safe = ILattisAIComputeBillingSafeDispatcher { contract_address: billing_address };
    match safe.settle_session(user(), session_id, 100, 'receipt') {
        Result::Ok(_) => core::panic_with_felt252('should have panicked'),
        Result::Err(panic_data) => assert(
            *panic_data.at(0) == 'session not open', *panic_data.at(0),
        ),
    };
    stop_cheat_caller_address(billing_address);
}

#[test]
#[feature("safe_dispatcher")]
fn duplicate_receipt_reverts() {
    let (_, _, billing_address, billing) = setup_funded(1_000);
    authorize(billing_address, settler());

    start_cheat_caller_address(billing_address, user());
    let session_id = billing.open_session(500);
    stop_cheat_caller_address(billing_address);

    start_cheat_caller_address(billing_address, settler());
    billing.settle_session(user(), session_id, 100, 'receipt');
    let safe = ILattisAIComputeBillingSafeDispatcher { contract_address: billing_address };
    match safe.settle_session(user(), session_id, 100, 'receipt') {
        Result::Ok(_) => core::panic_with_felt252('should have panicked'),
        Result::Err(panic_data) => assert(
            *panic_data.at(0) == 'receipt already anchored', *panic_data.at(0),
        ),
    };
    stop_cheat_caller_address(billing_address);
}

#[test]
#[feature("safe_dispatcher")]
fn open_session_cap_above_credits_reverts() {
    let (_, _, billing_address, _) = setup_funded(1_000);
    start_cheat_caller_address(billing_address, user());
    let safe = ILattisAIComputeBillingSafeDispatcher { contract_address: billing_address };
    match safe.open_session(2_000) {
        Result::Ok(_) => core::panic_with_felt252('should have panicked'),
        Result::Err(panic_data) => assert(
            *panic_data.at(0) == 'cap exceeds credits', *panic_data.at(0),
        ),
    };
    stop_cheat_caller_address(billing_address);
}

#[test]
#[feature("safe_dispatcher")]
fn non_owner_cannot_authorize_settler() {
    let (_, _, billing_address, _) = setup_funded(1_000);
    start_cheat_caller_address(billing_address, attacker());
    let safe = ILattisAIComputeBillingSafeDispatcher { contract_address: billing_address };
    match safe.authorize_settler(attacker()) {
        Result::Ok(_) => core::panic_with_felt252('should have panicked'),
        Result::Err(panic_data) => assert(*panic_data.at(0) == 'not owner', *panic_data.at(0)),
    };
    stop_cheat_caller_address(billing_address);
}

#[test]
#[feature("safe_dispatcher")]
fn revoked_settler_loses_debit_power() {
    let (_, _, billing_address, billing) = setup_funded(1_000);
    authorize(billing_address, settler());

    start_cheat_caller_address(billing_address, user());
    let session_id = billing.open_session(500);
    stop_cheat_caller_address(billing_address);

    start_cheat_caller_address(billing_address, owner());
    billing.revoke_settler(settler());
    stop_cheat_caller_address(billing_address);

    start_cheat_caller_address(billing_address, settler());
    let safe = ILattisAIComputeBillingSafeDispatcher { contract_address: billing_address };
    match safe.settle_session(user(), session_id, 100, 'receipt') {
        Result::Ok(_) => core::panic_with_felt252('should have panicked'),
        Result::Err(panic_data) => assert(
            *panic_data.at(0) == 'not authorized settler', *panic_data.at(0),
        ),
    };
    stop_cheat_caller_address(billing_address);
}

#[test]
#[feature("safe_dispatcher")]
fn reentrant_withdraw_fails_closed() {
    // Billing custody is a hostile token that attempts a nested withdraw
    // during payout. The inner call must panic (zero credits for the token),
    // reverting the entire transaction: no double payout is possible.
    let token_contract = declare("ReentrantToken").unwrap_syscall().contract_class();
    let (token_address, _) = token_contract.deploy(@ArrayTrait::new()).unwrap_syscall();
    let token = IMockERC20Dispatcher { contract_address: token_address };
    let (billing_address, billing) = deploy_billing(token_address);

    token.mint(user(), 1_000);
    start_cheat_caller_address(token_address, user());
    token.approve(billing_address, 1_000);
    stop_cheat_caller_address(token_address);
    start_cheat_caller_address(billing_address, user());
    billing.deposit(1_000);
    stop_cheat_caller_address(billing_address);

    let config = IReentrantConfigDispatcher { contract_address: token_address };
    config.configure(billing_address, user(), 1_000, false);

    start_cheat_caller_address(billing_address, user());
    let safe = ILattisAIComputeBillingSafeDispatcher { contract_address: billing_address };
    match safe.withdraw(1_000) {
        Result::Ok(_) => core::panic_with_felt252('reentrancy must revert'),
        Result::Err(_) => (),
    };
    stop_cheat_caller_address(billing_address);
    // Nothing moved: the revert is total.
    assert(billing.get_credit_balance(user()) == 1_000, 'credits drained by reentrancy');
    assert(token.balance_of(user()) == 0, 'attacker paid out');
}

#[test]
fn balance_decremented_before_external_transfer() {
    // observe_only mode: the token reads the victim's credit balance from
    // inside `transfer`. Because withdraw applies effects before the external
    // call, the observed balance must already be reduced.
    let token_contract = declare("ReentrantToken").unwrap_syscall().contract_class();
    let (token_address, _) = token_contract.deploy(@ArrayTrait::new()).unwrap_syscall();
    let token = IMockERC20Dispatcher { contract_address: token_address };
    let (billing_address, billing) = deploy_billing(token_address);

    token.mint(user(), 1_000);
    start_cheat_caller_address(token_address, user());
    token.approve(billing_address, 1_000);
    stop_cheat_caller_address(token_address);
    start_cheat_caller_address(billing_address, user());
    billing.deposit(1_000);
    stop_cheat_caller_address(billing_address);

    let config = IReentrantConfigDispatcher { contract_address: token_address };
    config.configure(billing_address, user(), 0, true);

    start_cheat_caller_address(billing_address, user());
    billing.withdraw(400);
    stop_cheat_caller_address(billing_address);

    assert(config.get_observed_balance() == 600, 'effects must precede transfer');
    assert(billing.get_credit_balance(user()) == 600, 'final balance wrong');
}

#[test]
fn emits_settlement_event_with_receipt_commitment() {
    let (_, _, billing_address, billing) = setup_funded(1_000);
    authorize(billing_address, settler());
    let mut spy = spy_events();
    start_cheat_block_timestamp(billing_address, 1_700_000_000);

    start_cheat_caller_address(billing_address, user());
    let session_id = billing.open_session(500);
    stop_cheat_caller_address(billing_address);

    start_cheat_caller_address(billing_address, settler());
    billing.settle_session(user(), session_id, 100, 'receipt_hash');
    stop_cheat_caller_address(billing_address);

    spy.assert_emitted(
        @array![
            (
                billing_address,
                LattisAIComputeBilling::Event::SettlementAnchored(
                    LattisAIComputeBilling::SettlementAnchored {
                        user: user(),
                        settler: settler(),
                        session_id,
                        amount: 100,
                        receipt_hash: 'receipt_hash',
                        anchored_at: 1_700_000_000,
                    },
                ),
            ),
        ],
    );
}

#[test]
#[fuzzer]
#[feature("safe_dispatcher")]
fn fuzz_session_cap_is_never_exceeded(cap: u64, settle_a: u64, settle_b: u64) {
    if cap == 0 {
        return;
    }
    let cap_u: u256 = cap.into();
    let a: u256 = settle_a.into();
    let b: u256 = settle_b.into();
    let (_, _, billing_address, billing) = setup_funded(cap_u);
    authorize(billing_address, settler());

    start_cheat_caller_address(billing_address, user());
    let session_id = billing.open_session(cap_u);
    stop_cheat_caller_address(billing_address);

    start_cheat_caller_address(billing_address, settler());
    let safe = ILattisAIComputeBillingSafeDispatcher { contract_address: billing_address };
    let mut total: u256 = 0;
    let mut receipt: felt252 = 'fuzz_receipt_0';
    for amount in array![a, b] {
        if amount == 0 {
            continue;
        }
        match safe.settle_session(user(), session_id, amount, receipt) {
            Result::Ok(_) => {
                total += amount;
                assert(total <= cap_u, 'cap exceeded');
            },
            Result::Err(panic_data) => {
                // Any rejection must be the cap guard, never a partial debit.
                assert(*panic_data.at(0) == 'amount exceeds cap', *panic_data.at(0));
            },
        }
        receipt += 1;
    }
    stop_cheat_caller_address(billing_address);

    let (_, spent, _) = billing.get_session(user(), session_id);
    assert(spent == total && spent <= cap_u, 'spent accounting wrong');
}
