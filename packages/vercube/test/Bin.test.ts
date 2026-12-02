import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PACKAGE, REPO, TIMEOUT } from './Utils';

const manifest = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8')) as {
  version: string;
  bin: Record<string, string>;
  files: string[];
};
const cli = JSON.parse(readFileSync(join(REPO, 'packages/cli/package.json'), 'utf8')) as { bin: Record<string, string> };

/**
 * The `vercube` command of the umbrella package (bin/vercube.mjs). It is run
 * the way a package manager links it: as a file of the installed package, here
 * a copy in a project of its own, so what `@vercube/cli` resolves to is what
 * each test puts into that project's node_modules.
 */
describe('the vercube command', () => {
  let project: string;

  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  };

  /** Installs a package that is nothing but one module. */
  const install = (name: string, code: string): void => {
    write(`node_modules/${name}/package.json`, JSON.stringify({ name, type: 'module', exports: './index.mjs' }));
    write(`node_modules/${name}/index.mjs`, code);
  };

  const run = (...args: string[]): { status: number | null; stdout: string; stderr: string } => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [join(project, 'node_modules/vercube/bin/vercube.mjs'), ...args],
      {
        cwd: project,
        encoding: 'utf8',
        timeout: TIMEOUT,
      },
    );

    return { status, stdout, stderr };
  };

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'vercube-bin-'));
    mkdirSync(join(project, 'node_modules/vercube/bin'), { recursive: true });
    copyFileSync(join(PACKAGE, manifest.bin.vercube), join(project, 'node_modules/vercube/bin/vercube.mjs'));
    write('node_modules/vercube/package.json', JSON.stringify({ name: 'vercube', version: manifest.version, type: 'module' }));
  });

  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  it('has the name of the command of @vercube/cli, and is published and executable', () => {
    expect(Object.keys(manifest.bin)).toEqual(Object.keys(cli.bin));
    expect(manifest.files).toContain('bin');
    expect(statSync(join(PACKAGE, manifest.bin.vercube)).mode & 0o111).not.toBe(0);
  });

  it('says what to install when @vercube/cli is missing, and exits 1', () => {
    const { status, stdout, stderr } = run('--help');

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('The vercube command needs @vercube/cli, which is not installed');
    // at the version of this package: a newer command line would bring a second core
    expect(stderr).toContain(`pnpm add -D @vercube/cli@${manifest.version}`);
    expect(stderr).toContain('pnpm create vercube');
    // the hint, not a stack trace
    expect(stderr).not.toContain('ERR_MODULE_NOT_FOUND');
  });

  it('runs the command line of @vercube/cli with the arguments it was given', () => {
    install('@vercube/cli', `console.log('cli ' + process.argv.slice(2).join(' '));`);

    expect(run('dev', '--port', '4000')).toEqual({ status: 0, stdout: 'cli dev --port 4000\n', stderr: '' });
  });

  it('keeps the exit code the command line sets', () => {
    install('@vercube/cli', `process.exitCode = 3;`);

    expect(run().status).toBe(3);
  });

  it('lets an error of the command line through as it is', () => {
    install('@vercube/cli', `throw new TypeError('the config is broken');`);

    const { status, stderr } = run('build');

    expect(status).toBe(1);
    expect(stderr).toContain('TypeError: the config is broken');
    expect(stderr).not.toContain('pnpm add -D @vercube/cli');
  });

  it('does not take a missing dependency of @vercube/cli for a missing @vercube/cli', () => {
    // the message of this error names @vercube/cli too, as the importer
    install('@vercube/cli', `import 'citty';`);

    const { status, stderr } = run('--help');

    expect(status).toBe(1);
    expect(stderr).toContain("Cannot find package 'citty'");
    expect(stderr).toContain('@vercube/cli');
    expect(stderr).not.toContain('pnpm add -D @vercube/cli');
  });
});
