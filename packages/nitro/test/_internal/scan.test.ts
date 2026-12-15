import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanDir as scanDirCore } from '@vercube/scan';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ignorePatterns, scanDir, scanFiles } from '../../src/_internal/scan';

vi.mock('@vercube/scan', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vercube/scan')>();
  return {
    ...actual,
    scanDir: vi.fn(actual.scanDir),
    scanFiles: vi.fn(actual.scanFiles),
  };
});

function makeMockNitro(scanDirs: string[]) {
  return {
    options: { scanDirs },
    logger: { warn: vi.fn() },
  } as any;
}

describe('scanDir', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = join(tmpdir(), `vercube-scan-test-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
    vi.mocked(scanDirCore).mockClear();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should return empty array for empty directory', async () => {
    const nitro = makeMockNitro([tmpDir]);
    const result = await scanDir(nitro, tmpDir, 'routes');
    expect(result).toEqual([]);
  });

  it('should find ts files in subdirectory', async () => {
    const routesDir = join(tmpDir, 'routes');
    mkdirSync(routesDir);
    writeFileSync(join(routesDir, 'FooController.ts'), '');

    const nitro = makeMockNitro([tmpDir]);
    const result = await scanDir(nitro, tmpDir, 'routes');
    expect(result).toHaveLength(1);
    expect(result[0].path).toBe('FooController.ts');
    expect(result[0].fullPath).toContain('FooController.ts');
  });

  it('should find multiple files and sort them', async () => {
    const routesDir = join(tmpDir, 'routes');
    mkdirSync(routesDir);
    writeFileSync(join(routesDir, 'ZController.ts'), '');
    writeFileSync(join(routesDir, 'AController.ts'), '');

    const nitro = makeMockNitro([tmpDir]);
    const result = await scanDir(nitro, tmpDir, 'routes');
    expect(result).toHaveLength(2);
    expect(result[0].path).toBe('AController.ts');
    expect(result[1].path).toBe('ZController.ts');
  });

  it('should forward nitro logger when scanDir warns on ENOTDIR', async () => {
    vi.mocked(scanDirCore).mockImplementationOnce(async (dir, name, logger) => {
      logger?.warn(`Ignoring \`${join(dir, name)}\`. It must be a directory.`);
      return [];
    });

    const nitro = makeMockNitro([tmpDir]);
    const result = await scanDir(nitro, tmpDir, 'routes');
    expect(result).toEqual([]);
    expect(scanDirCore).toHaveBeenCalledWith(tmpDir, 'routes', nitro.logger);
    expect(nitro.logger.warn).toHaveBeenCalledWith(expect.stringContaining('routes'));
  });

  it('should re-throw errors from scanDir', async () => {
    const error = new Error('some other error');
    vi.mocked(scanDirCore).mockRejectedValueOnce(error);

    const nitro = makeMockNitro([tmpDir]);
    await expect(scanDir(nitro, tmpDir, 'routes')).rejects.toThrow('some other error');
  });

  it('should find files with various extensions', async () => {
    const apiDir = join(tmpDir, 'api');
    mkdirSync(apiDir);
    writeFileSync(join(apiDir, 'route.ts'), '');
    writeFileSync(join(apiDir, 'handler.js'), '');
    writeFileSync(join(apiDir, 'other.mts'), '');

    const nitro = makeMockNitro([tmpDir]);
    const result = await scanDir(nitro, tmpDir, 'api');
    expect(result).toHaveLength(3);
  });
});

describe('scanFiles', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = join(tmpdir(), `vercube-scan-test-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should scan across multiple scanDirs', async () => {
    const dir1 = join(tmpDir, 'dir1');
    const dir2 = join(tmpDir, 'dir2');
    mkdirSync(join(dir1, 'routes'), { recursive: true });
    mkdirSync(join(dir2, 'routes'), { recursive: true });
    writeFileSync(join(dir1, 'routes', 'A.ts'), '');
    writeFileSync(join(dir2, 'routes', 'B.ts'), '');

    const nitro = makeMockNitro([dir1, dir2]);
    const result = await scanFiles(nitro, 'routes');
    expect(result).toHaveLength(2);
  });

  it('should return empty array when no files found', async () => {
    const nitro = makeMockNitro([tmpDir]);
    const result = await scanFiles(nitro, 'routes');
    expect(result).toEqual([]);
  });
});

describe('ignorePatterns', () => {
  // Nitro hands out its directories resolved, with a trailing slash
  it('is relative to the scan directory, whatever the server directory is called', () => {
    for (const name of ['src', 'server', 'app/backend']) {
      const nitro = makeMockNitro([`/project/${name}/`]);

      expect(ignorePatterns(nitro, [{ fullPath: `/project/${name}/routes/FooController.ts` }])).toEqual([
        'routes/FooController.ts',
      ]);
    }
  });

  it('keeps a src segment that is below the scan directory', () => {
    const nitro = makeMockNitro(['/project/src/']);

    expect(ignorePatterns(nitro, [{ fullPath: '/project/src/routes/src/FooController.ts' }])).toEqual([
      'routes/src/FooController.ts',
    ]);
  });

  it('gives one pattern for each scan directory that holds the file', () => {
    const nitro = makeMockNitro(['/project/server/', '/project/', '/elsewhere/']);

    expect(ignorePatterns(nitro, [{ fullPath: '/project/server/middleware/Auth.ts' }])).toEqual([
      'middleware/Auth.ts',
      'server/middleware/Auth.ts',
    ]);
  });

  it('gives nothing for a file outside every scan directory', () => {
    const nitro = makeMockNitro(['/project/server/', '/project/server2/sub/']);

    expect(ignorePatterns(nitro, [{ fullPath: '/project/shared/Auth.ts' }])).toEqual([]);
    expect(ignorePatterns(nitro, [{ fullPath: '/project/server2/Auth.ts' }])).toEqual([]);
  });

  it('keeps a directory whose name only starts with two dots', () => {
    const nitro = makeMockNitro(['/project/server/']);

    expect(ignorePatterns(nitro, [{ fullPath: '/project/server/..routes/FooController.ts' }])).toEqual([
      '..routes/FooController.ts',
    ]);
  });

  // Nitro reads the list as globs: unescaped, `(admin)` matches nothing and `[id]` matches `i.ts` and `d.ts`
  it.skipIf(process.platform === 'win32')('escapes the glob characters of a path', () => {
    const nitro = makeMockNitro(['/project/server/']);

    expect(ignorePatterns(nitro, [{ fullPath: '/project/server/routes/(admin)/[id].ts' }])).toEqual([
      String.raw`routes/\(admin\)/\[id\].ts`,
    ]);
  });
});
