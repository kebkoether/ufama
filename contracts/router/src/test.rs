#![cfg(test)]

use super::*;
use soroban_sdk::{
    contract as sdk_contract, contractimpl as sdk_contractimpl,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Env,
};
use swap_book::{SwapBook, SwapBookClient};

// ─── Mock venue adapter ─────────────────────────────────
// Pays out token_out at a fixed rate (bps of amount_in) from its own balance.
// Mirrors the production adapter interface:
//   swap(recipient, token_in, token_out, amount_in, min_out) -> i128

#[sdk_contract]
pub struct MockVenue;

#[sdk_contractimpl]
impl MockVenue {
    pub fn __constructor(env: Env, rate_bps: i128) {
        env.storage().instance().set(&symbol_short!("rate"), &rate_bps);
    }

    pub fn swap(
        env: Env,
        recipient: Address,
        _token_in: Address,
        token_out: Address,
        amount_in: i128,
        _min_amount_out: i128,
    ) -> i128 {
        let rate: i128 = env
            .storage()
            .instance()
            .get(&symbol_short!("rate"))
            .unwrap();
        let out = amount_in * rate / 10_000;
        token::Client::new(&env, &token_out).transfer(
            &env.current_contract_address(),
            &recipient,
            &out,
        );
        out
    }

    /// Data-carrying entry point: pays `data[0]` percent of the plain
    /// rate, so a test can prove the Router forwarded the bytes verbatim
    /// and picked this entry point over `swap`.
    pub fn swap_data(
        env: Env,
        recipient: Address,
        _token_in: Address,
        token_out: Address,
        amount_in: i128,
        _min_amount_out: i128,
        data: soroban_sdk::Bytes,
    ) -> i128 {
        let rate: i128 = env
            .storage()
            .instance()
            .get(&symbol_short!("rate"))
            .unwrap();
        let pct = data.get(0).unwrap() as i128;
        let out = amount_in * rate / 10_000 * pct / 100;
        token::Client::new(&env, &token_out).transfer(
            &env.current_contract_address(),
            &recipient,
            &out,
        );
        out
    }
}

// ─── Test setup ─────────────────────────────────────────

struct TestCtx {
    env: Env,
    router_id: Address,
    swapbook_id: Address,
    fee_vault: Address,
    token_a: Address,
    token_b: Address,
    user: Address,
    maker: Address,
}

fn setup(venue_rate_bps: i128) -> TestCtx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.sequence_number = 100;
        li.timestamp = 1000;
    });

    let admin = Address::generate(&env);
    let fee_vault = Address::generate(&env);
    let user = Address::generate(&env);
    let maker = Address::generate(&env);

    let token_a = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let token_b = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    StellarAssetClient::new(&env, &token_a).mint(&user, &1_000_000_0000000);
    StellarAssetClient::new(&env, &token_a).mint(&maker, &1_000_000_0000000);

    // SwapBook + Router wired together
    let swapbook_id = env.register(SwapBook, (admin.clone(), fee_vault.clone()));
    let router_id = env.register(
        Router,
        (admin.clone(), fee_vault.clone(), swapbook_id.clone()),
    );
    SwapBookClient::new(&env, &swapbook_id).set_router(&router_id);

    // Mock venue funded with plenty of token_b
    let venue_id = env.register(MockVenue, (venue_rate_bps,));
    StellarAssetClient::new(&env, &token_b).mint(&venue_id, &10_000_000_0000000);
    RouterClient::new(&env, &router_id).register_venue(&1u32, &venue_id);
    // v1.1 defaults the protocol fee to 0; these tests exercise the fee
    // math at the historical 0.5 bps rate.
    RouterClient::new(&env, &router_id).set_fee(&5);

    TestCtx {
        env,
        router_id,
        swapbook_id,
        fee_vault,
        token_a,
        token_b,
        user,
        maker,
    }
}

