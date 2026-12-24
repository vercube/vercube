import { Controller, createApp, Get, TelemetryRegistry } from '@vercube/core';
import { describe, expect, it, vi } from 'vitest';
import { toServerlessHandler as toLambda } from '../../src/Adapters/aws-lambda';
import { toServerlessHandler as toAzure } from '../../src/Adapters/azure-functions';
import type { App, TelemetryTypes } from '@vercube/core';

@Controller('/flush')
class FlushController {
  @Get('/')
  public get(): { ok: boolean } {
    return { ok: true };
  }
}

/** An application whose telemetry is flushed by `flush`. */
async function createFlushApp(flush: () => Promise<void>): Promise<App> {
  const app = await createApp({
    cfg: { requestLogging: false, logLevel: 'error' },
    configFile: false,
    setup: (instance) => instance.container.bind(FlushController),
  });

  app.container
    .get(TelemetryRegistry)
    .install({ server: (_context: unknown, fn: () => unknown) => fn(), flush } as unknown as TelemetryTypes.Hooks, {} as never);

  return app;
}

const lambdaEvent = {
  version: '2.0',
  rawPath: '/flush',
  rawQueryString: '',
  headers: { host: 'localhost' },
  requestContext: { http: { method: 'GET', path: '/flush' }, domainName: 'localhost' },
  isBase64Encoded: false,
};

const azureEvent = {
  method: 'GET',
  url: 'http://localhost/flush',
  headers: new Headers({ host: 'localhost' }),
  query: new URLSearchParams(),
  params: {},
  body: null,
};

describe('flushing telemetry', () => {
  it('holds a Lambda result back until the telemetry is out, as the process is frozen after it', async () => {
    let flushed!: () => void;
    const handler = toLambda(await createFlushApp(() => new Promise<void>((resolve) => (flushed = resolve))));
    let answered = false;
    const result = (handler(lambdaEvent as never, {} as never) as Promise<{ statusCode: number }>).finally(
      () => (answered = true),
    );

    await vi.waitFor(() => expect(flushed).toBeTypeOf('function'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answered).toBe(false);

    flushed();
    expect((await result).statusCode).toBe(200);
  });

  it('starts an Azure response after a second, even when the telemetry is not out yet', async () => {
    const handler = toAzure(await createFlushApp(() => new Promise<void>(() => undefined)));
    const startedAt = performance.now();
    const result = (await handler(azureEvent as never, {} as never)) as { status: number };

    expect(result.status).toBe(200);
    expect(performance.now() - startedAt).toBeGreaterThan(900);
  });

  it('answers when the telemetry cannot be sent', async () => {
    const app = await createFlushApp(() => Promise.reject(new Error('collector is down')));

    expect(((await toLambda(app)(lambdaEvent as never, {} as never)) as { statusCode: number }).statusCode).toBe(200);
    expect(((await toAzure(app)(azureEvent as never, {} as never)) as { status: number }).status).toBe(200);
  });
});
