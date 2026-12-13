import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChildProcess } from 'node:child_process';

/**
 * A signal sent to a real process. srvx brings SIGINT and SIGTERM listeners of
 * its own, which close the port on the first signal, and it leaves them out
 * when `CI` or `TEST` is set. So a test inside vitest, or anything run on CI,
 * never has them: this one starts the application in a child process with
 * both variables removed, the way a deployed process runs.
 *
 * Needs the built package (`pnpm build`): the child imports `dist`.
 */
const APP = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/SignalApp.mjs');
const DRAIN_DELAY = 1500;
const TIMEOUT = 30_000;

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

/** The status of a request on a connection of its own, or the reason there was none. */
function status(url: string): Promise<number | string> {
  return fetch(url, { headers: { connection: 'close' }, signal: AbortSignal.timeout(5000) }).then(
    (response) => response.status,
    (error: { cause?: { code?: string } }) => error.cause?.code ?? 'failed',
  );
}

describe('a signal sent to a deployed process', () => {
  let child: ChildProcess | undefined;

  afterEach(() => {
    child?.kill('SIGKILL');
    child = undefined;
  });

  it(
    'keeps the port open for the drain delay, answers not ready, then exits with 0',
    async () => {
      const port = await freePort();
      const env: Record<string, string | undefined> = { ...process.env, PORT: String(port), DRAIN_DELAY: String(DRAIN_DELAY) };

      // what turns the listeners of srvx off, and vitest and CI both set one of them
      delete env.CI;
      delete env.TEST;

      let output = '';

      child = spawn(process.execPath, [APP], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout?.on('data', (chunk) => (output += chunk));
      child.stderr?.on('data', (chunk) => (output += chunk));

      const exited = new Promise<{ code: number | null; after: number }>((done) => {
        child?.once('exit', (code) => done({ code, after: Date.now() - signalled }));
      });
      let signalled = Date.now();

      await expect
        .poll(() => output, { timeout: 10_000, message: `The application did not start: ${output}` })
        .toContain('READY');

      const base = `http://127.0.0.1:${port}`;

      expect(await status(`${base}/ping`)).toBe(200);
      expect(await status(`${base}/_health/ready`)).toBe(200);

      signalled = Date.now();
      child.kill('SIGTERM');

      // well inside the drain delay: the load balancer has not caught up yet and still sends requests
      await new Promise((wait) => setTimeout(wait, DRAIN_DELAY / 3));

      expect(await status(`${base}/ping`)).toBe(200);
      expect(await status(`${base}/_health/ready`)).toBe(503);

      const exit = await exited;

      expect(exit.code).toBe(0);
      expect(exit.after).toBeGreaterThanOrEqual(DRAIN_DELAY - 50);
      expect(await status(`${base}/ping`)).toBe('ECONNREFUSED');
    },
    TIMEOUT,
  );
});
