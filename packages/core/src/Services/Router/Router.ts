import { Inject } from '@vercube/di';
import { addRoute, createRouter, findRoute } from 'rou3';
import { compileRouter } from 'rou3/compiler';
import { CoreErrors } from '../../Errors/Catalog';
import { RouterAfterInitHook } from '../../Hooks/Router/RouterAfterInitHook';
import { RouterBeforeInitHook } from '../../Hooks/Router/RouterBeforeInitHook';
import { HooksService } from '../Hooks/HooksService';
import type { RouterTypes } from '../../Types/RouterTypes';
import type { RouterContext } from 'rou3';

/**
 * Router service responsible for managing application routes
 *
 * This class provides functionality to initialize the router,
 * register routes, and resolve incoming requests to their
 * appropriate handlers.
 */
export class Router {
  /**
   * Service for triggering application hooks
   */
  @Inject(HooksService)
  private gHooksService!: HooksService;

  /**
   * Internal router context that stores all registered routes
   * @private
   */
  private fRouterContext!: RouterContext<RouterTypes.RouterHandler>;

  /**
   * Routes with parameters only, which is all the request path ever asks rou3
   * for: every static route is answered from {@link Router.fStaticRoutes}
   * before rou3 is reached.
   *
   * Keeping them apart matters because of how the compiler emits code. A
   * generated matcher tests every static route in one `else if` chain before it
   * splits the path, so a parameterised request was walking a comparison per
   * static route - twice, once for the trailing-slash variants. In a tight loop
   * those string constants stay in cache and the chain looks free; under load
   * it is the difference between ~28ns and ~285ns per match.
   * @private
   */
  private fDynamicContext!: RouterContext<RouterTypes.RouterHandler>;

  /**
   * Flat list of registered routes (rou3 cannot be enumerated).
   * @private
   */
  private fRoutes: RouterTypes.Route[] = [];

  /**
   * JIT-compiled matcher for routes with parameters, built on first use.
   *
   * rou3 walks its trie for a parameterised path, which means splitting the
   * path into segments - and therefore allocating - on every request. Its
   * compiler turns the same route table into a generated function: measured on
   * a 228-route table, `/id/:id` matches 2.1x faster and a path with three
   * parameters 4.4x faster, and the result is identical.
   *
   * `undefined` means not built yet, `null` means the runtime refused to
   * compile.
   * @private
   */
  private fCompiledMatcher:
    | ((method: string, path: string) => RouterTypes.RouteMatched<RouterTypes.RouterHandler> | undefined)
    | null
    | undefined;

  /**
   * Route revision the compiled matcher was built from, so a route registered
   * afterwards invalidates it.
   * @private
   */
  private fCompiledRevision = -1;

  /**
   * Set once the runtime has refused to compile, which it will keep doing.
   * Without it every route registered afterwards would raise and swallow the
   * same error again.
   * @private
   */
  private fCompilerUnavailable = false;

  /**
   * Lookup tables for routes without parameters, one per HTTP method.
   *
   * Most routes of a real application are static, and a map hit is far cheaper
   * than walking rou3's trie - which has to split the path into segments, and
   * therefore allocate, on every request. Nesting the maps per method keeps the
   * lookup key the pathname itself, so no key string has to be built either.
   *
   * @private
   */
  private fStaticRoutes: Map<string, Map<string, RouterTypes.RouteMatched<RouterTypes.RouterHandler>>> = new Map();

  /**
   * Counter bumped whenever the route table changes, so introspection can
   * cache a described route list and know when it went stale.
   * @private
   */
  private fRevision: number = 0;

  /**
   * The HTTP methods at least one route is registered for, sorted, and the
   * route revision they were collected at.
   * @private
   */
  private fMethods: string[] | undefined;

  private fMethodsRevision = -1;

