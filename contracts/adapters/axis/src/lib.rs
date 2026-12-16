#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Bytes, Env,
    IntoVal, Symbol, Val, Vec,
};

// AXIS (axis.markets) adapter — a non-custodial central limit order book.
//
// AXIS does NO on-chain matching: a taker names the maker order ids to
// cross and the contract re-checks each one. So unlike the pool adapters
// this one cannot work from the pair alone — the order ids arrive as the
// Router leg's venue `data` (Router v1.3 `swap_data`), chosen off-chain
// from the AXIS API's quote.
//
// Interface used (AXIS contract, read from its published source):
//   swap(direction: TradeDirection, trader: Address, selling: Address,
//        selling_amount: i128, buying_amount: i128,
//        path: Vec<TradeStep { asset, orders: Vec<u128> }>,
//        approve: Option<Approval>) -> (i128 sold, i128 bought)
//   TradeDirection::Sell = 1 (u32 on the wire): `selling_amount` is the
//   exact input, `buying_amount` the MINIMUM output — all-or-nothing,
//   the call fails (709 NotFilled) if the listed orders cannot deliver.
//
// Funds flow (ufama Router → this adapter):
//   The Router PUSHES token_in here, then invokes `swap_data`. This
//   contract is the AXIS `trader`. AXIS settles by allowance: it pays
//   each maker with `token_in.transfer_from(AXIS, trader, maker)` and
//   forwards what the makers delivered to the trader. So we grant AXIS
//   an allowance for exactly `amount_in` (a direct call — invoker auth,
//   short-lived), call `swap`, measure the output by balance delta and
//   forward it to `recipient`.
//
// What the order list can and cannot do: the ids are caller-supplied
// and untrusted. A bad list (stale, wrong market, someone's own orders)
// can only make the swap fail or fill at a worse price — and price is
// bounded here by `min_amount_out`, then again by the Router's per-leg
// and whole-route minimums. It cannot redirect funds: AXIS pays makers
// per their own order terms and pays the output to this contract.
//
// Dust: on a Sell, AXIS leaves unsold any input worth less than one base
// unit of output at the route's prices. That remainder stays in this
// contract (it is below the precision of the trade). This contract
// never holds user funds between calls, so its resting balance is only
// ever such dust; `sweep` lets the admin collect it.
//
// One hop per call: multi-hop composes ABOVE the adapter
// (Router.execute_path), mixing AXIS with the pool venues freely.

/// AXIS caps a transaction at ~20 fills (contract event budget).
const MAX_ORDERS: u32 = 20;
/// Bytes per order id in `data`: big-endian u128.
const ORDER_ID_BYTES: u32 = 16;
/// Lifetime of the per-swap allowance, in ledgers (~8 minutes). The swap
/// consumes it in the same call; this only bounds the unspent dust.
const APPROVAL_LEDGERS: u32 = 100;
/// AXIS TradeDirection::Sell — exact input.
const DIRECTION_SELL: u32 = 1;

#[contracttype]
pub enum DataKey {
    Admin,
    /// AXIS order book contract
    Axis,
    /// Two-step admin rotation: proposed new admin, pending acceptance.
    PendingAdmin,
}

/// Mirror of AXIS's TradeStep (identical field names → identical XDR).
#[contracttype]
#[derive(Clone, Debug)]
pub struct TradeStep {
    /// Asset to buy at this step
    pub asset: Address,
    /// Maker order ids to match
    pub orders: Vec<u128>,
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq)]
#[repr(u32)]
pub enum AxisAdapterError {
    NotInitialized = 1,
    Unauthorized = 3,
    SwapFailed = 4,
    InvalidAmount = 5,
    /// AXIS needs the maker order ids — call `swap_data`, not `swap`
    OrdersRequired = 6,
    /// `data` is not a whole number of 16-byte ids, or lists too many
    InvalidOrderData = 7,
    SameToken = 8,
    NoPendingAdmin = 9,
}

// Storage TTL management (ledgers): extend when below threshold, up to
// target (~30 days at 5s/ledger).
const TTL_THRESHOLD: u32 = 100_000;
const TTL_EXTEND_TO: u32 = 518_400;

#[contract]
pub struct AxisAdapter;

