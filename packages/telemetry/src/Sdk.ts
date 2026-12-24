import { metrics, trace } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider } from '@opentelemetry/sdk-metrics';
import { AlwaysOffSampler, AlwaysOnSampler, ParentBasedSampler, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace';
import { createOtlpTraceExporter } from './Otlp';
import { CompositeSpanProcessor } from './Sdk/Composite';
import { BatchSpanProcessor, NodeTracerProvider } from './Sdk/Tracing';
import type { IMetricReader } from '@opentelemetry/sdk-metrics';
import type { Sampler, SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace';
import type { TelemetryTypes } from '@vercube/core';

export { CompositeSpanProcessor } from './Sdk/Composite';
export { BasicTracerProvider, BatchSpanProcessor, NodeTracerProvider, SimpleSpanProcessor } from './Sdk/Tracing';
export type { BatchSpanProcessorConfig, TracerRegistration } from './Sdk/Tracing';

// The SDK surface a consumer needs to build its own pipeline, re-exported so
// `@vercube/telemetry` stays the only package in the framework that declares an
// `@opentelemetry/*` dependency. `SdkSpan` is renamed because the SDK's mutable
// `Span` class collides with the API's `Span` interface, and the two are not
// interchangeable.
export {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
export type { IMetricReader, PushMetricExporter, ResourceMetrics } from '@opentelemetry/sdk-metrics';
export { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
export type { ReadableSpan, Sampler, Span as SdkSpan, SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace';

/**
 * Options for {@link startNodeTelemetry}.
 */
export interface NodeTelemetryOptions {
  /** `service.name` resource attribute. */
  serviceName?: string;

  /** `service.version` resource attribute. */
  serviceVersion?: string;

  /** `deployment.environment.name` resource attribute. */
  environment?: string;

  /** Extra resource attributes. */
  resourceAttributes?: Record<string, string | number | boolean>;

  /** Head sampling strategy. Defaults to `parent`. */
  sampler?: TelemetryTypes.Sampler;

  /**
   * OTLP/HTTP endpoint, e.g. `http://localhost:4318`.
   *
   * Defaults to `OTEL_EXPORTER_OTLP_ENDPOINT`. When neither is set and no
   * `exporter` or `spanProcessors` are given, nothing is exported.
   */
  endpoint?: string;

  /** Headers sent with every OTLP request, for authenticated collectors. */
  headers?: Record<string, string>;

  /** A ready-made exporter, used instead of the OTLP one. */
  exporter?: SpanExporter;

  /** Extra span processors, appended after the exporting one. */
  spanProcessors?: SpanProcessor[];
}

/**
 * Handle returned by {@link startNodeTelemetry}.
 */
export interface NodeTelemetry {
  /** The registered provider. */
  provider: NodeTracerProvider;

  /** Flushes pending spans and shuts the provider down. */
  shutdown(): Promise<void>;
}

/**
 * Wires a Node tracer provider and registers it as the global one.
 *
 * `@vercube/telemetry` on its own only speaks the OpenTelemetry **API**, which
 * means no spans are recorded until something registers a provider. This is the
 * batteries-included way to do that:
 *
 * ```ts
 * import { startNodeTelemetry } from '@vercube/telemetry/sdk';
 *
 * const telemetry = await startNodeTelemetry({
 *   serviceName: 'checkout',
 *   endpoint: 'http://localhost:4318',
 * });
 * ```
 *
 * The context manager and the propagator are deliberately **not** registered
 * here: `TelemetryPlugin` already installed ones backed by Vercube's request
 * context, and letting the SDK replace them would open a second
 * `AsyncLocalStorage` per request.
 *
 * Call it before `createApp()` so bootstrap work is traced too.
 *
 * @param options - Resource, sampling and exporter settings
 * @returns Handle to the registered provider
 */
export async function startNodeTelemetry(options: NodeTelemetryOptions = {}): Promise<NodeTelemetry> {
  const exporter = options.exporter ?? (await createOtlpExporter(options));

  if (exporter) {
    addSpanProcessor(new BatchSpanProcessor(exporter));
  }

  for (const processor of options.spanProcessors ?? []) {
    addSpanProcessor(processor);
  }

  return ensureTracerProvider(options);
}

/** The one processor every provider created here is built around. */
const composite = new CompositeSpanProcessor();

/** The provider created by {@link ensureTracerProvider}, if any. */
let started: NodeTelemetry | undefined;

/**
 * Adds a span processor, whether or not a tracer provider exists yet.
 *
 * This is how a package can see spans without owning the SDK setup: devtools
 * adds its recorder here, and it works the same whether the application called
 * {@link startNodeTelemetry} first, later, or never.
 *
 * @param processor - The processor to add
 * @returns A function that removes it again
 */
export function addSpanProcessor(processor: SpanProcessor): () => void {
  return composite.add(processor);
}

/**
 * Registers a tracer provider around the shared processor, unless one has
 * already been created here.
 *
 * @param options - Resource and sampling settings, used only on first call
 * @returns Handle to the registered provider
 */
export function ensureTracerProvider(options: NodeTelemetryOptions = {}): NodeTelemetry {
  if (started) {
    return started;
  }

  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      'service.name': options.serviceName ?? process.env.OTEL_SERVICE_NAME ?? 'vercube',
      'service.version': options.serviceVersion,
      'deployment.environment.name': options.environment ?? process.env.NODE_ENV,
      ...options.resourceAttributes,
    }),
    sampler: toSampler(options.sampler),
    spanProcessors: [composite],
  });

  // `contextManager` and `propagator` are explicitly null so `register()` keeps
  // the ones TelemetryPlugin installed instead of replacing them.
  provider.register({ contextManager: null, propagator: null });

  started = {
    provider,
    shutdown: async () => {
      started = undefined;
      await provider.shutdown();
      trace.disable();
    },
  };

  return started;
}

/**
 * Builds the OTLP/HTTP exporter, when an endpoint is configured.
 *
 * @param options - The telemetry options
 * @returns The exporter, or undefined when no endpoint is configured
 */
async function createOtlpExporter(options: NodeTelemetryOptions): Promise<SpanExporter | undefined> {
  const endpoint = options.endpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

  if (!endpoint) {
    return undefined;
  }

  return createOtlpTraceExporter({ endpoint, headers: options.headers });
}

/**
 * Translates the framework's sampler shorthand into an SDK sampler.
 *
 * @param sampler - The configured strategy
 * @returns The SDK sampler
 */
function toSampler(sampler: TelemetryTypes.Sampler = 'parent'): Sampler {
  if (sampler === 'always') {
    return new AlwaysOnSampler();
  }

  if (sampler === 'never') {
    return new AlwaysOffSampler();
  }

  if (sampler === 'parent') {
    return new ParentBasedSampler({ root: new AlwaysOnSampler() });
  }

  return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(sampler.ratio) });
}

