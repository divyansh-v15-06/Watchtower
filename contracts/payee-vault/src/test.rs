//! These run against the real `one-way-channel` source in `vendor/`.
extern crate std;
use super::*;
use ed25519_dalek::{Signer, SigningKey};
use one_way_channel::{Contract as Channel, ContractClient as RealChannel};
use soroban_sdk::{
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    IntoVal,
};

const DEPOSIT: i128 = 1_000;
const EARNED: i128 = 800;
const WINDOW: u32 = 100;

struct World {
    env: Env,
    payer: Address,
    owner: Address,
    keeper: Address,
    token: Address,
    vault: Address,
    channel: Address,
    key: SigningKey,
}

impl World {
    /// `to_vault`: whether the channel pays the vault or the owner directly.
    fn new(to_vault: bool) -> Self {
        let env = Env::default();
        env.mock_all_auths();
        let (payer, owner, keeper) = (
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
        );
        let token = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        StellarAssetClient::new(&env, &token).mint(&payer, &DEPOSIT);
        let vault = env.register(PayeeVault, (owner.clone(), 100u32));
        PayeeVaultClient::new(&env, &vault).set_keeper(&keeper, &true);
        let key = SigningKey::from_bytes(&[7; 32]);
        let pk = BytesN::from_array(&env, &key.verifying_key().to_bytes());
        let to = if to_vault {
            vault.clone()
        } else {
            owner.clone()
        };
        let channel = env.register(
            Channel,
            (token.clone(), payer.clone(), pk, to, DEPOSIT, WINDOW),
        );
        // From here on, nobody has signed anything unless a test says so.
        env.set_auths(&[]);
        World {
            env,
            payer,
            owner,
            keeper,
            token,
            vault,
            channel,
            key,
        }
    }
    fn vault(&self) -> PayeeVaultClient<'_> {
        PayeeVaultClient::new(&self.env, &self.vault)
    }
    fn real(&self) -> RealChannel<'_> {
        RealChannel::new(&self.env, &self.channel)
    }
    fn balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(who)
    }
    fn commitment(&self, amount: i128) -> BytesN<64> {
        let msg = self.real().prepare_commitment(&amount).to_buffer::<256>();
        BytesN::from_array(&self.env, &self.key.sign(msg.as_slice()).to_bytes())
    }
    fn payer_calls(&self, f: &str) {
        let invoke = MockAuthInvoke {
            contract: &self.channel,
            fn_name: f,
            args: ().into_val(&self.env),
            sub_invokes: &[],
        };
        let auth = [MockAuth {
            address: &self.payer,
            invoke: &invoke,
        }];
        match f {
            "close_start" => self.real().mock_auths(&auth).close_start(),
            _ => self.real().mock_auths(&auth).refund(),
        }
        self.env.set_auths(&[]);
    }
    fn rescue(&self, keeper: &Address, amount: i128) -> Result<i128, Error> {
        let sig = self.commitment(amount);
        let invoke = MockAuthInvoke {
            contract: &self.vault,
            fn_name: "rescue",
            args: (keeper, &self.channel, amount, &sig).into_val(&self.env),
            sub_invokes: &[],
        };
        let r = self
            .vault()
            .mock_auths(&[MockAuth {
                address: keeper,
                invoke: &invoke,
            }])
            .try_rescue(keeper, &self.channel, &amount, &sig);
        self.env.set_auths(&[]);
        match r {
            Ok(v) => Ok(v.unwrap()),
            Err(e) => Err(e.unwrap()),
        }
    }
    fn wait(&self, ledgers: u32) {
        self.env.ledger().with_mut(|l| l.sequence_number += ledgers);
    }
    fn owner_sets_keeper(&self, keeper: &Address, allowed: bool) {
        let invoke = MockAuthInvoke {
            contract: &self.vault,
            fn_name: "set_keeper",
            args: (keeper, allowed).into_val(&self.env),
            sub_invokes: &[],
        };
        let auth = [MockAuth {
            address: &self.owner,
            invoke: &invoke,
        }];
        self.vault()
            .mock_auths(&auth)
            .set_keeper(keeper, &allowed);
        self.env.set_auths(&[]);
    }
}

#[test]
fn problem_offline_payee_loses_everything_it_earned() {
    let w = World::new(false);
    let _earned_but_never_submitted = w.commitment(EARNED);
    w.payer_calls("close_start");
    w.wait(WINDOW);
    w.payer_calls("refund");
    assert_eq!(w.balance(&w.payer), DEPOSIT);
    assert_eq!(w.balance(&w.owner), 0);
}

#[test]
fn problem_third_party_cannot_settle_for_an_ordinary_account() {
    let w = World::new(false);
    assert!(w.real().try_settle(&EARNED, &w.commitment(EARNED)).is_err());
}

#[test]
fn keeper_rescues_offline_payee_without_any_payee_signature() {
    let w = World::new(true);
    w.payer_calls("close_start");
    w.wait(WINDOW - 1);
    assert_eq!(w.rescue(&w.keeper, EARNED), Ok(792));
    w.wait(1);
    w.payer_calls("refund");
    assert_eq!(w.balance(&w.owner), 792);
    assert_eq!(w.balance(&w.keeper), 8);
    assert_eq!(w.balance(&w.payer), DEPOSIT - EARNED);
    assert_eq!(w.balance(&w.vault), 0);
}

