/*
  REST API library for /settle route.
*/

// Public npm libraries.
import Router from 'koa-router'

// Local libraries.
import SettleRESTControllerLib from './controller.js'

import config from '../../../../config/index.js'

class SettleRouter {
  constructor (localConfig = {}) {
    // Dependency Injection.
    this.adapters = localConfig.adapters
    if (!this.adapters) {
      throw new Error(
        'Instance of Adapters library required when instantiating Settle Router.'
      )
    }
    this.useCases = localConfig.useCases
    if (!this.useCases) {
      throw new Error(
        'Instance of Use Cases library required when instantiating Settle Router.'
      )
    }

    const dependencies = {
      adapters: this.adapters,
      useCases: this.useCases
    }

    // Encapsulate dependencies.
    this.config = config
    this.settleRESTController = new SettleRESTControllerLib(dependencies)

    // Instantiate the router and set the base route.
    const baseUrl = '/settle'
    this.router = new Router({ prefix: baseUrl })
  }

  attach (app) {
    if (!app) {
      throw new Error(
        'Must pass app object when attaching REST API controllers.'
      )
    }

    // Define the routes and attach the controller.
    this.router.post('/', this.settleRESTController.settle)

    // Attach the Controller routes to the Koa app.
    app.use(this.router.routes())
    app.use(this.router.allowedMethods())
  }
}
export default SettleRouter
