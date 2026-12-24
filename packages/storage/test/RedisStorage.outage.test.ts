import { Container, initializeContainer } from '@vercube/di';
import { Logger } from '@vercube/logger';
import { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StorageManager } from '../src';
import { RedisStorage } from '../src/Drivers/RedisStorage';
import { RedisServer } from './Utils/RedisServer.mock';

/** Runs the call and tells how long it took and what it threw. */
const timed = async (call: () => Promise<unknown>): Promise<{ ms: number; error?: Error }> => {
  const start = performance.now();

  try {
    await call();

    return { ms: performance.now() - start };
  } catch (error) {
    return { ms: performance.now() - start, error: error as Error };
  }
};

describe('RedisStorage over a real connection', () => {
  let server: RedisServer;

  beforeEach(async () => {
    server = new RedisServer();
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
  });

  describe('outage', () => {
    let storage: RedisStorage;

    beforeEach(async () => {
      storage = new RedisStorage();
      await storage.initialize({ url: server.url });
      // ioredis reports every failed reconnect as an event, and prints it when nobody listens
      storage.client.on('error', () => {});
    });

    afterEach(async () => {
      await storage.close();
    });

    it('should fail a command within seconds when Redis is gone', async () => {
      await server.stop();

      const { ms, error } = await timed(() => storage.getItem('key'));

      expect(error).toBeInstanceOf(Error);
      expect(ms).toBeLessThan(3000);
    });

    it('should fail a command within seconds when Redis stops answering', async () => {
      server.silent = true;

      const { ms, error } = await timed(() => storage.getItem('key'));

      expect(error).toBeInstanceOf(Error);
      expect(ms).toBeLessThan(3000);
    });

    it('should bridge a restart that is over before the first reconnect', async () => {
      await storage.setItem('key', 'value');
      await server.stop();
      await server.start();

      expect(await storage.getItem('key')).toBe('value');
    });

    it('should work again once Redis is back', async () => {
      await server.stop();
      await timed(() => storage.getItem('key'));
      await server.start();

      await vi.waitFor(async () => storage.setItem('key', 'value'), { timeout: 8000, interval: 100 });

      expect(await storage.getItem('key')).toBe('value');
    }, 10_000);

    it('should close within seconds when Redis stops answering, and drop the connection', async () => {
      server.silent = true;

      const { ms, error } = await timed(() => storage.close());

      expect(error).toBeUndefined();
      expect(ms).toBeLessThan(3000);
      await vi.waitFor(() => expect(server.connections).toBe(0));
    });
  });

  describe('client with a keyPrefix', () => {
    let client: Redis;
    let storage: RedisStorage;

    beforeEach(async () => {
      client = new Redis(server.url, { keyPrefix: 'app*:' });
      storage = new RedisStorage();
      await storage.initialize({ client, prefix: 'cache' });
      await storage.setItem('a', 1);
      await storage.setItem('b', 2);
      server.data.set('cache:c', '3');
      server.data.set('apps:cache:d', '4');
    });

    afterEach(() => {
      client.disconnect();
    });

    it('should list and count the keys it wrote', async () => {
      expect([...server.data.keys()]).toContain('app*:cache:a');
      expect((await storage.getKeys()).toSorted()).toEqual(['a', 'b']);
      expect(await storage.size()).toBe(2);
    });

    it('should clear the keys it wrote and no others', async () => {
      await storage.clear();

      expect([...server.data.keys()]).toEqual(['cache:c', 'apps:cache:d']);
    });
  });

  describe('Redis unreachable at startup', () => {
    const boot = async (): Promise<{
      container: Container;
      manager: StorageManager;
      logger: Record<string, ReturnType<typeof vi.fn>>;
    }> => {
      const container = new Container();
      const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };

      container.bindInstance(Container, container);
      container.bindInstance(Logger, logger as unknown as Logger);
      container.bind(StorageManager);

      const manager = container.get(StorageManager);

      await manager.mount({ storage: RedisStorage, initOptions: { url: server.url } });
      initializeContainer(container);
      await vi.waitFor(() => expect(logger.error).toHaveBeenCalled(), { timeout: 5000 });

      return { container, manager, logger };
    };

    it('should start working once Redis is up, without a restart', async () => {
      await server.stop();

      const { container, manager, logger } = await boot();

      await expect(manager.ping()).rejects.toThrow('Failed to initialize storage "default"');
      await server.start();
      await vi.waitFor(async () => manager.setItem({ key: 'key', value: 'value' }), { timeout: 9000, interval: 100 });

      expect(await manager.getItem({ key: 'key' })).toBe('value');
      expect(server.connections).toBe(1);
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledTimes(1);

      await container.dispose();
      await vi.waitFor(() => expect(server.connections).toBe(0));
    }, 15_000);
  });
});
