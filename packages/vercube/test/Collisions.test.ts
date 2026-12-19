import { describe, expect, it } from 'vitest';
import { runScript } from './Utils';

interface Collision {
  name: string;
  packages: string[];
  kind: string;
  sameBinding: boolean;
  resolvedBy?: string;
}

interface Report {
  packages: string[];
  collisions: Collision[];
  stale: string[];
  unresolved: unknown[];
}

const run = (...args: string[]): { status: number | null; report: Report } => {
  const { status, stdout } = runScript('collisions.mjs', ['--json', ...args]);

  return { status, report: JSON.parse(stdout) as Report };
};

/**
 * scripts/umbrella/collisions.mjs compares the values and the declarations of
 * the packages merged into the root entry. `export *` drops a name that two of
 * them export as different bindings, and for a type nothing at run time would
 * ever tell.
 */
describe('collisions in the root entry', () => {
  it('has no collision without an explicit re-export', () => {
    const { status, report } = run();
    const open = report.collisions.filter((collision) => !collision.sameBinding && !collision.resolvedBy);

    // a name listed here needs a decision: see ROOT_EXPLICIT in scripts/umbrella/exports.mjs
    expect(open.map((collision) => `${collision.name} (${collision.packages.join(', ')})`)).toEqual([]);
    expect(report.stale).toEqual([]);
    // every declaration could be read completely
    expect(report.unresolved).toEqual([]);
    expect(status).toBe(0);
  });

  it('merges core, di and logger', () => {
    expect(run().report.packages).toEqual(['@vercube/core', '@vercube/di', '@vercube/logger']);
  });

  it('resolves defineErrorCatalog to the one of di', () => {
    const collision = run().report.collisions.find((candidate) => candidate.name === 'defineErrorCatalog');

    expect(collision).toMatchObject({ kind: 'value', sameBinding: false, resolvedBy: '@vercube/di' });
  });

  it('exits 1 on a real collision nobody decided', () => {
    // the same packages without the explicit list: core has di's, logger has evlog's
    const { status, report } = run('core', 'logger');

    expect(status).toBe(1);
    expect(report.collisions.filter((collision) => !collision.sameBinding).map((collision) => collision.name)).toEqual([
      'defineErrorCatalog',
    ]);
  });

  it('does not count a name two packages re-export from the same place', () => {
    const { status, report } = run('core', 'di');

    // core re-exports part of di: the same bindings, which `export *` keeps
    expect(report.collisions.length).toBeGreaterThan(0);
    expect(report.collisions.every((collision) => collision.sameBinding)).toBe(true);
    expect(status).toBe(0);
  });
});
