import type { ConfigTypes } from '@vercube/core';
import type { MiddlewareInfo, RouteInfo, ServiceInfo, TypegenSetting } from '@vercube/scan';
import type { RunnerManager } from 'env-runner';

/**
 * The Vite environment name under which the Vercube server runs.
 */
export const VERCUBE_ENV = 'vercube';

/**
 * User-facing configuration for the Vercube Vite plugin.
 */
export interface VercubePluginConfig {
  /**
   * Project root. Defaults to Vite's resolved `root`.
   */
  rootDir?: string;

  /**
   * Directories (relative to `rootDir`) whose file trees are scanned for
   * controllers, `@Injectable` services and middleware. Defaults to `['src']`.
   */
  scanDirs?: string[];

  /**
   * Path (relative to `rootDir`) to a module whose default export is
   * `(app: App) => void | Promise<void>`. Runs after auto-discovered classes are
   * bound but before the container queue is flushed - use it to mount storage,
   * bind tokens, configure the logger, or register plugins that auto-discovery
   * cannot infer.
   */
  setupFile?: string;

  /**
   * App config passed to `createApp({ cfg })` in the generated server entry, so
   * it is part of the build instead of a `vercube.config` read from the working
   * directory at runtime. It wins over that file.
   *
   * The value is written into the entry as JSON: only plain data survives
   * (no functions, class instances or plugins).
   *
   * @example
   * vercube({ appConfig: { requestLogging: false } })
   */
  appConfig?: ConfigTypes.Config;

  /**
   * The typed route map for `@vercube/client`, written in dev whenever the
   * routes change and after `vite build`.
   *
   * `false` turns it off. `true` or an object turns it on, in dev and after a
   * build; an object also sets where it is written (relative to `rootDir`,
   * default `.vercube/routes.d.ts`).
   *
   * The default, when the option is not set:
   *
   * - In dev: on for a project whose `package.json` lists `@vercube/client`
   *   or `vercube`, or whose workspace root lists `vercube`.
   * - After `vite build`: on only for a project that lists `@vercube/client`
   *   itself. Writing the map there runs the built server once to read its
   *   routes, which executes the application (top-level code, `setup`,
   *   `@Init` hooks). A project on `vercube` gets its map in dev, or after a
   *   build with `typegen: true`.
   */
  typegen?: TypegenSetting;

  /**
   * The runner used to execute server code in the dev environment.
   * Defaults to `node-worker`.
   */
  runner?: string;

  /**
   * Package patterns merged after the built-in `@vercube/*` and `vercube` defaults. In dev they
   * are passed to `resolve.noExternal`; in production they are bundled into the
   * server output so class-reference DI tokens are not duplicated at runtime.
   *
   * Use this for packages (for example `@enp/*`) that import `@vercube/core` and
   * participate in request-scoped injection (`RequestContext`, etc.).
   *
   * @example
   * vercube({ noExternal: [/^@enp\//] })
   */
  noExternal?: (string | RegExp)[];
}

/**
 * Internal plugin context shared across the plugin's sub-plugins and hooks.
 */
export interface VercubePluginContext {
  /** The resolved user configuration. */
  pluginConfig: VercubePluginConfig;
  /** Absolute project root. */
  root: string;
  /** Absolute directories scanned for decorated classes. */
  scanDirs: string[];
  /** Absolute path to the setup file, if configured. */
  setupFile?: string;
  /** Absolute path of the generated server entry module loaded by the worker. */
  serverEntry: string;
  /**
   * The specifier the generated server entry imports core by: `@vercube/core`,
   * or `vercube/core` in a project that installs the framework as `vercube`.
   * `@vercube/core` when not set.
   */
  coreModule?: string;
  /** Whether the plugin is running in dev (serve) mode. */
  dev: boolean;
  /** Whether the project has a frontend (`index.html`) the built server should serve. */
  hasClient: boolean;
  /** Discovered `@Controller` classes (every controller, including WebSocket-only ones). */
  controllers: ServiceInfo[];
  /** Discovered HTTP routes (method + path), used to decide which requests Vercube handles. */
  routes: RouteInfo[];
  /** Discovered injectable services (deduplicated against controllers). */
  services: ServiceInfo[];
  /** Discovered middleware classes. Not bound automatically; recorded only for the discovery manifest. */
  middlewares?: MiddlewareInfo[];
  /** The env-runner manager driving the dev worker. */
  _envRunner?: RunnerManager;
  /** Guards concurrent env-runner initialization. */
  _initPromise?: Promise<RunnerManager>;
  /** Maps each Vite environment name to the entry the worker should load. */
  _viteEnvs?: Map<string, string>;
}

declare module 'vite' {
  interface UserConfig {
    /** Vercube plugin configuration, mergeable from `vite.config.ts`. */
    vercube?: VercubePluginConfig;
  }
}
