import { context, diag, propagation, trace } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BasicTracerProvider, BatchSpanProcessor, NodeTracerProvider, SimpleSpanProcessor } from '../src/Sdk';
import type { ReadableSpan } from '../src/Sdk';
import type { TracerProviderOptions } from '@opentelemetry/sdk-trace';

/** Records one span with the given attributes and returns what was exported. */
function record(options: TracerProviderOptions = {}, attributes: Record<string, string> = {}): ReadableSpan[] {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ ...options, spanProcessors: [new SimpleSpanProcessor(exporter)] });

  provider.getTracer('test').startSpan('work', { attributes, root: true }).end();

  return exporter.getFinishedSpans();
}

describe('tracing classes', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    trace.disable();
    context.disable();
    propagation.disable();
  });

  it.each([
    ['the exporter', (exporter: InMemorySpanExporter) => exporter],
    ['an options object', (exporter: InMemorySpanExporter) => ({ exporter })],
  ])('build processors from %s', async (_name, argument) => {
    const simple = new InMemorySpanExporter();
    const batched = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(argument(simple)), new BatchSpanProcessor(argument(batched))],
    });

    provider.getTracer('test').startSpan('work').end();

    expect(simple.getFinishedSpans()).toHaveLength(1);
    expect(batched.getFinishedSpans()).toHaveLength(0);

    await provider.forceFlush();
    expect(batched.getFinishedSpans()).toHaveLength(1);
  });

  it('take the batch settings from the environment, unless they are configured', async () => {
    vi.stubEnv('OTEL_BSP_SCHEDULE_DELAY', '1');
    vi.useFakeTimers();

    try {
      const exported = async (config?: { scheduledDelayMillis: number }): Promise<number> => {
        const exporter = new InMemorySpanExporter();
        const provider = new BasicTracerProvider({ spanProcessors: [new BatchSpanProcessor(exporter, config)] });

        provider.getTracer('test').startSpan('work').end();
        await vi.advanceTimersByTimeAsync(10);

        return exporter.getFinishedSpans().length;
      };

      expect(await exported()).toBe(1);
      expect(await exported({ scheduledDelayMillis: 1000 })).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [undefined, undefined, 1],
    ['always_on', undefined, 1],
    ['always_off', undefined, 0],
    ['parentbased_always_on', undefined, 1],
    ['parentbased_always_off', undefined, 0],
    ['traceidratio', '0', 0],
    ['traceidratio', '1', 1],
    ['parentbased_traceidratio', '0', 0],
    ['parentbased_traceidratio', '1', 1],
  ])('sample as OTEL_TRACES_SAMPLER=%s with the argument %s says', (sampler, argument, spans) => {
    vi.stubEnv('OTEL_TRACES_SAMPLER', sampler);
    vi.stubEnv('OTEL_TRACES_SAMPLER_ARG', argument);

    expect(record()).toHaveLength(spans);
  });

  it.each([
    ['sometimes', undefined, 'OTEL_TRACES_SAMPLER value "sometimes" is invalid'],
    ['traceidratio', '7', 'OTEL_TRACES_SAMPLER_ARG'],
    ['traceidratio', undefined, 'OTEL_TRACES_SAMPLER_ARG'],
  ])('report an unusable sampler (%s, %s) and record everything', (sampler, argument, message) => {
    const error = vi.spyOn(diag, 'error').mockReturnValue(undefined);

    vi.stubEnv('OTEL_TRACES_SAMPLER', sampler);
    vi.stubEnv('OTEL_TRACES_SAMPLER_ARG', argument);

    expect(record()).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(message));
  });

  it('take the span limits from the environment, the ones of spans before the general ones', () => {
    const attributes = { a: 'long value', b: 'b', c: 'c' };

    vi.stubEnv('OTEL_ATTRIBUTE_COUNT_LIMIT', '2');
    vi.stubEnv('OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT', '8');
    vi.stubEnv('OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT', '4');

    expect(record({}, attributes)[0].attributes).toEqual({ a: 'long', b: 'b' });
    expect(record({ spanLimits: { attributeCountLimit: 1 } }, attributes)[0].attributes).toEqual({ a: 'long' });
  });

  it('register the provider with a context manager and propagators that work', () => {
    const provider = new NodeTracerProvider();

    provider.register();

    const headers: Record<string, string> = {};

    trace.getTracer('test').startActiveSpan('outer', (span) => {
      expect(trace.getActiveSpan()).toBe(span);
      propagation.inject(context.active(), headers);
      span.end();
    });

    expect(headers.traceparent).toMatch(/^00-[\da-f]{32}-[\da-f]{16}-01$/);
  });

  it('leave the context manager and the propagator alone when told to', () => {
    new NodeTracerProvider().register({ contextManager: null, propagator: null });

    const headers: Record<string, string> = {};

    trace.getTracer('test').startActiveSpan('outer', (span) => {
      expect(trace.getActiveSpan()).toBeUndefined();
      propagation.inject(trace.setSpan(context.active(), span), headers);
      span.end();
    });

    expect(headers).toEqual({});
  });
});
