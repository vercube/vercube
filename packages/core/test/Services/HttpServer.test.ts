import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Container } from '@vercube/di';
import * as srvx from 'srvx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HooksService, HttpServer, Router } from '../../src';
import { CoreErrors } from '../../src/Errors/Catalog';
import { ErrorHandlerProvider } from '../../src/Services/ErrorHandler/ErrorHandlerProvider';
import { RequestHandler } from '../../src/Services/Router/RequestHandler';
import { StaticRequestHandler } from '../../src/Services/Router/StaticRequestHandler';
import type { ConfigTypes } from '../../src';

vi.mock('srvx', () => {
  const mockServe = vi.fn();
  const mockServer = {
    serve: vi.fn(),
    ready: vi.fn(),
  };

  return {
    serve: mockServe.mockReturnValue(mockServer),
  };
});

const config: ConfigTypes.Config = {
  server: {
    port: 3000,
    host: 'localhost',
  },
};

const defaultReusePort = process.platform === 'linux';

describe('HttpServer', () => {
  let httpServer: HttpServer;
  let container: Container;
  let mockRequestHandler: any;
  let mockStaticRequestHandler: any;
  let mockRouter: any;
  let mockErrorHandler: any;

  beforeEach(async () => {
    container = new Container();

    // Create mocks
    mockErrorHandler = {
      handleError: vi.fn(),
    };
    mockRequestHandler = {
      handleRequest: vi.fn(),
      // no global middlewares: produce the response, an error goes to the error handler
      handleUnmatched: vi.fn(async (_request: Request, produce: (response: Response) => Promise<Response>) => {
        try {
          return await produce(new Response());
        } catch (error) {
          return mockErrorHandler.handleError(error);
        }
      }),
      createMissError: vi.fn((routed: boolean) => (routed ? CoreErrors.METHOD_NOT_ALLOWED() : CoreErrors.ROUTE_NOT_FOUND())),
    };
    mockStaticRequestHandler = {
      handleRequest: vi.fn(),
      handles: vi.fn(() => true),
      setPrecompressed: vi.fn(),
    };
    mockRouter = {
      match: vi.fn(),
      allowedMethods: vi.fn(() => []),
    };

    // Bind mocks
    container.bindMock(RequestHandler, mockRequestHandler);
    container.bindMock(StaticRequestHandler, mockStaticRequestHandler);
    container.bindMock(Router, mockRouter);
    container.bindMock(ErrorHandlerProvider, mockErrorHandler);

    container.bind(HttpServer);
    container.bind(HooksService);

    httpServer = container.get(HttpServer);

    // Reset mocks
    vi.clearAllMocks();
  });

  describe('initialize', () => {
    it('should initialize the server with config', async () => {
      await httpServer.initialize(config);

      expect(vi.mocked(srvx.serve)).toHaveBeenCalledWith({
        bun: {
          error: expect.any(Function),
        },
        deno: {
          onError: expect.any(Function),
        },
        hostname: 'localhost',
        reusePort: defaultReusePort,
        port: 3000,
        fetch: expect.any(Function),
        plugins: [],
        manual: true,
      });
      expect((httpServer as any).fServer).toBeDefined();
    });

    it('should leave the signals to srvx while the application does not handle them', async () => {
      await httpServer.initialize(config);

      expect(vi.mocked(srvx.serve).mock.calls[0]![0]).not.toHaveProperty('gracefulShutdown');
    });

    it.each([
      ['health is on', { health: true }],
      ['shutdown.handleSignals is true', { shutdown: { handleSignals: true } }],
      ['shutdown.handleSignals names the signals', { shutdown: { handleSignals: ['SIGTERM'] } }],
    ] as [string, ConfigTypes.Config][])('should turn off the signal listeners of srvx when %s', async (_name, extra) => {
      await httpServer.initialize({ ...config, ...extra });

      // srvx would close the port on the first signal, before the drain delay
      expect(vi.mocked(srvx.serve).mock.calls[0]![0]).toHaveProperty('gracefulShutdown', false);
    });

    it('should keep the signal listeners of srvx for an empty list of signals', async () => {
      await httpServer.initialize({ ...config, shutdown: { handleSignals: [] } });

      // nobody else would listen: a signal has to close the server at least
      expect(vi.mocked(srvx.serve).mock.calls[0]![0]).not.toHaveProperty('gracefulShutdown');
    });

    it('should keep the signal listeners of srvx in the vercube dev worker', async () => {
      vi.stubEnv('VERCUBE_DEV_SERVER', '1');

      try {
        await httpServer.initialize({ ...config, health: true });
      } finally {
        vi.unstubAllEnvs();
      }

      // they close the port at once, so a connection a browser keeps open does not hold a reload
      expect(vi.mocked(srvx.serve).mock.calls[0]![0]).not.toHaveProperty('gracefulShutdown');
    });

    it('should keep the signal listeners of srvx when health is on and the application opted out of handling signals', async () => {
      await httpServer.initialize({ ...config, health: true, shutdown: { handleSignals: false } });

      expect(vi.mocked(srvx.serve).mock.calls[0]![0]).not.toHaveProperty('gracefulShutdown');
    });

    it('should initialize the server with default config when server config is missing', async () => {
      const configWithoutServer = {} as ConfigTypes.Config;

      await httpServer.initialize(configWithoutServer);

      expect(vi.mocked(srvx.serve)).toHaveBeenCalledWith({
        bun: {
          error: expect.any(Function),
        },
        deno: {
          onError: expect.any(Function),
        },
        hostname: undefined,
        reusePort: defaultReusePort,
        port: undefined,
        fetch: expect.any(Function),
        plugins: [],
        manual: true,
      });
    });

    it('should not enable reusePort on platforms that cannot bind it', async () => {
      await httpServer.initialize(config);

      const options = vi.mocked(srvx.serve).mock.calls[0][0] as { reusePort: boolean };

      expect(options.reusePort).toBe(defaultReusePort);
      expect(['darwin', 'win32'].includes(process.platform) && options.reusePort).toBe(false);
    });

    it('should let the config force reusePort on or off', async () => {
      await httpServer.initialize({ server: { ...config.server, reusePort: true } });
      expect((vi.mocked(srvx.serve).mock.calls[0][0] as { reusePort: boolean }).reusePort).toBe(true);

      vi.mocked(srvx.serve).mockClear();

      await httpServer.initialize({ server: { ...config.server, reusePort: false } });
      expect((vi.mocked(srvx.serve).mock.calls[0][0] as { reusePort: boolean }).reusePort).toBe(false);
    });

    it('should handle bun error through error handler', async () => {
      await httpServer.initialize(config);

      const serveCall = vi.mocked(srvx.serve).mock.calls[0][0];
      const bunErrorHandler = serveCall.bun?.error;
      const testError = new Error('Bun error');

      mockErrorHandler.handleError.mockReturnValue(new Response('Error handled'));

      const result = (bunErrorHandler as (this: unknown, err: Error) => Response)(testError);

      expect(mockErrorHandler.handleError).toHaveBeenCalledWith(testError);
      expect(result).toBeInstanceOf(Response);
    });

    it('should handle deno error through error handler', async () => {
      await httpServer.initialize(config);

      const serveCall = vi.mocked(srvx.serve).mock.calls[0][0];
      const denoErrorHandler = serveCall.deno?.onError;
      const testError = new Error('Deno error');

      mockErrorHandler.handleError.mockReturnValue(new Response('Error handled'));

      const result = (denoErrorHandler as (this: unknown, err: Error) => Response)(testError);

      expect(mockErrorHandler.handleError).toHaveBeenCalledWith(testError);
      expect(result).toBeInstanceOf(Response);
    });
  });

  describe('addPlugin', () => {
    it('should add plugin to the server', () => {
      const mockPlugin = { name: 'test-plugin' } as any;

      httpServer.addPlugin(mockPlugin);

      expect((httpServer as any).fPlugins).toContain(mockPlugin);
    });

    it('should add multiple plugins', () => {
      const mockPlugin1 = { name: 'plugin1' } as any;
      const mockPlugin2 = { name: 'plugin2' } as any;

      httpServer.addPlugin(mockPlugin1);
      httpServer.addPlugin(mockPlugin2);

      expect((httpServer as any).fPlugins).toHaveLength(2);
      expect((httpServer as any).fPlugins).toContain(mockPlugin1);
      expect((httpServer as any).fPlugins).toContain(mockPlugin2);
    });
  });

  describe('listen', () => {
    it('should start listening on the server', async () => {
      await httpServer.initialize(config);
      await httpServer.listen();

      const mockServer = vi.mocked(srvx.serve).mock.results[0].value;
      expect(mockServer.serve).toHaveBeenCalled();
      expect(mockServer.ready).toHaveBeenCalled();
    });

    it('should handle serve error', async () => {
      await httpServer.initialize(config);

      const serveError = new Error('Serve error');
      const mockServer = vi.mocked(srvx.serve).mock.results[0].value;
      mockServer.serve.mockRejectedValue(serveError);

      await expect(httpServer.listen()).rejects.toThrow('Serve error');
    });

    it('should handle ready error', async () => {
      await httpServer.initialize(config);

      const readyError = new Error('Ready error');
      const mockServer = vi.mocked(srvx.serve).mock.results[0].value;
      mockServer.serve.mockResolvedValue(undefined);
      mockServer.ready.mockRejectedValue(readyError);

      await expect(httpServer.listen()).rejects.toThrow('Ready error');
    });
  });

  describe('handleRequest', () => {
    beforeEach(async () => {
      await httpServer.initialize(config);
    });

    it('should handle request with found route', async () => {
      const request = new Request('http://localhost/test');
      // a matched route always carries the prepared handler as `data`
      const mockRoute = { path: '/test', method: 'GET', data: {} };
      const expectedResponse = new Response('OK');

      mockRouter.match.mockReturnValue(mockRoute);
      mockRequestHandler.handleRequest.mockResolvedValue(expectedResponse);

      const result = await httpServer.handleRequest(request);

      expect(mockRouter.match).toHaveBeenCalledWith(request.method, new URL(request.url).pathname);
      expect(mockRequestHandler.handleRequest).toHaveBeenCalledWith(request, mockRoute);
      expect(result).toBe(expectedResponse);
    });

    it('should handle request with static file when route not found', async () => {
      const request = new Request('http://localhost/static/file.js');
      const staticResponse = new Response('static content');

      mockRouter.match.mockReturnValue(null);
      mockStaticRequestHandler.handleRequest.mockResolvedValue(staticResponse);

      const result = await httpServer.handleRequest(request);

      expect(mockRouter.match).toHaveBeenCalledWith(request.method, new URL(request.url).pathname);
      expect(mockStaticRequestHandler.handleRequest).toHaveBeenCalledWith(request);
      expect(result).toBe(staticResponse);
    });

    it('should serve index.html for unmatched frontend navigations when SPA fallback is enabled', async () => {
      const publicDir = join(tmpdir(), `vercube-http-spa-${Date.now()}`);
      mkdirSync(publicDir, { recursive: true });
      writeFileSync(join(publicDir, 'index.html'), '<html>spa</html>');

      try {
        const request = new Request('http://localhost/test');
        mockRouter.match.mockReturnValue(null);
        mockStaticRequestHandler.handleRequest.mockResolvedValue(null);
        httpServer.enableSpaFallback(publicDir);

        const result = await httpServer.handleRequest(request);

        expect(result.status).toBe(200);
        expect(await result.text()).toBe('<html>spa</html>');
      } finally {
        rmSync(publicDir, { recursive: true, force: true });
      }
    });

    it('should throw NotFoundError when route not found and no static file', async () => {
      const request = new Request('http://localhost/not-found');
      const errorResponse = new Response('Not Found', { status: 404 });

      mockRouter.match.mockReturnValue(null);
      mockStaticRequestHandler.handleRequest.mockResolvedValue(null);
      mockErrorHandler.handleError.mockReturnValue(errorResponse);

      const result = await httpServer.handleRequest(request);

      expect(mockRouter.match).toHaveBeenCalledWith(request.method, new URL(request.url).pathname);
      expect(mockStaticRequestHandler.handleRequest).toHaveBeenCalledWith(request);
      expect(mockErrorHandler.handleError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Route not found',
          status: 404,
          name: 'NotFoundError',
        }),
      );
      expect(result).toBe(errorResponse);
    });

    it('should handle static request handler error', async () => {
      const request = new Request('http://localhost/static/file.js');
      const staticError = new Error('Static handler error');
      const errorResponse = new Response('Internal Server Error', {
        status: 500,
      });

      mockRouter.match.mockReturnValue(null);
      mockStaticRequestHandler.handleRequest.mockRejectedValue(staticError);
      mockErrorHandler.handleError.mockReturnValue(errorResponse);

      const result = await httpServer.handleRequest(request);

      expect(mockRouter.match).toHaveBeenCalledWith(request.method, new URL(request.url).pathname);
      expect(mockStaticRequestHandler.handleRequest).toHaveBeenCalledWith(request);
      expect(mockErrorHandler.handleError).toHaveBeenCalledWith(staticError);
      expect(result).toBe(errorResponse);
    });

    it('should handle preflight OPTIONS request', async () => {
      const preflightRequest = new Request('http://localhost/test', {
        method: 'OPTIONS',
      });
      const preflightResponse = new Response(null, { status: 204 });

      mockRouter.match.mockReturnValue(null);
      mockRequestHandler.handlePreflight = vi.fn().mockResolvedValue(preflightResponse);

      const result = await httpServer.handleRequest(preflightRequest);

      expect(mockRouter.match).toHaveBeenCalledWith(preflightRequest.method, new URL(preflightRequest.url).pathname);
      expect(mockRequestHandler.handlePreflight).toHaveBeenCalledWith(preflightRequest);
      expect(result).toBe(preflightResponse);
    });

    it('should use defined OPTIONS route if available', async () => {
      const optionsRequest = new Request('http://localhost/test', {
        method: 'OPTIONS',
      });
      const mockRoute = { path: '/test', method: 'OPTIONS', data: {} };
      const expectedResponse = new Response('OK');

      mockRouter.match.mockReturnValue(mockRoute);
      mockRequestHandler.handleRequest.mockResolvedValue(expectedResponse);
      mockErrorHandler.handlePreflight = vi.fn();

      const result = await httpServer.handleRequest(optionsRequest);

      expect(mockRouter.match).toHaveBeenCalledWith(optionsRequest.method, new URL(optionsRequest.url).pathname);
      expect(mockRequestHandler.handleRequest).toHaveBeenCalled();
      expect(mockErrorHandler.handlePreflight).not.toHaveBeenCalled();
      expect(result).toBe(expectedResponse);
    });
  });
});
