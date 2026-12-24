#!/usr/bin/env node
/*
  THORChain USDC (Base) -> BCH refill CLI.

  Subcommands:
    quote --usdc <amount> [--dest <bch address>]
    swap  --usdc <amount> --dest <bch address> [--yes] [--dry-run] [--from <evm address>]
    watch --tx <base tx hash> [--interval <s>] [--timeout <s>]

  Dry-run is the default for `swap`. Nothing is broadcast unless `--yes` is passed.
*/

import { pathToFileURL } from 'node:url'
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  formatUnits,
  http,
  isAddress,
  parseAbi
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'

export const DEFAULT_THORCHAIN_API_URL = 'https://gateway.liquify.com/chain/thorchain_api'
export const DEFAULT_BASE_RPC_URL = 'https://mainnet.base.org'

export const USDC_BASE_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
export const FROM_ASSET = 'BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913'
export const TO_ASSET = 'BCH.BCH'

export const USDC_DECIMALS = 6
export const THORCHAIN_DECIMALS = 8
export const THORCHAIN_UNITS_PER_USDC_BASE_UNIT = 100n // 1e8 / 1e6

// Client-side anti-dust guard for refill swaps. THORChain's hard network floor
// (recommended_min_amount_in ~0.8 USDC) sits well below this, but the fixed
// outbound fee (~136.6k sats) makes sub-2-USDC swaps wasteful. A default of 5
// USDC keeps fee overhead <= ~5% (decided 2026-12-24, Chris).
export const DEFAULT_REFILL_MIN_USDC = 5
export const DEFAULT_REFILL_MAX_USDC = 2000
export const DEFAULT_MIN_EXPIRY_MARGIN_S = 120
export const DEFAULT_WATCH_INTERVAL_S = 5
export const DEFAULT_WATCH_TIMEOUT_S = 600

export const ERC20_ABI = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)'
])

// Verified against the THORChain router deployed on Base:
// 0x00dc6100103BC402d490aEE3F9a5560cBd91f1d4
// Function selector 0x44bc937b is present in the deployed bytecode.
export const ROUTER_ABI = parseAbi([
  'function depositWithExpiry(address to, address asset, uint256 amount, string memo, uint256 expiration)'
])

export const BCH_CASHADDR_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'

// ---------------------------------------------------------------------------
// Amount parsing / policy
// ---------------------------------------------------------------------------

export function parseUsdcAmount (value) {
  const raw = String(value === undefined || value === null ? '' : value).trim()
  if (!/^\d+(\.\d+)?$/.test(raw)) {
    throw new Error(`Invalid USDC amount: "${raw}". Expected a positive decimal number.`)
  }

  const [wholePart, fracPart = ''] = raw.split('.')
  if (fracPart.length > USDC_DECIMALS) {
    throw new Error(`Invalid USDC amount: "${raw}". At most ${USDC_DECIMALS} decimal places are supported.`)
  }

  const paddedFrac = fracPart.padEnd(USDC_DECIMALS, '0')
  const baseUnits = BigInt(`${wholePart}${paddedFrac}`)
  if (baseUnits <= 0n) {
    throw new Error(`Invalid USDC amount: "${raw}". Amount must be greater than zero.`)
  }

  const thorUnits = baseUnits * THORCHAIN_UNITS_PER_USDC_BASE_UNIT
  const decimalString = `${wholePart.replace(/^0+(?=\d)/, '')}${fracPart ? '.' + fracPart : ''}`

  return { decimalString, baseUnits, thorUnits }
}

export function getRefillPolicy (env = process.env) {
  const minRaw = env.REFILL_MIN_USDC === undefined || env.REFILL_MIN_USDC === ''
    ? DEFAULT_REFILL_MIN_USDC
    : env.REFILL_MIN_USDC
  const maxRaw = env.REFILL_MAX_USDC === undefined || env.REFILL_MAX_USDC === ''
    ? DEFAULT_REFILL_MAX_USDC
    : env.REFILL_MAX_USDC

  const min = parseUsdcAmount(minRaw)
  const max = parseUsdcAmount(maxRaw)

  if (min.baseUnits > max.baseUnits) {
    throw new Error(`Invalid refill policy: REFILL_MIN_USDC (${minRaw}) is greater than REFILL_MAX_USDC (${maxRaw}).`)
  }

  return { min, max, minRaw, maxRaw }
}