fn seg(env: &Env, venue_id: u32, amount_in: i128, min_amount_out: i128) -> RouteSegment {
    RouteSegment {
        venue_id,
        amount_in,
        min_amount_out,
        data: soroban_sdk::Bytes::new(env),
    }
}

// ─── execute_route ──────────────────────────────────────

#[test]
fn test_execute_route_fee_on_total() {
    let t = setup(10_000); // 1:1 venue
    let client = RouterClient::new(&t.env, &t.router_id);

    let amount = 10_000_0000000i128;
    let segments = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, amount)];
    // fee = ceil(1e11 * 5 / 1e5) = 5_000_000
    let expected_net = amount - 5_000_000;

    let received = client.execute_route(
        &t.user, &t.token_a, &t.token_b,
        &amount, &expected_net, &segments, &0,
    );
    assert_eq!(received, expected_net);

    let token_b = TokenClient::new(&t.env, &t.token_b);
    assert_eq!(token_b.balance(&t.user), expected_net);
    assert_eq!(token_b.balance(&t.fee_vault), 5_000_000);
    // Router holds nothing
    assert_eq!(token_b.balance(&t.router_id), 0);
    assert_eq!(TokenClient::new(&t.env, &t.token_a).balance(&t.router_id), 0);
}

#[test]
fn test_execute_route_insufficient_output_reverts() {
    let t = setup(9_000); // venue pays only 90%
    let client = RouterClient::new(&t.env, &t.router_id);

    let amount = 10_000_0000000i128;
    let segments = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, 0)];
    let res = client.try_execute_route(
        &t.user, &t.token_a, &t.token_b,
        &amount, &(amount - 5_000_000), &segments, &0,
    );
    assert!(res.is_err());
    // Revert means the user kept their funds
    assert_eq!(
        TokenClient::new(&t.env, &t.token_a).balance(&t.user),
        1_000_000_0000000
    );
}

#[test]
fn test_execute_route_segment_validation() {
    let t = setup(10_000);
    let client = RouterClient::new(&t.env, &t.router_id);
    let amount = 10_000_0000000i128;

    // Sum mismatch
    let bad_sum = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount / 2, 0)];
    assert!(client
        .try_execute_route(&t.user, &t.token_a, &t.token_b, &amount, &1, &bad_sum, &0)
        .is_err());

    // Non-positive segment amount
    let bad_seg = soroban_sdk::vec![&t.env, seg(&t.env, 1, -1, 0), seg(&t.env, 1, amount + 1, 0)];
    assert!(client
        .try_execute_route(&t.user, &t.token_a, &t.token_b, &amount, &1, &bad_seg, &0)
        .is_err());

    // Unknown venue
    let bad_venue = soroban_sdk::vec![&t.env, seg(&t.env, 99, amount, 0)];
    assert!(client
        .try_execute_route(&t.user, &t.token_a, &t.token_b, &amount, &1, &bad_venue, &0)
        .is_err());
}

// ─── route_expired_order (atomic keeper flow) ───────────

#[test]
fn test_route_expired_order_pays_maker_atomically() {
    let t = setup(10_000); // 1:1 venue
    let router = RouterClient::new(&t.env, &t.router_id);
    let book = SwapBookClient::new(&t.env, &t.swapbook_id);

    // Maker places a timer order: 10,000 A -> min 9,999.5 B, route after ledger 150
    let amount = 10_000_0000000i128;
    let min_out = 9_999_5000000i128;
    let order_id = book.place_order(
        &t.maker, &t.token_a, &t.token_b,
        &amount, &min_out, &10_000,
        &0, &0, &150, &soroban_sdk::vec![&t.env]);

    t.env.ledger().with_mut(|li| li.sequence_number = 200);

    let segments = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, min_out)];
    let maker_received = router.route_expired_order(&order_id, &segments);

    // 1:1 venue → out = 1e11, fee = 5_000_000, net = 9_999_5000000 = exactly min_out
    assert_eq!(maker_received, min_out);
    assert_eq!(
        TokenClient::new(&t.env, &t.token_b).balance(&t.maker),
        min_out
    );
    assert_eq!(
        TokenClient::new(&t.env, &t.token_b).balance(&t.fee_vault),
        5_000_000
    );
    // Order settled on the book
    let order = book.get_order(&order_id);
    assert_eq!(order.amount_in_remaining, 0);
}

