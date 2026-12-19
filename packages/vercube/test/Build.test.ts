import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mirroredEntries, PACKAGE } from './Utils';

const manifest = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8')) as { exports: Record<string, string> };
const targets = Object.entries(manifest.exports).filter(([subpath]) => subpath !== './package.json');

/** Every file of `dist`, relative to the package. */
function built(directory: string = 'dist'): string[] {
  return readdirSync(join(PACKAGE, directory), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? built(`${directory}/${entry.name}`) : [`./${directory}/${entry.name}`],
  );
}

describe('the built package', () => {
  it('has an export for the root entry and for every mirrored export', () => {
    expect(targets.map(([subpath]) => subpath)).toEqual(['.', ...mirroredEntries().map((entry) => entry.subpath)]);
  });

  it.each(targets)('%s points to a built module with its declarations', (_subpath, target) => {
    expect(existsSync(join(PACKAGE, target))).toBe(true);
    expect(existsSync(join(PACKAGE, target.replace(/\.mjs$/, '.d.mts')))).toBe(true);
  });

  it('ships nothing but the entries', () => {
    const expected = targets.flatMap(([, target]) => [target, target.replace(/\.mjs$/, '.d.mts')]);

    expect(built().toSorted()).toEqual(expected.toSorted());
  });

  it('never bundles a copy of the framework', () => {
    // A copy would be a second identity of every class in it, and the container
    // resolves by identity. Every file has to be re-exports of `@vercube/*` only.
    for (const file of built()) {
      const lines = readFileSync(join(PACKAGE, file), 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '');

      expect(lines.length, file).toBeGreaterThan(0);

      for (const line of lines) {
        expect(line, file).toMatch(
          /^(export \* from "@vercube\/[^"]+";|(export|import) (\w+|\{ [\w, ]+ \}) from "@vercube\/[^"]+";|export \{[\w, ]*\};)$/,
        );
      }
    }
  });
});