export function assertRefillPolicy (amount, policy) {
  if (amount.baseUnits < policy.min.baseUnits) {
    throw new Error(`Amount ${amount.decimalString} USDC is below REFILL_MIN_USDC (${policy.min.decimalString} USDC). Refusing swap.`)
  }
  if (amount.baseUnits > policy.max.baseUnits) {
    throw new Error(`Amount ${amount.decimalString} USDC is above REFILL_MAX_USDC (${policy.max.decimalString} USDC). Refusing swap.`)
  }
}

// ---------------------------------------------------------------------------
// BCH destination normalization / validation
// ---------------------------------------------------------------------------

export function normalizeBchDestination (destination) {
  if (typeof destination !== 'string' || destination.trim() === '') {
    throw new Error('BCH destination address is required.')
  }

  let addr = destination.trim()
  const lower = addr.toLowerCase()

  if (lower.startsWith('bitcoincash:')) {
    addr = addr.slice('bitcoincash:'.length)
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(addr)) {
    throw new Error(`Unsupported BCH address prefix in "${destination}". Use a BCH cashaddr (with or without the bitcoincash: prefix).`)
  }

  if (addr !== addr.toLowerCase()) {
    if (addr !== addr.toUpperCase()) {
      throw new Error('Invalid BCH cashaddr: mixed upper/lower case is not allowed.')
    }
    addr = addr.toLowerCase()
  }

  if (addr.length !== 42 || !/^[qp]/.test(addr)) {
    throw new Error(`Invalid BCH cashaddr shape: "${destination}".`)
  }

  for (let i = 1; i < addr.length; i++) {
    if (!BCH_CASHADDR_CHARSET.includes(addr[i])) {
      throw new Error(`Invalid BCH cashaddr character "${addr[i]}" in "${destination}".`)
    }
  }

  return addr
}

// ---------------------------------------------------------------------------
// Quote fetching / guards
// ---------------------------------------------------------------------------

export function parseQuote (payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('THORChain quote response was empty or not an object.')
  }

  const required = [
    'inbound_address',
    'router',
    'expiry',
    'memo',
    'expected_amount_out',
    'recommended_min_amount_in'
  ]
  for (const field of required) {
    if (payload[field] === undefined || payload[field] === null || payload[field] === '') {
      throw new Error(`THORChain quote response is missing required field "${field}".`)
    }
  }

  if (!isAddress(payload.inbound_address)) {
    throw new Error(`THORChain quote returned an invalid inbound_address: "${payload.inbound_address}".`)
  }
  if (!isAddress(payload.router)) {
    throw new Error(`THORChain quote returned an invalid router address: "${payload.router}".`)
  }

  const expiry = Number(payload.expiry)
  if (!Number.isFinite(expiry) || expiry <= 0) {
    throw new Error(`THORChain quote returned an invalid expiry: "${payload.expiry}".`)
  }

  let recommendedMin
  try {
    recommendedMin = BigInt(payload.recommended_min_amount_in)
  } catch (err) {
    throw new Error(`THORChain quote returned an invalid recommended_min_amount_in: "${payload.recommended_min_amount_in}".`)
  }

  let expectedAmountOut
  try {
    expectedAmountOut = BigInt(payload.expected_amount_out)
  } catch (err) {
    throw new Error(`THORChain quote returned an invalid expected_amount_out: "${payload.expected_amount_out}".`)
  }

  const fees = payload.fees && typeof payload.fees === 'object' ? payload.fees : {}
  const totalBps = Number(fees.total_bps)
  const slippageBps = Number(fees.slippage_bps)

  return {
    inboundAddress: payload.inbound_address,
    router: payload.router,
    expiry,
    memo: String(payload.memo),
    expectedAmountOut,
    expectedAmountOutBch: formatUnits(expectedAmountOut, THORCHAIN_DECIMALS),
    recommendedMinAmountIn: recommendedMin,
    totalSwapSeconds: Number(payload.total_swap_seconds) || null,
    dustThreshold: payload.dust_threshold ? String(payload.dust_threshold) : null,
    fees: {
      asset: fees.asset || TO_ASSET,
      outbound: fees.outbound || '0',
      liquidity: fees.liquidity || '0',
      total: fees.total || '0',
      totalBps: Number.isFinite(totalBps) ? totalBps : null,
      slippageBps: Number.isFinite(slippageBps) ? slippageBps : null
    },
    notes: payload.notes || null,
    warning: payload.warning || null,
    raw: payload
  }
}