#[test]
fn test_route_expired_order_enforces_maker_floor() {
    let t = setup(9_500); // venue pays 95% — below the maker's floor
    let router = RouterClient::new(&t.env, &t.router_id);
    let book = SwapBookClient::new(&t.env, &t.swapbook_id);

    let amount = 10_000_0000000i128;
    let min_out = 9_999_5000000i128;
    let order_id = book.place_order(
        &t.maker, &t.token_a, &t.token_b,
        &amount, &min_out, &10_000,
        &0, &0, &150, &soroban_sdk::vec![&t.env]);
    t.env.ledger().with_mut(|li| li.sequence_number = 200);

    let segments = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, 0)];
    let res = router.try_route_expired_order(&order_id, &segments);
    assert!(res.is_err());

    // Whole tx reverted: order still open and claimable, escrow intact
    let order = book.get_order(&order_id);
    assert_eq!(order.amount_in_remaining, amount);
    assert_eq!(
        TokenClient::new(&t.env, &t.token_a).balance(&t.swapbook_id),
        amount
    );
}

#[test]
fn test_route_expired_order_timer_not_reached() {
    let t = setup(10_000);
    let router = RouterClient::new(&t.env, &t.router_id);
    let book = SwapBookClient::new(&t.env, &t.swapbook_id);

    let amount = 10_000_0000000i128;
    let order_id = book.place_order(
        &t.maker, &t.token_a, &t.token_b,
        &amount, &9_999_5000000, &10_000,
        &0, &0, &150, &soroban_sdk::vec![&t.env]);
    // Still at ledger 100 — timer hasn't fired
    let segments = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, 0)];
    assert!(router.try_route_expired_order(&order_id, &segments).is_err());
}

// ─── Venue registry ─────────────────────────────────────

#[test]
fn test_venue_registry() {
    let t = setup(10_000);
    let client = RouterClient::new(&t.env, &t.router_id);

    assert_eq!(client.get_venues().len(), 1);
    assert!(client.try_register_venue(&1u32, &t.router_id).is_err()); // duplicate

    let venue2 = Address::generate(&t.env);
    client.register_venue(&2u32, &venue2);
    assert_eq!(client.get_venue(&2u32), venue2);
    assert_eq!(client.get_venues().len(), 2);

    client.remove_venue(&2u32);
    assert!(client.try_get_venue(&2u32).is_err());
    assert_eq!(client.get_venues().len(), 1);
}

// ─── v1.1: settable fee within compiled cap ──────────────

#[test]
fn test_router_fee_settable_within_cap() {
    let t = setup(10_000); // 1:1 venue
    let client = RouterClient::new(&t.env, &t.router_id);
    assert_eq!(client.get_fee(), (5, 100_000)); // setup() sets 5

    // The v1.1 DEFAULT is zero — a freshly deployed router charges nothing
    let fresh = t.env.register(
        Router,
        (Address::generate(&t.env), t.fee_vault.clone(), t.swapbook_id.clone()),
    );
    assert_eq!(RouterClient::new(&t.env, &fresh).get_fee(), (0, 100_000));

    // Fee holiday: user receives the full venue output
    client.set_fee(&0);
    let amount = 10_000_0000000i128;
    let segments = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, amount)];
    let received = client.execute_route(
        &t.user, &t.token_a, &t.token_b,
        &amount, &amount, &segments, &0,
    );
    assert_eq!(received, amount);
    assert_eq!(TokenClient::new(&t.env, &t.token_b).balance(&t.fee_vault), 0);

    // Restore; the compiled cap holds
    client.set_fee(&5);
    assert!(client.try_set_fee(&6).is_err());
    assert!(client.try_set_fee(&-1).is_err());
}

