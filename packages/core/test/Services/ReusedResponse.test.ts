import { connect, createServer } from 'node:net';
import { BaseDecorator, createDecorator } from '@vercube/di';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BaseMiddleware,
  Compression,
  Controller,
  createApp,
  ErrorHandlerProvider,
  FastResponse,
  Get,
  GlobalMiddlewareRegistry,
  initializeMetadata,
  initializeMetadataMethod,
  Middleware,
  Post,
  SetHeader,
  setCookie,
  setMetadataAction,
} from '../../src';
import type { App, ConfigTypes } from '../../src';
import type { AddressInfo } from 'node:net';

/** Signs the user of the request in, the way a session middleware does. */
class SessionMiddleware extends BaseMiddleware {
  public override onRequest(request: Request, response: Response): void {
    setCookie(response, 'sid', request.headers.get('x-user') ?? 'nobody');
    response.headers.set('x-user', request.headers.get('x-user') ?? 'nobody');
  }
}

/** Every response the tests send more than once. */
const shared = {
  native: new Response(null, { status: 204 }),
  fast: new FastResponse(null, { status: 204 }),
  early: new Response(null, { status: 202 }),
  late: new Response(null, { status: 202 }),
  action: new FastResponse(null, { status: 202 }),
  nativeAction: new Response(null, { status: 202, statusText: 'Taken' }),
  error: new Response(null, { status: 418 }),
  typed: new Response(null, { headers: { 'content-type': 'text/plain' } }),
};

/** Signs the user in once the handler ran, after the actions of the route. */
class LateSessionMiddleware extends BaseMiddleware {
  public override onResponse(request: Request, response: Response): void {
    setCookie(response, 'sid', request.headers.get('x-user') ?? 'nobody');
    response.headers.set('x-user', request.headers.get('x-user') ?? 'nobody');
  }
}

class EarlyMiddleware extends BaseMiddleware {
  public override onRequest(): Response {
    return shared.early;
  }
}

class LateMiddleware extends BaseMiddleware {
  public override onResponse(): Response {
    return shared.late;
  }
}

/** Answers with what the handler returned. */
class PassOnMiddleware extends BaseMiddleware {
  public override onResponse(_request: Request, _response: Response, payload: unknown): Response {
    return payload as Response;
  }
}

/** An action of the application that answers with a response it keeps. */
class SharedAction extends BaseDecorator<{ name: 'action' | 'nativeAction' }> {
  public override created(): void {
    initializeMetadata(this.prototype);
    const method = initializeMetadataMethod(this.prototype, this.propertyName);

    setMetadataAction(method, { key: this.options, handler: () => shared[this.options.name] });
  }
}

class SharedErrorHandler extends ErrorHandlerProvider {
  public handleError(): Response {
    return shared.error;
  }
}

@Controller('/reused')
class ReusedController {
  @Get('/native')
  @Middleware(SessionMiddleware)
  public native(): Response {
    return shared.native;
  }

  @Get('/fast')
  @Middleware(SessionMiddleware)
  public fast(): Response {
    return shared.fast;
  }

  @Get('/async')
  @Middleware(SessionMiddleware)
  public async async(): Promise<Response> {
    return shared.native;
  }

  @Get('/early')
  @Middleware(SessionMiddleware, { priority: 1 })
  @Middleware(EarlyMiddleware, { priority: 2 })
  public early(): string {
    return 'never sent';
  }

  @Get('/late')
  @Middleware(SessionMiddleware)
  @Middleware(LateMiddleware)
  public late(): string {
    return 'never sent';
  }

  @Get('/action')
  @Middleware(LateSessionMiddleware)
  @createDecorator(SharedAction, { name: 'action' })
  public action(): void {}

  @Get('/native-action')
  @Middleware(LateSessionMiddleware)
  @createDecorator(SharedAction, { name: 'nativeAction' })
  public nativeAction(): void {}

  @Get('/error')
  @Middleware(SessionMiddleware)
  public error(): never {
    throw new Error('handled');
  }

  @Get('/stamped')
  @SetHeader('X-Route', 'stamped')
  public stamped(): Response {
    return shared.native;
  }

  @Get('/plain')
  public plain(): Response {
    return shared.native;
  }

  @Get('/typed')
  public typed(): Response {
    return shared.typed;
  }

  @Get('/typed-off')
  @Compression(false)
  public typedOff(): Response {
    return shared.typed;
  }

  @Get('/text')
  @Middleware(SessionMiddleware)
  public text(): Response {
    return new FastResponse('hello', { status: 201, headers: { 'content-type': 'text/plain', 'set-cookie': 'own=1' } });
  }

