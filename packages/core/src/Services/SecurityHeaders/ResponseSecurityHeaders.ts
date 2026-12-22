import { CoreErrors } from '../../Errors/Catalog';
import { FastResponse } from '../../Types/CommonTypes';
import type { ConfigTypes } from '../../Types/ConfigTypes';

/** `Strict-Transport-Security` lifetime when none is set: 180 days. */
const DEFAULT_HSTS_MAX_AGE = 15_552_000;

/**
 * Security headers with their values worked out, ready to be set.
 */
interface Plan {
  /** Headers every response gets, lowercase name first. */
  always: readonly (readonly [string, string])[];
  /** `Strict-Transport-Security`, sent only to a request that came over HTTPS. */
  hsts: string | undefined;
}

/**
 * Adds security headers to responses.
 *
 * It works on the response a request ended with, like the compressor and
 * CORS, so error responses, a 404, a 405 and static files get the headers
 * too, and a route without middlewares stays one.
 *
 * A header the response already has is kept: what a handler, an action or a
 * middleware set on purpose wins over the default.
 *
 * The headers come from the `securityHeaders` setting of the configuration,
 * from `@SecurityHeaders()` on a route, or from both: the options of a route
 * are laid over those of the application.
 */
export class ResponseSecurityHeaders {
  /** The plan of the application, null when `securityHeaders` is off. */
  private readonly fBase: Plan | null;

  /** The options the application plan was built from. */
  private readonly fBaseOptions: ConfigTypes.SecurityHeadersOptions | null;

  /** One plan per `@SecurityHeaders()` options object: a route hands over the same one on every request. */
  private readonly fRoutes: WeakMap<ConfigTypes.SecurityHeadersOptions, Plan> = new WeakMap();

  /**
   * @param {boolean | ConfigTypes.SecurityHeadersOptions | undefined} setting - The `securityHeaders` setting of the configuration
   */
  constructor(setting?: boolean | ConfigTypes.SecurityHeadersOptions) {
    this.fBaseOptions = setting ? (setting === true ? {} : setting) : null;
    this.fBase = this.fBaseOptions === null ? null : compile(this.fBaseOptions, '`securityHeaders` in the configuration');
  }

  /**
   * Builds the security headers of an application.
   *
   * @param {boolean | ConfigTypes.SecurityHeadersOptions | undefined} setting - The `securityHeaders` setting of the configuration
   * @returns {ResponseSecurityHeaders | null} The handler, or null when the setting is off
   */
  public static create(setting: boolean | ConfigTypes.SecurityHeadersOptions | undefined): ResponseSecurityHeaders | null {
    return setting ? new ResponseSecurityHeaders(setting) : null;
  }

  /**
   * Adds the headers to the response of a request once it is known.
   *
   * @param {Request} request - The request being answered
   * @param {Response | Promise<Response>} response - The response, or the promise of one
   * @param {ConfigTypes.SecurityHeadersOptions | false} [route] - What the route declared with `@SecurityHeaders()`
   * @returns {Response | Promise<Response>} The response to send
   */
  public apply(
    request: Request,
    response: Response | Promise<Response>,
    route?: ConfigTypes.SecurityHeadersOptions | false,
  ): Response | Promise<Response> {
    const plan = this.resolve(route);

    if (plan === null) {
      return response;
    }

    if (response instanceof Response) {
      return decorate(request, response, plan);
    }

    return response.then((resolved) => decorate(request, resolved, plan));
  }

  /**
   * The plan for a route.
   *
   * @param {ConfigTypes.SecurityHeadersOptions | false} [route] - What the route declared with `@SecurityHeaders()`
   * @returns {Plan | null} The plan, or null when the headers are off for the route
   */
  private resolve(route?: ConfigTypes.SecurityHeadersOptions | false): Plan | null {
    if (route === false) {
      return null;
    }

    if (route === undefined) {
      return this.fBase;
    }

    let plan = this.fRoutes.get(route);

    if (plan === undefined) {
      plan = compile({ ...this.fBaseOptions, ...route }, '`@SecurityHeaders()`');
      this.fRoutes.set(route, plan);
    }

    return plan;
  }
}

/**
 * Checks the options a route declares with `@SecurityHeaders()`, laid over
 * those of the application, the way they are used for a request. Called when
 * the route is registered, so a mistake stops the application instead of the
 * first request.
 *
 * @param {boolean | ConfigTypes.SecurityHeadersOptions | undefined} setting - The `securityHeaders` setting of the configuration
 * @param {ConfigTypes.SecurityHeadersOptions} route - What the route declared
 * @param {string} where - The route, for the error message
 * @returns {void}
 */
export function checkRouteSecurityHeaders(
  setting: boolean | ConfigTypes.SecurityHeadersOptions | undefined,
  route: ConfigTypes.SecurityHeadersOptions,
  where: string,
): void {
  compile({ ...(typeof setting === 'object' ? setting : undefined), ...route }, where);
}

