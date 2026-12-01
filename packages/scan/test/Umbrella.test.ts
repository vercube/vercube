import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dependsOn, frameworkModuleNames } from '../src/Umbrella';

let root: string;

beforeEach(() => {
  root = join(tmpdir(), `vercube-umbrella-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(root, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function manifest(content: Record<string, unknown>): void {
  writeFileSync(join(root, 'package.json'), JSON.stringify(content));
}

/** Installs a `vercube` that exports the given subpaths. */
function installUmbrella(subpaths: string[]): void {
  const directory = join(root, 'node_modules/vercube');

  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: 'vercube',
      exports: {
        ...Object.fromEntries(subpaths.map((subpath) => [subpath, `./dist/${subpath}.mjs`])),
        './package.json': './package.json',
      },
    }),
  );
}

describe('dependsOn', () => {
  it('looks in dependencies, devDependencies and peerDependencies', () => {
    manifest({
      dependencies: { a: '1' },
      devDependencies: { b: '1' },
      peerDependencies: { c: '1' },
      optionalDependencies: { d: '1' },
    });

    expect(['a', 'b', 'c', 'd', 'e'].map((name) => dependsOn(root, name))).toEqual([true, true, true, false, false]);
  });

  it('is false without a package.json, and with one that is not JSON', () => {
    expect(dependsOn(root, 'vercube')).toBe(false);

    writeFileSync(join(root, 'package.json'), '{');

    expect(dependsOn(root, 'vercube')).toBe(false);
  });
});

describe('frameworkModuleNames', () => {
  it('keeps every name in a project that does not depend on vercube', () => {
    manifest({ dependencies: { '@vercube/core': '1.6.0' } });

    const name = frameworkModuleNames(root);

    expect(name('@vercube/core')).toBe('@vercube/core');
    expect(name('@vercube/client')).toBe('@vercube/client');
  });

  it('keeps every name without a package.json', () => {
    expect(frameworkModuleNames(root)('@vercube/core')).toBe('@vercube/core');
  });

  it('names a module by its subpath of vercube, with the tail kept', () => {
    manifest({ dependencies: { vercube: '1.6.0' } });

    const name = frameworkModuleNames(root);

    expect(name('@vercube/core')).toBe('vercube/core');
    expect(name('@vercube/client')).toBe('vercube/client');
    expect(name('@vercube/queue/strategies/MemoryStrategy')).toBe('vercube/queue/strategies/MemoryStrategy');
  });

  it('keeps the scoped name of a package the project lists itself', () => {
    manifest({ dependencies: { vercube: '1.6.0', '@vercube/client': '1.6.0' }, devDependencies: { '@vercube/schema': '1.6.0' } });

    const name = frameworkModuleNames(root);

    expect(name('@vercube/client')).toBe('@vercube/client');
    expect(name('@vercube/schema')).toBe('@vercube/schema');
    expect(name('@vercube/core')).toBe('vercube/core');
  });

  it('leaves everything that is not a module of the framework alone', () => {
    manifest({ devDependencies: { vercube: '1.6.0' } });

    const name = frameworkModuleNames(root);

    expect(name('@acme/rate-limit')).toBe('@acme/rate-limit');
    expect(name('vercube/core')).toBe('vercube/core');
    expect(name('./Errors')).toBe('./Errors');
    expect(name('/app/src/Errors.ts')).toBe('/app/src/Errors.ts');
    expect(name('@vercube')).toBe('@vercube');
  });

  it('keeps a scoped name the installed vercube does not mirror', () => {
    manifest({ dependencies: { vercube: '1.6.0' } });
    installUmbrella(['./core', './queue', './queue/testing']);

    const name = frameworkModuleNames(root);

    expect(name('@vercube/core')).toBe('vercube/core');
    expect(name('@vercube/queue/testing')).toBe('vercube/queue/testing');
    expect(name('@vercube/devkit')).toBe('@vercube/devkit');
    expect(name('@vercube/queue/internal')).toBe('@vercube/queue/internal');
  });
});
