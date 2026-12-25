import { join } from 'node:path';
import { build } from 'rolldown';
import { describe, expect, it } from 'vitest';
import { packageOf, PACKAGE, TIMEOUT } from './Utils';

describe('vercube/client in a browser bundle', () => {
  it(
    'bundles without server code and without a Node builtin',
    async () => {
      const warnings: string[] = [];
      const { output } = await build({
        input: join(PACKAGE, 'test/fixtures/Browser.ts'),
        platform: 'browser',
        // no path mapping: `vercube/client` resolves through the `exports` map, as it does for an application
        tsconfig: false,
        write: false,
        onLog: (level, log) => {
          if (level === 'warn') {
            warnings.push(log.message);
          }
        },
      });

      expect(warnings).toEqual([]);
      expect(output).toHaveLength(1);

      const [chunk] = output;

      // everything is inlined: nothing is left for the browser to resolve, a Node builtin least of all
      expect(chunk.imports).toEqual([]);
      expect(chunk.dynamicImports).toEqual([]);
      expect(chunk.code).not.toMatch(/\bnode:/);
      expect(chunk.code).not.toMatch(/\brequire\(/);

      const packages = [...new Set(chunk.moduleIds.filter((id) => id.startsWith('/')).map((id) => packageOf(`file://${id}`)))];

      // the umbrella entry and the client, nothing of core, di or logger
      expect(packages.filter((name) => name === 'vercube' || name.startsWith('@vercube/')).toSorted()).toEqual([
        '@vercube/client',
        'vercube',
      ]);
      expect(chunk.code).toContain('createClient');
    },
    TIMEOUT,
  );
});
