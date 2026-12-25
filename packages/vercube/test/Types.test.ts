import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PACKAGE, REPO, TIMEOUT } from './Utils';

/**
 * test/fixtures/Types.ts assigns types of `vercube/*` to their `@vercube/*`
 * twins and back, and test/fixtures/App.ts is an application in both styles.
 * Here they are checked against the built declarations, resolved through the
 * `exports` map with no path mapping, the way an application sees the package.
 */
describe('types', () => {
  it.each(['bundler', 'nodenext'])(
    'resolve and are assignable both ways under moduleResolution %s',
    (moduleResolution) => {
      const { status, stdout, stderr } = spawnSync(
        join(REPO, 'node_modules/.bin/tsc'),
        ['-p', join(PACKAGE, `test/fixtures/tsconfig.${moduleResolution}.json`)],
        { cwd: PACKAGE, encoding: 'utf8', timeout: TIMEOUT },
      );

      expect(`${stdout}${stderr}`).toBe('');
      expect(status).toBe(0);
    },
    TIMEOUT,
  );
});
