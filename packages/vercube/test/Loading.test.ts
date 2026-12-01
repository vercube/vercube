import { describe, expect, it } from 'vitest';
import { loadedBy, TIMEOUT } from './Utils';

/**
 * Loaded only by an entry that asks for it: brokers, databases, cloud SDKs,
 * validation, and everything of OpenTelemetry but its API (the SDK, the exporters).
 */
const HEAVY = /^(bullmq|amqplib|kafkajs|ioredis|pg|zod|@aws-sdk\/|@smithy\/|@scalar\/|@opentelemetry\/(?!api$))/;

const framework = (packages: string[]): string[] => packages.filter((name) => name.startsWith('@vercube/')).toSorted();

describe('what an entry loads', () => {
  it(
    'the root entry loads core, di and logger and nothing else of the framework',
    () => {
      const loaded = loadedBy('vercube');

      // no queue, scheduler, schema, telemetry or client: only what `@vercube/core` loads anyway
      expect(framework(loaded)).toEqual(['@vercube/core', '@vercube/di', '@vercube/logger']);
      expect(loaded.filter((name) => HEAVY.test(name) || name.startsWith('@opentelemetry/'))).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    'the root entry loads no package that @vercube/core does not load',
    () => {
      const umbrella = loadedBy('vercube').filter((name) => name !== 'vercube');
      const core = loadedBy('@vercube/core');

      expect(umbrella.toSorted()).toEqual(core.toSorted());
    },
    TIMEOUT,
  );

  it(
    'vercube/queue loads no strategy driver until a strategy is imported',
    () => {
      const queue = loadedBy('vercube/queue');

      expect(queue).toContain('@vercube/queue');
      expect(queue.filter((name) => HEAVY.test(name))).toEqual([]);

      // the same trace does see a driver once its strategy is imported
      expect(loadedBy('vercube/queue/strategies/BullMQStrategy')).toContain('bullmq');
      expect(loadedBy('vercube/queue/strategies/KafkaStrategy')).toContain('kafkajs');
      expect(loadedBy('vercube/queue/strategies/RabbitMQStrategy')).toContain('amqplib');
    },
    TIMEOUT,
  );

  it(
    'vercube/storage loads no driver until a driver is imported',
    () => {
      expect(loadedBy('vercube/storage').filter((name) => HEAVY.test(name))).toEqual([]);
      expect(loadedBy('vercube/storage/drivers/S3Storage').some((name) => name.startsWith('@aws-sdk/'))).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'vercube/client loads nothing of the server and no Node builtin',
    () => {
      const loaded = loadedBy('vercube/client');

      expect(framework(loaded)).toEqual(['@vercube/client']);
      expect(loaded.filter((name) => name.startsWith('node:'))).toEqual([]);
    },
    TIMEOUT,
  );
});