#[contractimpl]
impl AxisAdapter {
    pub fn __constructor(env: Env, admin: Address, axis: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Axis, &axis);
    }

    /// The plain adapter entry point cannot serve an order book: there is
    /// no order list. Present so a Router leg routed here WITHOUT data
    /// fails with a clear error instead of a missing-function trap.
    pub fn swap(
        _env: Env,
        _recipient: Address,
        _token_in: Address,
        _token_out: Address,
        _amount_in: i128,
        _min_amount_out: i128,
    ) -> Result<i128, AxisAdapterError> {
        Err(AxisAdapterError::OrdersRequired)
    }

    /// Execute a single-market swap on AXIS against the listed orders.
    ///
    /// `data`: the maker order ids to cross, in match order, each a
    /// 16-byte big-endian u128 (1..=20 ids). Expects `amount_in` of
    /// token_in to have been pushed to this contract beforehand. Sends
    /// the output to `recipient` and returns the actual amount out.
    pub fn swap_data(
        env: Env,
        recipient: Address,
        token_in: Address,
        token_out: Address,
        amount_in: i128,
        min_amount_out: i128,
        data: Bytes,
    ) -> Result<i128, AxisAdapterError> {
        // Keep the instance (admin, venue addresses) alive: adapters hold no
        // funds at rest, but an archived instance stops every route.
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        if amount_in <= 0 || min_amount_out < 0 {
            return Err(AxisAdapterError::InvalidAmount);
        }
        if token_in == token_out {
            return Err(AxisAdapterError::SameToken);
        }
        let orders = Self::decode_orders(&env, &data)?;
        let axis: Address = env
            .storage()
            .instance()
            .get(&DataKey::Axis)
            .ok_or(AxisAdapterError::NotInitialized)?;
        let this = env.current_contract_address();

        let token_in_client = token::Client::new(&env, &token_in);
        let token_out_client = token::Client::new(&env, &token_out);
        let balance_before = token_out_client.balance(&this);

        // Allowance for exactly this swap. Direct call: we are the token's
        // invoker, so no authorize_as_current_contract is needed, and
        // AXIS's own transfer_from is authorized by AXIS as spender.
        token_in_client.approve(
            &this,
            &axis,
            &amount_in,
            &(env.ledger().sequence() + APPROVAL_LEDGERS),
        );

        // AXIS rejects a zero bound; 1 is the weakest it accepts. The
        // real floor is enforced on the measured delta below.
        let axis_min: i128 = if min_amount_out > 0 { min_amount_out } else { 1 };
        let path = soroban_sdk::vec![
            &env,
            TradeStep {
                asset: token_out.clone(),
                orders,
            }
        ];
        let none: Val = ().into_val(&env);
        let _filled: (i128, i128) = env.invoke_contract(
            &axis,
            &Symbol::new(&env, "swap"),
            soroban_sdk::vec![
                &env,
                DIRECTION_SELL.into_val(&env),
                this.into_val(&env),
                token_in.into_val(&env),
                amount_in.into_val(&env),
                axis_min.into_val(&env),
                path.into_val(&env),
                none,
            ],
        );

        // Output by balance delta — never trust a venue's return value.
        let actual_out = token_out_client.balance(&this) - balance_before;
        if actual_out <= 0 || actual_out < min_amount_out {
            return Err(AxisAdapterError::SwapFailed);
        }
        token_out_client.transfer(&this, &recipient, &actual_out);

        env.events().publish(
            (symbol_short!("axis"), symbol_short!("swap")),
            (token_in, token_out, amount_in, actual_out),
        );
        Ok(actual_out)
    }

    /// The AXIS contract this adapter trades on.
    pub fn get_axis(env: Env) -> Result<Address, AxisAdapterError> {
        env.storage()
            .instance()
            .get(&DataKey::Axis)
            .ok_or(AxisAdapterError::NotInitialized)
    }

    /// Collect resting dust (see module docs). Admin only. This contract
    /// holds user funds only WITHIN a swap call, so nothing a user is
    /// owed can be resting here to sweep.
    pub fn sweep(
        env: Env,
        token: Address,
        to: Address,
        amount: i128,
    ) -> Result<(), AxisAdapterError> {
        Self::require_admin(&env)?;
        if amount <= 0 {
            return Err(AxisAdapterError::InvalidAmount);
        }
        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
        env.events()
            .publish((symbol_short!("axis"), symbol_short!("sweep")), (token, to, amount));
        Ok(())
    }

    /// Propose a new admin (two-step rotation). Admin only.
    pub fn transfer_admin(env: Env, new_admin: Address) -> Result<(), AxisAdapterError> {
        Self::require_admin(&env)?;
        env.storage().instance().set(&DataKey::PendingAdmin, &new_admin);
        env.events()
            .publish((symbol_short!("admin"), symbol_short!("proposed")), new_admin);
        Ok(())
    }

    /// Complete an admin rotation — callable only by the proposed admin.
    pub fn accept_admin(env: Env) -> Result<(), AxisAdapterError> {
        let pending: Address = env
            .storage()
            .instance()
            .get(&DataKey::PendingAdmin)
            .ok_or(AxisAdapterError::NoPendingAdmin)?;
        pending.require_auth();
        env.storage().instance().set(&DataKey::Admin, &pending);
        env.storage().instance().remove(&DataKey::PendingAdmin);
        env.events()
            .publish((symbol_short!("admin"), symbol_short!("accepted")), pending);
        Ok(())
    }

    // ─── Internal ───────────────────────────────────────

    fn require_admin(env: &Env) -> Result<(), AxisAdapterError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(AxisAdapterError::NotInitialized)?;
        admin.require_auth();
        Ok(())
    }

    /// `data` → order ids: 16-byte big-endian u128 each, 1..=MAX_ORDERS.
    fn decode_orders(env: &Env, data: &Bytes) -> Result<Vec<u128>, AxisAdapterError> {
        let len = data.len();
        if len == 0 {
            return Err(AxisAdapterError::OrdersRequired);
        }
        if !len.is_multiple_of(ORDER_ID_BYTES) || len / ORDER_ID_BYTES > MAX_ORDERS {
            return Err(AxisAdapterError::InvalidOrderData);
        }
        let mut orders: Vec<u128> = Vec::new(env);
        let mut i = 0;
        while i < len {
            let mut buf = [0u8; 16];
            data.slice(i..i + ORDER_ID_BYTES).copy_into_slice(&mut buf);
            orders.push_back(u128::from_be_bytes(buf));
            i += ORDER_ID_BYTES;
        }
        Ok(orders)
    }
}

#[cfg(test)]
mod test;
