import { readFile } from 'node:fs/promises';
import { Container, Inject } from '@vercube/di';
import { Logger } from '@vercube/logger';
import { serve } from 'srvx';
import { tryServeSpaIndex } from '../../Common/ServeStatic';
import { CoreErrors } from '../../Errors/Catalog';
import { ownsSignals } from '../../Utils/Health';
import { getRequestPathname } from '../../Utils/Url';
import { ResponseCompressor } from '../Compression/ResponseCompressor';
import { ResponseCors } from '../Cors/ResponseCors';
import { ErrorHandlerProvider } from '../ErrorHandler/ErrorHandlerProvider';
import { RequestHandler } from '../Router/RequestHandler';
import { Router } from '../Router/Router';
import { StaticRequestHandler } from '../Router/StaticRequestHandler';
import { ResponseSecurityHeaders } from '../SecurityHeaders/ResponseSecurityHeaders';
import { TelemetryRegistry } from '../Telemetry/TelemetryRegistry';
import type { ConfigTypes } from '../../Types/ConfigTypes';
import type { TelemetryTypes } from '../../Types/TelemetryTypes';
import type { Server, ServerPlugin } from 'srvx';

/** How often a closing Node server closes the keep-alive connections that became idle. */
const IDLE_SWEEP_INTERVAL = 50;

/**
 * Whether the current runtime/platform can bind a socket with `SO_REUSEPORT`.
 *
 * Linux is the only platform where the flag actually load-balances incoming
 * connections across processes. Elsewhere it is either ignored (Deno) or
 * outright rejected - Node on macOS fails `listen()` with `ENOTSUP`, and no
 * runtime implements it on Windows - so it is only requested on Linux.
 *
 * @returns {boolean} True when `reusePort` can be safely requested.
 */
function isReusePortSupported(): boolean {
  const deno = (globalThis as { Deno?: { build?: { os?: string } } }).Deno;
  const platform = deno?.build?.os ?? (typeof process === 'undefined' ? undefined : process.platform);

  return platform === 'linux';
}

/** What a key or a certificate in PEM format starts with. */
const PEM_START = '-----BEGIN ';

/**
 * Reads the key and the certificate `server.https` names.
 *
 * @param {ConfigTypes.HttpsOptions} https - The option
 * @returns {Promise<{ key: string; cert: string }>} Both in PEM format
 * @throws {Error} When one of them cannot be read or is in another format
 */
async function readCertificate(https: ConfigTypes.HttpsOptions): Promise<{ key: string; cert: string }> {
  const read = async (option: 'key' | 'cert'): Promise<string> => {
    const value = https[option];

    if (value?.includes(PEM_START)) {
      return value.slice(value.indexOf(PEM_START));
    }

    let text: string;

    try {
      text = await readFile(value, 'utf8');
    } catch (error) {
      throw CoreErrors.HTTPS_CERTIFICATE_INVALID({ option, path: String(value), reason: 'cannot be read' }, { cause: error });
    }

    if (!text.includes(PEM_START)) {
      throw CoreErrors.HTTPS_CERTIFICATE_INVALID({ option, path: value, reason: 'is not in PEM format' });
    }

    // a tool may write a description in front, which the server would take for a path
    return text.slice(text.indexOf(PEM_START));
  };

  return { key: await read('key'), cert: await read('cert') };
}

/**
 * HTTP server implementation for handling incoming web requests
 *
 * This class is responsible for:
 * - Initializing and managing the HTTP server
 * - Routing incoming requests to appropriate handlers
 * - Processing HTTP responses
 */
export class HttpServer {
  /**
   * DI container for resolving dependencies
   */
  @Inject(Container)
  private gContainer!: Container;

  /**
   * Router service for resolving routes
   */
  @Inject(Router)
  private gRouter!: Router;

  /**
   * Handler for processing HTTP requests
   */
  @Inject(RequestHandler)
  private gRequestHandler!: RequestHandler;

  /**
   * Static server for serving static files
   */
  @Inject(StaticRequestHandler)
  private gStaticRequestHandler!: StaticRequestHandler;

