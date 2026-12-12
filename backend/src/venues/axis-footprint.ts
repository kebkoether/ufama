/**
 * Footprint completion for AXIS swaps.
 *
 * Ported from @axis-markets/client v0.9.4 (src/footprint.js, MIT,
 * https://github.com/axis-markets/js-client) — vendored rather than
 * installed so the code that shapes a transaction a user signs lives in
 * this repo and is reviewed with it.
 *
 * Why it exists: AXIS matches the order ids the CALLER lists. Simulation
 * only records the ledger entries of the orders it actually crossed, but
 * between simulation and execution the book moves — an earlier order is
 * filled by someone else and a listed "spare" order is reached instead.
 * A Soroban transaction may only touch declared entries, so the spare's
 * entries (the order, its maker's two balances and allowance) must be in
 * the footprint up front or the swap fails for a reason that has nothing
 * to do with price. Declaring them costs a little extra resource fee.
 */

import {
  Address,
  Asset,
  Keypair,
  SorobanDataBuilder,
  StrKey,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

// Per-entry resource headroom (same constants as the AXIS client).
const ORDER_ENTRY_SIZE = 320;
const ORDER_INSTRUCTIONS = 2_000_000;
const ORDER_RESOURCE_FEE = 100_000n;
const MAKER_ENTRY_SIZE = 256;
const MAKER_ENTRY_RESOURCE_FEE = 20_000n;
const MAKER_INSTRUCTIONS = 3_000_000;
const MAKER_RESOURCE_FEE = 20_000n;
const FORWARD_INSTRUCTIONS = 2_000_000;
const FORWARD_RESOURCE_FEE = 10_000n;

const MAX_TX_INSTRUCTIONS = 400_000_000;
const MAX_READ_WRITE_ENTRIES = 200;
const MAX_FOOTPRINT_ENTRIES = 400;
/** Classic entries are read from disk whether execution touches them or not. */
const DISK_ENTRY_TYPES = new Set(['account', 'trustline']);

const b64 = (key: xdr.LedgerKey) => key.toXDR('base64');

function contractDataKey(
  contractId: string,
  key: xdr.ScVal,
  durability: xdr.ContractDataDurability
): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key,
      durability,
    })
  );
}

/** Order entries are persistent contract data keyed by the raw u128 id. */
export function orderLedgerKey(contractId: string, orderId: bigint): xdr.LedgerKey {
  return contractDataKey(
    contractId,
    nativeToScVal(orderId, { type: 'u128' }),
    xdr.ContractDataDurability.persistent
  );
}

export function instanceLedgerKey(contractId: string): xdr.LedgerKey {
  return contractDataKey(
    contractId,
    xdr.ScVal.scvLedgerKeyContractInstance(),
    xdr.ContractDataDurability.persistent
  );
}

/**
 * Where `owner`'s balance of a Stellar Asset Contract token lives. null =
 * no entry of its own (issuer) or not a SAC (unknown storage layout — the
 * simulation's own record is all we can declare).
 */
export function balanceLedgerKey(
  owner: string,
  token: string,
  asset: Asset | null | undefined
): xdr.LedgerKey | null {
  if (!asset) return null;
  if (StrKey.isValidContract(owner)) {
    return contractDataKey(
      token,
      xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Balance'), Address.fromString(owner).toScVal()]),
      xdr.ContractDataDurability.persistent
    );
  }
  const accountId = Keypair.fromPublicKey(owner).xdrAccountId();
  if (asset.isNative()) {
    return xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
  }
  if (asset.getIssuer() === owner) return null;
  return xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({ accountId, asset: asset.toTrustLineXDRObject() })
  );
}

/** SAC allowances are temporary contract data keyed {from, spender}. */
export function allowanceLedgerKey(owner: string, token: string, spender: string): xdr.LedgerKey {
  const key = xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol('Allowance'),
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('from'),
        val: Address.fromString(owner).toScVal(),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('spender'),
        val: Address.fromString(spender).toScVal(),
      }),
    ]),
  ]);
  return contractDataKey(token, key, xdr.ContractDataDurability.temporary);
}