/** Metric readers registered before the meter provider was built. */
const metricReaders: IMetricReader[] = [];

/** The meter provider created by {@link ensureMeterProvider}, if any. */
let meterProvider: MeterProvider | undefined;

/**
 * Registers a metric reader.
 *
 * Must be called before {@link ensureMeterProvider}. `MeterProvider` takes its
 * readers at construction, a reader cannot be bound to a second provider, and
 * the metrics API has no proxy meter - so the provider is built once, and
 * instruments have to be created after it exists.
 *
 * Registering the same reader twice is a no-op, which matters because a plugin
 * config phase can run more than once per process.
 *
 * @param reader - The reader to register
 * @returns A function that unregisters it again
 */
export function addMetricReader(reader: IMetricReader): () => void {
  if (!metricReaders.includes(reader)) {
    metricReaders.push(reader);
  }

  return () => {
    const index = metricReaders.indexOf(reader);

    if (index !== -1) {
      metricReaders.splice(index, 1);
    }
  };
}

/**
 * Registers a meter provider around the readers added so far, unless one has
 * already been created here.
 *
 * @param options - Resource settings, used only on first call
 * @returns The registered provider
 */
export function ensureMeterProvider(options: NodeTelemetryOptions = {}): MeterProvider {
  if (meterProvider) {
    return meterProvider;
  }

  meterProvider = new MeterProvider({
    resource: resourceFromAttributes({
      'service.name': options.serviceName ?? process.env.OTEL_SERVICE_NAME ?? 'vercube',
      'service.version': options.serviceVersion,
      'deployment.environment.name': options.environment ?? process.env.NODE_ENV,
      ...options.resourceAttributes,
    }),
    readers: metricReaders,
  });

  metrics.setGlobalMeterProvider(meterProvider);

  return meterProvider;
}

/**
 * Drops every registered provider and reader.
 *
 * Meant for tests and for tearing an application down; a process that builds a
 * second application afterwards starts from a clean slate.
 *
 * @returns Resolves once the providers have shut down
 */
export async function resetTelemetryProviders(): Promise<void> {
  const provider = meterProvider;

  meterProvider = undefined;
  metricReaders.length = 0;
  started = undefined;

  metrics.disable();
  trace.disable();

  await provider?.shutdown().catch(() => {});
}
