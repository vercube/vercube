import type { HealthTypes } from './HealthTypes';
import type { VercubePluginInput } from './Plugin';
import type { TelemetryTypes } from './TelemetryTypes';
/* eslint-disable @typescript-eslint/no-empty-object-type */
import type { LoggerTypes } from '@vercube/logger';
import type { DotenvOptions } from 'c12';
import type { RolldownOptions, RolldownPluginOption } from 'rolldown';

/**
 * Namespace containing configuration type definitions for the Vercube framework.
 */
export namespace ConfigTypes {
  /**
   * Runtime configuration interface that can be modified during application execution.
   */
  export interface RuntimeConfig {}

  /**
   * Helper type to create a fully typed runtime configuration.
   * This allows users to define their own runtime configuration structure
   * while maintaining type safety.
   */
  export type CreateRuntimeConfig<T = Record<string, unknown>> = RuntimeConfig & T;

  /**
   * Configuration options for experimental features.
   * These options may change or be removed in future versions.
   */
  export interface ExperimentalOptions {
    // add experimental options here
  }

  /**
   * Build configuration options for the application.
   */
  export interface BuildOptions {
    /**
     * The root directory for the application.
     */
    root?: string;

    /**
     * The entry point file for the application build.
     */
    entry?: string | string[];

    /**
     * Defines to pass to the build.
     * @deprecated Use `rolldownConfig.transform.define` instead.
     * This field is still applied via the base config but will be removed in a future release.
     */
    define?: Record<string, string>;

    /**
     * Path to the tsconfig file to use for the build.
     */
    tsconfig?: string;

    /**
     * Flag to indicate if declaration files should be generated.
     */
    dts?: boolean;

    /**
     * Additional plugins to use in the bundler.
     * @deprecated Use `rolldownConfig.plugins` instead.
     * This field is still applied via the base config but will be removed in a future release.
     */
    plugins?: RolldownPluginOption[];

    /**
     * Output configuration for build artifacts.
     */
    output?: {
      /**
       * The main output directory for build artifacts.
       */
      dir?: string;

      /**
       * The directory for public/client-side build artifacts.
       */
      publicDir?: string;
    };

    /**
     * The bundler to use for the application build.
     */
    bundler?: 'rolldown';

    /**
     * Additional options passed directly to the rolldown bundler.
     * These options are deep-merged with the base config using `defu`, meaning values provided here take precedence over the defaults.
     * The `input`, `output`, and `onwarn` fields are managed internally and cannot be overridden here.
     */
    rolldownConfig?: Omit<RolldownOptions, 'input' | 'output' | 'onwarn'>;

    /**
     * The typed route map for `@vercube/client`, written by `vercube build`,
     * `vercube dev`, `vercube typegen` and the Vite plugin.
     *
     * `false` turns it off. `true` or an object turns it on, in dev and after a
     * build; an object also sets where it is written.
     *
     * The default, when the option is not set:
     *
     * - `vercube dev` and the Vite dev server: on for a project whose
     *   `package.json` lists `@vercube/client` or `vercube`, or whose
     *   workspace root lists `vercube`.
     * - `vercube build` and `vite build`: on only for a project that lists
     *   `@vercube/client` itself. Writing the map there runs the built
     *   application once to read its routes, which executes its code
     *   (top-level code, `setup`, `@Init` hooks). A project on `vercube` gets
     *   its map in dev, with `vercube typegen`, or after a build with
     *   `typegen: true`.
     * - `vercube typegen`: always on, unless the option is `false`.
     */
    typegen?: boolean | TypegenOptions;
  }

  /**
   * Options for the generated route map.
   */
  export interface TypegenOptions {
    /**
     * Where the file is written, relative to the project root.
     * @default '.vercube/routes.d.ts'
     */
    output?: string;
  }

  /**
   * The certificate a server answers HTTPS with.
   */
  export interface HttpsOptions {
    /**
     * Path to the private key in PEM format, relative to the working
     * directory, or the key itself.
     */
    key: string;

    /**
     * Path to the certificate in PEM format, relative to the working
     * directory, or the certificate itself.
     */
    cert: string;
  }

  /**
   * Server configuration options for the application.
   */
  export interface ServerOptions {
    /**
     * The runtime environment for the application.
     */
    runtime?: 'node' | 'bun' | 'deno';

