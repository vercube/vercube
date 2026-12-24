import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants,
  gunzipSync,
  gzipSync,
  inflateSync,
  zstdDecompressSync,
} from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BadRequestError,
  BaseMiddleware,
  Compression,
  Controller,
  createApp,
  Get,
  Head,
  HttpServer,
  Middleware,
  SetHeader,
  Sse,
  Status,
  Stream,
  streamFile,
  type App,
  type ConfigTypes,
} from '../../src';
import { ResponseCompressor } from '../../src/Services/Compression/ResponseCompressor';
import { rememberBody } from '../../src/Utils/KnownBody';
import { own } from '../../src/Utils/OwnResponse';

const LARGE = 'vercube compresses this line. '.repeat(200);
const SMALL = 'tiny';

const state = { closed: 0, release: (): void => {} };

/** Decodes what has arrived of a compressed stream that has not ended yet. */
function decodePartial(encoding: string, body: Uint8Array): string {
  const buffer = Buffer.from(body);

  try {
    switch (encoding) {
      case 'br': {
        return brotliDecompressSync(buffer, { finishFlush: constants.BROTLI_OPERATION_FLUSH }).toString();
      }
      case 'gzip': {
        return gunzipSync(buffer, { finishFlush: constants.Z_SYNC_FLUSH }).toString();
      }
      case 'deflate': {
        return inflateSync(buffer, { finishFlush: constants.Z_SYNC_FLUSH }).toString();
      }
      default: {
        return zstdDecompressSync(buffer, { finishFlush: constants.ZSTD_e_flush }).toString();
      }
    }
  } catch {
    return '';
  }
}

function decode(encoding: string | null, body: Uint8Array): string {
  const buffer = Buffer.from(body);

  switch (encoding) {
    case 'br': {
      return brotliDecompressSync(buffer).toString();
    }
    case 'gzip': {
      return gunzipSync(buffer).toString();
    }
    case 'deflate': {
      return inflateSync(buffer).toString();
    }
    case 'zstd': {
      return zstdDecompressSync(buffer).toString();
    }
    default: {
      return buffer.toString();
    }
  }
}

class PassMiddleware extends BaseMiddleware {
  // sets a header, so the answer is built from the intermediate response
  public override onRequest(_request: Request, response: Response): void {
    response.headers.set('x-piped', 'yes');
  }
}

@Controller('/c')
class CompressionController {
  @Get('/piped')
  @Middleware(PassMiddleware)
  public piped(): { text: string } {
    return { text: LARGE };
  }

  @Get('/ascii')
  public ascii(): { text: string } {
    // long enough that it could pass the threshold in the worst encoding, short enough that it does not
    return { text: 'a'.repeat(600) };
  }

  @Get('/rejected')
  public rejected(): never {
    throw new BadRequestError(LARGE);
  }

  @Get('/crashed')
  public crashed(): never {
    throw new Error(LARGE);
  }

  @Get('/large')
  public large(): { text: string } {
    return { text: LARGE };
  }

  @Get('/small')
  public small(): { text: string } {
    return { text: SMALL };
  }

  @Get('/async')
  public async async(): Promise<{ text: string }> {
    return { text: LARGE };
  }

  @Get('/empty')
  public empty(): void {}

  @Get('/no-content')
  @Status(204)
  public noContent(): void {}

  @Head('/large')
  public head(): Response {
    return new Response(null, { headers: { 'content-type': 'application/json' } });
  }

  @Get('/off')
  @Compression(false)
  public off(): { text: string } {
    return { text: LARGE };
  }

  @Get('/etag')
  @SetHeader('ETag', '"abc"')
  @SetHeader('Vary', 'Origin')
  public etag(): { text: string } {
    return { text: LARGE };
  }

  @Get('/weak-etag')
  @SetHeader('ETag', 'W/"abc"')
  public weakEtag(): { text: string } {
    return { text: LARGE };
  }

  @Get('/no-transform')
  @SetHeader('Cache-Control', 'public, no-transform')
  public noTransform(): { text: string } {
    return { text: LARGE };
  }

