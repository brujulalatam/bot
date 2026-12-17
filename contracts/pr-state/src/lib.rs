//! Lyzard's on-chain record of pull request state.
//!
//! Lyzard keeps the full state of a pull request (findings, suggested fixes, CI analysis) in its
//! dashboard comment on GitHub. This contract stores, per pull request, the SHA-256 digest of the
//! latest state the bot wrote, plus a sequence number, the reviewed commit and the verdict. Lyzard
//! only trusts a state whose digest matches the record here, so an edited comment, an older state
//! pasted back (replay) or a state copied from another pull request is discarded.
//!
//! Only the writer account (the bot) can record. The admin can rotate the writer and upgrade the
//! contract. Keys are opaque 32-byte values (an HMAC of the repository and the pull request
//! number), so the ledger does not reveal which repositories use Lyzard, and no code or review text
//! is stored on chain.
#![no_std]

#[cfg(test)]
mod test;

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    BytesN, Env,
};

const DAY_IN_LEDGERS: u32 = 17_280;
const INSTANCE_TTL: u32 = 30 * DAY_IN_LEDGERS;
const INSTANCE_TTL_THRESHOLD: u32 = INSTANCE_TTL - DAY_IN_LEDGERS;
/// Pull requests rarely stay open this long, and every write pushes the expiry back again.
pub const RECORD_TTL: u32 = 120 * DAY_IN_LEDGERS;
const RECORD_TTL_THRESHOLD: u32 = RECORD_TTL - 7 * DAY_IN_LEDGERS;
/// 0 = none, 1 = approve, 2 = comment, 3 = request changes.
const MAX_VERDICT: u32 = 3;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PrStateError {
    /// `verdict` is not 0 (none), 1 (approve), 2 (comment) or 3 (request changes).
    InvalidVerdict = 1,
    /// There is no record under this key.
    NotFound = 2,
}

/// The latest state Lyzard wrote for one pull request.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PrRecord {
    /// 1 for the first state of a pull request, then +1 on every write.
    pub seq: u64,
    /// SHA-256 of the state token stored in the dashboard comment.
    pub digest: BytesN<32>,
    /// Head commit of the pull request when the state was written.
    pub head: BytesN<20>,
    pub verdict: u32,
    pub open_findings: u32,
    /// Ledger sequence and close time of the write.
    pub ledger: u32,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Writer,
    Record(BytesN<32>),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StateRecorded {
    #[topic]
    pub key: BytesN<32>,
    pub seq: u64,
    pub digest: BytesN<32>,
    pub head: BytesN<20>,
    pub verdict: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WriterChanged {
    pub writer: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminChanged {
    pub admin: Address,
}

#[contract]
pub struct PrStateLedger;

#[contractimpl]
impl PrStateLedger {
    pub fn __constructor(env: Env, admin: Address, writer: Address) {
        let storage = env.storage().instance();
        storage.set(&DataKey::Admin, &admin);
        storage.set(&DataKey::Writer, &writer);
        bump_instance(&env);
    }

    /// Records a new state for `key` and returns its sequence number. Only the writer may call it.
    pub fn record(
        env: Env,
        key: BytesN<32>,
        digest: BytesN<32>,
        head: BytesN<20>,
        verdict: u32,
        open_findings: u32,
    ) -> u64 {
        read_writer(&env).require_auth();
        if verdict > MAX_VERDICT {
            panic_with_error!(&env, PrStateError::InvalidVerdict);
        }
        let storage = env.storage().persistent();
        let entry = DataKey::Record(key.clone());
        let seq = storage
            .get::<_, PrRecord>(&entry)
            .map_or(1, |previous| previous.seq + 1);
        let record = PrRecord {
            seq,
            digest: digest.clone(),
            head: head.clone(),
            verdict,
            open_findings,
            ledger: env.ledger().sequence(),
            timestamp: env.ledger().timestamp(),
        };
        storage.set(&entry, &record);
        storage.extend_ttl(&entry, RECORD_TTL_THRESHOLD, RECORD_TTL);
        bump_instance(&env);
        StateRecorded {
            key,
            seq,
            digest,
            head,
            verdict,
        }
        .publish(&env);
        seq
    }

    pub fn get(env: Env, key: BytesN<32>) -> Option<PrRecord> {
        env.storage().persistent().get(&DataKey::Record(key))
    }

    /// Pushes a record's expiry back. Anyone may pay for it.
    pub fn extend(env: Env, key: BytesN<32>) {
        let storage = env.storage().persistent();
        let entry = DataKey::Record(key);
        if !storage.has(&entry) {
            panic_with_error!(&env, PrStateError::NotFound);
        }
        storage.extend_ttl(&entry, RECORD_TTL_THRESHOLD, RECORD_TTL);
    }

    pub fn admin(env: Env) -> Address {
        read_admin(&env)
    }

    pub fn writer(env: Env) -> Address {
        read_writer(&env)
    }

    /// Replaces the bot account, e.g. after its secret key leaked.
    pub fn set_writer(env: Env, writer: Address) {
        read_admin(&env).require_auth();
        env.storage().instance().set(&DataKey::Writer, &writer);
        bump_instance(&env);
        WriterChanged { writer }.publish(&env);
    }

    /// Both the current and the new admin sign, so a mistyped address cannot lock the contract.
    pub fn set_admin(env: Env, admin: Address) {
        read_admin(&env).require_auth();
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        bump_instance(&env);
        AdminChanged { admin }.publish(&env);
    }

    pub fn upgrade(env: Env, wasm_hash: BytesN<32>) {
        read_admin(&env).require_auth();
        env.deployer().update_current_contract_wasm(wasm_hash);
    }
}

fn read_admin(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Admin).unwrap()
}

fn read_writer(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Writer).unwrap()
}

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL);
}
