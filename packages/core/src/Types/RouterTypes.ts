import type { BaseMiddleware } from '../Services/Middleware/BaseMiddleware';
import type { RouteInfo } from './CommonTypes';
import type { ConfigTypes } from './ConfigTypes';
import type { MetadataTypes } from './MetadataTypes';

export namespace RouterTypes {
  export interface Route {
    path: string;
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'OPTIONS' | 'HEAD' | 'CONNECT' | 'TRACE';
    handler: RouterHandler;
  }

  export interface RouteFind {
    path: string;
    method: string;
  }

  export interface MiddlewareDefinition {
    middleware: BaseMiddleware<unknown, unknown>;
    target: string;
    priority?: number;
    args?: unknown;
    /** The route the chain belongs to, none for the chain of unmatched requests. */
    route?: RouteInfo;
  }

  /**
   * Resolves one handler argument from a request. Built once per route by
   * `MetadataResolver.compileArgs`.
   */
  export type ArgResolver = (event: RouterTypes.RouterEvent) => unknown;

  /** What a route asks of response compression with `@Compression()`. */
  export interface RouteCompression {
    /**
     * Whether a streamed response (`@Stream()`, `@Sse()`, a returned
     * `ReadableStream`) is compressed. Overrides `compression.streams`.
     */
    streams?: boolean;
  }

  export interface RouterHandler {
    instance: any;
    propertyName: string;
    /**
     * False when the route opted out of response compression, its own options
     * when it set any. Absent for a route that follows the configuration.
     */
    compression?: RouteCompression | false;
    /**
     * False when the route opted out of CORS, its own options when it set any.
     * Absent for a route that follows the configuration.
     */
    cors?: ConfigTypes.CorsOptions | false;
    /**
     * False when the route opted out of the security headers, its own options
     * when it set any. Absent for a route that follows the configuration.
     */
    securityHeaders?: ConfigTypes.SecurityHeadersOptions | false;
    args: MetadataTypes.Arg[];
    middlewares: {
      beforeMiddlewares: MiddlewareDefinition[];
      afterMiddlewares: MiddlewareDefinition[];
    };
    actions: MetadataTypes.Action[];
    /**
     * True when the route has no middlewares, no actions and no argument that
     * observes the intermediate response, so the request can be served without
     * building one.
     */
    simple?: boolean;
    /**
     * One resolver per entry of `args`, compiled in
     * `RequestHandler.prepareHandler` so the request path neither dispatches on
     * the argument type nor re-reads the parameter name out of the metadata.
     */
    argResolvers?: RouterTypes.ArgResolver[];
    /** True when at least one argument resolver returns a promise. */
    asyncArgs?: boolean;
    /**
     * True when no argument resolver returns a promise by itself, but a schema
     * validating one of them may: that is only known once it has run.
     */
    maybeAsyncArgs?: boolean;
    /**
     * True when something besides the handler's body argument may read the
     * request body, so it is read once and shared. Named after the `clone()`
     * that used to make this possible.
     */
    cloneBody?: boolean;
    /**
     * True when an argument hands the intermediate response to the handler or
     * to a custom resolver (`@Response()`, a custom decorator), which may
     * change it.
     */
    observesResponse?: boolean;
    /**
     * What the actions of a route make of a response when all of them are
     * static, folded once in `RequestHandler.prepareHandler`. Absent for a
     * route without actions, and for one that observes the response.
     */
    staticResponse?: RouterTypes.StaticResponse;
    /**
     * True when an action of the route sets the content type to the one every
     * response starts with. A response built elsewhere, such as a stream, is
     * not given that one unless somebody asked for it, which the value alone
     * does not tell.
     */
    declaresJson?: boolean;
    /** Controller class name, resolved once in `RequestHandler.prepareHandler`. */
    controller?: string;
    /** Route template this handler was registered under, set by `Router.addRoute`. */
    path?: string;
    /** Precomputed `${method} ${path}` telemetry span name, set by `Router.addRoute`. */
    spanName?: string;
  }

  /**
   * What static actions (`@Status`, `@SetHeader`, `@Redirect`) make of a
   * response, computed once per route instead of once per request.
   */
  export interface StaticResponse {
    /** Init of the response for a handler result serialized as JSON. */
    json: ResponseInit;
    /** Init of the response for a handler that returned `undefined`. */
    empty: ResponseInit;
    /** The intermediate response the actions produced, whose headers go onto a response built elsewhere. */
    source: Response;
  }

  export interface RouteMatched<T = unknown> {
    data: T;
    params?: Record<string, string>;
  }

  export type RouterEvent = RouterTypes.RouteMatched<RouterTypes.RouterHandler> & {
    request: Request;
    response: Response;
    /**
     * Whether something else may read the request body, so it is read once and
     * shared instead of consumed. Set by the request handler; defaults to
     * sharing when absent.
     */
    cloneBody?: boolean;
    /**
     * Maximum request body size in bytes. No limit when absent.
     */
    bodyLimit?: number;
  };
}