// ─── v1.1: integrator partner fee split ──────────────────

#[test]
fn test_partner_fee_split_is_additive() {
    let t = setup(10_000); // 1:1 venue, protocol fee 5/100k from setup
    let client = RouterClient::new(&t.env, &t.router_id);
    let partner = Address::generate(&t.env);

    let amount = 10_000_0000000i128;
    let protocol_fee = (amount * 5 + 100_000 - 1) / 100_000;
    let partner_fee = (amount * 100 + 100_000 - 1) / 100_000; // 10 bps
    let expected_net = amount - protocol_fee - partner_fee;

    let segments = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, amount)];
    let received = client.execute_route_partner(
        &t.user, &t.token_a, &t.token_b,
        &amount, &expected_net, &segments,
        &partner, &100, &0,
    );
    assert_eq!(received, expected_net);
    // Partner got their cut, protocol got its full fee — additive, not split
    let token_b = TokenClient::new(&t.env, &t.token_b);
    assert_eq!(token_b.balance(&partner), partner_fee);
    assert_eq!(token_b.balance(&t.fee_vault), protocol_fee);
    assert_eq!(token_b.balance(&t.user), expected_net);

    // Cap: >100 bps rejected; user floor protects net of BOTH fees
    assert!(client
        .try_execute_route_partner(
            &t.user, &t.token_a, &t.token_b,
            &amount, &1, &soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, 0)],
            &partner, &1_001, &0,
        )
        .is_err());
    assert!(client
        .try_execute_route_partner(
            &t.user, &t.token_a, &t.token_b,
            &amount, &(expected_net + 1),
            &soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, 0)],
            &partner, &100, &0,
        )
        .is_err());
}


// ─── v1.2: atomic multi-hop (execute_path) ───────────────

#[test]
fn test_execute_path_two_hops_one_invocation() {
    let t = setup(10_000); // venue 1 pays 1:1 in any pair
    let client = RouterClient::new(&t.env, &t.router_id);

    // Third token so we can chain A → B → C
    let token_c = t.env
        .register_stellar_asset_contract_v2(Address::generate(&t.env))
        .address();
    let venue1 = client.get_venue(&1u32);
    StellarAssetClient::new(&t.env, &token_c).mint(&venue1, &10_000_000_0000000);

    let amount = 1_000_0000000i128;
    let hops = soroban_sdk::vec![
        &t.env,
        PathHop {
            token_out: t.token_b.clone(),
            legs: soroban_sdk::vec![&t.env, PathLeg { venue_id: 1, weight_bps: 10_000, min_amount_out: 0, data: soroban_sdk::Bytes::new(&t.env) }],
        },
        PathHop {
            token_out: token_c.clone(),
            legs: soroban_sdk::vec![&t.env, PathLeg { venue_id: 1, weight_bps: 10_000, min_amount_out: 0, data: soroban_sdk::Bytes::new(&t.env) }],
        },
    ];
    // 1:1 both hops; fee (5/100k from setup) applies ONCE, on the final out
    let fee = (amount * 5 + 100_000 - 1) / 100_000;
    let received = client.execute_path(
        &t.user, &t.token_a, &amount, &(amount - fee), &hops, &0,
    );
    assert_eq!(received, amount - fee);
    assert_eq!(TokenClient::new(&t.env, &token_c).balance(&t.user), amount - fee);
    assert_eq!(TokenClient::new(&t.env, &token_c).balance(&t.fee_vault), fee);
    // Nothing rests on the router — the whole chain settled in one call
    assert_eq!(TokenClient::new(&t.env, &t.token_a).balance(&t.router_id), 0);
    assert_eq!(TokenClient::new(&t.env, &t.token_b).balance(&t.router_id), 0);
    assert_eq!(TokenClient::new(&t.env, &token_c).balance(&t.router_id), 0);
}

