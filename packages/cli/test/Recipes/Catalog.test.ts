import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parseYAML } from 'confbox/yaml';
import { join } from 'pathe';
import { afterEach, describe, expect, it } from 'vitest';
import { applyRecipes } from '../../src/Recipes/Apply';
import { RECIPES } from '../../src/Recipes/Catalog';
import { listFiles, Project } from '../../src/Recipes/Project';
import { API_TEMPLATE, apiTemplate } from '../Fixtures';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const snapshot = (root: string): Record<string, string> =>
  Object.fromEntries(listFiles(root).map((file) => [file, readFileSync(join(root, file), 'utf8')]));

/** Every recipe with every answer its prompts accept. */
const cases = RECIPES.flatMap((recipe) => {
  const prompt = recipe.prompts?.[0];

  return prompt
    ? prompt.options.map((option) => ({
        id: recipe.id,
        answers: { [prompt.name]: option.value },
        label: `${recipe.id} ${option.value}`,
      }))
    : [{ id: recipe.id, answers: {}, label: recipe.id }];
});

describe('module recipes', () => {
  it.each(cases)('$label applies and changes nothing applied again', async ({ id, answers }) => {
    const dir = apiTemplate();

    dirs.push(dir);

    const first = await applyRecipes(new Project(dir, { version: '1.5.0' }), [id], RECIPES, { [id]: answers });
    const after = snapshot(dir);
    const second = await applyRecipes(new Project(dir, { version: '1.5.0' }), [id], RECIPES, { [id]: answers });

    expect(first.applied).toContain(id);
    expect(snapshot(dir)).toEqual(after);
    expect(second).toMatchObject({ created: [], updated: [], dependencies: [], services: [] });

    // every @vercube package is pinned to the CLI version
    const pkg = JSON.parse(after['package.json']);
    const added = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies }).filter(
      ([name]) => name.startsWith('@vercube/') && !['@vercube/core', '@vercube/di', '@vercube/cli'].includes(name),
    );

    // github-pages only adds a script and a workflow, every other recipe adds a package
    expect(added.length > 0).toBe(id !== 'github-pages');
    expect(added.every(([, version]) => version === '1.5.0')).toBe(true);
  });

  it('applies every module together, once', async () => {
    const dir = apiTemplate();

    dirs.push(dir);

    const modules = RECIPES.filter((recipe) => recipe.kind !== 'deploy').map((recipe) => recipe.id);
    const summary = await applyRecipes(new Project(dir, { version: '1.5.0' }), [...modules, 'aws-lambda'], RECIPES, {
      queue: { driver: 'bullmq' },
      scheduler: { store: 'redis' },
    });

    const files = snapshot(dir);

    expect(summary.applied.at(-1)).toBe('aws-lambda');
    // Redis is shared by the queue and the scheduler
    expect(files['docker-compose.yml'].match(/^ {2}redis:/gm)).toHaveLength(1);
    expect(files['.env.example'].match(/REDIS_URL=/g)).toHaveLength(1);
    expect(files['src/boot/Container.ts'].match(/container\.bind\(StorageManager\)/g)).toHaveLength(1);
    // the storage manager is bound before anything mounts on it
    expect(files['src/boot/Container.ts'].indexOf('bind(StorageManager)')).toBeLessThan(
      files['src/boot/Container.ts'].indexOf('.mount('),
    );
    expect(files['src/index.ts']).toContain(
      'export const handler: ReturnType<typeof toServerlessHandler> = toServerlessHandler(app);',
    );
  });

  it('turns the application into a Cloudflare Worker', async () => {
    const dir = apiTemplate();

    dirs.push(dir);

    const summary = await applyRecipes(new Project(dir, { version: '1.5.0' }), ['cloudflare'], RECIPES);
    const files = snapshot(dir);
    const entry = files['src/index.ts'];

    expect(summary.applied).toEqual(['cloudflare']);
    // the configuration is bundled: a Worker has no file to read it from
    expect(entry).toContain("import config from '../vercube.config'");
    expect(entry.indexOf('provideConfig(config)')).toBeGreaterThan(-1);
    expect(entry.indexOf('provideConfig(config)')).toBeLessThan(entry.indexOf('createApp('));
    // Cloudflare runs the default export, which replaces the one of the template
    expect(entry).toContain('const worker: CloudflareHandler = toServerlessHandler(app);');
    expect(entry.match(/export default/g)).toHaveLength(1);
    expect(entry.trimEnd().endsWith('export default worker;')).toBe(true);
    expect(entry).not.toContain('RequestHandler');
    expect(files['src/boot/Container.ts']).toContain('container.bind(CloudflareBindings)');
    expect(files['vercube.config.ts']).toContain('dts: false');
    expect(files['wrangler.jsonc']).toContain('"main": "dist/index.mjs"');
    expect(files['wrangler.jsonc']).toContain('"nodejs_compat"');
    expect(files['.gitignore']).toContain('.wrangler');
    expect(JSON.parse(files['tsconfig.json']).compilerOptions).toMatchObject({ isolatedDeclarations: false, declaration: false });

    const pkg = JSON.parse(files['package.json']);

    expect(pkg.scripts).toMatchObject({ preview: 'vercube build && wrangler dev', deploy: 'vercube build && wrangler deploy' });
    expect(pkg.devDependencies.wrangler).toBeDefined();
    expect(pkg.dependencies['@vercube/serverless']).toBe('1.5.0');
  });

  it('turns the application into a Netlify Function', async () => {
    const dir = apiTemplate();

    dirs.push(dir);

    const summary = await applyRecipes(new Project(dir, { version: '1.5.0' }), ['netlify'], RECIPES);
    const files = snapshot(dir);
    const entry = files['src/index.ts'];

    expect(summary.applied).toEqual(['netlify']);
    expect(entry.indexOf('provideConfig(config)')).toBeGreaterThan(-1);
    expect(entry.indexOf('provideConfig(config)')).toBeLessThan(entry.indexOf('createApp('));
    expect(entry).toContain('export const netlify: NetlifyHandler = toServerlessHandler(app);');
    // the default export of the template stays: the function imports the named one
    expect(entry).toContain('export default');
    // NODE_ENV has to be there before the application is loaded, and a static import would be hoisted above it
    expect(files['netlify/functions/api.mts']).toMatch(
      /process\.env\.NODE_ENV \?\?= [^\n]+'production';[^]+const \{ netlify \} = await import\('\.\.\/\.\.\/dist\/index\.mjs'\);/,
    );
    expect(files['netlify/functions/api.mts']).not.toMatch(/^import \{ netlify \}/m);
    expect(files['netlify/functions/api.mts']).toContain("path: '/*', preferStatic: true");
    expect(files['netlify.toml']).toContain('publish = "public"');
    expect(files['netlify.toml']).toContain('directory = "netlify/functions"');
    expect(files['netlify.toml']).toContain('framework = "#static"');
    expect(files['src/boot/Container.ts']).toContain('container.bind(NetlifyContext)');
    expect(files['vercube.config.ts']).toContain('dts: false');
    expect(files['.gitignore']).toContain('.netlify');

    const pkg = JSON.parse(files['package.json']);

    expect(pkg.scripts).toMatchObject({ preview: 'vercube build && netlify dev', deploy: 'netlify deploy --prod' });
    expect(pkg.devDependencies['netlify-cli']).toBeDefined();
    expect(pkg.devDependencies['@netlify/functions']).toBeDefined();
  });

  it('points Netlify at the application of a workspace from the root of the repository', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vercube-workspace-'));
    const api = apiTemplate();

    dirs.push(root, api);
    mkdirSync(join(root, 'apps'));
    renameSync(api, join(root, 'apps/api'));
    writeFileSync(join(root, 'package.json'), '{ "name": "shop", "private": true }\n');

    await applyRecipes(new Project(root, { version: '1.5.0' }), ['netlify'], RECIPES);

    const files = snapshot(join(root, 'apps/api'));

    expect(files['netlify.toml']).toContain('command = "cd apps/api/ && npm run build"');
    expect(files['netlify.toml']).toContain('publish = "apps/api/public"');
    expect(files['netlify.toml']).toContain('directory = "apps/api/netlify/functions"');
    expect(JSON.parse(files['package.json']).scripts.deploy).toBe(
      'cd ../.. && netlify deploy --prod --filter vercube-starter-app',
    );
  });

  it('sets dts next to the build options a project has, and asks for it where it cannot', async () => {
    const config = (build: string): string =>
      `import { defineConfig } from '@vercube/core';\n\nexport default defineConfig({ build: ${build} });\n`;
    const add = async (build: string): Promise<{ config: string; notes: string[] }> => {
      const dir = apiTemplate({ 'vercube.config.ts': config(build) });

      dirs.push(dir);

      const { notes } = await applyRecipes(new Project(dir, { version: '1.5.0' }), ['cloudflare'], RECIPES);

      return { config: snapshot(dir)['vercube.config.ts'], notes: notes.filter((note) => note.includes('dts: false')) };
    };

    const nested = await add('{ typegen: true }');

    expect(nested.config).toMatch(/build: {\s*typegen: true,\s*dts: false,?\s*}/);
    expect(nested.notes).toEqual([]);

    expect(await add('{ dts: false }')).toEqual({ config: config('{ dts: false }'), notes: [] });
    expect(await add('{ dts: true }')).toEqual({ config: config('{ dts: true }'), notes: [expect.any(String)] });
    expect((await add('shared')).notes).toHaveLength(1);
  });

  it('replaces the default export of the template only, never a handler with code of its own', async () => {
    const entry = (value: string): string =>
      API_TEMPLATE['src/index.ts'].replace('fetch: app.fetch.bind(app) as RequestHandler', value);
    const add = (value: string): Promise<unknown> => {
      const dir = apiTemplate({ 'src/index.ts': entry(value) });

      dirs.push(dir);

      return applyRecipes(new Project(dir, { version: '1.5.0' }), ['cloudflare'], RECIPES).finally(() => {
        kept = snapshot(dir)['src/index.ts'] === entry(value);
      });
    };
    let kept = false;

    await add('fetch: app.fetch.bind(app)');
    expect(kept).toBe(false);

    for (const value of [
      'async fetch(request: Request) { return report(() => app.fetch(request)); }',
      'fetch: (request: Request) => report(() => app.fetch(request))',
      'fetch: guarded(app)',
      'fetch: app.fetch.bind(app, extra)',
      'fetch: other.fetch.bind(app)',
    ]) {
      await expect(add(value)).rejects.toThrow('already');
      expect(kept).toBe(true);
    }
  });

  it('refuses the modules a Worker cannot run, in either order', async () => {
    const add = (dir: string, id: string): Promise<unknown> =>
      applyRecipes(new Project(dir, { version: '1.5.0' }), id.split(','), RECIPES);

    for (const [id, reason] of [
      ['ws', 'Durable Objects'],
      ['scheduler', 'Cron Triggers'],
    ]) {
      const worker = apiTemplate();
      const server = apiTemplate();

      dirs.push(worker, server);

      await expect(add(worker, `${id},cloudflare`)).rejects.toThrow(reason);

      await add(worker, 'cloudflare');
      await expect(add(worker, id)).rejects.toThrow(reason);

      await add(server, id);
      await expect(add(server, 'cloudflare')).rejects.toThrow(reason);
    }
  });

  it('sets up a static export for GitHub Pages', async () => {
    const dir = apiTemplate();

    dirs.push(dir);

    const entry = snapshot(dir)['src/index.ts'];
    const summary = await applyRecipes(new Project(dir, { version: '1.5.0' }), ['github-pages'], RECIPES);
    const files = snapshot(dir);

    expect(summary.applied).toEqual(['github-pages']);
    expect(files['.github/workflows/pages.yml']).toContain('pnpm run build:pages');
    expect(files['.github/workflows/pages.yml']).toContain('actions/upload-pages-artifact');
    expect(files['.github/workflows/pages.yml']).toContain('actions/deploy-pages');
    expect(files['.github/workflows/pages.yml']).toContain('path: dist-static');
    expect(JSON.parse(files['package.json']).scripts['build:pages']).toBe('vercube build --target github-pages');
    expect(files['.gitignore']).toContain('dist-static');
    // the application itself is not changed: it still runs as a server
    expect(files['src/index.ts']).toBe(entry);
  });

  it('writes the Pages workflow for the package manager of the project', async () => {
    const steps = async (packageManager: string, isPinned: boolean): Promise<string[]> => {
      const pkg = JSON.parse(API_TEMPLATE['package.json']);
      const dir = apiTemplate({
        'package.json': JSON.stringify({ ...pkg, packageManager: isPinned ? `${packageManager}@1.0.0` : undefined }),
      });

      dirs.push(dir);
      await applyRecipes(new Project(dir, { version: '1.5.0', packageManager }), ['github-pages'], RECIPES);

      const { jobs } = parseYAML(snapshot(dir)['.github/workflows/pages.yml']) as {
        jobs: { build: { steps: { run?: string; uses?: string; with?: Record<string, unknown> }[] } };
      };

      return jobs.build.steps.map((step) => step.run ?? `${step.uses} ${JSON.stringify(step.with ?? {})}`);
    };

    const checkout = 'actions/checkout@v6 {}';
    const upload = 'actions/upload-pages-artifact@v4 {"path":"dist-static"}';
    const node = 'actions/setup-node@v6 {"node-version":24}';

    expect(await steps('pnpm', true)).toEqual([
      checkout,
      'pnpm/action-setup@v4 {}',
      'actions/setup-node@v6 {"node-version":24,"cache":"pnpm"}',
      'pnpm install --frozen-lockfile',
      'pnpm run build:pages',
      upload,
    ]);
    // the action needs a version from one place, and fails when it finds two
    expect(await steps('pnpm', false)).toContain('pnpm/action-setup@v4 {"version":"latest"}');
    expect(await steps('npm', false)).toEqual([
      checkout,
      'actions/setup-node@v6 {"node-version":24,"cache":"npm"}',
      'npm ci',
      'npm run build:pages',
      upload,
    ]);
    expect(await steps('yarn', false)).toEqual([
      checkout,
      node,
      'corepack enable',
      'yarn install --frozen-lockfile',
      'yarn run build:pages',
      upload,
    ]);
    expect(await steps('bun', false)).toEqual([
      checkout,
      node,
      'oven-sh/setup-bun@v2 {}',
      'bun install --frozen-lockfile',
      'bun run build:pages',
      upload,
    ]);
    expect(await steps('deno', false)).toEqual([
      checkout,
      'denoland/setup-deno@v2 {}',
      'deno install --frozen',
      'deno task build:pages',
      upload,
    ]);
  });

  it('keeps the storage a project has when another module needs one', async () => {
    const dir = apiTemplate();

    dirs.push(dir);

    const add = (ids: string[], driver: string) =>
      applyRecipes(new Project(dir, { version: '1.5.0' }), ids, RECIPES, { storage: { driver } });
    const container = (): string => snapshot(dir)['src/boot/Container.ts'];

    await add(['storage'], 'redis');

    // edited since: a mount with other options is still the same mount
    writeFileSync(join(dir, 'src/boot/Container.ts'), container().replace('initOptions: {', "initOptions: { prefix: 'shop',"));

    const edited = container();
    const summary = await add(['storage'], 'memory');

    expect(container()).toBe(edited);
    expect(summary.notes).toContainEqual(
      expect.stringContaining('Kept the storage src/boot/Container.ts already mounts (RedisStorage)'),
    );

    await add(['storage'], 'redis');
    expect(container()).toBe(edited);

    // the default answer, as `vercube add ratelimit,cache --yes` gives it
    await add(['ratelimit', 'cache'], 'memory');

    expect(container()).not.toContain('mount({ storage: MemoryStorage })');
    expect(container()).not.toContain(`name: 'ratelimit'`);
    expect(snapshot(dir)['vercube.config.ts']).not.toContain('rateLimit:');
    expect(container()).toContain(`mount({ name: 'cache', storage: MemoryStorage })`);
  });

  it('keeps the mounts of the cache and the rate limits when they were moved to Redis', async () => {
    const dir = apiTemplate();

    dirs.push(dir);

    const add = () => applyRecipes(new Project(dir, { version: '1.5.0' }), ['ratelimit', 'cache'], RECIPES);
    const file = join(dir, 'src/boot/Container.ts');

    await add();
    writeFileSync(
      file,
      readFileSync(file, 'utf8')
        .replaceAll(/(name: '\w+', storage: )MemoryStorage/g, '$1RedisStorage')
        .replace('maxAge: 60', 'maxAge: 600'),
    );

    const edited = readFileSync(file, 'utf8');

    expect(edited).toContain(`name: 'ratelimit', storage: RedisStorage`);
    await add();
    expect(readFileSync(file, 'utf8')).toBe(edited);
  });

  it('switches the storage when another driver is asked for, and says what is left to remove', async () => {
    const dir = apiTemplate();

    dirs.push(dir);

    await applyRecipes(new Project(dir, { version: '1.5.0' }), ['storage'], RECIPES);

    const summary = await applyRecipes(new Project(dir, { version: '1.5.0' }), ['ratelimit'], RECIPES, {
      storage: { driver: 'redis' },
    });
    const files = snapshot(dir);

    expect(files['src/boot/Container.ts'].indexOf('storage: RedisStorage')).toBeGreaterThan(
      files['src/boot/Container.ts'].indexOf('storage: MemoryStorage'),
    );
    expect(files['vercube.config.ts']).not.toContain('rateLimit:');
    expect(summary.notes).toContainEqual(expect.stringContaining('RedisStorage is mounted after MemoryStorage'));
  });

  it('opens devtools in production once a token is set', async () => {
    const dir = apiTemplate();

    dirs.push(dir);
    await applyRecipes(new Project(dir, { version: '1.5.0' }), ['devtools'], RECIPES);

    expect(snapshot(dir)['vercube.config.ts']).toContain(
      '{ enabled: process.env.DEVTOOLS_TOKEN ? true : undefined, token: process.env.DEVTOOLS_TOKEN }',
    );
  });

  it('guards the storage and queue example endpoints with API_KEY', async () => {
    const dir = apiTemplate();

    dirs.push(dir);

    await applyRecipes(new Project(dir, { version: '1.5.0' }), ['storage', 'queue'], RECIPES, {
      queue: { driver: 'memory' },
    });

    const files = snapshot(dir);

    expect(files['src/services/ApiKeyGuard.ts']).toContain('UnauthorizedError');
    expect(files['src/controller/FilesController.ts']).toContain('requireApiKey(apiKey)');
    expect(files['src/controller/FilesController.ts']).toContain('BadRequestError');
    expect(files['src/controller/FilesController.ts']).toContain('examples/');
    expect(files['src/controller/JobsController.ts']).toContain('requireApiKey(apiKey)');
    expect(files['.env.example'].match(/^API_KEY=change-me$/gm)).toHaveLength(1);
    expect(files['.env']).not.toContain('API_KEY=change-me');
  });

  it('shares one API_KEY with the auth recipe', async () => {
    const dir = apiTemplate();

    dirs.push(dir);

    await applyRecipes(new Project(dir, { version: '1.5.0' }), ['storage', 'auth'], RECIPES);

    expect(snapshot(dir)['.env'].match(/^API_KEY=/gm)).toHaveLength(1);
  });

  it('adds storage for the cache and reports it', async () => {
    const dir = apiTemplate();

    dirs.push(dir);

    const summary = await applyRecipes(new Project(dir, { version: '1.5.0' }), ['cache'], RECIPES);

    expect(summary.implied).toEqual(['storage']);
    expect(summary.applied).toEqual(['storage', 'cache']);
  });

  it('adds storage and the plugin for rate limits', async () => {
    const dir = apiTemplate();

    dirs.push(dir);

    const summary = await applyRecipes(new Project(dir, { version: '1.5.0' }), ['ratelimit'], RECIPES);
    const files = snapshot(dir);

    expect(summary.implied).toEqual(['storage']);
    expect(summary.applied).toEqual(['storage', 'ratelimit']);
    expect(files['vercube.config.ts']).toContain(`import { RateLimitPlugin } from '@vercube/ratelimit'`);
    expect(files['vercube.config.ts']).toContain('RateLimitPlugin');
    expect(files['src/controller/LoginController.ts']).toContain(`@RateLimit({ limit: 5, window: '1m' })`);
  });

  it('counts rate limits in a memory mount of their own unless storage is Redis', async () => {
    const memory = apiTemplate();
    const redis = apiTemplate();

    dirs.push(memory, redis);

    await applyRecipes(new Project(memory, { version: '1.5.0' }), ['ratelimit'], RECIPES, { storage: { driver: 's3' } });
    await applyRecipes(new Project(redis, { version: '1.5.0' }), ['ratelimit'], RECIPES, { storage: { driver: 'redis' } });

    const own = snapshot(memory);
    const shared = snapshot(redis);

    expect(own['src/boot/Container.ts']).toContain(`mount({ name: 'ratelimit', storage: MemoryStorage })`);
    expect(own['vercube.config.ts']).toMatch(/rateLimit: {\s*storage: 'ratelimit',?\s*}/);
    expect(shared['src/boot/Container.ts']).not.toContain(`name: 'ratelimit'`);
    expect(shared['vercube.config.ts']).not.toContain('rateLimit:');
  });
});
