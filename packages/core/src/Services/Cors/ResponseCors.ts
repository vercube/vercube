import { CoreErrors } from '../../Errors/Catalog';
import { FastResponse } from '../../Types/CommonTypes';
import { mergeVary } from '../../Utils/Headers';
import type { ConfigTypes } from '../../Types/ConfigTypes';

/** Methods a preflight allows when `methods` is not set. */
const DEFAULT_METHODS: readonly string[] = ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE'];

/**
 * CORS options with everything worked out that does not depend on the request.
 */
interface Policy {
  /** True for `origin: '*'`: every origin is allowed and the answer names none. */
  wildcard: boolean;
  /** Whether an origin is allowed. Not asked for a wildcard policy. */
  allows: (origin: string, request: Request) => boolean;
  credentials: boolean;
  /** `Access-Control-Allow-Methods` */
  methods: string;
  /** `Access-Control-Allow-Headers`, undefined to allow what the preflight asks for. */
  allowedHeaders: string | undefined;
  /** `Access-Control-Expose-Headers`, undefined to expose none. */
  exposedHeaders: string | undefined;
  /** `Access-Control-Max-Age`, undefined to send none. */
  maxAge: string | undefined;
}

/**
 * Answers CORS preflights and adds the CORS headers to responses.
 *
 * It works on the response a request ended with, like the compressor, and not
 * as a middleware: a route without middlewares stays one, a preflight is
 * answered before anything of the application runs, and a 404, a 405 and an
 * error response get the headers like any other.
 *
 * A policy comes from the `cors` setting of the configuration, from `@Cors()`
 * on a route, or from both: the options of a route are laid over those of the
 * application.
 */
export class ResponseCors {
  /** The policy of the application, null when `cors` is off. */
  private readonly fBase: Policy | null;

  /** The options the application policy was built from. */
  private readonly fBaseOptions: ConfigTypes.CorsOptions | null;

  /** Told what an `origin` function threw. */
  private readonly fReport: ((error: unknown) => void) | undefined;

  /** One policy per `@Cors()` options object: a route hands over the same one on every request. */
  private readonly fRoutes: WeakMap<ConfigTypes.CorsOptions, Policy> = new WeakMap();

  /**
   * @param {boolean | ConfigTypes.CorsOptions | undefined} setting - The `cors` setting of the configuration
   * @param {(error: unknown) => void} [report] - Told what an `origin` function threw
   */
  constructor(setting?: boolean | ConfigTypes.CorsOptions, report?: (error: unknown) => void) {
    this.fBaseOptions = setting ? (setting === true ? {} : setting) : null;
    this.fBase = this.fBaseOptions === null ? null : compile(this.fBaseOptions, '`cors` in the configuration', report);
    this.fReport = report;
  }

  /**
   * Builds the CORS handling of an application.
   *
   * @param {boolean | ConfigTypes.CorsOptions | undefined} setting - The `cors` setting of the configuration
   * @param {(error: unknown) => void} [report] - Told what an `origin` function threw
   * @returns {ResponseCors | null} The handler, or null when `cors` is off
   */
  public static create(
    setting: boolean | ConfigTypes.CorsOptions | undefined,
    report?: (error: unknown) => void,
  ): ResponseCors | null {
    return setting ? new ResponseCors(setting, report) : null;
  }

  /** Whether the application has a policy of its own, apart from what routes declare. */
  public get enabled(): boolean {
    return this.fBase !== null;
  }

  /**
   * Answers a CORS preflight: an `OPTIONS` request with an `Origin` and an
   * `Access-Control-Request-Method`.
   *
   * @param {Request} request - The incoming request
   * @param {ConfigTypes.CorsOptions | false} [route] - What the route the preflight asks about declared with `@Cors()`
   * @returns {Response | null} The answer, or null when the request is not a preflight or CORS is off for the route
   */
  public preflight(request: Request, route?: ConfigTypes.CorsOptions | false): Response | null {
    const policy = this.resolve(route);

    if (policy === null) {
      return null;
    }

    const origin = request.headers.get('origin');

    if (origin === null || !request.headers.has('access-control-request-method')) {
      return null;
    }

    const headers = new Headers();

    // An origin that is not allowed gets an answer without the headers, which
    // is what makes the browser refuse the request it was about to send.
    if (setOrigin(headers, policy, origin, request)) {
      headers.set('access-control-allow-methods', policy.methods);

      if (policy.allowedHeaders === undefined) {
        const requested = request.headers.get('access-control-request-headers');

        if (requested) {
          headers.set('access-control-allow-headers', requested);
        }

        // the answer repeats what was asked for, so it differs per request
        headers.set('vary', mergeVary(headers.get('vary') ?? '', 'Access-Control-Request-Headers'));
      } else if (policy.allowedHeaders !== '') {
        headers.set('access-control-allow-headers', policy.allowedHeaders);
      }

      if (policy.maxAge !== undefined) {
        headers.set('access-control-max-age', policy.maxAge);
      }
    }

    return new FastResponse(null, { status: 204, statusText: 'No Content', headers });
  }

