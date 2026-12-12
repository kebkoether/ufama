/**
 * AXIS venue — unit tests. Covers what reaches a transaction a user
 * signs: validation of the API's route, the order-id wire encoding the
 * adapter contract decodes, the Router segment/leg encoding with venue
 * data, quoting behaviour against a fake API, and footprint completion
 * against a fake ledger.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  Address,
  Keypair,
  SorobanDataBuilder,
  StrKey,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  AxisAdapter,
  decodeAxisOrders,
  encodeAxisOrders,
  parseAxisDirectRoute,
} from './axis.js';
import { StellarClient } from '../stellar/client.js';
import {
  allowanceLedgerKey,
  completeAxisFootprint,
  instanceLedgerKey,
  orderLedgerKey,
} from './axis-footprint.js';

const cid = (n: number) => StrKey.encodeContract(new Uint8Array(32).fill(n));
const AXIS = cid(9);
const ADAPTER = cid(8);
const A = cid(1);
const B = cid(2);
const C = cid(3);
const TRADER = Keypair.random().publicKey();

const route = (over: Record<string, unknown> = {}) => ({
  sold: '999',
  bought: '500',
  path: [{ selling: A, buying: B, orders: ['11', '12'] }],
  ...over,
});

describe('parseAxisDirectRoute', () => {
  it('accepts a well-formed direct route', () => {
    expect(parseAxisDirectRoute(route(), A, B, 1000n)).toEqual({
      sold: 999n,
      bought: 500n,
      orders: [11n, 12n],
    });
  });

  it.each([
    ['sold above the requested input', route({ sold: '1001' })],
    ['zero output', route({ bought: '0' })],
    ['non-decimal amount', route({ bought: '5e2' })],
    ['numeric (not string) amount', route({ bought: 500 })],
    ['wrong selling asset', route({ path: [{ selling: C, buying: B, orders: ['1'] }] })],
    ['wrong buying asset', route({ path: [{ selling: A, buying: C, orders: ['1'] }] })],
    [
      'a multi-hop route (multi-hop composes in the Router)',
      route({
        path: [
          { selling: A, buying: C, orders: ['1'] },
          { selling: C, buying: B, orders: ['2'] },
        ],
      }),
    ],
    ['no orders', route({ path: [{ selling: A, buying: B, orders: [] }] })],
    ['order id over u128', route({ path: [{ selling: A, buying: B, orders: [(1n << 128n).toString()] }] })],
    ['negative order id', route({ path: [{ selling: A, buying: B, orders: ['-1'] }] })],
    ['duplicate order id', route({ path: [{ selling: A, buying: B, orders: ['4', '4'] }] })],
    [
      'more than 20 orders',
      route({ path: [{ selling: A, buying: B, orders: Array.from({ length: 21 }, (_, i) => String(i + 1)) }] }),
    ],
    ['missing path', { sold: '1', bought: '1' }],
  ])('rejects %s', (_name, raw) => {
    expect(parseAxisDirectRoute(raw, A, B, 1000n)).toBeNull();
  });
});

describe('order id wire format', () => {
  it('is 16-byte big-endian per id and round-trips the full u128 range', () => {
    const ids = [0n, 1n, 117395927289156889790371802560882327993n, (1n << 128n) - 1n];
    const buf = encodeAxisOrders(ids);
    expect(buf.length).toBe(64);
    expect(buf.subarray(16, 32).toString('hex')).toBe('00000000000000000000000000000001');
    // same bytes the testnet adapter decoded (2026-12-10 swap)
    expect(encodeAxisOrders([70446197702639101881853066196400193302n]).toString('hex')).toBe(
      '34ff71b4a014b406cd335dbbc997bf16'
    );
    expect(decodeAxisOrders(buf)).toEqual(ids);
  });
});

describe('Router encoders with venue data', () => {
  afterEach(() => {
    StellarClient.routerVenueData = false;
  });
  const seg = { venueId: 5, amountIn: 10n, minAmountOut: 9n, data: Buffer.from([1, 2]) };

  it('omits data for a pre-v1.3 Router (struct must match exactly)', () => {
    const [m] = scValToNative(StellarClient.toRouteSegments([seg]));
    expect(Object.keys(m)).toEqual(['amount_in', 'min_amount_out', 'venue_id']);
  });

  it('sends data (empty when a leg has none) for a v1.3 Router, keys sorted', () => {
    StellarClient.routerVenueData = true;
    const v = StellarClient.toRouteSegments([seg, { venueId: 1, amountIn: 1n, minAmountOut: 0n }]) as any;
    expect(v.vec[0].map.map((e: any) => String(e.key.sym))).toEqual([
      'amount_in',
      'data',
      'min_amount_out',
      'venue_id',
    ]);
    const [a, b] = scValToNative(v);
    expect(Buffer.from(a.data)).toEqual(Buffer.from([1, 2]));
    expect(b.data.length).toBe(0);

    const hops = StellarClient.toPathHops([
      { tokenOut: B, legs: [{ venueId: 5, weightBps: 10_000, minAmountOut: 0n, data: Buffer.from([7]) }] },
    ]) as any;
    expect(hops.vec[0].map[0].val.vec[0].map.map((e: any) => String(e.key.sym))).toEqual([
      'data',
      'min_amount_out',
      'venue_id',
      'weight_bps',
    ]);
  });

  it('never sends data to TwapBook, whose RouteSegment has no such field', () => {
    StellarClient.routerVenueData = true;
    const [m] = scValToNative(StellarClient.toRouteSegments([seg], 'twap'));
    expect(Object.keys(m)).toEqual(['amount_in', 'min_amount_out', 'venue_id']);
  });
});

describe('AxisAdapter (backend venue)', () => {
  function fakeApi(handlers: {
    contract?: () => unknown;
    quote?: (amount: bigint, url: URL) => unknown;
    fail?: boolean;
  }) {
    const calls: string[] = [];
    const fetchFn = (async (url: string) => {
      calls.push(url);
      if (handlers.fail) throw new Error('fetch failed');
      const u = new URL(url);
      const body =
        u.pathname === '/contract'
          ? (handlers.contract ?? (() => ({ address: AXIS, frozen: false, markets: [{ base: A, quote: B }] })))()
          : handlers.quote!(BigInt(u.searchParams.get('amount')!), u);
      return { ok: true, json: async () => body } as any;
    }) as unknown as typeof fetch;
    const venue = new AxisAdapter({
      adapterContractId: ADAPTER,
      axisContractId: AXIS,
      apiUrl: 'https://axis.test/',
      stellar: {} as any,
      fetchFn,
    });
    return { venue, calls };
  }
  const ok = (sold: bigint, bought: bigint, orders = ['1', '2']) => ({
    status: 'success',
    paths: [{ sold: sold.toString(), bought: bought.toString(), path: [{ selling: A, buying: B, orders }] }],
  });

  it('quotes direct markets only and is a Router-executable, data-carrying venue', async () => {
    const { venue, calls } = fakeApi({ quote: (amt) => ok(amt, amt / 2n) });
    expect(venue.executable).toBe(true);
    expect(venue.needsVenueData).toBe(true);
    expect(await venue.isAvailable()).toBe(true);
    expect((await venue.getQuote(A, B, 1000n)).amountOut).toBe(500n);
    expect((await venue.getQuote(B, A, 1000n)).amountOut).toBe(0n); // fake only fills A→B
    const q = calls.find((c) => c.includes('/quote'))!;
    expect(new URL(q).searchParams.get('direct')).toBe('true');
    expect(new URL(q).searchParams.get('direction')).toBe('strict_send');
    expect(venue.getMarkets()).toEqual([[A, B]]);
  });

  it('builds a leg carrying the order ids for the exact leg size', async () => {
    const { venue } = fakeApi({ quote: (amt) => ok(amt, amt / 2n, ['7', '9']) });
    const ins = await venue.buildSwapInstruction(A, B, 1000n, 495n);
    expect(ins.venueContractId).toBe(ADAPTER);
    expect(ins.venueId).toBe(5);
    expect(decodeAxisOrders(ins.data!)).toEqual([7n, 9n]);
  });

  it('refuses to build a leg AXIS can no longer fill at its floor', async () => {
    const { venue } = fakeApi({ quote: (amt) => ok(amt, amt / 2n) });
    await expect(venue.buildSwapInstruction(A, B, 1000n, 501n)).rejects.toThrow(/no longer fill/);
    const gone = fakeApi({ quote: () => ({ status: 'unfeasible', paths: [] }) });
    await expect(gone.venue.buildSwapInstruction(A, B, 1000n, 1n)).rejects.toThrow();
  });

  it('skips pairs with no open AXIS market without calling /quote', async () => {
    const { venue, calls } = fakeApi({ quote: (amt) => ok(amt, amt) });
    expect((await venue.getQuote(A, C, 1000n)).amountOut).toBe(0n);
    expect(calls.filter((c) => c.includes('/quote'))).toHaveLength(0);
  });

  it('is unavailable when frozen or when the API describes another contract', async () => {
    const frozen = fakeApi({
      contract: () => ({ address: AXIS, frozen: true, markets: [{ base: A, quote: B }] }),
      quote: (amt) => ok(amt, amt),
    });
    expect(await frozen.venue.isAvailable()).toBe(false);
    expect((await frozen.venue.getQuote(A, B, 1000n)).amountOut).toBe(0n);
    const other = fakeApi({
      contract: () => ({ address: cid(7), frozen: false, markets: [{ base: A, quote: B }] }),
      quote: (amt) => ok(amt, amt),
    });
    expect(await other.venue.isAvailable()).toBe(false);
    expect((await other.venue.status()).error).toMatch(/different contract/);
  });

  it('falls through to the next route when the first is malformed', async () => {
    const { venue } = fakeApi({
      quote: (amt) => ({
        status: 'success',
        paths: [
          { sold: (amt + 1n).toString(), bought: '999', path: [{ selling: A, buying: B, orders: ['1'] }] },
          { sold: amt.toString(), bought: '400', path: [{ selling: A, buying: B, orders: ['2'] }] },
        ],
      }),
    });
    expect((await venue.getQuote(A, B, 1000n)).amountOut).toBe(400n);
  });

  it('never throws and backs off when the API is unreachable', async () => {
    const { venue, calls } = fakeApi({ fail: true });
    expect((await venue.getQuote(A, B, 1000n)).amountOut).toBe(0n);
    const before = calls.length;
    expect((await venue.getQuote(A, B, 2000n)).amountOut).toBe(0n);
    expect(calls.length).toBe(before);
    expect(await venue.isAvailable()).toBe(false);
  });
});

describe('completeAxisFootprint', () => {
  // Non-SAC tokens (instance entries absent): only order + contract
  // entries can be declared — exactly the conservative path.
  const orderEntry = (id: bigint, owner: string) => ({
    key: orderLedgerKey(AXIS, id),
    val: {
      contractData: {
        val: xdr.ScVal.scvVec([
          Address.fromString(owner).toScVal(),
          Address.fromString(B).toScVal(),
          Address.fromString(A).toScVal(),
          nativeToScVal(5n, { type: 'i128' }),
        ]),
      },
    } as any,
  });

  it('declares listed orders the simulation did not cross and pays for them', async () => {
    const maker = Keypair.random().publicKey();
    const crossed = orderLedgerKey(AXIS, 1n);
    const data = new SorobanDataBuilder()
      .setFootprint([instanceLedgerKey(AXIS)], [crossed])
      .setResources(1_000_000, 100, 200)
      .setResourceFee('5000');
    const added = await completeAxisFootprint({
      data,
      contractId: AXIS,
      orderIds: [1n, 2n, 2n],
      passThrough: [B],
      receiver: TRADER,
      bought: B,
      loadEntries: async (keys) => {
        const have = [orderEntry(1n, maker), orderEntry(2n, maker)];
        const want = new Set(keys.map((k) => k.toXDR('base64')));
        return have.filter((e) => want.has(e.key.toXDR('base64')));
      },
    });
    expect(added).toBe(1); // order 2 only (order 1 already read-write)
    const rw = data.getReadWrite().map((k) => k.toXDR('base64'));
    expect(rw).toContain(orderLedgerKey(AXIS, 2n).toXDR('base64'));
    expect(new Set(rw).size).toBe(rw.length);
    const built: any = data.build();
    expect(BigInt(built.resourceFee.toString())).toBe(105_000n);
    expect(Number(built.resources.instructions)).toBe(3_000_000);
    expect(Number(built.resources.writeBytes)).toBe(520);
  });

  it('is a no-op when the simulation already covers every listed order', async () => {
    const data = new SorobanDataBuilder()
      .setFootprint([], [orderLedgerKey(AXIS, 1n)])
      .setResources(1, 1, 1)
      .setResourceFee('7');
    const added = await completeAxisFootprint({
      data,
      contractId: AXIS,
      orderIds: [1n],
      passThrough: [B],
      receiver: TRADER,
      bought: B,
      loadEntries: async () => [],
    });
    expect(added).toBe(0);
    expect((data.build() as any).resourceFee.toString()).toBe('7');
  });

  it('keys SAC allowances as temporary {from, spender} entries', () => {
    const k: any = allowanceLedgerKey(TRADER, A, AXIS);
    expect(k.type).toBe('contractData');
    expect(k.contractData.durability.name ?? String(k.contractData.durability)).toMatch(/temporary/i);
  });
});
