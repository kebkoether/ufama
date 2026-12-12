/**
 * AXIS (axis.markets) venue adapter — a non-custodial central limit
 * order book on Soroban, executed through the ufama Router like any
 * other venue (venue 5, contracts/adapters/axis).
 *
 * What makes AXIS different from the pool venues: it does NO on-chain
 * matching. A taker names the maker order ids to cross. So every AXIS
 * leg carries venue data — the order ids, 16-byte big-endian each —
 * which Router v1.3 forwards to the adapter (`RouteSegment.data` /
 * `PathLeg.data` → adapter `swap_data`). The adapter is the AXIS trader:
 * it approves AXIS for the leg's input, calls AXIS.swap (strict send,
 * all-or-nothing against min-out) and forwards the output.
 *
 * Quotes and the order ids come from the AXIS API — there is no
 * on-chain quote function. That API is external input: every route is
 * validated before it shapes a leg, and nothing it says can cost the
 * user more than their own min-out allows (enforced by the adapter, the
 * Router leg floor and the route floor). A wrong or stale order list
 * fails the swap; it cannot redirect funds.
 *
 * Only DIRECT markets are quoted (one AXIS market per leg): multi-hop
 * composes above, in the pathfinder / Router.execute_path, where AXIS
 * hops mix freely with pool hops. Direct quotes also list spare orders
 * after the ones they fill, which is what lets a leg survive the book
 * moving (or an atomic path delivering slightly more than quoted).
 *
 * Mainnet (2026-12-10): AXIS contract CDEXKHTL…GAXIS, API
 * api.axis.markets, zero protocol fee. Verified on testnet with the
 * adapter as trader (1 XLM → 0.2167154 USDC, exactly as quoted).
 */

import { xdr, SorobanDataBuilder } from '@stellar/stellar-sdk';
import { VenueAdapter, Quote, DepthQuote, SwapInstruction } from './adapter.js';
import { StellarClient } from '../stellar/client.js';
import { QuoteCurveCache } from '../services/quote-curve-cache.js';
import { completeAxisFootprint } from './axis-footprint.js';

/** Venue id registered on the Router (3 = SDEX marker, 4 = Curve). */
export const AXIS_VENUE_ID = 5;
export const AXIS_VENUE_NAME = 'AXIS';

/** AXIS fills at most ~20 orders per transaction (event budget). */
export const AXIS_MAX_ORDERS = 20;
const ORDER_ID_BYTES = 16;
const U128_MAX = (1n << 128n) - 1n;

export interface AxisRoute {
  /** Input the listed orders actually absorb (≤ amount; dust excluded) */
  sold: bigint;
  bought: bigint;
  /** Maker order ids in match order, spares last */
  orders: bigint[];
}

/**
 * Validate one route of an AXIS /quote response as a DIRECT route for
 * exactly this request. null for anything else — external data never
 * reaches a transaction unchecked.
 */
export function parseAxisDirectRoute(
  raw: any,
  tokenIn: string,
  tokenOut: string,
  amountIn: bigint
): AxisRoute | null {
  try {
    const dec = (v: unknown): bigint | null =>
      typeof v === 'string' && /^\d{1,40}$/.test(v) ? BigInt(v) : null;
    const sold = dec(raw?.sold);
    const bought = dec(raw?.bought);
    if (sold === null || bought === null) return null;
    if (sold <= 0n || bought <= 0n || sold > amountIn) return null;

    const path = raw?.path;
    if (!Array.isArray(path) || path.length !== 1) return null;
    const hop = path[0];
    if (hop?.selling !== tokenIn || hop?.buying !== tokenOut) return null;
    if (!Array.isArray(hop.orders)) return null;
    if (hop.orders.length === 0 || hop.orders.length > AXIS_MAX_ORDERS) return null;
    const orders: bigint[] = [];
    const seen = new Set<bigint>();
    for (const o of hop.orders) {
      const id = dec(o);
      if (id === null || id > U128_MAX || seen.has(id)) return null;
      seen.add(id);
      orders.push(id);
    }
    return { sold, bought, orders };
  } catch {
    return null;
  }
}