  /**
   * Underlying server instance
   * @private
   */
  private fServer!: Server;

  /**
   * Whether {@link HttpServer.listen} bound the server
   * @private
   */
  private fListening: boolean = false;

  /**
   * Why the certificate of `server.https` could not be read. Kept for
   * {@link HttpServer.listen}: an application that never listens, in a test or
   * while it is built, needs no certificate.
   * @private
   */
  private fCertificateError: unknown;

  /**
   * List of plugins to be applied to the HTTP server
   * @private
   */
  private fPlugins: ServerPlugin[] = [];

  /**
   * Built frontend directory used for SPA `index.html` fallback.
   * @private
   */
  private fSpaPublicDir?: string;

  /**
   * Cached telemetry hooks (`null` when no telemetry package is installed).
   * @private
   */
  private fTelemetry: TelemetryTypes.Hooks | null | undefined;

  /**
   * Compresses responses, `null` while compression is off.
   * @private
   */
  private fCompressor: ResponseCompressor | null = null;

  /**
   * Answers preflights and adds the CORS headers, `null` while `cors` is off.
   * @private
   */
  private fCors: ResponseCors | null = null;

  /**
   * The same for the routes that turn CORS on with `@Cors()` while `cors` is
   * off: it has no policy of its own. Created with the first such request.
   * @private
   */
  private fRouteCors: ResponseCors | undefined;

  /**
   * Logs what an `origin` function of the CORS options threw. The request it
   * was asked about is answered as for an origin that is not allowed.
   * @private
   */
  private readonly fReportCors = (error: unknown): void => {
    this.gContainer.getOptional(Logger)?.error('HttpServer::cors: the origin function failed, the origin is not allowed', error);
  };

  /**
   * Adds the security headers, `null` while `securityHeaders` is off.
   * @private
   */
  private fSecurityHeaders: ResponseSecurityHeaders | null = null;

  /**
   * The same for the routes that turn the headers on with
   * `@SecurityHeaders()` while the setting is off. Created with the first
   * such request.
   * @private
   */
  private fRouteSecurityHeaders: ResponseSecurityHeaders | undefined;

  /**
   * Whether the server is bound and accepting connections. False before
   * `listen()`, once `close()` began, and when the application is driven
   * through `app.fetch()` alone.
   */
  public get listening(): boolean {
    return this.fListening;
  }

  /**
   * Adds a plugin to the HTTP server
   *
   * @param {ServerPlugin} plugin - The plugin to add
   * @returns {void}
   */
  public addPlugin(plugin: ServerPlugin): void {
    this.fPlugins.push(plugin);
  }

  /**
   * Enables SPA fallback to `index.html` from `publicDir` for unmatched
   * frontend navigations after API routes and static handlers are tried.
   *
   * @param publicDir - Absolute path to the built frontend directory.
   */
  public enableSpaFallback(publicDir: string): void {
    this.fSpaPublicDir = publicDir;
  }

  /**
   * Turns response compression off, whatever the configuration says. For a
   * platform that compresses responses itself, or one that cannot carry a
   * compressed body: the serverless adapters call it where that is the case.
   *
   * @returns {void}
   */
  public disableCompression(): void {
    this.fCompressor = null;
    this.gStaticRequestHandler.setPrecompressed(null);
  }

  /**
   * The encodings responses are compressed with, most preferred first. Empty
   * while compression is off.
   *
   * @returns {readonly ConfigTypes.CompressionEncoding[]} The encodings
   */
  public get compressionEncodings(): readonly ConfigTypes.CompressionEncoding[] {
    return this.fCompressor?.encodings ?? [];
  }