  /**
   * Static GET paths only one owner may register, such as the health probes,
   * with the test that tells the owner's handlers apart.
   * @private
   */
  private fReserved: Map<string, { owner: string; hint: string; owns: (handler: RouterTypes.RouterHandler) => boolean }> =
    new Map();

  /**
   * All routes registered in this router, in registration order.
   */
  public get routes(): readonly RouterTypes.Route[] {
    return this.fRoutes;
  }

  /**
   * Revision of the route table. Changes on every registration and on reset.
   */
  public get revision(): number {
    return this.fRevision;
  }

  /**
   * Registers a new route in the router
   *
   * @param {RouterTypes.Route} route - The route configuration to add
   * @throws {Error} If router is not initialized
   */
  public addRoute(route: RouterTypes.Route): void {
    if (!this.fRouterContext) {
      throw CoreErrors.ROUTER_NOT_INITIALIZED();
    }

    const method = route.method.toUpperCase();

    assertParamsInPath(route);

    if (this.fReserved.size > 0 && (method === 'GET' || method === 'HEAD')) {
      const reserved = this.fReserved.get(normalizePath(route.path));

      if (reserved && !reserved.owns(route.handler)) {
        const handler = `${route.handler.controller ?? 'Controller'}.${route.handler.propertyName}`;

        throw CoreErrors.ROUTE_COLLISION({ method, path: route.path, handler, owner: reserved.owner, hint: reserved.hint });
      }
    }

    // Resolved once at registration time so nothing on the request path has to
    // build a span name or look the route template back up. `@Get` registers
    // GET and HEAD through two separate `prepareHandler` calls, so this never
    // overwrites another method's values.
    route.handler.path = route.path;
    route.handler.spanName = `${method} ${route.path}`;

    addRoute(this.fRouterContext, method, route.path, route.handler);
    this.fRoutes.push(route);
    this.fRevision++;

    if (!isStaticPath(route.path)) {
      addRoute(this.fDynamicContext, method, route.path, route.handler);
    }

    if (isStaticPath(route.path)) {
      let byPath = this.fStaticRoutes.get(method);

      if (!byPath) {
        byPath = new Map();
        this.fStaticRoutes.set(method, byPath);
      }

      // The matched object is immutable for static routes (no params), so a
      // single instance can be shared by every request hitting this route.
      byPath.set(normalizePath(route.path), { data: route.handler });
    }
  }

  /**
   * Reserves a static path for GET and HEAD: registering a route there fails
   * unless `owns` accepts its handler. Without it the router would keep the
   * later of two registrations and make the other unreachable without a word.
   * Cleared by {@link Router.initialize}.
   *
   * @param {string} path - The path
   * @param {object} reservation - Who holds the path
   * @param {string} reservation.owner - What holds it, for the error message
   * @param {string} reservation.hint - How to resolve a collision, for the error message
   * @param {(handler: RouterTypes.RouterHandler) => boolean} reservation.owns - Whether a handler belongs to the owner
   * @returns {void}
   * @throws {Error} When a route of another owner is already registered there
   */
  public reserve(
    path: string,
    { owner, hint, owns }: { owner: string; hint: string; owns: (handler: RouterTypes.RouterHandler) => boolean },
  ): void {
    const key = normalizePath(path);
    const taken = this.fRoutes.find(
      (route) =>
        ['GET', 'HEAD'].includes(route.method.toUpperCase()) && normalizePath(route.path) === key && !owns(route.handler),
    );

    if (taken) {
      throw CoreErrors.ROUTE_COLLISION({ method: taken.method, path: taken.path, owner, hint });
    }

    this.fReserved.set(key, { owner, hint, owns });
  }

