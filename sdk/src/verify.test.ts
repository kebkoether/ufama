import { describe, it, expect } from 'vitest';
import { Address, Keypair, Networks, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { verifyQuoteEntry, QuoteEntryMismatch, ExpectedQuote } from './verify.js';
import { signVerifiedQuoteEntry } from './signing.js';

const RFQ = StrKey.encodeContract(Buffer.alloc(32, 7));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 9));
const USDC = StrKey.encodeContract(Buffer.alloc(32, 1));
const BOND = StrKey.encodeContract(Buffer.alloc(32, 2));
const makerKp = Keypair.random();
const maker = makerKp.publicKey();
const taker = Keypair.random().publicKey();
const thief = Keypair.random().publicKey();

interface Q {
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
const base: Q = {
  maker,
  taker,
  tokenIn: USDC,
  tokenOut: BOND,
  amountIn: 1_000_0000000n,
  amountOut: 950_0000000n,
  expiryLedger: 1_000_060,
  nonce: 77n,
  maxNavDevBps: 50,
};
const expected: ExpectedQuote = {
  maker,
  taker,
  tokenIn: USDC,
  tokenOut: BOND,
  amountIn: base.amountIn,
  amountOut: base.amountOut,
  maxNavDevBps: 50,
};

const e = (k: string, v: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v });
function quoteVal(q: Q, extra: xdr.ScMapEntry[] = []): xdr.ScVal {
  return xdr.ScVal.scvMap([
    e('amount_in', nativeToScVal(q.amountIn, { type: 'i128' })),
    e('amount_out', nativeToScVal(q.amountOut, { type: 'i128' })),
    e('expiry_ledger', nativeToScVal(q.expiryLedger, { type: 'u32' })),
    e('maker', new Address(q.maker).toScVal()),
    e('max_nav_dev_bps', nativeToScVal(q.maxNavDevBps, { type: 'u32' })),
    e('nonce', nativeToScVal(q.nonce, { type: 'u64' })),
    e('taker', new Address(q.taker).toScVal()),
    e('token_in', new Address(q.tokenIn).toScVal()),
    e('token_out', new Address(q.tokenOut).toScVal()),
    ...extra,
  ]);
}
function inv(contract: string, fn: string, args: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args })
    ),
    subInvocations: subs,
  });
}
const transfer = (token: string, from: string, to: string, amount: bigint, subs: xdr.SorobanAuthorizedInvocation[] = []) =>
  inv(token, 'transfer', [new Address(from).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: 'i128' })], subs);
function entry(root: xdr.SorobanAuthorizedInvocation, signerAddr = maker): string {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(signerAddr).toScAddress(),
        nonce: xdr.Int64.fromString('5') as any,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: root,
  }).toXDR('base64');
}
const good = (q: Q = base, subs = [transfer(q.tokenOut, q.maker, q.taker, q.amountOut)]) =>
  entry(inv(RFQ, 'settle_quote', [quoteVal(q)], subs));
const mismatch = (fn: () => unknown, re: RegExp) => {
  expect(fn).toThrow(QuoteEntryMismatch);
  expect(fn).toThrow(re);
};

