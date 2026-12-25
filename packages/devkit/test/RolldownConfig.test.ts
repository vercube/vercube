import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getRolldownConfig } from '../src/Bundlers/Rolldown/Config';

describe('getRolldownConfig()', () => {
  let base: string | undefined;

  afterEach(() => {
    if (base) {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it.each(['plain', 'c# app', '100%', 'what?'])(
    'reads the package.json of a project in a directory called "%s"',
    async (name) => {
      base = mkdtempSync(join(tmpdir(), 'vercube-devkit-'));

      const root = join(base, name);

      mkdirSync(root);
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', dependencies: { 'left-pad': '1.0.0' } }));

      const config = await getRolldownConfig({ root });
      const external = config.external as (string | RegExp)[];

      expect(external.some((entry) => entry instanceof RegExp && entry.test('left-pad/lib'))).toBe(true);
    },
  );
});
