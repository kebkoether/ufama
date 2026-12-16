/**
 * Reference RFQ maker bot.
 *
 * Listens to the ufama RFQ stream, prices every request at NAV ± a
 * configured spread, asks the API to build the Soroban authorization
 * entry, DECODES AND VERIFIES that entry against its own numbers, signs
 * it locally with the maker key, and posts the signed entry back as a
 * firm quote. The API never sees the key.
 *
 * Trust boundary. The API is not trusted with the maker's signature:
 *   - the RFQ contract id is pinned here (RFQ_CONTRACT_ID), never read
 *     from an API response;
 *   - the entry must be exactly settle_quote(quote) on that contract
 *     plus the single delivery transfer, with every quote field equal
 *     to what this bot priced (see maker-verify.ts);
 *   - the price is bounded by RFQ_PRICE_BOUNDS, keyed by token CONTRACT
 *     ADDRESS with decimals pinned locally — symbols, decimals and the
 *     NAV reference in a request come from the API and are not trusted;
 *   - amount in, amount out and quote lifetime are capped locally, the
 *     lifetime against a ledger number read from Horizon, not the API.
 * What still relies on the API: the NAV reference used to pick a price
 * INSIDE the local bound, whether an on-chain feed exists (only decides
 * if a NAV band is requested), and the taker address. A lying API can
 * therefore move a quote anywhere up to the configured bound, and no
 * further. RFQ_PRICE_BOUNDS is a hard band, not an independent price
 * feed: set it close to where you are willing to trade.
 *
 * Inventory is implicit: the API's prepare step simulates the full
 * settlement with this maker's balances, so a request this wallet
 * cannot fill is rejected there and simply skipped.
 *
 *   UFAMA_API_URL=https://…railway.app \
 *   RFQ_MAKER_KEY=rk_live_…           (registered in RFQ_MAKER_KEYS on the server) \
 *   RFQ_MAKER_SECRET=S…                (this wallet signs quotes) \
 *   NETWORK_PASSPHRASE="Public Global Stellar Network ; September 2015" \
 *   RFQ_SPREAD_BPS=5                   (taker receives NAV minus this) \
 *   RFQ_CONTRACT_ID=C…                 (the RFQ settlement contract, pinned) \
 *   RFQ_PRICE_BOUNDS='[{"tokenIn":"C…","tokenOut":"C…","decimalsIn":7,"decimalsOut":7,"maxOutPerIn":"0.96"}]' \
 *                                      (pairs this wallet quotes, and the most token_out per token_in it will sign) \
 *   RFQ_MAX_NOTIONAL=50000             (display units of tokenIn, per request) \
 *   RFQ_MAX_NOTIONAL_OUT=50000         (display units of tokenOut; default: RFQ_MAX_NOTIONAL × the pair's maxOutPerIn) \
 *   RFQ_MAX_TTL_LEDGERS=120            (longest a signed quote may stay valid) \
 *   RFQ_PAIRS=USDC>USTRY,USDC>deJTRSY  (optional extra allowlist of symbolIn>symbolOut; display only, not a safety control) \
 *   npm run maker
 *
 * Pairs without a NAV reference are skipped unless RFQ_FALLBACK_1TO1=1
 * (stablecoin-to-stablecoin corridors quote 1:1 minus spread).
 *
 * A pair missing from RFQ_PRICE_BOUNDS is not quoted. RFQ_ALLOW_UNBOUNDED=1
 * lifts that (then RFQ_MAX_NOTIONAL_OUT is required and the price is
 * whatever the API's NAV says) — for testnet experiments only.
 */

import 'dotenv/config';
import { Keypair, authorizeEntry, Horizon, TransactionBuilder } from '@stellar/stellar-sdk';
import { EtherfuseClient, EtherfuseEnv } from '../services/etherfuse-client.js';
import { Restocker, RestockTarget } from './restock.js';
import {
  MakerRefusal,
  findBound,
  inspectRestockTx,
  parsePriceBounds,
  toBaseUnits,
  verifyMakerEntry,
  withinBound,
} from './maker-verify.js';

