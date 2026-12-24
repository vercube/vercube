import { createServer } from 'node:http';
import { Logger } from '@vercube/logger';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BaseMiddleware,
  Controller,
  Cors,
  createApp,
  Get,
  GlobalMiddlewareRegistry,
  Options,
  Post,
  UnauthorizedError,
  type App,
  type ConfigTypes,
} from '../../src';
import { skipGlobalMiddlewares } from '../../src/Utils/Utils';
import type { AddressInfo } from 'node:net';

const APP = 'https://app.example.com';
const OTHER = 'https://other.example.com';

const upstream = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/plain' });
  response.end('proxied');
});

const calls = { handler: 0, middleware: 0 };

class CountingMiddleware extends BaseMiddleware {
  public override onRequest(): void {
    calls.middleware++;
  }
}

class RejectingMiddleware extends BaseMiddleware {
  public override onRequest(): void {
    calls.middleware++;

    throw new UnauthorizedError('no credentials');
  }
}

@Controller('/api')
class ApiController {
  @Get('/items')
  public items(): unknown {
    calls.handler++;

    return { ok: true };
  }

  @Post('/items')
  public async create(): Promise<unknown> {
    return { created: true };
  }

  @Get('/fails')
  public fails(): unknown {
    throw new UnauthorizedError('nope');
  }

  @Get('/own')
  public own(): Response {
    return new Response('own', { headers: { 'access-control-allow-origin': 'https://handler.example.com' } });
  }

  @Get('/vary')
  public vary(): Response {
    return new Response('vary', { headers: { vary: 'Accept-Language' } });
  }

  @Get('/redirect')
  public redirect(): Response {
    return Response.redirect('https://example.com/elsewhere', 302);
  }

