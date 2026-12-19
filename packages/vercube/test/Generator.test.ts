import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runScript } from './Utils';

type Manifest = Record<string, any>;

/**
 * The generator (scripts/umbrella/generate.mjs) against this repository, and
 * against a small workspace of its own to see the check fail: a check that has
 * never been seen red proves nothing.
 */
describe('the generator', () => {
  it('finds the committed entries and exports map in sync with the workspace packages', () => {
    const { status, stdout, stderr } = runScript('generate.mjs', ['--check']);

    // on a failure the output says what differs and how to fix it
    expect(`${stdout}${stderr}`.trim()).toBe(
      'vercube: the entries, the exports map and the commands mirror the workspace packages',
    );
    expect(status).toBe(0);
  });

  describe('in a workspace of its own', () => {
    let repo: string;

    const file = (path: string): string => join(repo, path);

    const write = (path: string, content: string): void => {
      mkdirSync(dirname(file(path)), { recursive: true });
      writeFileSync(file(path), content);
    };

    const readManifest = (dir: string): Manifest =>
      JSON.parse(readFileSync(file(`packages/${dir}/package.json`), 'utf8')) as Manifest;

    const writeManifest = (dir: string, manifest: Manifest): void =>
      write(`packages/${dir}/package.json`, `${JSON.stringify(manifest, null, 2)}\n`);

    const edit = (dir: string, change: (manifest: Manifest) => void): void => {
      const manifest = readManifest(dir);

      change(manifest);
      writeManifest(dir, manifest);
    };

    /** A built package: every export target exists. */
    const addPackage = (dir: string, manifest: Manifest, sources: Record<string, string> = {}): void => {
      writeManifest(dir, manifest);

      for (const target of Object.values<string>(manifest.exports ?? {})) {
        if (target.endsWith('.mjs')) {
          write(`packages/${dir}/${target}`, sources[target] ?? 'export const value = 1;\n');
        }
      }
    };

    const generate = (...args: string[]): { status: number | null; output: string } => {
      const { status, stdout, stderr } = runScript('generate.mjs', ['--repo', repo, ...args]);

      return { status, output: `${stdout}${stderr}` };
    };

    beforeEach(() => {
      repo = mkdtempSync(join(tmpdir(), 'vercube-generator-'));

      for (const name of ['core', 'di', 'logger']) {
        addPackage(name, { name: `@vercube/${name}`, exports: { '.': './dist/index.mjs', './package.json': './package.json' } });
      }

      addPackage(
        'extra',
        {
          name: '@vercube/extra',
          exports: {
            '.': './dist/index.mjs',
            './drivers/FancyDriver': './dist/Drivers/FancyDriver.mjs',
            './handler': './dist/Handler.mjs',
            './package.json': './package.json',
          },
        },
        { './dist/Handler.mjs': 'const handler = () => {};\nexport { handler as default, handler };\n' },
      );
      // its root export is its binary
      addPackage('tool', {
        name: '@vercube/tool',
        bin: { tool: './dist/index.mjs' },
        exports: { '.': './dist/index.mjs', './api': './dist/api.mjs' },
      });
      // excluded by name, and a private package
      addPackage('scan', { name: '@vercube/scan', exports: { '.': './dist/index.mjs' } });
      addPackage('internal', { name: '@vercube/internal', private: true, exports: { '.': './dist/index.mjs' } });
      writeManifest('vercube', {
        name: 'vercube',
        exports: {},
        dependencies: {
          '@vercube/core': 'workspace:*',
          '@vercube/di': 'workspace:*',
          '@vercube/logger': 'workspace:*',
          '@vercube/extra': 'workspace:*',
        },
        devDependencies: { '@vercube/tool': 'workspace:*' },
        peerDependencies: { '@vercube/tool': 'workspace:^' },
        peerDependenciesMeta: { '@vercube/tool': { optional: true } },
      });

      expect(generate()).toEqual({ status: 0, output: 'vercube: wrote 8 entries and the exports map\n' });
    });

    afterEach(() => {
      rmSync(repo, { recursive: true, force: true });
    });

    it('writes an entry per export and the exports map', () => {
      expect(readManifest('vercube').exports).toEqual({
        '.': './dist/index.mjs',
        './core': './dist/core.mjs',
        './di': './dist/di.mjs',
        './extra': './dist/extra.mjs',
        './extra/drivers/FancyDriver': './dist/extra/drivers/FancyDriver.mjs',
        './extra/handler': './dist/extra/handler.mjs',
        './logger': './dist/logger.mjs',
        './tool/api': './dist/tool/api.mjs',
        './package.json': './package.json',
      });
      expect(Object.keys(readManifest('vercube').exports)).toEqual([
        '.',
        './core',
        './di',
        './extra',
        './extra/drivers/FancyDriver',
        './extra/handler',
        './logger',
        './tool/api',
        './package.json',
      ]);
      // a subpath keeps its tail, letter for letter
      expect(readFileSync(file('packages/vercube/src/extra/drivers/FancyDriver.ts'), 'utf8')).toBe(
        "// Generated by scripts/umbrella/generate.mjs from the exports of the workspace packages. Do not edit.\nexport * from '@vercube/extra/drivers/FancyDriver';\n",
      );
      expect(generate('--check').status).toBe(0);
    });

    it('merges core, di and logger into the root entry, with the explicit re-export', () => {
      expect(readFileSync(file('packages/vercube/src/index.ts'), 'utf8').split('\n').slice(1)).toEqual([
        "export * from '@vercube/core';",
        "export * from '@vercube/di';",
        "export * from '@vercube/logger';",
        "export { defineErrorCatalog } from '@vercube/di';",
        '',
      ]);
    });

    it('re-exports a default export, which `export *` leaves out', () => {
      expect(readFileSync(file('packages/vercube/src/extra/handler.ts'), 'utf8')).toContain(
        "export * from '@vercube/extra/handler';\nexport { default } from '@vercube/extra/handler';\n",
      );
      expect(readFileSync(file('packages/vercube/src/extra.ts'), 'utf8')).not.toContain('default');
    });

    it('does not mirror a binary, an excluded package or a private one', () => {
      const exports = Object.keys(readManifest('vercube').exports);

      // importing the binary would run the command line
      expect(exports).not.toContain('./tool');
      expect(exports).not.toContain('./scan');
      expect(exports).not.toContain('./internal');
    });

    it('fails the check when a package adds an export', () => {
      edit('extra', (manifest) => {
        manifest.exports['./added'] = './dist/Added.mjs';
      });
      write('packages/extra/dist/Added.mjs', 'export const added = 1;\n');

      const { status, output } = generate('--check');

      expect(status).toBe(1);
      expect(output).toContain('src/extra/added.ts is missing');
      expect(output).toContain('the export "./extra/added" is missing from package.json');
      expect(output).toContain('run `pnpm --filter vercube generate` and commit the result');
      // and the check writes nothing
      expect(readManifest('vercube').exports['./extra/added']).toBeUndefined();

      expect(generate().status).toBe(0);
      expect(generate('--check').status).toBe(0);
      expect(readManifest('vercube').exports['./extra/added']).toBe('./dist/extra/added.mjs');
    });

    it('fails the check when a package removes an export', () => {
      edit('extra', (manifest) => {
        delete manifest.exports['./drivers/FancyDriver'];
      });

      const { status, output } = generate('--check');

      expect(status).toBe(1);
      expect(output).toContain('src/extra/drivers/FancyDriver.ts mirrors nothing any more');
      expect(output).toContain('the export "./extra/drivers/FancyDriver" of package.json mirrors nothing any more');

      // writing removes the entry that mirrors nothing
      expect(generate().status).toBe(0);
      expect(() => readFileSync(file('packages/vercube/src/extra/drivers/FancyDriver.ts'))).toThrow();
      expect(generate('--check').status).toBe(0);
    });

    it('fails the check when a package gets a default export', () => {
      write('packages/extra/dist/index.mjs', 'export default function main() {}\n');

      const { status, output } = generate('--check');

      expect(status).toBe(1);
      expect(output).toContain('src/extra.ts is not what the generator writes');
    });

    it('fails the check when an entry or the exports map was edited by hand', () => {
      write('packages/vercube/src/core.ts', "export * from '@vercube/core';\nexport const extra = 1;\n");
      edit('vercube', (manifest) => {
        manifest.exports['./di'] = './dist/elsewhere.mjs';
      });

      const { status, output } = generate('--check');

      expect(status).toBe(1);
      expect(output).toContain('src/core.ts is not what the generator writes');
      expect(output).toContain('the export "./di" of package.json should be "./dist/di.mjs"');
    });

    it('fails when a new package is neither a dependency nor an optional peer', () => {
      addPackage('fresh', { name: '@vercube/fresh', exports: { '.': './dist/index.mjs' } });

      // which of the two is a decision, so writing does not take it
      const { status, output } = generate();

      expect(status).toBe(1);
      expect(output).toContain(
        '@vercube/fresh is mirrored but is neither a dependency nor an optional peer dependency of vercube',
      );

      edit('vercube', (manifest) => {
        manifest.peerDependencies['@vercube/fresh'] = 'workspace:^';
      });
      expect(generate('--check').output).toContain('the peer dependency @vercube/fresh is not marked optional');

      edit('vercube', (manifest) => {
        manifest.peerDependenciesMeta['@vercube/fresh'] = { optional: true };
      });
      expect(generate('--check').output).toContain('the optional peer @vercube/fresh also has to be a devDependency');

      edit('vercube', (manifest) => {
        manifest.devDependencies['@vercube/fresh'] = 'workspace:*';
      });
      expect(generate('--check').status).toBe(0);
    });

    describe('with a package whose command is forwarded', () => {
      const COMMAND = "#!/usr/bin/env node\nawait import('@vercube/cli');\n";

      beforeEach(() => {
        // its only export is its binary, so nothing of it is mirrored
        addPackage('cli', { name: '@vercube/cli', bin: { vercube: './dist/index.mjs' }, exports: { '.': './dist/index.mjs' } });
        edit('vercube', (manifest) => {
          manifest.files = ['dist', 'bin'];
          manifest.devDependencies['@vercube/cli'] = 'workspace:*';
          manifest.peerDependencies['@vercube/cli'] = 'workspace:^';
          manifest.peerDependenciesMeta['@vercube/cli'] = { optional: true };
        });
        write('packages/vercube/bin/vercube.mjs', COMMAND);
      });

      it('writes the command into the bin map and leaves its file alone', () => {
        expect(generate('--check').output).toContain(
          'the command "vercube" of package.json ("bin") should be "./bin/vercube.mjs"',
        );
        expect(generate().status).toBe(0);
        expect(readManifest('vercube').bin).toEqual({ vercube: './bin/vercube.mjs' });
        // written by hand: the generator owns `src`, not `bin`
        expect(readFileSync(file('packages/vercube/bin/vercube.mjs'), 'utf8')).toBe(COMMAND);
        expect(generate('--check').status).toBe(0);
        // and no entry: importing the package runs its command line
        expect(Object.keys(readManifest('vercube').exports)).not.toContain('./cli');
      });

      it('fails when the file of the command is missing, and writing does not make one up', () => {
        rmSync(file('packages/vercube/bin/vercube.mjs'));

        const { status, output } = generate();

        expect(status).toBe(1);
        expect(output).toContain('bin/vercube.mjs is missing: @vercube/cli has the command "vercube", which vercube forwards');
      });

      it('fails when the file is not a command that forwards to the package', () => {
        generate();
        write('packages/vercube/bin/vercube.mjs', "await import('@vercube/cli');\n");
        expect(generate('--check').output).toContain('bin/vercube.mjs has to start with "#!/usr/bin/env node"');

        write('packages/vercube/bin/vercube.mjs', "#!/usr/bin/env node\nconsole.log('hello');\n");
        expect(generate('--check').output).toContain(
          "bin/vercube.mjs has to forward to its package with `await import('@vercube/cli')`",
        );
      });

      it('fails when the package gets a command vercube does not forward, or renames one', () => {
        generate();
        edit('cli', (manifest) => {
          manifest.bin = { vc: './dist/index.mjs' };
        });

        const { status, output } = generate('--check');

        expect(status).toBe(1);
        expect(output).toContain('the command "vc" of package.json ("bin") should be "./bin/vc.mjs"');
        expect(output).toContain('the command "vercube" of package.json ("bin") forwards to no package any more');
        expect(output).toContain('bin/vc.mjs is missing');
        expect(output).toContain('bin/vercube.mjs is not the command of a forwarded package');
      });

      it('fails when the commands would not be published, or their package not installed in the workspace', () => {
        generate();
        edit('vercube', (manifest) => {
          manifest.files = ['dist'];
          delete manifest.devDependencies['@vercube/cli'];
        });

        const { status, output } = generate('--check');

        expect(status).toBe(1);
        expect(output).toContain('"files" of package.json has to list "bin"');
        expect(output).toContain('@vercube/cli owns the command "vercube", so it also has to be a devDependency');

        edit('vercube', (manifest) => {
          delete manifest.peerDependencies['@vercube/cli'];
          delete manifest.peerDependenciesMeta['@vercube/cli'];
        });
        expect(generate('--check').output).toContain(
          '@vercube/cli owns the command "vercube", so it has to be a dependency or an optional peer',
        );
      });

      it('drops the bin map when no package has a command to forward', () => {
        generate();
        rmSync(file('packages/cli'), { recursive: true });
        rmSync(file('packages/vercube/bin'), { recursive: true });
        edit('vercube', (manifest) => {
          delete manifest.devDependencies['@vercube/cli'];
          delete manifest.peerDependencies['@vercube/cli'];
          delete manifest.peerDependenciesMeta['@vercube/cli'];
        });

        expect(generate('--check').output).toContain(
          'the command "vercube" of package.json ("bin") forwards to no package any more',
        );
        expect(generate().status).toBe(0);
        expect(readManifest('vercube').bin).toBeUndefined();
      });
    });

    it('fails when the dependency split names a package that is not mirrored', () => {
      edit('vercube', (manifest) => {
        manifest.dependencies['@vercube/gone'] = 'workspace:*';
        manifest.peerDependencies['@vercube/core'] = 'workspace:^';
      });

      const { status, output } = generate('--check');

      expect(status).toBe(1);
      expect(output).toContain('@vercube/gone is a dependency of vercube but none of its exports is mirrored');
      expect(output).toContain('@vercube/core is both a dependency and a peer dependency');
    });

    it('fails when a package of the root entry is only a peer', () => {
      edit('vercube', (manifest) => {
        delete manifest.dependencies['@vercube/logger'];
        manifest.peerDependencies['@vercube/logger'] = 'workspace:^';
      });

      expect(generate('--check').output).toContain('@vercube/logger is merged into the root entry, so it has to be a dependency');
    });

    it('refuses a package without an exports map instead of leaving it out', () => {
      writeManifest('legacy', { name: '@vercube/legacy', main: './dist/index.mjs' } as never);

      const missing = generate('--check');

      expect(missing.status).not.toBe(0);
      expect(missing.output).toContain('@vercube/legacy: the umbrella generator needs an "exports" object');

      writeManifest('legacy', { name: '@vercube/legacy', exports: './dist/index.mjs' } as never);

      expect(generate('--check').output).toContain('@vercube/legacy: the umbrella generator needs an "exports" object');
    });

    it.each([
      ['a default re-exported from a chunk', "export { default } from './chunk.mjs';\n"],
      ['a default among other names', 'const handler = 1;\nexport { handler, handler as default };\n'],
      ['a namespace as the default', "export * as default from './chunk.mjs';\n"],
    ])('finds %s', (_name, source) => {
      addPackage('late', { name: '@vercube/late', exports: { '.': './dist/index.mjs' } }, { './dist/index.mjs': source });
      edit('vercube', (manifest) => {
        manifest.dependencies['@vercube/late'] = 'workspace:*';
      });

      expect(generate().status).toBe(0);
      expect(readFileSync(join(repo, 'packages/vercube/src/late.ts'), 'utf8')).toContain(
        "export { default } from '@vercube/late';",
      );
    });

    it('does not take a default imported under another name for a default export', () => {
      addPackage(
        'late',
        { name: '@vercube/late', exports: { '.': './dist/index.mjs' } },
        { './dist/index.mjs': "export { default as handler } from './chunk.mjs';\n" },
      );
      edit('vercube', (manifest) => {
        manifest.dependencies['@vercube/late'] = 'workspace:*';
      });

      expect(generate().status).toBe(0);
      expect(readFileSync(join(repo, 'packages/vercube/src/late.ts'), 'utf8')).not.toContain('default');
    });

    it('does not take code kept in a template string for a default export', () => {
      addPackage(
        'late',
        { name: '@vercube/late', exports: { '.': './dist/index.mjs' } },
        { './dist/index.mjs': 'export const plugin = `\n        export default definePlugin(() => {});\n`;\n' },
      );
      edit('vercube', (manifest) => {
        manifest.dependencies['@vercube/late'] = 'workspace:*';
      });

      expect(generate().status).toBe(0);
      expect(readFileSync(join(repo, 'packages/vercube/src/late.ts'), 'utf8')).not.toContain('default');
    });

    it('refuses an export it does not understand', () => {
      edit('extra', (manifest) => {
        manifest.exports['./drivers/*'] = './dist/Drivers/*.mjs';
      });

      const pattern = generate('--check');

      expect(pattern.status).not.toBe(0);
      expect(pattern.output).toContain('does not understand the pattern export "./drivers/*"');

      edit('extra', (manifest) => {
        delete manifest.exports['./drivers/*'];
        manifest.exports['./nested'] = { node: { import: './dist/index.mjs' } };
      });

      const nested = generate('--check');

      expect(nested.status).not.toBe(0);
      expect(nested.output).toContain('does not understand this export target');

      edit('extra', (manifest) => {
        delete manifest.exports['./nested'];
        manifest.exports['./styles'] = './dist/styles.css';
      });

      const stylesheet = generate('--check');

      expect(stylesheet.status).not.toBe(0);
      expect(stylesheet.output).toContain('only mirrors JavaScript modules, not "./dist/styles.css"');
    });

    it('understands conditions with a types entry', () => {
      edit('extra', (manifest) => {
        manifest.exports['./conditional'] = {
          types: './dist/index.d.mts',
          import: './dist/index.mjs',
          default: './dist/index.mjs',
        };
      });

      expect(generate().status).toBe(0);
      expect(readManifest('vercube').exports['./extra/conditional']).toBe('./dist/extra/conditional.mjs');
    });

    it('asks for a build when a package is not built', () => {
      rmSync(file('packages/extra/dist'), { recursive: true });

      const { status, output } = generate('--check');

      expect(status).not.toBe(0);
      expect(output).toContain('Not built: @vercube/extra');
      expect(output).toContain('Run `pnpm build` first');
    });

    it('refuses a public package that is not a @vercube/* package', () => {
      addPackage('other', { name: 'other-package', exports: { '.': './dist/index.mjs' } });

      const { status, output } = generate('--check');

      expect(status).not.toBe(0);
      expect(output).toContain('other-package: not a @vercube/* package');
    });
  });
});