  /**
   * Adds the CORS headers to the response of a request once it is known.
   *
   * @param {Request} request - The request being answered
   * @param {Response | Promise<Response>} response - The response, or the promise of one
   * @param {ConfigTypes.CorsOptions | false} [route] - What the route declared with `@Cors()`
   * @returns {Response | Promise<Response>} The response to send
   */
  public apply(
    request: Request,
    response: Response | Promise<Response>,
    route?: ConfigTypes.CorsOptions | false,
  ): Response | Promise<Response> {
    const policy = this.resolve(route);

    if (policy === null) {
      return response;
    }

    if (response instanceof Response) {
      return decorate(request, response, policy);
    }

    return response.then((resolved) => decorate(request, resolved, policy));
  }

  /**
   * The policy for a route.
   *
   * @param {ConfigTypes.CorsOptions | false} [route] - What the route declared with `@Cors()`
   * @returns {Policy | null} The policy, or null when CORS is off for the route
   */
  private resolve(route?: ConfigTypes.CorsOptions | false): Policy | null {
    if (route === false) {
      return null;
    }

    if (route === undefined) {
      return this.fBase;
    }

    let policy = this.fRoutes.get(route);

    if (policy === undefined) {
      policy = compile({ ...this.fBaseOptions, ...route }, '`@Cors()`', this.fReport);
      this.fRoutes.set(route, policy);
    }

    return policy;
  }
}

/**
 * Checks the options a route declares with `@Cors()`, laid over those of the
 * application, the way they are used for a request. Called when the route is
 * registered, so a mistake stops the application instead of the first request.
 *
 * @param {boolean | ConfigTypes.CorsOptions | undefined} setting - The `cors` setting of the configuration
 * @param {ConfigTypes.CorsOptions} route - What the route declared
 * @param {string} where - The route, for the error message
 * @returns {void}
 */
export function checkRouteCors(
  setting: boolean | ConfigTypes.CorsOptions | undefined,
  route: ConfigTypes.CorsOptions,
  where: string,
): void {
  compile({ ...(typeof setting === 'object' ? setting : undefined), ...route }, where);
}

/**
 * Sets what a response says about the origin of the request.
 *
 * @param {Headers} headers - The headers to change
 * @param {Policy} policy - The policy of the route
 * @param {string | null} origin - The `Origin` of the request
 * @param {Request} request - The request
 * @returns {boolean} Whether the origin is allowed
 */
function setOrigin(headers: Headers, policy: Policy, origin: string | null, request: Request): boolean {
  if (policy.wildcard) {
    headers.set('access-control-allow-origin', '*');
  } else {
    // The answer depends on who asks, with or without an `Origin`: a cache
    // must not hand the answer for one origin to another.
    headers.set('vary', mergeVary(headers.get('vary') ?? '', 'Origin'));

    if (origin === null || !policy.allows(origin, request)) {
      return false;
    }

    headers.set('access-control-allow-origin', origin);
  }

  if (policy.credentials) {
    headers.set('access-control-allow-credentials', 'true');
  }

  return true;
}

/**
 * Adds the CORS headers of an actual request to its response.
 *
 * A response that already names an allowed origin is left alone: the handler
 * or a middleware of the application decided, and what it set wins.
 *
 * @param {Request} request - The request being answered
 * @param {Response} response - The response the application produced
 * @param {Policy} policy - The policy of the route
 * @returns {Response} The same response, or a copy when its headers cannot be written to
 */
