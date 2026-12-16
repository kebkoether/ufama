/**
 * What a maker checks before it signs anything.
 *
 * The reference maker bot gets three things from parties it does not
 * control: the request and the unsigned authorization entry from the
 * ufama API, and (optionally) a prepared funding transaction from the
 * issuer's API. A signature on either is binding, so both are decoded
 * and checked here against values the maker holds LOCALLY. Pure
 * functions, no network — unit-tested in isolation.
 */

import { Address, scValToNative, xdr } from '@stellar/stellar-sdk';
import { decodeQuoteEntry, QuoteFields } from './quote-xdr.js';

export class MakerRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MakerRefusal';
  }
}

function refuse(reason: string): never {
  throw new MakerRefusal(reason);
}

/** The quote as the maker itself priced it. */
export interface ExpectedQuote {
  maker: string;
  taker: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  amountOut: bigint;
  maxNavDevBps: number;
}

export interface EntryLimits {
  /** Latest ledger from a source other than the ufama API. */
  latestLedger: number;
  /** Longest a signed quote may stay valid, in ledgers. */
  maxTtlLedgers: number;
  /** Cap on token_in received, base units. */
  maxAmountIn: bigint;
  /** Cap on token_out delivered, base units. */
  maxAmountOut: bigint;
}

function contractFn(inv: any, what: string): { contract: string; name: string; args: xdr.ScVal[] } {
  if (inv?.function?.type !== 'sorobanAuthorizedFunctionTypeContractFn') {
    refuse(`${what} is not a contract function invocation`);
  }
  const cf = inv.function.contractFn;
  return {
    contract: Address.fromScAddress(cf.contractAddress).toString(),
    name: String(cf.functionName?.toString?.() ?? cf.functionName),
    args: (cf.args ?? []) as xdr.ScVal[],
  };
}

function scAddress(v: xdr.ScVal, what: string): string {
  try {
    const s = scValToNative(v);
    if (typeof s === 'string' && /^[GC][A-Z2-7]{55}$/.test(s)) return s;
  } catch {
    /* fall through */
  }
  return refuse(`${what} is not an address`);
}

function scI128(v: xdr.ScVal, what: string): bigint {
  const any = v as any;
  const kind = any?.type ?? (typeof any?.switch === 'function' ? any.switch().name : undefined);
  if (kind !== 'scvI128') refuse(`${what} is not an i128`);
  return BigInt(scValToNative(v) as bigint);
}

/**
 * Decode the entry the API built and check it authorizes exactly
 * `expected` on the locally pinned RFQ contract, and nothing more:
 *
 *   credentials : this maker's address
 *   root        : <pinned RFQ> . settle_quote(Quote)   — every field checked
 *   sub         : exactly one — tokenOut . transfer(maker, taker, amountOut)
 *
 * `expiry_ledger` and `nonce` are chosen by the API; the expiry is
 * bounded by `limits`, the nonce only needs to be a u64 (a reused nonce
 * can only make this quote unsettlable).
 *
 * Returns the decoded quote; the caller signs with ITS expiry ledger,
 * not with a number taken from the API response.
 */