  /**
   * Initializes the router and triggers `RouterBeforeInitHook`.
   *
   * The router is usable as soon as this returns; the promise settles once the
   * hook listeners have finished, and rejects when one of them fails.
   * `RouterAfterInitHook` fires from {@link Router.notifyInitialized}, once the
   * routes are registered.
   *
   * @returns {Promise<void>} Resolves once the before-init listeners have run
   */
  public initialize(): Promise<void> {
    // listeners run up to their first await before the router is reset
    const before = Promise.resolve(this.gHooksService.trigger(RouterBeforeInitHook));

    this.fRouterContext = createRouter<RouterTypes.RouterHandler>();
    this.fDynamicContext = createRouter<RouterTypes.RouterHandler>();
    this.fRoutes = [];
    this.fStaticRoutes.clear();
    this.fReserved.clear();
    this.fRevision++;

    return before.then(() => undefined);
  }

  /**
   * Triggers `RouterAfterInitHook`. Called once the container is initialized,
   * so listeners see every route the controllers registered.
   *
   * @returns {Promise<void>} Resolves once the listeners have run
   * @throws {Error} When a listener fails
   */
  public async notifyInitialized(): Promise<void> {
    await this.gHooksService.trigger(RouterAfterInitHook);
  }

  /**
   * Resolves a route based on the HTTP method and path
   *
   * @param {RouterTypes.RouteFind} route - The route to resolve
   * @returns {RouterTypes.RouteMatched<RouterTypes.RouterHandler> | undefined} The matched route or undefined if no match found
   */
  public resolve(route: RouterTypes.RouteFind): RouterTypes.RouteMatched<RouterTypes.RouterHandler> | undefined {
    let pathname = route.path;
    if (/^https?:\/\//i.test(pathname)) {
      try {
        pathname = new URL(pathname).pathname;
      } catch {
        // keep pathname as-is (e.g. malformed absolute URL)
      }
    }

    return findRoute(this.fRouterContext, route.method.toUpperCase(), pathname);
  }

  /**
   * Lists the methods the path is routed for, so a request with another
   * method can be answered with 405 and an `Allow` header.
   *
   * @param {string} pathname - The request path
   * @returns {string[]} The methods, empty when the path is not routed at all
   */
  public allowedMethods(pathname: string): string[] {
    // The methods in use only change with the route table, and a miss asks for
    // them every time: walking every route per unmatched request made a 404
    // cost more the larger the application was.
    if (this.fMethods === undefined || this.fMethodsRevision !== this.fRevision) {
      this.fMethods = [...new Set(this.fRoutes.map((route) => route.method.toUpperCase()))].toSorted();
      this.fMethodsRevision = this.fRevision;
    }

    return this.fMethods.filter((method) => this.match(method, pathname) !== undefined);
  }

  /**
   * Resolves a route from an already normalized method and pathname.
   *
   * This is the variant used on the request hot path: it skips the absolute-URL
   * normalization and the `toUpperCase()` of {@link Router.resolve} because the
   * server hands over a method that is already uppercase and a bare pathname.
   *
   * @param {string} method - Uppercase HTTP method.
   * @param {string} pathname - Request pathname, without query string.
   * @returns {RouterTypes.RouteMatched<RouterTypes.RouterHandler> | undefined} The matched route or undefined if no match found
   */
  public match(method: string, pathname: string): RouterTypes.RouteMatched<RouterTypes.RouterHandler> | undefined {
    const byPath = this.fStaticRoutes.get(method);

    if (byPath !== undefined) {
      const staticRoute = byPath.get(pathname);

      if (staticRoute !== undefined) {
        return staticRoute;
      }

      // rou3 ignores at most one trailing slash, so `/users` and `/users/`
      // resolve while `/users//` does not. Since static routes no longer reach
      // rou3, that tolerance has to live here or `/users/` would stop
      // resolving.
      //
      // The root's own key already ends in a slash, so it accepts none: `//`
      // would strip to `/`, and rou3 does not resolve it either.
      const end = pathname.length - 1;

      if (end > 0 && pathname.codePointAt(end) === 47 /* / */ && pathname.codePointAt(end - 1) !== 47) {
        const baseRoute = byPath.get(pathname.slice(0, end));

        if (baseRoute !== undefined) {
          return baseRoute;
        }
      }
    }

    const matcher = this.compiledMatcher();

    return matcher === null ? findRoute(this.fDynamicContext, method, pathname) : matcher(method, pathname);
  }

