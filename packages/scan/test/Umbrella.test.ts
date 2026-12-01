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

function manifest(content: Record<string, unknown>, directory = root): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify(content));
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
  it('looks in dependencies, devDependencies, peerDependencies and optionalDependencies', () => {
    manifest({
      dependencies: { a: '1' },
      devDependencies: { b: '1' },
      peerDependencies: { c: '1' },
      optionalDependencies: { d: '1' },
    });

    expect(['a', 'b', 'c', 'd', 'e'].map((name) => dependsOn(root, name))).toEqual([true, true, true, true, false]);
  });

  it('reads the package.json that brings the framework, which can be above the root', () => {
    const app = join(root, 'apps/api');

    manifest({ devDependencies: { vercube: '1.6.0', '@vercube/client': '1.6.0' } });
    manifest({ name: 'api', dependencies: { zod: '4' } }, app);

    expect(dependsOn(app, 'vercube')).toBe(true);
    expect(dependsOn(app, '@vercube/client')).toBe(true);
    // decided by one package.json: the application's own is not the one that brings the framework
    expect(dependsOn(app, 'zod')).toBe(false);
  });

  it('reads the own package.json of a project no directory above brings the framework into', () => {
    manifest({ devDependencies: { '@vercube/client': '1.6.0' } });

    expect(dependsOn(root, '@vercube/client')).toBe(true);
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

  describe('in a workspace that declares vercube in its root, with the application in apps/api', () => {
    let app: string;

    beforeEach(() => {
      app = join(root, 'apps/api');

      // what `pnpm add -w vercube` leaves: the framework is a dependency of the workspace root
      manifest({ name: 'workspace', private: true, dependencies: { vercube: '1.6.0' } });
      writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
      manifest({ name: 'api', private: true, devDependencies: { vite: '^8.0.0' } }, app);
    });

    it('names the modules by their subpath of vercube, which is what resolves from apps/api', () => {
      // read from apps/api/package.json alone, this kept `@vercube/core`: the build
      // passed and the server it wrote died with ERR_MODULE_NOT_FOUND
      const name = frameworkModuleNames(app);

      expect(name('@vercube/core')).toBe('vercube/core');
      expect(name('@vercube/client')).toBe('vercube/client');
    });

    it('reads what vercube mirrors from where it is installed, above the application', () => {
      installUmbrella(['./core']);

      const name = frameworkModuleNames(app);

      expect(name('@vercube/core')).toBe('vercube/core');
      expect(name('@vercube/devkit')).toBe('@vercube/devkit');
    });

    it('goes by the nearest package.json that lists the framework', () => {
      // an application on the scoped packages inside a workspace whose root has vercube
      manifest({ name: 'api', dependencies: { '@vercube/core': '1.6.0' } }, app);

      expect(frameworkModuleNames(app)('@vercube/core')).toBe('@vercube/core');
      expect(frameworkModuleNames(app)('@vercube/client')).toBe('@vercube/client');

      // and the other way around
      manifest({ name: 'workspace', dependencies: { '@vercube/core': '1.6.0' } });
      manifest({ name: 'api', optionalDependencies: { vercube: '1.6.0' } }, app);

      expect(frameworkModuleNames(app)('@vercube/core')).toBe('vercube/core');
    });

    it('passes over a package.json on the way that does not parse, or is no object', () => {
      const nested = join(app, 'src/server');

      mkdirSync(nested, { recursive: true });
      writeFileSync(join(app, 'package.json'), '{ "name": ');
      writeFileSync(join(nested, 'package.json'), 'null');

      expect(frameworkModuleNames(nested)('@vercube/core')).toBe('vercube/core');
    });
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