export function assertQuoteFresh (quote, { now = Math.floor(Date.now() / 1000), minExpiryMarginS = DEFAULT_MIN_EXPIRY_MARGIN_S } = {}) {
  const remaining = quote.expiry - now
  if (remaining < minExpiryMarginS) {
    throw new Error(`Refusing swap: THORChain quote expires too soon (${remaining}s remaining, need at least ${minExpiryMarginS}s). Fetch a fresh quote.`)
  }
}

export function assertRecommendedMin (quote, thorUnits) {
  if (quote.recommendedMinAmountIn > thorUnits) {
    throw new Error(`Refusing swap: amount (${thorUnits} THOR units) is below quote recommended_min_amount_in (${quote.recommendedMinAmountIn}).`)
  }
}

export async function fetchQuote ({
  apiUrl = DEFAULT_THORCHAIN_API_URL,
  usdcBaseUnits,
  thorUnits,
  dest,
  fetchImpl = globalThis.fetch,
  now = Math.floor(Date.now() / 1000),
  minExpiryMarginS = DEFAULT_MIN_EXPIRY_MARGIN_S
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('No fetch implementation available.')
  }

  const amount = thorUnits !== undefined
    ? BigInt(thorUnits)
    : BigInt(usdcBaseUnits) * THORCHAIN_UNITS_PER_USDC_BASE_UNIT

  if (amount <= 0n) {
    throw new Error('Quote amount must be greater than zero.')
  }

  const url = new URL(`${String(apiUrl).replace(/\/+$/, '')}/thorchain/quote/swap`)
  url.searchParams.set('from_asset', FROM_ASSET)
  url.searchParams.set('to_asset', TO_ASSET)
  url.searchParams.set('amount', amount.toString())

  if (dest !== undefined && dest !== null && String(dest).trim() !== '') {
    // THORChain rejects the bitcoincash: prefix with a 400 parse error.
    url.searchParams.set('destination', normalizeBchDestination(dest))
  }

  const res = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: { accept: 'application/json' }
  })

  let payload
  try {
    payload = await res.json()
  } catch (err) {
    throw new Error(`THORChain quote request failed (HTTP ${res.status}): response was not valid JSON.`)
  }

  if (!res.ok) {
    const message = payload && payload.message ? payload.message : JSON.stringify(payload)
    throw new Error(`THORChain quote request failed (HTTP ${res.status}): ${message}`)
  }

  const quote = parseQuote(payload)
  assertQuoteFresh(quote, { now, minExpiryMarginS })
  assertRecommendedMin(quote, amount)

  return quote
}

// ---------------------------------------------------------------------------
// Key / client helpers
// ---------------------------------------------------------------------------

export function loadRefillKey (env = process.env) {
  const raw = env.THORCHAIN_REFILL_KEY
  if (raw === undefined || String(raw).trim() === '') {
    throw new Error('THORCHAIN_REFILL_KEY is not set. A 0x-prefixed EVM private key is required to sign a broadcast transaction.')
  }

  const key = String(raw).trim()
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error('THORCHAIN_REFILL_KEY is invalid: expected a 0x-prefixed 32-byte hex private key.')
  }

  return key
}

export function redactSecrets (text, env = process.env) {
  let out = String(text)
  const key = env && env.THORCHAIN_REFILL_KEY ? String(env.THORCHAIN_REFILL_KEY).trim() : ''
  if (key.length >= 8) {
    out = out.split(key).join('[REDACTED]')
  }
  return out
}

export function deriveAccount (privateKey) {
  return privateKeyToAccount(privateKey)
}

function createClients ({ rpcUrl, privateKey, providedPublicClient, providedWalletClient, providedAccount }) {
  const transport = http(rpcUrl, { timeout: 30000 })
  const publicClient = providedPublicClient || createPublicClient({ chain: base, transport })

  let account = providedAccount || null
  let walletClient = providedWalletClient || null

  if (!account && privateKey) {
    account = deriveAccount(privateKey)
  }
  if (!walletClient && account) {
    walletClient = createWalletClient({ account, chain: base, transport })
  }

  return { publicClient, walletClient, account }
}

export async function getPendingNonce ({ publicClient, address }) {
  if (!publicClient || typeof publicClient.getTransactionCount !== 'function') {
    throw new Error('A public client with getTransactionCount is required to broadcast.')
  }

  const nonce = await publicClient.getTransactionCount({ address, blockTag: 'pending' })
  if (!Number.isInteger(nonce) || nonce < 0) {
    throw new Error(`Unable to resolve a pending nonce for ${address}: got ${nonce}.`)
  }

  return nonce
}

