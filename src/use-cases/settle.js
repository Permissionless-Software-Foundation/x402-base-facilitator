/*
  This library contains business-logic for dealing with settle x402 payment transactions.
*/

import wlogger from '../adapters/wlogger.js'

class SettleLib {
  constructor (localConfig = {}) {
    // console.log('User localConfig: ', localConfig)
    this.adapters = localConfig.adapters
    if (!this.adapters) {
      throw new Error(
        'Instance of adapters must be passed in when instantiating Settle Use Cases library.'
      )
    }
    this.facilitator = this.adapters.facilitator.facilitator
  }

  async settle (inputObj = {}) {
    try {
      const { paymentPayload, paymentRequirements } = inputObj

      if (!paymentPayload || !paymentRequirements) {
        throw new Error('Missing paymentPayload or paymentRequirements')
      }

      const response = await this.facilitator.settle(
        paymentPayload,
        paymentRequirements
      )
      console.log('Payment Successfully with txId', response.transaction)
      return response
    } catch (err) {
      // console.log('createUser() error: ', err)
      wlogger.error('Error in lib/settle.js/settle()')
      throw err
    }
  }
}

export default SettleLib
