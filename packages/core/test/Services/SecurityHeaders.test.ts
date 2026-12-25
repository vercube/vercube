import { describe, expect, it } from 'vitest';
import { Controller, createApp, Get, SecurityHeaders, SetHeader, UnauthorizedError, type App, type ConfigTypes } from '../../src';
import { skipGlobalMiddlewares } from '../../src/Utils/Utils';

const DEFAULTS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
};

const HSTS = 'max-age=15552000; includeSubDomains';

@Controller('/api')
class ApiController {
  @Get('/items')
  public items(): unknown {
    return { ok: true };
  }

  @Get('/later')
  public async later(): Promise<unknown> {
    return { ok: true };
  }

  @Get('/fails')
  public fails(): unknown {
    throw new UnauthorizedError('nope');
  }

  @Get('/own')
  @SetHeader('x-frame-options', 'SAMEORIGIN')
  public own(): Response {
    return new Response('own', { headers: { 'referrer-policy': 'origin' } });
  }

  @Get('/redirect')
  public redirect(): Response {
    return Response.redirect('https://example.com/elsewhere', 302);
  }

  @Get('/off')
  @SecurityHeaders(false)
  public off(): unknown {
    return { ok: true };
  }

  @Get('/widget')
  @SecurityHeaders({ frameOptions: false, contentSecurityPolicy: { 'frame-ancestors': ['https://*.example.com'] } })
  public widget(): unknown {
    return { ok: true };
  }
}

@Controller('/strict')
@SecurityHeaders()
class StrictController {
  @Get('/on')
  public on(): unknown {
    return { ok: true };
  }

  @Get('/off')
  @SecurityHeaders(false)
  public off(): unknown {
    return { ok: true };
  }
}

@Controller('/internal')
class InternalController {
  @Get('/state')
  public state(): unknown {
    return { ok: true };
  }
}

skipGlobalMiddlewares(InternalController.prototype);

function build(securityHeaders: ConfigTypes.Config['securityHeaders'], extra: Partial<ConfigTypes.Config> = {}): Promise<App> {
  return createApp({
    cfg: { requestLogging: false, logLevel: 'error', securityHeaders, server: { static: { dirs: [] } }, ...extra },
    configFile: false,
    setup: (app) => {
      app.container.bind(ApiController);
      app.container.bind(StrictController);
      app.container.bind(InternalController);
    },
  });
}

/** An application with one route, `GET /route`, that declares `@SecurityHeaders()` with the options. */
function buildRoute(
  securityHeaders: ConfigTypes.Config['securityHeaders'],
  options: ConfigTypes.SecurityHeadersOptions | false,
  handler: () => unknown = () => ({ ok: true }),
  extra: Partial<ConfigTypes.Config> = {},
): Promise<App> {
  @Controller('/route')
  class RouteController {
    @Get('/')
    @SecurityHeaders(options)
    public get(): unknown {
      return handler();
    }
  }

  return createApp({
    cfg: { requestLogging: false, logLevel: 'silent' as never, securityHeaders, server: { static: { dirs: [] } }, ...extra },
    configFile: false,
    setup: (app) => app.container.bind(RouteController),
  });
}

/** A header of the answer to `GET /route` over HTTPS. */
async function routeHeader(app: App, name: string): Promise<string | null> {
  return (await call(app, '/route', {}, 'https://localhost')).headers.get(name);
}

/**
 * The response of a WebSocket upgrade as Deno and Cloudflare hand it over:
 * status 101 and headers that cannot be written to. `new Response()` refuses
 * the status on Node.
 */
function upgradeResponse(): Response {
  const response = Response.redirect('https://example.com/', 302);

  Object.defineProperty(response, 'status', { value: 101 });

  return response;
}

function call(app: App, path: string, init: RequestInit = {}, base = 'http://localhost'): Promise<Response> {
  return app.fetch(new Request(`${base}${path}`, init));
}