export async function readAllowance ({ publicClient, owner, router }) {
  const value = await publicClient.readContract({
    address: USDC_BASE_ADDRESS,
    abi: ERC20_ABI,
    functionName: 'allowance',
    args: [owner, router]
  })
  return BigInt(value)
}

export function buildApproveTx ({ router, baseUnits }) {
  return {
    to: USDC_BASE_ADDRESS,
    data: encodeFunctionData({
      abi: ERC20_ABI,
      functionName: 'approve',
      args: [router, baseUnits]
    }),
    value: 0n
  }
}

export function buildDepositTx ({ quote, baseUnits }) {
  return {
    to: quote.router,
    data: encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: 'depositWithExpiry',
      args: [
        quote.inboundAddress,
        USDC_BASE_ADDRESS,
        baseUnits,
        quote.memo,
        BigInt(quote.expiry)
      ]
    }),
    value: 0n
  }
}

// ---------------------------------------------------------------------------
// Swap orchestration
// ---------------------------------------------------------------------------

export async function executeSwap ({
  usdc,
  dest,
  yes = false,
  dryRun = false,
  env = process.env,
  apiUrl,
  rpcUrl,
  fetchImpl = globalThis.fetch,
  publicClient: providedPublicClient,
  walletClient: providedWalletClient,
  account: providedAccount,
  fromAddress,
  waitForReceipt,
  now = Math.floor(Date.now() / 1000),
  minExpiryMarginS = DEFAULT_MIN_EXPIRY_MARGIN_S,
  logger = console
} = {}) {
  if (yes && dryRun) {
    throw new Error('--yes and --dry-run are mutually exclusive.')
  }
  const broadcast = Boolean(yes) && !dryRun

  const amount = parseUsdcAmount(usdc)
  const policy = getRefillPolicy(env)
  assertRefillPolicy(amount, policy)

  const destination = normalizeBchDestination(dest)

  if (fromAddress !== undefined && fromAddress !== null && !isAddress(fromAddress)) {
    throw new Error(`Invalid --from address: "${fromAddress}".`)
  }

  // Broadcast requires the key. Dry-run only uses it (if present) to derive the
  // sender address for simulation; it never signs or sends.
  const privateKey = broadcast
    ? loadRefillKey(env)
    : (env && env.THORCHAIN_REFILL_KEY ? loadRefillKey(env) : null)

  const resolvedApiUrl = apiUrl || env.THORCHAIN_API_URL || DEFAULT_THORCHAIN_API_URL
  const resolvedRpcUrl = rpcUrl || env.BASE_RPC_URL || DEFAULT_BASE_RPC_URL

  const quote = await fetchQuote({
    apiUrl: resolvedApiUrl,
    usdcBaseUnits: amount.baseUnits,
    thorUnits: amount.thorUnits,
    dest: destination,
    fetchImpl,
    now,
    minExpiryMarginS
  })

  const clients = createClients({
    rpcUrl: resolvedRpcUrl,
    privateKey,
    providedPublicClient,
    providedWalletClient,
    providedAccount
  })
  const { publicClient, walletClient, account } = clients

  const owner = fromAddress || (account ? account.address : null)
  const allowanceKnown = Boolean(owner)
  let allowance = null
  let approveNeeded = true

  if (allowanceKnown) {
    allowance = await readAllowance({ publicClient, owner, router: quote.router })
    approveNeeded = allowance < amount.baseUnits
  }

  const approveTx = buildApproveTx({ router: quote.router, baseUnits: amount.baseUnits })
  const depositTx = buildDepositTx({ quote, baseUnits: amount.baseUnits })

  const steps = []
  if (approveNeeded) {
    steps.push({
      name: 'approve',
      description: `USDC.approve(${quote.router}, ${amount.baseUnits} base units)`,
      tx: approveTx
    })
  }
  steps.push({
    name: 'deposit',
    description: 'router.depositWithExpiry(inbound_address, USDC, amount, memo, expiry)',
    tx: depositTx
  })

  const plan = {
    broadcast,
    dryRun: !broadcast,
    amount,
    destination,
    policy,
    quote,
    owner,
    allowanceKnown,
    allowance,
    approveNeeded,
    steps
  }

  logger.log(`Swap plan (${broadcast ? 'BROADCAST' : 'DRY RUN'})`)
  logger.log(`  amount: ${amount.decimalString} USDC (${amount.baseUnits} USDC base units, ${amount.thorUnits} THOR units)`)
  logger.log(`  destination: ${destination}`)
  logger.log(`  inbound address: ${quote.inboundAddress}`)
  logger.log(`  router: ${quote.router}`)
  logger.log(`  memo: ${quote.memo}`)
  logger.log(`  expected out: ${quote.expectedAmountOutBch} BCH (${quote.expectedAmountOut} 1e8 units)`)
  logger.log(`  fees: total=${quote.fees.totalBps} bps, slippage=${quote.fees.slippageBps} bps, outbound=${quote.fees.outbound}, liquidity=${quote.fees.liquidity}`)
  logger.log(`  expiry: ${quote.expiry} (${quote.expiry - now}s remaining)`)
  logger.log(`  recommended min in: ${quote.recommendedMinAmountIn} THOR units`)
  if (quote.totalSwapSeconds !== null) {
    logger.log(`  estimated swap time: ${quote.totalSwapSeconds}s`)
  }
  if (allowanceKnown) {
    logger.log(`  allowance for router: ${allowance} base units`)
    logger.log(`  approve: ${approveNeeded ? 'needed' : 'skipped (allowance already sufficient)'}`)
  } else {
    logger.log('  approve: unknown (no sender address; would check allowance and approve if needed)')
  }

  const gasEstimates = {}
  if (owner) {
    for (const step of steps) {
      if (step.name === 'deposit' && approveNeeded) {
        // The router pulls the USDC with transferFrom; while the router
        // allowance is 0 the deposit simulation reverts ('TC:transfer failed').
        // Skip it here — the --yes path sends the approve (and waits for its
        // receipt) before the deposit.
        logger.log('  simulated deposit: skipped (router allowance is 0; approve is sent first)')
        continue
      }
      const estimate = await publicClient.estimateGas({
        account: owner,
        to: step.tx.to,
        data: step.tx.data,
        value: step.tx.value
      })
      gasEstimates[step.name] = estimate
      logger.log(`  simulated ${step.name}: estimateGas=${estimate}`)
    }
  } else {
    logger.log('  simulation skipped (no sender address; set --from or THORCHAIN_REFILL_KEY)')
  }

  if (!broadcast) {
    logger.log('Dry run complete. No transaction was sent. Re-run with --yes to broadcast.')
    return {
      broadcast: false,
      txHash: null,
      plan,
      quote,
      gasEstimates
    }
  }

  if (!walletClient || !account) {
    throw new Error('A wallet client and account are required to broadcast.')
  }
  if (!owner) {
    throw new Error('Unable to determine sender address for broadcast.')
  }

  let approveHash = null
  let depositHash = null
  let lastSentNonce = null

  for (const step of steps) {
    // viem's local-account send path fills the nonce from RPC state that can
    // be stale right after a receipt, reusing the previous tx's nonce. Fetch
    // a fresh pending nonce right before each send and pass it explicitly.
    // The approve receipt is awaited below before the deposit nonce is fetched.
    const pendingNonce = await getPendingNonce({ publicClient, address: account.address })
    let nonce = pendingNonce
    if (lastSentNonce !== null && nonce <= lastSentNonce) {
      // Guard against an RPC whose pending nonce has not caught up to the tx
      // we just sent and confirmed; never reuse the previous nonce.
      nonce = lastSentNonce + 1
      logger.log(`  nonce: pending nonce ${pendingNonce} did not advance past ${lastSentNonce}; using ${nonce}`)
    }

    const hash = await walletClient.sendTransaction({
      account,
      to: step.tx.to,
      data: step.tx.data,
      value: step.tx.value,
      nonce
    })
    lastSentNonce = nonce
    logger.log(`  sent ${step.name}: ${hash} (nonce ${nonce})`)

    if (step.name === 'approve') {
      approveHash = hash
      const receiptFn = waitForReceipt || (typeof publicClient.waitForTransactionReceipt === 'function'
        ? publicClient.waitForTransactionReceipt.bind(publicClient)
        : null)
      if (receiptFn) {
        logger.log(`  waiting for approve receipt: ${hash}`)
        const receipt = await receiptFn({ hash })
        if (receipt && receipt.status === 'reverted') {
          throw new Error(`Approve transaction reverted: ${hash}`)
        }
      }
    } else if (step.name === 'deposit') {
      depositHash = hash
    }
  }

  if (!depositHash) {
    throw new Error('Deposit transaction was not broadcast.')
  }

  logger.log(`Inbound tx broadcast: ${depositHash}`)
  logger.log(`Watch status: node bin/thorchain-refill.mjs watch --tx ${depositHash}`)

  return {
    broadcast: true,
    txHash: depositHash,
    approveHash,
    plan,
    quote,
    gasEstimates
  }
}

