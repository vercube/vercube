import { Controller as ScopedController } from '@vercube/core';
import {
  Container as ScopedContainer,
  defineErrorCatalog as scopedDefineErrorCatalog,
  Inject as ScopedInject,
} from '@vercube/di';
import { Logger as ScopedLogger } from '@vercube/logger';
import { Consumer, Job, QueueManager as ScopedQueueManager } from '@vercube/queue';
import { MemoryStrategy as ScopedMemoryStrategy } from '@vercube/queue/strategies/MemoryStrategy';
// An application that mixes the two import styles. The plugin and the
// controller decorators come from `vercube`, the injected classes and the
// consumer decorators from `@vercube/*`: every `@Inject` below crosses from one
// style to the other, which only works while both names are the same module
// instance. Bundled (the framework left external) and run in a plain Node
// process by the tests and by scripts/umbrella/smoke.mjs; prints one JSON line.
import { Container, Controller, createApp, defineErrorCatalog, Inject, Logger, Post, withPluginOptions } from 'vercube';
import { defineQueueStrategy, QueueManager, QueuePlugin } from 'vercube/queue';
import { MemoryStrategy } from 'vercube/queue/strategies/MemoryStrategy';

const handled: string[] = [];

@Controller('/jobs')
class JobsController {
  // key from @vercube/queue, decorator from @vercube/di, bound by the plugin from vercube/queue
  @ScopedInject(ScopedQueueManager)
  private readonly queue!: ScopedQueueManager;

  @Post('/')
  public async add(): Promise<unknown> {
    return this.queue.add({ queue: 'mails', job: 'welcome', payload: { userId: 'u1' } });
  }
}

@Consumer({ queue: 'mails' })
class MailConsumer {
  // key and decorator from vercube, on a class decorated by @vercube/queue
  @Inject(Logger)
  private readonly logger!: Logger;

  @Job('welcome')
  public async welcome(payload: { userId: string }): Promise<void> {
    handled.push(`${payload.userId}:${this.logger instanceof ScopedLogger}`);
  }
}

const app = await createApp({
  configFile: false,
  cfg: {
    logLevel: 'error',
    plugins: [withPluginOptions(QueuePlugin, { strategies: [defineQueueStrategy({ strategy: MemoryStrategy })] })],
  },
  setup: (instance) => {
    instance.container.bind(JobsController);
    instance.container.bind(MailConsumer);
  },
});

const response = await app.fetch(new Request('http://localhost/jobs', { method: 'POST' }));

for (let attempt = 0; attempt < 100 && handled.length === 0; attempt++) {
  await new Promise((done) => setTimeout(done, 20));
}

const result = {
  sameQueueManager: QueueManager === ScopedQueueManager,
  sameMemoryStrategy: MemoryStrategy === ScopedMemoryStrategy,
  sameContainer: Container === ScopedContainer,
  sameInject: Inject === ScopedInject,
  sameLogger: Logger === ScopedLogger,
  sameController: Controller === ScopedController,
  // the one collision of the root entry resolves to the framework's own
  sameDefineErrorCatalog: defineErrorCatalog === scopedDefineErrorCatalog,
  sameResolvedManager: app.container.get(QueueManager) === app.container.get(ScopedQueueManager),
  status: response.status,
  consumerHandled: handled,
};

await app.container.get(QueueManager).close();

console.log(`\n__RESULT__${JSON.stringify(result)}`);