const API = (process.env.UFAMA_API_URL ?? 'http://localhost:3001').replace(/\/$/, '');
const KEY = process.env.RFQ_MAKER_KEY ?? '';
const SECRET = process.env.RFQ_MAKER_SECRET ?? '';
const PASSPHRASE = process.env.NETWORK_PASSPHRASE ?? 'Test SDF Network ; September 2015';
const SPREAD_BPS = Number(process.env.RFQ_SPREAD_BPS ?? '5');
const MAX_NOTIONAL = Number(process.env.RFQ_MAX_NOTIONAL ?? '50000');
const PAIRS = (process.env.RFQ_PAIRS ?? '')
  .split(',')
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean);
const FALLBACK_1TO1 = ['1', 'true'].includes((process.env.RFQ_FALLBACK_1TO1 ?? '').toLowerCase());
/** Band the quote asks the contract to enforce on pairs with a feed. */
const NAV_BAND_BPS = Number(process.env.RFQ_NAV_BAND_BPS ?? '50');

/** Pinned locally. Never taken from an API response. */
const RFQ_CONTRACT_ID = (process.env.RFQ_CONTRACT_ID ?? '').trim();
const MAX_NOTIONAL_OUT = process.env.RFQ_MAX_NOTIONAL_OUT ? Number(process.env.RFQ_MAX_NOTIONAL_OUT) : null;
const MAX_TTL_LEDGERS = Number(process.env.RFQ_MAX_TTL_LEDGERS ?? '120');
const ALLOW_UNBOUNDED = ['1', 'true'].includes((process.env.RFQ_ALLOW_UNBOUNDED ?? '').toLowerCase());
const HORIZON_URL = (
  process.env.HORIZON_URL ??
  (PASSPHRASE.startsWith('Public') ? 'https://horizon.stellar.org' : 'https://horizon-testnet.stellar.org')
).replace(/\/$/, '');

