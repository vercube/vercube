<div align="center">
  <a href="https://vercube.dev/"><img src="../../.github/assets/logo.png" alt="Vite logo" width="200"></a>
</div>

# Vercube Azure Functions

A example showcasing how to use Vercube with Azure Functions. This template demonstrates how to build serverless applications using Vercube's Azure Functions integration, making it easy to deploy your APIs to Azure Functions. It includes examples of routing, request handling, and Azure Functions configuration.

**Docs:** [Deploy to Azure Functions](https://vercube.dev/docs/deployment/azure-functions) · [Serverless module](https://vercube.dev/docs/modules/serverless/overview)

## <a name="getting-started">🚀 Quick Start</a>

The example runs on the [Azure Functions Core Tools](https://learn.microsoft.com/azure/azure-functions/functions-run-local) (`func`). Install them globally first:

```sh
$ npm install -g azure-functions-core-tools@4
```

Then start the app:

```sh
$ pnpm install && pnpm -w build   # once: installs the monorepo and builds its packages
$ pnpm start
```

Visit http://localhost:7071/api/foo in your browser, and you should see your Vercube application running!