export function verifyMakerEntry(
  entryXdr: string,
  pinnedRfqContractId: string,
  expected: ExpectedQuote,
  limits: EntryLimits
): { entry: xdr.SorobanAuthorizationEntry; quote: QuoteFields } {
  if (!/^C[A-Z2-7]{55}$/.test(pinnedRfqContractId)) {
    refuse('RFQ contract id is not pinned locally');
  }
  let d;
  try {
    // contract id, function name, single argument, signer == quote.maker
    d = decodeQuoteEntry(entryXdr, pinnedRfqContractId);
  } catch (err) {
    refuse(err instanceof Error ? err.message : String(err));
  }
  const q = d.quote;
  if (d.signer !== expected.maker || q.maker !== expected.maker) refuse('entry is not for this maker');
  if (q.taker !== expected.taker) refuse('quote.taker differs from the request');
  if (q.taker === q.maker) refuse('quote.taker equals quote.maker');
  if (q.tokenIn !== expected.tokenIn) refuse('quote.token_in differs from the request');
  if (q.tokenOut !== expected.tokenOut) refuse('quote.token_out differs from the request');
  if (q.amountIn !== expected.amountIn) refuse('quote.amount_in differs from the request');
  if (q.amountOut !== expected.amountOut) refuse('quote.amount_out differs from the price this maker set');
  if (q.maxNavDevBps !== expected.maxNavDevBps) refuse('quote.max_nav_dev_bps differs from the band this maker asked for');
  if (q.amountIn <= 0n || q.amountOut <= 0n) refuse('quote amounts must be positive');
  if (q.amountIn > limits.maxAmountIn) refuse('quote.amount_in is above the maker cap');
  if (q.amountOut > limits.maxAmountOut) refuse('quote.amount_out is above the maker cap');
  if (q.nonce < 0n || q.nonce > 18446744073709551615n) refuse('quote.nonce is not a u64');
  if (q.expiryLedger <= limits.latestLedger) refuse('quote is already expired');
  if (q.expiryLedger > limits.latestLedger + limits.maxTtlLedgers) {
    refuse('quote.expiry_ledger is further out than the maker allows');
  }

  const root: any = d.entry.rootInvocation;
  const subs: any[] = Array.isArray(root.subInvocations) ? root.subInvocations : [];
  if (subs.length !== 1) {
    refuse(`entry carries ${subs.length} sub-invocations, expected exactly 1 (the delivery transfer)`);
  }
  const sf = contractFn(subs[0], 'sub-invocation');
  if (sf.contract !== q.tokenOut) refuse('sub-invocation is on a contract other than token_out');
  if (sf.name !== 'transfer') refuse(`sub-invocation authorizes ${sf.name}, expected transfer`);
  if (sf.args.length !== 3) refuse('transfer sub-invocation must have exactly 3 arguments');
  if (scAddress(sf.args[0], 'transfer.from') !== q.maker) refuse('transfer.from is not this maker');
  if (scAddress(sf.args[1], 'transfer.to') !== q.taker) refuse('transfer.to is not the taker');
  if (scI128(sf.args[2], 'transfer.amount') !== q.amountOut) refuse('transfer.amount differs from quote.amount_out');
  const nested = Array.isArray(subs[0].subInvocations) ? subs[0].subInvocations.length : 0;
  if (nested !== 0) refuse('delivery transfer carries nested sub-invocations');

  return { entry: d.entry, quote: q };
}

// ── Local price bounds ───────────────────────────────────────────────

/**
 * A pair this maker is willing to quote, pinned by CONTRACT ADDRESS and
 * decimals (symbols and decimals in a request come from the API and
 * are not trusted), with the most token_out it will ever deliver per
 * unit of token_in.
 */
export interface PriceBound {
  tokenIn: string;
  tokenOut: string;
  decimalsIn: number;
  decimalsOut: number;
  /** Display units of token_out per 1 display unit of token_in. */
  maxOutPerIn: string;
}

const RATE_SCALE = 12;

function decimalToScaled(s: string, scale: number): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(s).trim());
  if (!m) refuse(`"${s}" is not a plain decimal number`);
  const frac = (m[2] ?? '').slice(0, scale).padEnd(scale, '0');
  return BigInt(m[1]) * 10n ** BigInt(scale) + BigInt(frac);
}

export function parsePriceBounds(json: string): PriceBound[] {
  if (!json.trim()) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    refuse('RFQ_PRICE_BOUNDS is not valid JSON');
  }
  if (!Array.isArray(raw)) refuse('RFQ_PRICE_BOUNDS must be a JSON array');
  return raw.map((b: any, i) => {
    const dec = (x: unknown) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 18;
    if (!/^C[A-Z2-7]{55}$/.test(b?.tokenIn) || !/^C[A-Z2-7]{55}$/.test(b?.tokenOut)) {
      refuse(`RFQ_PRICE_BOUNDS[${i}]: tokenIn/tokenOut must be contract addresses`);
    }
    if (!dec(b.decimalsIn) || !dec(b.decimalsOut)) refuse(`RFQ_PRICE_BOUNDS[${i}]: decimalsIn/decimalsOut must be 0..18`);
    const rate = decimalToScaled(String(b.maxOutPerIn), RATE_SCALE);
    if (rate <= 0n) refuse(`RFQ_PRICE_BOUNDS[${i}]: maxOutPerIn must be positive`);
    return {
      tokenIn: b.tokenIn,
      tokenOut: b.tokenOut,
      decimalsIn: b.decimalsIn,
      decimalsOut: b.decimalsOut,
      maxOutPerIn: String(b.maxOutPerIn),
    };
  });
}

