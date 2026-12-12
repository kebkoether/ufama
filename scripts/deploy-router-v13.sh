#!/bin/bash
# Ufama Router v1.3 — venue data + AXIS order book (venue 5).
#
# The Router is intentionally non-upgradeable, so v1.3 ships as a NEW
# Router contract. What changes on-chain:
#   - RouteSegment and PathLeg gain `data: Bytes` (opaque venue data).
#     A leg with data is delivered to the adapter's `swap_data`; a leg
#     without goes to `swap` exactly as before, so the Aqua / Sushi /
#     Curve adapters already deployed are reused UNCHANGED.
#   - New AXIS adapter (contracts/adapters/axis): trades on the AXIS
#     order book as the taker, crossing the maker order ids carried in
#     the leg's data.
#
# Cutover (the Router is stateless apart from venues + fee settings):
#   1. deploy the AXIS adapter
#   2. deploy Router v1.3 (same FeeVault + SwapBook)
#   3. register venues 1 Aqua, 2 Sushi, 4 Curve, 5 AXIS
#   4. repoint SwapBook.set_router (timer-claim escrow destination)
#   5. Railway: ROUTER_CONTRACT_ID + ROUTER_VENUE_DATA=1 + AXIS_* — in
#      ONE deploy. ROUTER_VENUE_DATA must flip together with the router
#      id: the v1.3 structs carry a field older Routers reject, and
#      v1.3 rejects calls without it.
# The old Router stays wired to its venues, so builds created in the
# seconds around the flip still execute there.
#
# Build first:
#   cd contracts && stellar contract build --package router \
#     && stellar contract build --package axis-adapter
#   stellar contract optimize --wasm target/wasm32v1-none/release/router.wasm
#   stellar contract optimize --wasm target/wasm32v1-none/release/axis_adapter.wasm
#
# Resumable: rerun with AXIS_AD=… and/or ROUTER=… to skip finished steps.
set -e
NETWORK="${NETWORK:-mainnet}"
DEPLOYER="${DEPLOYER:-mainnet-deployer}"
ROUTER_WASM="contracts/target/wasm32v1-none/release/router.optimized.wasm"
AXIS_WASM="contracts/target/wasm32v1-none/release/axis_adapter.optimized.wasm"

# Live set (v1.2 contracts + Curve adapter, see DEPLOYMENTS.md)
FEE_VAULT="${FEE_VAULT:-CBNI2QR4LBM7GLLKSYOIASACBRSKNDMLDZAGUOTBBHMCAPCZH5HSHPXP}"
SWAPBOOK="${SWAPBOOK:-CB2KKROC2H6H757TY4H67ZAT3POFZWY532WOMQDQFWUFWK7PTJUTAEBN}"
AQUA_AD="${AQUA_AD:-CBYQV73IOS3KFIXZV6TC3LC7CPQQGTFQG2UEJ5EF5LFBMVBF7XRSUJCE}"
SUSHI_AD="${SUSHI_AD:-CAWVG65APH5K56AS7FWXKKDLSJQUO5WIGCVFUFFFRA2JOJ35OYERLCVR}"
CURVE_AD="${CURVE_AD:-CCTMKF4PIHIW6UKF3ETVNLE4Z3ZSGLI4HMDWVWCXKSHJHVZEILKGMG7O}"
# AXIS order book contract (immutable, axis.markets/docs/developers/networks)
AXIS="${AXIS:-CDEXKHTLZ24O7OIKNCUMA6I4KFINHOQQAHZ3RNYUH3THVKAFDLOGAXIS}"

SURPLUS_SHARE_BPS="${SURPLUS_SHARE_BPS:-2500}"

ADMIN=$(stellar keys address ${DEPLOYER})
echo "network: ${NETWORK}   admin: ${ADMIN}"

