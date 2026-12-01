<div align="center">
  <img src="https://raw.githubusercontent.com/vercube/vercube/refs/heads/main/.github/assets/cover.png" width="100%" alt="Vercube - Unleash your server development." />
  <br>
  <br>

# vercube

### The whole framework in one package

[![Ask DeepWiki](<https://img.shields.io/badge/ask-deepwiki-%20blue?style=for-the-badge&logo=bookstack&logoColor=rgba(255%2C%20255%2C%20255%2C%200.6)&labelColor=%23000&color=%232f2f2f>)](https://deepwiki.com/vercube/vercube)
![NPM Version](<https://img.shields.io/npm/v/vercube?style=for-the-badge&logo=npm&logoColor=rgba(255%2C%20255%2C%20255%2C%200.6)&labelColor=%23000&color=%232e2e2e&link=https%3A%2F%2Fwww.npmjs.com%2Fpackage%2Fvercube>)
![GitHub License](<https://img.shields.io/github/license/vercube/vercube?style=for-the-badge&logo=gitbook&logoColor=rgba(255%2C%20255%2C%20255%2C%200.6)&labelColor=%23000&color=%232f2f2f>)
![Codecov](<https://img.shields.io/codecov/c/github/vercube/vercube?style=for-the-badge&logo=vitest&logoColor=rgba(255%2C%20255%2C%20255%2C%200.6)&labelColor=%23000&color=%232f2f2f>)

**One dependency and one import name for every Vercube module: the core from `vercube`, each module from `vercube/<module>`.**

[Website](https://vercube.dev) • [Documentation](https://vercube.dev/docs/getting-started)

</div>

## 📦 Installation

```bash
pnpm add vercube
```

## 📖 Usage

The root entry is `@vercube/core`, `@vercube/di` and `@vercube/logger` together. Every module has its own subpath, named after its package:

```ts
import { Controller, createApp, Get, Inject, Logger } from 'vercube';
import { createClient } from 'vercube/client';
import { QueueManager, QueuePlugin } from 'vercube/queue';
import { BullMQStrategy } from 'vercube/queue/strategies/BullMQStrategy';

@Controller('/reports')
class ReportsController {
  @Inject(QueueManager)
  private readonly queue!: QueueManager;

  @Inject(Logger)
  private readonly logger!: Logger;

  @Get('/')
  public async create(): Promise<{ queued: boolean }> {
    await this.queue.add({ queue: 'reports', job: 'build', payload: {} });
    this.logger.info('report queued');

    return { queued: true };
  }
}
```

A subpath that talks to a broker or a store needs its client next to it, as with the scoped package: `vercube/queue/strategies/BullMQStrategy` needs `bullmq` and `ioredis`, `vercube/storage/drivers/S3Storage` needs `@aws-sdk/client-s3`.

To extend the types of a module, augment the name you import it by: `declare module 'vercube/queue'`. With only `vercube` installed, `declare module '@vercube/queue'` does not resolve under pnpm.

The rule is the same for every export: `@vercube/<module>` is `vercube/<module>`, and a subpath keeps its tail, so `@vercube/storage/drivers/S3Storage` is `vercube/storage/drivers/S3Storage`.

## 🧩 What it installs

These come with `vercube`:

`auth`, `cache`, `client`, `core`, `devtools`, `di`, `logger`, `queue`, `ratelimit`, `scheduler`, `serverless`, `storage`, `telemetry`, `ws`

These are optional peers, because they are build tools or bring heavy dependencies. Install the one you use next to `vercube` and import it from its subpath:

```bash
pnpm add @vercube/schema          # vercube/schema
pnpm add -D @vercube/testing      # vercube/testing
pnpm add -D @vercube/vite         # vercube/vite
pnpm add -D @vercube/nitro        # vercube/nitro
pnpm add -D @vercube/cli          # the vercube command
```

Importing the subpath of a peer that is not installed fails with an error that names the package to install.

The `vercube` command (`vercube dev`, `vercube build`, `vercube add`) belongs to `@vercube/cli`. This package declares the same command and forwards it, so the scripts of a project work with either one installed first. Without `@vercube/cli` the command only says what to install. A new project starts with `pnpm create vercube`.

## 🔁 `vercube` and `@vercube/*`

`vercube` contains no code of its own. Every entry re-exports the scoped package, so both names give the same module: a class imported from `vercube/queue` is the class `@vercube/queue` exports, and injection works across the two styles. Nothing is deprecated, and a library can keep depending on `@vercube/*` directly.

All packages are released together under one version. Keep `vercube` and any `@vercube/*` package you install yourself on the same version: two versions mean two copies of the container, and a class registered in one is not found in the other.

`@vercube/devkit` and the `toolkit` and `recipe` entries of `@vercube/cli` are tools for plugin authors and keep their scoped names. `@vercube/scan` is an internal build helper and is not mirrored.

## 📜 License

[MIT](https://github.com/vercube/vercube/blob/main/LICENSE)
