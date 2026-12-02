import { InjectOptional } from '@vercube/di';
import { createMiddlewareLogger, extractSafeHeaders, extractSafeNodeHeaders } from '@vercube/logger/toolkit';
import { BaseMiddleware } from '../Services/Middleware/BaseMiddleware';
import { RequestContext } from '../Services/Router/RequestContext';
import { TelemetryRegistry } from '../Services/Telemetry/TelemetryRegistry';
import { getRequestPathname } from '../Utils/Url';
import type { MiddlewareOptions } from '../Types/CommonTypes';
import type { RequestLogger } from '@vercube/logger';
import type { BaseEvlogOptions } from '@vercube/logger/toolkit';

/**
 * Key under which the request-scoped evlog logger is stored in {@link RequestContext}.
 */
export const EVLOG_REQUEST_LOGGER_KEY = 'evlog:requestLogger';

/**
 * Key under which the evlog `finish` callback is stored in {@link RequestContext}.
 */
export const EVLOG_FINISH_KEY = 'evlog:finish';

/**
 * Global middleware that emits one structured wide event per request using
 * evlog (https://evlog.dev).
 *
 * On each request it creates a request-scoped logger via evlog's toolkit and
 * stores it in {@link RequestContext} (so handlers can enrich the event), then
 * emits the accumulated wide event - including method, path, status and
 * duration - once the response the request is answered with is known, an
 * error response and the answer to an unmatched request included.
 *
 * Registered automatically by the framework; disable via `requestLogging: false`
 * in the application config.
 */
export class EvlogMiddleware extends BaseMiddleware<BaseEvlogOptions> {
  /**
   * This middleware never reads the request body, so a route does not have to
   * keep the body readable on its account.
   */
  public static readonly readsBody = false;

  /**
   * Request context used to carry the request-scoped logger across the lifecycle.
   */
  @InjectOptional(RequestContext)
  private gRequestContext!: RequestContext | null;

  /**
   * Telemetry registry, used to reuse the trace id as the request id so a wide
   * event, its spans and any downstream service all carry one identifier.
   */
  @InjectOptional(TelemetryRegistry)
  private gTelemetry!: TelemetryRegistry | null;

  /**
   * Creates a request-scoped evlog logger and stores it in the request context.
   *
   * @param request - The incoming HTTP request
   * @param _response - The current response (unused)
   * @param args - Middleware options (evlog include/exclude/drain/enrich/keep)
   */
  public onRequest(request: Request, _response: Response, args: MiddlewareOptions<BaseEvlogOptions>): void {
    if (!this.gRequestContext) {
      return;
    }

    const options = args?.middlewareArgs ?? {};

    const { logger, finish, skipped } = createMiddlewareLogger({
      method: request.method,
      path: getRequestPathname(request),
      requestId: this.resolveRequestId(request),
      headers: lazyHeaders(request),
      ...options,
    });

    if (skipped) {
      return;
    }

    this.gRequestContext.set(EVLOG_REQUEST_LOGGER_KEY, logger);
    this.gRequestContext.set(EVLOG_FINISH_KEY, finish);

    // Not an `onResponse` hook: that one sees the intermediate response, whose
    // status is not the one a 404, a failed request or a handler answering with
    // a response of its own ends up with, and it does not run after an error.
    this.gRequestContext.onSettled((response) => finish({ status: response.status }));
  }

  /**
   * Picks the identifier the wide event is keyed by.
   *
   * With telemetry on, the trace id wins: it is shared by every service taking
   * part in the request and by every span within it, which is exactly what a
   * request id is supposed to be. Otherwise the incoming `x-request-id` is
   * honoured, and a fresh id is minted as a last resort.
   *
   * @param request - The incoming HTTP request
   * @returns The request identifier
   */
  private resolveRequestId(request: Request): string {
    return this.gTelemetry?.hooks?.traceId() ?? request.headers.get('x-request-id') ?? crypto.randomUUID();
  }
}

