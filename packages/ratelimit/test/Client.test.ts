import { connect, createServer } from 'node:net';
import { BaseMiddleware, Controller, createApp, GlobalMiddlewareRegistry, Post } from '@vercube/core';
import { StorageManager } from '@vercube/storage';
import { MemoryStorage } from '@vercube/storage/drivers/MemoryStorage';
import { createTestApp } from '@vercube/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addressKey, RateLimit, RateLimitManager, RateLimitPlugin } from '../src';
import { isClientGone } from '../src/Utils/Client';
import type { App } from '@vercube/core';
import type { TestApp } from '@vercube/testing';
import type { AddressInfo } from 'node:net';

const sent = vi.fn();

@Controller('/codes')
class CodesController {
  @Post('/')
  @RateLimit({ limit: 2, window: '1h' })
  public send(): string {
    sent();

    return 'ok';
  }
}

/** Stands for a session lookup: gives a client time to go away before the limit runs. */
class SlowMiddleware extends BaseMiddleware {
  public override async onRequest(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const probe = createServer();

  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));

  const { port } = probe.address() as AddressInfo;

  await new Promise((resolve) => probe.close(resolve));

  return port;
}

let app: TestApp | undefined;
let server: App | undefined;

afterEach(async () => {
  sent.mockClear();
  await app?.close();
  await server?.close();
  app = undefined;
  server = undefined;
});

describe('a client that resets its connection', () => {
  /** Starts a real server, the only one that has socket addresses, and returns its port. */
  const listen = async (slow: boolean): Promise<number> => {
    const port = await freePort();

    server = await createApp({
      cfg: { logLevel: 'error', requestLogging: false, server: { host: '127.0.0.1', port }, c12: { dotenv: false } } as never,
      setup: async (created) => {
        created.container.bind(CodesController);
        created.container.bind(StorageManager);
        created.addPlugin(RateLimitPlugin);

        if (slow) {
          created.container.get(GlobalMiddlewareRegistry).registerGlobalMiddleware(SlowMiddleware, { priority: -950 });
        }

        await created.container.get(StorageManager).mount({ storage: MemoryStorage });
      },
    });

    await server.listen();

    return port;
  };

  /** Sends one request and resets the connection after the given time, without reading an answer. */
  const hitAndRun = async (port: number, after: number): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const socket = connect({ port, host: '127.0.0.1' }, () => {
      socket.write('POST /codes HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n', () => {
        if (after === 0) {
          socket.resetAndDestroy();
        } else {
          setTimeout(() => socket.resetAndDestroy(), after);
        }
      });
    });

    socket.on('error', () => {});
    socket.on('close', () => resolve());
    await promise;
    await new Promise((settle) => setTimeout(settle, 120));
  };

  it('should be limited when it goes away while an earlier middleware runs', async () => {
    const port = await listen(true);

    for (let i = 0; i < 4; i++) {
      await hitAndRun(port, 10);
    }

    expect(sent.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('should be limited when its address is already gone as the request is read', async () => {
    const port = await listen(false);

    for (let i = 0; i < 4; i++) {
      await hitAndRun(port, 0);
    }

    expect(sent.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('should tell a lost address from a request that never had one', () => {
    const served = (runtime: unknown): Request => Object.assign(new Request('http://localhost/'), { runtime });
    const node = (address: unknown) => served({ node: { req: { socket: { server: { address: () => address } } } } });

    expect(isClientGone(new Request('http://localhost/'))).toBe(false);
    expect(isClientGone(new Request('http://localhost/', { signal: AbortSignal.abort() }))).toBe(true);
    expect(isClientGone(node({ address: '127.0.0.1', port: 3000 } as AddressInfo))).toBe(true);
    expect(isClientGone(node('/run/app.sock'))).toBe(false);
    expect(isClientGone(node(null))).toBe(false);
    expect(isClientGone(served({ bun: { server: { port: 3000 } } }))).toBe(true);
    expect(isClientGone(served({ bun: { server: { port: undefined } } }))).toBe(false);
  });
});

describe('IPv6 clients', () => {
  it.each([
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002::1', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['2001:db8:1:2::', '2001:db8:1:2::/64'],
    ['fe80::1%en0', 'fe80:0:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['1.2.3.4', '1.2.3.4'],
    ['::ffff:1.2.3.4', '1.2.3.4'],
    ['::ffff:102:304', '1.2.3.4'],
    ['64:ff9b::102:304', '1.2.3.4'],
    // not addresses: kept as they are
    ['user:12', 'user:12'],
    ['1:2:3', '1:2:3'],
    ['1::2::3', '1::2::3'],
    ['1:2:3:4:5:6:7::8', '1:2:3:4:5:6:7::8'],
    ['::1.2.3', '::1.2.3'],
  ])('should count %s as %s', (ip, key) => {
    expect(addressKey(ip)).toBe(key);
  });

  it('should have no key without an address', () => {
    expect(addressKey(null)).toBeNull();
  });

  it('should share one budget between the addresses of a /64, and reset it by any of them', async () => {
    app = await createTestApp({
      controllers: [CodesController],
      providers: [StorageManager],
      plugins: [RateLimitPlugin],
      config: { rateLimit: { trustProxy: 1 } },
    });
    await app.resolve(StorageManager).mount({ storage: MemoryStorage });

    const send = (ip: string) => app!.post('/codes').headers({ 'x-forwarded-for': ip });

    await send('2001:db8:0:1::1').expect(200);
    await send('2001:db8:0:1::2').expect(200);
    await send('2001:db8:0:1:ffff::3').expect(429);
    await send('2001:db8:0:2::1').expect(200);

    await app.resolve(RateLimitManager).reset('CodesController.send', '2001:db8:0:1::77');
    await send('2001:db8:0:1::1').expect(200);
  });
});

describe('a key with half a surrogate pair', () => {
  it('should be counted like any other', async () => {
    @Controller('/keyed')
    class KeyedController {
      @Post('/')
      @RateLimit({ limit: 1, window: '1h', key: () => '\uD800' })
      public send(): string {
        return 'ok';
      }
    }

    app = await createTestApp({ controllers: [KeyedController], providers: [StorageManager], plugins: [RateLimitPlugin] });
    await app.resolve(StorageManager).mount({ storage: MemoryStorage });

    await app.post('/keyed').expect(200);
    await app.post('/keyed').expect(429);

    await app.resolve(RateLimitManager).reset(undefined, '\uD800');
    await app.post('/keyed').expect(200);
  });
});