function decorate(request: Request, response: Response, policy: Policy): Response {
  // `Response.error()` has status 0 and no headers to add to. A 101 hands the
  // connection over to a WebSocket: a copy of it cannot be made, and would
  // lose the socket.
  if (response.status < 200 || response.headers.has('access-control-allow-origin')) {
    return response;
  }

  const origin = policy.wildcard ? null : request.headers.get('origin');

  const write = (headers: Headers): void => {
    if (setOrigin(headers, policy, origin, request) && policy.exposedHeaders !== undefined) {
      headers.set('access-control-expose-headers', policy.exposedHeaders);
    }
  };

  try {
    write(response.headers);

    return response;
  } catch (error) {
    // Immutable headers (a fetched response, `Response.redirect()`) throw a
    // TypeError on the first write, so nothing was applied yet.
    if (!(error instanceof TypeError)) {
      throw error;
    }
  }

  const headers = new Headers(response.headers);

  write(headers);

  return new FastResponse(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Checks CORS options and works out what does not depend on the request.
 *
 * @param {ConfigTypes.CorsOptions} options - The options
 * @param {string} where - Where the options were written, for the error message
 * @param {(error: unknown) => void} [report] - Told what an `origin` function threw
 * @returns {Policy} The policy
 */
function compile(options: ConfigTypes.CorsOptions, where: string, report?: (error: unknown) => void): Policy {
  const origin = options.origin ?? '*';
  const credentials = options.credentials === true;
  const wildcard = origin === '*';

  if (wildcard && credentials) {
    throw CoreErrors.CORS_WILDCARD_WITH_CREDENTIALS({ where });
  }

  if (options.maxAge !== undefined && !(Number.isFinite(options.maxAge) && options.maxAge >= 0)) {
    throw CoreErrors.CORS_MAX_AGE_INVALID({ where, value: String(options.maxAge) });
  }

  return {
    wildcard,
    allows: wildcard ? () => true : compileOrigin(origin, where, report),
    credentials,
    methods: (options.methods ?? DEFAULT_METHODS).map((method) => method.toUpperCase()).join(', '),
    allowedHeaders: options.allowedHeaders?.join(', '),
    exposedHeaders: options.exposedHeaders?.length ? options.exposedHeaders.join(', ') : undefined,
    maxAge: options.maxAge === undefined ? undefined : String(Math.floor(options.maxAge)),
  };
}

/**
 * Turns the `origin` option into a test of one origin.
 *
 * @param {ConfigTypes.CorsOrigin} origin - The option, anything but `'*'`
 * @param {string} where - Where the options were written, for the error message
 * @param {(error: unknown) => void} [report] - Told what an `origin` function threw
 * @returns {(origin: string, request: Request) => boolean} The test
 */
function compileOrigin(
  origin: ConfigTypes.CorsOrigin,
  where: string,
  report?: (error: unknown) => void,
): (origin: string, request: Request) => boolean {
  if (typeof origin === 'function') {
    // Asked once the handler is done, about whatever a client sent. A failure
    // must not replace the answer, and neither that nor a promise, which is
    // truthy whatever it settles to, may allow an origin.
    return (value, request) => {
      try {
        return origin(value, request) === true;
      } catch (error) {
        report?.(error);

        return false;
      }
    };
  }

  const exact = new Set<string>();
  const patterns: RegExp[] = [];

  for (const entry of Array.isArray(origin) ? origin : [origin]) {
    if (entry instanceof RegExp) {
      // a global or sticky pattern remembers where it stopped, and would
      // answer every other request differently
      patterns.push(entry.global || entry.sticky ? new RegExp(entry.source, entry.flags.replaceAll(/[gy]/g, '')) : entry);
      continue;
    }

    if (typeof entry !== 'string' || !isOrigin(entry)) {
      throw CoreErrors.CORS_ORIGIN_INVALID({ where, value: String(entry) });
    }

    exact.add(entry);
  }

  if (patterns.length === 0) {
    return (value) => exact.has(value);
  }

  return (value) => exact.has(value) || patterns.some((pattern) => pattern.test(value));
}

/**
 * Whether a string is what a browser sends as `Origin`: a scheme, a host and
 * an optional port, with no path and no trailing slash.
 *
 * @param {string} value - The string
 * @returns {boolean} True for an origin
 */
function isOrigin(value: string): boolean {
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}
