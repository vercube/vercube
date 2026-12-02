import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'pathe';
import { afterEach, describe, expect, it } from 'vitest';
import { isVercubeApp, listedRange } from '../../src/Recipes/Manifest';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function directory(manifest?: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'vercube-cli-manifest-'));

  dirs.push(dir);
  mkdirSync(dir, { recursive: true });

  if (manifest) {
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
  }

  return dir;
}

/** The four lists `@vercube/scan` reads for the build. */
const FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

describe('listedRange', () => {
  it('should find a package in each list a package.json has', () => {
    for (const field of FIELDS) {
      expect(listedRange({ [field]: { vercube: '^1.6.0' } }, 'vercube')).toBe('^1.6.0');
    }
  });

  it('should find nothing for a package that is not listed, or a list that is no object', () => {
    expect(listedRange({ dependencies: { express: '^5.0.0' } }, 'vercube')).toBeUndefined();
    expect(listedRange({ dependencies: null, bundledDependencies: ['vercube'] }, 'vercube')).toBeUndefined();
  });
});

describe('isVercubeApp', () => {
  it('should take a directory that lists @vercube/core or vercube for an application, in any of the four lists', () => {
    // dependencies and devDependencies only, before: a workspace member with
    // the framework as a peer was passed over, and `vercube add` went for apps/api
    for (const field of FIELDS) {
      expect(isVercubeApp(directory({ [field]: { '@vercube/core': '1.6.0' } }))).toBe(true);
      expect(isVercubeApp(directory({ [field]: { vercube: '1.6.0' } }))).toBe(true);
    }
  });

  it('should not take anything else for one', () => {
    expect(isVercubeApp(directory())).toBe(false);
    expect(isVercubeApp(directory({ dependencies: { express: '^5.0.0', 'vercube-plugin': '1.0.0' } }))).toBe(false);
  });
});
