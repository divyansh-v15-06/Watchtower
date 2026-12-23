//! A payee vault: the recipient (`to`) of an MPP payment channel, as a contract.
//!
//! `one-way-channel` only lets its recipient settle, so a watchtower for an
//! ordinary account would need that account's secret key. When the recipient
//! is this contract, a direct call from it satisfies the channel's
//! `to.require_auth()`. Anyone holding a commitment can then submit it, while
//! the proceeds can only go to the fixed `owner`.
//!
//! - [`PayeeVault::sweep`]: anyone, any time, no fee.
//! - [`PayeeVault::close`]: owner only, ends the channel and refunds the payer.
//! - [`PayeeVault::rescue`]: an approved keeper, only while a funder-initiated
//!   close is counting down, for a capped fee.
#![no_std]
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, token,
    Address, BytesN, Env,
};

const BPS: i128 = 10_000;
/// Hard ceiling on the keeper fee: 10%.
pub const MAX_FEE_BPS: u32 = 1_000;

/// The channel's `RefundWaitingPeriodNotElapsed` error code.
const CHANNEL_IN_WAITING_PERIOD: u32 = 3;

/// The parts of `one-way-channel` that the vault calls.
#[contractclient(name = "ChannelClient")]
pub trait Channel {
    fn token(env: Env) -> Address;
    fn settle(env: Env, amount: i128, sig: BytesN<64>);
    fn close(env: Env, amount: i128, sig: BytesN<64>);
    fn refund(env: Env) -> Result<(), soroban_sdk::Error>;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    FeeTooHigh = 1,
    NotAKeeper = 2,
    NotInWaitingPeriod = 3,
    NothingToClaim = 4,
}

#[contracttype]
enum DataKey {
    Owner,
    FeeBps,
    Keeper(Address),
}

#[contractevent]
pub struct Claimed {
    #[topic]
    pub channel: Address,
    pub to_owner: i128,
    pub keeper_fee: i128,
}

#[contract]
pub struct PayeeVault;

#[contractimpl]
impl PayeeVault {
    /// `owner` receives all proceeds and cannot be changed.
    pub fn __constructor(env: Env, owner: Address, fee_bps: u32) -> Result<(), Error> {
        if fee_bps > MAX_FEE_BPS {
            return Err(Error::FeeTooHigh);
        }
        env.storage().instance().set(&DataKey::Owner, &owner);
        env.storage().instance().set(&DataKey::FeeBps, &fee_bps);
        Ok(())
    }

    pub fn owner(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Owner).unwrap()
    }

    pub fn fee_bps(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::FeeBps).unwrap()
    }

    pub fn is_keeper(env: Env, keeper: Address) -> bool {
        env.storage().instance().has(&DataKey::Keeper(keeper))
    }

    /// Approve or remove a keeper. Owner only.
    ///
    /// Fees need approval because otherwise a payer could start a close,
    /// rescue its own channel, and collect the fee as a discount.
    pub fn set_keeper(env: Env, keeper: Address, allowed: bool) {
        Self::owner(env.clone()).require_auth();
        let key = DataKey::Keeper(keeper);
        if allowed {
            env.storage().instance().set(&key, &());
        } else {
            env.storage().instance().remove(&key);
        }
    }

    /// Settle a commitment and forward everything to the owner.
    pub fn sweep(env: Env, channel: Address, amount: i128, sig: BytesN<64>) -> Result<i128, Error> {
        Self::claim(&env, &channel, amount, &sig, None)
    }

    /// Settle a commitment, end the channel and return the rest to the payer.
    ///
    /// Owner only: the channel pays out the given commitment and refunds
    /// everything else, so an outdated one would give away newer earnings.
    pub fn close(env: Env, channel: Address, amount: i128, sig: BytesN<64>) -> i128 {
        let owner = Self::owner(env.clone());
        owner.require_auth();
        let client = ChannelClient::new(&env, &channel);
        let token = token::Client::new(&env, &client.token());
        let vault = env.current_contract_address();
        let before = token.balance(&vault);
        client.close(&amount, &sig);
        // Zero is fine here: everything may already have been swept.
        let received = token.balance(&vault) - before;
        if received > 0 {
            token.transfer(&vault, &owner, &received);
            Claimed {
                channel,
                to_owner: received,
                keeper_fee: 0,
            }
            .publish(&env);
        }
        received
    }

    /// Settle a commitment during a pending close, paying `keeper` its fee.
    ///
    /// Once the waiting period is over a keeper can still `sweep`, unpaid, so
    /// it earns only by being on time.
    pub fn rescue(
        env: Env,
        keeper: Address,
        channel: Address,
        amount: i128,
        sig: BytesN<64>,
    ) -> Result<i128, Error> {
        keeper.require_auth();
        if !Self::is_keeper(env.clone(), keeper.clone()) {
            return Err(Error::NotAKeeper);
        }
        // The channel has no getter for its close state. `refund` checks that
        // state before it checks auth, so its error reveals it.
        match ChannelClient::new(&env, &channel).try_refund() {
            Err(Ok(e))
                if e == soroban_sdk::Error::from_contract_error(CHANNEL_IN_WAITING_PERIOD) => {}
            _ => return Err(Error::NotInWaitingPeriod),
        }
        Self::claim(&env, &channel, amount, &sig, Some(keeper))
    }
}

impl PayeeVault {
    fn claim(
        env: &Env,
        channel: &Address,
        amount: i128,
        sig: &BytesN<64>,
        keeper: Option<Address>,
    ) -> Result<i128, Error> {
        let client = ChannelClient::new(env, channel);
        let token = token::Client::new(env, &client.token());
        let vault = env.current_contract_address();

        // `channel` is untrusted, so count only what actually arrived.
        let before = token.balance(&vault);
        client.settle(&amount, sig);
        let received = token.balance(&vault) - before;
        if received <= 0 {
            return Err(Error::NothingToClaim);
        }

        let mut fee = 0;
        if let Some(keeper) = keeper {
            fee = received * i128::from(Self::fee_bps(env.clone())) / BPS;
            if fee > 0 {
                token.transfer(&vault, &keeper, &fee);
            }
        }
        let to_owner = received - fee;
        token.transfer(&vault, Self::owner(env.clone()), &to_owner);
        Claimed {
            channel: channel.clone(),
            to_owner,
            keeper_fee: fee,
        }
        .publish(env);
        Ok(to_owner)
    }
}

#[cfg(test)]
mod test;
