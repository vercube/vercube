import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChildProcess } from 'node:child_process';

/**
 * The other tests of this package mock Nitro. This one runs it: `nitro build`
 * of examples/nitro in a child process, then the server it wrote. A build
 * that leaves decorators in the output, or a server that cannot inject a
 * service, passes every mocked test and fails here.
 *
 * Needs built packages (`pnpm build`), as the example imports them.
 */
const EXAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), '../../../examples/nitro');
const TIMEOUT = 120_000;

function nitroBin(): string {
  const manifest = createRequire(resolve(EXAMPLE, 'package.json')).resolve('nitro/package.json');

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

describe('nitro build of examples/nitro', () => {
  let server: ChildProcess | undefined;

  // also after a timeout, which skips the rest of the test: the server must not outlive the run
  afterEach(() => {
    server?.kill();
    server = undefined;
  });

  it(
    'builds controllers with method and parameter decorators, and the built server answers',
    async () => {
      // a build that hangs fails here, not at the limit of the CI job
      execFileSync(process.execPath, [nitroBin(), 'build'], { cwd: EXAMPLE, stdio: 'pipe', timeout: 90_000 });

      const port = await freePort();
      let log = '';

      server = spawn(process.execPath, [resolve(EXAMPLE, '.output/server/index.mjs')], {
        cwd: EXAMPLE,
        env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      server.stdout?.on('data', (chunk) => (log += chunk));
      server.stderr?.on('data', (chunk) => (log += chunk));

      // `@Param()` read the path, and `@Inject()` gave the controller its service
      const response = await answer(`http://127.0.0.1:${port}/api/foo/7`).catch((error) => {
        throw new Error(`The built server did not answer. Its output:\n${log}`, { cause: error });
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: 'Hello, world! The id is 7 and the test service is test' });
    },
    TIMEOUT,
  );
});
