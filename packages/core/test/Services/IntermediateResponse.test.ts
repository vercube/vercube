import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BaseMiddleware,
  Controller,
  createApp,
  Get,
  Middleware,
  Response as ResponseParam,
  setCookie,
  SetHeader,
  Status,
  Stream,
} from '../../src';
import type { App } from '../../src';

/** Answers with what it was handed as the handler result. */
class PassOnMiddleware extends BaseMiddleware {
  public override onResponse(_request: Request, _response: Response, payload: unknown): Response {
    return payload as Response;
  }
}

/** Answers with a response of its own around the body of the handler's one. */
class RewrapMiddleware extends BaseMiddleware {
  public override onResponse(_request: Request, _response: Response, payload: unknown): Response {
    const body = payload instanceof Response ? payload.body : (payload as ReadableStream);

    return new Response(body, { status: 202, headers: { 'x-wrapped': '1' } });
  }
}

/** Answers with a copy of the handler's response. */
class CloneResultMiddleware extends BaseMiddleware {
  public override onResponse(_request: Request, _response: Response, payload: unknown): Response {
    return (payload as Response).clone();
  }
}

/** Answers in place of the handler. */
class ReplaceMiddleware extends BaseMiddleware {
  public override onResponse(): Response {
    return new Response('replaced');
  }
}

let kept: Response;

/** Keeps the response, as a session does that is written once the handler ran. */
class KeepMiddleware extends BaseMiddleware {
  public override onRequest(_request: Request, response: Response): void {
    kept = response;
  }
}

/** Keeps the response after setting a header on it. */
class StampAndKeepMiddleware extends BaseMiddleware {
  public override onRequest(_request: Request, response: Response): void {
    response.headers.set('x-stamp', '1');
    kept = response;
  }
}

/** Picks the status after another middleware kept the response. */
class AcceptedMiddleware extends BaseMiddleware {
  public override onRequest(): ResponseInit {
    return { status: 202, headers: { 'x-accepted': '1' } };
  }
}

const copies: Response[] = [];
const bodies: unknown[] = [];

/** Reads the response the way a logging or caching middleware does. */
class ReadMiddleware extends BaseMiddleware {
  public override async onResponse(_request: Request, response: Response): Promise<void> {
    const copy = response.clone();

    copy.headers.set('x-copy', '1');
    copies.push(copy);
    bodies.push(await response.text(), (await response.arrayBuffer()).byteLength, (await response.blob()).size);
    bodies.push((await response.bytes()).byteLength);
    // there is nothing to parse yet, which is not the same as not being a response
    bodies.push(await response.json().catch((error: Error) => error.name));
    bodies.push(await response.formData().catch(() => 'refused'));
  }
}

let cancelled = 0;

@Controller('/intermediate')
class IntermediateController {
  @Get('/pass-on')
  @Middleware(PassOnMiddleware)
  public passOn(): Response {
    return new Response('from the handler');
  }

  @Get('/rewrap')
  @Middleware(RewrapMiddleware)
  public rewrap(): Response {
    return new Response('from the handler');
  }

  @Get('/rewrap-stream')
  @Middleware(RewrapMiddleware)
  @Stream()
  public async *rewrapStream(): AsyncGenerator<string> {
    yield 'a';
    yield 'b';
  }

  @Get('/clone-result')
  @Middleware(CloneResultMiddleware)
  public cloneResult(): Response {
    return new Response('from the handler');
  }

  @Get('/replace')
  @Middleware(ReplaceMiddleware)
  public replace(): ReadableStream {
    return new ReadableStream({
      cancel: () => {
        cancelled++;
      },
    });
  }

  @Get('/kept-header')
  @Middleware(KeepMiddleware)
  @SetHeader('x-action', '1')
  public keptHeader(): unknown {
    setCookie(kept, 'sid', '1');

    return { ok: true };
  }

  @Get('/kept-status')
  @Middleware(KeepMiddleware)
  @Status(201)
  public keptStatus(): unknown {
    setCookie(kept, 'sid', '1');

    return { ok: true };
  }