  @Get('/encoded')
  public encoded(): Response {
    return new Response(gzipSync(LARGE), { headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' } });
  }

  @Get('/image')
  public image(): Response {
    return new Response(new Uint8Array(4096), { headers: { 'content-type': 'image/png' } });
  }

  @Get('/untyped')
  public untyped(): Response {
    return new Response(new Uint8Array(4096));
  }

  @Get('/partial')
  public partial(): Response {
    return new Response(LARGE, {
      status: 206,
      headers: { 'content-type': 'text/plain', 'content-range': 'bytes 0-5999/6000' },
    });
  }

  @Get('/text')
  public text(): Response {
    return new Response(LARGE, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }

  @Get('/known-small')
  public knownSmall(): Response {
    return new Response(SMALL, { headers: { 'content-type': 'text/plain', 'content-length': String(SMALL.length) } });
  }

  @Get('/known-large')
  public knownLarge(): Response {
    return new Response(LARGE, { headers: { 'content-type': 'text/plain', 'content-length': String(LARGE.length) } });
  }

  @Get('/chunked')
  public chunked(): Response {
    const encoder = new TextEncoder();
    const parts = [LARGE.slice(0, 400), LARGE.slice(400, 900), LARGE.slice(900)];

    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller): void {
          const part = parts.shift();

          if (part === undefined) {
            controller.close();
          } else {
            controller.enqueue(encoder.encode(part));
          }
        },
      }),
      { headers: { 'content-type': 'text/plain' } },
    );
  }

  @Get('/chunked-small')
  public chunkedSmall(): Response {
    const encoder = new TextEncoder();
    const parts = ['a', 'b', 'c'];

    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller): void {
          const part = parts.shift();

          if (part === undefined) {
            controller.close();
          } else {
            controller.enqueue(encoder.encode(part));
          }
        },
      }),
      { headers: { 'content-type': 'text/plain', 'x-kept': 'yes' } },
    );
  }

  @Get('/file')
  public file(): Promise<Response> {
    return streamFile(new Blob([LARGE], { type: 'text/csv' }), { filename: 'report.csv' });
  }

  @Get('/stream')
  @Stream({ type: 'text/plain' })
  public async *stream(): AsyncGenerator<string> {
    yield LARGE;
    yield LARGE;
  }

  @Compression(false)
  @Get('/off-above')
  public offAbove(): { text: string } {
    return { text: LARGE };
  }

  @Compression({ streams: true })
  @Get('/stream-on-above')
  @Stream({ type: 'application/x-ndjson' })
  public async *streamOnAbove(): AsyncGenerator<{ line: number }> {
    yield { line: 1 };
  }

  @Get('/stream-on')
  @Stream({ type: 'application/x-ndjson' })
  @Compression({ streams: true })
  public async *streamOn(): AsyncGenerator<{ line: number }> {
    yield { line: 1 };
    yield { line: 2 };
  }

  @Get('/stream-off')
  @Stream({ type: 'text/plain' })
  @Compression({ streams: false })
  public async *streamOff(): AsyncGenerator<string> {
    yield LARGE;
  }

  @Get('/raw-stream')
  @SetHeader('Content-Type', 'text/plain')
  public rawStream(): ReadableStream<Uint8Array> {
    return new Blob([LARGE]).stream();
  }

  @Sse('/sse')
  @Compression({ streams: true })
  public async *sse(): AsyncGenerator<{ data: string }> {
    yield { data: 'one' };
    yield { data: 'two' };
  }

  @Sse('/sse-plain')
  public async *ssePlain(): AsyncGenerator<{ data: string }> {
    yield { data: 'one' };
  }

  @Get('/endless')
  @Stream({ type: 'text/plain' })
  @Compression({ streams: true })
  public async *endless(): AsyncGenerator<string> {
    try {
      for (let index = 0; ; index++) {
        yield `tick ${index}\n`;
      }
    } finally {
      state.closed++;
    }
  }

  @Get('/held')
  @Stream({ type: 'text/plain' })
  @Compression({ streams: true })
  public async *held(): AsyncGenerator<string> {
    try {
      yield 'first event\n';
      // nothing more until the test lets go: what arrives before that was flushed
      await new Promise<void>((resolve) => {
        state.release = resolve;
      });
      yield 'second event\n';
    } finally {
      state.closed++;
    }
  }

  @Get('/many')
  @Stream({ type: 'text/plain' })
  @Compression({ streams: true })
  public async *many(): AsyncGenerator<string> {
    for (let index = 0; index < 40; index++) {
      yield `line ${index}\n`;
    }
  }

  @Get('/cookies')
  public cookies(): Response {
    const headers = new Headers({ 'content-type': 'text/plain' });

    headers.append('set-cookie', 'a=1; Path=/');
    headers.append('set-cookie', 'b=2; Path=/');

    return new Response(LARGE, { headers });
  }

  @Get('/bad-length')
  public badLength(): Response {
    return new Response(SMALL, { headers: { 'content-type': 'text/plain', 'content-length': 'unknown' } });
  }

  @Get('/blank')
  public blank(): Response {
    return new Response('', { headers: { 'content-type': 'text/plain' } });
  }

  @Get('/body-fails')
  public bodyFails(): Response {
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller): void {
          controller.error(new Error('source broke'));
        },
      }),
      { headers: { 'content-type': 'text/plain' } },
    );
  }

  @Get('/breaks')
  @Stream({ type: 'text/plain', onError: () => {} })
  @Compression({ streams: true })
  public async *breaks(): AsyncGenerator<string> {
    yield 'one';
    throw new Error('backend went away');
  }
}

async function createCompressionApp(compression: ConfigTypes.Config['compression'] = true): Promise<App> {
  return createApp({
    cfg: { requestLogging: false, logLevel: 'error', compression, server: { static: { dirs: [] } } },
    configFile: false,
    setup: (app) => app.container.bind(CompressionController),
  });
}

function request(path: string, accept: string | null = 'gzip', init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);

  if (accept !== null) {
    headers.set('accept-encoding', accept);
  }

  return new Request(`http://localhost${path}`, { ...init, headers });
}

async function read(response: Response): Promise<string> {
  return decode(response.headers.get('content-encoding'), new Uint8Array(await response.arrayBuffer()));
}