if (!KEY || !SECRET) {
  console.error('RFQ_MAKER_KEY and RFQ_MAKER_SECRET are required');
  process.exit(1);
}
if (!/^C[A-Z2-7]{55}$/.test(RFQ_CONTRACT_ID)) {
  console.error('RFQ_CONTRACT_ID is required: pin the RFQ settlement contract this wallet signs for');
  process.exit(1);
}
if (!Number.isInteger(MAX_TTL_LEDGERS) || MAX_TTL_LEDGERS <= 0) {
  console.error('RFQ_MAX_TTL_LEDGERS must be a positive integer');
  process.exit(1);
}
let PRICE_BOUNDS: ReturnType<typeof parsePriceBounds> = [];
try {
  PRICE_BOUNDS = parsePriceBounds(process.env.RFQ_PRICE_BOUNDS ?? '');
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
if (PRICE_BOUNDS.length === 0 && !ALLOW_UNBOUNDED) {
  console.error('RFQ_PRICE_BOUNDS is required: list the pairs this wallet quotes and the most it will pay per pair');
  process.exit(1);
}
if (ALLOW_UNBOUNDED) {
  if (MAX_NOTIONAL_OUT === null) {
    console.error('RFQ_ALLOW_UNBOUNDED=1 requires RFQ_MAX_NOTIONAL_OUT');
    process.exit(1);
  }
  console.warn('[maker] WARNING: RFQ_ALLOW_UNBOUNDED=1 — pairs outside RFQ_PRICE_BOUNDS are priced from the API NAV with no local price limit');
}
const signer = Keypair.fromSecret(SECRET);
const headers = { 'x-api-key': KEY, 'Content-Type': 'application/json' };
console.log(`[maker] ${signer.publicKey()} quoting NAV−${SPREAD_BPS} bps via ${API}`);

interface PublicRequest {
  id: string;
  taker: string;
  tokenIn: string;
  tokenOut: string;
  symbolIn: string;
  symbolOut: string;
  decimalsIn: number;
  decimalsOut: number;
  amountIn: string;
  expiresAt: number;
  status: string;
  reference: {
    navAmountOut: string | null;
    oracleOnChain: boolean;
  };
}

const quoted = new Set<string>();

/** Latest ledger from Horizon (not the ufama API), cached briefly. */
let ledgerMemo: { at: number; seq: number } | null = null;
async function latestLedger(): Promise<number> {
  if (ledgerMemo && Date.now() - ledgerMemo.at < 4_000) return ledgerMemo.seq;
  const res = await fetch(`${HORIZON_URL}/`);
  if (!res.ok) throw new Error(`horizon root ${res.status}`);
  const seq = Number(((await res.json()) as any).core_latest_ledger);
  if (!Number.isInteger(seq) || seq <= 0) throw new Error('horizon returned no latest ledger');
  ledgerMemo = { at: Date.now(), seq };
  return seq;
}

/** POST with one retry on 5xx — the public RPC behind the API hiccups. */
async function postWithRetry(url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (res.status >= 500) {
    await new Promise((r) => setTimeout(r, 600));
    return fetch(url, init);
  }
  return res;
}

async function quote(req: PublicRequest): Promise<void> {
  if (quoted.has(req.id)) return;
  quoted.add(req.id);
  const pair = `${req.symbolIn}>${req.symbolOut}`.toUpperCase();
  if (PAIRS.length && !PAIRS.includes(pair)) return;
  if (req.taker === signer.publicKey()) return;

  const amountIn = BigInt(req.amountIn);
  // Pair, decimals and price ceiling come from LOCAL config, keyed by
  // contract address. The request's symbols/decimals are the API's.
  const bound = findBound(PRICE_BOUNDS, req.tokenIn, req.tokenOut);
  if (!bound && !ALLOW_UNBOUNDED) {
    console.log(`[maker] skip ${req.id} ${pair}: pair not in RFQ_PRICE_BOUNDS`);
    return;
  }
  const decimalsIn = bound ? bound.decimalsIn : req.decimalsIn;
  const decimalsOut = bound ? bound.decimalsOut : req.decimalsOut;
  const maxAmountIn = toBaseUnits(String(MAX_NOTIONAL), decimalsIn);
  if (amountIn <= 0n || amountIn > maxAmountIn) {
    console.log(`[maker] skip ${req.id} ${pair}: amount in exceeds RFQ_MAX_NOTIONAL`);
    return;
  }
  const maxAmountOut =
    MAX_NOTIONAL_OUT !== null
      ? toBaseUnits(String(MAX_NOTIONAL_OUT), decimalsOut)
      : // default: the most the price bound allows at the amount-in cap
        (toBaseUnits(bound!.maxOutPerIn, 12) * maxAmountIn * 10n ** BigInt(decimalsOut)) /
        (10n ** 12n * 10n ** BigInt(decimalsIn));

  let fair: bigint | null = req.reference.navAmountOut ? BigInt(req.reference.navAmountOut) : null;
  // Reference pricing is the API's; a maker with its own NAV source
  // (an issuer's primary-market feed, say) replaces this line.
  if (fair === null && FALLBACK_1TO1) {
    fair = (amountIn * 10n ** BigInt(decimalsOut)) / 10n ** BigInt(decimalsIn);
  }
  if (fair === null || fair <= 0n) {
    console.log(`[maker] skip ${req.id} ${pair}: no NAV reference`);
    return;
  }
  const amountOut = (fair * BigInt(10_000 - SPREAD_BPS)) / 10_000n;
  // The NAV above is the API's. Whatever it says, never sign past the
  // local ceiling for this pair or the amount-out cap.
  if (bound && !withinBound(bound, amountIn, amountOut)) {
    console.log(`[maker] skip ${req.id} ${pair}: price is above this pair's maxOutPerIn (${bound.maxOutPerIn})`);
    return;
  }
  if (amountOut <= 0n || amountOut > maxAmountOut) {
    console.log(`[maker] skip ${req.id} ${pair}: amount out exceeds the maker cap`);
    return;
  }
  const maxNavDevBps = req.reference.oracleOnChain ? Math.max(NAV_BAND_BPS, SPREAD_BPS + 5) : 0;

  const prep = await postWithRetry(`${API}/api/rfq/${req.id}/prepare`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ maker: signer.publicKey(), amountOut: amountOut.toString(), maxNavDevBps }),
  });
  if (!prep.ok) {
    console.log(`[maker] skip ${req.id} ${pair}: prepare ${prep.status} ${(await prep.json().catch(() => ({}))).error ?? ''}`);
    return;
  }
  const { authEntryXdr, check } = (await prep.json()) as {
    authEntryXdr: string;
    check: { vsNavBps: number | null; fee: string };
  };

  // Never sign on trust: decode the entry and check it is exactly the
  // quote priced above, on the pinned contract, and nothing else.
  let verified: ReturnType<typeof verifyMakerEntry>;
  try {
    verified = verifyMakerEntry(
      authEntryXdr,
      RFQ_CONTRACT_ID,
      {
        maker: signer.publicKey(),
        taker: req.taker,
        tokenIn: req.tokenIn,
        tokenOut: req.tokenOut,
        amountIn,
        amountOut,
        maxNavDevBps,
      },
      { latestLedger: await latestLedger(), maxTtlLedgers: MAX_TTL_LEDGERS, maxAmountIn, maxAmountOut }
    );
  } catch (err) {
    if (!(err instanceof MakerRefusal)) throw err;
    console.error(`[maker] REFUSED to sign ${req.id} ${pair}: ${err.message}`);
    return;
  }
  // Sign with the expiry inside the verified entry, not the one the
  // API reports alongside it.
  const signed = await authorizeEntry(verified.entry, signer, verified.quote.expiryLedger, PASSPHRASE);

  const post = await postWithRetry(`${API}/api/rfq/${req.id}/quote`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ signedAuthXdr: signed.toXDR('base64') }),
  });
  const body = (await post.json().catch(() => ({}))) as any;
  if (!post.ok) {
    console.log(`[maker] rejected ${req.id} ${pair}: ${body.error ?? post.status}`);
    return;
  }
  console.log(
    `[maker] quoted ${req.id} ${pair}: ${amountOut} out for ${amountIn} in ` +
      `(NAV ${check.vsNavBps ?? '?'} bps, expires L${verified.quote.expiryLedger}, quote ${body.quote?.id})`
  );
}

