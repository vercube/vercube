import { BaseMiddleware, getRequestIP, RequestContext, TooManyRequestsError } from '@vercube/core';
import { Container, Inject, InjectOptional } from '@vercube/di';
import { countError, countLimited } from '../Common/Instrument';
import { RateLimitErrors } from '../Errors/Catalog';
import { RateLimitManager } from '../Services/RateLimitManager';
import { addressKey, isClientGone } from '../Utils/Client';
import type { RateLimitTypes } from '../Types/RateLimitTypes';
import type { MiddlewareOptions } from '@vercube/core';

/**
 * Counts each request against the limit of its route and answers 429 once the
 * client is over it.
 *
 * Put on routes by `@RateLimit()` and by `RateLimitPlugin` for the app-wide
 * limit. The router creates one instance per route, so the instance only keeps
 * the route's resolved options: counters live in {@link RateLimitManager}.
 */
export class RateLimitMiddleware extends BaseMiddleware<RateLimitTypes.DeclaredOptions> {
  /** Every route this middleware runs on can answer 429, the typed client and OpenAPI list it. */
  public static readonly implicitErrors = [{ error: TooManyRequestsError, module: '@vercube/core' }];

  /** Container the manager is looked up in */
  @Inject(Container)
  private gContainer!: Container;

  /** Request context handed to `key` functions */
  @InjectOptional(RequestContext)
  private gRequestContext!: RequestContext | null;

  /** The route's options with the defaults applied, resolved on the first request */
  private fOptions: RateLimitTypes.ResolvedOptions | undefined;

  /** The manager, resolved on the first request */
  private fManager: RateLimitManager | undefined;

  /**
   * Counts the request and rejects it when the client is over the limit.
   *
   * @param {Request} request - The request
   * @param {Response} response - The response being built, which the `RateLimit-*` headers and the `Retry-After` of a 429 are set on
   * @param {MiddlewareOptions} args - The route's declaration
   * @returns {Promise<void>} Nothing: the `RateLimit-*` headers are set on `response`
   * @throws {TooManyRequestsError} When the client is over the limit
   * @throws {ServiceUnavailableError} When the storage fails and `onStorageError` is `deny`
   */
  public override async onRequest(
    request: Request,
    response: Response,
    args: MiddlewareOptions<RateLimitTypes.DeclaredOptions>,
  ): Promise<void> {
    // a CORS preflight is answered by the browser's behalf, it never counts
    if (request.method === 'OPTIONS' && request.headers.has('access-control-request-method')) {
      return;
    }

    const manager = (this.fManager ??= this.manager());
    const options = (this.fOptions ??= manager.resolve(args.middlewareArgs ?? { scope: 'global' }, args.route));
    const ip = getRequestIP(request, { trustProxy: options.trustProxy });
    const client = options.key ? await options.key({ request, ip, context: this.gRequestContext }) : addressKey(ip);

    if (client === null || client === undefined || client === '') {
      // nobody reads the answer, but the handler must not run uncounted
      if (ip === null && isClientGone(request)) {
        countLimited(options.name);

        throw RateLimitErrors.LIMIT_EXCEEDED();
      }

      manager.reportNoIdentity(options.name);
      return;
    }

    let result: RateLimitTypes.Result;
    const now = Date.now();

    try {
      result = await manager.consume(options, String(client), now);
    } catch (error) {
      countError(options.name);
      manager.reportStorageError(options, error);

      if (options.onStorageError === 'deny') {
        throw RateLimitErrors.STORAGE_UNAVAILABLE();
      }

      return;
    }

    const reset = Math.max(1, Math.ceil((result.resetAt - now) / 1000));

    // Set on the response being built, not returned as an init: an init is
    // merged into a copy of the response, which costs two `Headers` objects
    // and a response per request, and an error response keeps what is set here.
    if (options.headers) {
      response.headers.set('ratelimit-limit', String(result.limit));
      response.headers.set('ratelimit-remaining', String(result.remaining));
      response.headers.set('ratelimit-reset', String(reset));
    }

    if (!result.allowed) {
      countLimited(options.name);

      // a sliding window can stay full past the reset, while the previous window still weighs in
      const retry = result.retryAt === undefined ? reset : Math.max(1, Math.ceil((result.retryAt - now) / 1000));

      response.headers.set('retry-after', String(retry));

      throw RateLimitErrors.LIMIT_EXCEEDED();
    }
  }

  /**
   * The manager, bound on first use when `RateLimitPlugin` is not registered,
   * so `@RateLimit()` works on its own.
   * @returns {RateLimitManager} The manager
   */
  private manager(): RateLimitManager {
    const existing = this.gContainer.getOptional(RateLimitManager);

    if (existing) {
      return existing;
    }

    this.gContainer.bind(RateLimitManager);
    this.gContainer.flushQueue();

    return this.gContainer.get(RateLimitManager);
  }
}
