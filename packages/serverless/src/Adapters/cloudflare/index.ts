import { AsyncLocalStorage } from 'node:async_hooks';
import { HttpServer } from '@vercube/core';
import { ServerlessErrors } from '../../Errors/Catalog';
import { flushTelemetry } from '../../Utils/flush';
import type { App, MaybePromise } from '@vercube/core';

/**
 * What Cloudflare hands a Worker next to the request: `waitUntil()` keeps the
 * invocation alive for work that outlasts the response.
 */
export interface CloudflareExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

/** The bindings and execution context of the request being handled. */
interface CloudflareScope<Env> {
  env: Env;
  ctx: CloudflareExecutionContext;
}

/**
 * One store for every handler of the isolate. Registered globally, so the
 * bundle of an application and a copy of this module loaded beside it read the
 * same request.
 */
const STORAGE_KEY = Symbol.for('vercube.cloudflare.scope');

const storage: AsyncLocalStorage<CloudflareScope<unknown>> = ((globalThis as Record<symbol, unknown>)[STORAGE_KEY] ??=
  new AsyncLocalStorage<CloudflareScope<unknown>>()) as AsyncLocalStorage<CloudflareScope<unknown>>;

/**
 * The Cloudflare bindings and execution context of the request being handled.
 *
 * Bindings (KV, R2, D1, Durable Objects, queues, secrets and variables) belong
 * to a request on Workers: there is no module-level `env`. Inject this service
 * and read them where they are used:
 *
 * @example
 * ```ts
 * interface Env {
 *   CACHE: KVNamespace;
 * }
 *
 * @Controller('/visits')
 * export class VisitsController {
 *   @Inject(CloudflareBindings)
 *   private cloudflare!: CloudflareBindings<Env>;
 *
 *   @Get('/')
 *   public async count(): Promise<{ visits: number }> {
 *     const visits = Number(await this.cloudflare.env.CACHE.get('visits')) + 1;
 *
 *     this.cloudflare.waitUntil(this.cloudflare.env.CACHE.put('visits', String(visits)));
 *
 *     return { visits };
 *   }
 * }
 * ```
 */
export class CloudflareBindings<Env = Record<string, unknown>> {
  /**
   * The bindings declared in `wrangler.jsonc`.
   *
   * @throws {Error} Outside a request handled by the Cloudflare adapter
   */
  public get env(): Env {
    return this.scope.env;
  }

  /**
   * The execution context of the request.
   *
   * @throws {Error} Outside a request handled by the Cloudflare adapter
   */
  public get ctx(): CloudflareExecutionContext {
    return this.scope.ctx;
  }

  /** Whether a request handled by the Cloudflare adapter is in progress. */
  public get active(): boolean {
    return storage.getStore() !== undefined;
  }

  /**
   * Keeps the invocation alive until the promise settles, after the response
   * was sent: for a cache write, an analytics call, a log flush.
   *
   * @param {Promise<unknown>} promise - The work to wait for
   * @returns {void}
   */
  public waitUntil(promise: Promise<unknown>): void {
    this.scope.ctx.waitUntil(promise);
  }

  private get scope(): CloudflareScope<Env> {
    const scope = storage.getStore();

    if (!scope) {
      throw ServerlessErrors.CLOUDFLARE_BINDINGS_OUTSIDE_REQUEST();
    }

    return scope as CloudflareScope<Env>;
  }
}

/** The execution context of a request that arrived without one: the work is simply left to finish. */
const DETACHED: CloudflareExecutionContext = Object.freeze({
  waitUntil(promise: Promise<unknown>): void {
    promise.catch(() => {});
  },
});

/** What a Worker module exports as its default. */
export interface CloudflareHandler<Env = Record<string, unknown>> {
  fetch(request: Request, env?: Env, ctx?: CloudflareExecutionContext): Promise<Response>;
}

/**
 * Turns a Vercube application into the default export of a Cloudflare Worker
 * (or of a Pages Function):
 *
 * @example
 * ```ts
 * provideConfig(config);
 *
 * const app = await createApp();
 *
 * // `vercube dev` needs it, and it binds nothing on Workers
 * await app.listen();
 *
 * export default toServerlessHandler(app);
 * ```
 *
 * The startup hooks (`app.onStart()`) have run before the first request is
 * answered, also for an application that never called `listen()`.
 *
 * Pass a function instead of the application to create it on the first
 * request, for an application whose setup does something Workers only allow
 * inside a request (a `fetch()`, a timer, a random value). The function does
 * everything the entry would: bind the controllers and start the application.
 *
 * @example
 * ```ts
 * export default toServerlessHandler(async () => {
 *   const app = await createApp();
 *
 *   app.container.expand(useContainer);
 *   await app.listen();
 *
 *   return app;
 * });
 * ```
 *
 * `CloudflareBindings` is a service of the application: bind it in the
 * container setup (`container.bind(CloudflareBindings)`) before a controller
 * injects it.
 *
 * @param {App | (() => MaybePromise<App>)} app - The application, or a function that creates it
 * @returns {CloudflareHandler<Env>} The module's default export
 */
export function toServerlessHandler<Env = Record<string, unknown>>(app: App | (() => MaybePromise<App>)): CloudflareHandler<Env> {
  let ready: Promise<App> | undefined;

  const prepare = async (): Promise<App> => {
    const instance = typeof app === 'function' ? await app() : app;

    // Cloudflare compresses responses at the edge, and negotiates the encoding itself
    instance.container.get(HttpServer).disableCompression();

    // runs once, whether the entry called `app.listen()` or not
    await instance.start();

    return instance;
  };

  return {
    async fetch(request: Request, env?: Env, ctx?: CloudflareExecutionContext): Promise<Response> {
      // a failed start is retried by the next request instead of being remembered
      const instance = await (ready ??= prepare().catch((error: unknown) => {
        ready = undefined;

        throw error;
      }));

      // Anything that drives the module through its default export may call
      // it with the request alone: `vercube dev`, a test. There are no
      // bindings then, and nothing to keep alive.
      const scope: CloudflareScope<Env> = { env: env ?? ({} as Env), ctx: ctx ?? DETACHED };
      const response = await storage.run(scope, () => instance.fetch(request));

      // spans still buffered when the response leaves would be lost with the isolate
      scope.ctx.waitUntil(flushTelemetry(instance));

      return response;
    },
  };
}

/** What Cloudflare Pages hands a function. */
export interface CloudflarePagesContext<Env = Record<string, unknown>> extends CloudflareExecutionContext {
  request: Request;
  env: Env;
}

/**
 * Turns a Vercube application into a Cloudflare Pages Function. Put it in
 * `functions/[[path]].ts`, so every path that is not a static file of the
 * Pages project reaches the application. Pages cannot build a function that
 * awaits at the top of a module, so the application is created by a function,
 * on the first request:
 *
 * @example
 * ```ts
 * // functions/[[path]].ts
 * provideConfig(config);
 *
 * export const onRequest = toPagesFunction(async () => {
 *   const app = await createApp();
 *
 *   app.container.expand(useContainer);
 *   await app.listen();
 *
 *   return app;
 * });
 * ```
 *
 * @param {App | (() => MaybePromise<App>)} app - The application, or a function that creates it
 * @returns {(context: CloudflarePagesContext<Env>) => Promise<Response>} The `onRequest` export
 */
export function toPagesFunction<Env = Record<string, unknown>>(
  app: App | (() => MaybePromise<App>),
): (context: CloudflarePagesContext<Env>) => Promise<Response> {
  const handler = toServerlessHandler<Env>(app);

  return (context) => handler.fetch(context.request, context.env, context);
}