/** Order ids → adapter wire format: 16-byte big-endian u128 each. */
export function encodeAxisOrders(orders: bigint[]): Buffer {
  const buf = Buffer.alloc(orders.length * ORDER_ID_BYTES);
  orders.forEach((id, i) => {
    buf.writeBigUInt64BE(id >> 64n, i * ORDER_ID_BYTES);
    buf.writeBigUInt64BE(id & ((1n << 64n) - 1n), i * ORDER_ID_BYTES + 8);
  });
  return buf;
}

/** Inverse of encodeAxisOrders (used for footprint completion). */
export function decodeAxisOrders(data: Buffer): bigint[] {
  const out: bigint[] = [];
  for (let i = 0; i + ORDER_ID_BYTES <= data.length; i += ORDER_ID_BYTES) {
    out.push((data.readBigUInt64BE(i) << 64n) | data.readBigUInt64BE(i + 8));
  }
  return out;
}

export interface AxisVenueConfig {
  /** ufama AXIS adapter contract (the venue registered on the Router) */
  adapterContractId: string;
  /** AXIS order book contract the adapter trades on */
  axisContractId: string;
  apiUrl: string;
  stellar: StellarClient;
  curveCache?: QuoteCurveCache;
  /** Per-request cap on AXIS API calls; a slow API must not slow quotes. */
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

interface ContractState {
  at: number;
  ok: boolean;
  frozen: boolean;
  /** Open markets as unordered pairs */
  markets: Array<[string, string]>;
  pairs: Set<string>;
  error?: string;
}

const STATE_TTL_MS = 5 * 60_000;
const QUOTE_TTL_MS = 3_000;
const DOWN_COOLDOWN_MS = 30_000;
const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

export class AxisAdapter implements VenueAdapter {
  readonly name = AXIS_VENUE_NAME;
  readonly venueId = AXIS_VENUE_ID;
  readonly executable = true;
  readonly needsVenueData = true;

  readonly adapterContractId: string;
  readonly axisContractId: string;
  private apiUrl: string;
  private stellar: StellarClient;
  private curveCache?: QuoteCurveCache;
  private timeoutMs: number;
  private fetchFn: typeof fetch;
  private state: ContractState | null = null;
  private stateInFlight: Promise<ContractState> | null = null;
  private downUntil = 0;
  private routeMemo = new Map<string, { at: number; val: Promise<AxisRoute | null> }>();

  constructor(cfg: AxisVenueConfig) {
    this.adapterContractId = cfg.adapterContractId;
    this.axisContractId = cfg.axisContractId;
    this.apiUrl = cfg.apiUrl.replace(/\/+$/, '');
    this.stellar = cfg.stellar;
    this.curveCache = cfg.curveCache;
    this.timeoutMs = cfg.timeoutMs ?? 2500;
    this.fetchFn = cfg.fetchFn ?? fetch;
  }

