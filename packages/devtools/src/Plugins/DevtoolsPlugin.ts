import {
  BasePlugin,
  contributeTelemetryOptions,
  IntrospectionRegistry,
  MetadataResolver,
  skipGlobalMiddlewares,
  TelemetryRegistry,
} from '@vercube/core';
import { Logger } from '@vercube/logger';
import { TelemetryPlugin } from '@vercube/telemetry';
import { defu } from 'defu';
import { DEFAULT_DEVTOOLS_OPTIONS, DEVTOOLS_PLAYGROUND_SECRETS_HEADER } from '../Constants/DevtoolsDefaults';
import { DevtoolsController } from '../Controllers/DevtoolsController';
import { DevtoolsErrors } from '../Errors/Catalog';
import { AuditService } from '../Services/AuditService';
import { DevtoolsFrameBus } from '../Services/DevtoolsFrameBus';
import { OverviewCollector } from '../Services/OverviewCollector';
import { QueueIntrospection } from '../Services/QueueIntrospection';
import { SchedulerIntrospection } from '../Services/SchedulerIntrospection';
import { StorageIntrospection } from '../Services/StorageIntrospection';
import { $DevtoolsAppConfig, $DevtoolsOptions } from '../Symbols/DevtoolsSymbols';
import { DevtoolsTelemetry, ensureDevtoolsTelemetry } from '../Telemetry/DevtoolsTelemetry';
import { parseRoutePattern } from '../Utils/RoutePattern';
import type { DevtoolsTypes } from '../Types/DevtoolsTypes';
import type { App, ConfigTypes } from '@vercube/core';

/**
 * Self-hosted developer tools for Vercube, mounted at `/_devtools`.
 *
 * Devtools does not collect anything of its own. It registers an OpenTelemetry
 * span processor, a metric reader and a log drain, reads structural data from
 * core's introspection registry, and renders what arrives. Instrumenting a
 * package therefore makes it visible here without devtools knowing about it.
 *
 * Register it in `vercube.config.ts` rather than through `app.addPlugin()`:
 * the config phase is the only one early enough to see the container being
 * built, and to register a meter provider before any instrument is created.
 *
 * @example
 * ```ts
 * import { defineConfig } from '@vercube/core';
 * import { DevtoolsPlugin } from '@vercube/devtools';
 *
 * export default defineConfig({
 *   plugins: [DevtoolsPlugin],
 * });
 * ```
 */
/** Whether devtools has already contributed its telemetry settings. */
let contributed = false;

/**
 * Forgets the contribution guard. Used between tests.
 */
export function resetDevtoolsContribution(): void {
  contributed = false;
}

export class DevtoolsPlugin extends BasePlugin<DevtoolsTypes.Options> {
  /**
   * The name of the plugin.
   * @override
   */
  public override name: string = 'DevtoolsPlugin';

  /**
   * Config phase: registers the metric reader and starts recording spans.
   *
   * The metric reader has to be in place before anything creates an instrument,
   * because the OpenTelemetry metrics API has no proxy meter and instruments
   * made before a provider exists stay no-ops forever.
   *
   * @param config - Merged application config
   * @param options - Plugin options
   * @override
   */
  public override configure(config: ConfigTypes.Config, options?: DevtoolsTypes.Options): void {
    if (!this.isEnabled(config, options)) {
      return;
    }

    const resolved = this.resolveOptions(config, options);

    ensureDevtoolsTelemetry(resolved).installMetrics();

    // `use()` refuses to mount an unprotected inspector in production, and this
    // phase runs first, so it has to refuse on the same terms. Otherwise the
    // capture settings would be applied for a UI that never appears.
    if (config.production === true && !resolved.token) {
      return;
    }

    this.contribute(config, resolved);
  }

  /**
   * Runtime phase: binds the devtools services and mounts their routes.
   *
   * @param app - Running application
   * @param options - Plugin options
   * @override
   */
  public override async use(app: App, options?: DevtoolsTypes.Options): Promise<void> {
    const config = app.config;

    if (!this.isEnabled(config, options)) {
      return;
    }

    const resolved = this.resolveOptions(config, options);
    const logger = app.container.getOptional(Logger);

    // The inspector exposes traffic, logs and resolved config. Outside
    // development it only mounts behind an explicit token.
    if (config.production === true && !resolved.token) {
      logger?.error(
        '[DevtoolsPlugin] Not mounting: devtools in production require an access token. Set `token` in the plugin options.',
      );

      return;
    }

    // The pipeline is created in the config phase when devtools is registered
    // through `vercube.config.ts`; `addPlugin` skips that phase, so it is
    // created here instead.
    const telemetry = ensureDevtoolsTelemetry(resolved);

    // Idempotent: the config phase normally did this already, but registering
    // devtools through `addPlugin` skips that phase entirely.
    telemetry.installMetrics();
    telemetry.install(resolved.captureLogs ? logger : null, resolved.trackRequests);

    // Strictly after the meter provider exists: telemetry creates its
    // instruments here, and an instrument made before a provider is registered
    // stays a no-op for the life of the process. Skipped when the application
    // registered TelemetryPlugin itself and it already ran.
    this.contribute(config, resolved);

    if (!app.container.get(TelemetryRegistry).enabled) {
      // Devtools is useless without spans, so enabling it enables telemetry
      // even where the application left it off. Everything else comes from the
      // contribution above.
      await new TelemetryPlugin().use(app, { enabled: true });
    }

    app.container.bindInstance($DevtoolsOptions, resolved);
    app.container.bindInstance($DevtoolsAppConfig, config);
    app.container.bindInstance(DevtoolsFrameBus, telemetry.bus);
    app.container.bindInstance(DevtoolsTelemetry, telemetry);
    app.container.bind(AuditService);
    app.container.bind(OverviewCollector);
    app.container.bind(StorageIntrospection);
    app.container.bind(QueueIntrospection);
    app.container.bind(SchedulerIntrospection);

    app.container.get(IntrospectionRegistry).register(app.container.get(StorageIntrospection));
    app.container.get(IntrospectionRegistry).register(app.container.get(QueueIntrospection));
    app.container.get(IntrospectionRegistry).register(app.container.get(SchedulerIntrospection));

    // Both have to happen before the routes are registered, which reads the
    // mount path once and assembles the middleware chain once. The path is set
    // for this application only, two apps in one process can mount devtools
    // under different paths.
    app.container.get(MetadataResolver).setControllerPath(DevtoolsController, resolved.path);
    skipGlobalMiddlewares(DevtoolsController.prototype);
    app.container.bind(DevtoolsController);

    app.container.get(OverviewCollector).setMode(config.dev ?? false, config.production ?? false);
  }