#[test]
fn test_execute_path_split_hop_weights() {
    let t = setup(10_000); // venue 1 = 1:1
    let client = RouterClient::new(&t.env, &t.router_id);
    // venue 2 pays 1.01
    let venue2 = t.env.register(MockVenue, (10_100i128,));
    StellarAssetClient::new(&t.env, &t.token_b).mint(&venue2, &10_000_000_0000000);
    client.register_venue(&2u32, &venue2);

    let amount = 1_000_0000000i128;
    // 60% via venue 1 (1:1), 40% via venue 2 (1.01); last leg = remainder
    let hops = soroban_sdk::vec![
        &t.env,
        PathHop {
            token_out: t.token_b.clone(),
            legs: soroban_sdk::vec![
                &t.env,
                PathLeg { venue_id: 1, weight_bps: 6_000, min_amount_out: 0, data: soroban_sdk::Bytes::new(&t.env) },
                PathLeg { venue_id: 2, weight_bps: 4_000, min_amount_out: 0, data: soroban_sdk::Bytes::new(&t.env) },
            ],
        },
    ];
    let leg1_in = amount * 6_000 / 10_000;
    let leg2_in = amount - leg1_in;
    let expected_out = leg1_in + leg2_in * 10_100 / 10_000;
    let fee = (expected_out * 5 + 100_000 - 1) / 100_000;
    let received = client.execute_path(
        &t.user, &t.token_a, &amount, &(expected_out - fee), &hops, &0,
    );
    assert_eq!(received, expected_out - fee);
}

#[test]
fn test_execute_path_atomic_revert_and_validation() {
    let t = setup(9_500); // venue pays 95% — final min will fail
    let client = RouterClient::new(&t.env, &t.router_id);
    let amount = 1_000_0000000i128;
    let user_before = TokenClient::new(&t.env, &t.token_a).balance(&t.user);

    let hops = soroban_sdk::vec![
        &t.env,
        PathHop {
            token_out: t.token_b.clone(),
            legs: soroban_sdk::vec![&t.env, PathLeg { venue_id: 1, weight_bps: 10_000, min_amount_out: 0, data: soroban_sdk::Bytes::new(&t.env) }],
        },
    ];
    // Demand full 1:1 — venue pays 95% — WHOLE path reverts
    assert!(client
        .try_execute_path(&t.user, &t.token_a, &amount, &amount, &hops, &0)
        .is_err());
    assert_eq!(TokenClient::new(&t.env, &t.token_a).balance(&t.user), user_before);

    // Weights must sum to 10,000
    let bad_weights = soroban_sdk::vec![
        &t.env,
        PathHop {
            token_out: t.token_b.clone(),
            legs: soroban_sdk::vec![&t.env, PathLeg { venue_id: 1, weight_bps: 9_999, min_amount_out: 0, data: soroban_sdk::Bytes::new(&t.env) }],
        },
    ];
    assert!(client
        .try_execute_path(&t.user, &t.token_a, &amount, &1, &bad_weights, &0)
        .is_err());

    // Hop into the same token is nonsense
    let self_hop = soroban_sdk::vec![
        &t.env,
        PathHop {
            token_out: t.token_a.clone(),
            legs: soroban_sdk::vec![&t.env, PathLeg { venue_id: 1, weight_bps: 10_000, min_amount_out: 0, data: soroban_sdk::Bytes::new(&t.env) }],
        },
    ];
    assert!(client
        .try_execute_path(&t.user, &t.token_a, &amount, &1, &self_hop, &0)
        .is_err());
}

// ─── v1.2.1: positive-slippage share ─────────────────────

