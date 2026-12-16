import { describe, it, expect } from 'vitest';
import { Account, Address, Asset, Keypair, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { quoteToScVal, QuoteFields } from './quote-xdr.js';
import {
  MakerRefusal,
  findBound,
  inspectRestockTx,
  parsePriceBounds,
  toBaseUnits,
  verifyMakerEntry,
  withinBound,
} from './maker-verify.js';

const RFQ = StrKey.encodeContract(Buffer.alloc(32, 7));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 9));
const USDC = StrKey.encodeContract(Buffer.alloc(32, 1));
const BOND = StrKey.encodeContract(Buffer.alloc(32, 2));
const maker = Keypair.random().publicKey();
const taker = Keypair.random().publicKey();
const thief = Keypair.random().publicKey();

const quote: QuoteFields = {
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
const expected = {
  maker,
  taker,
  tokenIn: USDC,
  tokenOut: BOND,
  amountIn: quote.amountIn,
  amountOut: quote.amountOut,
  maxNavDevBps: 50,
};
const limits = {
  latestLedger: 1_000_000,
  maxTtlLedgers: 120,
  maxAmountIn: 50_000_0000000n,
  maxAmountOut: 50_000_0000000n,
};

function inv(contract: string, fn: string, args: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args })
    ),
    subInvocations: subs,
  });
}
const transfer = (token: string, from: string, to: string, amount: bigint) =>
  inv(token, 'transfer', [new Address(from).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: 'i128' })]);

/** The unsigned entry the API hands back (recording-mode shape). */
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
const good = (q: QuoteFields = quote, subs = [transfer(q.tokenOut, q.maker, q.taker, q.amountOut)]) =>
  entry(inv(RFQ, 'settle_quote', [quoteToScVal(q)], subs));

const refusal = (fn: () => unknown, re: RegExp) => {
  expect(fn).toThrow(MakerRefusal);
  expect(fn).toThrow(re);
};

