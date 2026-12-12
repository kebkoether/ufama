#![cfg(test)]

use super::*;
use soroban_sdk::{
    contract as sdk_contract, contractimpl as sdk_contractimpl, symbol_short,
    testutils::Address as _,
    token::{StellarAssetClient, TokenClient},
    Address, Bytes, Env, Val, Vec,
};

// ─── Mock AXIS ──────────────────────────────────────────
//
// Settles the way the real contract does: pulls the trader's input with
// `transfer_from(AXIS, trader, maker)` out of the allowance the trader
// granted, and forwards the output to the trader. Rate is flat bps;
// `dust` units of input are left unsold (AXIS leaves input worth less
// than one output unit with the trader). Fails like 709 NotFilled when
// the output would fall below `buying_amount`, and records the order
// ids it was handed so tests can check the adapter's decoding.

#[sdk_contract]
pub struct MockAxis;

#[sdk_contractimpl]
impl MockAxis {
    pub fn __constructor(env: Env, maker: Address, rate_bps: i128, dust: i128) {
        env.storage().instance().set(&symbol_short!("maker"), &maker);
        env.storage().instance().set(&symbol_short!("rate"), &rate_bps);
        env.storage().instance().set(&symbol_short!("dust"), &dust);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn swap(
        env: Env,
        direction: u32,
        trader: Address,
        selling: Address,
        selling_amount: i128,
        buying_amount: i128,
        path: Vec<TradeStep>,
        approve: Val,
    ) -> (i128, i128) {
        trader.require_auth();
        assert_eq!(direction, 1, "adapter must use TradeDirection::Sell");
        assert!(approve.is_void(), "adapter approves directly, not in-call");
        assert_eq!(path.len(), 1, "one hop per adapter call");
        assert!(buying_amount > 0);
        let step = path.get(0).unwrap();
        env.storage().instance().set(&symbol_short!("orders"), &step.orders);

        let maker: Address = env.storage().instance().get(&symbol_short!("maker")).unwrap();
        let rate: i128 = env.storage().instance().get(&symbol_short!("rate")).unwrap();
        let dust: i128 = env.storage().instance().get(&symbol_short!("dust")).unwrap();
        let sold = selling_amount - dust;
        let bought = sold * rate / 10_000;
        if bought < buying_amount {
            panic!("NotFilled");
        }
        let this = env.current_contract_address();
        // taker pays the maker straight from the trader's allowance
        TokenClient::new(&env, &selling).transfer_from(&this, &trader, &maker, &sold);
        // maker's side is delivered to AXIS, then forwarded to the trader
        TokenClient::new(&env, &step.asset).transfer(&this, &trader, &bought);
        (sold, bought)
    }

    pub fn last_orders(env: Env) -> Vec<u128> {
        env.storage().instance().get(&symbol_short!("orders")).unwrap()
    }
}

struct Ctx {
    env: Env,
    admin: Address,
    adapter: Address,
    axis: Address,
    maker: Address,
    token_a: Address,
    token_b: Address,
    recipient: Address,
}

fn setup(rate_bps: i128, dust: i128) -> Ctx {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let maker = Address::generate(&env);
    let recipient = Address::generate(&env);
    let axis = env.register(MockAxis, (maker.clone(), rate_bps, dust));
    let adapter = env.register(AxisAdapter, (admin.clone(), axis.clone()));
    let token_a = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let token_b = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    // AXIS holds the makers' side for the duration of the mock's call
    StellarAssetClient::new(&env, &token_b).mint(&axis, &1_000_000_0000000);
    Ctx { env, admin, adapter, axis, maker, token_a, token_b, recipient }
}

/// Order ids → the adapter's wire format (16-byte big-endian each).
fn ids(env: &Env, orders: &[u128]) -> Bytes {
    let mut b = Bytes::new(env);
    for o in orders {
        b.extend_from_array(&o.to_be_bytes());
    }
    b
}

/// What the Router does before calling the adapter: push the input.
fn push(c: &Ctx, amount: i128) {
    StellarAssetClient::new(&c.env, &c.token_a).mint(&c.adapter, &amount);
}

#[test]
fn swap_data_crosses_listed_orders_and_pays_recipient() {
    let c = setup(9_900, 0);
    let adapter = AxisAdapterClient::new(&c.env, &c.adapter);
    let amount = 1_000_0000000i128;
    push(&c, amount);

    // ids chosen to exercise the full u128 width and byte order
    let big: u128 = 117395927289156889790371802560882327993;
    let out = adapter.swap_data(
        &c.recipient, &c.token_a, &c.token_b, &amount, &1, &ids(&c.env, &[big, 7, u128::MAX]),
    );
    assert_eq!(out, amount * 9_900 / 10_000);

    let a = TokenClient::new(&c.env, &c.token_a);
    let b = TokenClient::new(&c.env, &c.token_b);
    assert_eq!(b.balance(&c.recipient), out);
    assert_eq!(a.balance(&c.maker), amount); // maker was paid by the taker
    // adapter keeps nothing, and no allowance is left standing
    assert_eq!(a.balance(&c.adapter), 0);
    assert_eq!(b.balance(&c.adapter), 0);
    assert_eq!(a.allowance(&c.adapter, &c.axis), 0);

    assert_eq!(
        MockAxisClient::new(&c.env, &c.axis).last_orders(),
        soroban_sdk::vec![&c.env, big, 7u128, u128::MAX]
    );
}

#[test]
fn min_amount_out_is_enforced() {
    let c = setup(9_900, 0);
    let adapter = AxisAdapterClient::new(&c.env, &c.adapter);
    let amount = 1_000_0000000i128;
    push(&c, amount);
    // venue pays 99% — demanding 100% must fail, and nothing moves
    assert!(adapter
        .try_swap_data(&c.recipient, &c.token_a, &c.token_b, &amount, &amount, &ids(&c.env, &[1]))
        .is_err());
    assert_eq!(TokenClient::new(&c.env, &c.token_a).balance(&c.adapter), amount);
    assert_eq!(TokenClient::new(&c.env, &c.token_b).balance(&c.recipient), 0);
}

#[test]
fn unsold_dust_stays_in_adapter_and_admin_can_sweep_it() {
    let c = setup(10_000, 3); // AXIS leaves 3 units of input unsold
    let adapter = AxisAdapterClient::new(&c.env, &c.adapter);
    let amount = 1_000_0000000i128;
    push(&c, amount);
    let out = adapter.swap_data(
        &c.recipient, &c.token_a, &c.token_b, &amount, &1, &ids(&c.env, &[1]),
    );
    assert_eq!(out, amount - 3);

    let a = TokenClient::new(&c.env, &c.token_a);
    assert_eq!(a.balance(&c.adapter), 3);
    let treasury = Address::generate(&c.env);
    adapter.sweep(&c.token_a, &treasury, &3);
    assert_eq!(a.balance(&treasury), 3);
    assert_eq!(a.balance(&c.adapter), 0);
    let _ = &c.admin;
}

#[test]
fn rejects_missing_or_malformed_order_data() {
    let c = setup(10_000, 0);
    let adapter = AxisAdapterClient::new(&c.env, &c.adapter);
    let amount = 100i128;
    push(&c, amount);

    // plain swap: no order list
    assert_eq!(
        adapter.try_swap(&c.recipient, &c.token_a, &c.token_b, &amount, &1),
        Err(Ok(AxisAdapterError::OrdersRequired))
    );
    // empty data
    assert_eq!(
        adapter.try_swap_data(&c.recipient, &c.token_a, &c.token_b, &amount, &1, &Bytes::new(&c.env)),
        Err(Ok(AxisAdapterError::OrdersRequired))
    );
    // not a whole number of ids
    assert_eq!(
        adapter.try_swap_data(
            &c.recipient, &c.token_a, &c.token_b, &amount, &1,
            &Bytes::from_array(&c.env, &[1u8; 17]),
        ),
        Err(Ok(AxisAdapterError::InvalidOrderData))
    );
    // more ids than AXIS can fill in one transaction
    let many: [u128; 21] = [1; 21];
    assert_eq!(
        adapter.try_swap_data(&c.recipient, &c.token_a, &c.token_b, &amount, &1, &ids(&c.env, &many)),
        Err(Ok(AxisAdapterError::InvalidOrderData))
    );
    // exactly the cap is fine
    let cap: [u128; 20] = [1; 20];
    assert!(adapter
        .try_swap_data(&c.recipient, &c.token_a, &c.token_b, &amount, &1, &ids(&c.env, &cap))
        .is_ok());
}

#[test]
fn rejects_bad_amounts_and_same_token() {
    let c = setup(10_000, 0);
    let adapter = AxisAdapterClient::new(&c.env, &c.adapter);
    let d = ids(&c.env, &[1]);
    assert_eq!(
        adapter.try_swap_data(&c.recipient, &c.token_a, &c.token_b, &0, &1, &d),
        Err(Ok(AxisAdapterError::InvalidAmount))
    );
    assert_eq!(
        adapter.try_swap_data(&c.recipient, &c.token_a, &c.token_b, &10, &-1, &d),
        Err(Ok(AxisAdapterError::InvalidAmount))
    );
    assert_eq!(
        adapter.try_swap_data(&c.recipient, &c.token_a, &c.token_a, &10, &1, &d),
        Err(Ok(AxisAdapterError::SameToken))
    );
    assert_eq!(adapter.get_axis(), c.axis);
}
