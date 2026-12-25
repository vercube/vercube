import { beforeAll, describe, expect, it } from 'vitest';
import { mirroredEntries, readReport, REPORT, runNode, TIMEOUT } from './Utils';

interface Compared {
  /** `Object.keys()` of the `vercube/*` module */
  umbrella: string[];
  /** `Object.keys()` of the `@vercube/*` module */
  scoped: string[];
  /** names whose value is not the very same object in both modules */
  different: string[];
}

interface ComparedRoot {
  /** `Object.keys()` of `vercube` */
  umbrella: string[];
  /** every name core, di and logger export */
  merged: string[];
  /** names whose value is not the object the owning package exports */
  different: string[];
  /** the packages whose `defineErrorCatalog` the root entry exports */
  defineErrorCatalog: string;
}

const entries = mirroredEntries();
const ROOT = ['@vercube/core', '@vercube/di', '@vercube/logger'];

describe('parity with the scoped packages', () => {
  let compared: Record<string, Compared>;
  let root: ComparedRoot;

  beforeAll(() => {
    // one process for all of them: every entry and its source, imported by Node itself
    const result = runNode(`${REPORT}
      const compared = {};

      for (const { specifier, source } of ${JSON.stringify(entries)}) {
        const umbrella = await import(specifier);
        const scoped = await import(source);

        compared[specifier] = {
          umbrella: Object.keys(umbrella),
          scoped: Object.keys(scoped),
          different: Object.keys(scoped).filter((name) => umbrella[name] !== scoped[name]),
        };
      }

      const umbrella = await import('vercube');
      const sources = await Promise.all(${JSON.stringify(ROOT)}.map((name) => import(name)));
      const [core, di, logger] = sources;
      const merged = [...new Set(sources.flatMap((source) => Object.keys(source)))];
      // a name is the same object as in the first package that has it; the
      // explicit re-export decides the one name where they disagree
      const owner = (name) => (name === 'defineErrorCatalog' ? di : sources.find((source) => name in source));

      report({
        compared,
        root: {
          umbrella: Object.keys(umbrella),
          merged,
          different: merged.filter((name) => umbrella[name] !== owner(name)[name]),
          defineErrorCatalog:
            (umbrella.defineErrorCatalog === di.defineErrorCatalog ? 'di' : 'other') +
            (umbrella.defineErrorCatalog === core.defineErrorCatalog ? ', core' : '') +
            (umbrella.defineErrorCatalog === logger.defineErrorCatalog ? ', logger' : ''),
        },
      });
    `);

    ({ compared, root } = readReport<{ compared: Record<string, Compared>; root: ComparedRoot }>(result));
  }, TIMEOUT);

  it('mirrors something', () => {
    // the list comes from the workspace packages, never from the umbrella's own map
    expect(entries.length).toBeGreaterThan(40);
    expect(entries.map((entry) => entry.specifier)).toEqual(
      expect.arrayContaining(['vercube/queue', 'vercube/queue/strategies/BullMQStrategy', 'vercube/client', 'vercube/schema']),
    );
  });

  it.each(entries)('$specifier exports what $source exports', ({ specifier }) => {
    expect(compared[specifier].umbrella.toSorted()).toEqual(compared[specifier].scoped.toSorted());
    expect(compared[specifier].scoped.length).toBeGreaterThan(0);
  });

  it.each(entries)('$specifier exports the same objects as $source', ({ specifier }) => {
    // identity, not equality: the container resolves by class identity
    expect(compared[specifier].different).toEqual([]);
  });

  it('mirrors a default export', () => {
    const withDefault = entries.filter((entry) => entry.hasDefault);

    expect(withDefault.map((entry) => entry.specifier)).toContain('vercube/nitro/runtime/handler');

    for (const { specifier } of withDefault) {
      expect(compared[specifier].umbrella).toContain('default');
    }
  });

  it('the root entry exports every name of core, di and logger', () => {
    // `export *` leaves a name out without a word when two packages disagree on
    // it, so a new collision shows up here as a missing name
    expect(root.umbrella.toSorted()).toEqual(root.merged.toSorted());
    expect(root.different).toEqual([]);
  });

  it('the root entry takes defineErrorCatalog from di', () => {
    expect(root.defineErrorCatalog).toBe('di, core');
  });
});