export function findBound(bounds: PriceBound[], tokenIn: string, tokenOut: string): PriceBound | null {
  return bounds.find((b) => b.tokenIn === tokenIn && b.tokenOut === tokenOut) ?? null;
}

/** True when delivering `amountOut` for `amountIn` is within the bound. Exact integer math. */
export function withinBound(b: PriceBound, amountIn: bigint, amountOut: bigint): boolean {
  if (amountIn <= 0n || amountOut <= 0n) return false;
  const rate = decimalToScaled(b.maxOutPerIn, RATE_SCALE);
  // out/10^dOut <= rate * in/10^dIn
  return (
    amountOut * 10n ** BigInt(b.decimalsIn) * 10n ** BigInt(RATE_SCALE) <=
    rate * amountIn * 10n ** BigInt(b.decimalsOut)
  );
}

/** Display units → base units, exact. */
export function toBaseUnits(display: string, decimals: number): bigint {
  return decimalToScaled(display, decimals);
}

// ── Restock funding transaction ──────────────────────────────────────

export interface RestockTxPolicy {
  /** The maker wallet; must be the transaction source and every op source. */
  maker: string;
  /** Asset being spent, "CODE:ISSUER" or "native". */
  sourceAsset: string;
  /** Most of the source asset one funding transaction may move, display units. */
  maxSpend: string;
  /**
   * Allow Soroban contract calls. Their effect cannot be bounded by
   * inspection here, so this is an explicit opt-in.
   */
  allowContractCalls: boolean;
}

/** Minimal structural view of a decoded classic transaction (stellar-sdk Transaction). */
export interface TxLike {
  source: string;
  operations: Array<Record<string, any>>;
  innerTransaction?: unknown;
}

function assetId(a: any): string {
  if (!a) return '';
  if (typeof a.isNative === 'function' && a.isNative()) return 'native';
  return `${a.code}:${a.issuer}`;
}

/**
 * Inspect a funding transaction prepared by the issuer's API before the
 * maker signs it. The expected shape is: the maker pays the configured
 * source asset to the issuer's funding address. Enforced:
 *
 *   - not a fee-bump; transaction source and every operation source = maker
 *   - only `payment` operations (plus `invokeHostFunction` if opted in)
 *   - every payment is in the configured source asset
 *   - payments total at most `maxSpend`
 *
 * NOT enforced: the payment destination. The issuer's funding address
 * is supplied by the same API that prepares the transaction, so there
 * is nothing local to compare it with; the loss if that API is
 * compromised is bounded to `maxSpend` of the source asset per
 * transaction. Account-level operations (setOptions, accountMerge,
 * changeTrust, …) are always refused.
 */
export function inspectRestockTx(tx: TxLike, policy: RestockTxPolicy): void {
  if (tx.innerTransaction !== undefined) refuse('funding transaction is a fee-bump');
  if (tx.source !== policy.maker) refuse('funding transaction source is not the maker wallet');
  if (!Array.isArray(tx.operations) || tx.operations.length === 0) refuse('funding transaction has no operations');
  const cap = decimalToScaled(policy.maxSpend, 7);
  let spent = 0n;
  for (const op of tx.operations) {
    if (op.source && op.source !== policy.maker) refuse('an operation has a source other than the maker wallet');
    if (op.type === 'payment') {
      if (assetId(op.asset) !== policy.sourceAsset) refuse(`payment in ${assetId(op.asset)}, expected ${policy.sourceAsset}`);
      spent += decimalToScaled(String(op.amount), 7);
    } else if (op.type === 'invokeHostFunction') {
      if (!policy.allowContractCalls) {
        refuse('funding transaction calls a contract; set RESTOCK_ALLOW_CONTRACT_CALLS=1 to permit (effect is not bounded by inspection)');
      }
    } else {
      refuse(`funding transaction contains a ${op.type} operation`);
    }
  }
  if (spent > cap) refuse(`funding transaction spends more than the ${policy.maxSpend} cap`);
}
