import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'pathe';
import { afterEach, describe, expect, it } from 'vitest';
import { loadUserCommands } from '../src/CommandLoader';
import { getCommandMeta } from '../src/Utils/CommandUtils';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A directory with a config file, or without one. */
function project(config?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'vercube-commands-'));

  dirs.push(dir);

  if (config !== undefined) {
    writeFileSync(join(dir, 'vercube.config.ts'), config);
  }

  return dir;
}

describe('loadUserCommands', () => {
  it('loads the commands of the example, whose fields are written `@Flag() times!: number`', async () => {
    const { commands, error } = await loadUserCommands(join(import.meta.dirname, '../../../examples/cli-commands'));

    expect(error).toBeUndefined();
    expect(commands.map((command) => getCommandMeta(command).name)).toEqual(['greet', 'db']);
  });

  it('finds none in a directory without a config', async () => {
    expect(await loadUserCommands(project())).toEqual({ commands: [] });
  });

  it('says why the config could not be loaded', async () => {
    const { commands, error } = await loadUserCommands(project(`throw new Error('DATABASE_URL is not set');`));

    expect(commands).toEqual([]);
    expect(String(error)).toContain('DATABASE_URL is not set');
  });
});
