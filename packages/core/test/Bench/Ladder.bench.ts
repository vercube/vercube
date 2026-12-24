import { describe, test } from 'vitest';
import { z } from 'zod';
import * as core from '../../src';
import { createLadderApp, RUNGS } from './Ladder/Ladder';
import { CALLS, repeatAsync } from './Repeat';

/**
 * The benchmark ladder, in process: `app.fetch()` on the bare configuration.
 *
 * It sees the framework's own work and nothing of the server underneath, so it
 * guards against regressions. The numbers that count come from real sockets:
 * `pnpm bench:ladder`. The default configuration is left to that runner, as it
 * writes a log line per request, and so are the compressed variant and the
 * rungs that answer with a stream: nothing here reads a body.
 */
const app = await createLadderApp(core, z, { variant: 'bare' });

describe(`[Bench] Ladder (x${CALLS})`, () => {
  for (const rung of RUNGS.filter((entry) => entry.variant === 'bare' && entry.stream !== true)) {
    test(rung.title, async ({ bench }) => {
      await bench(
        rung.title,
        repeatAsync(async () => {
          await app.fetch(
            new Request(`http://localhost${rung.path}`, {
              method: rung.method,
              headers: rung.headers,
              body: rung.body,
            }),
          );
        }),
      ).run();
    });
  }
});
