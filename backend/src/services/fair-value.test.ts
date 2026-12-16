/**
 * Oracle-reference provenance (review Q2): the "vs oracle" cost figure
 * must travel with the source and age of the feeds behind it, and be
 * flagged when either feed is stale. No RPC — the Stellar client is faked.
 */
import { describe, it, expect } from 'vitest';
import { scValToNative } from '@stellar/stellar-sdk';
import { FairValueService, ORACLE_STALE_AFTER_S } from './fair-value.js';

const REDSTONE = 'CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF';
const USDC = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';
const TESOURO = 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA';
const NOW_S = 1_800_000_000;

type Feed = { price: bigint; timestamp?: bigint } | null;

/** USDC answers on Reflector (14 dp); the RWA only on RedStone (8 dp). */
function service(feeds: { usdcReflector: Feed; rwaRedstone: Feed }) {
  const stellar = {
    async simulateAndParse(oracle: string, _method: string, args: any[]) {
      const [, id] = scValToNative(args[0]) as [string, string];
      // RedStone is address-keyed and covers only the RWA here;
      // Reflector is symbol-keyed and covers only USDC.
      if (oracle === REDSTONE) return id === TESOURO ? feeds.rwaRedstone : null;
      return id === 'USDC' ? feeds.usdcReflector : null;
    },
  };
  return new FairValueService(stellar as any);
}

const opts = {
  tokenInSac: USDC,
  tokenOutSac: TESOURO,
  symbolIn: 'USDC',
  symbolOut: 'TESOURO',
  amountIn: 250_0000000n,
  netAmountOut: 1_099_6908103n,
  decimalsIn: 7,
  decimalsOut: 7,
};

const reflector = (price: number, ageS: number): Feed => ({
  price: BigInt(Math.round(price * 1e14)),
  timestamp: BigInt(NOW_S - ageS),
});
const redstone = (price: number, ageS: number, ms = false): Feed => ({
  price: BigInt(Math.round(price * 1e8)),
  timestamp: BigInt(ms ? (NOW_S - ageS) * 1000 : NOW_S - ageS),
});

describe('FairValueService.vsOracle', () => {
  it('returns the cost with each feed source and the age of the older feed', async () => {
    const svc = service({ usdcReflector: reflector(1, 120), rwaRedstone: redstone(0.2258, 3600) });
    const ref = await svc.vsOracle(opts, NOW_S * 1000);
    expect(ref).not.toBeNull();
    // fair = 250 / 0.2258 = 1107.1745…; received 1099.6908 → ~67.6 bps
    expect(ref!.bps).toBeCloseTo(67.6, 1);
    expect(ref!.in).toEqual({ source: 'reflector', ageSeconds: 120, stale: false });
    expect(ref!.out).toEqual({ source: 'redstone', ageSeconds: 3600, stale: false });
    expect(ref!.ageSeconds).toBe(3600);
    expect(ref!.stale).toBe(false);
    // the bare number is unchanged for existing callers
    expect(await svc.vsOracleBps(opts)).toBe(ref!.bps);
  });

  it('flags the reference stale when a feed is past its threshold', async () => {
    const svc = service({
      usdcReflector: reflector(1, ORACLE_STALE_AFTER_S.reflector + 1),
      rwaRedstone: redstone(0.2258, 60),
    });
    const ref = await svc.vsOracle(opts, NOW_S * 1000);
    expect(ref!.in.stale).toBe(true);
    expect(ref!.out.stale).toBe(false);
    expect(ref!.stale).toBe(true);
  });

  it('a RedStone RWA feed inside its heartbeat window is not stale', async () => {
    const svc = service({ usdcReflector: reflector(1, 60), rwaRedstone: redstone(0.2258, 20 * 3600) });
    const ref = await svc.vsOracle(opts, NOW_S * 1000);
    expect(ref!.out.ageSeconds).toBe(20 * 3600);
    expect(ref!.stale).toBe(false);
    const old = service({ usdcReflector: reflector(1, 60), rwaRedstone: redstone(0.2258, 26 * 3600) });
    expect((await old.vsOracle(opts, NOW_S * 1000))!.stale).toBe(true);
  });

  it('normalizes millisecond timestamps', async () => {
    const svc = service({ usdcReflector: reflector(1, 60), rwaRedstone: redstone(0.2258, 300, true) });
    expect((await svc.vsOracle(opts, NOW_S * 1000))!.out.ageSeconds).toBe(300);
  });

  it('a feed with no timestamp has unknown age and is treated as stale', async () => {
    const svc = service({
      usdcReflector: reflector(1, 60),
      rwaRedstone: { price: 22_580_000n },
    });
    const ref = await svc.vsOracle(opts, NOW_S * 1000);
    expect(ref!.out).toEqual({ source: 'redstone', ageSeconds: null, stale: true });
    expect(ref!.ageSeconds).toBeNull();
    expect(ref!.stale).toBe(true);
  });

  it('returns null when either token has no feed', async () => {
    const svc = service({ usdcReflector: reflector(1, 60), rwaRedstone: null });
    expect(await svc.vsOracle(opts, NOW_S * 1000)).toBeNull();
    expect(await svc.vsOracleBps(opts)).toBeNull();
  });
});