/**
 * Request-scoped wide-event logger type, re-exported for handler ergonomics.
 */
export type EvlogRequestLogger = RequestLogger;

/** What Node, Bun and Deno call to print an object. */
const INSPECT = Symbol.for('nodejs.util.inspect.custom');

/** The header object Node parsed for a request, where the server exposes it. */
interface NodeRequest extends Request {
  runtime?: { node?: { req?: { httpVersionMajor?: number; headers?: Record<string, string | string[] | undefined> } } };
}

/**
 * The safe headers of a request, worked out the first time something looks at
 * them. The logger only hands them on to enrichers, drains and plugins, and
 * most applications have none that reads them, so copying and filtering every
 * header of every request is work nobody uses.
 *
 * What comes back is a proxy around an empty object. The first operation on
 * it, a read, a write, a listing or a freeze, fills that object with the
 * extracted headers, and every operation then runs on the object itself, so it
 * reads, lists, spreads and turns into JSON like the extracted headers.
 * `console.log()` and `util.inspect()` show the headers too. What looks past
 * that, `console.dir()` or an inspection with `customInspect: false`, shows an
 * empty proxy on Node until the headers were read.
 *
 * It stays a proxy, which `structuredClone()` and `postMessage()` refuse: a
 * drain that hands the headers to a worker spreads them first.
 *
 * Until they are read the proxy holds on to where the headers come from, and a
 * drain may keep its context for seconds before it sends a batch. So it holds
 * the headers alone where it can: over HTTP/1 on Node the header object the
 * server parsed, which is also read without building a `Headers` from it.
 * Over HTTP/2 on Node it holds the `Headers` of the request, which reads from
 * the Node request and so keeps that one alive until the headers are read.
 *
 * @param {Request} request - The request
 * @returns {Record<string, string>} The safe headers, extracted on demand
 */
function lazyHeaders(request: Request): Record<string, string> {
  const incoming = (request as NodeRequest).runtime?.node?.req;
  // HTTP/1 only. Over HTTP/2 Node keeps the pseudo-headers in that object, and
  // `:path` is the whole target with its query string, which the `Headers` of
  // the request leaves out and a log must not get by accident.
  let raw = incoming?.httpVersionMajor === 1 ? incoming.headers : undefined;
  let headers = raw === undefined ? request.headers : undefined;

  const fill = (target: Record<string | symbol, unknown>): Record<string, string> => {
    if (raw !== undefined || headers !== undefined) {
      // Extracted first: when that throws, nothing was written and the next
      // operation tries again, instead of leaving the headers empty for good.
      const safe = raw === undefined ? extractSafeHeaders(headers as Headers) : extractSafeNodeHeaders(raw);

      delete target[INSPECT];
      Object.assign(target, safe);
      raw = undefined;
      headers = undefined;
    }

    return target as Record<string, string>;
  };

  const target: Record<string | symbol, unknown> = {};

  // Printing an object looks at it without asking the proxy, and would show
  // an empty one. Hidden, and gone once the object is filled.
  Object.defineProperty(target, INSPECT, {
    value: () => ({ ...fill(target) }),
    enumerable: false,
    configurable: true,
    writable: true,
  });

  return new Proxy(target, {
    get: (object, key, receiver) => Reflect.get(fill(object), key, receiver),
    has: (object, key) => Reflect.has(fill(object), key),
    ownKeys: (object) => Reflect.ownKeys(fill(object)),
    getOwnPropertyDescriptor: (object, key) => Reflect.getOwnPropertyDescriptor(fill(object), key),
    set: (object, key, value, receiver) => Reflect.set(fill(object), key, value, receiver),
    defineProperty: (object, key, descriptor) => Reflect.defineProperty(fill(object), key, descriptor),
    deleteProperty: (object, key) => Reflect.deleteProperty(fill(object), key),
    preventExtensions: (object) => Reflect.preventExtensions(fill(object)),
  }) as Record<string, string>;
}