  @Get('/untyped')
  public untyped(): Response {
    return new FastResponse('vercube '.repeat(400));
  }

  @Get('/passed-on')
  @Middleware(SessionMiddleware)
  @Middleware(PassOnMiddleware)
  public passedOn(): Response {
    return new FastResponse('hello', { status: 201, headers: { 'content-type': 'text/plain' } });
  }

  @Get('/redirect')
  @Middleware(SessionMiddleware)
  public redirect(): Response {
    return Response.redirect('https://example.com/elsewhere', 303);
  }

  @Get('/stream')
  @Middleware(SessionMiddleware)
  public stream(): Response {
    const chunks = ['a', 'b', 'c'];
    const body = new ReadableStream({
      pull(controller): void {
        const chunk = chunks.shift();

        if (chunk === undefined) {
          controller.close();
        } else {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
      },
    });

    return new Response(body, { status: 206, statusText: 'Some', headers: { 'content-type': 'text/plain' } });
  }

  @Post('/routed')
  public routed(): string {
    return 'routed';
  }
}

async function start(config: ConfigTypes.Config = {}, setup?: (app: App) => void): Promise<App> {
  const app = await createApp({
    cfg: { logLevel: 'error', ...config },
    setup: (created) => {
      created.container.bind(ReusedController);
      setup?.(created);
    },
  });

  return app;
}

/** What the shared responses carry themselves; nothing a request adds may stay on them. */
function headersOf(): Record<string, [string, string][]> {
  return Object.fromEntries(Object.entries(shared).map(([name, response]) => [name, [...response.headers]]));
}

const pristine = headersOf();

function get(app: App, path: string, headers: Record<string, string> = {}): Promise<Response> {
  return Promise.resolve(app.fetch(new Request(`http://localhost${path}`, { headers })));
}

/** A port nothing listens on. */
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;

      server.close(() => resolve(port));
    });
  });
}

