/**
 * Verification of the authorization entry a maker is asked to sign.
 *
 * `rfq.prepare` returns an unsigned SorobanAuthorizationEntry built by
 * the API. A signature on that entry authorizes whatever it encodes, so
 * a maker must never sign it on trust: a compromised or buggy API could
 * otherwise obtain a signature over a different contract, a different
 * function, a different price, or extra token movements.
 *
 * `verifyQuoteEntry` decodes the entry and checks every part of it
 * against what the maker itself decided to quote. It is pure (no
 * network) and throws `QuoteEntryMismatch` with a specific reason.
 *
 * What a valid entry is, exactly (contracts/rfq `settle_quote`):
 *
 *   credentials : address credentials for the maker
 *   root        : RFQ contract . settle_quote(Quote)
 *   sub         : exactly one — tokenOut . transfer(maker, taker, amountOut)
 *
 * Nothing else is ever needed from the maker, so anything else is refused.
 */

import { Address, scValToNative, xdr } from '@stellar/stellar-sdk';

/** The contract's own ceiling on Quote.max_nav_dev_bps. */
export const MAX_NAV_BAND_BPS = 500;
const U64_MAX = 18446744073709551615n;
const QUOTE_KEYS = [
  'amount_in',
  'amount_out',
  'expiry_ledger',
  'maker',
  'max_nav_dev_bps',
  'nonce',
  'taker',
  'token_in',
  'token_out',
];

export class QuoteEntryMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuoteEntryMismatch';
  }
}

/** The quote as encoded inside the entry. */
export interface DecodedQuote {
  maker: string;
  taker: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  amountOut: bigint;
  expiryLedger: number;
  nonce: bigint;
  maxNavDevBps: number;
}

/** What the maker decided to quote — built from its OWN values. */
export interface ExpectedQuote {
  maker: string;
  taker: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  amountOut: bigint;
  /**
   * NAV band the maker asked for. Omit only if the maker let the API
   * choose it; the entry is then accepted with any band up to the
   * contract maximum (the band can only make settlement stricter — it
   * never changes the amounts the maker delivers or receives).
   */
  maxNavDevBps?: number;
}

export interface VerifyLimits {
  /** Refuse quotes that stay valid past this ledger (latest ledger + your max TTL). */
  maxExpiryLedger?: number;
  /** Refuse quotes that are already expired at this ledger. */
  minExpiryLedger?: number;
  /** Hard cap on token_in the maker receives, base units. */
  maxAmountIn?: bigint;
  /** Hard cap on token_out the maker delivers, base units. */
  maxAmountOut?: bigint;
}

function fail(reason: string): never {
  throw new QuoteEntryMismatch(reason);
}

function addressCredentials(entry: xdr.SorobanAuthorizationEntry): any | null {
  const cred: any = entry.credentials;
  if (cred?.type === 'sorobanCredentialsAddress') return cred.address;
  if (cred?.type === 'sorobanCredentialsAddressV2') return cred.addressV2;
  return null;
}

function contractFn(inv: any, what: string): { contract: string; name: string; args: xdr.ScVal[] } {
  if (inv?.function?.type !== 'sorobanAuthorizedFunctionTypeContractFn') {
    fail(`${what} is not a contract function invocation`);
  }
  const cf = inv.function.contractFn;
  return {
    contract: Address.fromScAddress(cf.contractAddress).toString(),
    name: String(cf.functionName?.toString?.() ?? cf.functionName),
    args: (cf.args ?? []) as xdr.ScVal[],
  };
}

function quoteFromScVal(v: xdr.ScVal): DecodedQuote {
  let n: Record<string, unknown>;
  try {
    n = scValToNative(v) as Record<string, unknown>;
  } catch {
    fail('quote argument could not be decoded');
  }
  if (!n || typeof n !== 'object' || Array.isArray(n)) fail('quote argument is not a struct');
  const keys = Object.keys(n).sort();
  if (keys.length !== QUOTE_KEYS.length || keys.some((k, i) => k !== QUOTE_KEYS[i])) {
    fail('quote struct does not have exactly the expected fields');
  }
  const addr = (k: string) => {
    const s = n[k];
    if (typeof s !== 'string' || !/^[GC][A-Z2-7]{55}$/.test(s)) fail(`quote.${k} is not an address`);
    return s as string;
  };
  const big = (k: string) => {
    const x = n[k];
    if (typeof x !== 'bigint' && typeof x !== 'number') fail(`quote.${k} is not an integer`);
    return BigInt(x as bigint | number);
  };
  const u32 = (k: string) => {
    const x = Number(n[k]);
    if (!Number.isInteger(x) || x < 0 || x > 0xffffffff) fail(`quote.${k} is not a u32`);
    return x;
  };
  return {
    maker: addr('maker'),
    taker: addr('taker'),
    tokenIn: addr('token_in'),
    tokenOut: addr('token_out'),
    amountIn: big('amount_in'),
    amountOut: big('amount_out'),
    expiryLedger: u32('expiry_ledger'),
    nonce: big('nonce'),
    maxNavDevBps: u32('max_nav_dev_bps'),
  };
}

function scAddress(v: xdr.ScVal, what: string): string {
  try {
    const s = scValToNative(v);
    if (typeof s === 'string' && /^[GC][A-Z2-7]{55}$/.test(s)) return s;
  } catch {
    /* fall through */
  }
  return fail(`${what} is not an address`);
}

function scI128(v: xdr.ScVal, what: string): bigint {
  const any = v as any;
  const kind = any?.type ?? (typeof any?.switch === 'function' ? any.switch().name : undefined);
  if (kind !== 'scvI128') fail(`${what} is not an i128`);
  return BigInt(scValToNative(v) as bigint);
}