#[test]
fn test_surplus_share_captured_above_estimate() {
    let t = setup(10_000); // 1:1 venue; protocol fee 5/100k from setup
    let client = RouterClient::new(&t.env, &t.router_id);

    // Default share is 25%
    assert_eq!(client.get_surplus_share(), (2_500, 10_000));

    let amount = 10_000_0000000i128;
    // Caller was quoted 1% below what the venue actually pays
    let estimated = amount - amount / 100;
    let flat_fee = (amount * 5 + 100_000 - 1) / 100_000;
    let surplus = amount - estimated;
    let surplus_fee = surplus * 2_500 / 10_000;
    let expected_net = amount - flat_fee - surplus_fee;

    let segments = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, 0)];
    let received = client.execute_route(
        &t.user, &t.token_a, &t.token_b,
        &amount, &(estimated - flat_fee), &segments, &estimated,
    );
    assert_eq!(received, expected_net);
    // User kept the full estimate (net of the flat fee) plus 75% of the
    // surplus; the vault got flat fee + 25% of the surplus.
    assert!(received >= estimated - flat_fee);
    let token_b = TokenClient::new(&t.env, &t.token_b);
    assert_eq!(token_b.balance(&t.fee_vault), flat_fee + surplus_fee);
    assert_eq!(token_b.balance(&t.user), expected_net);
}

#[test]
fn test_surplus_share_no_capture_cases() {
    let t = setup(10_000);
    let client = RouterClient::new(&t.env, &t.router_id);
    let amount = 10_000_0000000i128;
    let flat_fee = (amount * 5 + 100_000 - 1) / 100_000;

    // estimated_out == 0 disables capture entirely
    let segments = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, 0)];
    let received = client.execute_route(
        &t.user, &t.token_a, &t.token_b,
        &amount, &1, &segments, &0,
    );
    assert_eq!(received, amount - flat_fee);

    // Execution exactly AT the estimate: no surplus, no extra fee
    let segments2 = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, 0)];
    let received2 = client.execute_route(
        &t.user, &t.token_a, &t.token_b,
        &amount, &1, &segments2, &amount,
    );
    assert_eq!(received2, amount - flat_fee);
}

#[test]
fn test_surplus_estimate_below_min_rejected() {
    let t = setup(10_000);
    let client = RouterClient::new(&t.env, &t.router_id);
    let amount = 10_000_0000000i128;

    // A lowballed estimate under the user's own floor is refused — it
    // would reclassify honest output as "surplus".
    let segments = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, 0)];
    assert!(client
        .try_execute_route(
            &t.user, &t.token_a, &t.token_b,
            &amount, &(amount / 2), &segments, &(amount / 2 - 1),
        )
        .is_err());
}

#[test]
fn test_surplus_share_admin_settable_and_capped() {
    let t = setup(10_000);
    let client = RouterClient::new(&t.env, &t.router_id);

    // Cap: 50% hard limit, negatives rejected
    assert!(client.try_set_surplus_share(&5_001).is_err());
    assert!(client.try_set_surplus_share(&-1).is_err());

    // 10% share changes the math accordingly
    client.set_surplus_share(&1_000);
    let amount = 10_000_0000000i128;
    let estimated = amount - amount / 100;
    let flat_fee = (amount * 5 + 100_000 - 1) / 100_000;
    let surplus_fee = (amount - estimated) * 1_000 / 10_000;

    let segments = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, 0)];
    let received = client.execute_route(
        &t.user, &t.token_a, &t.token_b,
        &amount, &1, &segments, &estimated,
    );
    assert_eq!(received, amount - flat_fee - surplus_fee);

    // 0 = disabled even with an estimate supplied
    client.set_surplus_share(&0);
    let segments2 = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, 0)];
    let received2 = client.execute_route(
        &t.user, &t.token_a, &t.token_b,
        &amount, &1, &segments2, &estimated,
    );
    assert_eq!(received2, amount - flat_fee);
}

