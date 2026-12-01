import { join } from 'node:path';
import { build } from 'rolldown';
import { describe, expect, it } from 'vitest';
import { PACKAGE, readReport, runNode, TIMEOUT } from './Utils';

interface AppResult {
  sameQueueManager: boolean;
  sameMemoryStrategy: boolean;
  sameContainer: boolean;
  sameInject: boolean;
  sameLogger: boolean;
  sameController: boolean;
  sameDefineErrorCatalog: boolean;
  sameResolvedManager: boolean;
  status: number;
  consumerHandled: string[];
}

describe('an application in both import styles', () => {
  it(
    'injects across vercube/* and @vercube/*',
    async () => {
      // only the decorators are compiled away: the framework stays external, so
      // Node resolves `vercube/*` and `@vercube/*` when the application runs
      const { output } = await build({
        input: join(PACKAGE, 'test/fixtures/App.ts'),
        external: [/^vercube(\/|$)/, /^@vercube\//],
        platform: 'node',
        tsconfig: join(PACKAGE, 'test/fixtures/tsconfig.bundler.json'),
        logLevel: 'silent',
        write: false,
      });

      expect(output).toHaveLength(1);
      expect(output[0].imports.toSorted()).toEqual([
        '@vercube/core',
        '@vercube/di',
        '@vercube/logger',
        '@vercube/queue',
        '@vercube/queue/strategies/MemoryStrategy',
        'vercube',
        'vercube/queue',
        'vercube/queue/strategies/MemoryStrategy',
      ]);

      const result = readReport<AppResult>(runNode(output[0].code));

      expect(result).toEqual({
        sameQueueManager: true,
        sameMemoryStrategy: true,
        sameContainer: true,
        sameInject: true,
        sameLogger: true,
        sameController: true,
        sameDefineErrorCatalog: true,
        // one instance, whichever name asks the container for it
        sameResolvedManager: true,
        // the controller got the manager the plugin bound
        status: 200,
        // the consumer ran, with a logger that is an instance of the scoped class
        consumerHandled: ['u1:true'],
      });
    },
    TIMEOUT,
  );
});