  @Get('/proxied')
  public proxied(): Promise<Response> {
    return globalThis.fetch(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`);
  }

  @Get('/off')
  @Cors(false)
  public off(): unknown {
    return { ok: true };
  }

  @Get('/partner')
  @Cors({ origin: OTHER, exposedHeaders: ['x-partner'] })
  public partner(): unknown {
    return { ok: true };
  }

  @Options('/explicit')
  public explicit(): Response {
    return new Response(null, { status: 204, headers: { 'x-explicit': 'yes' } });
  }
}

@Controller('/public')
@Cors()
class PublicController {
  @Get('/open')
  public open(): unknown {
    return { ok: true };
  }

  @Get('/closed')
  @Cors(false)
  public closed(): unknown {
    return { ok: true };
  }

  @Get('/named')
  @Cors({ origin: [APP] })
  public named(): unknown {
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

@Controller('/internal-open')
@Cors()
class InternalOpenController {
  @Get('/state')
  public state(): unknown {
    return { ok: true };
  }
}

skipGlobalMiddlewares(InternalOpenController.prototype);

function build(
  cors: ConfigTypes.Config['cors'],
  middleware?: typeof BaseMiddleware,
  extra: Partial<ConfigTypes.Config> = {},
): Promise<App> {
  return createApp({
    cfg: { requestLogging: false, logLevel: 'error', cors, server: { static: { dirs: [] } }, ...extra },
    configFile: false,
    setup: (app) => {
      app.container.bind(ApiController);
      app.container.bind(PublicController);
      app.container.bind(InternalController);
      app.container.bind(InternalOpenController);

      if (middleware) {
        app.container.get(GlobalMiddlewareRegistry).registerGlobalMiddleware(middleware);
      }
    },
  });
}

function call(app: App, path: string, origin: string | null = APP, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);

  if (origin !== null) {
    headers.set('origin', origin);
  }

  return app.fetch(new Request(`http://localhost${path}`, { ...init, headers }));
}

function preflight(app: App, path: string, origin: string = APP, method: string = 'POST', asked?: string): Promise<Response> {
  return call(app, path, origin, {
    method: 'OPTIONS',
    headers: {
      'access-control-request-method': method,
      ...(asked === undefined ? {} : { 'access-control-request-headers': asked }),
    },
  });
}

describe('CORS', () => {
  beforeAll(async () => {
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  });

  afterAll(() => {
    upstream.close();
  });

  describe('off', () => {
    it('should add nothing while `cors` is not set', async () => {
      const app = await build(undefined);
      const response = await call(app, '/api/items');

      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(response.headers.get('vary')).toBeNull();
    });

    it('should leave a preflight to the global middlewares', async () => {
      calls.middleware = 0;

      const app = await build(false, CountingMiddleware);
      const response = await preflight(app, '/api/items');

      expect(response.status).toBe(204);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(calls.middleware).toBe(1);
    });
  });

  describe('every origin', () => {
    let app: App;

    beforeAll(async () => {
      app = await build(true);
    });

    it('should allow every origin without naming one', async () => {
      const response = await call(app, '/api/items');

      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-allow-credentials')).toBeNull();
      expect(response.headers.get('vary')).toBeNull();
      expect(await response.json()).toEqual({ ok: true });
    });

    it('should say so to a request without an origin too, as a cache may answer a browser with it', async () => {
      const response = await call(app, '/api/items', null);

      expect(response.headers.get('access-control-allow-origin')).toBe('*');
    });

    it('should cover an asynchronous handler', async () => {
      const response = await call(app, '/api/items', APP, { method: 'POST' });

      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(await response.json()).toEqual({ created: true });
    });

    it('should cover an error response', async () => {
      const response = await call(app, '/api/fails');

      expect(response.status).toBe(401);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
    });

    it('should cover a path no route answers', async () => {
      const response = await call(app, '/nowhere');

      expect(response.status).toBe(404);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
    });

    it('should cover a method the path does not answer', async () => {
      const response = await call(app, '/api/fails', APP, { method: 'DELETE' });

      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('GET, HEAD');
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
    });

    it('should keep what the handler set itself', async () => {
      const response = await call(app, '/api/own');

      expect(response.headers.get('access-control-allow-origin')).toBe('https://handler.example.com');
    });

    it('should cover a response whose headers cannot be written to', async () => {
      const redirect = await call(app, '/api/redirect');

      expect(redirect.status).toBe(302);
      expect(redirect.headers.get('location')).toBe('https://example.com/elsewhere');
      expect(redirect.headers.get('access-control-allow-origin')).toBe('*');

      const proxied = await call(app, '/api/proxied');

      expect(proxied.headers.get('access-control-allow-origin')).toBe('*');
      expect(await proxied.text()).toBe('proxied');
    });
  });

  describe('named origins', () => {
    let app: App;

    beforeAll(async () => {
      app = await build({
        origin: [APP, /^https:\/\/.+\.preview\.example\.com$/g],
        credentials: true,
        exposedHeaders: ['x-request-id', 'x-total'],
      });
    });

    it('should name the origin of the request and vary on it', async () => {
      const response = await call(app, '/api/items');

      expect(response.headers.get('access-control-allow-origin')).toBe(APP);
      expect(response.headers.get('access-control-allow-credentials')).toBe('true');
      expect(response.headers.get('access-control-expose-headers')).toBe('x-request-id, x-total');
      expect(response.headers.get('vary')).toBe('Origin');
    });

    it('should match a pattern on every request, global flag or not', async () => {
      for (let index = 0; index < 3; index++) {
        const response = await call(app, '/api/items', 'https://pr-12.preview.example.com');

        expect(response.headers.get('access-control-allow-origin')).toBe('https://pr-12.preview.example.com');
      }
    });

    it('should answer an origin that is not allowed without the headers, and still run the handler', async () => {
      calls.handler = 0;

      const response = await call(app, '/api/items', OTHER);

      expect(response.status).toBe(200);
      expect(calls.handler).toBe(1);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(response.headers.get('access-control-allow-credentials')).toBeNull();
      expect(response.headers.get('access-control-expose-headers')).toBeNull();
      expect(response.headers.get('vary')).toBe('Origin');
    });

    it('should vary on the origin of a request that has none', async () => {
      const response = await call(app, '/api/items', null);

      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(response.headers.get('vary')).toBe('Origin');
    });

    it('should add to what the response already varies on', async () => {
      const response = await call(app, '/api/vary');

      expect(response.headers.get('vary')).toBe('Accept-Language, Origin');
    });

    it('should not match an origin that only starts like an allowed one', async () => {
      const response = await call(app, '/api/items', `${APP}.evil.test`);

      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    });
  });

  describe('a function', () => {
    it('should ask it with the origin and the request', async () => {
      const seen: string[] = [];
      const app = await build({
        origin: (origin, request) => {
          seen.push(`${origin} ${new URL(request.url).pathname}`);

          return origin === APP;
        },
        credentials: true,
      });

      expect((await call(app, '/api/items')).headers.get('access-control-allow-origin')).toBe(APP);
      expect((await call(app, '/api/items', OTHER)).headers.get('access-control-allow-origin')).toBeNull();
      expect(seen).toEqual([`${APP} /api/items`, `${OTHER} /api/items`]);
    });

    it('should not allow the origin when the function throws, and keep the answer', async () => {
      const failures: unknown[][] = [];
      const app = await build({
        origin: (origin) => new URL(origin).hostname.endsWith('.example.com'),
        credentials: true,
      });

      vi.spyOn(app.container.get(Logger), 'error').mockImplementation((...args: unknown[]) => void failures.push(args));

      // a sandboxed frame sends the text `null`, which is no URL
      for (const path of ['/api/items', '/nope']) {
        const response = await call(app, path, 'null');

        expect(response.status).toBe(path === '/nope' ? 404 : 200);
        expect(response.headers.has('access-control-allow-origin')).toBe(false);
        expect(response.headers.has('access-control-allow-credentials')).toBe(false);
        expect(response.headers.get('vary')).toBe('Origin');
      }

      const asked = await preflight(app, '/api/items', 'null');

      expect(asked.status).toBe(204);
      expect(asked.headers.has('access-control-allow-methods')).toBe(false);
      expect(failures).toHaveLength(3);
      expect(failures[0][1]).toBeInstanceOf(TypeError);

      expect((await call(app, '/api/items')).headers.get('access-control-allow-origin')).toBe(APP);
    });

    it('should not take a promise for a yes', async () => {
      const app = await build({ origin: (async () => false) as unknown as () => boolean, credentials: true });

      expect((await call(app, '/api/items')).headers.has('access-control-allow-origin')).toBe(false);
    });
  });

  describe('preflight', () => {
    it('should answer before any middleware and without calling the handler', async () => {
      calls.handler = 0;
      calls.middleware = 0;

      const app = await build({ origin: APP, credentials: true, maxAge: 600 }, RejectingMiddleware);
      const response = await preflight(app, '/api/items', APP, 'POST', 'content-type, authorization');

      expect(response.status).toBe(204);
      expect(response.headers.get('access-control-allow-origin')).toBe(APP);
      expect(response.headers.get('access-control-allow-credentials')).toBe('true');
      expect(response.headers.get('access-control-allow-methods')).toBe('GET, HEAD, PUT, PATCH, POST, DELETE');
      expect(response.headers.get('access-control-allow-headers')).toBe('content-type, authorization');
      expect(response.headers.get('access-control-max-age')).toBe('600');
      expect(response.headers.get('vary')).toBe('Origin, Access-Control-Request-Headers');
      expect(response.headers.get('content-type')).toBeNull();
      expect(await response.text()).toBe('');
      expect(calls).toEqual({ handler: 0, middleware: 0 });
    });

    it('should answer with the configured methods and headers', async () => {
      const app = await build({ methods: ['get', 'post'], allowedHeaders: ['content-type'] });
      const response = await preflight(app, '/api/items', APP, 'POST', 'content-type, x-other');

      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-allow-methods')).toBe('GET, POST');
      expect(response.headers.get('access-control-allow-headers')).toBe('content-type');
      expect(response.headers.get('access-control-max-age')).toBeNull();
      expect(response.headers.get('vary')).toBeNull();
    });

    it('should answer an origin that is not allowed without the headers', async () => {
      const app = await build({ origin: APP });
      const response = await preflight(app, '/api/items', OTHER);

      expect(response.status).toBe(204);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(response.headers.get('access-control-allow-methods')).toBeNull();
      expect(response.headers.get('vary')).toBe('Origin');
    });

    it('should answer for a path no route is registered for', async () => {
      const app = await build(true);
      const response = await preflight(app, '/nowhere');

      expect(response.status).toBe(204);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
    });

    it('should leave an OPTIONS request that is not a preflight to the global middlewares', async () => {
      calls.middleware = 0;

      const app = await build(true, CountingMiddleware);
      const response = await call(app, '/api/items', APP, { method: 'OPTIONS' });

      expect(response.status).toBe(204);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-allow-methods')).toBeNull();
      expect(calls.middleware).toBe(1);
    });

    it('should leave an OPTIONS route of the application to its handler', async () => {
      const app = await build(true);
      const response = await preflight(app, '/api/explicit');

      expect(response.status).toBe(204);
      expect(response.headers.get('x-explicit')).toBe('yes');
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-allow-methods')).toBeNull();
    });
  });

  describe('@Cors()', () => {
    it('should opt a route out, its preflight included', async () => {
      calls.middleware = 0;

      const app = await build(true, CountingMiddleware);

      expect((await call(app, '/api/off')).headers.get('access-control-allow-origin')).toBeNull();

      const response = await preflight(app, '/api/off', APP, 'GET');

      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(response.headers.get('access-control-allow-methods')).toBeNull();
      // the route itself counted once, its preflight went through the global middlewares
      expect(calls.middleware).toBe(2);
    });

    it('should lay the options of a route over those of the application', async () => {
      const app = await build({ origin: APP, credentials: true, maxAge: 60 });

      const allowed = await call(app, '/api/partner', OTHER);

      expect(allowed.headers.get('access-control-allow-origin')).toBe(OTHER);
      expect(allowed.headers.get('access-control-allow-credentials')).toBe('true');
      expect(allowed.headers.get('access-control-expose-headers')).toBe('x-partner');

      expect((await call(app, '/api/partner', APP)).headers.get('access-control-allow-origin')).toBeNull();

      const asked = await preflight(app, '/api/partner', OTHER, 'GET');

      expect(asked.headers.get('access-control-allow-origin')).toBe(OTHER);
      expect(asked.headers.get('access-control-max-age')).toBe('60');
    });

    it('should turn CORS on for a controller of an application that has it off', async () => {
      const app = await build(undefined);

      expect((await call(app, '/public/open')).headers.get('access-control-allow-origin')).toBe('*');
      expect((await preflight(app, '/public/open', APP, 'GET')).headers.get('access-control-allow-origin')).toBe('*');
      expect((await call(app, '/api/items')).headers.get('access-control-allow-origin')).toBeNull();
      expect((await preflight(app, '/api/items')).headers.get('access-control-allow-origin')).toBeNull();
    });

    it('should let a method replace what its controller declares', async () => {
      const app = await build(undefined);

      expect((await call(app, '/public/closed')).headers.get('access-control-allow-origin')).toBeNull();
      expect((await call(app, '/public/named', APP)).headers.get('access-control-allow-origin')).toBe(APP);
      expect((await call(app, '/public/named', OTHER)).headers.get('access-control-allow-origin')).toBeNull();
    });
  });

  describe('infrastructure controllers', () => {
    it('should not follow the `cors` setting unless they declare it', async () => {
      const app = await build(true);

      expect((await call(app, '/internal/state')).headers.get('access-control-allow-origin')).toBeNull();
      expect((await preflight(app, '/internal/state', APP, 'GET')).headers.get('access-control-allow-origin')).toBeNull();
      expect((await call(app, '/internal-open/state')).headers.get('access-control-allow-origin')).toBe('*');
    });
  });

  describe('with compression', () => {
    it('should add the headers to a compressed response', async () => {
      const app = await build({ origin: APP }, undefined, { compression: true });
      const response = await call(app, '/api/items', APP, { headers: { 'accept-encoding': 'gzip' } });

      expect(response.headers.get('access-control-allow-origin')).toBe(APP);
      expect(response.headers.get('vary')).toContain('Origin');
    });
  });

  describe('options', () => {
    it('should refuse every origin together with credentials', async () => {
      await expect(build({ credentials: true })).rejects.toThrow(
        '`cors` in the configuration allows every origin together with credentials',
      );
      await expect(build({ origin: '*', credentials: true })).rejects.toMatchObject({
        code: 'VERCUBE_CORE_CORS_WILDCARD_WITH_CREDENTIALS',
      });
    });

    it.each(['https://app.example.com/', 'app.example.com', 'https://app.example.com/path', 'https://app.example.com:443'])(
      'should refuse an origin no browser sends (%s)',
      async (origin) => {
        await expect(build({ origin })).rejects.toMatchObject({ code: 'VERCUBE_CORE_CORS_ORIGIN_INVALID' });
        await expect(build({ origin: [APP, origin] })).rejects.toThrow(`has an origin that no browser sends: "${origin}"`);
      },
    );

    it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('should refuse a maxAge of %s', async (maxAge) => {
      await expect(build({ maxAge })).rejects.toMatchObject({ code: 'VERCUBE_CORE_CORS_MAX_AGE_INVALID' });
    });

    it('should accept an origin with a port and one on http', async () => {
      const app = await build({ origin: ['http://localhost:5173'] });
      const response = await call(app, '/api/items', 'http://localhost:5173');

      expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    });

    it('should refuse the options of a route when the route is registered, and name it', async () => {
      @Controller('/broken')
      class BrokenController {
        @Get('/')
        @Cors({ credentials: true })
        public get(): unknown {
          return {};
        }
      }

      const boot = (cors: ConfigTypes.Config['cors']): Promise<App> =>
        createApp({
          cfg: { requestLogging: false, logLevel: 'silent' as never, cors },
          configFile: false,
          setup: (target) => target.container.bind(BrokenController),
        });

      await expect(boot(undefined)).rejects.toThrow(
        '`@Cors()` on BrokenController.get allows every origin together with credentials',
      );

      // laid over an application that names its origins, the same options are fine
      const app = await boot({ origin: APP });
      const response = await call(app, '/broken');

      expect(response.headers.get('access-control-allow-origin')).toBe(APP);
      expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    });
  });
});