  /**
   * Initializes the HTTP server and starts listening for requests
   *
   * @returns {Promise<void>} A promise that resolves when the server is ready
   */
  public async initialize(config: ConfigTypes.Config): Promise<void> {
    const { port, host, reusePort, https } = config.server ?? {};

    const tls = https
      ? await readCertificate(https).catch((error: unknown) => {
          this.fCertificateError = error;

          return undefined;
        })
      : undefined;

    const compressor = await ResponseCompressor.create(config.compression);

    this.fCompressor = compressor;
    this.fCors = ResponseCors.create(config.cors, this.fReportCors);
    this.fSecurityHeaders = ResponseSecurityHeaders.create(config.securityHeaders);
    this.gStaticRequestHandler.setPrecompressed(compressor?.precompressed ? (header) => compressor.accepted(header) : null);

    this.fServer = serve({
      bun: {
        error: (error: Error) => {
          return this.gContainer.get(ErrorHandlerProvider).handleError(error);
        },
      },
      deno: {
        onError: (error: unknown) => {
          // bare-error: wraps a value that is not an error, thrown by the application
          const _error = error instanceof Error ? error : new Error(String(error));
          return this.gContainer.get(ErrorHandlerProvider).handleError(_error);
        },
      },
      hostname: host,
      // SO_REUSEPORT only balances connections on Linux, and Node on Darwin even
      // fails `listen()` with ENOTSUP when it is set - see isReusePortSupported.
      // Config can still force it on or off.
      reusePort: reusePort ?? isReusePortSupported(),
      port,
      // Without HTTP/2, which srvx turns on together with a certificate: it
      // cannot cut off a connection there, so an open event stream would keep
      // `close()` waiting past its timeout.
      ...(tls === undefined ? {} : { protocol: 'https', tls, node: { http2: false } }),
      fetch: this.handleRequest.bind(this),
      plugins: this.fPlugins,
      manual: true,
      // srvx listens for SIGINT and SIGTERM itself and closes the port on the
      // first one. When the application handles the signals, that would end
      // the drain delay before it began: the port has to stay open while the
      // load balancer still sends requests, and a server that no longer
      // listens does not wait for its requests in flight either. srvx skips
      // its listeners when CI or TEST is set, so only a deployed process ever
      // saw this.
      ...(ownsSignals(config) ? { gracefulShutdown: false } : {}),
    });
  }

  /**
   * Listens for incoming requests on the HTTP server
   *
   * @returns {Promise<void>} A promise that resolves when the server is ready to listen
   */
  public async listen(): Promise<void> {
    // never in plain HTTP instead: the port was asked to be encrypted
    if (this.fCertificateError !== undefined) {
      throw this.fCertificateError;
    }

    await this.fServer.serve();
    await this.fServer.ready();

    this.fListening = true;

    // A listening server stays around to write what it logged, so the logger
    // may write once per turn of the event loop instead of once per request.
    // Not done for an application driven through `app.fetch()` alone: a
    // serverless platform may freeze the process the moment it has answered.
    this.gContainer.getOptional(Logger)?.bufferOutput?.();
  }

  /**
   * Stops accepting connections and waits for the requests in flight. Once
   * `timeout` elapses, the connections still open are closed. Does nothing
   * when the server never listened, as with `app.fetch()` alone.
   *
   * @param {number} [timeout] - Milliseconds to wait for requests in flight, unbounded when omitted
   * @returns {Promise<void>} Resolves once the server is closed
   */
  public async close(timeout?: number): Promise<void> {
    if (!this.fListening) {
      return;
    }

    this.fListening = false;

    const closing = this.fServer.close();

    // Node waits for idle keep-alive connections to time out, and a connection
    // only becomes idle once its request is answered: keep closing them until
    // the server is closed. Bun and Deno close idle connections themselves.
    const node = this.fServer.node?.server as { closeIdleConnections?: () => void } | undefined;
    const sweep = node?.closeIdleConnections ? setInterval(() => node.closeIdleConnections?.(), IDLE_SWEEP_INTERVAL) : undefined;

    let timer: ReturnType<typeof setTimeout> | undefined;

    const expired = new Promise<true>((resolve) => {
      if (timeout !== undefined) {
        timer = setTimeout(() => resolve(true), timeout);
      }
    });

    try {
      if ((await Promise.race([closing, expired])) === true) {
        await this.fServer.close(true);
      }
    } finally {
      clearTimeout(timer);
      clearInterval(sweep);
      this.gContainer.getOptional(Logger)?.flush?.();
    }
  }