function picked(response: Response): Record<string, string | null> {
  return Object.fromEntries(Object.keys(DEFAULTS).map((name) => [name, response.headers.get(name)]));
}

const NONE = Object.fromEntries(Object.keys(DEFAULTS).map((name) => [name, null]));

describe('Security headers', () => {
  it('should add nothing while `securityHeaders` is not set', async () => {
    const app = await build(undefined);

    expect(picked(await call(app, '/api/items'))).toEqual(NONE);
  });

  describe('defaults', () => {
    it('should add the headers to the response of a handler', async () => {
      const app = await build(true);
      const response = await call(app, '/api/items');

      expect(response.status).toBe(200);
      expect(picked(response)).toEqual(DEFAULTS);
      expect(response.headers.get('content-security-policy')).toBeNull();
      expect(await response.json()).toEqual({ ok: true });
    });

    it('should cover an asynchronous handler, an error, a 404, a 405 and an OPTIONS request', async () => {
      const app = await build(true);

      expect(picked(await call(app, '/api/later'))).toEqual(DEFAULTS);

      const failed = await call(app, '/api/fails');

      expect(failed.status).toBe(401);
      expect(picked(failed)).toEqual(DEFAULTS);

      const missing = await call(app, '/nowhere');

      expect(missing.status).toBe(404);
      expect(picked(missing)).toEqual(DEFAULTS);

      const refused = await call(app, '/api/items', { method: 'DELETE' });

      expect(refused.status).toBe(405);
      expect(picked(refused)).toEqual(DEFAULTS);

      expect(picked(await call(app, '/api/items', { method: 'OPTIONS' }))).toEqual(DEFAULTS);
    });

    it('should keep a header the handler or an action set', async () => {
      const app = await build(true);
      const response = await call(app, '/api/own');

      expect(picked(response)).toEqual({ ...DEFAULTS, 'x-frame-options': 'SAMEORIGIN', 'referrer-policy': 'origin' });
    });

    it('should cover a response whose headers cannot be written to', async () => {
      const app = await build(true);
      const response = await call(app, '/api/redirect');

      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('https://example.com/elsewhere');
      expect(picked(response)).toEqual(DEFAULTS);
    });

    it('should hand a WebSocket upgrade over untouched', async () => {
      const upgrade = upgradeResponse();
      const app = await buildRoute(true, {}, () => upgrade, { cors: { origin: 'https://app.example.com' } });

      expect(await call(app, '/route')).toBe(upgrade);
    });

    it('should work together with CORS and compression', async () => {
      const app = await build(true, { cors: true, compression: true });
      const response = await call(app, '/api/items', {
        headers: { origin: 'https://app.example.com', 'accept-encoding': 'gzip' },
      });

      expect(picked(response)).toEqual(DEFAULTS);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');

      const preflight = await call(app, '/api/items', {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example.com', 'access-control-request-method': 'GET' },
      });

      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
      expect(picked(preflight)).toEqual(DEFAULTS);
    });
  });

  describe('Strict-Transport-Security', () => {
    it('should be sent over HTTPS only', async () => {
      const app = await build(true);

      expect((await call(app, '/api/items')).headers.get('strict-transport-security')).toBeNull();
      expect((await call(app, '/api/items', {}, 'https://localhost')).headers.get('strict-transport-security')).toBe(HSTS);
    });

    it('should take the word of the proxy in front of the application', async () => {
      const app = await build(true);
      const forwarded = (value: string): Promise<Response> =>
        call(app, '/api/items', { headers: { 'x-forwarded-proto': value } });

      expect((await forwarded('https')).headers.get('strict-transport-security')).toBe(HSTS);
      expect((await forwarded('HTTPS, http')).headers.get('strict-transport-security')).toBe(HSTS);
      expect((await forwarded('http')).headers.get('strict-transport-security')).toBeNull();
      expect((await forwarded('http, https')).headers.get('strict-transport-security')).toBeNull();
    });

    it('should follow its options', async () => {
      const app = await build({ strictTransportSecurity: { maxAge: 31_536_000.9, includeSubDomains: false, preload: true } });
      const response = await call(app, '/api/items', {}, 'https://localhost');

      expect(response.headers.get('strict-transport-security')).toBe('max-age=31536000; preload');
    });

    it('should be left out when it is off', async () => {
      const app = await build({ strictTransportSecurity: false });

      expect((await call(app, '/api/items', {}, 'https://localhost')).headers.get('strict-transport-security')).toBeNull();
    });
  });

  describe('options', () => {
    it('should change single headers and leave out those set to false', async () => {
      const app = await build({
        contentTypeOptions: false,
        frameOptions: 'SAMEORIGIN',
        referrerPolicy: 'strict-origin-when-cross-origin',
        crossOriginResourcePolicy: false,
      });

      expect(picked(await call(app, '/api/items'))).toEqual({
        'x-content-type-options': null,
        'x-frame-options': 'SAMEORIGIN',
        'referrer-policy': 'strict-origin-when-cross-origin',
        'cross-origin-resource-policy': null,
      });
    });

    it('should send a Content-Security-Policy written as text', async () => {
      const app = await build({ contentSecurityPolicy: "default-src 'none'; frame-ancestors 'none'" });

      expect((await call(app, '/api/items')).headers.get('content-security-policy')).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
    });

    it('should build a Content-Security-Policy from its directives', async () => {
      const app = await build({
        contentSecurityPolicy: {
          'default-src': ["'self'"],
          'img-src': ["'self'", 'data:', 'https://cdn.example.com'],
          'frame-ancestors': "'none'",
          'upgrade-insecure-requests': true,
          'script-src': false,
          'style-src': undefined,
        },
      });

      expect((await call(app, '/api/items')).headers.get('content-security-policy')).toBe(
        "default-src 'self'; img-src 'self' data: https://cdn.example.com; frame-ancestors 'none'; upgrade-insecure-requests",
      );
    });

    it('should send no Content-Security-Policy for one without directives', async () => {
      const app = await build({ contentSecurityPolicy: { 'script-src': false } });

      expect((await call(app, '/api/items')).headers.get('content-security-policy')).toBeNull();
    });

    it('should take the directives of a Content-Security-Policy in camel case', async () => {
      const app = await build({ contentSecurityPolicy: { defaultSrc: "'self'", 'img-src': '*', upgradeInsecureRequests: true } });

      expect((await call(app, '/api/items')).headers.get('content-security-policy')).toBe(
        "default-src 'self'; img-src *; upgrade-insecure-requests",
      );
    });

    it('should refuse an empty Content-Security-Policy, which an unset variable leaves behind', async () => {
      await expect(build({ contentSecurityPolicy: '' })).rejects.toThrow(
        '`securityHeaders` in the configuration gives content-security-policy a value that cannot be sent: ""',
      );
    });

    it('should refuse a value a header cannot carry when the application starts', async () => {
      await expect(build({ contentSecurityPolicy: "default-src 'self';\nscript-src 'none'" })).rejects.toMatchObject({
        code: 'VERCUBE_CORE_SECURITY_HEADER_INVALID',
      });
      await expect(build({ referrerPolicy: '' as never })).rejects.toThrow(
        '`securityHeaders` in the configuration gives referrer-policy a value that cannot be sent: ""',
      );
      await expect(build({ strictTransportSecurity: { maxAge: -1 } })).rejects.toThrow(
        'gives Strict-Transport-Security a value that cannot be sent: "max-age=-1"',
      );
    });
  });

  describe('@SecurityHeaders()', () => {
    it('should opt a route out', async () => {
      const app = await build(true);

      expect(picked(await call(app, '/api/off'))).toEqual(NONE);
      expect((await call(app, '/api/off', {}, 'https://localhost')).headers.get('strict-transport-security')).toBeNull();
    });

    it('should lay the options of a route over those of the application', async () => {
      const app = await build({ referrerPolicy: 'origin' });
      const response = await call(app, '/api/widget');

      expect(picked(response)).toEqual({ ...DEFAULTS, 'x-frame-options': null, 'referrer-policy': 'origin' });
      expect(response.headers.get('content-security-policy')).toBe('frame-ancestors https://*.example.com');
    });

    it('should turn the headers on for a controller of an application that has them off', async () => {
      const app = await build(undefined);

      expect(picked(await call(app, '/strict/on'))).toEqual(DEFAULTS);
      expect(picked(await call(app, '/strict/off'))).toEqual(NONE);
      expect(picked(await call(app, '/api/items'))).toEqual(NONE);
    });

    it('should keep the fields of `strictTransportSecurity` a route does not name', async () => {
      const app = await buildRoute(
        { strictTransportSecurity: { includeSubDomains: false } },
        { strictTransportSecurity: { maxAge: 3600 } },
      );

      expect(await routeHeader(app, 'strict-transport-security')).toBe('max-age=3600');
    });

    it('should keep the directives a route does not name, and drop those it sets to false', async () => {
      const app = await buildRoute(
        { contentSecurityPolicy: { 'default-src': "'none'", 'img-src': "'self'", 'frame-ancestors': "'none'" } },
        { contentSecurityPolicy: { frameAncestors: 'https://example.com', 'img-src': false } },
      );

      expect(await routeHeader(app, 'content-security-policy')).toBe("default-src 'none'; frame-ancestors https://example.com");
    });

    it('should replace a policy written as text whole', async () => {
      const app = await buildRoute(
        { contentSecurityPolicy: "default-src 'none'" },
        { contentSecurityPolicy: { 'frame-ancestors': "'self'" } },
      );

      expect(await routeHeader(app, 'content-security-policy')).toBe("frame-ancestors 'self'");
    });

    it('should take an undefined option from the application', async () => {
      const app = await buildRoute(
        { contentSecurityPolicy: "default-src 'none'", strictTransportSecurity: { maxAge: 60 } },
        { contentSecurityPolicy: undefined, strictTransportSecurity: { maxAge: undefined, includeSubDomains: false } },
      );

      expect(await routeHeader(app, 'content-security-policy')).toBe("default-src 'none'");
      expect(await routeHeader(app, 'strict-transport-security')).toBe('max-age=60');
    });

    it('should send Strict-Transport-Security for a route alone only when the route names it', async () => {
      const silent = await buildRoute(undefined, { crossOriginResourcePolicy: 'cross-origin' });

      expect(await routeHeader(silent, 'cross-origin-resource-policy')).toBe('cross-origin');
      expect(await routeHeader(silent, 'strict-transport-security')).toBeNull();

      const asked = await buildRoute(undefined, { strictTransportSecurity: { maxAge: 60 } });

      expect(await routeHeader(asked, 'strict-transport-security')).toBe('max-age=60; includeSubDomains');
      expect(await routeHeader(await buildRoute(true, {}), 'strict-transport-security')).toBe(HSTS);
    });

    it('should refuse the options of a route when the route is registered, and name it', async () => {
      @Controller('/broken')
      class BrokenController {
        @Get('/')
        @SecurityHeaders({ contentSecurityPolicy: 'a\nb' })
        public get(): unknown {
          return {};
        }
      }

      await expect(
        createApp({
          cfg: { requestLogging: false, logLevel: 'silent' as never },
          configFile: false,
          setup: (target) => target.container.bind(BrokenController),
        }),
      ).rejects.toThrow('`@SecurityHeaders()` on BrokenController.get gives content-security-policy a value that cannot be sent');
    });
  });

  describe('infrastructure controllers', () => {
    it('should not follow the `securityHeaders` setting', async () => {
      const app = await build(true);

      expect(picked(await call(app, '/internal/state'))).toEqual(NONE);
    });
  });
});
