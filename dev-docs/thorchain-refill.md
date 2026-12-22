# THORChain USDC (Base) → BCH refill CLI

`bin/thorchain-refill.mjs` converts x402 USDC revenue on Base into BCH for the
PSFFPP pin-claim stash. It has no new dependencies (uses the existing `viem`).

## Safety model

- **Dry-run by default.** `swap` prints the full plan and simulates with
  `estimateGas`; nothing is broadcast unless `--yes` is passed.
- **Policy guards.** Refuses amounts outside `REFILL_MIN_USDC` / `REFILL_MAX_USDC`
  (defaults `50` / `2000` USDC).
- **Fresh quote only.** Every `swap` fetches a new quote (never cached), requires
  at least 120s of remaining expiry, and checks
  `amount >= recommended_min_amount_in`.
- **Key handling.** `THORCHAIN_REFILL_KEY` is a 0x-prefixed EVM private key. It is
  only read by `swap` (required for `--yes`; optional in dry-run for the sender
  address/simulation), never printed, and redacted from error output. Use a 0600
  env file. `quote` and `watch` never need it.
- **No `bitcoincash:` prefix in quotes.** The CLI strips/normalizes the prefix
  before calling THORChain, since the API rejects prefixed destinations with 400.

## Environment

| Variable | Default |
| --- | --- |
| `THORCHAIN_API_URL` | `https://gateway.liquify.com/chain/thorchain_api` |
| `BASE_RPC_URL` | `https://mainnet.base.org` |
| `THORCHAIN_REFILL_KEY` | unset (only needed to broadcast) |
| `REFILL_MIN_USDC` | `50` |
| `REFILL_MAX_USDC` | `2000` |

Placeholder entries are in `env-example.sh`.

## Usage

### Quote (read-only, no key)

```bash
node bin/thorchain-refill.mjs quote --usdc 100 --dest bitcoincash:qzl0d3gcqeypv4cy7gh8rgdszxa9vvm2acv7fqtd00
```

Prints the inbound address, router, memo, expected BCH out, fees (`total_bps`,
`slippage_bps`), expiry, recommended minimum, and estimated swap time.

### Swap (dry-run default)

```bash
# dry run: plan + simulation, no broadcast
node bin/thorchain-refill.mjs swap --usdc 100 --dest bitcoincash:qzl0d3gcqeypv4cy7gh8rgdszxa9vvm2acv7fqtd00

# dry run without a key: simulate with a public sender address via --from
node bin/thorchain-refill.mjs swap --usdc 100 --dest qzl0d3gcqeypv4cy7gh8rgdszxa9vvm2acv7fqtd00 --from 0x1111111111111111111111111111111111111111

# broadcast (requires THORCHAIN_REFILL_KEY)
node bin/thorchain-refill.mjs swap --usdc 100 --dest qzl0d3gcqeypv4cy7gh8rgdszxa9vvm2acv7fqtd00 --yes
```

The plan:

1. Checks the USDC allowance for the THORChain router; skips approve if already
   sufficient, otherwise calls `USDC.approve(router, amount)` and waits for the
   receipt before continuing.
2. Calls `router.depositWithExpiry(inbound_address, USDC, amount, memo, expiry)`
   on the THORChain router returned by the quote.
3. Prints the inbound tx hash and the matching `watch --tx <hash>` command.

### Watch

```bash
node bin/thorchain-refill.mjs watch --tx 0x<hash> --interval 5 --timeout 600
```

Polls THORChain for the inbound tx status and prints phase transitions
(`pending` → `inbound_observed` → ... → `outbound_signed`/`complete`) plus
outbound txid(s). Exits 0 on completion; non-zero on timeout or error.

## Verified endpoints (2026-12-22, read-only)

- Quote:
  `GET {THORCHAIN_API_URL}/thorchain/quote/swap?from_asset=BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913&to_asset=BCH.BCH&amount=<1e8 units>&destination=<bch address without prefix>`
  - `amount` is in 1e8 units: `usdc * 1e8`.
  - `destination` with `bitcoincash:` → HTTP 400 parse error; without prefix → 200.
- Tx status (path parameter, not `?txid=`):
  `GET {THORCHAIN_API_URL}/thorchain/tx/status/<txid>`
  - `?txid=...` returns HTTP 400 on this gateway; `/thorchain/tx/status/<txid>`
    returns `{ stages: { ... } }`.
  - `/thorchain/tx/details/<txid>` also exists for path form (400 for unknown tx).
- Router ABI verified against the deployed Base router
  `0x00dc6100103BC402d490aEE3F9a5560cBd91f1d4`:
  `depositWithExpiry(address to, address asset, uint256 amount, string memo, uint256 expiration)`
  has selector `0x44bc937b`, present in the deployed bytecode. `approve` uses the
  standard ERC-20 selector `0x095ea7b3`.

## Tests

```bash
npm test
```

Unit tests live in `test/unit/thorchain-refill.unit.js` and mock all HTTP and
viem wallet clients — no network calls and no broadcasts.