/** Minimal SSE client over fetch (Node 22+). Reconnects with backoff. */
async function stream(): Promise<void> {
  let backoff = 1000;
  for (;;) {
    try {
      const res = await fetch(`${API}/api/rfq/stream`, { headers: { 'x-api-key': KEY } });
      if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
      backoff = 1000;
      console.log('[maker] connected');
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          handleFrame(frame);
        }
      }
      throw new Error('stream ended');
    } catch (err) {
      console.log(`[maker] disconnected (${(err as Error).message}); retry in ${backoff}ms`);
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
}

function handleFrame(frame: string): void {
  let event = 'message';
  const data: string[] = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }
  if (!data.length) return;
  let payload: any;
  try {
    payload = JSON.parse(data.join('\n'));
  } catch {
    return;
  }
  if (event === 'hello') {
    for (const r of payload.open ?? []) void quote(r).catch(logErr);
  } else if (event === 'request.created') {
    void quote(payload.request).catch(logErr);
  }
}

function logErr(err: unknown): void {
  console.error('[maker] error:', err instanceof Error ? err.message : err);
}

/**
 * Optional: keep bond inventory topped up from the issuer's primary
 * market (Etherfuse v2). Enabled when ETHERFUSE_API_KEY is set.
 *
 *   ETHERFUSE_API_KEY=api_prod:…      (or api_sand:… with ETHERFUSE_ENV=sand)
 *   ETHERFUSE_ENV=prod|sand
 *   ETHERFUSE_ORG_ID=<uuid>
 *   ETHERFUSE_PAYMENT_ACCOUNT_ID=<uuid of this wallet on Etherfuse; omitted = register it>
 *   RESTOCK_SOURCE_ASSET=USDC:GA5ZSEJ…   (what we spend)
 *   RESTOCK_TARGETS='[{"symbol":"USTRY","asset":"USTRY:GCRYUGD5…","minBalance":50,"spend":"100"}]'
 *   RESTOCK_INTERVAL_SEC=60
 *   RESTOCK_ALLOW_CONTRACT_CALLS=1    (only if Etherfuse funds through a Soroban call; see below)
 *
 * The funding transaction is prepared by Etherfuse's API and signed
 * here, so it is inspected first (inspectRestockTx): the maker must be
 * the only source, only payments in RESTOCK_SOURCE_ASSET are allowed,
 * and they may total at most the largest configured `spend`. The
 * destination is Etherfuse's and cannot be checked locally, so a
 * compromised Etherfuse API can at worst redirect one `spend` per
 * transaction. A contract call cannot be bounded by inspection and is
 * refused unless RESTOCK_ALLOW_CONTRACT_CALLS=1.
 */