describe('verifyMakerEntry', () => {
  it('accepts exactly the quote the maker priced', () => {
    const v = verifyMakerEntry(good(), RFQ, expected, limits);
    expect(v.quote).toEqual(quote);
  });

  it('refuses another contract (the pinned id decides, not the entry)', () => {
    const e = entry(inv(OTHER, 'settle_quote', [quoteToScVal(quote)], [transfer(BOND, maker, taker, quote.amountOut)]));
    refusal(() => verifyMakerEntry(e, RFQ, expected, limits), /other than the RFQ/);
    refusal(() => verifyMakerEntry(good(), 'not-a-contract', expected, limits), /not pinned/);
  });

  it('refuses another function', () => {
    const e = entry(inv(RFQ, 'cancel_nonce', [quoteToScVal(quote)]));
    refusal(() => verifyMakerEntry(e, RFQ, expected, limits), /expected settle_quote/);
  });

  it('refuses a tampered amount_out, even with a matching transfer', () => {
    const q = { ...quote, amountOut: quote.amountOut * 10n };
    refusal(() => verifyMakerEntry(good(q), RFQ, expected, limits), /amount_out differs/);
  });

  it('refuses every other altered quote field', () => {
    const cases: Array<[Partial<QuoteFields>, RegExp]> = [
      [{ taker: thief }, /taker differs/],
      [{ tokenIn: BOND }, /token_in differs/],
      [{ tokenOut: USDC }, /token_out differs/],
      [{ amountIn: 1n }, /amount_in differs/],
      [{ maxNavDevBps: 0 }, /max_nav_dev_bps differs/],
    ];
    for (const [over, re] of cases) {
      refusal(() => verifyMakerEntry(good({ ...quote, ...over }), RFQ, expected, limits), re);
    }
  });

  it('refuses an entry for a different signer', () => {
    const q = { ...quote, maker: thief };
    const e = entry(inv(RFQ, 'settle_quote', [quoteToScVal(q)], [transfer(BOND, thief, taker, q.amountOut)]), thief);
    refusal(() => verifyMakerEntry(e, RFQ, expected, limits), /not for this maker/);
  });

  it('refuses a missing, extra or altered sub-invocation', () => {
    refusal(() => verifyMakerEntry(good(quote, []), RFQ, expected, limits), /0 sub-invocations/);
    const extra = [transfer(BOND, maker, taker, quote.amountOut), transfer(USDC, maker, thief, 1n)];
    refusal(() => verifyMakerEntry(good(quote, extra), RFQ, expected, limits), /2 sub-invocations/);
    refusal(() => verifyMakerEntry(good(quote, [transfer(BOND, maker, thief, quote.amountOut)]), RFQ, expected, limits), /transfer.to/);
    refusal(() => verifyMakerEntry(good(quote, [transfer(BOND, maker, taker, quote.amountOut + 1n)]), RFQ, expected, limits), /transfer.amount/);
    refusal(() => verifyMakerEntry(good(quote, [transfer(USDC, maker, taker, quote.amountOut)]), RFQ, expected, limits), /other than token_out/);
    const approve = inv(BOND, 'approve', [new Address(maker).toScVal(), new Address(thief).toScVal(), nativeToScVal(quote.amountOut, { type: 'i128' })]);
    refusal(() => verifyMakerEntry(good(quote, [approve]), RFQ, expected, limits), /expected transfer/);
    const nested = inv(
      BOND,
      'transfer',
      [new Address(maker).toScVal(), new Address(taker).toScVal(), nativeToScVal(quote.amountOut, { type: 'i128' })],
      [transfer(USDC, maker, thief, 1n)]
    );
    refusal(() => verifyMakerEntry(good(quote, [nested]), RFQ, expected, limits), /nested/);
  });

  it('refuses amounts over the caps', () => {
    refusal(() => verifyMakerEntry(good(), RFQ, expected, { ...limits, maxAmountOut: quote.amountOut - 1n }), /amount_out is above/);
    refusal(() => verifyMakerEntry(good(), RFQ, expected, { ...limits, maxAmountIn: quote.amountIn - 1n }), /amount_in is above/);
  });

  it('refuses an expired or far-dated quote', () => {
    refusal(() => verifyMakerEntry(good({ ...quote, expiryLedger: 1_000_000 }), RFQ, expected, limits), /already expired/);
    refusal(() => verifyMakerEntry(good({ ...quote, expiryLedger: 1_000_121 }), RFQ, expected, limits), /further out/);
  });

  it('refuses garbage', () => {
    refusal(() => verifyMakerEntry('not-xdr', RFQ, expected, limits), /not a valid/);
  });
});

describe('local price bounds', () => {
  const json = JSON.stringify([{ tokenIn: USDC, tokenOut: BOND, decimalsIn: 7, decimalsOut: 7, maxOutPerIn: '0.96' }]);
  const [b] = parsePriceBounds(json);

  it('finds a pair by contract address only', () => {
    expect(findBound([b], USDC, BOND)).toBe(b);
    expect(findBound([b], BOND, USDC)).toBeNull();
    expect(findBound([b], OTHER, BOND)).toBeNull();
  });

  it('allows up to the bound and refuses past it, exactly', () => {
    expect(withinBound(b, 1_000_0000000n, 960_0000000n)).toBe(true);
    expect(withinBound(b, 1_000_0000000n, 960_0000001n)).toBe(false);
    expect(withinBound(b, 1_000_0000000n, 0n)).toBe(false);
  });

  it('honours pinned decimals (8-decimal token out)', () => {
    const [btc] = parsePriceBounds(
      JSON.stringify([{ tokenIn: USDC, tokenOut: BOND, decimalsIn: 7, decimalsOut: 8, maxOutPerIn: '0.00001' }])
    );
    // 1,000 USDC -> at most 0.01 BTC = 1_000_000 base units at 8 decimals
    expect(withinBound(btc, 1_000_0000000n, 1_000_000n)).toBe(true);
    expect(withinBound(btc, 1_000_0000000n, 1_000_001n)).toBe(false);
  });

  it('rejects malformed config', () => {
    expect(() => parsePriceBounds('{')).toThrow(MakerRefusal);
    expect(() => parsePriceBounds('{}')).toThrow(/array/);
    expect(() => parsePriceBounds(JSON.stringify([{ tokenIn: 'USDC', tokenOut: BOND, decimalsIn: 7, decimalsOut: 7, maxOutPerIn: '1' }]))).toThrow(/contract addresses/);
    expect(() => parsePriceBounds(JSON.stringify([{ tokenIn: USDC, tokenOut: BOND, decimalsIn: 7, decimalsOut: 7, maxOutPerIn: '-1' }]))).toThrow(MakerRefusal);
    expect(() => parsePriceBounds(JSON.stringify([{ tokenIn: USDC, tokenOut: BOND, decimalsIn: 7, decimalsOut: 7, maxOutPerIn: '0' }]))).toThrow(/positive/);
    expect(parsePriceBounds('')).toEqual([]);
  });

  it('converts display units exactly', () => {
    expect(toBaseUnits('50000', 7)).toBe(50_000_0000000n);
    expect(toBaseUnits('0.5', 7)).toBe(5_000_000n);
  });
});