/** The whole answer to a request, as it comes over the socket. */
function send(port: number, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () =>
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`),
    );
    let answer = '';

    socket.on('data', (chunk) => (answer += chunk.toString()));
    socket.on('end', () => resolve(answer));
    socket.on('error', reject);
  });
}

describe('a response an application sends more than once', () => {
  describe('with a session middleware', () => {
    let app: App;

    beforeAll(async () => {
      app = await start({}, (created) => created.container.bind(ErrorHandlerProvider, SharedErrorHandler));
    });

    afterAll(() => app.close());

    it.each([
      ['a native response', '/reused/native', 204],
      ['a FastResponse', '/reused/fast', 204],
      ['a response of an async handler', '/reused/async', 204],
      ['a response of onRequest', '/reused/early', 202],
      ['a response of onResponse', '/reused/late', 202],
      ['a FastResponse of an action', '/reused/action', 202],
      ['a native response of an action', '/reused/native-action', 202],
      ['a response of the error handler', '/reused/error', 418],
    ])('gives every user their own cookie on %s', async (_name, path, status) => {
      for (const user of ['alice', 'bob', 'carol']) {
        const response = await get(app, path, { 'x-user': user });

        expect(response.status).toBe(status);
        expect(response.headers.getSetCookie()).toEqual([expect.stringMatching(new RegExp(`^sid=${user}(;|$)`))]);
        expect(response.headers.get('x-user')).toBe(user);
      }

      expect(headersOf()).toEqual(pristine);
    });

    it('keeps what one route sets away from another', async () => {
      expect((await get(app, '/reused/stamped')).headers.get('x-route')).toBe('stamped');
      expect((await get(app, '/reused/plain')).headers.has('x-route')).toBe(false);
      expect(headersOf()).toEqual(pristine);
    });

    it('sets Allow on a copy of what the error handler returned', async () => {
      const wrong = await get(app, '/reused/routed');

      expect(wrong.status).toBe(418);
      expect(wrong.headers.get('allow')).toContain('POST');
      expect((await get(app, '/nowhere')).headers.has('allow')).toBe(false);
      expect(headersOf()).toEqual(pristine);
    });
  });

  it('keeps the cookies of requests that run at the same time apart', async () => {
    const app = await start();
    const users = Array.from({ length: 20 }, (_, index) => `user${index}`);
    const answers = await Promise.all(users.map((user) => get(app, '/reused/async', { 'x-user': user })));

    expect(answers.map((answer) => answer.headers.get('x-user'))).toEqual(users);
    await app.close();
  });

  it('answers every allowed origin with its own name', async () => {
    const app = await start({ cors: { origin: ['https://a.example.com', 'https://b.example.com'], credentials: true } });

    for (const origin of ['https://a.example.com', 'https://b.example.com', 'https://a.example.com']) {
      const response = await get(app, '/reused/plain', { origin });

      expect(response.headers.get('access-control-allow-origin')).toBe(origin);
    }

    const stranger = await get(app, '/reused/plain', { origin: 'https://c.example.com' });

    expect(stranger.headers.has('access-control-allow-origin')).toBe(false);
    expect(headersOf()).toEqual(pristine);
    await app.close();
  });

  it('does not keep the security headers of an earlier request', async () => {
    const app = await start({ securityHeaders: true });
    const secure = await get(app, '/reused/plain', { 'x-forwarded-proto': 'https' });
    const plain = await get(app, '/reused/plain');

    expect(secure.headers.has('strict-transport-security')).toBe(true);
    expect(plain.headers.has('strict-transport-security')).toBe(false);
    expect(plain.headers.get('x-content-type-options')).toBe('nosniff');
    expect(headersOf()).toEqual(pristine);
    await app.close();
  });

  it('does not keep the Vary of compression', async () => {
    const app = await start({ compression: true });

    expect((await get(app, '/reused/typed', { 'accept-encoding': 'gzip' })).headers.get('vary')).toBe('Accept-Encoding');
    expect((await get(app, '/reused/typed')).headers.get('vary')).toBe('Accept-Encoding');
    expect((await get(app, '/reused/typed-off')).headers.has('vary')).toBe(false);
    expect(headersOf()).toEqual(pristine);
    await app.close();
  });

  it('compresses a text a handler returned without a type, and says how long it is otherwise', async () => {
    const port = await freePort();
    const app = await start({ compression: true, server: { host: '127.0.0.1', port } });

    await app.listen();

    const compressed = await get(app, '/reused/untyped', { 'accept-encoding': 'gzip' });
    const plain = (await send(port, '/reused/untyped')).toLowerCase();

    expect(compressed.headers.get('content-encoding')).toBe('gzip');
    expect(plain).toContain('\r\ncontent-length: 3200\r\n');
    expect(plain).toContain('\r\nvary: accept-encoding\r\n');
    await app.close();
  });

  it('sends the rest of a response unchanged', async () => {
    const app = await start({ cors: true, securityHeaders: true });
    const redirect = await get(app, '/reused/redirect', { 'x-user': 'alice' });

    expect(redirect.status).toBe(303);
    expect(redirect.headers.get('location')).toBe('https://example.com/elsewhere');
    expect(redirect.headers.get('x-user')).toBe('alice');

    const stream = await get(app, '/reused/stream', { 'x-user': 'alice' });

    expect([stream.status, stream.statusText, stream.headers.get('content-type')]).toEqual([206, 'Some', 'text/plain']);
    expect(stream.headers.get('x-user')).toBe('alice');
    expect(await stream.text()).toBe('abc');

    const text = await get(app, '/reused/text', { 'x-user': 'alice' });

    expect(text.status).toBe(201);
    expect(text.headers.getSetCookie()).toEqual(['own=1', expect.stringMatching(/^sid=alice/)]);
    expect(await text.text()).toBe('hello');
    await app.close();
  });

  it.each([
    ['without settings', {}],
    ['with CORS and the security headers', { cors: true, securityHeaders: true }],
  ])('says how long a text is that a handler returned, %s', async (_name, config) => {
    const port = await freePort();
    const app = await start({ ...config, server: { host: '127.0.0.1', port } });

    await app.listen();

    for (const path of ['/reused/text', '/reused/passed-on']) {
      const answer = await send(port, path);

      expect(answer).toMatch(/^HTTP\/1\.1 201 /);
      expect(answer.toLowerCase()).toContain('\r\ncontent-length: 5\r\n');
      expect(answer).toMatch(/hello$/);
    }

    await app.close();
  });

  it('keeps the cookies of a global middleware apart with everything turned on', async () => {
    const app = await start(
      { compression: true, cors: { origin: ['https://a.example.com'] }, securityHeaders: true },
      (created) => created.container.get(GlobalMiddlewareRegistry).registerGlobalMiddleware(SessionMiddleware),
    );

    for (const user of ['alice', 'bob']) {
      const response = await get(app, '/reused/typed', {
        'x-user': user,
        origin: 'https://a.example.com',
        'accept-encoding': 'gzip',
      });

      expect(response.headers.getSetCookie()).toEqual([expect.stringMatching(new RegExp(`^sid=${user}(;|$)`))]);
    }

    expect(headersOf()).toEqual(pristine);
    await app.close();
  });
});
