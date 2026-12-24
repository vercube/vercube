import { createReadStream, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { BaseMiddleware, Controller, createApp, ErrorHandlerProvider, Get, GlobalMiddlewareRegistry } from '../../src';
import { isSharedError } from '../../src/Utils/Errors';
import type { App } from '../../src';

// only this one: with every function of the module spied on, a read stream never delivers on Node 24
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();

  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});

const order: string[] = [];

class CorsMiddleware extends BaseMiddleware {
  public override onRequest(_request: Request, response: Response): void {
    order.push('cors');
    response.headers.set('access-control-allow-origin', '*');
  }
}

class FirstMiddleware extends BaseMiddleware {
  public override onRequest(): void {
    order.push('first');
  }
}

class LateMiddleware extends BaseMiddleware {
  public override onRequest(_request: Request, response: Response): void {
    order.push('late');
    response.headers.set('x-late', 'yes');
  }
}

class GateMiddleware extends BaseMiddleware {
  public override onRequest(request: Request): Response | void {
    if (request.headers.has('x-block')) {
      return new Response('blocked', { status: 401 });
    }
  }

  public override onResponse(request: Request, response: Response): Response | void {
    response.headers.set('x-after', 'yes');

    if (request.headers.has('x-block-after')) {
      return new Response('blocked after', { status: 403 });
    }
  }
}

@Controller('/t')
class UnmatchedController {
  @Get('/ok')
  public ok() {
    return { ok: true };
  }
}

const dir = mkdtempSync(join(process.cwd(), '.vercube-static-'));
writeFileSync(join(dir, 'file.txt'), 'hello');

afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function boot(): Promise<App> {
  const app = await createApp({
    cfg: { requestLogging: false, server: { static: { dirs: [relative(process.cwd(), dir)], etag: true } } },
    setup: (app) => {
      const registry = app.container.get(GlobalMiddlewareRegistry);
      registry.registerGlobalMiddleware(CorsMiddleware, { priority: 10 });
      registry.registerGlobalMiddleware(FirstMiddleware, { priority: 1 });
      registry.registerGlobalMiddleware(GateMiddleware, { priority: 20 });
      app.container.bind(UnmatchedController);
    },
  });

  return app;
}

describe('requests no route handles', () => {
  it('should run global middlewares on a 404', async () => {
    const app = await boot();

    const response = await app.fetch(new Request('http://localhost/nope'));

    expect(response.status).toBe(404);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('should answer a wrong method with 405 and Allow', async () => {
    const app = await boot();

    const response = await app.fetch(new Request('http://localhost/t/ok', { method: 'DELETE' }));

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('should answer a preflight with 204, no body, no content type, middlewares by priority', async () => {
    const app = await boot();
    order.length = 0;

    const response = await app.fetch(new Request('http://localhost/t/ok', { method: 'OPTIONS' }));

    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect(response.headers.get('content-type')).toBeNull();
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(order).toEqual(['first', 'cors']);
  });

  it('should run a global middleware registered after the first preflight', async () => {
    const app = await boot();

    await app.fetch(new Request('http://localhost/t/ok', { method: 'OPTIONS' }));
    app.container.get(GlobalMiddlewareRegistry).registerGlobalMiddleware(LateMiddleware);

    const response = await app.fetch(new Request('http://localhost/t/ok', { method: 'OPTIONS' }));

    expect(response.headers.get('x-late')).toBe('yes');
  });

  it('should not open a file whose response a middleware replaces', async () => {
    const app = await boot();
    const url = `http://localhost/${basename(dir)}/file.txt`;
    const opened = vi.mocked(createReadStream);

    opened.mockClear();

    const replaced = await app.fetch(new Request(url, { headers: { 'x-block-after': 'yes' } }));

    expect(replaced.status).toBe(403);
    expect(await replaced.text()).toBe('blocked after');
    expect(opened).not.toHaveBeenCalled();

    // one that is read is opened, and closed when the client goes away half way
    const reader = (await app.fetch(new Request(url))).body!.getReader();

    expect((await reader.read()).done).toBe(false);
    expect(opened).toHaveBeenCalledTimes(1);

    await reader.cancel();
    expect(opened.mock.results[0].value.destroyed).toBe(true);
  });

  it('should not treat a miss as an error to log, with and without a directory to look in', async () => {
    const app = await boot();
    const handleError = vi.spyOn(app.container.get(ErrorHandlerProvider), 'handleError');

    expect((await app.fetch(new Request('http://localhost/nope'))).status).toBe(404);
    expect((await app.fetch(new Request('http://localhost/t/ok', { method: 'PUT' }))).status).toBe(405);
    expect((await app.fetch(new Request(`http://localhost/${basename(dir)}/nope.txt`))).status).toBe(404);

    // the log leaves these out by the instance, see `shareError()`
    expect(handleError.mock.calls.map(([error]) => isSharedError(error))).toEqual([true, true, true]);
  });

  it('should serve static files through global middlewares, with HEAD and 304', async () => {
    const app = await boot();

    const get = await app.fetch(new Request(`http://localhost/${basename(dir)}/file.txt`));
    expect(get.status).toBe(200);
    expect(await get.text()).toBe('hello');
    expect(get.headers.get('access-control-allow-origin')).toBe('*');

    const head = await app.fetch(new Request(`http://localhost/${basename(dir)}/file.txt`, { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('5');
    expect(await head.text()).toBe('');

    const etag = get.headers.get('etag')!;
    const cached = await app.fetch(
      new Request(`http://localhost/${basename(dir)}/file.txt`, { headers: { 'if-none-match': etag } }),
    );
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe('');

    const listed = await app.fetch(
      new Request(`http://localhost/${basename(dir)}/file.txt`, { headers: { 'if-none-match': `"other", ${etag.slice(2)}` } }),
    );
    expect(listed.status).toBe(304);

    const any = await app.fetch(new Request(`http://localhost/${basename(dir)}/file.txt`, { headers: { 'if-none-match': '*' } }));
    expect(any.status).toBe(304);

    const stale = await app.fetch(
      new Request(`http://localhost/${basename(dir)}/file.txt`, { headers: { 'if-none-match': '"other"' } }),
    );
    expect(stale.status).toBe(200);
    // read the body, so the file is not opened after the directory is gone
    expect(await stale.text()).toBe('hello');
  });

  it('should let a global middleware end an unmatched request or a preflight', async () => {
    const app = await boot();

    for (const method of ['GET', 'OPTIONS']) {
      const before = await app.fetch(new Request('http://localhost/nope', { method, headers: { 'x-block': '1' } }));
      expect(before.status).toBe(401);
      expect(before.headers.get('access-control-allow-origin')).toBe('*');

      const after = await app.fetch(new Request('http://localhost/nope', { method, headers: { 'x-block-after': '1' } }));
      expect(after.status).toBe(403);
      expect(after.headers.get('x-after')).toBe('yes');
    }
  });

  it('should run onResponse hooks on an unmatched request', async () => {
    const app = await boot();

    const response = await app.fetch(new Request('http://localhost/nope'));

    expect(response.headers.get('x-after')).toBe('yes');
  });
});