  /**
   * Returns the compiled matcher, building it when the route table has changed.
   *
   * Compilation goes through `new Function`, which a runtime with a strict
   * content security policy - a Cloudflare Worker, for one - refuses. That is
   * not an error: the trie walk is the fallback, and the refusal is remembered
   * so the attempt is made once rather than per request.
   *
   * @returns The compiled matcher, or null when this runtime cannot compile one.
   * @private
   */
  private compiledMatcher():
    | ((method: string, path: string) => RouterTypes.RouteMatched<RouterTypes.RouterHandler> | undefined)
    | null {
    if (this.fCompilerUnavailable) {
      return null;
    }

    if (this.fCompiledMatcher !== undefined && this.fCompiledRevision === this.fRevision) {
      return this.fCompiledMatcher;
    }

    this.fCompiledRevision = this.fRevision;

    try {
      this.fCompiledMatcher = compileRouter(this.fDynamicContext);
    } catch {
      this.fCompilerUnavailable = true;
      this.fCompiledMatcher = undefined;

      return null;
    }

    return this.fCompiledMatcher;
  }
}

/**
 * Tells whether a route path is plain text: no parameter (`:id`), wildcard
 * (`*`), expression (`(\d+)`), group (`{/page}?`) or escaped character. In
 * all of those the text of the path is not the text of a request.
 *
 * @param {string} path - The registered route path.
 * @returns {boolean} True when the path can be matched by exact comparison.
 */
function isStaticPath(path: string): boolean {
  return !/[:*({\\]/.test(path);
}

/**
 * Throws when a handler reads a `@Param` the route path does not declare, so a
 * typo fails at boot instead of resolving to `undefined` on every request.
 *
 * Named parameters are `:name` and `**:name`. An unnamed `*` or expression
 * such as `(\d+)` is exposed as `0`, `1`, ... and an unnamed `**` additionally
 * as `_`.
 *
 * @param {RouterTypes.Route} route - The route being registered
 * @returns {void}
 * @throws {Error} When a `@Param` name is not a parameter of the path
 */
function assertParamsInPath(route: RouterTypes.Route): void {
  const args = route.handler?.args;

  if (!args?.some((arg) => arg.type === 'param')) {
    return;
  }

  // an escaped character is text, not syntax
  const path = route.path.replaceAll(/\\./g, '');
  const names = new Set([...path.matchAll(/:(\w+)/g)].map((match) => match[1]));
  // a wildcard without a name, or an expression that does not belong to one
  const unnamed = /\*(?!\*?:)|(?<!:\w+)\(/.test(path);

  for (const arg of args) {
    const name = arg.type === 'param' ? arg.data?.name : undefined;

    if (name === undefined || names.has(name) || (unnamed && /^(\d+|_)$/.test(name))) {
      continue;
    }

    const handler = `${route.handler.controller ?? 'Controller'}.${route.handler.propertyName}`;

    throw CoreErrors.PARAM_NOT_IN_PATH({ name, handler, path: route.path });
  }
}

/**
 * Normalizes a path so that registration and lookup agree.
 *
 * This mirrors what rou3 does when it splits a path into segments: a leading
 * slash is implied and an empty trailing segment is dropped, which makes
 * `/users` and `/users/` the same route.
 *
 * @param {string} path - The path to normalize.
 * @returns {string} The path with a leading slash and without a trailing one.
 */
function normalizePath(path: string): string {
  const withLeading = path.startsWith('/') ? path : `/${path}`;
  return withLeading.length > 1 && withLeading.endsWith('/') ? withLeading.slice(0, -1) : withLeading;
}