  @Get('/stamped')
  @Middleware(StampAndKeepMiddleware)
  @Status(201)
  public stamped(): unknown {
    setCookie(kept, 'sid', '1');

    return { ok: true };
  }

  @Get('/accepted')
  @Middleware(KeepMiddleware, { priority: 1 })
  @Middleware(AcceptedMiddleware, { priority: 2 })
  public accepted(): unknown {
    setCookie(kept, 'sid', '1');

    return { ok: true };
  }

  @Get('/param')
  @Status(201)
  public param(@ResponseParam() response: Response): unknown {
    setCookie(response, 'sid', '1');

    return { status: response.status };
  }

  @Get('/param-returned')
  @Status(201)
  public paramReturned(@ResponseParam() response: Response): Response {
    response.headers.set('x-own', '1');

    return response;
  }

  @Get('/param-init')
  @Status(201)
  public paramInit(@ResponseParam() response: Response): Response {
    response.headers.set('x-own', '1');

    return new Response('text', response);
  }

  @Get('/read')
  @Middleware(ReadMiddleware)
  @Status(201)
  public read(): unknown {
    return { ok: true };
  }
}

describe('the intermediate response of a request', () => {
  let app: App;

  const get = (path: string): Promise<Response> => app.fetch(new Request(`http://localhost/intermediate/${path}`));

  beforeAll(async () => {
    app = await createApp({
      configFile: false,
      cfg: { logLevel: 'error' },
      setup: (instance) => {
        instance.container.bind(IntermediateController);
      },
    });
  });

  afterAll(() => app.close());

  describe('an after-middleware that answers', () => {
    it('should send the body of the handler response it passes on', async () => {
      const response = await get('pass-on');

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('from the handler');
    });

    it('should send the body it wrapped in a response of its own', async () => {
      const response = await get('rewrap');

      expect(response.status).toBe(202);
      expect(response.headers.get('x-wrapped')).toBe('1');
      expect(await response.text()).toBe('from the handler');
    });

    it('should send the stream it wrapped in a response of its own', async () => {
      const response = await get('rewrap-stream');

      expect(response.headers.get('x-wrapped')).toBe('1');
      expect(await response.text()).toBe('ab');
    });

    it('should send a copy of the handler response', async () => {
      expect(await (await get('clone-result')).text()).toBe('from the handler');
    });

    it('should still release a stream it does not send', async () => {
      const response = await get('replace');

      expect(await response.text()).toBe('replaced');
      expect(cancelled).toBe(1);
    });
  });

  describe('written to after the actions ran', () => {
    it.each([
      ['kept-header', 200],
      ['kept-status', 201],
      ['stamped', 201],
      ['accepted', 202],
      ['param', 201],
    ])('should send the cookie set on it: %s', async (path, status) => {
      const response = await get(path);

      expect(response.status).toBe(status);
      expect(response.headers.getSetCookie()).toHaveLength(1);
      expect(response.headers.get('content-type')).toBe('application/json');
    });

    it('should keep the headers of the actions and of the middlewares', async () => {
      expect((await get('kept-header')).headers.get('x-action')).toBe('1');
      expect((await get('stamped')).headers.get('x-stamp')).toBe('1');
      expect((await get('accepted')).headers.get('x-accepted')).toBe('1');
    });

    it('should show a handler the status @Status() picked', async () => {
      expect(await (await get('param')).json()).toEqual({ status: 201 });
    });
  });

  it('should be sendable as the answer of the handler', async () => {
    const returned = await get('param-returned');

    expect(returned.status).toBe(201);
    expect(returned.headers.get('x-own')).toBe('1');
    expect(await returned.text()).toBe('');

    const init = await get('param-init');

    expect(init.status).toBe(201);
    expect(init.headers.get('x-own')).toBe('1');
    expect(await init.text()).toBe('text');
  });

  it('should answer to the methods of a response', async () => {
    const response = await get('read');

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.has('x-copy')).toBe(false);
    expect(copies[0].status).toBe(201);
    expect(copies[0].headers.get('content-type')).toBe('application/json');
    expect(bodies).toEqual(['', 0, 0, 0, 'SyntaxError', 'refused']);
  });
});