    /**
     * The hostname to bind the server to.
     */
    host?: string;

    /**
     * The port number to listen on.
     */
    port?: number;

    /**
     * Enable `SO_REUSEPORT`. Defaults to true on Linux (the only platform
     * that load-balances with it); false elsewhere. Forced true on macOS
     * fails `listen()` with `ENOTSUP`.
     */
    reusePort?: boolean;

    /**
     * Serves HTTPS in place of HTTP, with this certificate. Leave it out behind
     * a proxy or a platform that ends the encrypted connection itself.
     *
     * @default false
     */
    https?: false | HttpsOptions;

    /**
     * Maximum request body size in bytes read by `@Body()`. Larger bodies are
     * rejected with 413 Payload Too Large. `false` disables the limit.
     * @default 1048576 (1 MiB)
     */
    bodyLimit?: number | false;

    /**
     * Static server options
     */
    static?: {
      dirs: string[];
      maxAge?: number;
      immutable?: boolean;
      etag?: boolean;
      /**
       * How to treat a path with a segment starting with a dot, such as `.env`
       * or `.git/config`: `ignore` answers 404, `deny` answers 403, `allow`
       * serves it.
       * @default 'ignore'
       */
      dotfiles?: 'allow' | 'deny' | 'ignore';
    };
  }

  /**
   * Which origins a browser may call the application from. `'*'` is every
   * origin. A string is one origin, written as the browser sends it: scheme,
   * host and port, no path and no trailing slash (`https://app.example.com`).
   * A `RegExp` is tested against the origin, an array allows any of its
   * entries, and a function decides per request; it must answer without
   * awaiting anything. It gets the header as the client sent it, which may be
   * `null` as text or no URL at all. Anything but `true`, an error included,
   * means the origin is not allowed.
   */
  export type CorsOrigin = '*' | string | RegExp | (string | RegExp)[] | ((origin: string, request: Request) => boolean);

  /**
   * Cross-origin resource sharing: what the application tells a browser about
   * calls from a page of another origin.
   */
  export interface CorsOptions {
    /**
     * The origins that may read responses.
     *
     * @default '*'
     */
    origin?: CorsOrigin;

    /**
     * The methods a preflight allows, as `Access-Control-Allow-Methods`.
     *
     * @default ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE']
     */
    methods?: string[];

    /**
     * The request headers a preflight allows, as `Access-Control-Allow-Headers`.
     * Without it the preflight allows the headers it was asked about.
     */
    allowedHeaders?: string[];

    /**
     * The response headers a script may read besides the safe ones, as
     * `Access-Control-Expose-Headers`.
     */
    exposedHeaders?: string[];

    /**
     * Whether the browser may send cookies and HTTP authentication, and show
     * the response of a request that did. Cannot be combined with
     * `origin: '*'`: browsers refuse that pair.
     *
     * @default false
     */
    credentials?: boolean;

    /**
     * How long a browser may reuse the answer of a preflight, in seconds, as
     * `Access-Control-Max-Age`. Without it the browser uses its own default.
     */
    maxAge?: number;
  }

  /**
   * Headers that tell a browser to be stricter with the responses of the
   * application. Every option takes `false` to leave its header out.
   */
  export interface SecurityHeadersOptions {
    /**
     * `X-Content-Type-Options: nosniff`: the browser uses the declared
     * `Content-Type` and does not guess another one from the body.
     *
     * @default true
     */
    contentTypeOptions?: boolean;

    /**
     * `X-Frame-Options`: whether a page may show a response in a frame.
     * `'DENY'` for no page, `'SAMEORIGIN'` for pages of the same origin.
     *
     * @default 'DENY'
     */
    frameOptions?: 'DENY' | 'SAMEORIGIN' | false;

    /**
     * `Referrer-Policy`: how much of the address of a page is sent along with
     * the requests it makes.
     *
     * @default 'no-referrer'
     */
    referrerPolicy?:
      | 'no-referrer'
      | 'no-referrer-when-downgrade'
      | 'origin'
      | 'origin-when-cross-origin'
      | 'same-origin'
      | 'strict-origin'
      | 'strict-origin-when-cross-origin'
      | 'unsafe-url'
      | false;

