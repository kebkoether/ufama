#![cfg(test)]

use super::*;
use soroban_sdk::{
    contract as sdk_contract, contractimpl as sdk_contractimpl,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Env,
};
use swap_book::{SwapBook, SwapBookClient};

// ─── Mock venue (same interface as production adapters) ─────────────────
// Pays token_out at rate_bps of amount_in from its own balance.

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
        let rate: i128 = env.storage().instance().get(&symbol_short!("rate")).unwrap();
        let out = amount_in * rate / 10_000;
        token::Client::new(&env, &token_out).transfer(
            &env.current_contract_address(),
            &recipient,
            &out,
        );
        out
    }
}

// ─── Setup ──────────────────────────────────────────────

struct Ctx {
    env: Env,
    twap_id: Address,
    swapbook_id: Address,
    fee_vault: Address,
    token_a: Address,
    token_b: Address,
    maker: Address,
    #[allow(dead_code)]
    admin: Address,
}

const TOTAL: i128 = 1_000_0000000; // 1,000 A
const START: u32 = 100;
const END: u32 = 1100; // duration 1000 ledgers

fn setup(venue_rate_bps: i128) -> Ctx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.sequence_number = START;
        li.timestamp = 1000;
    });

    let admin = Address::generate(&env);
    let fee_vault = Address::generate(&env);
    let maker = Address::generate(&env);

    let token_a = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let token_b = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    StellarAssetClient::new(&env, &token_a).mint(&maker, &(TOTAL * 10));

    let swapbook_id = env.register(SwapBook, (admin.clone(), fee_vault.clone()));
    let twap_id = env.register(
        TwapBook,
        (admin.clone(), fee_vault.clone(), swapbook_id.clone()),
    );

    // Venue funded with plenty of token_b
    let venue = env.register(MockVenue, (venue_rate_bps,));
    StellarAssetClient::new(&env, &token_b).mint(&venue, &(TOTAL * 20));
    TwapBookClient::new(&env, &twap_id).register_venue(&1u32, &venue);

    Ctx { env, twap_id, swapbook_id, fee_vault, token_a, token_b, maker, admin }
}

fn advance_to(env: &Env, seq: u32) {
    env.ledger().with_mut(|li| li.sequence_number = seq);
}

fn seg(env: &Env, amount: i128) -> Vec<RouteSegment> {
    soroban_sdk::vec![env, RouteSegment { venue_id: 1, amount_in: amount, min_amount_out: 0 }]
}

/// Standard order: 1,000 A over 1,000 ledgers, limit 0.9985 B/A (leaves
/// room for the 10 bps default fee on a 1:1 venue),
/// 5% catch-up headroom, max slice 200 A, gap 10 ledgers.
fn place_std(c: &Ctx) -> u64 {
    TwapBookClient::new(&c.env, &c.twap_id).place_twap(
        &c.maker, &c.token_a, &c.token_b,
        &TOTAL, &END,
        &9985, &10000, // fixed limit 0.9985
        &0,
        &200_0000000, // max slice
        &10,          // min gap
        &500,         // 5% tolerance
    )
}

// ─── Placement ──────────────────────────────────────────

#[test]
fn test_place_escrows_and_indexes() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let id = place_std(&c);
    assert_eq!(id, 1);

    let order = client.get_order(&id);
    assert_eq!(order.status, TwapStatus::Active);
    assert_eq!(order.total_in, TOTAL);
    assert_eq!(order.filled_in, 0);
    assert_eq!(TokenClient::new(&c.env, &c.token_a).balance(&c.twap_id), TOTAL);
    assert_eq!(client.get_active_orders().len(), 1);
}

#[test]
fn test_place_validation() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);

    // Too-short schedule
    assert!(client
        .try_place_twap(&c.maker, &c.token_a, &c.token_b, &TOTAL, &(START + 10),
            &9995, &10000, &0, &TOTAL, &10, &500)
        .is_err());
    // Half-set limit
    assert!(client
        .try_place_twap(&c.maker, &c.token_a, &c.token_b, &TOTAL, &END,
            &9995, &0, &0, &TOTAL, &10, &500)
        .is_err());
    // Oracle mode without an oracle price on SwapBook
    assert!(client
        .try_place_twap(&c.maker, &c.token_a, &c.token_b, &TOTAL, &END,
            &0, &0, &50, &TOTAL, &10, &500)
        .is_err());
    // Zero slice gap
    assert!(client
        .try_place_twap(&c.maker, &c.token_a, &c.token_b, &TOTAL, &END,
            &9995, &10000, &0, &TOTAL, &0, &500)
        .is_err());
    // Excess tolerance
    assert!(client
        .try_place_twap(&c.maker, &c.token_a, &c.token_b, &TOTAL, &END,
            &9995, &10000, &0, &TOTAL, &10, &5001)
        .is_err());
}