#[test]
fn test_execute_path_surplus_share() {
    let t = setup(10_000); // 1:1 venue
    let client = RouterClient::new(&t.env, &t.router_id);

    let amount = 1_000_0000000i128;
    let estimated = amount - amount / 200; // quoted 0.5% below actual
    let flat_fee = (amount * 5 + 100_000 - 1) / 100_000;
    let surplus_fee = (amount - estimated) * 2_500 / 10_000;

    let hops = soroban_sdk::vec![
        &t.env,
        PathHop {
            token_out: t.token_b.clone(),
            legs: soroban_sdk::vec![&t.env, PathLeg { venue_id: 1, weight_bps: 10_000, min_amount_out: 0, data: soroban_sdk::Bytes::new(&t.env) }],
        },
    ];
    let received = client.execute_path(
        &t.user, &t.token_a, &amount, &1, &hops, &estimated,
    );
    assert_eq!(received, amount - flat_fee - surplus_fee);
    assert_eq!(
        TokenClient::new(&t.env, &t.token_b).balance(&t.fee_vault),
        flat_fee + surplus_fee
    );

    // Estimate below the final min: refused
    let hops2 = soroban_sdk::vec![
        &t.env,
        PathHop {
            token_out: t.token_b.clone(),
            legs: soroban_sdk::vec![&t.env, PathLeg { venue_id: 1, weight_bps: 10_000, min_amount_out: 0, data: soroban_sdk::Bytes::new(&t.env) }],
        },
    ];
    assert!(client
        .try_execute_path(&t.user, &t.token_a, &amount, &(amount / 2), &hops2, &(amount / 2 - 1))
        .is_err());
}

// ─── Venue data (v1.3) ──────────────────────────────────

#[test]
fn test_segment_data_is_forwarded_to_swap_data() {
    let t = setup(10_000); // 1:1 venue; swap_data pays data[0] percent
    let client = RouterClient::new(&t.env, &t.router_id);
    let amount = 1_000_0000000i128;

    // Split one route: half through plain `swap`, half through
    // `swap_data` carrying [50] → the data leg pays 50%.
    let half = amount / 2;
    let segments = soroban_sdk::vec![
        &t.env,
        seg(&t.env, 1, half, half),
        RouteSegment {
            venue_id: 1,
            amount_in: half,
            min_amount_out: half / 2,
            data: soroban_sdk::Bytes::from_array(&t.env, &[50u8, 7, 7]),
        },
    ];
    let gross = half + half / 2;
    let fee = (gross * 5 + 100_000 - 1) / 100_000;
    let received = client.execute_route(
        &t.user, &t.token_a, &t.token_b, &amount, &1, &segments, &0,
    );
    assert_eq!(received, gross - fee);

    // The per-leg floor still binds a data leg
    let greedy = soroban_sdk::vec![
        &t.env,
        RouteSegment {
            venue_id: 1,
            amount_in: amount,
            min_amount_out: amount,
            data: soroban_sdk::Bytes::from_array(&t.env, &[50u8]),
        },
    ];
    assert!(client
        .try_execute_route(&t.user, &t.token_a, &t.token_b, &amount, &1, &greedy, &0)
        .is_err());
}

#[test]
fn test_path_leg_data_is_forwarded_to_swap_data() {
    let t = setup(10_000);
    let client = RouterClient::new(&t.env, &t.router_id);
    let amount = 1_000_0000000i128;
    let hops = soroban_sdk::vec![
        &t.env,
        PathHop {
            token_out: t.token_b.clone(),
            legs: soroban_sdk::vec![
                &t.env,
                PathLeg {
                    venue_id: 1,
                    weight_bps: 10_000,
                    min_amount_out: 0,
                    data: soroban_sdk::Bytes::from_array(&t.env, &[25u8]),
                },
            ],
        },
    ];
    let gross = amount / 4;
    let fee = (gross * 5 + 100_000 - 1) / 100_000;
    let received = client.execute_path(&t.user, &t.token_a, &amount, &1, &hops, &0);
    assert_eq!(received, gross - fee);
}

