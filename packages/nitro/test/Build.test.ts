import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChildProcess } from 'node:child_process';

/**
 * The other tests of this package mock Nitro. This one runs it: `nitro build`
 * of a project in a child process, then the server it wrote. A build that
 * leaves decorators in the output, or a server that cannot inject a service,
 * passes every mocked test and fails here.
 *
 * Needs built packages (`pnpm build`), as the projects import them.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const EXAMPLE = resolve(HERE, '../../../examples/nitro');
// the same kind of project with `serverDir: './server'`
const SERVER_DIR = resolve(HERE, 'fixtures/server-dir');
const TIMEOUT = 120_000;

function nitroBin(project: string): string {
  const manifest = createRequire(resolve(project, 'nitro.config.ts')).resolve('nitro/package.json');

  return resolve(dirname(manifest), 'dist/cli/index.mjs');
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();

    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };

      server.close(() => done(port));
    });
  });
}

async function answer(url: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url, { signal: AbortSignal.timeout(5000) });
    } catch (error) {
      if (attempt === 100) {
        throw error;
      }

      await new Promise((wait) => setTimeout(wait, 100));
    }
  }
}

describe('nitro build', () => {
  let server: ChildProcess | undefined;

  // also after a timeout, which skips the rest of the test: the server must not outlive the run
  afterEach(() => {
    server?.kill();
    server = undefined;
  });

  /**
   * Builds the project and starts the server of the build.
   * @param project - The root directory of the Nitro project
   * @returns a function that requests a path of the server
   */
  async function buildAndServe(project: string): Promise<(path: string) => Promise<Response>> {
    // a build that hangs fails here, not at the limit of the CI job
    execFileSync(process.execPath, [nitroBin(project), 'build'], { cwd: project, stdio: 'pipe', timeout: 90_000 });

    const port = await freePort();
    let log = '';

    server = spawn(process.execPath, [resolve(project, '.output/server/index.mjs')], {
      cwd: project,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout?.on('data', (chunk) => (log += chunk));
    server.stderr?.on('data', (chunk) => (log += chunk));

    return (path) =>
      answer(`http://127.0.0.1:${port}${path}`).catch((error) => {
        throw new Error(`The built server did not answer. Its output:\n${log}`, { cause: error });
      });
  }

  it(
    'builds controllers with method and parameter decorators, and the built server answers',
    async () => {
      const request = await buildAndServe(EXAMPLE);

      // `@Param()` read the path, and `@Inject()` gave the controller its service
      const response = await request('/api/foo/7');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: 'Hello, world! The id is 7 and the test service is test' });
    },
    TIMEOUT,
  );

  it(
    'keeps the class files away from Nitro when the server directory is not src',
    async () => {
      // Nitro imports a middleware file it scans by its default export, so a class or a helper left to it fails the build
      const request = await buildAndServe(SERVER_DIR);

      const response = await request('/api/bar/7');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id: '7', name: 'bar' });

      // a plain Nitro middleware in the same directory is still Nitro's
      expect(response.headers.get('x-nitro-middleware')).toBe('on');

      // and a controller file left to Nitro would be a file route of its own, also inside a route group
      expect((await request('/BarController')).status).toBe(404);
      expect((await request('/api/baz')).status).toBe(200);
      expect((await request('/BazController')).status).toBe(404);
    },
    TIMEOUT,
  );
});
