// Cosmaxis Lattis — Starknet AI Compute Billing (Cairo 1 / scarb 2.x)
// Prepaid STRK compute credits with bounded per-session spending caps and
// authorized settlement receipt anchoring. Only opaque receipt hash
// commitments are anchored: ZERO plaintext prompts or notes ever touch the
// chain.
//
// Accounting invariant: token_balance == sum(credits) + sum(cap - spent over
// open sessions). Funds move in exactly three transitions:
//   deposit:       wallet            -> credits[user]
//   open_session:  credits[user]     -> session locked cap
//   close_session: session remainder -> credits[user]
//   settle:        session spent     -> settler wallet (transfer out)
//   withdraw:      credits[user]     -> user wallet
//
// Reentrancy discipline: state transitions that decrease a caller's balance
// are applied BEFORE the external token call (checks-effects-interactions);
// `deposit` increases a balance, so the external `transfer_from` runs first
// and the credit is applied only after it succeeds.

use starknet::ContractAddress;

/// Minimal ERC20 surface used by the billing contract. STRK itself satisfies
/// this; keeping it local avoids pinning an external token dependency.
#[starknet::interface]
pub trait IERC20<TContractState> {
    fn transfer(ref self: TContractState, recipient: ContractAddress, amount: u256) -> bool;
    fn transfer_from(
        ref self: TContractState,
        sender: ContractAddress,
        recipient: ContractAddress,
        amount: u256,
    ) -> bool;
}

#[starknet::interface]
pub trait ILattisAIComputeBilling<TContractState> {
    /// Pull `amount` STRK from the caller (requires prior ERC20 `approve`)
    /// and credit it to their prepaid balance.
    fn deposit(ref self: TContractState, amount: u256);
    /// Withdraw `amount` of unspent prepaid credits back to the caller.
    fn withdraw(ref self: TContractState, amount: u256);
    /// Lock `cap` of the caller's credits into a new bounded spending session.
    /// Returns the session id.
    fn open_session(ref self: TContractState, cap: u256) -> u64;
    /// Close the caller's session, refunding `cap - spent` to their credits.
    fn close_session(ref self: TContractState, session_id: u64);
    /// Authorized settlers only: charge `amount` against `user`'s open
    /// session (bounded by the remaining cap), pay it out to the settler,
    /// and anchor the opaque `receipt_hash` commitment.
    fn settle_session(
        ref self: TContractState,
        user: ContractAddress,
        session_id: u64,
        amount: u256,
        receipt_hash: felt252,
    );
    /// Owner only: manage the settler allowlist.
    fn authorize_settler(ref self: TContractState, settler: ContractAddress);
    fn revoke_settler(ref self: TContractState, settler: ContractAddress);

    fn get_credit_balance(self: @TContractState, user: ContractAddress) -> u256;
    fn get_session(
        self: @TContractState,
        user: ContractAddress,
        session_id: u64,
    ) -> (u256, u256, bool);
    fn get_session_count(self: @TContractState, user: ContractAddress) -> u64;
    fn is_settler(self: @TContractState, account: ContractAddress) -> bool;
    fn is_receipt_anchored(self: @TContractState, receipt_hash: felt252) -> bool;
    fn get_receipt_timestamp(self: @TContractState, receipt_hash: felt252) -> u64;
    fn get_owner(self: @TContractState) -> ContractAddress;
    fn get_strk_token(self: @TContractState) -> ContractAddress;
}

#[starknet::contract]
pub mod LattisAIComputeBilling {
    use core::num::traits::Zero;
    use starknet::{
        ContractAddress, get_block_timestamp, get_caller_address, get_contract_address,
    };
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use super::{IERC20Dispatcher, IERC20DispatcherTrait};