ERRLOG="${ERRLOG:-deploy-router-v13-errors.log}"
FEE=1000000
inv() {
  for attempt in 1 2 3; do
    stellar contract invoke --fee ${FEE} --id "$1" --source ${DEPLOYER} --network ${NETWORK} -- "${@:2}" >/dev/null 2>>"${ERRLOG}" && return 0
    sleep 3
  done
  return 1
}
deploy() { # deploy <wasm> <constructor args…> → contract id on stdout
  local out=""
  for attempt in 1 2 3; do
    out=$(stellar contract deploy --fee ${FEE} --wasm "$1" --source ${DEPLOYER} --network ${NETWORK} -- "${@:2}" 2>>"${ERRLOG}" | tail -1)
    [ -n "${out}" ] && break
    sleep 3
  done
  echo "${out}"
}

AXIS_AD="${AXIS_AD:-}"
if [ -z "${AXIS_AD}" ]; then
  AXIS_AD=$(deploy "${AXIS_WASM}" --admin ${ADMIN} --axis ${AXIS})
fi
if [ -z "${AXIS_AD}" ]; then
  echo "❌ AXIS adapter deploy failed — check ${ERRLOG}; top up ${ADMIN} and rerun"
  exit 1
fi
echo "AXIS adapter: ${AXIS_AD}"

ROUTER="${ROUTER:-}"
if [ -z "${ROUTER}" ]; then
  ROUTER=$(deploy "${ROUTER_WASM}" --admin ${ADMIN} --fee_vault ${FEE_VAULT} --swap_book ${SWAPBOOK})
fi
if [ -z "${ROUTER}" ]; then
  echo "❌ router deploy failed — check ${ERRLOG}; rerun with AXIS_AD=${AXIS_AD}"
  exit 1
fi
echo "Router v1.3: ${ROUTER}"

echo "wiring…"
inv ${ROUTER} register_venue --venue_id 1 --contract_address ${AQUA_AD} && echo " ✓ venue 1 = Aqua"
inv ${ROUTER} register_venue --venue_id 2 --contract_address ${SUSHI_AD} && echo " ✓ venue 2 = Sushi"
inv ${ROUTER} register_venue --venue_id 4 --contract_address ${CURVE_AD} && echo " ✓ venue 4 = Curve"
inv ${ROUTER} register_venue --venue_id 5 --contract_address ${AXIS_AD} && echo " ✓ venue 5 = AXIS"
inv ${SWAPBOOK} set_router --router ${ROUTER} && echo " ✓ SwapBook.set_router → v1.3"
if [ "${SURPLUS_SHARE_BPS}" != "2500" ]; then
  inv ${ROUTER} set_surplus_share --share_bps ${SURPLUS_SHARE_BPS} && echo " ✓ surplus share ${SURPLUS_SHARE_BPS} bps"
else
  echo " ✓ surplus share: contract default 2500 bps (25%)"
fi

echo ""
echo "verify:"
stellar contract invoke --id ${ROUTER} --source ${DEPLOYER} --network ${NETWORK} -- get_venues 2>/dev/null | tail -1
stellar contract invoke --id ${ROUTER} --source ${DEPLOYER} --network ${NETWORK} -- get_fee 2>/dev/null | tail -1
stellar contract invoke --id ${ROUTER} --source ${DEPLOYER} --network ${NETWORK} -- get_surplus_share 2>/dev/null | tail -1
stellar contract invoke --id ${AXIS_AD} --source ${DEPLOYER} --network ${NETWORK} -- get_axis 2>/dev/null | tail -1

echo ""
echo "── Railway env cutover — set ALL of these, then press Deploy once ──"
echo "ROUTER_CONTRACT_ID=${ROUTER}"
echo "ROUTER_VENUE_DATA=1"
echo "AXIS_ADAPTER_CONTRACT_ID=${AXIS_AD}"
echo "AXIS_CONTRACT_ID=${AXIS}"
echo ""
echo "after deploy: /api/health → axis.available true, router id = ${ROUTER}"
