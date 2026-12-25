import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { build } from '../src/Bundlers/Rolldown/Build';
import type { ConfigTypes } from '@vercube/core';

describe('build()', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vercube-build-'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
    writeFileSync(join(root, 'tsconfig.json'), '{}');
    writeFileSync(
      join(root, 'src/index.ts'),
      `export const isProduction: boolean = process.env.NODE_ENV === 'production';
export const same: boolean = process.env['NODE_ENV'] === 'production';
`,
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * Builds the project of the test.
   *
   * @param options - Build options to add
   * @returns The code of the entry
   */
  const bundle = async (options: ConfigTypes.BuildOptions = {}): Promise<string> => {
    await build({ root, dts: false, entry: join(root, 'src/index.ts'), output: { dir: 'dist' }, ...options });

    return readFileSync(join(root, 'dist/index.mjs'), 'utf8');
  };

  it('leaves NODE_ENV to the process the application runs in', async () => {
    const code = await bundle();

    expect(code.match(/process\.env\.NODE_ENV === "production"/g)).toHaveLength(2);
    expect(code).not.toContain('development');
  });

  it('writes the value the project defines', async () => {
    const define = { 'process.env.NODE_ENV': '"production"' };

    expect(await bundle({ rolldownConfig: { transform: { define } } })).toContain('const isProduction = true');
    expect(await bundle({ define })).toContain('const isProduction = true');
  });
});