// ─── Slice execution ────────────────────────────────────

#[test]
fn test_slice_pays_maker_net_of_fee() {
    let c = setup(10_000); // 1:1 venue
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let id = place_std(&c);

    // Within the 5% immediate headroom: 50 A
    let amount = 50_0000000i128;
    let net = client.execute_slice(&id, &amount, &seg(&c.env, amount));

    // fee = ceil(50e7 * 100 / 100000) = 500000 (10 bps default)
    let fee = 500_000i128;
    assert_eq!(net, amount - fee);
    assert_eq!(TokenClient::new(&c.env, &c.token_b).balance(&c.maker), amount - fee);
    assert_eq!(TokenClient::new(&c.env, &c.token_b).balance(&c.fee_vault), fee);

    let order = client.get_order(&id);
    assert_eq!(order.filled_in, amount);
    assert_eq!(order.received_out, amount - fee);
}

#[test]
fn test_fee_settable_within_cap() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    assert_eq!(client.get_fee(), (100, 100_000));

    // Lower to 0.5 bps, verify a slice charges the new rate
    client.set_fee(&5);
    assert_eq!(client.get_fee(), (5, 100_000));
    let id = place_std(&c);
    let amount = 50_0000000i128;
    let net = client.execute_slice(&id, &amount, &seg(&c.env, amount));
    assert_eq!(net, amount - 25_000); // ceil(50e7 * 5 / 100000)

    // Fee holiday is valid; above the cap or negative is not
    client.set_fee(&0);
    assert_eq!(client.get_fee(), (0, 100_000));
    assert!(client.try_set_fee(&101).is_err());
    assert!(client.try_set_fee(&-1).is_err());
}

#[test]
fn test_pace_enforced_with_catchup() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let id = place_std(&c);

    // At t=0: only the 5% headroom (50 A) is allowed — 60 A must fail
    let too_big = 60_0000000i128;
    assert!(client.try_execute_slice(&id, &too_big, &seg(&c.env, too_big)).is_err());

    // Half-way (elapsed 500/1000): on-schedule 500 A + 50 A headroom.
    // A 200-A slice (max cap) is fine; running total stays ≤ 550.
    advance_to(&c.env, START + 500);
    let a = 200_0000000i128;
    client.execute_slice(&id, &a, &seg(&c.env, a));
    advance_to(&c.env, START + 511);
    client.execute_slice(&id, &a, &seg(&c.env, a));

    // 400 filled; another 200 would hit 600 > 550 allowed — refused
    advance_to(&c.env, START + 522);
    assert!(client.try_execute_slice(&id, &a, &seg(&c.env, a)).is_err());
}

#[test]
fn test_cadence_gap_enforced() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let id = place_std(&c);

    let a = 20_0000000i128;
    client.execute_slice(&id, &a, &seg(&c.env, a));
    // Next ledger — inside the 10-ledger gap
    advance_to(&c.env, START + 1);
    assert!(client.try_execute_slice(&id, &a, &seg(&c.env, a)).is_err());
    // After the gap
    advance_to(&c.env, START + 10);
    client.execute_slice(&id, &a, &seg(&c.env, a));
}

#[test]
fn test_slice_cap_enforced() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let id = place_std(&c);
    advance_to(&c.env, START + 900); // plenty of schedule room

    let over_cap = 201_0000000i128;
    assert!(client.try_execute_slice(&id, &over_cap, &seg(&c.env, over_cap)).is_err());
}

#[test]
fn test_price_floor_reverts_bad_fills() {
    let c = setup(9_000); // venue pays only 90% — below the 0.9995 limit
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let id = place_std(&c);

    let a = 50_0000000i128;
    assert!(client.try_execute_slice(&id, &a, &seg(&c.env, a)).is_err());

    // Whole slice reverted: no fill recorded, escrow intact
    let order = client.get_order(&id);
    assert_eq!(order.filled_in, 0);
    assert_eq!(TokenClient::new(&c.env, &c.token_a).balance(&c.twap_id), TOTAL);
    assert_eq!(TokenClient::new(&c.env, &c.token_b).balance(&c.maker), 0);
}

