/**
 * Fair-value pricing for quote honesty: what is this token worth in USD
 * according to the oracles, independent of any pool?
 *
 * Sources, in order:
 *   1. RedStone's Stellar multi-feed adapter — keys assets by their own
 *      contract address, covers the RWA roster (deJAAA, deJTRSY, USDY,
 *      PYUSD, SolvBTC, xSolvBTC, stablebonds), 8 decimals.
 *   2. Reflector's external-markets oracle — keyed by ticker symbol
 *      (XLM, USDC, EURC, USDT, BTC, ETH, ...), 14 decimals.
 *
 * Read-only simulations, cached 2 minutes. A token neither oracle covers
 * prices as null and callers degrade gracefully (the UI falls back to
 * price impact).
 */

import { xdr, Address } from '@stellar/stellar-sdk';
import { StellarClient } from '../stellar/client.js';

const REDSTONE_ADAPTER =
  'CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF';
const REDSTONE_DECIMALS = 8;
const REFLECTOR_EXTERNAL =
  'CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN';
const REFLECTOR_DECIMALS = 14;
const TTL_MS = 120_000;

/**
 * Feed age past which the oracle reference is flagged stale, per source.
 * Reflector refreshes the majors every ~5 minutes, so half an hour means
 * it has stopped. RedStone's RWA feeds push on a deviation or a 12–24 h
 * heartbeat; 90,000 s is the maximum age the on-chain registration
 * accepts for them (scripts/register-rwa-feeds.sh).
 */
export const ORACLE_STALE_AFTER_S: Record<UsdQuote['source'], number> = {
  reflector: parseInt(process.env.ORACLE_STALE_REFLECTOR_S ?? '1800'),
  redstone: parseInt(process.env.ORACLE_STALE_REDSTONE_S ?? '90000'),
};

/** Symbols whose Reflector feed name differs from our display symbol. */
const REFLECTOR_ALIASES: Record<string, string> = {
  USDT0: 'USDT', // bridged Tether — USDT is its fair-value feed
};
/** Majors Reflector refreshes every ~5 min — ask it first; RedStone's
 *  deviation-push feeds for these can sit hours old between heartbeats. */
const REFLECTOR_FIRST = new Set(['XLM', 'USDC', 'EURC', 'USDT0', 'USDT', 'BTC', 'ETH']);

export interface VsOracleOpts {
  tokenInSac: string;
  tokenOutSac: string;
  symbolIn: string;
  symbolOut: string;
  amountIn: bigint;
  netAmountOut: bigint;
  decimalsIn: number;
  decimalsOut: number;
}

/** A USD reading with its provenance — the RFQ screen shows NAV age. */
export interface UsdQuote {
  price: number;
  source: 'redstone' | 'reflector';
  /** Feed timestamp, seconds since epoch (ms feeds normalized). */
  timestamp: number;
}

/** One side of the oracle reference: which feed, and how old it is. */
export interface OracleLeg {
  source: UsdQuote['source'];
  /** Seconds since the feed's own timestamp; null if the feed gave none. */
  ageSeconds: number | null;
  /** Older than ORACLE_STALE_AFTER_S for its source, or age unknown. */
  stale: boolean;
}

/** The "vs oracle" cost figure together with where it came from. */
export interface OracleReference {
  /** Net output vs oracle fair value, bps (negative = better than fair). */
  bps: number;
  in: OracleLeg;
  out: OracleLeg;
  /** Age of the OLDER of the two feeds; null if either is unknown. */
  ageSeconds: number | null;
  /** Either feed is stale — the reference should be shown as unreliable. */
  stale: boolean;
}

function oracleLeg(q: UsdQuote, nowMs: number): OracleLeg {
  const ageSeconds = q.timestamp > 0 ? Math.max(0, Math.floor(nowMs / 1000) - q.timestamp) : null;
  return {
    source: q.source,
    ageSeconds,
    stale: ageSeconds === null || ageSeconds > ORACLE_STALE_AFTER_S[q.source],
  };
}

