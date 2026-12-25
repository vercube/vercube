import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'pathe';
import { afterEach, describe, expect, it } from 'vitest';
import { loadVercubeConfig } from '../../src';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A project whose config imports a class, the way a command or a plugin with a controller is. */
function project(fields: string): string {
  const cwd = mkdtempSync(join(tmpdir(), 'vercube-config-'));

  dirs.push(cwd);
  mkdirSync(join(cwd, 'node_modules'));
  writeFileSync(join(cwd, 'package.json'), '{ "type": "module" }');
  writeFileSync(
    join(cwd, 'Service.ts'),
    `
const seen: string[] = [];
const Mark = (name: string) => (target: object, key: string): void => void seen.push(name + ':' + key);

export class Service {
  ${fields}

  public read(): unknown {
    return { seen, service: this };
  }
}
`,
  );
  writeFileSync(
    join(cwd, 'vercube.config.ts'),
    `import { Service } from './Service';\n\nexport default { runtime: { create: () => new Service().read() } };\n`,
  );

  return cwd;
}

/** Loads the config of a project and creates the class it imports. */
async function read(cwd: string): Promise<{ seen: string[]; service: Record<string, unknown> }> {
  const config = await loadVercubeConfig(undefined, { cwd });

  return (config.runtime as unknown as { create: () => never }).create();
}

describe('classes imported from vercube.config.ts', () => {
  it('may have decorated fields with a definite assignment assertion', async () => {
    const { seen, service } = await read(project(`@Mark('a') private readonly gLogger!: object;\n  public plain!: string;`));

    expect(seen).toEqual(['a:gLogger']);
    expect(service.gLogger).toBeUndefined();
  });

  it('may have decorated fields without one', async () => {
    const { seen, service } = await read(project(`@Mark('a') public name: string;`));

    expect(seen).toEqual(['a:name']);
    expect(service.name).toBeUndefined();
  });

  it('keep the initial value of a decorated field', async () => {
    const { service } = await read(project(`public base = 2;\n  @Mark('a') public times: number = this.base * 2;`));

    expect(service).toMatchObject({ base: 2, times: 4 });
  });

  it('are compiled into a cache of their own', async () => {
    const cwd = project(`@Mark('a') public name!: string;`);

    await read(cwd);
    expect(readdirSync(join(cwd, 'node_modules/.cache/vercube-config')).length).toBeGreaterThan(0);

    // read from it
    expect((await read(cwd)).seen).toEqual(['a:name']);
  });
});
