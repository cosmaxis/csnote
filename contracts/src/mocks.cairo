// Test doubles for snforge suites. Never deployed: they exist so the billing
// contract can be exercised against honest and hostile ERC20 behavior.

use starknet::ContractAddress;

#[starknet::interface]
pub trait IMockERC20<TContractState> {
    fn mint(ref self: TContractState, recipient: ContractAddress, amount: u256);
    fn approve(ref self: TContractState, spender: ContractAddress, amount: u256) -> bool;
    fn transfer(ref self: TContractState, recipient: ContractAddress, amount: u256) -> bool;
    fn transfer_from(
        ref self: TContractState,
        sender: ContractAddress,
        recipient: ContractAddress,
        amount: u256,
    ) -> bool;
    fn balance_of(self: @TContractState, account: ContractAddress) -> u256;
    fn allowance(
        self: @TContractState,
        owner: ContractAddress,
        spender: ContractAddress,
    ) -> u256;
}

/// Honest ERC20 with public mint, enforcing real balance/allowance checks.
#[starknet::contract]
pub mod MockERC20 {
    use starknet::{ContractAddress, get_caller_address};
    use starknet::storage::{Map, StorageMapReadAccess, StorageMapWriteAccess};

    #[storage]
    struct Storage {
        balances: Map<ContractAddress, u256>,
        allowances: Map<(ContractAddress, ContractAddress), u256>,
    }

    #[abi(embed_v0)]
    impl MockERC20Impl of super::IMockERC20<ContractState> {
        fn mint(ref self: ContractState, recipient: ContractAddress, amount: u256) {
            self.balances.write(recipient, self.balances.read(recipient) + amount);
        }

        fn approve(
            ref self: ContractState,
            spender: ContractAddress,
            amount: u256,
        ) -> bool {
            self.allowances.write((get_caller_address(), spender), amount);
            true
        }

        fn transfer(
            ref self: ContractState,
            recipient: ContractAddress,
            amount: u256,
        ) -> bool {
            let sender = get_caller_address();
            let balance = self.balances.read(sender);
            assert(balance >= amount, 'insufficient balance');
            self.balances.write(sender, balance - amount);
            self.balances.write(recipient, self.balances.read(recipient) + amount);
            true
        }

        fn transfer_from(
            ref self: ContractState,
            sender: ContractAddress,
            recipient: ContractAddress,
            amount: u256,
        ) -> bool {
            let caller = get_caller_address();
            let allowed = self.allowances.read((sender, caller));
            assert(allowed >= amount, 'insufficient allowance');
            let balance = self.balances.read(sender);
            assert(balance >= amount, 'insufficient balance');
            self.allowances.write((sender, caller), allowed - amount);
            self.balances.write(sender, balance - amount);
            self.balances.write(recipient, self.balances.read(recipient) + amount);
            true
        }

        fn balance_of(self: @ContractState, account: ContractAddress) -> u256 {
            self.balances.read(account)
        }

        fn allowance(
            self: @ContractState,
            owner: ContractAddress,
            spender: ContractAddress,
        ) -> u256 {
            self.allowances.read((owner, spender))
        }
    }
}

/// Hostile token whose `transfer` calls back into the billing contract,
/// modelling reentrancy during credit payout. `observe_only` mode performs a
/// read-only callback and records the victim's mid-transfer credit balance so
/// tests can prove effects run before interactions; otherwise it attempts a
/// nested `withdraw`, which must revert the whole transaction.
#[starknet::contract]
pub mod ReentrantToken {
    use starknet::{ContractAddress, get_caller_address};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use crate::lattis_ai_compute_billing::{
        ILattisAIComputeBillingDispatcher, ILattisAIComputeBillingDispatcherTrait,
    };

    #[storage]
    struct Storage {
        billing: ContractAddress,
        victim: ContractAddress,
        attack_amount: u256,
        observe_only: bool,
        observed_balance: u256,
        balances: Map<ContractAddress, u256>,
        allowances: Map<(ContractAddress, ContractAddress), u256>,
    }

    #[starknet::interface]
    pub trait IReentrantConfig<TContractState> {
        fn configure(
            ref self: TContractState,
            billing: ContractAddress,
            victim: ContractAddress,
            attack_amount: u256,
            observe_only: bool,
        );
        fn get_observed_balance(self: @TContractState) -> u256;
    }

    #[abi(embed_v0)]
    impl ReentrantConfigImpl of IReentrantConfig<ContractState> {
        fn configure(
            ref self: ContractState,
            billing: ContractAddress,
            victim: ContractAddress,
            attack_amount: u256,
            observe_only: bool,
        ) {
            self.billing.write(billing);
            self.victim.write(victim);
            self.attack_amount.write(attack_amount);
            self.observe_only.write(observe_only);
        }

        fn get_observed_balance(self: @ContractState) -> u256 {
            self.observed_balance.read()
        }
    }

    #[abi(embed_v0)]
    impl MockERC20Impl of super::IMockERC20<ContractState> {
        fn mint(ref self: ContractState, recipient: ContractAddress, amount: u256) {
            self.balances.write(recipient, self.balances.read(recipient) + amount);
        }

        fn approve(
            ref self: ContractState,
            spender: ContractAddress,
            amount: u256,
        ) -> bool {
            self.allowances.write((get_caller_address(), spender), amount);
            true
        }

        fn transfer(
            ref self: ContractState,
            recipient: ContractAddress,
            amount: u256,
        ) -> bool {
            let sender = get_caller_address();
            let balance = self.balances.read(sender);
            assert(balance >= amount, 'insufficient balance');
            self.balances.write(sender, balance - amount);
            self.balances.write(recipient, self.balances.read(recipient) + amount);

            let billing = ILattisAIComputeBillingDispatcher {
                contract_address: self.billing.read(),
            };
            if self.observe_only.read() {
                self.observed_balance.write(billing.get_credit_balance(self.victim.read()));
            } else {
                // Nested withdrawal attempt: caller here is this token, which
                // holds no credits, so this must panic and revert everything.
                billing.withdraw(self.attack_amount.read());
            }
            true
        }

        fn transfer_from(
            ref self: ContractState,
            sender: ContractAddress,
            recipient: ContractAddress,
            amount: u256,
        ) -> bool {
            let caller = get_caller_address();
            let allowed = self.allowances.read((sender, caller));
            assert(allowed >= amount, 'insufficient allowance');
            let balance = self.balances.read(sender);
            assert(balance >= amount, 'insufficient balance');
            self.allowances.write((sender, caller), allowed - amount);
            self.balances.write(sender, balance - amount);
            self.balances.write(recipient, self.balances.read(recipient) + amount);
            true
        }

        fn balance_of(self: @ContractState, account: ContractAddress) -> u256 {
            self.balances.read(account)
        }

        fn allowance(
            self: @ContractState,
            owner: ContractAddress,
            spender: ContractAddress,
        ) -> u256 {
            self.allowances.read((owner, spender))
        }
    }
}
