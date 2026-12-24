import { context, metrics, propagation, trace } from '@opentelemetry/api';
import { BasePlugin, RequestContext, resolveTelemetryOptions, TelemetryRegistry } from '@vercube/core';
import { Logger } from '@vercube/logger';
import { bootstrapRecorder } from '../Bootstrap/BootstrapSpans';
import { INSTRUMENTATION_SCOPE } from '../Common/Attributes';
import { W3CTraceContextPropagator } from '../Common/Propagation';
import { Telemetry } from '../Common/Telemetry';
import { VercubeContextManager } from '../Context/VercubeContextManager';
import { CoreTelemetryHooks } from '../Hooks/CoreTelemetryHooks';
import { installOtlpLogs, installTraceCorrelation } from '../Hooks/TraceCorrelation';
import { installProcessMetrics } from '../Metrics/ProcessMetrics';
import { OtelTelemetry } from '../Service/OtelTelemetry';
import type { App, ConfigTypes, TelemetryTypes } from '@vercube/core';

/**
 * Activates OpenTelemetry instrumentation for the application.
 *
 * Register it in `vercube.config.ts`:
 *
 * ```ts
 * export default defineConfig({
 *   telemetry: true,
 *   plugins: [TelemetryPlugin],
 * });
 * ```
 *
 * The plugin only wires the OpenTelemetry **API**: it registers a context
 * manager and a W3C propagator, binds the {@link Telemetry} token and installs
 * the hooks core calls into. Producing actual spans additionally requires a
 * `TracerProvider`, which either the application registers through the standard
 * OpenTelemetry SDK, `@vercube/telemetry/sdk`, or `@vercube/devtools`.
 *
 * Options given at registration time win over the `telemetry` field of the
 * application config.
 */
export class TelemetryPlugin extends BasePlugin<TelemetryTypes.Options> {
  /** @inheritdoc */
  public override name = 'TelemetryPlugin';

  /**
   * Starts watching container construction.
   *
   * This runs while the config is still being loaded, which is the only phase
   * early enough: by the time `use()` runs the container has already built a
   * good part of the application. Registering the plugin through
   * `defineConfig({ plugins })` rather than `app.addPlugin()` is therefore what
   * makes bootstrap spans complete.
   *
   * @param config - The merged configuration
   * @param options - Options overriding the `telemetry` config field
   */
  public override configure(config: ConfigTypes.Config, options?: TelemetryTypes.Options): void {
    const resolved = resolveTelemetryOptions({ ...config, telemetry: { ...normalize(config.telemetry), ...options } });

    if (resolved.enabled && resolved.spans?.di !== false) {
      bootstrapRecorder.install();
    }
  }

  /**
   * Installs telemetry into the running application.
   *
   * @param app - The application
   * @param options - Options overriding the `telemetry` config field
   */
  public override use(app: App, options?: TelemetryTypes.Options): void | Promise<void> {
    const resolved = resolveTelemetryOptions({
      ...app.config,
      telemetry: { ...normalize(app.config.telemetry), ...options },
    });

    if (!resolved.enabled) {
      return;
    }

    const container = app.container;
    const logger = container.getOptional(Logger);
    const registry = container.get(TelemetryRegistry);

    // Registering this plugin next to one that installs telemetry for you -
    // devtools does - is a documented pairing, so a second registration has to
    // be a no-op rather than a crash. The first one wins; both read the same
    // merged configuration, so there is nothing to reconcile.
    if (registry.enabled) {
      logger?.debug('TelemetryPlugin', 'Telemetry is already installed, skipping');

      return;
    }

    // Bound automatically whenever telemetry is enabled, but an application can
    // build its container by hand - fail loudly rather than silently losing
    // every parent/child relationship.
    let requestContext = container.getOptional(RequestContext);

    if (!requestContext) {
      container.bind(RequestContext);
      requestContext = container.get(RequestContext);
    }

    // Process-wide registration. Two Vercube apps in one process share the
    // context manager and the propagator; the first one to start wins.
    context.setGlobalContextManager(new VercubeContextManager(requestContext).enable());
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());

    const telemetry = new OtelTelemetry(INSTRUMENTATION_SCOPE);
    container.bindInstance(Telemetry, telemetry);

    registry.install(new CoreTelemetryHooks(telemetry, resolved), resolved);

    // Bootstrap keeps running until the container has built everything the
    // first request needs, so the buffered constructions are replayed from the
    // first request rather than from here.
    if (resolved.spans?.di !== false) {
      bootstrapRecorder.install();
    }

    if (resolved.metrics !== false) {
      installProcessMetrics(telemetry);
    }

    // Whatever provider the application ended up with, flushing it is what
    // `Telemetry.flush()` has to reach.
    telemetry.onFlush(() => forceFlush(trace.getTracerProvider()));
    telemetry.onFlush(() => forceFlush(metrics.getMeterProvider()));

    // Every log line gets the ids of the span that was active when it was
    // written, which is what makes logs and traces line up in any backend.
    if (logger) {
      installTraceCorrelation(logger);
    }

    logger?.debug('TelemetryPlugin', 'OpenTelemetry instrumentation installed');

    if (logger && resolved.logs) {
      return installOtlpLogs(logger, { endpoint: resolved.endpoint }).then((flush) => {
        telemetry.onFlush(flush);
      });
    }
  }
}

/**
 * Turns the shorthand `telemetry: boolean` form into an options object.
 *
 * @param value - The raw config value
 * @returns The equivalent options object
 */
function normalize(value: boolean | TelemetryTypes.Options | undefined): TelemetryTypes.Options {
  if (value === undefined) {
    return {};
  }

  return typeof value === 'boolean' ? { enabled: value } : value;
}

/** A provider of an SDK, or the stand-in the API hands out for the tracer provider. */
interface FlushableProvider {
  forceFlush?(): Promise<void>;
  getDelegate?(): FlushableProvider;
}

/**
 * Makes the provider an application registered export what it has buffered.
 *
 * `trace.getTracerProvider()` returns a proxy that has no `forceFlush()`, the
 * provider itself is behind it.
 *
 * @param provider - Provider as the API returns it
 * @returns Resolves once exported, at once for a provider that buffers nothing
 */
async function forceFlush(provider: object): Promise<void> {
  const flushable = provider as FlushableProvider;

  await (flushable.getDelegate?.() ?? flushable).forceFlush?.();
}
