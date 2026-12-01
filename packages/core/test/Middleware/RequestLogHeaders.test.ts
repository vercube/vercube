import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { EvlogMiddleware, EVLOG_FINISH_KEY } from '../../src/Middleware/EvlogMiddleware';
import { RequestContext } from '../../src/Services/Router/RequestContext';
import { createTestApp } from '../Utils/App.mock';

type Finish = (options: { status: number }) => Promise<unknown>;

/**
 * The request log with the real evlog underneath: what an enricher and a drain
 * get as `headers`, which the middleware only works out when one of them looks.
 */
describe('headers of the request log', () => {
  const request = (): Request =>
    new Request('http://localhost/orders', {
      headers: {
        'user-agent': 'vitest',
        accept: 'application/json',
        authorization: 'Bearer secret',
        cookie: 'session=secret',
        'x-request-id': 'req-1',
      },
    });

  /** Runs one request through the middleware and finishes its event. */
  const log = async (options: Record<string, unknown>, incoming: Request = request()): Promise<void> => {
    const app = await createTestApp();
    const middleware = app.container.resolve(EvlogMiddleware);
    const context = app.container.get(RequestContext);

    await context.run(async () => {
      middleware.onRequest(incoming, new Response(), { middlewareArgs: options as never });

      await context.get<Finish>(EVLOG_FINISH_KEY)!({ status: 200 });
    });
  };

  it('gives a drain the headers of the request without the sensitive ones, after the response', async () => {
    let seen: Record<string, string> | undefined;
    let keys: string[] = [];

    await log({
      drain: (context: { headers: Record<string, string> }) => {
        seen = { ...context.headers };
        keys = Object.keys(context.headers);
      },
    });

    expect(seen).toEqual({ 'user-agent': 'vitest', accept: 'application/json', 'x-request-id': 'req-1' });
    expect(keys.toSorted()).toEqual(['accept', 'user-agent', 'x-request-id']);
  });

  it('gives an enricher the same headers by name', async () => {
    const read: Record<string, unknown> = {};

    await log({
      enrich: (context: { headers: Record<string, string> }) => {
        read.agent = context.headers['user-agent'];
        read.authorization = context.headers.authorization;
        read.hasAccept = 'accept' in context.headers;
        read.hasCookie = 'cookie' in context.headers;
        read.json = JSON.stringify(context.headers);
      },
    });

    expect(read).toEqual({
      agent: 'vitest',
      authorization: undefined,
      hasAccept: true,
      hasCookie: false,
      json: JSON.stringify({ accept: 'application/json', 'user-agent': 'vitest', 'x-request-id': 'req-1' }),
    });
  });

  it('lets an enricher change the headers a drain sees', async () => {
    let seen: Record<string, string> | undefined;

    await log({
      enrich: (context: { headers: Record<string, string> }) => {
        context.headers['x-tenant'] = 'acme';
        delete context.headers.accept;
      },
      drain: (context: { headers: Record<string, string> }) => {
        seen = structuredClone({ ...context.headers });
      },
    });

    expect(seen).toEqual({ 'user-agent': 'vitest', 'x-request-id': 'req-1', 'x-tenant': 'acme' });
  });

  it('prints the headers, although printing does not read them', async () => {
    let printed = '';

    await log({
      drain: (context: { headers: Record<string, string> }) => {
        printed = inspect(context.headers);
      },
    });

    expect(printed).toContain("'user-agent': 'vitest'");
    expect(printed).not.toContain('secret');
  });

  it('can be frozen before it was read', async () => {
    let frozen: Record<string, string> | undefined;

    await log({
      drain: (context: { headers: Record<string, string> }) => {
        frozen = Object.freeze(context.headers);
      },
    });

    expect(Object.isFrozen(frozen)).toBe(true);
    expect({ ...frozen }).toEqual({ 'user-agent': 'vitest', accept: 'application/json', 'x-request-id': 'req-1' });
  });

  it('tries again when extracting the headers failed', async () => {
    const incoming = request();
    const read: unknown[] = [];

    vi.spyOn(incoming.headers, 'forEach').mockImplementationOnce(() => {
      throw new Error('unreadable');
    });

    await log(
      {
        drain: (context: { headers: Record<string, string> }) => {
          try {
            read.push(context.headers.accept);
          } catch (error) {
            read.push((error as Error).message);
          }

          read.push(context.headers.accept);
        },
      },
      incoming,
    );

    expect(read).toEqual(['unreadable', 'application/json']);
  });

  it('does not walk the headers of a request nobody asks about', async () => {
    const incoming = request();
    const walked = vi.spyOn(incoming.headers, 'forEach');

    await log({}, incoming);

    expect(walked).not.toHaveBeenCalled();
  });

  it('walks them once, however often they are read', async () => {
    const incoming = request();
    const walked = vi.spyOn(incoming.headers, 'forEach');

    await log(
      {
        enrich: (context: { headers: Record<string, string> }) => void context.headers.accept,
        drain: (context: { headers: Record<string, string> }) => void Object.entries(context.headers),
      },
      incoming,
    );

    expect(walked).toHaveBeenCalledTimes(1);
  });
});