  /**
   * Registers the telemetry settings devtools needs, once per process.
   *
   * Contributed rather than passed to `TelemetryPlugin` directly, because the
   * application may register that plugin itself and have it install first.
   *
   * @param resolved - Fully resolved devtools options
   */
  private contribute(config: ConfigTypes.Config, resolved: DevtoolsTypes.ResolvedOptions): void {
    if (contributed) {
      return;
    }

    contributed = true;

    // Bodies and headers go onto the server span, which means every registered
    // exporter sees them, not just the in-process buffer this inspector reads.
    // Telemetry documents both as off by default because they carry
    // credentials and personal data, so devtools only turns them on where that
    // trade is obviously acceptable: a development machine. In production they
    // stay off and have to be asked for through `telemetry.spans` explicitly.
    const development = config.production !== true;

    contributeTelemetryOptions({
      // The inspector must not appear in the data it is inspecting.
      exclude: [resolved.path],
      spans: {
        bodies: development && resolved.captureBodies ? { maxBytes: resolved.maxBodyBytes } : false,
        headers: development && resolved.captureHeaders ? { redact: resolved.redactHeaders } : false,
        // The playground sends an API key under a header the user names, which
        // no list of credential names can know. It names that header in the
        // request, and telemetry withholds it before the headers are recorded,
        // so no other span processor or exporter sees the key either. Beside
        // `headers` and not inside it: the application may have turned capture
        // on itself, and its value for `headers` wins over this one.
        // Development only, like capture itself: a production trace must not be
        // something a client can ask to have its own headers left out of.
        ...(development && resolved.playground.enabled ? { redactHeadersNamedBy: [DEVTOOLS_PLAYGROUND_SECRETS_HEADER] } : {}),
      },
    });
  }

  /**
   * Decides whether devtools should run.
   *
   * Defaults to development only; production requires an explicit opt-in.
   *
   * @param config - Application config
   * @param options - Plugin options
   * @returns True when devtools should be active
   */
  private isEnabled(config: ConfigTypes.Config, options?: DevtoolsTypes.Options): boolean {
    if (typeof options?.enabled === 'boolean') {
      return options.enabled;
    }

    return config.dev === true && config.production !== true;
  }

  /**
   * Merges user options with the defaults.
   *
   * @param config - Application config
   * @param options - Plugin options
   * @returns Fully resolved options
   */
  private resolveOptions(config: ConfigTypes.Config, options?: DevtoolsTypes.Options): DevtoolsTypes.ResolvedOptions {
    // `playground` is a boolean or an object, which `defu` cannot merge into
    // the object default, so it is resolved by hand.
    const { playground, allowedHosts, ...rest } = options ?? {};
    const merged = defu(rest, DEFAULT_DEVTOOLS_OPTIONS) as DevtoolsTypes.ResolvedOptions;

    // An empty or slash-only mount would claim every route, so fall back to the default.
    const trimmed = merged.path.replace(/^\/+|\/+$/g, '');

    return {
      ...merged,
      enabled: this.isEnabled(config, options),
      path: trimmed ? `/${trimmed}` : DEFAULT_DEVTOOLS_OPTIONS.path,
      // the name the application listens on was chosen by the developer
      allowedHosts:
        allowedHosts === true ? true : [...(allowedHosts ?? []), ...(config.server?.host ? [config.server.host] : [])],
      playground: this.resolvePlayground(playground),
    };
  }

  /**
   * Applies the defaults to the playground option.
   *
   * @param playground - The option as written: a switch, an object, or nothing
   * @returns Whether the playground is on and the patterns it leaves out
   * @throws Error when an exclusion pattern cannot be read
   */
  private resolvePlayground(playground: DevtoolsTypes.Options['playground']): DevtoolsTypes.ResolvedPlaygroundOptions {
    if (typeof playground === 'boolean' || playground === undefined || playground === null) {
      return { enabled: playground !== false, exclude: [] };
    }

    const exclude = (Array.isArray(playground.exclude) ? playground.exclude : []).filter(
      (pattern): pattern is string => typeof pattern === 'string' && pattern.trim() !== '',
    );

    // A pattern that cannot be read would cover nothing and leave the routes it
    // was written for on offer. That is refused here, when the plugin starts,
    // and not found out later in the browser. With the playground off no
    // pattern is ever used, so none is read.
    for (const pattern of playground.enabled === false ? [] : exclude) {
      try {
        parseRoutePattern(pattern);
      } catch (error) {
        throw DevtoolsErrors.PLAYGROUND_EXCLUDE_INVALID({ reason: (error as Error).message }, { cause: error });
      }
    }

    return { enabled: playground.enabled !== false, exclude };
  }
}
