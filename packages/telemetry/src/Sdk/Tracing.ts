import { context, diag, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  CompositePropagator,
  getNumberFromEnv,
  getStringFromEnv,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  ParentBasedSampler,
  BatchSpanProcessor as SdkBatchSpanProcessor,
  SimpleSpanProcessor as SdkSimpleSpanProcessor,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import type { ContextManager, TextMapPropagator } from '@opentelemetry/api';
import type {
  BatchSpanProcessorOptions,
  Sampler,
  SpanExporter,
  SpanLimits,
  TracerProviderOptions,
} from '@opentelemetry/sdk-trace';

/**
 * The tracing classes under the names and constructors they had in version 2 of
 * the OpenTelemetry SDK. Version 3 has a single `TracerProvider` that does not
 * read the `OTEL_*` variables, processors that take an options object, and no
 * provider that registers itself. An application building its own pipeline from
 * `@vercube/telemetry/sdk` keeps working.
 */

/** What {@link NodeTracerProvider.register} installs besides the provider. */
export interface TracerRegistration {
  /** Context manager to install, a default one when left out, none when null. */
  contextManager?: ContextManager | null;

  /** Propagator to install, W3C trace context and baggage when left out, none when null. */
  propagator?: TextMapPropagator | null;
}

/** Tuning of {@link BatchSpanProcessor}. */
export type BatchSpanProcessorConfig = Omit<BatchSpanProcessorOptions, 'exporter'>;

/** Environment variable each batching option falls back to. */
const BATCH_VARIABLES = {
  maxExportBatchSize: 'OTEL_BSP_MAX_EXPORT_BATCH_SIZE',
  maxQueueSize: 'OTEL_BSP_MAX_QUEUE_SIZE',
  scheduledDelayMillis: 'OTEL_BSP_SCHEDULE_DELAY',
  exportTimeoutMillis: 'OTEL_BSP_EXPORT_TIMEOUT',
} as const;

/** Environment variables each span limit falls back to, in order. */
const LIMIT_VARIABLES = {
  attributeValueLengthLimit: ['OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT', 'OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT'],
  attributeCountLimit: ['OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT', 'OTEL_ATTRIBUTE_COUNT_LIMIT'],
  linkCountLimit: ['OTEL_SPAN_LINK_COUNT_LIMIT'],
  eventCountLimit: ['OTEL_SPAN_EVENT_COUNT_LIMIT'],
  attributePerEventCountLimit: ['OTEL_SPAN_ATTRIBUTE_PER_EVENT_COUNT_LIMIT'],
  attributePerLinkCountLimit: ['OTEL_SPAN_ATTRIBUTE_PER_LINK_COUNT_LIMIT'],
} as const satisfies Record<keyof SpanLimits, readonly string[]>;

/**
 * A tracer provider that takes its sampler and its limits from the standard
 * `OTEL_*` variables where the options leave them out.
 */
export class BasicTracerProvider extends TracerProvider {
  /**
   * @param options - Resource, sampler, limits and span processors
   */
  constructor(options: TracerProviderOptions = {}) {
    super({ ...options, sampler: options.sampler ?? samplerFromEnv(), spanLimits: limitsFromEnv(options.spanLimits) });
  }
}

/**
 * A tracer provider that can install itself as the global one.
 */
export class NodeTracerProvider extends BasicTracerProvider {
  /**
   * Makes this the global tracer provider, together with a context manager and
   * a propagator.
   *
   * @param registration - What to install instead of the defaults
   */
  public register({ contextManager, propagator }: TracerRegistration = {}): void {
    trace.setGlobalTracerProvider(this);

    if (contextManager !== null) {
      context.setGlobalContextManager((contextManager ?? new AsyncLocalStorageContextManager()).enable());
    }

    if (propagator !== null) {
      propagation.setGlobalPropagator(
        propagator ?? new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }),
      );
    }
  }
}

/**
 * Exports finished spans in batches. What the configuration leaves out comes
 * from the `OTEL_BSP_*` variables.
 */
export class BatchSpanProcessor extends SdkBatchSpanProcessor {
  /**
   * @param exporter - Where the spans go, or the options object version 3 of the SDK takes
   * @param config - Batch size, queue size and intervals
   */
  constructor(exporter: SpanExporter | BatchSpanProcessorOptions, config: BatchSpanProcessorConfig = {}) {
    const options = { ...config, ...(isExporter(exporter) ? { exporter } : exporter) };

    for (const [option, variable] of Object.entries(BATCH_VARIABLES) as [keyof typeof BATCH_VARIABLES, string][]) {
      options[option] ??= getNumberFromEnv(variable);
    }

    super(options);
  }
}

/** Exports every span the moment it ends, for tests and development. */
export class SimpleSpanProcessor extends SdkSimpleSpanProcessor {
  /**
   * @param exporter - Where the spans go, or the options object version 3 of the SDK takes
   */
  constructor(exporter: SpanExporter | { exporter: SpanExporter }) {
    super(isExporter(exporter) ? { exporter } : exporter);
  }
}

/**
 * Tells an exporter from an options object holding one.
 *
 * @param value - First argument of a processor
 * @returns True for an exporter
 */
function isExporter(value: SpanExporter | { exporter: SpanExporter }): value is SpanExporter {
  return typeof (value as SpanExporter).export === 'function';
}

/**
 * Fills the span limits that are not set from the environment.
 *
 * @param limits - Limits the application set
 * @returns The limits, undefined where the default of the SDK applies
 */
function limitsFromEnv(limits: SpanLimits = {}): SpanLimits {
  const filled: SpanLimits = { ...limits };

  for (const [limit, variables] of Object.entries(LIMIT_VARIABLES) as [keyof SpanLimits, readonly string[]][]) {
    for (const variable of variables) {
      filled[limit] ??= getNumberFromEnv(variable);
    }
  }

  return filled;
}

/**
 * Builds the sampler `OTEL_TRACES_SAMPLER` names.
 *
 * @returns The sampler, one that follows the parent and records every root span when nothing is set
 */
function samplerFromEnv(): Sampler {
  const name = getStringFromEnv('OTEL_TRACES_SAMPLER') ?? 'parentbased_always_on';

  switch (name) {
    case 'always_on': {
      return new AlwaysOnSampler();
    }

    case 'always_off': {
      return new AlwaysOffSampler();
    }

    case 'traceidratio': {
      return new TraceIdRatioBasedSampler(samplerRatio());
    }

    case 'parentbased_always_off': {
      return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    }

    case 'parentbased_traceidratio': {
      return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(samplerRatio()) });
    }

    default: {
      if (name !== 'parentbased_always_on') {
        diag.error(`OTEL_TRACES_SAMPLER value "${name}" is invalid, using "parentbased_always_on".`);
      }

      return new ParentBasedSampler({ root: new AlwaysOnSampler() });
    }
  }
}

/**
 * Reads the share of traces to record from `OTEL_TRACES_SAMPLER_ARG`.
 *
 * @returns A number between 0 and 1, 1 when the variable is missing or out of range
 */
function samplerRatio(): number {
  const ratio = getNumberFromEnv('OTEL_TRACES_SAMPLER_ARG');

  if (ratio === undefined || ratio < 0 || ratio > 1) {
    diag.error('OTEL_TRACES_SAMPLER_ARG is not a number between 0 and 1, using 1.');

    return 1;
  }

  return ratio;
}
