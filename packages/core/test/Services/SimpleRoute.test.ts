import { BaseDecorator, createDecorator } from '@vercube/di';
import { beforeAll, describe, expect, it } from 'vitest';
import { Body, Controller, createApp, Get, Param, Post, QueryParam, Response as Res, SetHeader } from '../../src';
import { initializeMetadata, initializeMetadataMethod } from '../../src/Utils/Utils';
import type { App } from '../../src';
import type { MetadataTypes } from '../../src/Types/MetadataTypes';

/**
 * Minimal `custom` argument decorator: its resolver stamps a header on the
 * intermediate response and returns a value for the handler.
 */
class StampDecorator extends BaseDecorator<undefined, MetadataTypes.Metadata> {
  public override created(): void {
    initializeMetadata(this.prototype);
    const method = initializeMetadataMethod(this.prototype, this.propertyName);

    method.args.push({
      idx: this.propertyIndex,
      type: 'custom',
      resolver: async (event) => {
        event.response.headers.set('x-stamp', 'stamped');
        return 'stamped';
      },
    });
  }
}

/**
 * Creates the `custom` argument decorator used by the tests below.
 *
 * @returns {Function} The decorator function.
 */
function Stamp(): Function {
  return createDecorator(StampDecorator, undefined);
}

@Controller('/simple')
class SimpleController {
  @Post('/two-bodies')
  public twoBodies(@Body() first: any, @Body() second: any): unknown {
    return { first, second };
  }

  @Post('/custom')
  public custom(@Stamp() stamp: string): unknown {
    return { stamp };
  }

  @Post('/one-body')
  public oneBody(@Body() payload: any): unknown {
    return payload;
  }

  @Get('/sync/:id')
  public sync(@Param('id') id: string, @QueryParam({ name: 'name' }) name: string | null): unknown {
    return { id, name };
  }

  @Post('/response')
  public response(@Res() response: Response): unknown {
    response.headers.set('x-from-handler', 'yes');
    return { ok: true };
  }
}

const circular: Record<string, unknown> = {};
circular.self = circular;

/** Results that have no JSON form, by the name of what they are. */
const UNSERIALIZABLE: Record<string, () => unknown> = {
  bigint: () => ({ total: 1n }),
  circular: () => circular,
  generator: async function* () {
    yield 1;
  },
};

@Controller('/unserializable')
class UnserializableController {
  @Get('/sync/:kind')
  public sync(@Param('kind') kind: string): unknown {
    return UNSERIALIZABLE[kind]();
  }

  @Get('/async/:kind')
  public async async(@Param('kind') kind: string): Promise<unknown> {
    return UNSERIALIZABLE[kind]();
  }

  @Get('/bare')
  public async bare(): Promise<unknown> {
    return UNSERIALIZABLE.bigint();
  }

  @Get('/actions/sync')
  @SetHeader('x-a', 'b')
  public actionsSync(): unknown {
    return UNSERIALIZABLE.bigint();
  }

  @Get('/actions/async')
  @SetHeader('x-a', 'b')
  public async actionsAsync(): Promise<unknown> {
    return UNSERIALIZABLE.bigint();
  }
}

describe('Routes without middlewares', () => {
  let app: App;

  beforeAll(async () => {
    // The evlog middleware is a global middleware, so it has to be off for the
    // routes under test to take the no-middleware fast path at all.
    app = await createApp({
      cfg: { requestLogging: false, requestContext: false },
      setup: (instance) => {
        instance.container.bind(SimpleController);
        instance.container.bind(UnserializableController);
      },
    });
  });

  it('should hand a result that cannot be serialized to the error handler', async () => {
    const get = (path: string): Promise<Response> => app.fetch(new Request(`http://localhost/unserializable${path}`));

    for (const kind of Object.keys(UNSERIALIZABLE)) {
      const sync = await get(`/sync/${kind}`);
      const settled = await get(`/async/${kind}`);

      expect(sync.status).toBe(500);
      expect(settled.status).toBe(500);
      expect(await settled.json()).toEqual(await sync.json());
    }

    expect((await get('/bare')).status).toBe(500);

    // the headers of the actions reach such an error as they reach a thrown one
    for (const path of ['/actions/sync', '/actions/async']) {
      const response = await get(path);

      expect(response.status).toBe(500);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.headers.get('x-a')).toBe('b');
    }
  });

  it('should read a single @Body() without cloning the request', async () => {
    // One reader and no raw request means nothing else can consume the body, so
    // the handler is served without materializing a clone.
    const response = await app.fetch(
      new globalThis.Request('http://localhost/simple/one-body', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hello: 'world' }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ hello: 'world' });
  });

  it('should let two @Body() arguments read the body', async () => {
    const response = await app.fetch(
      new globalThis.Request('http://localhost/simple/two-bodies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'John' }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ first: { name: 'John' }, second: { name: 'John' } });
  });

  it('should apply a response mutation made by a custom resolver', async () => {
    const response = await app.fetch(new globalThis.Request('http://localhost/simple/custom', { method: 'POST' }));

    expect(response.status).toBe(200);
    expect(response.headers.get('x-stamp')).toBe('stamped');
    await expect(response.json()).resolves.toEqual({ stamp: 'stamped' });
  });

  it('should serve synchronous arguments without allocating a promise', async () => {
    // The shape most routes actually have: a path parameter and a query
    // parameter, no middlewares, nothing asynchronous.
    const response = await app.fetch(new globalThis.Request('http://localhost/simple/sync/42?name=bun'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ id: '42', name: 'bun' });
  });

  it('should decode route parameters the same way as query parameters', async () => {
    const response = await app.fetch(
      new globalThis.Request('http://localhost/simple/sync/promotion%2F%C5%81%C3%B3d%C5%BA?name=%C5%81%C3%B3d%C5%BA'),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ id: 'promotion/Łódź', name: 'Łódź' });
  });

  it('should resolve a missing query parameter to undefined', async () => {
    const response = await app.fetch(new globalThis.Request('http://localhost/simple/sync/42'));

    expect(response.status).toBe(200);
    // `name` is undefined, so JSON.stringify drops it
    await expect(response.json()).resolves.toEqual({ id: '42' });
  });

  it('should apply a response mutation made through @Response()', async () => {
    const response = await app.fetch(new globalThis.Request('http://localhost/simple/response', { method: 'POST' }));

    expect(response.status).toBe(200);
    expect(response.headers.get('x-from-handler')).toBe('yes');
  });
});