async function startRestock(): Promise<void> {
  const key = process.env.ETHERFUSE_API_KEY ?? '';
  if (!key) return;
  const env = (process.env.ETHERFUSE_ENV ?? 'prod') as EtherfuseEnv;
  const org = process.env.ETHERFUSE_ORG_ID ?? '';
  const sourceAsset = process.env.RESTOCK_SOURCE_ASSET ?? '';
  let targets: RestockTarget[] = [];
  try {
    targets = JSON.parse(process.env.RESTOCK_TARGETS ?? '[]');
  } catch {
    console.error('[restock] RESTOCK_TARGETS is not valid JSON');
    return;
  }
  if (!org || !sourceAsset || targets.length === 0) {
    console.error('[restock] ETHERFUSE_ORG_ID, RESTOCK_SOURCE_ASSET and RESTOCK_TARGETS are required');
    return;
  }
  const ef = new EtherfuseClient({ apiKey: key, env, organizationId: org });
  const me = await ef.me().catch((e) => {
    console.error('[restock] Etherfuse key check failed:', e instanceof Error ? e.message : e);
    return null;
  });
  if (!me) return;
  let paymentAccountId = process.env.ETHERFUSE_PAYMENT_ACCOUNT_ID ?? '';
  if (!paymentAccountId) {
    const pa = await ef.registerStellarWallet(signer.publicKey(), 'ufama maker');
    paymentAccountId = pa.id;
    console.log(`[restock] registered maker wallet on Etherfuse as payment account ${pa.id} (${pa.status})`);
  }
  const horizon = new Horizon.Server(HORIZON_URL);
  // Local policy for what a funding transaction may do.
  const restockSourceAsset = /^XLM$|^native$/i.test(sourceAsset) ? 'native' : sourceAsset;
  const restockMaxSpend = targets
    .map((t) => String(t.spend))
    .reduce((a, b) => (toBaseUnits(b, 7) > toBaseUnits(a, 7) ? b : a), '0');
  const restockAllowContractCalls = ['1', 'true'].includes(
    (process.env.RESTOCK_ALLOW_CONTRACT_CALLS ?? '').toLowerCase()
  );
  const restocker = new Restocker({
    etherfuse: ef,
    paymentAccountId,
    sourceAsset,
    targets,
    balances: async () => {
      const acct = await horizon.loadAccount(signer.publicKey());
      const out: Record<string, number> = {};
      for (const b of acct.balances as any[]) {
        const sym = b.asset_type === 'native' ? 'XLM' : String(b.asset_code ?? '');
        if (sym) out[sym] = (out[sym] ?? 0) + Number(b.balance);
      }
      return out;
    },
    signAndSubmit: async (unsignedXdr) => {
      const tx = TransactionBuilder.fromXdr(unsignedXdr, PASSPHRASE);
      inspectRestockTx(tx as any, {
        maker: signer.publicKey(),
        sourceAsset: restockSourceAsset,
        maxSpend: restockMaxSpend,
        allowContractCalls: restockAllowContractCalls,
      });
      tx.sign(signer);
      const res = await horizon.submitTransaction(tx);
      return res.hash;
    },
    log: (m) => console.log(m),
  });
  const interval = Number(process.env.RESTOCK_INTERVAL_SEC ?? '60') * 1000;
  console.log(`[restock] on (${env}, every ${interval / 1000}s): ${targets.map((t) => `${t.symbol}<${t.minBalance}`).join(', ')}`);
  const run = () => restocker.tick().catch((e) => console.error('[restock] tick failed:', e instanceof Error ? e.message : e));
  void run();
  setInterval(run, interval);
}

stream();
void startRestock();