  /**
   * Processes an incoming HTTP request
   *
   * This method:
   * 1. Resolves the route for the request
   * 2. Returns a 404 response if no route is found
   * 3. Delegates to the request handler for matched routes
   *
   * The return type is deliberately not `Promise<Response>`: routes that are
   * fully synchronous return a plain `Response`, which lets srvx write it out
   * without scheduling a microtask.
   *
   * @param {Request} request - The incoming HTTP request
   * @returns {Response | Promise<Response>} The HTTP response
   * @private
   */
  public handleRequest(request: Request): Response | Promise<Response> {
    // read once: with compression, CORS and the security headers off these
    // comparisons are all a request pays for them
    const compressor = this.fCompressor;
    const cors = this.fCors;
    const securityHeaders = this.fSecurityHeaders;
    let routeSecurityHeaders: ConfigTypes.SecurityHeadersOptions | false | undefined;

    try {
      const pathname = getRequestPathname(request);
      const route = this.gRouter.match(request.method, pathname);

      if (route) {
        const routeCors = route.data.cors;
        routeSecurityHeaders = route.data.securityHeaders;

        let response = this.gRequestHandler.handleRequest(request, route);

        if (compressor !== null && route.data.compression !== false) {
          response = this.compressed(compressor.apply(request, response, route.data.compression));
        }

        // skipped while it is off for the application and the route did not turn it on
        if (cors !== null || routeCors) {
          response = (cors ?? this.routeCors).apply(request, response, routeCors);
        }

        if (securityHeaders !== null || routeSecurityHeaders) {
          response = (securityHeaders ?? this.routeSecurityHeaders).apply(request, response, routeSecurityHeaders);
        }

        return response;
      }

      // handle preflight request
      if (request.method === 'OPTIONS') {
        const response = this.handleOptions(request, pathname);

        return securityHeaders === null ? response : securityHeaders.apply(request, response);
      }

      // no route matched - static assets and the SPA fallback are the slow path
      const telemetry = this.telemetry;
      let response =
        telemetry === null
          ? this.handleUnmatchedRequest(request)
          : telemetry.server({ request, name: request.method }, () => this.handleUnmatchedRequest(request));

      if (compressor !== null) {
        response = this.compressed(compressor.apply(request, response));
      }

      if (cors !== null) {
        response = cors.apply(request, response);
      }

      return securityHeaders === null ? response : securityHeaders.apply(request, response);
    } catch (error) {
      let response = this.handleError(error);

      if (cors !== null) {
        response = cors.apply(request, response);
      }

      if (securityHeaders !== null || routeSecurityHeaders) {
        response = (securityHeaders ?? this.routeSecurityHeaders).apply(request, response, routeSecurityHeaders);
      }

      return response;
    }
  }

  /**
   * Answers an `OPTIONS` request no route is registered for.
   *
   * A CORS preflight asks about another request: the one with the method in
   * `Access-Control-Request-Method`, to the same path. The route of that
   * request decides, so its `@Cors()` applies to the preflight too. It is
   * answered here, before any middleware runs: a preflight carries no
   * credentials, and one that an authentication middleware turned away would
   * fail every cross-origin call.
   *
   * Any other `OPTIONS` request, and a preflight while CORS is off, goes
   * through the global middlewares as before.
   *
   * @param {Request} request - The incoming `OPTIONS` request
   * @param {string} pathname - The path of the request
   * @returns {Response | Promise<Response>} The HTTP response
   * @private
   */
  private handleOptions(request: Request, pathname: string): Response | Promise<Response> {
    const asked = request.headers.get('access-control-request-method');
    const routeCors = asked === null ? undefined : this.gRouter.match(asked.toUpperCase(), pathname)?.data.cors;
    const cors = routeCors ? (this.fCors ?? this.routeCors) : this.fCors;

    if (cors === null) {
      return this.gRequestHandler.handlePreflight(request);
    }

    const answer = cors.preflight(request, routeCors);

    if (answer !== null) {
      const telemetry = this.telemetry;

      return telemetry === null ? answer : telemetry.server({ request, name: request.method }, () => answer);
    }

    return cors.apply(request, this.gRequestHandler.handlePreflight(request), routeCors);
  }