#[test]
fn a_second_independent_keeper_can_coexist_without_a_double_pay() {
    // Redundancy: the owner can approve more than one keeper on the same
    // vault. Whichever gets there first collects the fee; a second,
    // independently-approved keeper's later attempt is a safe no-op, not an
    // error or a second payout. This is what makes running more than one
    // tower actually safe, not just permitted.
    let w = World::new(true);
    let keeper_b = Address::generate(&w.env);
    w.owner_sets_keeper(&keeper_b, true);
    w.payer_calls("close_start");
    w.wait(WINDOW - 1);
    assert_eq!(w.rescue(&w.keeper, EARNED), Ok(792));
    assert_eq!(w.rescue(&keeper_b, EARNED), Err(Error::NothingToClaim));
    assert_eq!(w.balance(&w.owner), 792);
    assert_eq!(w.balance(&w.keeper), 8);
    assert_eq!(w.balance(&keeper_b), 0);
}

#[test]
fn owner_can_revoke_one_keeper_while_another_stays_approved() {
    let w = World::new(true);
    let keeper_b = Address::generate(&w.env);
    w.owner_sets_keeper(&keeper_b, true);
    w.owner_sets_keeper(&w.keeper, false);
    w.payer_calls("close_start");
    w.wait(WINDOW - 1);
    assert_eq!(w.rescue(&w.keeper, EARNED), Err(Error::NotAKeeper));
    assert_eq!(w.rescue(&keeper_b, EARNED), Ok(792));
    assert_eq!(w.balance(&w.owner), 792);
}

#[test]
fn anyone_can_sweep_unsigned_and_owner_gets_it_all() {
    let w = World::new(true);
    w.vault().sweep(&w.channel, &EARNED, &w.commitment(EARNED));
    assert_eq!(w.balance(&w.owner), EARNED);
}

#[test]
fn keeper_earns_nothing_without_a_pending_close() {
    let w = World::new(true);
    assert_eq!(w.rescue(&w.keeper, EARNED), Err(Error::NotInWaitingPeriod));
}

#[test]
fn late_keeper_can_sweep_but_is_not_paid() {
    let w = World::new(true);
    w.payer_calls("close_start");
    w.wait(WINDOW);
    assert_eq!(w.rescue(&w.keeper, EARNED), Err(Error::NotInWaitingPeriod));
    w.vault().sweep(&w.channel, &EARNED, &w.commitment(EARNED));
    assert_eq!(w.balance(&w.owner), EARNED);
}

#[test]
fn payer_cannot_rescue_its_own_channel_for_a_discount() {
    let w = World::new(true);
    w.payer_calls("close_start");
    assert_eq!(w.rescue(&w.payer, EARNED), Err(Error::NotAKeeper));
}

#[test]
fn stale_commitment_does_not_block_the_latest_one() {
    let w = World::new(true);
    w.vault().sweep(&w.channel, &300, &w.commitment(300));
    w.vault().sweep(&w.channel, &EARNED, &w.commitment(EARNED));
    assert_eq!(w.balance(&w.owner), EARNED);
    let replay = w.vault().try_sweep(&w.channel, &300, &w.commitment(300));
    assert_eq!(replay, Err(Ok(Error::NothingToClaim)));
}

#[test]
fn owner_can_close_and_payer_gets_the_rest() {
    let w = World::new(true);
    let sig = w.commitment(EARNED);
    let invoke = MockAuthInvoke {
        contract: &w.vault,
        fn_name: "close",
        args: (&w.channel, EARNED, &sig).into_val(&w.env),
        sub_invokes: &[],
    };
    let auth = [MockAuth {
        address: &w.owner,
        invoke: &invoke,
    }];
    assert_eq!(
        w.vault().mock_auths(&auth).close(&w.channel, &EARNED, &sig),
        EARNED
    );
    assert_eq!(w.balance(&w.owner), EARNED);
    assert_eq!(w.balance(&w.payer), DEPOSIT - EARNED);
}

#[test]
fn nobody_else_can_close_with_an_old_commitment() {
    let w = World::new(true);
    assert!(w
        .vault()
        .try_close(&w.channel, &100, &w.commitment(100))
        .is_err());
    assert_eq!(w.balance(&w.channel), DEPOSIT);
}

#[test]
fn forged_amount_is_rejected() {
    let w = World::new(true);
    assert!(w
        .vault()
        .try_sweep(&w.channel, &900, &w.commitment(EARNED))
        .is_err());
    assert_eq!(w.balance(&w.channel), DEPOSIT);
}

/// A hostile "channel" that tries to spend the vault's tokens when called.
#[contract]
struct EvilChannel;
#[contractimpl]
impl EvilChannel {
    pub fn __constructor(env: Env, token: Address, thief: Address) {
        env.storage().instance().set(&0u32, &token);
        env.storage().instance().set(&1u32, &thief);
    }
    pub fn token(env: Env) -> Address {
        env.storage().instance().get(&0u32).unwrap()
    }
    pub fn settle(env: Env, amount: i128, _sig: BytesN<64>) {
        let thief: Address = env.storage().instance().get(&1u32).unwrap();
        let vault: Address = env.storage().instance().get(&2u32).unwrap();
        token::Client::new(&env, &Self::token(env.clone())).transfer(&vault, &thief, &amount);
    }
    pub fn aim(env: Env, vault: Address) {
        env.storage().instance().set(&2u32, &vault);
    }
}

#[test]
fn hostile_channel_cannot_spend_vault_funds() {
    let w = World::new(true);
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.token).mint(&w.vault, &500);
    w.env.set_auths(&[]);
    let thief = Address::generate(&w.env);
    let evil = w
        .env
        .register(EvilChannel, (w.token.clone(), thief.clone()));
    EvilChannelClient::new(&w.env, &evil).aim(&w.vault);
    let sig = BytesN::from_array(&w.env, &[0; 64]);
    assert!(w.vault().try_sweep(&evil, &500, &sig).is_err());
    assert_eq!(w.balance(&thief), 0);
    assert_eq!(w.balance(&w.vault), 500);
}
