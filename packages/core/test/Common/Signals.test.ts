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
 * never has them: these start the application in a child process with both
 * variables removed, the way a deployed process runs.
 *
 * Needs the built package (`pnpm build`): the child imports `dist`.
 */
const APP = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/SignalApp.mjs');
const TIMEOUT = 30_000;

/** What would change how the child starts or closes, were it set in the shell that runs the tests. */
const INHERITED = ['CI', 'TEST', 'VERCUBE_LISTEN', 'VERCUBE_DEV_SERVER', 'VERCEL', 'AWS_LAMBDA_FUNCTION_NAME'];

interface Running {
  base: string;
  output: () => string;
  /** Sends SIGTERM and resolves with the exit code and the milliseconds it took. */
  terminate: () => Promise<{ code: number | null; after: number }>;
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

/** The status of a request on a connection of its own, or the reason there was none. */
function status(url: string): Promise<number | string> {
  return fetch(url, { headers: { connection: 'close' }, signal: AbortSignal.timeout(10_000) }).then(
    (response) => response.status,
    (error: { cause?: { code?: string } }) => error.cause?.code ?? 'failed',
  );
}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

// a signal sent to a child on Windows ends it without running a listener
describe.skipIf(process.platform === 'win32')('a signal sent to a deployed process', () => {
  let child: ChildProcess | undefined;

  afterEach(() => {
    child?.kill('SIGKILL');
    child = undefined;
  });

  async function start(variables: Record<string, string>): Promise<Running> {
    const port = await freePort();
    const env: Record<string, string | undefined> = { ...process.env, ...variables, PORT: String(port) };

    for (const name of INHERITED) {
      if (!(name in variables)) {
        delete env[name];
      }
    }

    let output = '';
    const running = spawn(process.execPath, [APP], { env, stdio: ['ignore', 'pipe', 'pipe'] });

    child = running;
    running.stdout?.on('data', (chunk) => (output += chunk));
    running.stderr?.on('data', (chunk) => (output += chunk));

    for (let waited = 0; !output.includes('READY'); waited += 50) {
      if (waited > 10_000 || running.exitCode !== null) {
        throw new Error(`The application did not start. Its output:\n${output}`);
      }

      await pause(50);
    }

    return {
      base: `http://127.0.0.1:${port}`,
      output: () => output,
      terminate: () => {
        const sent = Date.now();
        const exited = new Promise<{ code: number | null; after: number }>((done) => {
          running.once('exit', (code) => done({ code, after: Date.now() - sent }));
        });

        running.kill('SIGTERM');

        return exited;
      },
    };
  }

  it(
    'keeps the port open for the drain delay, answers not ready, then exits with 0',
    async () => {
      const drainDelay = 1500;
      const app = await start({ DRAIN_DELAY: String(drainDelay) });

      expect(await status(`${app.base}/ping`)).toBe(200);
      expect(await status(`${app.base}/_health/ready`)).toBe(200);

      const exited = app.terminate();

      // well inside the drain delay: the load balancer has not caught up yet and still sends requests
      await pause(drainDelay / 3);

      expect(await status(`${app.base}/ping`)).toBe(200);
      expect(await status(`${app.base}/_health/ready`)).toBe(503);

      const exit = await exited;

      expect(exit.code).toBe(0);
      expect(exit.after).toBeGreaterThanOrEqual(drainDelay - 50);
      expect(app.output()).toContain('CLOSED');
      expect(await status(`${app.base}/ping`)).toBe('ECONNREFUSED');
    },
    TIMEOUT,
  );

  it(
    'answers a request that was in flight when the signal came',
    async () => {
      const app = await start({ DRAIN_DELAY: '0', SLOW: '1000' });
      const slow = status(`${app.base}/slow`);

      await pause(200);

      const exit = await app.terminate();

      // closed by srvx on the signal, the server did not wait for it and the connection was cut
      expect(await slow).toBe(200);
      expect(exit.code).toBe(0);
    },
    TIMEOUT,
  );

  it(
    'closes at once in the vercube dev worker, whatever is still open',
    async () => {
      const app = await start({ DRAIN_DELAY: '0', SLOW: '20000', VERCUBE_DEV_SERVER: '1' });

      // what a browser tab does to a dev server: a connection that stays open
      void status(`${app.base}/slow`);
      await pause(200);

      const exit = await app.terminate();

      // `vercube dev` kills the worker a second after the signal, and the callbacks have to run before that
      expect(exit.code).toBe(0);
      expect(exit.after).toBeLessThan(1000);
      expect(app.output()).toContain('CLOSED');
    },
    TIMEOUT,
  );
});