describe('inspectRestockTx', () => {
  const issuer = Keypair.random().publicKey();
  const usdc = new Asset('USDC', issuer);
  const policy = { maker, sourceAsset: `USDC:${issuer}`, maxSpend: '100', allowContractCalls: false };
  const pay = (over: Record<string, unknown> = {}) => ({ type: 'payment', asset: usdc, amount: '100.0000000', destination: 'GPOOL', ...over });

  it('accepts a payment of the source asset within the cap', () => {
    expect(() => inspectRestockTx({ source: maker, operations: [pay()] }, policy)).not.toThrow();
  });

  it('refuses a foreign source, fee-bump, or empty transaction', () => {
    refusal(() => inspectRestockTx({ source: thief, operations: [pay()] }, policy), /source is not the maker/);
    refusal(() => inspectRestockTx({ source: maker, operations: [pay({ source: thief })] }, policy), /operation has a source/);
    refusal(() => inspectRestockTx({ source: maker, operations: [pay()], innerTransaction: {} }, policy), /fee-bump/);
    refusal(() => inspectRestockTx({ source: maker, operations: [] }, policy), /no operations/);
  });

  it('refuses over-spend, another asset, and account-level operations', () => {
    refusal(() => inspectRestockTx({ source: maker, operations: [pay(), pay({ amount: '0.0000001' })] }, policy), /more than the 100 cap/);
    refusal(() => inspectRestockTx({ source: maker, operations: [pay({ asset: Asset.native() })] }, policy), /payment in native/);
    for (const type of ['setOptions', 'accountMerge', 'changeTrust', 'pathPaymentStrictSend', 'manageData']) {
      refusal(() => inspectRestockTx({ source: maker, operations: [{ type }] }, policy), new RegExp(type));
    }
  });

  it('reads a real decoded envelope the same way', () => {
    const kp = Keypair.random();
    const p = { ...policy, maker: kp.publicKey() };
    const build = (ops: xdr.Operation[]) => {
      const b = new TransactionBuilder(new Account(kp.publicKey(), '1'), { fee: '100', networkPassphrase: Networks.TESTNET });
      for (const o of ops) b.addOperation(o);
      return TransactionBuilder.fromXdr(b.setTimeout(60).build().toXDR(), Networks.TESTNET) as any;
    };
    const dest = Keypair.random().publicKey();
    expect(() => inspectRestockTx(build([Operation.payment({ destination: dest, asset: usdc, amount: '100' })]), p)).not.toThrow();
    refusal(() => inspectRestockTx(build([Operation.payment({ destination: dest, asset: usdc, amount: '100.0000001' })]), p), /cap/);
    refusal(() => inspectRestockTx(build([Operation.accountMerge({ destination: dest })]), p), /accountMerge/);
    refusal(
      () => inspectRestockTx(build([Operation.payment({ destination: dest, asset: usdc, amount: '1', source: thief })]), p),
      /operation has a source/
    );
  });

  it('refuses contract calls unless explicitly allowed', () => {
    const tx = { source: maker, operations: [{ type: 'invokeHostFunction' }] };
    refusal(() => inspectRestockTx(tx, policy), /RESTOCK_ALLOW_CONTRACT_CALLS/);
    expect(() => inspectRestockTx(tx, { ...policy, allowContractCalls: true })).not.toThrow();
  });
});