  /**
   * The CORS handling of routes that turn it on while `cors` is off.
   *
   * @returns {ResponseCors} A handler without a policy of its own
   * @private
   */
  private get routeCors(): ResponseCors {
    return (this.fRouteCors ??= new ResponseCors(undefined, this.fReportCors));
  }

  /**
   * The security headers of routes that turn them on while `securityHeaders`
   * is off.
   *
   * @returns {ResponseSecurityHeaders} A handler without headers of its own
   * @private
   */
  private get routeSecurityHeaders(): ResponseSecurityHeaders {
    return (this.fRouteSecurityHeaders ??= new ResponseSecurityHeaders());
  }

  /**
   * Hands a failure of the compressor to the error handler. Deciding about a
   * body of unknown size means reading it, and a body that fails while it is
   * read has to end as an error response like any other failure.
   *
   * @param {Response | Promise<Response>} response - What the compressor returned
   * @returns {Response | Promise<Response>} The same, with a rejection turned into an error response
   * @private
   */
  private compressed(response: Response | Promise<Response>): Response | Promise<Response> {
    return response instanceof Response ? response : response.catch((error) => this.handleError(error));
  }

  /**
   * Handles a request that did not match any route by trying the static file
   * handler, then answering 405 for a path routed under other methods, then
   * the SPA `index.html` fallback, before giving up with a 404. All of it runs
   * through the global middlewares, like a routed request.
   *
   * @param {Request} request - The incoming HTTP request
   * @returns {Response | Promise<Response>} The HTTP response, synchronous when no file can answer it
   * @private
   */
  private handleUnmatchedRequest(request: Request): Response | Promise<Response> {
    // Nothing to look for on disk: the answer is a 404 or a 405, and it is
    // known without awaiting anything.
    if (this.fSpaPublicDir === undefined && !this.gStaticRequestHandler.handles(request)) {
      return this.gRequestHandler.handleMiss(request, this.gRouter.allowedMethods(getRequestPathname(request)));
    }

    return this.gRequestHandler.handleUnmatched(request, async (response) => {
      const staticResponse = await this.gStaticRequestHandler.handleRequest(request);

      if (staticResponse) {
        return staticResponse;
      }

      const allowed = this.gRouter.allowedMethods(getRequestPathname(request));

      if (allowed.length > 0) {
        response.headers.set('allow', allowed.join(', '));
        throw this.gRequestHandler.createMissError(true);
      }

      const spaResponse = await tryServeSpaIndex(request, this.fSpaPublicDir);

      if (spaResponse) {
        return spaResponse;
      }

      throw this.gRequestHandler.createMissError(false);
    });
  }

  /**
   * Delegates an unknown failure to the configured error handler.
   *
   * @param {unknown} error - The thrown value
   * @returns {Response | Promise<Response>} The error response
   * @private
   */
  private handleError(error: unknown): Response | Promise<Response> {
    this.telemetry?.recordError(error);

    // bare-error: wraps a value that is not an error, thrown by the application
    return this.gContainer.get(ErrorHandlerProvider).handleError(error instanceof Error ? error : new Error(String(error)));
  }

  /**
   * Returns the installed telemetry hooks, or `null` when telemetry is off.
   *
   * Resolved once and cached, so a telemetry package has to install itself
   * during application setup.
   *
   * @returns {TelemetryTypes.Hooks | null} The telemetry hooks
   * @private
   */
  private get telemetry(): TelemetryTypes.Hooks | null {
    if (this.fTelemetry === undefined) {
      this.fTelemetry = this.gContainer.getOptional(TelemetryRegistry)?.hooks ?? null;
    }

    return this.fTelemetry;
  }
}