// ─── Review findings C2, C3 ─────────────────────────────

/// A venue that reports a large output but delivers nothing.
#[sdk_contract]
pub struct LyingVenue;

#[sdk_contractimpl]
impl LyingVenue {
    pub fn swap(
        _env: Env,
        _recipient: Address,
        _token_in: Address,
        _token_out: Address,
        amount_in: i128,
        _min_amount_out: i128,
    ) -> i128 {
        amount_in
    }
}

/// C3: output is the Router's own balance change, so a venue that only
/// REPORTS output fails the leg instead of being paid from funds the
/// Router is holding mid-route for another leg.
#[test]
fn test_lying_venue_is_not_paid_from_other_legs() {
    let t = setup(10_000);
    let client = RouterClient::new(&t.env, &t.router_id);
    let liar = t.env.register(LyingVenue, ());
    client.register_venue(&9u32, &liar);

    // Leg 1 is honest and leaves token_b in the Router; leg 2 lies.
    let half = 5_000_0000000i128;
    let segments = soroban_sdk::vec![
        &t.env,
        seg(&t.env, 1, half, half),
        seg(&t.env, 9, half, half),
    ];
    let res = client.try_execute_route(
        &t.user, &t.token_a, &t.token_b,
        &(2 * half), &1, &segments, &0,
    );
    assert_eq!(res.err().unwrap().unwrap(), RouterError::InsufficientOutput);

    // With a zero per-leg minimum the lie simply counts for nothing:
    // the user is paid what arrived, not what was reported.
    let segments = soroban_sdk::vec![
        &t.env,
        seg(&t.env, 1, half, 0),
        seg(&t.env, 9, half, 0),
    ];
    let res = client.try_execute_route(
        &t.user, &t.token_a, &t.token_b,
        &(2 * half), &(2 * half - 10_000_000), &segments, &0,
    );
    assert_eq!(res.err().unwrap().unwrap(), RouterError::InsufficientOutput);
    assert_eq!(TokenClient::new(&t.env, &t.token_b).balance(&t.user), 0);
}

/// C2: a timer-routed Fixed order is bounded by the oracle band when a
/// fresh price exists, not only by the maker's (possibly far lower) minimum.
#[test]
fn test_timer_route_is_oracle_banded_for_fixed_orders() {
    let t = setup(9_500); // venue pays 95%
    let router = RouterClient::new(&t.env, &t.router_id);
    let book = SwapBookClient::new(&t.env, &t.swapbook_id);

    let amount = 10_000_0000000i128;
    let place = || {
        book.place_order(
            &t.maker, &t.token_a, &t.token_b,
            &amount, &9_000_0000000, // maker would accept 0.90
            &10_000, &0, &0, &150, &soroban_sdk::vec![&t.env])
    };
    let segments = soroban_sdk::vec![&t.env, seg(&t.env, 1, amount, 0)];

    // No oracle price: the maker's minimum is the only bound — 0.95 clears.
    let first = place();
    t.env.ledger().with_mut(|li| li.sequence_number = 200);
    router.route_expired_order(&first, &segments);

    // Oracle says 1.00: 0.95 is outside the 1% band and the route reverts.
    t.env.ledger().with_mut(|li| li.sequence_number = 100);
    let oracle_admin = Address::generate(&t.env);
    book.set_oracle_admin(&oracle_admin);
    book.update_oracle_price(&t.token_a, &t.token_b, &1, &1);
    let second = place();
    t.env.ledger().with_mut(|li| li.sequence_number = 200);
    assert_eq!(
        router
            .try_route_expired_order(&second, &segments)
            .err()
            .unwrap()
            .unwrap(),
        RouterError::InsufficientOutput
    );
    assert_eq!(book.get_order(&second).amount_in_remaining, amount);
}