describe('response compression', () => {
  let app: App;

  beforeAll(async () => {
    app = await createCompressionApp();
  });

  describe('when it is off', () => {
    it('sends responses as they are and adds no header', async () => {
      const plain = await createCompressionApp(false);
      const response = await plain.fetch(request('/c/large', 'br, gzip'));

      expect(response.headers.get('content-encoding')).toBeNull();
      expect(response.headers.get('vary')).toBeNull();
      expect(await response.json()).toEqual({ text: LARGE });
      expect(plain.container.get(HttpServer).compressionEncodings).toEqual([]);
    });

    it('is the default', async () => {
      const plain = await createApp({
        cfg: { requestLogging: false, logLevel: 'error' },
        configFile: false,
        setup: (target) => target.container.bind(CompressionController),
      });
      const response = await plain.fetch(request('/c/large', 'br, gzip'));

      expect(response.headers.get('content-encoding')).toBeNull();
    });

    it('keeps answering a synchronous route synchronously', async () => {
      const plain = await createCompressionApp(false);

      expect(plain.container.get(HttpServer).handleRequest(request('/c/large'))).toBeInstanceOf(Response);
    });
  });

  describe('encodings', () => {
    it.each(['br', 'gzip', 'deflate', 'zstd'] as const)('compresses a JSON response with %s', async (encoding) => {
      const target = await createCompressionApp({ encodings: [encoding] });
      const response = await target.fetch(request('/c/large', encoding));

      expect(response.status).toBe(200);
      expect(response.headers.get('content-encoding')).toBe(encoding);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(response.headers.get('vary')).toBe('Accept-Encoding');

      const body = new Uint8Array(await response.arrayBuffer());

      expect(body.byteLength).toBeLessThan(LARGE.length / 4);
      expect(JSON.parse(decode(encoding, body))).toEqual({ text: LARGE });
    });

    it('offers Brotli, gzip and deflate by default', () => {
      expect(app.container.get(HttpServer).compressionEncodings).toEqual(['br', 'gzip', 'deflate']);
    });

    it('leaves out an encoding it does not know and stays off when none is left', async () => {
      const partial = await createCompressionApp({ encodings: ['lz4' as never, 'gzip', 'gzip'] });
      const none = await createCompressionApp({ encodings: ['lz4' as never] });

      expect(partial.container.get(HttpServer).compressionEncodings).toEqual(['gzip']);
      expect(none.container.get(HttpServer).compressionEncodings).toEqual([]);
      expect((await none.fetch(request('/c/large'))).headers.get('content-encoding')).toBeNull();
    });

    it('compresses the response of an async handler', async () => {
      const response = await app.fetch(request('/c/async'));

      expect(response.headers.get('content-encoding')).toBe('gzip');
      expect(JSON.parse(await read(response))).toEqual({ text: LARGE });
    });

    it('applies the configured level', async () => {
      const fast = await createCompressionApp({ level: 1 });
      const tight = await createCompressionApp({ level: { gzip: 9 } });
      const size = async (target: App): Promise<number> =>
        (await (await target.fetch(request('/c/text', 'gzip'))).arrayBuffer()).byteLength;
      const noisy = Array.from({ length: 4000 }, (_, index) => `${index * 7919}`).join(',');

      // repeated text compresses the same at every level, so compare the encoder itself
      const compressor = (await ResponseCompressor.create({ level: 1 }))!;
      const best = (await ResponseCompressor.create({ level: 9 }))!;
      const measure = async (target: ResponseCompressor): Promise<number> => {
        const response = await target.compress(
          request('/', 'gzip'),
          new Response(noisy, { headers: { 'content-type': 'text/plain' } }),
        );

        return (await response.arrayBuffer()).byteLength;
      };

      expect(await measure(best)).toBeLessThan(await measure(compressor));
      expect(await size(fast)).toBeGreaterThan(0);
      expect(await size(tight)).toBeGreaterThan(0);
    });
  });

  describe('negotiation', () => {
    it.each([
      ['gzip', 'gzip'],
      ['br', 'br'],
      ['gzip, br', 'br'],
      ['gzip, deflate, br, zstd', 'br'],
      ['gzip;q=1.0, br;q=0.5', 'gzip'],
      ['br;q=0, gzip', 'gzip'],
      ['deflate', 'deflate'],
      ['x-gzip', 'gzip'],
      ['GZIP', 'gzip'],
      ['*', 'br'],
      ['*;q=0.5, gzip;q=0.9', 'gzip'],
      ['br;q=0, *', 'gzip'],
      ['identity', null],
      ['identity;q=0', null],
      ['identity;q=0, gzip', 'gzip'],
      ['gzip;q=0', null],
      ['*;q=0', null],
      ['zstd', null],
      ['', null],
      ['gzip;q=abc', null],
      [' gzip ; q=0.8 , br ; q=0.9 ', 'br'],
    ])('answers "%s" with %s', async (accept, expected) => {
      const response = await app.fetch(request('/c/large', accept));

      expect(response.headers.get('content-encoding')).toBe(expected);
      expect(JSON.parse(await read(response))).toEqual({ text: LARGE });
    });

    it('sends the response as it is without Accept-Encoding, and still varies on it', async () => {
      const response = await app.fetch(request('/c/large', null));

      expect(response.headers.get('content-encoding')).toBeNull();
      expect(response.headers.get('vary')).toBe('Accept-Encoding');
      expect(await response.json()).toEqual({ text: LARGE });
    });

    it('follows the configured order between encodings the client weighs the same', async () => {
      const target = await createCompressionApp({ encodings: ['gzip', 'br'] });

      expect((await target.fetch(request('/c/large', 'br, gzip'))).headers.get('content-encoding')).toBe('gzip');
    });

    it('forgets remembered headers once there are too many', async () => {
      const compressor = (await ResponseCompressor.create(true))!;

      for (let index = 0; index < 300; index++) {
        expect(compressor.negotiate(`gzip;q=0.${index}1`)).toBe('gzip');
      }

      expect(compressor.negotiate('br')).toBe('br');
    });
  });

  describe('what is left alone', () => {
    it.each([
      ['a body under the threshold', '/c/small'],
      ['a body under the threshold with a declared length', '/c/known-small'],
      ['a short body that arrives in pieces', '/c/chunked-small'],
    ])('%s, which still varies', async (_name, path) => {
      const response = await app.fetch(request(path));

      expect(response.headers.get('content-encoding')).toBeNull();
      expect(response.headers.get('vary')).toBe('Accept-Encoding');
      expect((await response.text()).length).toBeGreaterThan(0);
    });

    it('keeps the status and headers of a short body it had to read', async () => {
      const response = await app.fetch(request('/c/chunked-small'));

      expect(response.status).toBe(200);
      expect(response.headers.get('x-kept')).toBe('yes');
      expect(await response.text()).toBe('abc');
    });

    it.each([
      ['a response that is already encoded', '/c/encoded', 'gzip'],
      ['an image', '/c/image', null],
      ['a response without a content type', '/c/untyped', null],
      ['a partial response', '/c/partial', null],
      ['a response marked no-transform', '/c/no-transform', null],
      ['a route with @Compression(false)', '/c/off', null],
      ['a route with @Compression(false) above @Get()', '/c/off-above', null],
      ['an empty response', '/c/empty', null],
      ['a 204', '/c/no-content', null],
    ])('%s', async (_name, path, encoding) => {
      const response = await app.fetch(request(path));

      expect(response.headers.get('content-encoding')).toBe(encoding);
      expect(response.headers.get('vary')).toBeNull();
    });

    it('a HEAD request', async () => {
      const response = await app.fetch(request('/c/large', 'gzip', { method: 'HEAD' }));

      expect(response.headers.get('content-encoding')).toBeNull();
    });

    it('a 304', async () => {
      const compressor = (await ResponseCompressor.create(true))!;
      const response = new Response(null, { status: 304, headers: { 'content-type': 'text/plain' } });

      expect(compressor.compress(request('/'), response)).toBe(response);
    });

    it('a 404 with a short body, and an error is compressed like any response when it is long', async () => {
      const response = await app.fetch(request('/c/missing'));

      expect(response.status).toBe(404);
      expect(response.headers.get('content-encoding')).toBeNull();
      expect((await response.json()).status).toBe(404);
    });

    it('does not ask a response for its body when the client accepts no encoding', async () => {
      const compressor = (await ResponseCompressor.create(true))!;
      const response = own(new Response(LARGE, { headers: { 'content-type': 'text/plain' } }));
      let asked = false;

      Object.defineProperty(response, 'body', {
        get: (): null => {
          asked = true;

          return null;
        },
      });

      expect(compressor.compress(request('/', null), response)).toBe(response);
      expect(compressor.compress(request('/', 'identity'), response)).toBe(response);
      expect(asked).toBe(false);
      expect(response.headers.get('vary')).toBe('Accept-Encoding');
    });

    it('an empty body, even at a threshold of zero', async () => {
      const target = await createCompressionApp({ threshold: 0 });
      const response = await target.fetch(request('/c/blank'));

      expect(response.headers.get('content-encoding')).toBeNull();
      expect(await response.text()).toBe('');
    });

    it('measures a body whose declared length is not a number', async () => {
      const response = await app.fetch(request('/c/bad-length'));

      expect(response.headers.get('content-encoding')).toBeNull();
      expect(await response.text()).toBe(SMALL);
    });

    it('answers with an error response when the body fails while it is measured', async () => {
      const response = await app.fetch(request('/c/body-fails'));

      expect(response.status).toBe(500);
      expect(response.headers.get('content-encoding')).toBeNull();
    });

    it('rebuilds a response whose headers cannot be changed', async () => {
      const compressor = (await ResponseCompressor.create(true))!;
      const frozen = new Response(LARGE, { headers: { 'content-type': 'text/plain' } });

      vi.spyOn(frozen.headers, 'set').mockImplementation(() => {
        throw new TypeError('immutable');
      });

      const response = await compressor.compress(request('/', null), frozen);

      expect(response).not.toBe(frozen);
      expect(response.headers.get('vary')).toBe('Accept-Encoding');
      expect(await response.text()).toBe(LARGE);
    });
  });

  describe('headers', () => {
    it('weakens a strong ETag and merges Vary', async () => {
      const response = await app.fetch(request('/c/etag'));

      expect(response.headers.get('content-encoding')).toBe('gzip');
      expect(response.headers.get('etag')).toBe('W/"abc"');
      expect(response.headers.get('vary')).toBe('Origin, Accept-Encoding');
    });

    it('keeps a weak ETag', async () => {
      const response = await app.fetch(request('/c/weak-etag'));

      expect(response.headers.get('etag')).toBe('W/"abc"');
    });

    it('keeps a strong ETag on a response it does not compress', async () => {
      const response = await app.fetch(request('/c/etag', null));

      expect(response.headers.get('etag')).toBe('"abc"');
      expect(response.headers.get('vary')).toBe('Origin, Accept-Encoding');
    });

    it('replaces a declared length', async () => {
      const response = await app.fetch(request('/c/known-large'));
      const length = response.headers.get('content-length');
      const body = new Uint8Array(await response.arrayBuffer());

      expect(response.headers.get('content-encoding')).toBe('gzip');
      expect(length === null || Number(length) === body.byteLength).toBe(true);
      expect(decode('gzip', body)).toBe(LARGE);
    });

    it('keeps every Set-Cookie', async () => {
      const response = await app.fetch(request('/c/cookies'));

      expect(response.headers.get('content-encoding')).toBe('gzip');
      expect(response.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
      expect(await read(response)).toBe(LARGE);
    });

    it('keeps the status and the content type', async () => {
      const response = await app.fetch(request('/c/text', 'br'));

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(await read(response)).toBe(LARGE);
    });
  });

  describe('threshold', () => {
    it('compresses everything at zero', async () => {
      const target = await createCompressionApp({ threshold: 0 });
      const response = await target.fetch(request('/c/small'));

      expect(response.headers.get('content-encoding')).toBe('gzip');
      expect(JSON.parse(await read(response))).toEqual({ text: SMALL });
    });

    it('leaves a large body alone under a larger threshold', async () => {
      const target = await createCompressionApp({ threshold: 1024 * 1024 });
      const response = await target.fetch(request('/c/large'));

      expect(response.headers.get('content-encoding')).toBeNull();
      expect(await response.json()).toEqual({ text: LARGE });
    });

    it('compresses a body that passes the threshold while it arrives in pieces', async () => {
      const response = await app.fetch(request('/c/chunked', 'br'));

      expect(response.headers.get('content-encoding')).toBe('br');
      expect(await read(response)).toBe(LARGE);
    });

    it('compresses a file of known size', async () => {
      const response = await app.fetch(request('/c/file'));

      expect(response.headers.get('content-encoding')).toBe('gzip');
      expect(response.headers.get('content-disposition')).toContain('report.csv');
      expect(await read(response)).toBe(LARGE);
    });
  });

  describe('streams', () => {
    it.each([
      ['@Stream()', '/c/stream', LARGE + LARGE],
      ['a returned ReadableStream', '/c/raw-stream', LARGE],
      ['@Compression({ streams: false })', '/c/stream-off', LARGE],
    ])('leaves %s alone by default', async (_name, path, expected) => {
      const response = await app.fetch(request(path));

      expect(response.headers.get('content-encoding')).toBeNull();
      expect(response.headers.get('vary')).toBe('Accept-Encoding');
      expect(await response.text()).toBe(expected);
    });

    it('leaves an event stream alone by default', async () => {
      const response = await app.fetch(request('/c/sse-plain'));

      expect(response.headers.get('content-encoding')).toBeNull();
      expect(await response.text()).toContain('data: one');
    });

    it('compresses a stream on a route that asks for it', async () => {
      const response = await app.fetch(request('/c/stream-on', 'br'));

      expect(response.headers.get('content-encoding')).toBe('br');
      expect(response.headers.get('content-type')).toBe('application/x-ndjson');
      expect(await read(response)).toBe('{"line":1}\n{"line":2}\n');
    });

    it('compresses it when the decorator stands above @Get() too', async () => {
      const response = await app.fetch(request('/c/stream-on-above', 'br'));

      expect(response.headers.get('content-encoding')).toBe('br');
      expect(await read(response)).toBe('{"line":1}\n');
    });

    it('compresses an event stream on a route that asks for it', async () => {
      const response = await app.fetch(request('/c/sse'));

      expect(response.headers.get('content-encoding')).toBe('gzip');
      expect(await read(response)).toBe('data: one\n\ndata: two\n\n');
    });

    it('compresses every stream with `streams: true`, except on a route that opted out', async () => {
      const target = await createCompressionApp({ streams: true });

      expect((await target.fetch(request('/c/stream'))).headers.get('content-encoding')).toBe('gzip');
      expect((await target.fetch(request('/c/raw-stream'))).headers.get('content-encoding')).toBe('gzip');
      expect((await target.fetch(request('/c/stream-off'))).headers.get('content-encoding')).toBeNull();
      expect(await read(await target.fetch(request('/c/stream')))).toBe(LARGE + LARGE);
    });

    it.each(['br', 'gzip', 'deflate', 'zstd'] as const)('sends each chunk as it is produced with %s', async (encoding) => {
      const target = await createCompressionApp({ encodings: [encoding] });
      const before = state.closed;
      const response = await target.fetch(request('/c/held', encoding));
      const reader = response.body!.getReader();
      const received: Uint8Array[] = [];
      let text = '';

      // The source yields one event and then waits for the test, so the event
      // can only be decoded here if the encoder was flushed after it.
      while (!text.includes('first event')) {
        const result = await reader.read();

        expect(result.done).toBe(false);
        received.push(result.value!);
        text = decodePartial(encoding, Buffer.concat(received));
      }

      expect(text).toBe('first event\n');

      state.release();
      await reader.cancel();
      await vi.waitFor(() => expect(state.closed).toBe(before + 1));
    });

    it('does not pile up listeners on the encoder of a long stream', async () => {
      const warnings: Error[] = [];
      const listener = (warning: Error): void => void warnings.push(warning);

      process.on('warning', listener);

      try {
        const response = await app.fetch(request('/c/many', 'br'));

        expect(await read(response)).toBe(Array.from({ length: 40 }, (_, index) => `line ${index}\n`).join(''));
        // warnings are emitted on the next tick
        await new Promise((resolve) => setTimeout(resolve, 10));
      } finally {
        process.off('warning', listener);
      }

      expect(warnings.filter((warning) => warning.name === 'MaxListenersExceededWarning')).toEqual([]);
    });

    it('closes the source when the client goes away', async () => {
      const before = state.closed;
      const response = await app.fetch(request('/c/endless'));
      const reader = response.body!.getReader();

      await reader.read();
      await reader.read();
      await reader.cancel(new Error('client left'));

      await vi.waitFor(() => expect(state.closed).toBe(before + 1));
    });

    it('fails the response when the source fails', async () => {
      const response = await app.fetch(request('/c/breaks'));

      expect(response.headers.get('content-encoding')).toBe('gzip');
      await expect(response.arrayBuffer()).rejects.toThrow();
    });
  });

  describe('a body the framework serialized', () => {
    /** A response remembered the way the request handler remembers the ones it builds. */
    const serialized = (text: string, headers: Record<string, string> = {}): { response: Response; asked: () => boolean } => {
      const response = rememberBody(
        own(new Response(text, { headers: { 'content-type': 'application/json', ...headers } })),
        text,
      );
      const body = response.body;
      let asked = false;

      Object.defineProperty(response, 'body', {
        get: (): ReadableStream<Uint8Array> | null => {
          asked = true;

          return body;
        },
      });

      return { response, asked: () => asked };
    };

    let compressor: ResponseCompressor;

    beforeAll(async () => {
      compressor = (await ResponseCompressor.create(true))!;
    });

    it('is left as it is under the threshold, without being asked for its body', () => {
      const { response, asked } = serialized(JSON.stringify({ message: 'Hello, World!' }));

      expect(compressor.compress(request('/'), response)).toBe(response);
      expect(asked()).toBe(false);
      expect(response.headers.get('vary')).toBe('Accept-Encoding');
      expect(response.headers.get('content-encoding')).toBeNull();
    });

    it.each(['br', 'gzip', 'deflate', 'zstd'])('is compressed with %s in one call and says how long it is', async (encoding) => {
      const target = (await ResponseCompressor.create({ encodings: [encoding as never] }))!;
      const text = JSON.stringify({ text: LARGE });
      const { response, asked } = serialized(text);
      const compressed = await target.compress(request('/', encoding), response);
      const bytes = new Uint8Array(await compressed.arrayBuffer());

      expect(asked()).toBe(false);
      expect(compressed.headers.get('content-encoding')).toBe(encoding);
      expect(compressed.headers.get('content-length')).toBe(String(bytes.byteLength));
      expect(compressed.headers.get('vary')).toBe('Accept-Encoding');
      expect(bytes.byteLength).toBeLessThan(text.length);
      expect(decode(encoding, bytes)).toBe(text);
    });

    it('counts bytes, not characters, against the threshold', async () => {
      // 600 characters of two bytes each: under 1024 as text, over it on the wire
      const wide = serialized('ż'.repeat(600));
      // 341 characters cannot reach 1024 bytes whatever they are, so they are not even encoded
      const short = serialized('ż'.repeat(341));

      expect((await compressor.compress(request('/'), wide.response)).headers.get('content-encoding')).toBe('gzip');
      expect(compressor.compress(request('/'), short.response)).toBe(short.response);
      // 500 one-byte characters could be 1500 bytes, are 500, and stay as they are
      const narrow = serialized('a'.repeat(500));

      expect(compressor.compress(request('/'), narrow.response)).toBe(narrow.response);
    });

    it('keeps the headers of the response, weakens a strong ETag and drops what described the old bytes', async () => {
      const { response } = serialized(JSON.stringify({ text: LARGE }), {
        etag: '"abc"',
        vary: 'Origin',
        'accept-ranges': 'bytes',
        'x-kept': 'yes',
      });
      const compressed = await compressor.compress(request('/'), response);

      expect(compressed.status).toBe(200);
      expect(compressed.headers.get('etag')).toBe('W/"abc"');
      expect(compressed.headers.get('vary')).toBe('Origin, Accept-Encoding');
      expect(compressed.headers.get('accept-ranges')).toBeNull();
      expect(compressed.headers.get('x-kept')).toBe('yes');
      expect(compressed.headers.get('content-type')).toBe('application/json');
    });

    it('goes through the stream when it is too long to hold twice', async () => {
      const text = JSON.stringify({ text: 'x'.repeat(1024 * 1024) });
      const { response, asked } = serialized(text);
      const compressed = await compressor.compress(request('/'), response);

      expect(asked()).toBe(true);
      expect(compressed.headers.get('content-encoding')).toBe('gzip');
      // a stream does not know its length
      expect(compressed.headers.get('content-length')).toBeNull();
      expect(await read(compressed)).toBe(text);
    });

    it('is what a handler result and an error answer are', async () => {
      const json = await app.fetch(request('/c/large'));

      expect(json.headers.get('content-encoding')).toBe('gzip');
      expect(Number(json.headers.get('content-length'))).toBeGreaterThan(0);
      expect(JSON.parse(await read(json))).toEqual({ text: LARGE });

      const small = await app.fetch(request('/c/small'));

      expect(small.headers.get('content-encoding')).toBeNull();
      expect(small.headers.get('vary')).toBe('Accept-Encoding');
      expect(await small.json()).toEqual({ text: SMALL });

      const failed = await app.fetch(request(`/c/${'missing'.repeat(200)}`));

      expect(failed.status).toBe(404);
      expect(failed.headers.get('content-encoding')).toBeNull();
    });

    // One per place the framework serializes a response. Each of them has a
    // length only because its text was remembered: a streamed body has none.
    it.each([
      ['a route with static actions', '/c/etag', 200],
      ['a route with a middleware', '/c/piped', 200],
      ['an HttpError', '/c/rejected', 400],
    ])('is the answer of %s', async (_name, path, status) => {
      const response = await app.fetch(request(path));

      expect(response.status).toBe(status);
      expect(response.headers.get('content-encoding')).toBe('gzip');
      expect(Number(response.headers.get('content-length'))).toBeGreaterThan(0);
      expect(await read(response)).toContain(LARGE.slice(0, 60));
    });

    it('is the answer of an unexpected error, which carries its message in development', async () => {
      const target = await createApp({
        cfg: {
          requestLogging: false,
          logLevel: 'silent' as never,
          dev: true,
          compression: true,
          server: { static: { dirs: [] } },
        },
        configFile: false,
        setup: (instance) => instance.container.bind(CompressionController),
      });
      const response = await target.fetch(request('/c/crashed'));

      expect(response.status).toBe(500);
      expect(response.headers.get('content-encoding')).toBe('gzip');
      expect(Number(response.headers.get('content-length'))).toBeGreaterThan(0);
      expect(await read(response)).toContain(LARGE.slice(0, 60));
    });

    it('is left alone when its bytes stay under the threshold although its characters might not have', async () => {
      const response = await app.fetch(request('/c/ascii'));

      expect(response.headers.get('content-encoding')).toBeNull();
      expect(response.headers.get('vary')).toBe('Accept-Encoding');
      expect(await response.json()).toEqual({ text: 'a'.repeat(600) });
    });

    it('is sent empty when it is empty, even at a threshold of zero', async () => {
      const target = (await ResponseCompressor.create({ threshold: 0 }))!;
      const sent = await target.compress(request('/'), serialized('').response);

      expect(sent.headers.get('content-encoding')).toBeNull();
      expect(await sent.text()).toBe('');
    });

    it('keeps the rule for streams when it is labelled an event stream', async () => {
      const { response } = serialized(`data: ${LARGE}\n\n`, { 'content-type': 'text/event-stream' });
      const sent = await compressor.compress(request('/'), response);

      expect(sent.headers.get('content-encoding')).toBeNull();
    });

    it('answers with an error response when the compression fails', async () => {
      const target = await createCompressionApp(true);
      const broken = target.container.get(HttpServer) as unknown as { fCompressor: { wholeCompressor: () => unknown } };

      vi.spyOn(broken.fCompressor, 'wholeCompressor').mockReturnValue(() => Promise.reject(new Error('zlib is gone')));

      const response = await target.fetch(request('/c/large'));

      expect(response.status).toBe(500);
      expect(response.headers.get('content-encoding')).toBeNull();
    });

    it('falls back to the stream on a runtime without the one-call function', async () => {
      const target = (await ResponseCompressor.create(true))!;
      const internals = target as unknown as { fZlib: Record<string, unknown> };

      // what a runtime with the streams but without `zlib.gzip()` looks like
      internals.fZlib = new Proxy(internals.fZlib, { get: (zlib, key) => (key === 'gzip' ? undefined : Reflect.get(zlib, key)) });

      const text = JSON.stringify({ text: LARGE });
      const compressed = await target.compress(request('/'), serialized(text).response);

      expect(compressed.headers.get('content-encoding')).toBe('gzip');
      expect(compressed.headers.get('content-length')).toBeNull();
      expect(await read(compressed)).toBe(text);
    });
  });

  describe('disableCompression()', () => {
    it('turns compression off for an application that configured it', async () => {
      const target = await createCompressionApp(true);

      target.container.get(HttpServer).disableCompression();

      const response = await target.fetch(request('/c/large'));

      expect(response.headers.get('content-encoding')).toBeNull();
      expect(response.headers.get('vary')).toBeNull();
    });
  });
});

describe('precompressed static files', () => {
  let root: string;
  let app: App;

  const script = 'console.log("vercube");\n'.repeat(100);
  const brotli = brotliCompressSync(script);
  const gzip = gzipSync(script);

  async function createStaticApp(compression: ConfigTypes.Config['compression'], etag: boolean = true): Promise<App> {
    return createApp({
      cfg: { requestLogging: false, logLevel: 'error', compression, server: { static: { dirs: ['public'], etag } } },
      configFile: false,
    });
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'vercube-compression-'));
    mkdirSync(join(root, 'public'));
    writeFileSync(join(root, 'public', 'app.js'), script);
    writeFileSync(join(root, 'public', 'app.js.br'), brotli);
    writeFileSync(join(root, 'public', 'app.js.gz'), gzip);
    writeFileSync(join(root, 'public', 'only-gz.js'), script);
    writeFileSync(join(root, 'public', 'only-gz.js.gz'), gzip);
    writeFileSync(join(root, 'public', 'plain.js'), script);
    writeFileSync(join(root, 'public', 'tiny.js'), '1;');
    writeFileSync(join(root, 'public', 'photo.png'), new Uint8Array(4096));
    writeFileSync(join(root, 'secret.txt'), 'outside the static directory');
    writeFileSync(join(root, 'public', 'escape.js'), script);
    symlinkSync(join(root, 'secret.txt'), join(root, 'public', 'escape.js.br'));
    writeFileSync(join(root, 'public', '.hidden.br'), brotli);
    writeFileSync(join(root, 'public', 'dot.js'), script);
    symlinkSync(join(root, 'public', '.hidden.br'), join(root, 'public', 'dot.js.br'));
    mkdirSync(join(root, 'public', 'dir.js.br'));
    writeFileSync(join(root, 'public', 'dir.js'), script);

    vi.spyOn(process, 'cwd').mockReturnValue(root);

    app = await createStaticApp(true);
  });

  afterAll(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('serves the Brotli copy to a client that accepts it', async () => {
    const response = await app.fetch(request('/public/app.js', 'gzip, br'));
    const body = new Uint8Array(await response.arrayBuffer());

    expect(response.headers.get('content-encoding')).toBe('br');
    expect(response.headers.get('content-type')).toBe('application/javascript');
    expect(response.headers.get('content-length')).toBe(String(brotli.byteLength));
    expect(response.headers.get('vary')).toBe('Accept-Encoding');
    expect(Buffer.from(body).equals(brotli)).toBe(true);
  });

  it('serves the gzip copy to a client that only accepts gzip', async () => {
    const response = await app.fetch(request('/public/app.js', 'gzip'));

    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(Buffer.from(await response.arrayBuffer()).equals(gzip)).toBe(true);
  });

  it('falls back to the next accepted encoding that has a copy', async () => {
    const response = await app.fetch(request('/public/only-gz.js', 'br, gzip'));

    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(Buffer.from(await response.arrayBuffer()).equals(gzip)).toBe(true);
  });

  it('compresses a file without a copy on the fly', async () => {
    const response = await app.fetch(request('/public/plain.js', 'gzip'));

    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(response.headers.get('vary')).toBe('Accept-Encoding');
    expect(await read(response)).toBe(script);
  });

  it('sends a small file and an image as they are', async () => {
    const tiny = await app.fetch(request('/public/tiny.js', 'gzip'));
    const image = await app.fetch(request('/public/photo.png', 'gzip'));

    expect(tiny.headers.get('content-encoding')).toBeNull();
    expect(await tiny.text()).toBe('1;');
    expect(image.headers.get('content-encoding')).toBeNull();
    // an image has no copy to choose between, so it does not vary
    expect(image.headers.get('vary')).toBeNull();
    expect((await image.arrayBuffer()).byteLength).toBe(4096);
  });

  it('sends the file itself to a client that accepts no encoding', async () => {
    const response = await app.fetch(request('/public/app.js', null));

    expect(response.headers.get('content-encoding')).toBeNull();
    expect(response.headers.get('vary')).toBe('Accept-Encoding');
    expect(await response.text()).toBe(script);
  });

  it('gives each copy its own ETag and answers 304 for it', async () => {
    const identity = await app.fetch(request('/public/app.js', null));
    const encoded = await app.fetch(request('/public/app.js', 'br'));
    const etag = encoded.headers.get('etag')!;

    expect(etag).toMatch(/^W\/".+-br"$/);
    expect(identity.headers.get('etag')).not.toBe(etag);

    const cached = await app.fetch(request('/public/app.js', 'br', { headers: { 'if-none-match': etag } }));

    expect(cached.status).toBe(304);
    expect(cached.headers.get('content-encoding')).toBeNull();
    expect(cached.headers.get('vary')).toBe('Accept-Encoding');

    const other = await app.fetch(request('/public/app.js', 'gzip', { headers: { 'if-none-match': etag } }));

    expect(other.status).toBe(200);
  });

  it('answers HEAD with the headers of the copy', async () => {
    const response = await app.fetch(request('/public/app.js', 'br', { method: 'HEAD' }));

    expect(response.headers.get('content-encoding')).toBe('br');
    expect(response.headers.get('content-length')).toBe(String(brotli.byteLength));
    expect(await response.text()).toBe('');
  });

  it.each([
    ['a link that leaves the static directory', '/public/escape.js'],
    ['a link to a dotfile', '/public/dot.js'],
    ['a directory', '/public/dir.js'],
  ])('does not serve a copy that is %s', async (_name, path) => {
    const response = await app.fetch(request(path, 'br'));

    expect(response.headers.get('content-encoding')).toBe('br');
    expect(await read(response)).toBe(script);
  });

  it('does not look for copies with `precompressed: false`', async () => {
    const target = await createStaticApp({ precompressed: false });
    const response = await target.fetch(request('/public/app.js', 'br'));
    const body = new Uint8Array(await response.arrayBuffer());

    expect(response.headers.get('content-encoding')).toBe('br');
    expect(Buffer.from(body).equals(brotli)).toBe(false);
    expect(decode('br', body)).toBe(script);
  });

  it('does not look for copies while compression is off', async () => {
    const target = await createStaticApp(false);
    const response = await target.fetch(request('/public/app.js', 'br'));

    expect(response.headers.get('content-encoding')).toBeNull();
    expect(response.headers.get('vary')).toBeNull();
    expect(await response.text()).toBe(script);
  });

  it('stops serving copies after disableCompression()', async () => {
    const target = await createStaticApp(true);

    target.container.get(HttpServer).disableCompression();

    const response = await target.fetch(request('/public/app.js', 'br'));

    expect(response.headers.get('content-encoding')).toBeNull();
    expect(await response.text()).toBe(script);
  });
});