describe('verifyQuoteEntry', () => {
  it('accepts exactly the quote the maker priced', () => {
    expect(verifyQuoteEntry(good(), RFQ, expected).quote).toEqual(base);
  });

  it('refuses the wrong contract, and an unpinned contract id', () => {
    const wrong = entry(inv(OTHER, 'settle_quote', [quoteVal(base)], [transfer(BOND, maker, taker, base.amountOut)]));
    mismatch(() => verifyQuoteEntry(wrong, RFQ, expected), /other than the pinned RFQ/);
    mismatch(() => verifyQuoteEntry(good(), '', expected), /pin the RFQ contract id/);
  });

  it('refuses the wrong function', () => {
    mismatch(() => verifyQuoteEntry(entry(inv(RFQ, 'cancel_nonce', [quoteVal(base)])), RFQ, expected), /expected settle_quote/);
  });

  it('refuses a tampered amount_out and every other altered field', () => {
    const cases: Array<[Partial<Q>, RegExp]> = [
      [{ amountOut: base.amountOut * 10n }, /amount_out differs/],
      [{ taker: thief }, /taker differs/],
      [{ tokenIn: BOND }, /token_in differs/],
      [{ tokenOut: USDC }, /token_out differs/],
      [{ amountIn: 1n }, /amount_in differs/],
      [{ maxNavDevBps: 0 }, /max_nav_dev_bps differs/],
    ];
    for (const [over, re] of cases) mismatch(() => verifyQuoteEntry(good({ ...base, ...over }), RFQ, expected), re);
  });

  it('refuses a struct with extra fields', () => {
    const fat = entry(
      inv(RFQ, 'settle_quote', [quoteVal(base, [e('zzz', xdr.ScVal.scvU32(1))])], [transfer(BOND, maker, taker, base.amountOut)])
    );
    mismatch(() => verifyQuoteEntry(fat, RFQ, expected), /exactly the expected fields/);
  });

  it('refuses credentials for another address', () => {
    mismatch(() => verifyQuoteEntry(entry(inv(RFQ, 'settle_quote', [quoteVal(base)]), thief), RFQ, expected), /other than this maker/);
  });

  it('refuses a missing, extra or altered sub-invocation', () => {
    mismatch(() => verifyQuoteEntry(good(base, []), RFQ, expected), /0 sub-invocations/);
    mismatch(
      () => verifyQuoteEntry(good(base, [transfer(BOND, maker, taker, base.amountOut), transfer(USDC, maker, thief, 1n)]), RFQ, expected),
      /2 sub-invocations/
    );
    mismatch(() => verifyQuoteEntry(good(base, [transfer(BOND, maker, thief, base.amountOut)]), RFQ, expected), /transfer.to/);
    mismatch(() => verifyQuoteEntry(good(base, [transfer(BOND, maker, taker, base.amountOut + 1n)]), RFQ, expected), /transfer.amount/);
    mismatch(() => verifyQuoteEntry(good(base, [transfer(USDC, maker, taker, base.amountOut)]), RFQ, expected), /other than token_out/);
    const approve = inv(BOND, 'approve', [new Address(maker).toScVal(), new Address(thief).toScVal(), nativeToScVal(1n, { type: 'i128' })]);
    mismatch(() => verifyQuoteEntry(good(base, [approve]), RFQ, expected), /expected transfer/);
    mismatch(
      () => verifyQuoteEntry(good(base, [transfer(BOND, maker, taker, base.amountOut, [transfer(USDC, maker, thief, 1n)])]), RFQ, expected),
      /nested/
    );
  });

  it('enforces caps and expiry bounds', () => {
    mismatch(() => verifyQuoteEntry(good(), RFQ, expected, { maxAmountOut: base.amountOut - 1n }), /amount_out is above/);
    mismatch(() => verifyQuoteEntry(good(), RFQ, expected, { maxAmountIn: base.amountIn - 1n }), /amount_in is above/);
    mismatch(() => verifyQuoteEntry(good(), RFQ, expected, { maxExpiryLedger: base.expiryLedger - 1 }), /further out/);
    mismatch(() => verifyQuoteEntry(good(), RFQ, expected, { minExpiryLedger: base.expiryLedger + 1 }), /already expired/);
  });

  it('accepts any in-range band only when the maker did not choose one', () => {
    const { maxNavDevBps: _drop, ...loose } = expected;
    expect(verifyQuoteEntry(good({ ...base, maxNavDevBps: 25 }), RFQ, loose).quote.maxNavDevBps).toBe(25);
    mismatch(() => verifyQuoteEntry(good({ ...base, maxNavDevBps: 501 }), RFQ, loose), /above the contract maximum/);
  });

  it('refuses garbage', () => {
    mismatch(() => verifyQuoteEntry('not-xdr', RFQ, expected), /not a valid/);
  });
});

describe('signVerifiedQuoteEntry', () => {
  it('signs a verified entry until the expiry inside it', async () => {
    const signed = await signVerifiedQuoteEntry(good(), makerKp, RFQ, expected, {}, Networks.TESTNET);
    const back = xdr.SorobanAuthorizationEntry.fromXDR(signed, 'base64');
    const ac: any = (back.credentials as any).address;
    expect(Number(ac.signatureExpirationLedger)).toBe(base.expiryLedger);
    expect((ac.signature as any).type).not.toBe('scvVoid');
  });

  it('throws without signing when the entry differs', async () => {
    let called = false;
    const cb = async () => {
      called = true;
      return new Uint8Array(64);
    };
    await expect(
      signVerifiedQuoteEntry(good({ ...base, amountOut: base.amountOut + 1n }), cb as any, RFQ, expected, {}, Networks.TESTNET)
    ).rejects.toBeInstanceOf(QuoteEntryMismatch);
    expect(called).toBe(false);
  });
});
