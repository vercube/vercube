import { context } from '@opentelemetry/api';
import { Controller, createApp, Get, TelemetryRegistry } from '@vercube/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelemetryPlugin } from '../src/Plugins/TelemetryPlugin';
import {
  addMetricReader,
  AggregationTemporality,
  ensureMeterProvider,
  InMemoryMetricExporter,
  InMemorySpanExporter,
  PeriodicExportingMetricReader,
  resetTelemetryProviders,
  startNodeTelemetry,
} from '../src/Sdk';
import type { App, TelemetryTypes } from '@vercube/core';

/** Ends the body of `GET /flush/slow`. */
let finish: () => void;

@Controller('/flush')
class FlushController {
  @Get('/plain')
  public plain(): unknown {
    return { ok: true };
  }

  @Get('/slow')
  public slow(): Response {
    return new Response(
      new ReadableStream({
        start: (controller) => {
          controller.enqueue(new TextEncoder().encode('first'));
          finish = () => controller.close();
        },
      }),
      { headers: { 'content-type': 'text/plain' } },
    );
  }
}

/** Builds an application exporting in batches, as one with a real collector does. */
async function createFlushApp(telemetry: TelemetryTypes.Options): Promise<{ app: App; names: () => string[] }> {
  const exporter = new InMemorySpanExporter();

  await startNodeTelemetry({ exporter });

  const app = await createApp({
    cfg: { telemetry, requestLogging: false },
    configFile: false,
    setup: (instance) => {
      instance.container.bind(FlushController);
      instance.addPlugin(TelemetryPlugin);
    },
  });

  return {
    app,
    names: () =>
      exporter
        .getFinishedSpans()
        .map((span) => span.name)
        .filter((name) => name.startsWith('GET')),
  };
}

/** Pushes the telemetry of an application out, as the serverless adapters do. */
const flush = (app: App): Promise<void> => app.container.get(TelemetryRegistry).hooks!.flush();

describe('flushing before an invocation ends', () => {
  beforeEach(async () => {
    await resetTelemetryProviders();
  });

  afterEach(async () => {
    await resetTelemetryProviders();
    context.disable();
  });

  it('exports the spans a batch processor still holds', async () => {
    const { app, names } = await createFlushApp({});

    await app.fetch(new Request('http://localhost/flush/plain'));
    expect(names()).toEqual([]);

    await flush(app);
    expect(names()).toEqual(['GET /flush/plain']);
  });

  it('exports the metrics collected so far', async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);

    addMetricReader(new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 2_147_483_647 }));
    ensureMeterProvider();

    const { app } = await createFlushApp({});

    await app.fetch(new Request('http://localhost/flush/plain'));
    await flush(app);

    const names = exporter
      .getMetrics()
      .flatMap(({ scopeMetrics }) => scopeMetrics.flatMap(({ metrics }) => metrics.map(({ descriptor }) => descriptor.name)));

    expect(names).toContain('http.server.request.duration');
  });

  it('waits for a span that is still open for its bodies', async () => {
    const { app, names } = await createFlushApp({ spans: { bodies: true } });

    await app.fetch(new Request('http://localhost/flush/plain'));
    await flush(app);

    expect(names()).toEqual(['GET /flush/plain']);
  });

  it('does not let one long response hold back the span of another', async () => {
    const { app, names } = await createFlushApp({ spans: { bodies: true } });

    await app.fetch(new Request('http://localhost/flush/slow'));
    await app.fetch(new Request('http://localhost/flush/plain'));

    let done = false;
    const flushed = flush(app).then(() => (done = true));

    await vi.waitFor(() => expect(names()).toEqual(['GET /flush/plain']));
    expect(done).toBe(false);

    finish();
    await flushed;
    expect(names()).toEqual(['GET /flush/plain', 'GET /flush/slow']);
  });
});
