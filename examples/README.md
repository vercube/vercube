<div align="center">
  <a href="https://vercube.dev/"><img src="../.github/assets/logo.png" alt="Vite logo" width="200"></a>
</div>

# Vercube

**Next generation HTTP framework**
An ultra-efficient JavaScript server framework that runs anywhere - Node.js, Bun, or Deno - with unmatched flexibility and complete configurability for developers who refuse to sacrifice speed or control.

## <a name="getting-started">🚀 Quick Start</a>

The examples are part of the monorepo: they use its packages, its dependency versions and its `tsconfig.json`. A copy of one directory cannot be installed, so clone the repository:

```bash
git clone --depth 1 https://github.com/vercube/vercube.git
cd vercube
pnpm install
pnpm build
pnpm --filter @examples/base dev
```

For a project of your own, `pnpm create vercube` sets up the same things: the modules you pick, and a deploy target with `--deploy`.

## <a name="examples">📚 Examples</a>

| Example                               | What it shows                                                             | Run                                             |
| ------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------- |
| [base](./base/)                       | The smallest Vercube app, a good place to start.                          | `pnpm --filter @examples/base dev`              |
| [custom-plugin](./custom-plugin/)     | A plugin in `vercube.config.ts` with `configure`, `setup` and `setupCLI`. | `pnpm --filter @examples/custom-plugin dev`     |
| [cli-commands](./cli-commands/)       | CLI commands with arguments and access to the container.                  | `pnpm --filter @examples/cli-commands greet`    |
| [client](./client/)                   | A server and a script that calls it with typed requests.                  | `pnpm --filter @examples/client dev`            |
| [ws](./ws/)                           | WebSocket handlers.                                                       | `pnpm --filter @examples/ws dev`                |
| [queue](./queue/)                     | Jobs published and consumed in the background.                            | `pnpm --filter @examples/queue dev`             |
| [scheduler](./scheduler/)             | Scheduled jobs shared by two replicas.                                    | `pnpm --filter @examples/scheduler dev`         |
| [vite](./vite/)                       | A Vue app and the API behind it on one Vite dev server.                   | `pnpm --filter @vercube/example-vite dev`       |
| [nitro](./nitro/)                     | Vercube controllers in a Nitro app.                                       | `pnpm --filter @examples/nitro dev`             |
| [aws-lambda](./aws-lambda/)           | Deployed as an AWS Lambda function.                                       | `pnpm --filter @examples/aws-lambda start`      |
| [azure-functions](./azure-functions/) | Deployed as Azure Functions.                                              | `pnpm --filter @examples/azure-functions start` |
| [cloudflare](./cloudflare/)           | Deployed as a Cloudflare Worker, reading a binding.                       | `pnpm --filter @examples/cloudflare dev`        |
| [netlify](./netlify/)                 | Deployed as a Netlify Function, reading the request context.              | `pnpm --filter @examples/netlify dev`           |
