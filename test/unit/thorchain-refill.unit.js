/*
  Unit tests for bin/thorchain-refill.mjs.

  All HTTP and viem clients are mocked. No network calls, no broadcasts.
*/

import { assert } from 'chai'
import sinon from 'sinon'
import { decodeFunctionData } from 'viem'

import {
  DEFAULT_THORCHAIN_API_URL,
  ERC20_ABI,
  ROUTER_ABI,
  USDC_BASE_ADDRESS,
  FROM_ASSET,
  TO_ASSET,
  assertQuoteFresh,
  assertRecommendedMin,
  assertRefillPolicy,
  buildApproveTx,
  buildDepositTx,
  executeSwap,
  fetchQuote,
  fetchTxStatus,
  getRefillPolicy,
  loadRefillKey,
  logQuote,
  main,
  normalizeBchDestination,
  normalizeTxHash,
  parseArgs,
  parseQuote,
  parseTxStatus,
  parseUsdcAmount,
  redactSecrets,
  watchTransaction
} from '../../bin/thorchain-refill.mjs'

const NOW = 1797979223
const BCH_ADDR = 'qzl0d3gcqeypv4cy7gh8rgdszxa9vvm2acv7fqtd00'
const OWNER = '0x1111111111111111111111111111111111111111'
const INBOUND = '0x8f410a6999f56703f9299df5fbb7e43e07c1324e'
const ROUTER = '0x00dc6100103BC402d490aEE3F9a5560cBd91f1d4'
const TEST_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const APPROVE_HASH = '0x' + 'aa'.repeat(32)
const DEPOSIT_HASH = '0x' + 'bb'.repeat(32)

function quotePayload (overrides = {}) {
  return {
    inbound_address: INBOUND,
    inbound_confirmation_blocks: 12,
    inbound_confirmation_seconds: 2,
    outbound_delay_blocks: 0,
    outbound_delay_seconds: 0,
    fees: {
      asset: 'BCH.BCH',
      affiliate: '0',
      outbound: '133882',
      liquidity: '116557',
      total: '250439',
      slippage_bps: 21,
      total_bps: 46
    },
    router: ROUTER,
    expiry: NOW + 900,
    warning: 'Do not cache this response.',
    notes: 'approve router then depositWithExpiry',
    dust_threshold: '1000',
    recommended_min_amount_in: '80604000',
    expected_amount_out: '53313314',
    total_swap_seconds: 8,
    memo: `=:c:${BCH_ADDR}`,
    ...overrides
  }
}

function jsonResponse (payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload
  }
}

function makeLogger () {
  const lines = []
  return {
    lines,
    log: (...args) => lines.push(args.join(' '))
  }
}

function makePublicClient ({ allowance = 0n, estimateGas = 21000n, receiptStatus = 'success', pendingNonces = [4, 5] } = {}) {
  let nonceIndex = 0
  return {
    readContract: sinon.stub().resolves(allowance),
    estimateGas: sinon.stub().resolves(estimateGas),
    getTransactionCount: sinon.stub().callsFake(async () => pendingNonces[Math.min(nonceIndex++, pendingNonces.length - 1)]),
    waitForTransactionReceipt: sinon.stub().resolves({ status: receiptStatus })
  }
}

function makeWalletClient (hashes = [APPROVE_HASH, DEPOSIT_HASH]) {
  let i = 0
  return {
    sendTransaction: sinon.stub().callsFake(async () => hashes[Math.min(i++, hashes.length - 1)])
  }
}