// ---------------------------------------------------------------------------
// Watch (THORChain tx status polling)
// ---------------------------------------------------------------------------

export function normalizeTxHash (txHash) {
  if (typeof txHash !== 'string' || txHash.trim() === '') {
    throw new Error('Transaction hash is required.')
  }
  const trimmed = txHash.trim()
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new Error(`Invalid transaction hash: "${txHash}". Expected 64 hex characters (optional 0x prefix).`)
  }
  return trimmed.replace(/^0x/i, '').toUpperCase()
}

function pushIds (value, out) {
  if (!value) return
  if (Array.isArray(value)) {
    for (const item of value) pushIds(item, out)
    return
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed) out.push(trimmed)
    return
  }
  if (typeof value === 'object') {
    if (typeof value.id === 'string' && value.id.trim()) out.push(value.id.trim())
    if (typeof value.outbound_tx_id === 'string') pushIds(value.outbound_tx_id, out)
    if (value.outbound_tx_ids) pushIds(value.outbound_tx_ids, out)
  }
}

function collectOutboundIds (payload) {
  const found = []
  const stages = (payload && payload.stages) || {}

  pushIds(payload && payload.outbound_tx_id, found)
  pushIds(payload && payload.outbound_tx_ids, found)
  pushIds(payload && payload.out_txs, found)
  pushIds(stages.outbound_signed && stages.outbound_signed.outbound_tx_id, found)
  pushIds(stages.outbound_signed && stages.outbound_signed.outbound_tx_ids, found)
  pushIds(stages.outbound_signed && stages.outbound_signed.out_txs, found)
  pushIds(stages.outbound_observed && stages.outbound_observed.outbound_tx_id, found)
  pushIds(stages.outbound_observed && stages.outbound_observed.outbound_tx_ids, found)
  pushIds(stages.outbound_observed && stages.outbound_observed.out_txs, found)

  const deduped = []
  for (const id of found) {
    if (!deduped.includes(id)) deduped.push(id)
  }
  return deduped
}