    #[storage]
    struct Storage {
        owner: ContractAddress,
        strk_token: ContractAddress,
        credits: Map<ContractAddress, u256>,
        settlers: Map<ContractAddress, bool>,
        session_counts: Map<ContractAddress, u64>,
        session_caps: Map<(ContractAddress, u64), u256>,
        session_spent: Map<(ContractAddress, u64), u256>,
        session_open: Map<(ContractAddress, u64), bool>,
        receipt_anchored: Map<felt252, bool>,
        receipt_timestamps: Map<felt252, u64>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Deposited: Deposited,
        Withdrawn: Withdrawn,
        SessionOpened: SessionOpened,
        SessionClosed: SessionClosed,
        SettlementAnchored: SettlementAnchored,
        SettlerAuthorized: SettlerAuthorized,
        SettlerRevoked: SettlerRevoked,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Deposited {
        #[key]
        pub user: ContractAddress,
        pub amount: u256,
        pub new_balance: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Withdrawn {
        #[key]
        pub user: ContractAddress,
        pub amount: u256,
        pub new_balance: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct SessionOpened {
        #[key]
        pub user: ContractAddress,
        pub session_id: u64,
        pub cap: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct SessionClosed {
        #[key]
        pub user: ContractAddress,
        pub session_id: u64,
        pub refunded: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct SettlementAnchored {
        #[key]
        pub user: ContractAddress,
        #[key]
        pub settler: ContractAddress,
        pub session_id: u64,
        pub amount: u256,
        pub receipt_hash: felt252,
        pub anchored_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct SettlerAuthorized {
        #[key]
        pub settler: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct SettlerRevoked {
        #[key]
        pub settler: ContractAddress,
    }

    #[constructor]
    fn constructor(
        ref self: ContractState,
        owner: ContractAddress,
        strk_token: ContractAddress,
    ) {
        assert(!owner.is_zero(), 'zero owner');
        assert(!strk_token.is_zero(), 'zero token');
        self.owner.write(owner);
        self.strk_token.write(strk_token);
    }

    #[abi(embed_v0)]
    impl LattisAIComputeBillingImpl of super::ILattisAIComputeBilling<ContractState> {
        fn deposit(ref self: ContractState, amount: u256) {
            assert(amount != 0, 'zero deposit');
            let caller = get_caller_address();
            let token = IERC20Dispatcher { contract_address: self.strk_token.read() };
            // Interaction first: the credit must never exist before the funds
            // are actually pulled. A failed transfer reverts the whole call.
            let pulled = token.transfer_from(caller, get_contract_address(), amount);
            assert(pulled, 'transfer_from failed');
            let new_balance = self.credits.read(caller) + amount;
            self.credits.write(caller, new_balance);
            self.emit(Deposited { user: caller, amount, new_balance });
        }

        fn withdraw(ref self: ContractState, amount: u256) {
            assert(amount != 0, 'zero withdrawal');
            let caller = get_caller_address();
            let balance = self.credits.read(caller);
            assert(balance >= amount, 'insufficient credits');
            // Effects first: the balance is already reduced when the external
            // transfer runs, so a reentrant withdraw sees only the remainder.
            let new_balance = balance - amount;
            self.credits.write(caller, new_balance);
            let token = IERC20Dispatcher { contract_address: self.strk_token.read() };
            let sent = token.transfer(caller, amount);
            assert(sent, 'transfer failed');
            self.emit(Withdrawn { user: caller, amount, new_balance });
        }

        fn open_session(ref self: ContractState, cap: u256) -> u64 {
            assert(cap != 0, 'zero cap');
            let caller = get_caller_address();
            let balance = self.credits.read(caller);
            assert(balance >= cap, 'cap exceeds credits');
            self.credits.write(caller, balance - cap);

            let session_id = self.session_counts.read(caller);
            self.session_caps.write((caller, session_id), cap);
            self.session_spent.write((caller, session_id), 0);
            self.session_open.write((caller, session_id), true);
            self.session_counts.write(caller, session_id + 1);

            self.emit(SessionOpened { user: caller, session_id, cap });
            session_id
        }

        fn close_session(ref self: ContractState, session_id: u64) {
            let caller = get_caller_address();
            assert(self.session_open.read((caller, session_id)), 'session not open');

            let cap = self.session_caps.read((caller, session_id));
            let spent = self.session_spent.read((caller, session_id));
            let refunded = cap - spent;

            self.session_open.write((caller, session_id), false);
            if refunded != 0 {
                self.credits.write(caller, self.credits.read(caller) + refunded);
            }
            self.emit(SessionClosed { user: caller, session_id, refunded });
        }

        fn settle_session(
            ref self: ContractState,
            user: ContractAddress,
            session_id: u64,
            amount: u256,
            receipt_hash: felt252,
        ) {
            let settler = get_caller_address();
            assert(self.settlers.read(settler), 'not authorized settler');
            assert(amount != 0, 'zero settlement');
            assert(receipt_hash != 0, 'zero receipt hash');
            assert(self.session_open.read((user, session_id)), 'session not open');
            assert(!self.receipt_anchored.read(receipt_hash), 'receipt already anchored');

            let cap = self.session_caps.read((user, session_id));
            let spent = self.session_spent.read((user, session_id));
            assert(amount <= cap - spent, 'amount exceeds cap');

            // Effects first: the charge is recorded before the payout runs.
            self.session_spent.write((user, session_id), spent + amount);
            let now = get_block_timestamp();
            self.receipt_anchored.write(receipt_hash, true);
            self.receipt_timestamps.write(receipt_hash, now);

            let token = IERC20Dispatcher { contract_address: self.strk_token.read() };
            let sent = token.transfer(settler, amount);
            assert(sent, 'transfer failed');

            self.emit(SettlementAnchored {
                user,
                settler,
                session_id,
                amount,
                receipt_hash,
                anchored_at: now,
            });
        }

        fn authorize_settler(ref self: ContractState, settler: ContractAddress) {
            self._only_owner();
            assert(!settler.is_zero(), 'zero settler');
            self.settlers.write(settler, true);
            self.emit(SettlerAuthorized { settler });
        }

        fn revoke_settler(ref self: ContractState, settler: ContractAddress) {
            self._only_owner();
            self.settlers.write(settler, false);
            self.emit(SettlerRevoked { settler });
        }

        fn get_credit_balance(self: @ContractState, user: ContractAddress) -> u256 {
            self.credits.read(user)
        }

        fn get_session(
            self: @ContractState,
            user: ContractAddress,
            session_id: u64,
        ) -> (u256, u256, bool) {
            (
                self.session_caps.read((user, session_id)),
                self.session_spent.read((user, session_id)),
                self.session_open.read((user, session_id)),
            )
        }

        fn get_session_count(self: @ContractState, user: ContractAddress) -> u64 {
            self.session_counts.read(user)
        }

        fn is_settler(self: @ContractState, account: ContractAddress) -> bool {
            self.settlers.read(account)
        }

        fn is_receipt_anchored(self: @ContractState, receipt_hash: felt252) -> bool {
            self.receipt_anchored.read(receipt_hash)
        }

        fn get_receipt_timestamp(self: @ContractState, receipt_hash: felt252) -> u64 {
            self.receipt_timestamps.read(receipt_hash)
        }

        fn get_owner(self: @ContractState) -> ContractAddress {
            self.owner.read()
        }

        fn get_strk_token(self: @ContractState) -> ContractAddress {
            self.strk_token.read()
        }
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        fn _only_owner(self: @ContractState) {
            assert(get_caller_address() == self.owner.read(), 'not owner');
        }
    }
}
