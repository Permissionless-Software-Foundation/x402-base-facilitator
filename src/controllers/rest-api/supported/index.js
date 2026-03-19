/*
  REST API library for /supported route.
*/

// Public npm libraries.
import Router from 'koa-router'

// Local libraries.
import SupportedRESTControllerLib from './controller.js'

import config from '../../../../config/index.js'

class SupportedRouter {
  constructor (localConfig = {}) {
    // Dependency Injection.
    this.adapters = localConfig.adapters
    if (!this.adapters) {
      throw new Error(
        'Instance of Adapters library required when instantiating Supported Router.'
      )
    }
    this.useCases = localConfig.useCases
    if (!this.useCases) {
      throw new Error(
        'Instance of Use Cases library required when instantiating Supported Router.'
      )
    }

    const dependencies = {
      adapters: this.adapters,
      useCases: this.useCases
    }

    // Encapsulate dependencies.
    this.config = config
    this.supportedRESTController = new SupportedRESTControllerLib(dependencies)

    // Instantiate the router and set the base route.
    const baseUrl = '/supported'
    this.router = new Router({ prefix: baseUrl })
  }

  attach (app) {
    if (!app) {
      throw new Error(
        'Must pass app object when attaching REST API controllers.'
      )
    }

    // Define the routes and attach the controller.
    this.router.get('/', this.supportedRESTController.supported)

    // Attach the Controller routes to the Koa app.
    app.use(this.router.routes())
    app.use(this.router.allowedMethods())
  }
}
export default SupportedRouter