export function parseTxStatus (payload) {
  const stages = (payload && payload.stages) || {}
  const inboundObserved = stages.inbound_observed || {}
  const inboundCounted = stages.inbound_confirmation_counted || {}
  const inboundFinalised = stages.inbound_finalised || {}
  const swapStatus = stages.swap_status || {}
  const outboundSigned = stages.outbound_signed || {}
  const outboundObserved = stages.outbound_observed || {}

  let phase = 'pending'
  if (inboundObserved.started || inboundObserved.completed) phase = 'inbound_observed'
  if (inboundCounted.completed) phase = 'inbound_confirmation_counted'
  if (inboundFinalised.completed) phase = 'inbound_finalised'
  if (swapStatus.swap_finalised === true) phase = 'swap_finalised'
  if (outboundSigned.signed === true) phase = 'outbound_signed'
  if (outboundObserved.completed === true) phase = 'outbound_observed'

  const outboundTxIds = collectOutboundIds(payload)
  const complete = outboundTxIds.length > 0 || outboundObserved.completed === true

  return { phase, complete, outboundTxIds }
}

export async function fetchTxStatus ({
  txHash,
  apiUrl = DEFAULT_THORCHAIN_API_URL,
  fetchImpl = globalThis.fetch
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('No fetch implementation available.')
  }

  const normalized = normalizeTxHash(txHash)
  // Verified live: path parameter form works; ?txid=... is not parsed by the gateway.
  const url = `${String(apiUrl).replace(/\/+$/, '')}/thorchain/tx/status/${normalized}`

  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { accept: 'application/json' }
  })

  let payload
  try {
    payload = await res.json()
  } catch (err) {
    throw new Error(`THORChain tx status request failed (HTTP ${res.status}): response was not valid JSON.`)
  }

  if (!res.ok) {
    const message = payload && payload.message ? payload.message : JSON.stringify(payload)
    throw new Error(`THORChain tx status request failed (HTTP ${res.status}): ${message}`)
  }

  return payload
}

function defaultSleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export async function watchTransaction ({
  txHash,
  apiUrl = DEFAULT_THORCHAIN_API_URL,
  intervalS = DEFAULT_WATCH_INTERVAL_S,
  timeoutS = DEFAULT_WATCH_TIMEOUT_S,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  now = () => Math.floor(Date.now() / 1000),
  logger = console
} = {}) {
  const normalizedHash = normalizeTxHash(txHash)
  const interval = Number(intervalS)
  const timeout = Number(timeoutS)
  if (!Number.isFinite(interval) || interval <= 0) {
    throw new Error(`Invalid watch interval: "${intervalS}". Expected a positive number of seconds.`)
  }
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error(`Invalid watch timeout: "${timeoutS}". Expected a positive number of seconds.`)
  }

  const startedAt = now()
  let lastPhase = null

  logger.log(`Watching THORChain tx: ${normalizedHash}`)

  while (true) {
    const payload = await fetchTxStatus({ txHash: normalizedHash, apiUrl, fetchImpl })
    const status = parseTxStatus(payload)

    if (status.phase !== lastPhase) {
      logger.log(`status: ${status.phase}`)
      lastPhase = status.phase
    }

    if (status.complete) {
      logger.log('status: complete')
      for (const id of status.outboundTxIds) {
        logger.log(`outbound txid: ${id}`)
      }
      return { ...status, txHash: normalizedHash }
    }

    if (now() - startedAt >= timeout) {
      throw new Error(`Timed out after ${timeout}s waiting for THORChain tx ${normalizedHash} (last status: ${status.phase}).`)
    }

    await sleep(interval * 1000)
  }
}

// ---------------------------------------------------------------------------
// CLI argument parsing / main
// ---------------------------------------------------------------------------

export const USAGE = `Usage:
  node bin/thorchain-refill.mjs quote --usdc <amount> [--dest <bch address>]
  node bin/thorchain-refill.mjs swap --usdc <amount> --dest <bch address> [--yes] [--dry-run] [--from <evm address>]
  node bin/thorchain-refill.mjs watch --tx <base tx hash> [--interval <s>] [--timeout <s>]

Environment:
  THORCHAIN_API_URL      default ${DEFAULT_THORCHAIN_API_URL}
  BASE_RPC_URL           default ${DEFAULT_BASE_RPC_URL}
  THORCHAIN_REFILL_KEY   0x-prefixed EVM private key (only needed to broadcast)
  REFILL_MIN_USDC        default ${DEFAULT_REFILL_MIN_USDC}
  REFILL_MAX_USDC        default ${DEFAULT_REFILL_MAX_USDC}`

const BOOLEAN_FLAGS = new Set(['yes', 'dry-run', 'help'])
const VALUE_FLAGS = new Set(['usdc', 'dest', 'tx', 'interval', 'timeout', 'from'])