describe('#thorchain-refill', () => {
  let sandbox

  beforeEach(() => {
    sandbox = sinon.createSandbox()
  })

  afterEach(() => sandbox.restore())

  describe('#parseUsdcAmount', () => {
    it('should scale whole USDC to 6-decimal base units and 1e8 THOR units', () => {
      const result = parseUsdcAmount('100')

      assert.equal(result.decimalString, '100')
      assert.equal(result.baseUnits, 100000000n)
      assert.equal(result.thorUnits, 10000000000n)
    })

    it('should scale fractional USDC correctly', () => {
      const result = parseUsdcAmount('50.123456')

      assert.equal(result.decimalString, '50.123456')
      assert.equal(result.baseUnits, 50123456n)
      assert.equal(result.thorUnits, 5012345600n)
    })

    it('should pad short fractional parts', () => {
      const result = parseUsdcAmount('1.5')

      assert.equal(result.baseUnits, 1500000n)
      assert.equal(result.thorUnits, 150000000n)
    })

    it('should reject more than 6 decimal places', () => {
      assert.throws(() => parseUsdcAmount('1.1234567'), /At most 6 decimal places/)
    })

    it('should reject zero and negative amounts', () => {
      assert.throws(() => parseUsdcAmount('0'), /greater than zero/)
      assert.throws(() => parseUsdcAmount('-10'), /Invalid USDC amount/)
    })

    it('should reject non-numeric amounts', () => {
      assert.throws(() => parseUsdcAmount('abc'), /Invalid USDC amount/)
      assert.throws(() => parseUsdcAmount(''), /Invalid USDC amount/)
    })
  })

  describe('#policy', () => {
    it('should use default min/max USDC policy', () => {
      const policy = getRefillPolicy({})

      assert.equal(policy.min.baseUnits, 50000000n)
      assert.equal(policy.max.baseUnits, 2000000000n)
    })

    it('should honor REFILL_MIN_USDC and REFILL_MAX_USDC overrides', () => {
      const policy = getRefillPolicy({ REFILL_MIN_USDC: '10', REFILL_MAX_USDC: '25.5' })

      assert.equal(policy.min.baseUnits, 10000000n)
      assert.equal(policy.max.baseUnits, 25500000n)
    })

    it('should reject a policy where min is greater than max', () => {
      assert.throws(() => getRefillPolicy({ REFILL_MIN_USDC: '100', REFILL_MAX_USDC: '50' }), /greater than REFILL_MAX_USDC/)
    })

    it('should accept amounts at the policy boundaries', () => {
      const policy = getRefillPolicy({})

      assert.doesNotThrow(() => assertRefillPolicy(parseUsdcAmount('50'), policy))
      assert.doesNotThrow(() => assertRefillPolicy(parseUsdcAmount('2000'), policy))
    })

    it('should reject amounts below REFILL_MIN_USDC', () => {
      const policy = getRefillPolicy({})

      assert.throws(() => assertRefillPolicy(parseUsdcAmount('49.99'), policy), /below REFILL_MIN_USDC/)
    })

    it('should reject amounts above REFILL_MAX_USDC', () => {
      const policy = getRefillPolicy({})

      assert.throws(() => assertRefillPolicy(parseUsdcAmount('2000.000001'), policy), /above REFILL_MAX_USDC/)
    })
  })

  describe('#normalizeBchDestination', () => {
    it('should strip the bitcoincash: prefix', () => {
      assert.equal(normalizeBchDestination(`bitcoincash:${BCH_ADDR}`), BCH_ADDR)
    })

    it('should accept a bare cashaddr', () => {
      assert.equal(normalizeBchDestination(BCH_ADDR), BCH_ADDR)
    })

    it('should accept and lowercase an uppercase cashaddr', () => {
      assert.equal(normalizeBchDestination(BCH_ADDR.toUpperCase()), BCH_ADDR)
    })

    it('should reject mixed case', () => {
      assert.throws(() => normalizeBchDestination('Qzl0d3gcqeypv4cy7gh8rgdszxa9vvm2acv7fqtd00'), /mixed upper\/lower case/)
    })

    it('should reject invalid cashaddr shapes', () => {
      assert.throws(() => normalizeBchDestination('not-an-address'), /Invalid BCH cashaddr/)
      assert.throws(() => normalizeBchDestination('qp6x9q9q9q9q9q9q9q9q9q9q9q9q9q9q9q9q'), /Invalid BCH cashaddr/)
      assert.throws(() => normalizeBchDestination(''), /required/)
    })

    it('should reject unsupported prefixes', () => {
      assert.throws(() => normalizeBchDestination(`bchtest:${BCH_ADDR}`), /Unsupported BCH address prefix/)
    })
  })

  describe('#parseQuote', () => {
    it('should parse a THORChain quote response', () => {
      const quote = parseQuote(quotePayload())

      assert.equal(quote.inboundAddress, INBOUND)
      assert.equal(quote.router, ROUTER)
      assert.equal(quote.memo, `=:c:${BCH_ADDR}`)
      assert.equal(quote.expiry, NOW + 900)
      assert.equal(quote.expectedAmountOut, 53313314n)
      assert.equal(quote.expectedAmountOutBch, '0.53313314')
      assert.equal(quote.recommendedMinAmountIn, 80604000n)
      assert.equal(quote.fees.totalBps, 46)
      assert.equal(quote.fees.slippageBps, 21)
      assert.equal(quote.totalSwapSeconds, 8)
    })

    it('should reject missing required fields', () => {
      const payload = quotePayload()
      delete payload.inbound_address

      assert.throws(() => parseQuote(payload), /missing required field "inbound_address"/)
    })

    it('should reject invalid addresses', () => {
      assert.throws(() => parseQuote(quotePayload({ router: '0x1234' })), /invalid router address/)
      assert.throws(() => parseQuote(quotePayload({ inbound_address: '0x1234' })), /invalid inbound_address/)
    })

    it('should reject malformed numeric fields', () => {
      assert.throws(() => parseQuote(quotePayload({ expected_amount_out: 'abc' })), /invalid expected_amount_out/)
      assert.throws(() => parseQuote(quotePayload({ recommended_min_amount_in: 'abc' })), /invalid recommended_min_amount_in/)
      assert.throws(() => parseQuote(quotePayload({ expiry: 'abc' })), /invalid expiry/)
    })
  })

  describe('#quote guards', () => {
    it('should reject quotes expiring too soon', () => {
      const quote = parseQuote(quotePayload({ expiry: NOW + 30 }))

      assert.throws(() => assertQuoteFresh(quote, { now: NOW, minExpiryMarginS: 120 }), /expires too soon/)
    })

    it('should accept quotes with enough remaining time', () => {
      const quote = parseQuote(quotePayload({ expiry: NOW + 900 }))

      assert.doesNotThrow(() => assertQuoteFresh(quote, { now: NOW, minExpiryMarginS: 120 }))
    })

    it('should reject amounts below recommended_min_amount_in', () => {
      const quote = parseQuote(quotePayload({ recommended_min_amount_in: '80604000' }))

      assert.throws(() => assertRecommendedMin(quote, 50000000n), /below quote recommended_min_amount_in/)
      assert.doesNotThrow(() => assertRecommendedMin(quote, 80604000n))
    })
  })

  describe('#fetchQuote', () => {
    it('should build the quote URL, strip the BCH prefix and parse the response', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload()))

      const quote = await fetchQuote({
        apiUrl: DEFAULT_THORCHAIN_API_URL,
        usdcBaseUnits: 100000000n,
        thorUnits: 10000000000n,
        dest: `bitcoincash:${BCH_ADDR}`,
        fetchImpl,
        now: NOW
      })

      assert.equal(fetchImpl.callCount, 1)
      const url = new URL(fetchImpl.firstCall.args[0])
      assert.equal(url.origin + url.pathname, `${DEFAULT_THORCHAIN_API_URL}/thorchain/quote/swap`)
      assert.equal(url.searchParams.get('from_asset'), FROM_ASSET)
      assert.equal(url.searchParams.get('to_asset'), TO_ASSET)
      assert.equal(url.searchParams.get('amount'), '10000000000')
      assert.equal(url.searchParams.get('destination'), BCH_ADDR)
      assert.notInclude(url.searchParams.get('destination'), 'bitcoincash:')
      assert.equal(quote.expectedAmountOut, 53313314n)
    })

    it('should omit destination when not supplied', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload()))

      await fetchQuote({
        usdcBaseUnits: 100000000n,
        thorUnits: 10000000000n,
        fetchImpl,
        now: NOW
      })

      const url = new URL(fetchImpl.firstCall.args[0])
      assert.isFalse(url.searchParams.has('destination'))
    })

    it('should surface THORChain HTTP error messages', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse({ code: 3, message: 'bad destination address' }, 400))

      try {
        await fetchQuote({
          usdcBaseUnits: 100000000n,
          thorUnits: 10000000000n,
          dest: BCH_ADDR,
          fetchImpl,
          now: NOW
        })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'HTTP 400')
        assert.include(err.message, 'bad destination address')
      }
    })

    it('should enforce expiry and recommended minimum guards', async () => {
      const staleFetch = sinon.stub().resolves(jsonResponse(quotePayload({ expiry: NOW + 10 })))
      try {
        await fetchQuote({ usdcBaseUnits: 100000000n, thorUnits: 10000000000n, dest: BCH_ADDR, fetchImpl: staleFetch, now: NOW })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'expires too soon')
      }

      const minFetch = sinon.stub().resolves(jsonResponse(quotePayload({ recommended_min_amount_in: '999999999999' })))
      try {
        await fetchQuote({ usdcBaseUnits: 100000000n, thorUnits: 10000000000n, dest: BCH_ADDR, fetchImpl: minFetch, now: NOW })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'below quote recommended_min_amount_in')
      }
    })
  })

  describe('#key handling', () => {
    it('should load a valid 0x-prefixed private key', () => {
      assert.equal(loadRefillKey({ THORCHAIN_REFILL_KEY: TEST_KEY }), TEST_KEY)
    })

    it('should throw when the key is missing', () => {
      assert.throws(() => loadRefillKey({}), /THORCHAIN_REFILL_KEY is not set/)
    })

    it('should reject malformed keys without echoing the value', () => {
      const badKey = '0xnot-a-real-key'
      try {
        loadRefillKey({ THORCHAIN_REFILL_KEY: badKey })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'THORCHAIN_REFILL_KEY is invalid')
        assert.notInclude(err.message, badKey)
      }
    })

    it('should redact the key from error text', () => {
      const text = redactSecrets(`failed with ${TEST_KEY} in message`, { THORCHAIN_REFILL_KEY: TEST_KEY })

      assert.notInclude(text, TEST_KEY)
      assert.include(text, '[REDACTED]')
    })
  })

  describe('#tx builders', () => {
    it('should build the USDC approve calldata', () => {
      const tx = buildApproveTx({ router: ROUTER, baseUnits: 100000000n })

      assert.equal(tx.to, USDC_BASE_ADDRESS)
      assert.equal(tx.value, 0n)
      assert.equal(tx.data.slice(0, 10), '0x095ea7b3')
      const decoded = decodeFunctionData({ abi: ERC20_ABI, data: tx.data })
      assert.equal(decoded.functionName, 'approve')
      assert.equal(decoded.args[0].toLowerCase(), ROUTER.toLowerCase())
      assert.equal(decoded.args[1], 100000000n)
    })

    it('should build the router depositWithExpiry calldata with selector 0x44bc937b', () => {
      const quote = parseQuote(quotePayload())
      const tx = buildDepositTx({ quote, baseUnits: 100000000n })

      assert.equal(tx.to, ROUTER)
      assert.equal(tx.value, 0n)
      assert.equal(tx.data.slice(0, 10), '0x44bc937b')
      const decoded = decodeFunctionData({ abi: ROUTER_ABI, data: tx.data })
      assert.equal(decoded.functionName, 'depositWithExpiry')
      assert.equal(decoded.args[0].toLowerCase(), INBOUND.toLowerCase())
      assert.equal(decoded.args[1].toLowerCase(), USDC_BASE_ADDRESS.toLowerCase())
      assert.equal(decoded.args[2], 100000000n)
      assert.equal(decoded.args[3], `=:c:${BCH_ADDR}`)
      assert.equal(decoded.args[4], BigInt(NOW + 900))
    })
  })

  describe('#executeSwap dry-run', () => {
    it('should fetch a fresh quote, simulate, and never call sendTransaction', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload()))
      const publicClient = makePublicClient({ allowance: 0n })
      const walletClient = makeWalletClient()
      const logger = makeLogger()

      const result = await executeSwap({
        usdc: '100',
        dest: `bitcoincash:${BCH_ADDR}`,
        env: {},
        fetchImpl,
        publicClient,
        walletClient,
        account: { address: OWNER },
        now: NOW,
        logger
      })

      assert.isFalse(result.broadcast)
      assert.isNull(result.txHash)
      assert.equal(fetchImpl.callCount, 1)
      assert.isTrue(result.plan.approveNeeded)
      assert.equal(result.plan.steps.length, 2)
      assert.isTrue(publicClient.readContract.calledOnce)
      assert.equal(publicClient.estimateGas.callCount, 1, 'deposit simulation is skipped while the router allowance is 0')
      assert.isFalse(walletClient.sendTransaction.called)
      assert.equal(result.gasEstimates.approve, 21000n)
      assert.isUndefined(result.gasEstimates.deposit)
      assert.include(logger.lines.join('\n'), 'Dry run complete')
      assert.include(logger.lines.join('\n'), 'approve: needed')
      assert.include(logger.lines.join('\n'), 'simulated deposit: skipped')
    })

    it('should skip approve when allowance is already sufficient', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload()))
      const publicClient = makePublicClient({ allowance: 200000000n })
      const walletClient = makeWalletClient()
      const logger = makeLogger()

      const result = await executeSwap({
        usdc: '100',
        dest: BCH_ADDR,
        env: {},
        fetchImpl,
        publicClient,
        walletClient,
        account: { address: OWNER },
        now: NOW,
        logger
      })

      assert.isFalse(result.plan.approveNeeded)
      assert.equal(result.plan.steps.length, 1)
      assert.equal(result.plan.steps[0].name, 'deposit')
      assert.equal(publicClient.estimateGas.callCount, 1)
      assert.isFalse(walletClient.sendTransaction.called)
      assert.include(logger.lines.join('\n'), 'approve: skipped')
    })

    it('should print a plan without simulating when no sender address is known', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload()))
      const publicClient = makePublicClient()
      const logger = makeLogger()

      const result = await executeSwap({
        usdc: '100',
        dest: BCH_ADDR,
        env: {},
        fetchImpl,
        publicClient,
        now: NOW,
        logger
      })

      assert.isFalse(result.plan.allowanceKnown)
      assert.isTrue(result.plan.approveNeeded)
      assert.equal(publicClient.readContract.callCount, 0)
      assert.equal(publicClient.estimateGas.callCount, 0)
      assert.include(logger.lines.join('\n'), 'simulation skipped')
    })

    it('should reject --yes together with --dry-run', async () => {
      const fetchImpl = sinon.stub()

      try {
        await executeSwap({ usdc: '100', dest: BCH_ADDR, yes: true, dryRun: true, fetchImpl, env: {} })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'mutually exclusive')
      }
      assert.equal(fetchImpl.callCount, 0)
    })
  })

  describe('#executeSwap guards', () => {
    it('should refuse amounts outside the min/max policy before fetching a quote', async () => {
      const fetchImpl = sinon.stub()

      try {
        await executeSwap({ usdc: '49', dest: BCH_ADDR, fetchImpl, env: {}, now: NOW })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'below REFILL_MIN_USDC')
      }

      try {
        await executeSwap({ usdc: '2001', dest: BCH_ADDR, fetchImpl, env: {}, now: NOW })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'above REFILL_MAX_USDC')
      }

      assert.equal(fetchImpl.callCount, 0)
    })

    it('should honor env policy overrides', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload()))
      const publicClient = makePublicClient()
      const result = await executeSwap({
        usdc: '10',
        dest: BCH_ADDR,
        env: { REFILL_MIN_USDC: '5', REFILL_MAX_USDC: '15' },
        fetchImpl,
        publicClient,
        fromAddress: OWNER,
        now: NOW,
        logger: makeLogger()
      })

      assert.isFalse(result.broadcast)
    })

    it('should refuse an expiring quote', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload({ expiry: NOW + 30 })))
      const publicClient = makePublicClient()

      try {
        await executeSwap({ usdc: '100', dest: BCH_ADDR, fetchImpl, env: {}, publicClient, now: NOW })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'expires too soon')
      }
    })

    it('should refuse amounts below recommended_min_amount_in', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload({ recommended_min_amount_in: '80604000' })))

      try {
        await executeSwap({
          usdc: '0.5',
          dest: BCH_ADDR,
          fetchImpl,
          env: { REFILL_MIN_USDC: '0.1' },
          now: NOW
        })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'below quote recommended_min_amount_in')
      }
    })

    it('should require THORCHAIN_REFILL_KEY when broadcasting', async () => {
      const fetchImpl = sinon.stub()

      try {
        await executeSwap({ usdc: '100', dest: BCH_ADDR, yes: true, fetchImpl, env: {}, now: NOW })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'THORCHAIN_REFILL_KEY is not set')
      }
      assert.equal(fetchImpl.callCount, 0)
    })
  })

  describe('#executeSwap broadcast (--yes, mocked wallet)', () => {
    it('should approve first, wait for the receipt, then deposit and print the watch command', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload()))
      const publicClient = makePublicClient({ allowance: 0n })
      const walletClient = makeWalletClient([APPROVE_HASH, DEPOSIT_HASH])
      const logger = makeLogger()

      const result = await executeSwap({
        usdc: '100',
        dest: BCH_ADDR,
        yes: true,
        env: { THORCHAIN_REFILL_KEY: TEST_KEY },
        fetchImpl,
        publicClient,
        walletClient,
        now: NOW,
        logger
      })

      assert.isTrue(result.broadcast)
      assert.equal(result.approveHash, APPROVE_HASH)
      assert.equal(result.txHash, DEPOSIT_HASH)
      assert.equal(walletClient.sendTransaction.callCount, 2)

      const approveCall = walletClient.sendTransaction.firstCall.args[0]
      assert.equal(approveCall.to, USDC_BASE_ADDRESS)
      assert.equal(approveCall.data.slice(0, 10), '0x095ea7b3')

      const depositCall = walletClient.sendTransaction.secondCall.args[0]
      assert.equal(depositCall.to, ROUTER)
      assert.equal(depositCall.data.slice(0, 10), '0x44bc937b')

      assert.equal(publicClient.getTransactionCount.callCount, 2, 'a fresh nonce is fetched for each send')
      assert.deepEqual(publicClient.getTransactionCount.firstCall.args[0], { address: result.plan.owner, blockTag: 'pending' })
      assert.deepEqual(publicClient.getTransactionCount.secondCall.args[0], { address: result.plan.owner, blockTag: 'pending' })
      assert.equal(approveCall.nonce, 4)
      assert.equal(depositCall.nonce, 5)
      assert.notEqual(depositCall.nonce, approveCall.nonce, 'deposit must not reuse the approve nonce')
      assert.isTrue(publicClient.getTransactionCount.firstCall.calledBefore(walletClient.sendTransaction.firstCall))
      assert.isTrue(publicClient.waitForTransactionReceipt.calledBefore(publicClient.getTransactionCount.secondCall))
      assert.isTrue(publicClient.getTransactionCount.secondCall.calledBefore(walletClient.sendTransaction.secondCall))

      assert.isTrue(publicClient.waitForTransactionReceipt.calledOnce)
      assert.equal(publicClient.waitForTransactionReceipt.firstCall.args[0].hash, APPROVE_HASH)
      assert.isTrue(publicClient.waitForTransactionReceipt.calledBefore(walletClient.sendTransaction.secondCall))

      const output = logger.lines.join('\n')
      assert.include(output, `watch --tx ${DEPOSIT_HASH}`)
      assert.notInclude(output, TEST_KEY)
    })

    it('should skip approve and send only the deposit when allowance is sufficient', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload()))
      const publicClient = makePublicClient({ allowance: 500000000n })
      const walletClient = makeWalletClient([DEPOSIT_HASH])
      const logger = makeLogger()

      const result = await executeSwap({
        usdc: '100',
        dest: BCH_ADDR,
        yes: true,
        env: { THORCHAIN_REFILL_KEY: TEST_KEY },
        fetchImpl,
        publicClient,
        walletClient,
        now: NOW,
        logger
      })

      assert.isNull(result.approveHash)
      assert.equal(result.txHash, DEPOSIT_HASH)
      assert.equal(walletClient.sendTransaction.callCount, 1)
      assert.equal(publicClient.waitForTransactionReceipt.callCount, 0)
      assert.equal(publicClient.getTransactionCount.callCount, 1)
      assert.deepEqual(publicClient.getTransactionCount.firstCall.args[0], { address: result.plan.owner, blockTag: 'pending' })
      assert.equal(walletClient.sendTransaction.firstCall.args[0].nonce, 4)
      assert.notInclude(logger.lines.join('\n'), TEST_KEY)
    })

    it('should not reuse the approve nonce when the RPC pending nonce lags behind the receipt', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload()))
      // The RPC keeps reporting nonce 7 even after the approve receipt.
      const publicClient = makePublicClient({ allowance: 0n, pendingNonces: [7] })
      const walletClient = makeWalletClient([APPROVE_HASH, DEPOSIT_HASH])
      const logger = makeLogger()

      const result = await executeSwap({
        usdc: '100',
        dest: BCH_ADDR,
        yes: true,
        env: { THORCHAIN_REFILL_KEY: TEST_KEY },
        fetchImpl,
        publicClient,
        walletClient,
        now: NOW,
        logger
      })

      assert.isTrue(result.broadcast)
      assert.equal(walletClient.sendTransaction.callCount, 2)
      assert.equal(publicClient.getTransactionCount.callCount, 2)
      assert.equal(walletClient.sendTransaction.firstCall.args[0].nonce, 7)
      assert.equal(walletClient.sendTransaction.secondCall.args[0].nonce, 8)
      assert.notEqual(walletClient.sendTransaction.secondCall.args[0].nonce, walletClient.sendTransaction.firstCall.args[0].nonce)
      assert.include(logger.lines.join('\n'), 'did not advance past 7; using 8')
    })

    it('should fetch a fresh nonce for each single-deposit re-run in the same process', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload()))
      const publicClient = makePublicClient({ allowance: 500000000n, pendingNonces: [9, 10] })
      const walletClient = makeWalletClient([DEPOSIT_HASH, DEPOSIT_HASH])
      const env = { THORCHAIN_REFILL_KEY: TEST_KEY }

      await executeSwap({ usdc: '100', dest: BCH_ADDR, yes: true, env, fetchImpl, publicClient, walletClient, now: NOW, logger: makeLogger() })
      await executeSwap({ usdc: '100', dest: BCH_ADDR, yes: true, env, fetchImpl, publicClient, walletClient, now: NOW, logger: makeLogger() })

      assert.equal(publicClient.getTransactionCount.callCount, 2)
      assert.equal(walletClient.sendTransaction.callCount, 2)
      assert.equal(walletClient.sendTransaction.firstCall.args[0].nonce, 9)
      assert.equal(walletClient.sendTransaction.secondCall.args[0].nonce, 10)
    })

    it('should abort if the approve transaction reverts', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload()))
      const publicClient = makePublicClient({ allowance: 0n, receiptStatus: 'reverted' })
      const walletClient = makeWalletClient([APPROVE_HASH, DEPOSIT_HASH])
      const logger = makeLogger()

      try {
        await executeSwap({
          usdc: '100',
          dest: BCH_ADDR,
          yes: true,
          env: { THORCHAIN_REFILL_KEY: TEST_KEY },
          fetchImpl,
          publicClient,
          walletClient,
          now: NOW,
          logger
        })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Approve transaction reverted')
      }

      assert.equal(walletClient.sendTransaction.callCount, 1)
    })
  })

  describe('#watch tx status', () => {
    it('should normalize and validate transaction hashes', () => {
      assert.equal(normalizeTxHash('0x' + 'ab'.repeat(32)), 'AB'.repeat(32))
      assert.throws(() => normalizeTxHash('0x1234'), /Invalid transaction hash/)
      assert.throws(() => normalizeTxHash(''), /required/)
    })

    it('should fetch tx status via the path-parameter endpoint', async () => {
      const txHash = '0x' + 'ab'.repeat(32)
      const fetchImpl = sinon.stub().resolves(jsonResponse({ stages: { inbound_observed: { started: false, completed: false } } }))

      const payload = await fetchTxStatus({
        txHash,
        apiUrl: 'https://example.test/thorchain_api',
        fetchImpl
      })

      assert.equal(fetchImpl.callCount, 1)
      assert.equal(fetchImpl.firstCall.args[0], `https://example.test/thorchain_api/thorchain/tx/status/${'AB'.repeat(32)}`)
      assert.isObject(payload.stages)
    })

    it('should parse pending, intermediate and complete states', () => {
      const pending = parseTxStatus({ stages: { inbound_observed: { started: false, final_count: 0, completed: false } } })
      assert.equal(pending.phase, 'pending')
      assert.isFalse(pending.complete)
      assert.deepEqual(pending.outboundTxIds, [])

      const inbound = parseTxStatus({
        stages: {
          inbound_observed: { started: true, completed: true },
          inbound_confirmation_counted: { completed: true },
          inbound_finalised: { completed: true },
          swap_status: { swap_finalised: true }
        }
      })
      assert.equal(inbound.phase, 'swap_finalised')
      assert.isFalse(inbound.complete)

      const complete = parseTxStatus({
        stages: {
          inbound_observed: { started: true, completed: true },
          inbound_finalised: { completed: true },
          swap_status: { swap_finalised: true },
          outbound_signed: { signed: true, outbound_tx_id: 'ABC123' }
        }
      })
      assert.equal(complete.phase, 'outbound_signed')
      assert.isTrue(complete.complete)
      assert.deepEqual(complete.outboundTxIds, ['ABC123'])
    })

    it('should collect outbound ids from out_txs objects', () => {
      const status = parseTxStatus({
        stages: {
          outbound_signed: { signed: true },
          outbound_observed: { completed: true, outbound_tx_ids: ['ID1', 'ID2'] }
        },
        out_txs: [{ id: 'ID3' }]
      })

      assert.equal(status.phase, 'outbound_observed')
      assert.isTrue(status.complete)
      assert.sameMembers(status.outboundTxIds, ['ID1', 'ID2', 'ID3'])
    })

    it('should poll pending -> complete and print outbound txids', async () => {
      const responses = [
        jsonResponse({ stages: { inbound_observed: { started: false, completed: false } } }),
        jsonResponse({ stages: { inbound_observed: { started: true, completed: true }, inbound_finalised: { completed: true } } }),
        jsonResponse({
          stages: {
            inbound_observed: { started: true, completed: true },
            inbound_finalised: { completed: true },
            swap_status: { swap_finalised: true },
            outbound_signed: { signed: true, outbound_tx_id: 'OUTBOUND_TX_1' }
          }
        })
      ]
      const fetchImpl = sinon.stub()
      fetchImpl.onCall(0).resolves(responses[0])
      fetchImpl.onCall(1).resolves(responses[1])
      fetchImpl.onCall(2).resolves(responses[2])

      let clock = 0
      const logger = makeLogger()
      const result = await watchTransaction({
        txHash: '0x' + 'ab'.repeat(32),
        intervalS: 5,
        timeoutS: 60,
        fetchImpl,
        sleep: async ms => { clock += ms / 1000 },
        now: () => clock,
        logger
      })

      assert.isTrue(result.complete)
      assert.equal(result.phase, 'outbound_signed')
      assert.deepEqual(result.outboundTxIds, ['OUTBOUND_TX_1'])
      assert.equal(fetchImpl.callCount, 3)
      assert.equal(clock, 10)

      const output = logger.lines.join('\n')
      assert.include(output, 'status: pending')
      assert.include(output, 'status: inbound_finalised')
      assert.include(output, 'status: outbound_signed')
      assert.include(output, 'status: complete')
      assert.include(output, 'outbound txid: OUTBOUND_TX_1')
    })

    it('should time out when the swap never completes', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse({
        stages: { inbound_observed: { started: false, completed: false } }
      }))

      let clock = 0
      try {
        await watchTransaction({
          txHash: '0x' + 'ab'.repeat(32),
          intervalS: 5,
          timeoutS: 10,
          fetchImpl,
          sleep: async ms => { clock += ms / 1000 },
          now: () => clock,
          logger: makeLogger()
        })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Timed out after 10s')
      }

      assert.equal(fetchImpl.callCount, 3)
      assert.equal(clock, 10)
    })

    it('should reject invalid watch intervals/timeouts', async () => {
      try {
        await watchTransaction({ txHash: '0x' + 'ab'.repeat(32), intervalS: 0, fetchImpl: sinon.stub() })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Invalid watch interval')
      }

      try {
        await watchTransaction({ txHash: '0x' + 'ab'.repeat(32), timeoutS: -1, fetchImpl: sinon.stub() })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Invalid watch timeout')
      }
    })
  })

  describe('#CLI', () => {
    it('should parse subcommands and flags', () => {
      assert.deepEqual(parseArgs(['quote', '--usdc', '100', '--dest', `bitcoincash:${BCH_ADDR}`]), {
        command: 'quote',
        flags: { usdc: '100', dest: `bitcoincash:${BCH_ADDR}` }
      })

      assert.deepEqual(parseArgs(['swap', '--usdc=100', '--dest', BCH_ADDR, '--yes']), {
        command: 'swap',
        flags: { usdc: '100', dest: BCH_ADDR, yes: true }
      })

      assert.deepEqual(parseArgs(['watch', '--tx', '0x' + 'ab'.repeat(32), '--interval', '5']), {
        command: 'watch',
        flags: { tx: '0x' + 'ab'.repeat(32), interval: '5' }
      })
    })

    it('should reject malformed CLI flags', () => {
      assert.throws(() => parseArgs(['quote', '--usdc']), /requires a value/)
      assert.throws(() => parseArgs(['quote', '--bogus', '1']), /Unknown flag/)
      assert.throws(() => parseArgs(['swap', '--yes=true']), /does not take a value/)
      assert.throws(() => parseArgs(['quote', 'positional']), /Unexpected argument/)
    })

    it('should run the quote command with a mocked HTTP response', async () => {
      const fetchImpl = sinon.stub().resolves(jsonResponse(quotePayload()))
      const logger = makeLogger()

      const code = await main(['quote', '--usdc', '100', '--dest', `bitcoincash:${BCH_ADDR}`], {
        env: {},
        fetchImpl,
        now: () => NOW,
        logger
      })

      assert.equal(code, 0)
      const output = logger.lines.join('\n')
      assert.include(output, INBOUND)
      assert.include(output, ROUTER)
      assert.include(output, `=:c:${BCH_ADDR}`)
      assert.include(output, 'total=46 bps')
      assert.include(output, 'slippage=21 bps')
      assert.include(output, 'total swap seconds: 8')
    })

    it('should log a quote without needing a key', () => {
      const logger = makeLogger()
      const quote = parseQuote(quotePayload())
      logQuote(quote, parseUsdcAmount('100'), BCH_ADDR, NOW, logger)

      const output = logger.lines.join('\n')
      assert.include(output, 'expected out: 0.53313314 BCH')
      assert.include(output, 'recommended min in: 80604000')
      assert.include(output, `expiry: ${NOW + 900} (900s remaining)`)
    })

    it('should print help and unknown-command errors', async () => {
      const logger = makeLogger()
      const code = await main(['--help'], { logger })

      assert.equal(code, 0)
      assert.include(logger.lines.join('\n'), 'Usage:')

      try {
        await main(['bogus'], { logger })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Unknown command')
      }
    })

    it('should require --usdc and --dest for swap', async () => {
      try {
        await main(['swap', '--usdc', '100'], { env: {}, logger: makeLogger() })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Missing required flag --dest')
      }

      try {
        await main(['swap', '--dest', BCH_ADDR], { env: {}, logger: makeLogger() })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Missing required flag --usdc')
      }
    })
  })
})