    /**
     * `Cross-Origin-Resource-Policy`: which pages may embed a response with a
     * tag such as `<img>` or `<script>`. It does not affect `fetch()` calls
     * allowed by CORS. Set `'cross-origin'` for files other sites embed.
     *
     * @default 'same-origin'
     */
    crossOriginResourcePolicy?: 'same-origin' | 'same-site' | 'cross-origin' | false;

    /**
     * `Strict-Transport-Security`: the browser uses HTTPS for the host from
     * now on. Sent only to a request that came over HTTPS, directly or
     * through a proxy that says so in `X-Forwarded-Proto`. It covers the whole
     * host, so `@SecurityHeaders()` on a route of an application that has the
     * setting off sends it only when it names this option.
     *
     * @default { maxAge: 15552000, includeSubDomains: true }
     */
    strictTransportSecurity?:
      | {
          /** Seconds the browser remembers it. @default 15552000 (180 days) */
          maxAge?: number;
          /** Whether it covers every subdomain. @default true */
          includeSubDomains?: boolean;
          /**
           * Asks for the browsers' preload list; read hstspreload.org first.
           * The list wants a `maxAge` of at least 31536000 and `includeSubDomains`.
           *
           * @default false
           */
          preload?: boolean;
        }
      | false;

    /**
     * `Content-Security-Policy`, as the header text or by directive:
     * `{ 'default-src': ["'none'"], 'frame-ancestors': "'none'" }`. A directive
     * set to `true` is sent without sources, one set to `false` is left out.
     * `defaultSrc` is taken for `default-src`.
     * Not sent by default: a policy has to fit what the application serves.
     *
     * @default false
     */
    contentSecurityPolicy?: string | Record<string, string | string[] | boolean | undefined> | false;
  }

  /**
   * Graceful shutdown options, used by `app.close()`.
   */
  export interface ShutdownOptions {
    /**
     * Close the application on these process signals and exit once it is
     * closed, `true` meaning `SIGTERM` and `SIGINT`. A second signal exits
     * right away. With a list, a signal left out of it ends the process at
     * once, as it does for any Node process that does not listen for it.
     * @default true when `health` is on, false otherwise
     */
    handleSignals?: boolean | string[];

    /**
     * Milliseconds the HTTP server waits for requests in flight before closing
     * the connections still open. Shutdown hooks are not bound by it, modules
     * such as the scheduler bring their own timeout.
     * @default 25000
     */
    timeout?: number;

    /**
     * Milliseconds the application keeps serving after `close()` begins and
     * before the HTTP server stops accepting connections. `app.state` is
     * `draining` meanwhile, so a readiness probe fails and a load balancer or
     * Kubernetes stops routing new requests here before they would be
     * refused. Skipped when the server never listened (serverless, Nitro).
     * @default 5000 when `health` is on, 0 otherwise
     */
    drainDelay?: number;
  }

  /** A content coding a response can be compressed with. */
  export type CompressionEncoding = 'br' | 'gzip' | 'deflate' | 'zstd';

  /**
   * Response compression settings.
   */
  export interface CompressionOptions {
    /**
     * The encodings to offer, most preferred first. The client's
     * `Accept-Encoding` decides among them, and the order here settles a tie.
     * One the runtime cannot produce is left out.
     *
     * @default ['br', 'gzip', 'deflate']
     */
    encodings?: CompressionEncoding[];

    /**
     * Smallest body, in bytes, that is compressed.
     *
     * @default 1024
     */
    threshold?: number;

    /**
     * Compression level, one for every encoding or one per encoding. Brotli
     * takes 0 to 11, gzip and deflate 0 to 9, Zstandard 1 to 22.
     *
     * @default { br: 4, gzip: 6, deflate: 6, zstd: 3 }
     */
    level?: number | Partial<Record<CompressionEncoding, number>>;

    /**
     * Compresses streamed responses too: `@Stream()`, `@Sse()` and a returned
     * `ReadableStream`. Every chunk is flushed as it is written, so nothing
     * is held back. A route decides for itself with `@Compression({ streams })`.
     *
     * @default false
     */
    streams?: boolean;