export function parseArgs (argv) {
  const args = Array.isArray(argv) ? argv : []
  if (args.length === 0) {
    return { command: 'help', flags: {} }
  }

  let command = args[0]
  let rest = args.slice(1)
  if (command.startsWith('--')) {
    // Allow a leading --help.
    rest = args
    command = 'help'
  }

  const flags = {}
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument: "${token}".`)
    }

    let name = token.slice(2)
    let inlineValue
    const eq = name.indexOf('=')
    if (eq !== -1) {
      inlineValue = name.slice(eq + 1)
      name = name.slice(0, eq)
    }

    if (BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== undefined) {
        throw new Error(`Flag --${name} does not take a value.`)
      }
      flags[name] = true
      continue
    }

    if (!VALUE_FLAGS.has(name)) {
      throw new Error(`Unknown flag: --${name}.`)
    }

    let value
    if (inlineValue !== undefined) {
      value = inlineValue
    } else {
      value = rest[i + 1]
      if (value === undefined || String(value).startsWith('--')) {
        throw new Error(`Flag --${name} requires a value.`)
      }
      i++
    }
    flags[name] = value
  }

  return { command, flags }
}

export function logQuote (quote, amount, destination, now, logger = console) {
  logger.log(`THORChain quote: ${amount ? amount.decimalString + ' USDC' : ''} -> ${TO_ASSET}`)
  if (amount) {
    logger.log(`  amount: ${amount.thorUnits} THOR units (${amount.baseUnits} USDC base units)`)
  }
  if (destination) logger.log(`  destination: ${destination}`)
  logger.log(`  inbound address: ${quote.inboundAddress}`)
  logger.log(`  router: ${quote.router}`)
  logger.log(`  memo: ${quote.memo}`)
  logger.log(`  expected out: ${quote.expectedAmountOutBch} BCH (${quote.expectedAmountOut} 1e8 units)`)
  logger.log(`  fees: total=${quote.fees.totalBps} bps, slippage=${quote.fees.slippageBps} bps, outbound=${quote.fees.outbound}, liquidity=${quote.fees.liquidity}`)
  logger.log(`  expiry: ${quote.expiry} (${quote.expiry - now}s remaining)`)
  logger.log(`  recommended min in: ${quote.recommendedMinAmountIn} 1e8 units`)
  if (quote.dustThreshold !== null) logger.log(`  dust threshold: ${quote.dustThreshold}`)
  if (quote.totalSwapSeconds !== null) logger.log(`  total swap seconds: ${quote.totalSwapSeconds}`)
}

export async function main (argv, deps = {}) {
  const env = deps.env || process.env
  const logger = deps.logger || console
  const fetchImpl = deps.fetchImpl || globalThis.fetch
  const nowFn = deps.now || (() => Math.floor(Date.now() / 1000))

  const { command, flags } = parseArgs(argv)

  if (command === 'help' || flags.help) {
    logger.log(USAGE)
    return 0
  }

  if (command === 'quote') {
    if (!flags.usdc) throw new Error('Missing required flag --usdc <amount>.')
    const amount = parseUsdcAmount(flags.usdc)
    const destination = flags.dest ? normalizeBchDestination(flags.dest) : undefined
    const now = nowFn()
    const quote = await fetchQuote({
      apiUrl: env.THORCHAIN_API_URL || DEFAULT_THORCHAIN_API_URL,
      usdcBaseUnits: amount.baseUnits,
      thorUnits: amount.thorUnits,
      dest: destination,
      fetchImpl,
      now,
      minExpiryMarginS: deps.minExpiryMarginS === undefined ? DEFAULT_MIN_EXPIRY_MARGIN_S : deps.minExpiryMarginS
    })
    logQuote(quote, amount, destination, now, logger)
    return 0
  }

  if (command === 'swap') {
    if (!flags.usdc) throw new Error('Missing required flag --usdc <amount>.')
    if (!flags.dest) throw new Error('Missing required flag --dest <bch address>.')
    await executeSwap({
      usdc: flags.usdc,
      dest: flags.dest,
      yes: Boolean(flags.yes),
      dryRun: Boolean(flags['dry-run']),
      fromAddress: flags.from,
      env,
      apiUrl: env.THORCHAIN_API_URL || DEFAULT_THORCHAIN_API_URL,
      rpcUrl: env.BASE_RPC_URL || DEFAULT_BASE_RPC_URL,
      fetchImpl,
      publicClient: deps.publicClient,
      walletClient: deps.walletClient,
      account: deps.account,
      waitForReceipt: deps.waitForReceipt,
      now: nowFn(),
      minExpiryMarginS: deps.minExpiryMarginS === undefined ? DEFAULT_MIN_EXPIRY_MARGIN_S : deps.minExpiryMarginS,
      logger
    })
    return 0
  }

  if (command === 'watch') {
    if (!flags.tx) throw new Error('Missing required flag --tx <transaction hash>.')
    await watchTransaction({
      txHash: flags.tx,
      apiUrl: env.THORCHAIN_API_URL || DEFAULT_THORCHAIN_API_URL,
      intervalS: flags.interval === undefined ? DEFAULT_WATCH_INTERVAL_S : flags.interval,
      timeoutS: flags.timeout === undefined ? DEFAULT_WATCH_TIMEOUT_S : flags.timeout,
      fetchImpl,
      sleep: deps.sleep,
      now: deps.watchNow || (deps.now ? () => Math.floor(deps.now() / 1000) : undefined),
      logger
    })
    return 0
  }

  throw new Error(`Unknown command: "${command}". Run with --help for usage.`)
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  main(process.argv.slice(2))
    .then(code => {
      process.exitCode = code || 0
    })
    .catch(err => {
      const message = redactSecrets(err && err.message ? err.message : String(err), process.env)
      console.error(`Error: ${message}`)
      process.exitCode = 1
    })
}