export class FairValueService {
  private cache = new Map<string, { quote: UsdQuote | null; at: number }>();

  constructor(private stellar: StellarClient) {}

  /** USD price for a token, or null if no oracle covers it. */
  async priceUsd(sac: string, symbol: string): Promise<number | null> {
    return (await this.quoteUsd(sac, symbol))?.price ?? null;
  }

  /** USD price with source + feed timestamp, or null if uncovered. */
  async quoteUsd(sac: string, symbol: string): Promise<UsdQuote | null> {
    const hit = this.cache.get(sac);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.quote;

    const redstone = () =>
      this.lastprice(
        REDSTONE_ADAPTER,
        xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), new Address(sac).toScVal()]),
        REDSTONE_DECIMALS,
        'redstone'
      );
    const reflector = () => {
      if (!symbol) return Promise.resolve(null);
      const alias = REFLECTOR_ALIASES[symbol] ?? symbol;
      return this.lastprice(
        REFLECTOR_EXTERNAL,
        xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(alias)]),
        REFLECTOR_DECIMALS,
        'reflector'
      );
    };
    // RedStone is address-keyed (no symbol ambiguity) and covers the RWA
    // roster, so it leads — except for the majors Reflector keeps fresh.
    const order = REFLECTOR_FIRST.has((symbol ?? '').toUpperCase()) ? [reflector, redstone] : [redstone, reflector];
    let quote = await order[0]();
    if (quote === null) quote = await order[1]();
    this.cache.set(sac, { quote, at: Date.now() });
    return quote;
  }

  /** SEP-40 lastprice via read-only simulation; null on any failure. */
  private async lastprice(
    oracle: string,
    asset: xdr.ScVal,
    decimals: number,
    source: UsdQuote['source']
  ): Promise<UsdQuote | null> {
    try {
      const res = await this.stellar.simulateAndParse<{ price: bigint; timestamp?: bigint }>(
        oracle,
        'lastprice',
        [asset]
      );
      if (!res || res.price === undefined) return null;
      const price = Number(res.price) / 10 ** decimals;
      if (!(price > 0)) return null;
      let ts = Number(res.timestamp ?? 0);
      if (ts > 100_000_000_000) ts = Math.floor(ts / 1000); // ms feeds
      return { price, source, timestamp: ts };
    } catch {
      return null;
    }
  }

  /**
   * Quote honesty in one number: how far below oracle fair value the
   * net output lands, in bps (negative = better than fair). null when
   * either token lacks a feed.
   */
  async vsOracleBps(opts: VsOracleOpts): Promise<number | null> {
    return (await this.vsOracle(opts))?.bps ?? null;
  }

  /**
   * vsOracleBps with its provenance: the feed behind each side, how old
   * each is, and whether either is stale. The figure is only as good as
   * the reference — a deviation-push RWA feed can legitimately sit hours
   * old — so callers that DISPLAY the cost should display this with it.
   */
  async vsOracle(opts: VsOracleOpts, nowMs: number = Date.now()): Promise<OracleReference | null> {
    const [qIn, qOut] = await Promise.all([
      this.quoteUsd(opts.tokenInSac, opts.symbolIn),
      this.quoteUsd(opts.tokenOutSac, opts.symbolOut),
    ]);
    if (!qIn || !qOut) return null;
    const inUnits = Number(opts.amountIn) / 10 ** opts.decimalsIn;
    const outUnits = Number(opts.netAmountOut) / 10 ** opts.decimalsOut;
    const fairOut = (inUnits * qIn.price) / qOut.price;
    if (!(fairOut > 0)) return null;
    const legIn = oracleLeg(qIn, nowMs);
    const legOut = oracleLeg(qOut, nowMs);
    return {
      bps: Math.round(((fairOut - outUnits) / fairOut) * 10000 * 10) / 10,
      in: legIn,
      out: legOut,
      ageSeconds:
        legIn.ageSeconds === null || legOut.ageSeconds === null
          ? null
          : Math.max(legIn.ageSeconds, legOut.ageSeconds),
      stale: legIn.stale || legOut.stale,
    };
  }
}