/** The classic asset behind a token instance entry; null when not a SAC. */
function decodeSacAsset(val: any): Asset | null {
  try {
    if (val?.type !== 'scvContractInstance') return null;
    if (val.instance?.executable?.type !== 'contractExecutableStellarAsset') return null;
    const entry = (val.instance.storage ?? []).find(
      ({ key }: any) => scValToNative(key)?.[0] === 'AssetInfo'
    );
    if (!entry) return null;
    const [type, info] = scValToNative(entry.val);
    if (type === 'Native') return Asset.native();
    const code = String(info.asset_code).replace(/\0+$/, '');
    return new Asset(code, StrKey.encodeEd25519PublicKey(info.issuer));
  } catch {
    return null;
  }
}

export type LedgerEntryLoader = (
  keys: xdr.LedgerKey[]
) => Promise<Array<{ key: xdr.LedgerKey; val: xdr.LedgerEntryData }>>;

export interface AxisFootprintOptions {
  /** Simulation transaction data — patched in place. */
  data: SorobanDataBuilder;
  /** AXIS contract address */
  contractId: string;
  /** Every order id passed to the call, all hops */
  orderIds: bigint[];
  /** Hop assets: each passes through the AXIS contract's own balance */
  passThrough: string[];
  /** The trader, who receives the final asset */
  receiver: string;
  /** The final asset */
  bought: string;
  loadEntries: LedgerEntryLoader;
}

/**
 * Declare every listed order, the settlement entries of the call and the
 * entries of each order's maker as read-write, then raise the declared
 * resources and resource fee to cover them. Entries are added in that
 * priority order while the network footprint limits allow. Returns how
 * many entries were added (0 = simulation already covered everything).
 */
