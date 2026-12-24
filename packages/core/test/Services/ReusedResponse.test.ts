import { connect, createServer } from 'node:net';
import { BaseDecorator, createDecorator } from '@vercube/di';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BaseMiddleware,
  Controller,
  createApp,
  ErrorHandlerProvider,
  FastResponse,
  Get,
  GlobalMiddlewareRegistry,
  initializeMetadata,
  initializeMetadataMethod,
  Middleware,
  SetHeader,
  setMetadataAction,
} from '../../src';
import type { App, ConfigTypes } from '../../src';
import type { AddressInfo } from 'node:net';

/** Signs the user of the request in, the way a session middleware does. */
function signIn(request: Request, response: Response): void {
  const user = request.headers.get('x-user') ?? 'nobody';

  response.headers.append('set-cookie', `sid=${user}; HttpOnly`);
  response.headers.set('x-user', user);
}

class SessionMiddleware extends BaseMiddleware {
  public override onRequest(request: Request, response: Response): void {
    signIn(request, response);
  }
}

/** Signs the user in once the handler ran, after the actions of the route. */
class LateSessionMiddleware extends BaseMiddleware {
  public override onResponse(request: Request, response: Response): void {
    signIn(request, response);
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
};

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

  @Get('/text')
  @Middleware(SessionMiddleware)
  public text(): Response {
    return new FastResponse('hello', { status: 201, headers: { 'content-type': 'text/plain', 'set-cookie': 'own=1' } });
  }

  @Get('/redirect')
  @Middleware(SessionMiddleware)
  public redirect(): Response {
    return Response.redirect('https://example.com/elsewhere', 303);
  }

  @Get('/upgrade')
  @Middleware(SessionMiddleware)
  public upgrade(): Response {
    const response = new Response(null);

    // the constructor refuses a 101, the runtimes that have one build it themselves
    Object.defineProperty(response, 'status', { value: 101 });
    Object.defineProperty(response, 'webSocket', { value: 'socket' });

    return response;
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
}

async function start(config: ConfigTypes.Config = {}, setup?: (app: App) => void): Promise<App> {
  return createApp({
    cfg: { logLevel: 'error', ...config },
    setup: (created) => {
      created.container.bind(ReusedController);
      setup?.(created);
    },
  });
}

/** What the shared responses carry themselves; nothing a request adds may stay on them. */
function headersOf(): Record<string, [string, string][]> {
  return Object.fromEntries(Object.entries(shared).map(([name, response]) => [name, [...response.headers]]));
}

const pristine = headersOf();

function get(app: App, path: string, user: string = 'nobody'): Promise<Response> {
  return app.fetch(new Request(`http://localhost${path}`, { headers: { 'x-user': user } }));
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
function send(port: number, path: string, user: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () =>
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nX-User: ${user}\r\nConnection: close\r\n\r\n`),
    );
    let answer = '';

    socket.on('data', (chunk) => (answer += chunk.toString()));
    socket.on('end', () => resolve(answer));
    socket.on('error', reject);
  });
}

describe('a response an application sends more than once', () => {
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
      const response = await get(app, path, user);

      expect(response.status).toBe(status);
      expect(response.headers.getSetCookie()).toEqual([`sid=${user}; HttpOnly`]);
      expect(response.headers.get('x-user')).toBe(user);
    }

    expect(headersOf()).toEqual(pristine);
  });

  it('keeps what one route sets away from another', async () => {
    expect((await get(app, '/reused/stamped')).headers.get('x-route')).toBe('stamped');
    expect((await get(app, '/reused/plain')).headers.has('x-route')).toBe(false);
    expect(headersOf()).toEqual(pristine);
  });

  it('keeps the cookies of requests that run at the same time apart', async () => {
    const users = Array.from({ length: 20 }, (_, index) => `user${index}`);
    const answers = await Promise.all(users.map((user) => get(app, '/reused/async', user)));

    expect(answers.map((answer) => answer.headers.getSetCookie())).toEqual(users.map((user) => [`sid=${user}; HttpOnly`]));
  });

  it('keeps the cookies of a global middleware apart, on a path without a route too', async () => {
    const global = await start({}, (created) => {
      created.container.bind(ErrorHandlerProvider, SharedErrorHandler);
      created.container.get(GlobalMiddlewareRegistry).registerGlobalMiddleware(SessionMiddleware);
    });

    for (const path of ['/reused/plain', '/nowhere']) {
      for (const user of ['alice', 'bob']) {
        expect((await get(global, path, user)).headers.getSetCookie()).toEqual([`sid=${user}; HttpOnly`]);
      }
    }

    expect(headersOf()).toEqual(pristine);
    await global.close();
  });

  it('sends the rest of a response unchanged', async () => {
    const redirect = await get(app, '/reused/redirect', 'alice');

    expect(redirect.status).toBe(303);
    expect(redirect.headers.get('location')).toBe('https://example.com/elsewhere');
    expect(redirect.headers.get('x-user')).toBe('alice');

    const stream = await get(app, '/reused/stream', 'alice');

    expect([stream.status, stream.statusText, stream.headers.get('content-type')]).toEqual([206, 'Some', 'text/plain']);
    expect(stream.headers.get('x-user')).toBe('alice');
    expect(await stream.text()).toBe('abc');

    const text = await get(app, '/reused/text', 'alice');

    expect(text.status).toBe(201);
    expect(text.headers.getSetCookie()).toEqual(['own=1', 'sid=alice; HttpOnly']);
    expect(await text.text()).toBe('hello');
  });

  it('never copies a 101, which holds a socket', async () => {
    const response = await get(app, '/reused/upgrade', 'alice');

    expect((response as Response & { webSocket?: string }).webSocket).toBe('socket');
    expect(response.headers.getSetCookie()).toEqual(['sid=alice; HttpOnly']);
  });

  it('sends it over a socket, and says how long a text is', async () => {
    const port = await freePort();
    const server = await start({ server: { host: '127.0.0.1', port } });

    await server.listen();

    for (const user of ['alice', 'bob', 'carol']) {
      for (const path of ['/reused/native', '/reused/fast']) {
        const answer = await send(port, path, user);

        expect(answer).toMatch(/^HTTP\/1\.1 204 /);
        expect(answer.match(/sid=\w+/g)).toEqual([`sid=${user}`]);
      }

      const text = await send(port, '/reused/text', user);

      expect(text).toMatch(/^HTTP\/1\.1 201 /);
      expect(text.toLowerCase()).toContain('\r\ncontent-length: 5\r\n');
      expect(text).toMatch(/hello$/);
    }

    await server.close();
  });
});