    /**
     * Serves `file.br` or `file.gz` next to a static file when the client
     * accepts it, instead of compressing the file on every request.
     *
     * @default true
     */
    precompressed?: boolean;
  }

  /**
   * Main configuration interface for the Vercube application.
   */
  export interface Config<RuntimeUserConfig = Record<string, unknown>> {
    /**
     * Flag indicating if the application is running in production mode.
     */
    production?: boolean;

    /**
     * Flag indicating if the application is running in development mode.
     */
    dev?: boolean;

    /**
     * The logging level for the application.
     */
    logLevel?: LoggerTypes.Level;

    /**
     * Enables the evlog request middleware, which emits one structured
     * wide event per request (method, path, status, duration).
     *
     * @default true
     */
    requestLogging?: boolean;

    /**
     * Enables the per-request context backed by `AsyncLocalStorage`.
     *
     * Every request pays for an async context frame whether or not anything
     * reads from it, so applications that never inject `RequestContext` can
     * turn it off. It is forced on while `requestLogging` is active, because
     * the request logger stores its state there.
     *
     * @default true
     */
    requestContext?: boolean;

    /**
     * Compresses responses for clients that ask for it with `Accept-Encoding`.
     * `true` uses the defaults: Brotli, gzip and deflate for bodies of 1 KB
     * and more.
     *
     * @default false
     */
    compression?: boolean | CompressionOptions;

    /**
     * Answers CORS preflights and adds the CORS headers to every response,
     * error responses and unmatched paths included. `true` allows every origin
     * without credentials. A route changes it or opts out with `@Cors()`.
     *
     * @default false
     */
    cors?: boolean | CorsOptions;

    /**
     * Adds security headers to every response, error responses and unmatched
     * paths included. `true` sends `X-Content-Type-Options`, `X-Frame-Options`,
     * `Referrer-Policy`, `Cross-Origin-Resource-Policy` and, over HTTPS,
     * `Strict-Transport-Security`. A header the response already has is kept.
     * A route changes it or opts out with `@SecurityHeaders()`.
     *
     * @default false
     */
    securityHeaders?: boolean | SecurityHeadersOptions;

    /**
     * OpenTelemetry instrumentation, provided by `@vercube/telemetry`.
     *
     * Core only declares the shape; the whole setting is interpreted by
     * `TelemetryPlugin`, which also binds whatever it needs. Without that
     * plugin registered the field has no effect and costs nothing.
     *
     * `true` is shorthand for `{ enabled: true }`.
     *
     * @default true in development, false in production
     */
    telemetry?: boolean | TelemetryTypes.Options;

    /**
     * Liveness, readiness and startup endpoints for Kubernetes, a load
     * balancer or any orchestrator: `/_health/live`, `/_health/ready` and
     * `/_health/startup`. `true` uses the defaults.
     *
     * Turning it on also defaults `shutdown.drainDelay` to 5000 and
     * `shutdown.handleSignals` to `true`, for zero-downtime rolling deploys.
     *
     * Checks registered with `app.health.register()` run either way, this only
     * adds the routes.
     *
     * @default false
     */
    health?: boolean | HealthTypes.Options;

    /**
     * Server configuration options.
     */
    server?: ServerOptions;

    /**
     * Graceful shutdown options.
     */
    shutdown?: ShutdownOptions;

    /**
     * Runtime configuration for the application.
     */
    runtime?: CreateRuntimeConfig<RuntimeUserConfig>;

    /**
     * Experimental features configuration.
     */
    experimental?: ExperimentalOptions;

    /**
     * Build configuration options.
     * This property is only used when using vercube cli.
     */
    build?: BuildOptions;

    /**
     * CLI configuration options.
     * This property is only used when using vercube cli.
     */
    cli?: {
      /**
       * List of command classes to register in the CLI.
       * Each class must be decorated with @Command.
       */
      commands?: (new () => unknown)[];
    };

    /**
     * Framework plugins (config, runtime, CLI, dev `hooks`).
     * @see {@link https://vercube.dev/docs/advanced/custom-plugin} - Plugins documentation
     */
    plugins?: VercubePluginInput[];

    /**
     * Additional configuration for c12.
     */
    c12?: {
      /**
       * Configuration for dotenv.
       */
      dotenv?: boolean | DotenvOptions;
    };
  }
}