// ─── Oracle-bound orders ────────────────────────────────

#[test]
fn test_oracle_bound_order() {
    let c = setup(10_000); // 1:1 venue
    let book = SwapBookClient::new(&c.env, &c.swapbook_id);
    let oracle_admin = Address::generate(&c.env);
    book.set_oracle_admin(&oracle_admin);
    // Fair price 1 A = 1 B
    book.update_oracle_price(&c.token_a, &c.token_b, &1, &1);

    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let id = client.place_twap(
        &c.maker, &c.token_a, &c.token_b, &TOTAL, &END,
        &0, &0, &50, // oracle mode, 0.5% slippage
        &200_0000000, &10, &500,
    );

    // 1:1 venue clears the oracle bound easily (fee 10bps < 50bps slippage)
    let a = 50_0000000i128;
    client.execute_slice(&id, &a, &seg(&c.env, a));

    // Stale oracle (>1000 ledgers old) blocks further slices
    advance_to(&c.env, START + 1000 + 11);
    assert!(client.try_execute_slice(&id, &a, &seg(&c.env, a)).is_err());
}

#[test]
fn test_oracle_bound_rejects_below_fair() {
    let c = setup(9_800); // venue pays 98% — beyond the 0.5% oracle band
    let book = SwapBookClient::new(&c.env, &c.swapbook_id);
    let oracle_admin = Address::generate(&c.env);
    book.set_oracle_admin(&oracle_admin);
    book.update_oracle_price(&c.token_a, &c.token_b, &1, &1);

    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let id = client.place_twap(
        &c.maker, &c.token_a, &c.token_b, &TOTAL, &END,
        &0, &0, &50,
        &200_0000000, &10, &500,
    );
    let a = 50_0000000i128;
    assert!(client.try_execute_slice(&id, &a, &seg(&c.env, a)).is_err());
}

// ─── Lifecycle ──────────────────────────────────────────

#[test]
fn test_cancel_refunds_remainder() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let id = place_std(&c);

    let a = 50_0000000i128;
    client.execute_slice(&id, &a, &seg(&c.env, a));

    client.cancel_twap(&id);
    let order = client.get_order(&id);
    assert_eq!(order.status, TwapStatus::Cancelled);
    // Maker got back 950 A; proceeds from the slice stay
    assert_eq!(
        TokenClient::new(&c.env, &c.token_a).balance(&c.maker),
        TOTAL * 10 - a
    );
    assert_eq!(client.get_active_orders().len(), 0);

    // No further slices
    advance_to(&c.env, START + 20);
    assert!(client.try_execute_slice(&id, &a, &seg(&c.env, a)).is_err());
}

#[test]
fn test_expire_refunds_permissionlessly() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let id = place_std(&c);

    // Too early
    assert!(client.try_expire_twap(&id).is_err());

    advance_to(&c.env, END + 1);
    // Slices past the end are refused
    let a = 50_0000000i128;
    assert!(client.try_execute_slice(&id, &a, &seg(&c.env, a)).is_err());

    client.expire_twap(&id);
    let order = client.get_order(&id);
    assert_eq!(order.status, TwapStatus::Expired);
    assert_eq!(TokenClient::new(&c.env, &c.token_a).balance(&c.maker), TOTAL * 10);
}

#[test]
fn test_completion() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    // Whole-order slice allowed: max_slice = total, no tolerance needed at end
    let id = client.place_twap(
        &c.maker, &c.token_a, &c.token_b, &TOTAL, &END,
        &9985, &10000, &0,
        &TOTAL, &10, &500,
    );

    advance_to(&c.env, END); // elapsed == duration → full amount on schedule
    client.execute_slice(&id, &TOTAL, &seg(&c.env, TOTAL));

    let order = client.get_order(&id);
    assert_eq!(order.status, TwapStatus::Completed);
    assert_eq!(order.filled_in, TOTAL);
    assert_eq!(client.get_active_orders().len(), 0);
    assert_eq!(TokenClient::new(&c.env, &c.token_a).balance(&c.twap_id), 0);
}

// ─── Review findings C2–C5, C9, C10 ─────────────────────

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
        _amount_in: i128,
        _min_amount_out: i128,
    ) -> i128 {
        999_0000000
    }
}