export interface VerifiedQuoteEntry {
  /** The parsed entry, safe to hand to the signer. */
  entry: xdr.SorobanAuthorizationEntry;
  /** The quote exactly as the signature will commit to it. */
  quote: DecodedQuote;
}

/**
 * Decode `entryXdr` and check it authorizes exactly the quote in
 * `expected` on `rfqContractId` and nothing more. Throws
 * `QuoteEntryMismatch` otherwise.
 *
 * `rfqContractId` MUST come from your own configuration (pin it), not
 * from an API response.
 */
export function verifyQuoteEntry(
  entryXdr: string,
  rfqContractId: string,
  expected: ExpectedQuote,
  limits: VerifyLimits = {}
): VerifiedQuoteEntry {
  if (typeof rfqContractId !== 'string' || !/^C[A-Z2-7]{55}$/.test(rfqContractId)) {
    fail('rfqContractId is not a contract address — pin the RFQ contract id locally');
  }
  if (typeof entryXdr !== 'string' || entryXdr.length === 0 || entryXdr.length > 20_000) {
    fail('auth entry is not a base64 SorobanAuthorizationEntry');
  }
  let entry: xdr.SorobanAuthorizationEntry;
  try {
    entry = xdr.SorobanAuthorizationEntry.fromXDR(entryXdr, 'base64');
  } catch {
    fail('auth entry is not a valid SorobanAuthorizationEntry');
  }

  // Credentials: the maker's own address, nothing else.
  const ac = addressCredentials(entry);
  if (!ac) fail('auth entry must carry address credentials');
  const signerAddr = Address.fromScAddress(ac.address).toString();
  if (signerAddr !== expected.maker) fail('auth entry is for an address other than this maker');

  // Root: RFQ.settle_quote(quote).
  const root: any = entry.rootInvocation;
  const rf = contractFn(root, 'auth entry root');
  if (rf.contract !== rfqContractId) fail('auth entry targets a contract other than the pinned RFQ contract');
  if (rf.name !== 'settle_quote') fail(`auth entry authorizes ${rf.name}, expected settle_quote`);
  if (rf.args.length !== 1) fail('settle_quote takes exactly one argument');
  const quote = quoteFromScVal(rf.args[0]);

  // Every field the maker decided.
  if (quote.maker !== expected.maker) fail('quote.maker is not this maker');
  if (quote.taker !== expected.taker) fail('quote.taker differs from the request');
  if (quote.taker === quote.maker) fail('quote.taker equals quote.maker');
  if (quote.tokenIn !== expected.tokenIn) fail('quote.token_in differs from the request');
  if (quote.tokenOut !== expected.tokenOut) fail('quote.token_out differs from the request');
  if (quote.amountIn !== expected.amountIn) fail('quote.amount_in differs from the request');
  if (quote.amountOut !== expected.amountOut) fail('quote.amount_out differs from the price this maker set');
  if (quote.amountIn <= 0n || quote.amountOut <= 0n) fail('quote amounts must be positive');
  if (expected.maxNavDevBps !== undefined) {
    if (quote.maxNavDevBps !== expected.maxNavDevBps) fail('quote.max_nav_dev_bps differs from the band this maker asked for');
  } else if (quote.maxNavDevBps > MAX_NAV_BAND_BPS) {
    fail('quote.max_nav_dev_bps is above the contract maximum');
  }

  // Fields the API chooses: bound them.
  if (quote.nonce < 0n || quote.nonce > U64_MAX) fail('quote.nonce is not a u64');
  if (quote.expiryLedger <= 0) fail('quote.expiry_ledger is not set');
  if (limits.minExpiryLedger !== undefined && quote.expiryLedger < limits.minExpiryLedger) {
    fail('quote is already expired');
  }
  if (limits.maxExpiryLedger !== undefined && quote.expiryLedger > limits.maxExpiryLedger) {
    fail('quote.expiry_ledger is further out than this maker allows');
  }
  if (limits.maxAmountIn !== undefined && quote.amountIn > limits.maxAmountIn) {
    fail('quote.amount_in is above this maker\'s cap');
  }
  if (limits.maxAmountOut !== undefined && quote.amountOut > limits.maxAmountOut) {
    fail('quote.amount_out is above this maker\'s cap');
  }

  // Sub-invocations: exactly the delivery leg.
  const subs: any[] = Array.isArray(root.subInvocations) ? root.subInvocations : [];
  if (subs.length !== 1) fail(`auth entry carries ${subs.length} sub-invocations, expected exactly 1 (the delivery transfer)`);
  const sf = contractFn(subs[0], 'sub-invocation');
  if (sf.contract !== quote.tokenOut) fail('sub-invocation is on a contract other than token_out');
  if (sf.name !== 'transfer') fail(`sub-invocation authorizes ${sf.name}, expected transfer`);
  if (sf.args.length !== 3) fail('transfer sub-invocation must have exactly 3 arguments');
  if (scAddress(sf.args[0], 'transfer.from') !== quote.maker) fail('transfer.from is not this maker');
  if (scAddress(sf.args[1], 'transfer.to') !== quote.taker) fail('transfer.to is not the taker');
  if (scI128(sf.args[2], 'transfer.amount') !== quote.amountOut) fail('transfer.amount differs from quote.amount_out');
  const nested = Array.isArray(subs[0].subInvocations) ? subs[0].subInvocations.length : 0;
  if (nested !== 0) fail('delivery transfer carries nested sub-invocations');

  return { entry, quote };
}
