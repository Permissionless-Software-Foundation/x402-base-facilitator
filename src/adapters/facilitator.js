
import { x402Facilitator as X402Facilitator } from '@x402/core/facilitator'
import { registerExactEvmScheme } from '@x402/evm/exact/facilitator'
import { toFacilitatorEvmSigner } from '@x402/evm'
import { createWalletClient, http, publicActions } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { baseSepolia, base } from 'viem/chains'

class FacilitatorAdapter {
  constructor (localConfig = {}) {
    this.config = localConfig

    this.facilitator = new X402Facilitator()

    this.NETWORK = this.config.network || 'base'
    this.EVM_PRIVATE_KEY = this.config.evmPrivateKey

    this.createWalletClient = createWalletClient
    this.registerExactEvmScheme = registerExactEvmScheme
    this.privateKeyToAccount = privateKeyToAccount
    this.toFacilitatorEvmSigner = toFacilitatorEvmSigner

    this.start = this.start.bind(this)
  }

  async start () {
    try {
      if (!this.EVM_PRIVATE_KEY) {
        throw new Error("Property 'EVM_PRIVATE_KEY' must be a string!")
      }

      const _chainId = this.NETWORK === 'base' ? base?.id : baseSepolia?.id
      const chainId = `eip155:${_chainId}`
      // Initialize the EVM account from private key
      const evmAccount = this.privateKeyToAccount(this.EVM_PRIVATE_KEY)
      console.info(`EVM Facilitator account: ${evmAccount.address}`)

      // Create a Viem client with both wallet and public capabilities
      const viemClient = this.createWalletClient({
        account: evmAccount,
        chain: this.NETWORK === 'base' ? base : baseSepolia,
        transport: http()
      }).extend(publicActions)

      // Initialize the x402 Facilitator with EVM support

      const evmSigner = this.toFacilitatorEvmSigner({
        getCode: (args) => viemClient.getCode(args),
        address: evmAccount.address,
        readContract: (args) =>
          viemClient.readContract({
            ...args,
            args: args.args || []
          }),
        verifyTypedData: (args) => viemClient.verifyTypedData(args),
        writeContract: (args) =>
          viemClient.writeContract({
            ...args,
            args: args.args || []
          }),
        sendTransaction: (args) => viemClient.sendTransaction(args),
        waitForTransactionReceipt: (args) => viemClient.waitForTransactionReceipt(args)
      })

      this.registerExactEvmScheme(this.facilitator, {
        signer: evmSigner,
        networks: [chainId]

      })

      this.facilitator
        .onBeforeVerify(async (ctx) => { console.log('Before verify', ctx) })
        .onAfterVerify(async (ctx) => { console.log('After verify', ctx) })
        .onVerifyFailure(async (ctx) => { console.log('Verify failure', ctx) })
        .onBeforeSettle(async (ctx) => { console.log('Before settle', ctx) })
        .onAfterSettle(async (ctx) => { console.log('After settle', ctx) })
        .onSettleFailure(async (ctx) => { console.log('Settle failure', ctx) })

      return this.facilitator
    } catch (error) {
      console.error('Error in facilitator.js/start()')
      throw error
    }
  }
}

export default FacilitatorAdapter