fn set_oracle(c: &Ctx, num: i128, den: i128) {
    let book = SwapBookClient::new(&c.env, &c.swapbook_id);
    let oracle_admin = Address::generate(&c.env);
    book.set_oracle_admin(&oracle_admin);
    book.update_oracle_price(&c.token_a, &c.token_b, &num, &den);
}

/// C3: payout follows the balance change, not the adapter's return value,
/// so a lying venue cannot be paid out of another maker's escrow.
#[test]
fn test_lying_venue_cannot_drain_pooled_escrow() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let token_b = TokenClient::new(&c.env, &c.token_b);

    // A victim's order B→A sits in escrow: TwapBook holds token_b.
    let victim = Address::generate(&c.env);
    StellarAssetClient::new(&c.env, &c.token_b).mint(&victim, &TOTAL);
    let victim_order = client.place_twap(
        &victim, &c.token_b, &c.token_a, &TOTAL, &END, &1, &1, &0, &200_0000000, &10, &500,
    );
    assert_eq!(token_b.balance(&c.twap_id), TOTAL);

    // Attacker's A→B order, routed through a venue that lies.
    let liar = c.env.register(LyingVenue, ());
    client.register_venue(&9u32, &liar);
    let attacker_order = place_std(&c);
    advance_to(&c.env, START + 100);
    let route = soroban_sdk::vec![
        &c.env,
        RouteSegment { venue_id: 9, amount_in: 50_0000000, min_amount_out: 0 }
    ];
    let res = client.try_execute_slice(&attacker_order, &50_0000000, &route);
    assert_eq!(res.err().unwrap().unwrap(), TwapError::InsufficientOutput);

    // Victim's escrow is intact and still refundable.
    assert_eq!(token_b.balance(&c.twap_id), TOTAL);
    client.cancel_twap(&victim_order);
    assert_eq!(token_b.balance(&victim), TOTAL);
}

/// C4: one wallet cannot fill the book, and dust / forever orders are refused.
#[test]
fn test_order_limits_stop_book_squatting() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let place = |total: i128, end: u32| {
        client.try_place_twap(
            &c.maker, &c.token_a, &c.token_b, &total, &end, &1, &1, &0, &total, &10, &500,
        )
    };

    // Schedule may not run past MAX_DURATION_LEDGERS.
    assert_eq!(
        place(1_0000000, u32::MAX).err().unwrap().unwrap(),
        TwapError::InvalidSchedule
    );
    assert!(place(1_0000000, START + MAX_DURATION_LEDGERS).is_ok());

    // Dust floor, once the admin sets one for the token.
    client.set_min_order(&c.token_a, &1_0000000);
    assert_eq!(client.get_min_order(&c.token_a), 1_0000000);
    assert_eq!(place(1, END).err().unwrap().unwrap(), TwapError::BelowMinimumOrder);

    // Per-maker cap (one order already placed above).
    for _ in 1..MAX_ACTIVE_PER_MAKER {
        assert!(place(1_0000000, END).is_ok());
    }
    assert_eq!(client.get_maker_active(&c.maker), MAX_ACTIVE_PER_MAKER);
    assert_eq!(place(1_0000000, END).err().unwrap().unwrap(), TwapError::MakerOrderLimit);

    // Another maker is unaffected.
    let other = Address::generate(&c.env);
    StellarAssetClient::new(&c.env, &c.token_a).mint(&other, &TOTAL);
    client.place_twap(
        &other, &c.token_a, &c.token_b, &1_0000000, &END, &1, &1, &0, &1_0000000, &10, &500,
    );

    // Cancelling frees a slot.
    client.cancel_twap(&2);
    assert_eq!(client.get_maker_active(&c.maker), MAX_ACTIVE_PER_MAKER - 1);
    assert!(place(1_0000000, END).is_ok());
}

/// C5: a dust slice cannot restart the cadence gap while the order is
/// behind schedule.
#[test]
fn test_dust_slice_cannot_stall_order() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let id = place_std(&c);

    // 100 ledgers in: 100 A is due (10% of 1,000 A).
    advance_to(&c.env, START + 100);
    let dust = client.try_execute_slice(&id, &1, &seg(&c.env, 1));
    assert_eq!(dust.err().unwrap().unwrap(), TwapError::SliceTooSmall);
    let just_under = 50_0000000 - 1;
    assert_eq!(
        client
            .try_execute_slice(&id, &just_under, &seg(&c.env, just_under))
            .err()
            .unwrap()
            .unwrap(),
        TwapError::SliceTooSmall
    );
    // Half of what is due is enough.
    client.execute_slice(&id, &50_0000000, &seg(&c.env, 50_0000000));

    // Far behind schedule the floor is half the per-slice cap, not half
    // of everything due.
    advance_to(&c.env, START + 900);
    assert_eq!(
        client
            .try_execute_slice(&id, &99_0000000, &seg(&c.env, 99_0000000))
            .err()
            .unwrap()
            .unwrap(),
        TwapError::SliceTooSmall
    );
    client.execute_slice(&id, &100_0000000, &seg(&c.env, 100_0000000));
}

