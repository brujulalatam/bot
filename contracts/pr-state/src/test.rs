extern crate std;

use soroban_sdk::{
    testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    Address, BytesN, Env, Error, IntoVal, InvokeError,
};

use crate::{PrRecord, PrStateError, PrStateLedger, PrStateLedgerClient, RECORD_TTL};

type TryResult<T, C> = Result<Result<T, C>, Result<Error, InvokeError>>;

fn contract_error<T, C>(error: PrStateError) -> TryResult<T, C> {
    Err(Ok(Error::from_contract_error(error as u32)))
}

struct Setup<'a> {
    env: Env,
    admin: Address,
    writer: Address,
    ledger: PrStateLedgerClient<'a>,
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    let admin = Address::generate(&env);
    let writer = Address::generate(&env);
    let id = env.register(PrStateLedger, (&admin, &writer));
    let ledger = PrStateLedgerClient::new(&env, &id);
    Setup {
        env,
        admin,
        writer,
        ledger,
    }
}

fn bytes32(env: &Env, fill: u8) -> BytesN<32> {
    BytesN::from_array(env, &[fill; 32])
}

fn sha(env: &Env, fill: u8) -> BytesN<20> {
    BytesN::from_array(env, &[fill; 20])
}

#[test]
fn records_increment_the_sequence_and_keep_the_latest_state() {
    let s = setup();
    s.env.mock_all_auths();
    s.env.ledger().with_mut(|info| {
        info.sequence_number = 1_000;
        info.timestamp = 1_800_000_000;
    });
    let key = bytes32(&s.env, 1);

    assert_eq!(s.ledger.get(&key), None);
    assert_eq!(
        s.ledger
            .record(&key, &bytes32(&s.env, 2), &sha(&s.env, 3), &0, &0),
        1
    );
    assert_eq!(s.env.auths()[0].0, s.writer);
    assert_eq!(
        s.ledger
            .record(&key, &bytes32(&s.env, 4), &sha(&s.env, 5), &3, &2),
        2
    );

    assert_eq!(
        s.ledger.get(&key),
        Some(PrRecord {
            seq: 2,
            digest: bytes32(&s.env, 4),
            head: sha(&s.env, 5),
            verdict: 3,
            open_findings: 2,
            ledger: 1_000,
            timestamp: 1_800_000_000,
        })
    );
}

#[test]
fn keys_are_independent() {
    let s = setup();
    s.env.mock_all_auths();
    let first = bytes32(&s.env, 1);
    let second = bytes32(&s.env, 9);
    s.ledger
        .record(&first, &bytes32(&s.env, 2), &sha(&s.env, 3), &1, &0);
    s.ledger
        .record(&first, &bytes32(&s.env, 2), &sha(&s.env, 3), &1, &0);
    assert_eq!(
        s.ledger
            .record(&second, &bytes32(&s.env, 2), &sha(&s.env, 3), &1, &0),
        1
    );
}

#[test]
fn only_the_writer_can_record() {
    let s = setup();
    let key = bytes32(&s.env, 1);
    let digest = bytes32(&s.env, 2);
    let head = sha(&s.env, 3);
    let intruder = Address::generate(&s.env);

    let result = s
        .ledger
        .mock_auths(&[MockAuth {
            address: &intruder,
            invoke: &MockAuthInvoke {
                contract: &s.ledger.address,
                fn_name: "record",
                args: (&key, &digest, &head, 1_u32, 0_u32).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .try_record(&key, &digest, &head, &1, &0);
    assert!(result.is_err());
    assert_eq!(s.ledger.get(&key), None);

    // The admin is not the writer either.
    let result = s
        .ledger
        .mock_auths(&[MockAuth {
            address: &s.admin,
            invoke: &MockAuthInvoke {
                contract: &s.ledger.address,
                fn_name: "record",
                args: (&key, &digest, &head, 1_u32, 0_u32).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .try_record(&key, &digest, &head, &1, &0);
    assert!(result.is_err());

    let seq = s
        .ledger
        .mock_auths(&[MockAuth {
            address: &s.writer,
            invoke: &MockAuthInvoke {
                contract: &s.ledger.address,
                fn_name: "record",
                args: (&key, &digest, &head, 1_u32, 0_u32).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .record(&key, &digest, &head, &1, &0);
    assert_eq!(seq, 1);
}

#[test]
fn rejects_unknown_verdicts() {
    let s = setup();
    s.env.mock_all_auths();
    assert_eq!(
        s.ledger.try_record(
            &bytes32(&s.env, 1),
            &bytes32(&s.env, 2),
            &sha(&s.env, 3),
            &4,
            &0
        ),
        contract_error(PrStateError::InvalidVerdict)
    );
}

#[test]
fn records_live_for_the_record_ttl() {
    let s = setup();
    s.env.mock_all_auths();
    let key = bytes32(&s.env, 1);
    s.ledger
        .record(&key, &bytes32(&s.env, 2), &sha(&s.env, 3), &1, &0);

    s.env
        .ledger()
        .with_mut(|info| info.sequence_number += RECORD_TTL - 10);
    assert_eq!(s.ledger.get(&key).map(|record| record.seq), Some(1));
    s.ledger.extend(&key);
    s.env.ledger().with_mut(|info| info.sequence_number += 20);
    assert_eq!(s.ledger.get(&key).map(|record| record.seq), Some(1));
}

#[test]
fn extend_needs_an_existing_record() {
    let s = setup();
    assert_eq!(
        s.ledger.try_extend(&bytes32(&s.env, 1)),
        contract_error(PrStateError::NotFound)
    );
}

#[test]
fn admin_rotates_the_writer() {
    let s = setup();
    s.env.mock_all_auths();
    let next = Address::generate(&s.env);
    s.ledger.set_writer(&next);
    assert_eq!(s.env.auths()[0].0, s.admin);
    assert_eq!(s.ledger.writer(), next);

    s.ledger.record(
        &bytes32(&s.env, 1),
        &bytes32(&s.env, 2),
        &sha(&s.env, 3),
        &1,
        &0,
    );
    assert_eq!(s.env.auths()[0].0, next);
}

#[test]
fn the_writer_cannot_rotate_itself() {
    let s = setup();
    let next = Address::generate(&s.env);
    let result = s
        .ledger
        .mock_auths(&[MockAuth {
            address: &s.writer,
            invoke: &MockAuthInvoke {
                contract: &s.ledger.address,
                fn_name: "set_writer",
                args: (&next,).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .try_set_writer(&next);
    assert!(result.is_err());
    assert_eq!(s.ledger.writer(), s.writer);
}

#[test]
fn set_admin_needs_both_admins() {
    let s = setup();
    s.env.mock_all_auths();
    let next = Address::generate(&s.env);
    s.ledger.set_admin(&next);
    let signers: std::vec::Vec<Address> = s.env.auths().into_iter().map(|auth| auth.0).collect();
    assert!(signers.contains(&s.admin));
    assert!(signers.contains(&next));
    assert_eq!(s.ledger.admin(), next);
}