/**
 * Whether a request reached the application, or the proxy in front of it,
 * over HTTPS. A browser ignores `Strict-Transport-Security` on a plain HTTP
 * response, so taking the word of `X-Forwarded-Proto` here cannot be abused:
 * a client that forges it only changes the response it gets itself.
 *
 * @param {Request} request - The request
 * @returns {boolean} True for HTTPS
 */
function isSecure(request: Request): boolean {
  if (request.url.startsWith('https:')) {
    return true;
  }

  const forwarded = request.headers.get('x-forwarded-proto');

  return forwarded !== null && forwarded.split(',')[0].trim().toLowerCase() === 'https';
}

/**
 * Adds the headers of a plan to a response, except those it already has.
 *
 * @param {Request} request - The request being answered
 * @param {Response} response - The response the application produced
 * @param {Plan} plan - The headers to add
 * @returns {Response} The same response, or a copy when its headers cannot be written to
 */
function decorate(request: Request, response: Response, plan: Plan): Response {
  // `Response.error()` has status 0 and no headers to add to
  if (response.status === 0) {
    return response;
  }

  const hsts = plan.hsts !== undefined && isSecure(request) ? plan.hsts : undefined;

  const write = (headers: Headers): void => {
    for (const [name, value] of plan.always) {
      if (!headers.has(name)) {
        headers.set(name, value);
      }
    }

    if (hsts !== undefined && !headers.has('strict-transport-security')) {
      headers.set('strict-transport-security', hsts);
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
 * Checks the options and works out the value of every header.
 *
 * @param {ConfigTypes.SecurityHeadersOptions} options - The options
 * @param {string} where - Where the options were written, for the error message
 * @returns {Plan} The headers to set
 */
function compile(options: ConfigTypes.SecurityHeadersOptions, where: string): Plan {
  const always: [string, string][] = [];

  const add = (name: string, value: string | false | undefined): void => {
    if (value === false || value === undefined) {
      return;
    }

    always.push([name, checked(name, value, where)]);
  };

  add('x-content-type-options', options.contentTypeOptions === false ? false : 'nosniff');
  add('x-frame-options', options.frameOptions ?? 'DENY');
  add('referrer-policy', options.referrerPolicy ?? 'no-referrer');
  add('cross-origin-resource-policy', options.crossOriginResourcePolicy ?? 'same-origin');
  add('content-security-policy', contentSecurityPolicy(options.contentSecurityPolicy));

  return {
    always,
    hsts: strictTransportSecurity(options.strictTransportSecurity, where),
  };
}

/**
 * The value of `Content-Security-Policy`.
 *
 * @param {ConfigTypes.SecurityHeadersOptions['contentSecurityPolicy']} policy - The policy as text or by directive
 * @returns {string | false} The header value, false to send none
 */
function contentSecurityPolicy(policy: ConfigTypes.SecurityHeadersOptions['contentSecurityPolicy']): string | false {
  if (!policy) {
    return false;
  }

  if (typeof policy === 'string') {
    return policy;
  }

  const directives: string[] = [];

  for (const [directive, sources] of Object.entries(policy)) {
    if (sources === false || sources === undefined) {
      continue;
    }

    // a directive without sources, such as `upgrade-insecure-requests`
    if (sources === true) {
      directives.push(directive);
      continue;
    }

    directives.push(`${directive} ${Array.isArray(sources) ? sources.join(' ') : sources}`);
  }

  return directives.length > 0 ? directives.join('; ') : false;
}

/**
 * The value of `Strict-Transport-Security`.
 *
 * @param {ConfigTypes.SecurityHeadersOptions['strictTransportSecurity']} setting - The setting
 * @param {string} where - Where the options were written, for the error message
 * @returns {string | undefined} The header value, undefined to send none
 */
function strictTransportSecurity(
  setting: ConfigTypes.SecurityHeadersOptions['strictTransportSecurity'],
  where: string,
): string | undefined {
  if (setting === false) {
    return undefined;
  }

  const { maxAge = DEFAULT_HSTS_MAX_AGE, includeSubDomains = true, preload = false } = setting ?? {};

  if (!(Number.isFinite(maxAge) && maxAge >= 0)) {
    throw CoreErrors.SECURITY_HEADER_INVALID({ where, header: 'Strict-Transport-Security', value: `max-age=${maxAge}` });
  }

  return `max-age=${Math.floor(maxAge)}${includeSubDomains ? '; includeSubDomains' : ''}${preload ? '; preload' : ''}`;
}

/**
 * Makes sure a value can be sent as a header, when the application starts
 * and not on the first request.
 *
 * @param {string} name - The header name
 * @param {string} value - The header value
 * @param {string} where - Where the options were written, for the error message
 * @returns {string} The value
 */
function checked(name: string, value: string, where: string): string {
  let valid = typeof value === 'string' && value.trim() !== '';

  if (valid) {
    try {
      // the runtime refuses a line break and other bytes a header cannot carry
      new Headers().set(name, value);
    } catch {
      valid = false;
    }
  }

  if (!valid) {
    throw CoreErrors.SECURITY_HEADER_INVALID({ where, header: name, value: String(value) });
  }

  return value;
}
