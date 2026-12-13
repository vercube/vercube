import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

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
      return await fetch(url);
    } catch (error) {
      if (attempt === 100) {
        throw error;
      }

      await new Promise((wait) => setTimeout(wait, 100));
    }
  }
}

describe('nitro build of examples/nitro', () => {
  it(
    'builds controllers with method and parameter decorators, and the built server answers',
    async () => {
      execFileSync(process.execPath, [nitroBin(), 'build'], { cwd: EXAMPLE, stdio: 'pipe' });

      const port = await freePort();
      const server = spawn(process.execPath, [resolve(EXAMPLE, '.output/server/index.mjs')], {
        cwd: EXAMPLE,
        env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
        stdio: 'ignore',
      });

      try {
        // `@Param()` read the path, and `@Inject()` gave the controller its service
        const response = await answer(`http://127.0.0.1:${port}/api/foo/7`);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ message: 'Hello, world! The id is 7 and the test service is test' });
      } finally {
        server.kill();
      }
    },
    TIMEOUT,
  );
});