  private async getJson(path: string): Promise<any> {
    const res = await this.fetchFn(`${this.apiUrl}${path}`, {
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`AXIS API ${res.status}`);
    return res.json();
  }

  /**
   * Contract state from the API: the open markets (so we only ask for
   * quotes that can exist, and the pathfinder knows the edges), the
   * freeze switch, and — critically — that the API describes the SAME
   * contract our adapter trades on. A mismatch disables the venue.
   */
  private async contractState(): Promise<ContractState> {
    if (this.state && Date.now() - this.state.at < STATE_TTL_MS) return this.state;
    if (this.stateInFlight) return this.stateInFlight;
    const empty = { frozen: false, markets: [] as Array<[string, string]>, pairs: new Set<string>() };
    this.stateInFlight = (async () => {
      let next: ContractState;
      try {
        const c = await this.getJson('/contract');
        if (c?.address !== this.axisContractId) {
          next = {
            at: Date.now(),
            ok: false,
            ...empty,
            error: 'API serves a different contract than AXIS_CONTRACT_ID',
          };
        } else {
          const markets: Array<[string, string]> = [];
          const pairs = new Set<string>();
          for (const m of Array.isArray(c.markets) ? c.markets : []) {
            if (typeof m?.base !== 'string' || typeof m?.quote !== 'string') continue;
            if (m.base === m.quote || pairs.has(pairKey(m.base, m.quote))) continue;
            pairs.add(pairKey(m.base, m.quote));
            markets.push([m.base, m.quote]);
          }
          next = { at: Date.now(), ok: true, frozen: c.frozen === true, markets, pairs };
        }
      } catch (e) {
        // Serve the last good state through a transient API blip; retry
        // sooner than the full TTL.
        const retryAt = Date.now() - STATE_TTL_MS + DOWN_COOLDOWN_MS;
        next = this.state?.ok
          ? { ...this.state, at: retryAt }
          : { at: retryAt, ok: false, ...empty, error: (e as Error)?.message ?? 'unreachable' };
      }
      this.state = next;
      this.stateInFlight = null;
      return next;
    })();
    return this.stateInFlight;
  }

  async isAvailable(): Promise<boolean> {
    if (Date.now() < this.downUntil) return false;
    const s = await this.contractState();
    return s.ok && !s.frozen && s.markets.length > 0;
  }

  /** Open AXIS markets (last known) — liquidity edges for the pathfinder. */
  getMarkets(): Array<[string, string]> {
    void this.contractState().catch(() => {});
    return this.state?.ok && !this.state.frozen ? this.state.markets : [];
  }

  /** Health readout. */
  async status(): Promise<{
    adapter: string;
    contract: string;
    api: string;
    available: boolean;
    frozen: boolean;
    markets: number;
    error?: string;
  }> {
    const s = await this.contractState();
    return {
      adapter: this.adapterContractId,
      contract: this.axisContractId,
      api: this.apiUrl,
      available: s.ok && !s.frozen && Date.now() >= this.downUntil,
      frozen: s.frozen,
      markets: s.markets.length,
      ...(s.error ? { error: s.error } : {}),
    };
  }

  /**
   * Best direct AXIS route for an exact input, or null (no market, not
   * enough backed liquidity, frozen, unreachable). Never throws.
   */
  async directRoute(tokenIn: string, tokenOut: string, amountIn: bigint): Promise<AxisRoute | null> {
    if (amountIn <= 0n || tokenIn === tokenOut) return null;
    if (Date.now() < this.downUntil) return null;
    const key = `${tokenIn}|${tokenOut}|${amountIn}`;
    const hit = this.routeMemo.get(key);
    if (hit && Date.now() - hit.at < QUOTE_TTL_MS) return hit.val;

    const val = (async (): Promise<AxisRoute | null> => {
      try {
        const s = await this.contractState();
        if (!s.ok || s.frozen || !s.pairs.has(pairKey(tokenIn, tokenOut))) return null;
        const q = new URLSearchParams({
          sellingAsset: tokenIn,
          buyingAsset: tokenOut,
          amount: amountIn.toString(),
          direction: 'strict_send',
          direct: 'true',
        });
        const body = await this.getJson(`/quote?${q}`);
        // 'unfeasible' (not enough backed liquidity) and 'rejected'
        // (frozen / unauthorized asset) arrive as HTTP 200: no quote.
        if (body?.status !== 'success' || !Array.isArray(body.paths)) return null;
        for (const p of body.paths) {
          const route = parseAxisDirectRoute(p, tokenIn, tokenOut, amountIn);
          if (route) return route;
        }
        return null;
      } catch (e) {
        // Transport failure: pause so an AXIS API outage costs ufama
        // quotes one timeout, not one per request.
        this.downUntil = Date.now() + DOWN_COOLDOWN_MS;
        console.warn(
          `AXIS quote failed (${(e as Error)?.message ?? e}) — pausing ${DOWN_COOLDOWN_MS / 1000}s`
        );
        return null;
      }
    })();
    this.routeMemo.set(key, { at: Date.now(), val });
    if (this.routeMemo.size > 500) {
      const cutoff = Date.now() - QUOTE_TTL_MS;
      for (const [k, v] of this.routeMemo) if (v.at < cutoff) this.routeMemo.delete(k);
    }
    return val;
  }

  private async quoteOut(tokenIn: string, tokenOut: string, amountIn: bigint): Promise<bigint> {
    const direct = async (amt: bigint) =>
      (await this.directRoute(tokenIn, tokenOut, amt))?.bought ?? 0n;
    // Order-book fills are concave in size, so the shared cache's chord
    // interpolation stays a conservative lower bound (as for the SDEX).
    if (this.curveCache) {
      return this.curveCache.quote(`axis|${tokenIn}|${tokenOut}`, amountIn, direct);
    }
    return direct(amountIn);
  }

  async getQuote(tokenIn: string, tokenOut: string, amountIn: bigint): Promise<Quote> {
    const amountOut = await this.quoteOut(tokenIn, tokenOut, amountIn);
    const effectiveBps =
      amountIn > 0n && amountOut > 0n
        ? Number(((amountIn - amountOut) * 10000n) / amountIn)
        : 9999;
    return { venue: this.name, tokenIn, tokenOut, amountIn, amountOut, effectiveBps, gasCost: 300n };
  }

  async getDepthQuotes(tokenIn: string, tokenOut: string, amounts: bigint[]): Promise<DepthQuote[]> {
    const outputs = await Promise.all(
      amounts.map((amount) => this.quoteOut(tokenIn, tokenOut, amount))
    );
    return amounts.map((amountIn, i) => {
      const amountOut = outputs[i];
      const marginalBps =
        amountIn > 0n && amountOut > 0n
          ? Number(((amountIn - amountOut) * 10000n) / amountIn)
          : Infinity;
      return { amountIn, amountOut, marginalBps };
    });
  }

  /**
   * The leg's order list is fetched FRESH for the exact leg size — the
   * depth quotes that sized the leg may be interpolated, and order ids
   * only make sense for the amount they were quoted for. Throws when
   * AXIS can no longer fill the leg at its floor, so the caller falls
   * back instead of building a transaction that cannot succeed.
   */
  async buildSwapInstruction(
    tokenIn: string,
    tokenOut: string,
    amountIn: bigint,
    minAmountOut: bigint
  ): Promise<SwapInstruction> {
    const route = await this.directRoute(tokenIn, tokenOut, amountIn);
    if (!route || route.bought < minAmountOut) {
      throw new Error('AXIS can no longer fill this leg at the quoted price');
    }
    return {
      venueContractId: this.adapterContractId,
      venueId: this.venueId,
      amountIn,
      minAmountOut,
      data: encodeAxisOrders(route.orders),
    };
  }

  /**
   * Footprint completion for a Router transaction containing AXIS legs.
   * Simulation records only the orders it crossed; the listed spares
   * (and their makers' balances/allowances) must be declared too or the
   * swap cannot fall back to them when the book moves. Returns the
   * number of entries added.
   */
  async completeFootprint(
    data: SorobanDataBuilder,
    legs: Array<{ tokenOut: string; data: Buffer }>
  ): Promise<number> {
    let added = 0;
    for (const leg of legs) {
      added += await completeAxisFootprint({
        data,
        contractId: this.axisContractId,
        orderIds: decodeAxisOrders(leg.data),
        passThrough: [leg.tokenOut],
        // the adapter is the AXIS trader and receives the output
        receiver: this.adapterContractId,
        bought: leg.tokenOut,
        loadEntries: (keys: xdr.LedgerKey[]) => this.stellar.getLedgerEntries(keys),
      });
    }
    return added;
  }
}