/// C5: ahead of schedule (using catch-up headroom) any size is allowed.
#[test]
fn test_small_slice_allowed_when_not_behind() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let id = place_std(&c);
    // At the start nothing is due; headroom allows up to 50 A.
    client.execute_slice(&id, &1_0000000, &seg(&c.env, 1_0000000));
}

/// C2: with a fresh oracle price, a fixed-limit slice must also clear
/// oracle fair value minus the band — a caller cannot push execution
/// down to a limit that sits far below the market.
#[test]
fn test_fixed_limit_slice_is_oracle_banded_when_price_exists() {
    // Venue pays 0.97 — above the maker's 0.95 limit, below oracle − 1%.
    let c = setup(9_700);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let id = client.place_twap(
        &c.maker, &c.token_a, &c.token_b, &TOTAL, &END,
        &95, &100, // limit 0.95
        &0,        // default oracle band
        &200_0000000, &10, &500,
    );
    advance_to(&c.env, START + 100);

    // No oracle price on SwapBook: the limit is the only bound.
    client.execute_slice(&id, &50_0000000, &seg(&c.env, 50_0000000));

    // Oracle says 1.00: 0.97 is outside the 1% default band.
    set_oracle(&c, 1, 1);
    advance_to(&c.env, START + 200);
    let res = client.try_execute_slice(&id, &100_0000000, &seg(&c.env, 100_0000000));
    assert_eq!(res.err().unwrap().unwrap(), TwapError::InsufficientOutput);
}

/// C2: the order's own max_slippage_bps widens or tightens the band.
#[test]
fn test_fixed_limit_order_can_set_its_own_oracle_band() {
    let c = setup(9_700);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    set_oracle(&c, 1, 1);
    let id = client.place_twap(
        &c.maker, &c.token_a, &c.token_b, &TOTAL, &END,
        &95, &100,
        &400, // accept up to 4% under oracle
        &200_0000000, &10, &500,
    );
    advance_to(&c.env, START + 100);
    client.execute_slice(&id, &100_0000000, &seg(&c.env, 100_0000000));

    // Out-of-range band is refused at placement.
    let bad = client.try_place_twap(
        &c.maker, &c.token_a, &c.token_b, &TOTAL, &END, &95, &100,
        &(MAX_SLIPPAGE_BPS + 1), &200_0000000, &10, &500,
    );
    assert_eq!(bad.err().unwrap().unwrap(), TwapError::InvalidPricing);
}

/// C10: the venue registry never overwrites silently.
#[test]
fn test_venue_registry_rejects_overwrite_and_missing_remove() {
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let other = Address::generate(&c.env);
    assert_eq!(
        client.try_register_venue(&1u32, &other).err().unwrap().unwrap(),
        TwapError::VenueExists
    );
    client.remove_venue(&1u32);
    assert_eq!(
        client.try_remove_venue(&1u32).err().unwrap().unwrap(),
        TwapError::VenueNotFound
    );
    client.register_venue(&1u32, &other);
    assert_eq!(client.get_venue(&1u32), other);
}

/// C9: a long order's entry is kept alive past its own end_ledger.
#[test]
fn test_order_ttl_covers_long_schedule() {
    use soroban_sdk::testutils::storage::Persistent as _;
    let c = setup(10_000);
    let client = TwapBookClient::new(&c.env, &c.twap_id);
    let end = START + 1_000_000; // ~58 days, longer than the 30-day refresh
    let id = client.place_twap(
        &c.maker, &c.token_a, &c.token_b, &TOTAL, &end, &1, &1, &0, &200_0000000, &10, &500,
    );
    let ttl = c.env.as_contract(&c.twap_id, || {
        c.env.storage().persistent().get_ttl(&DataKey::Order(id))
    });
    assert!(ttl >= 1_000_000, "order ttl {ttl} does not cover its schedule");
}