export async function completeAxisFootprint(opts: AxisFootprintOptions): Promise<number> {
  const { data, contractId, passThrough, receiver, bought, loadEntries } = opts;
  const ids = [...new Set(opts.orderIds.map((i) => i.toString()))].map((s) => BigInt(s));
  if (ids.length === 0) return 0;

  const orderKeys = ids.map((id) => orderLedgerKey(contractId, id));
  const load = async (keys: xdr.LedgerKey[]) => {
    const out = new Map<string, any>();
    for (let i = 0; i < keys.length; i += 200) {
      for (const e of await loadEntries(keys.slice(i, i + 200))) out.set(b64(e.key), e.val);
    }
    return out;
  };

  const assets = new Map<string, Asset | null>();
  const resolveAssets = async (tokens: string[], known?: Map<string, any>) => {
    const need = [...new Set(tokens)].filter((t) => !assets.has(t));
    if (need.length === 0) return;
    const entries = known ?? (await load(need.map(instanceLedgerKey)));
    for (const t of need) {
      const e = entries.get(b64(instanceLedgerKey(t)));
      assets.set(t, e ? decodeSacAsset(e.contractData?.val) : null);
    }
  };

  const callTokens = [...new Set([...passThrough, bought])];
  const first = await load([...orderKeys, ...callTokens.map(instanceLedgerKey)]);
  await resolveAssets(callTokens, first);

  // Stored order value: positional vector [owner, selling, buying, …]
  const orders: Array<{ owner: string; selling: string; buying: string }> = [];
  for (const key of orderKeys) {
    const entry = first.get(b64(key));
    if (!entry) continue; // gone already — the contract skips it
    try {
      const [owner, selling, buying] = scValToNative(entry.contractData.val);
      orders.push({ owner, selling, buying });
    } catch {
      /* undecodable order entry: leave it to the simulation's record */
    }
  }
  await resolveAssets(orders.flatMap((o) => [o.selling, o.buying]));

  const settlementKeys = [
    ...[...new Set(passThrough)].map((t) => balanceLedgerKey(contractId, t, assets.get(t))),
    balanceLedgerKey(receiver, bought, assets.get(bought)),
  ].filter((k): k is xdr.LedgerKey => k !== null);
  const settlementSet = new Set(settlementKeys.map(b64));

  const makerOf = new Map<string, string>();
  const makerKeys: xdr.LedgerKey[] = [];
  for (const { owner, selling, buying } of orders) {
    const sold = assets.get(selling);
    const keys = [
      balanceLedgerKey(owner, selling, sold),
      sold ? allowanceLedgerKey(owner, selling, contractId) : null,
      balanceLedgerKey(owner, buying, assets.get(buying)),
    ];
    for (const key of keys) {
      if (!key) continue;
      const enc = b64(key);
      if (settlementSet.has(enc) || makerOf.has(enc)) continue;
      makerOf.set(enc, owner);
      makerKeys.push(key);
    }
  }

  // Promote/add to the read-write set, respecting the network limits.
  const readOnly = data.getReadOnly();
  const readWrite = data.getReadWrite();
  const roIndex = new Map(readOnly.map((k, i) => [b64(k), i]));
  const rwSet = new Set(readWrite.map(b64));
  const dropRo = new Set<number>();
  const added: xdr.LedgerKey[] = [];
  for (const key of [...orderKeys, ...settlementKeys, ...makerKeys]) {
    const enc = b64(key);
    if (rwSet.has(enc)) continue;
    const promoted = roIndex.has(enc);
    const total = readOnly.length - dropRo.size + readWrite.length;
    if (readWrite.length >= MAX_READ_WRITE_ENTRIES) continue;
    if (!promoted && total >= MAX_FOOTPRINT_ENTRIES) continue;
    if (promoted) dropRo.add(roIndex.get(enc)!);
    readWrite.push(key);
    rwSet.add(enc);
    added.push(key);
  }
  if (added.length === 0) return 0;
  data.setFootprint(
    readOnly.filter((_, i) => !dropRo.has(i)),
    readWrite
  );

  const makers = new Set<string>();
  let makerEntries = 0;
  let settlementEntries = 0;
  let diskEntries = 0;
  for (const key of added) {
    const enc = b64(key);
    if (settlementSet.has(enc)) settlementEntries++;
    else if (makerOf.has(enc)) {
      makerEntries++;
      makers.add(makerOf.get(enc)!);
    } else continue;
    // Entries promoted from read-only were already counted as disk reads.
    if (DISK_ENTRY_TYPES.has((key as any).type) && !roIndex.has(enc)) diskEntries++;
  }
  const orderEntries = added.length - makerEntries - settlementEntries;
  const forward = settlementEntries > 0 ? 1 : 0;

  const built: any = data.build();
  const res = built.resources;
  data.setResources(
    Math.min(
      Number(res.instructions) +
        orderEntries * ORDER_INSTRUCTIONS +
        makers.size * MAKER_INSTRUCTIONS +
        forward * FORWARD_INSTRUCTIONS,
      MAX_TX_INSTRUCTIONS
    ),
    Number(res.diskReadBytes) + diskEntries * MAKER_ENTRY_SIZE,
    Number(res.writeBytes) +
      orderEntries * ORDER_ENTRY_SIZE +
      (makerEntries + settlementEntries) * MAKER_ENTRY_SIZE
  );
  const extraFee =
    BigInt(orderEntries) * ORDER_RESOURCE_FEE +
    BigInt(makerEntries + settlementEntries) * MAKER_ENTRY_RESOURCE_FEE +
    BigInt(makers.size) * MAKER_RESOURCE_FEE +
    BigInt(forward) * FORWARD_RESOURCE_FEE;
  data.setResourceFee((BigInt(built.resourceFee.toString()) + extraFee).toString());
  return added.length;
}
