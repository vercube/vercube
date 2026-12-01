#!/usr/bin/env node
// The slow checks of the `vercube` umbrella package (#1488): the ones that need
// the package the way it is published. The fast ones run in the test suite
// (packages/vercube/test) against the workspace.
//
// Packs the packages of this checkout, installs them into temporary projects
// with pnpm and with npm, and checks:
//
// 1. publint and @arethetypeswrong/cli on the tarball of `vercube`;
// 2. an application in both import styles (packages/vercube/test/fixtures/App.ts):
//    `vercube/queue` and `@vercube/queue` are one module instance, `@Inject`
//    works across the two, there is one copy of every package on disk and none
//    of them came from the registry;
// 3. the same application on Bun and on Deno, when they are installed;
// 4. the types (packages/vercube/test/fixtures/Types.ts) under `moduleResolution`
//    `bundler` and `nodenext`;
// 5. a project that installs nothing but `vercube`: every entry of a dependency
//    loads, an entry of an optional peer fails with an error that names the
//    package to install, and no optional peer was installed.
//
// It also prints what the report of a pull request needs: the size of an
// install of `vercube` alone and the import cost of the root entry against
// `@vercube/core`.
//
// Nothing is published and nothing is written to the repository.
//
//   pnpm build
//   node scripts/umbrella/smoke.mjs
//   node scripts/umbrella/smoke.mjs --keep                     # leave the temporary projects in place
//   node scripts/umbrella/smoke.mjs --runtimes node,bun,deno   # fail when one of them is not installed

import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { collectExports, REPO, UMBRELLA } from './exports.mjs';

// run with `pnpm dlx`, so they stay out of the lockfile of the workspace
const PUBLINT = 'publint@0.3.25';
const ATTW = '@arethetypeswrong/cli@0.18.5';

const { values: options } = parseArgs({
  options: {
    keep: { type: 'boolean', default: false },
    // the runtimes that have to be there; without it Bun and Deno are used when installed
    runtimes: { type: 'string', default: 'node' },
  },
});
const keep = options.keep;
const required = new Set(options.runtimes.split(','));
const temp = mkdtempSync(join(tmpdir(), 'vercube-umbrella-'));
const fixtures = join(REPO, 'packages', UMBRELLA, 'test/fixtures');
const failures = [];

const write = (file, content) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};

const run = (command, args, cwd, input) =>
  spawnSync(command, args, { cwd, input, encoding: 'utf8', env: { ...process.env, CI: '1' } });

const must = (command, args, cwd) => {
  const result = run(command, args, cwd);

  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed in ${cwd}\n${result.stdout}\n${result.stderr}`);
  }

  return result.stdout;
};

const installed = (command) => run(command, ['--version'], temp).status === 0;

const step = (title) => console.log(`\n▶ ${title}`);

/**
 * Prints one check and remembers it when it failed.
 */
const check = (title, ok, detail = '') => {
  console.log(`  ${ok ? '✔' : '✖'} ${title}${detail ? `\n      ${String(detail).trim().replaceAll('\n', '\n      ')}` : ''}`);

  if (!ok) {
    failures.push(title);
  }
};

/**
 * Packs the public packages of the workspace and the umbrella, returns `{ name: { file, manifest } }`.
 */
function pack(destination) {
  const tarballs = {};

  for (const dir of readdirSync(join(REPO, 'packages'))) {
    const manifest = join(REPO, 'packages', dir, 'package.json');

    if (!existsSync(manifest)) {
      continue;
    }

    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));

    if (pkg.private && pkg.name !== UMBRELLA) {
      continue;
    }

    const before = new Set(readdirSync(destination));

    // packed, never published
    execFileSync('pnpm', ['pack', '--pack-destination', destination], { cwd: join(REPO, 'packages', dir), stdio: 'ignore' });

    tarballs[pkg.name] = {
      file: join(
        destination,
        readdirSync(destination).find((name) => !before.has(name)),
      ),
      manifest: pkg,
    };
  }

  return tarballs;
}

/**
 * The workspace packages `names` install: themselves and their dependencies, not their peers.
 */
function closure(names, tarballs) {
  const found = new Set();
  const queue = [...names];

  while (queue.length > 0) {
    const name = queue.pop();

    if (!found.has(name) && tarballs[name]) {
      found.add(name);
      queue.push(...Object.keys(tarballs[name].manifest.dependencies ?? {}));
    }
  }

  return [...found];
}

/**
 * A project that depends on `names`, with every package of the framework it
 * installs coming from the tarballs.
 *
 * Only the dependency closure is overridden. pnpm installs an optional peer as
 * soon as an override names it, so overriding every package would hide a
 * missing peer; and the workspace version exists on npm, so a package of the
 * closure left out would silently be the published one.
 */
function createProject(dir, manager, names, tarballs) {
  const local = Object.fromEntries(closure(names, tarballs).map((name) => [name, `file:${tarballs[name].file}`]));

  write(
    join(dir, 'package.json'),
    `${JSON.stringify(
      {
        name: `umbrella-${manager}`,
        private: true,
        type: 'module',
        dependencies: Object.fromEntries(names.map((name) => [name, `file:${tarballs[name].file}`])),
        // npm reads the overrides here, pnpm from pnpm-workspace.yaml
        overrides:
          manager === 'npm' ? Object.fromEntries(Object.entries(local).filter(([name]) => !names.includes(name))) : undefined,
      },
      null,
      2,
    )}\n`,
  );

  if (manager === 'pnpm') {
    const overrides = Object.entries(local).map(([name, spec]) => `  '${name}': ${spec}`);

    write(join(dir, 'pnpm-workspace.yaml'), `packages: []\noverrides:\n${overrides.join('\n')}\n`);
    must('pnpm', ['install', '--prod', '--ignore-scripts'], dir);
  } else {
    must('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
  }
}

/**
 * Every installed package, as `{ name: Set of real directories }`.
 */
function installedPackages(dir) {
  const found = {};
  const require = createRequire(import.meta.url);
  const walk = (modules) => {
    for (const entry of existsSync(modules) ? readdirSync(modules) : []) {
      const path = join(modules, entry);

      if (modules.endsWith('.pnpm')) {
        // the store of pnpm: `.pnpm/<name>@<version>/node_modules/<name>`
        walk(join(path, 'node_modules'));
      } else if (entry.startsWith('@') || entry === '.pnpm') {
        walk(path);
      } else if (existsSync(join(path, 'package.json'))) {
        const { name, version } = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));

        (found[name] ??= new Set()).add(`${version} ${require.resolve(join(path, 'package.json'))}`);
        walk(join(path, 'node_modules'));
      }
    }
  };

  walk(join(dir, 'node_modules'));

  return found;
}

/**
 * Whether the lockfile of a project names a package of the framework that came from the registry.
 */
function fromRegistry(dir, manager) {
  const lockfile = readFileSync(join(dir, manager === 'pnpm' ? 'pnpm-lock.yaml' : 'package-lock.json'), 'utf8');

  return /registry\.npmjs\.org\/(@vercube\/|vercube\/)/.test(lockfile) || /^ {2}'?(@vercube\/[\w-]+|vercube)@\d/m.test(lockfile);
}

/**
 * The value a script printed after `__RESULT__`.
 */
function reported(result) {
  const line = result.stdout?.split('\n').findLast((candidate) => candidate.startsWith('__RESULT__'));

  return result.status === 0 && line ? JSON.parse(line.slice('__RESULT__'.length)) : null;
}

const firstLines = (text, count = 8) => text.trim().split('\n').slice(0, count).join('\n');

const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

/**
 * The time a fresh Node process takes to import `specifier`, in milliseconds:
 * the median and the fastest of `runs`.
 */
function importCost(specifiers, cwd, runs = 30) {
  const times = Object.fromEntries(specifiers.map((specifier) => [specifier, []]));

  // interleaved, so a busy moment of the machine hits every specifier alike
  for (let index = 0; index < runs; index++) {
    for (const specifier of specifiers) {
      const code = specifier ? `await import(${JSON.stringify(specifier)})` : '0';
      const start = performance.now();

      must('node', ['--input-type=module', '-e', code], cwd);
      times[specifier].push(performance.now() - start);
    }
  }

  return Object.fromEntries(
    Object.entries(times).map(([specifier, values]) => [specifier, { median: median(values), min: Math.min(...values) }]),
  );
}

/**
 * The size of `node_modules` in MiB and the number of distinct `name@version` in it.
 */
function installSize(dir) {
  const kib = Number(must('du', ['-sk', join(dir, 'node_modules')], dir).split('\t')[0]);
  const packages = Object.entries(installedPackages(dir)).flatMap(([name, copies]) =>
    [...copies].map((copy) => `${name}@${copy.split(' ')[0]}`),
  );

  return { mib: kib / 1024, packages: new Set(packages).size };
}

// the application of the fixtures with its decorators compiled away and the framework left external
async function bundleApp() {
  const { build } = await import(createRequire(join(REPO, 'packages', UMBRELLA, 'package.json')).resolve('rolldown'));
  const { output } = await build({
    input: join(fixtures, 'App.ts'),
    external: [/^vercube(\/|$)/, /^@vercube\//],
    platform: 'node',
    tsconfig: join(fixtures, 'tsconfig.bundler.json'),
    logLevel: 'silent',
    write: false,
  });

  return output[0].code;
}

const EXPECTED_APP = {
  sameQueueManager: true,
  sameMemoryStrategy: true,
  sameContainer: true,
  sameInject: true,
  sameLogger: true,
  sameController: true,
  sameDefineErrorCatalog: true,
  sameResolvedManager: true,
  status: 200,
  consumerHandled: ['u1:true'],
};

const tsconfig = (moduleResolution) =>
  `${JSON.stringify({
    compilerOptions: {
      target: 'ESNext',
      module: moduleResolution === 'nodenext' ? 'nodenext' : 'ESNext',
      moduleResolution,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      experimentalDecorators: true,
      lib: ['ESNext', 'DOM'],
      types: [],
    },
    include: ['Types.ts', 'App.ts'],
  })}\n`;

const report = {};

try {
  step('Packing the packages');

  const tarballsDir = join(temp, 'tarballs');

  mkdirSync(tarballsDir);

  const tarballs = pack(tarballsDir);
  const umbrella = tarballs[UMBRELLA];
  const entries = collectExports().filter((entry) => entry.status === 'mirrored');
  const dependencies = Object.keys(umbrella.manifest.dependencies);
  const peers = Object.keys(umbrella.manifest.peerDependencies);
  // what nothing below asks for: installed anyway, it came through an override or a wrong dependency
  const unwanted = ['@vercube/devkit', '@vercube/scan', 'create-vercube', ...peers];

  console.log(
    `  ${UMBRELLA}@${umbrella.manifest.version}: ${entries.length} mirrored subpaths, ${dependencies.length} dependencies`,
  );
  console.log(`  optional peers: ${peers.join(', ')}`);

  step('The tarball');

  for (const [name, args] of [
    [PUBLINT, ['--strict', umbrella.file]],
    // the package is ES modules only: a `require()` of it and `moduleResolution: node10` are not supported, like every @vercube/* package
    [ATTW, [umbrella.file, '--profile', 'esm-only']],
  ]) {
    const result = run('pnpm', ['dlx', name, ...args], temp);

    check(
      `${name} ${args.filter((arg) => arg !== umbrella.file).join(' ')}`,
      result.status === 0,
      result.status === 0 ? '' : result.stdout + result.stderr,
    );
  }

  const app = await bundleApp();
  const tsc = join(REPO, 'node_modules/.bin/tsc');

  for (const manager of ['pnpm', 'npm']) {
    step(`${manager} ${must(manager, ['--version'], temp).trim()}: an application in both import styles`);

    const scoped = ['@vercube/core', '@vercube/di', '@vercube/logger', '@vercube/queue', '@vercube/client', '@vercube/storage'];
    const project = join(temp, `app-${manager}`);

    createProject(project, manager, [UMBRELLA, ...scoped], tarballs);
    write(join(project, 'app.mjs'), app);

    const packages = installedPackages(project);

    check(
      'one copy of every package of the framework',
      [UMBRELLA, ...dependencies].every((name) => packages[name]?.size === 1),
      [UMBRELLA, ...dependencies]
        .filter((name) => packages[name]?.size !== 1)
        .map((name) => `${name}: ${packages[name]?.size ?? 0}`)
        .join(', '),
    );
    check('nothing of the framework came from the registry', !fromRegistry(project, manager));
    check(
      'no optional peer was installed',
      !unwanted.some((name) => packages[name]),
      unwanted.filter((name) => packages[name]).join(', '),
    );

    for (const [runtime, args] of [
      ['node', ['app.mjs']],
      ['bun', ['app.mjs']],
      ['deno', ['run', '--allow-all', 'app.mjs']],
    ]) {
      if (!installed(runtime)) {
        if (required.has(runtime)) {
          check(`${runtime} is installed`, false);
        } else {
          console.log(`  - ${runtime}: not installed, skipped`);
        }

        continue;
      }

      const executed = run(runtime, args, project);
      const result = reported(executed);

      const version = must(runtime, ['--version'], temp)
        .split('\n')[0]
        .trim()
        .replace(new RegExp(`^${runtime} `), '');

      check(
        `${runtime} ${version}: same instances, @Inject across both styles`,
        JSON.stringify(result) === JSON.stringify(EXPECTED_APP),
        JSON.stringify(result) === JSON.stringify(EXPECTED_APP)
          ? ''
          : (JSON.stringify(result) ?? firstLines(executed.stdout + executed.stderr)),
      );
    }

    copyFileSync(join(fixtures, 'Types.ts'), join(project, 'Types.ts'));
    copyFileSync(join(fixtures, 'App.ts'), join(project, 'App.ts'));

    for (const moduleResolution of ['bundler', 'nodenext']) {
      write(join(project, 'tsconfig.json'), tsconfig(moduleResolution));

      const checked = run(tsc, ['-p', '.'], project);

      check(`types, moduleResolution ${moduleResolution}`, checked.status === 0, firstLines(checked.stdout + checked.stderr));
    }

    step(`${manager}: a project with nothing but ${UMBRELLA}`);

    const bare = join(temp, `bare-${manager}`);

    createProject(bare, manager, [UMBRELLA], tarballs);

    const bareInstalled = installedPackages(bare);

    check('nothing of the framework came from the registry', !fromRegistry(bare, manager));
    check(
      'no optional peer was installed',
      !unwanted.some((name) => bareInstalled[name]),
      unwanted.filter((name) => bareInstalled[name]).join(', '),
    );

    const loaded = reported(
      run(
        'node',
        ['--input-type=module'],
        bare,
        `
        const outcome = {};

        for (const specifier of ${JSON.stringify([UMBRELLA, ...entries.map((entry) => entry.specifier)])}) {
          try {
            outcome[specifier] = { exports: Object.keys(await import(specifier)).length };
          } catch (error) {
            outcome[specifier] = { code: error.code, message: error.message.split('\\n')[0] };
          }
        }

        process.stdout.write('\\n__RESULT__' + JSON.stringify(outcome) + '\\n', () => process.exit(0));
        `,
      ),
    );
    const missingPackage = (outcome) => outcome.message?.match(/Cannot find package '([^']+)'/)?.[1];
    // What a package says the application may have to install itself: its optional peers.
    const optionalPeers = new Map();

    for (const dir of readdirSync(join(REPO, 'packages'))) {
      const manifest = join(REPO, 'packages', dir, 'package.json');

      if (existsSync(manifest)) {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'));

        optionalPeers.set(
          pkg.name,
          Object.keys(pkg.peerDependenciesMeta ?? {}).filter((name) => pkg.peerDependenciesMeta[name].optional === true),
        );
      }
    }

    const wrong = [];

    for (const entry of [{ specifier: UMBRELLA, package: '@vercube/core', source: '@vercube/core' }, ...entries]) {
      const outcome = loaded?.[entry.specifier] ?? { message: 'not reported' };
      const isPeer = peers.includes(entry.package);
      const isPackageRoot = entry.source === entry.package;

      if (isPeer) {
        // the error has to name the package to install
        if (outcome.code !== 'ERR_MODULE_NOT_FOUND' || missingPackage(outcome) !== entry.package) {
          wrong.push(`${entry.specifier}: expected ERR_MODULE_NOT_FOUND for ${entry.package}, got ${JSON.stringify(outcome)}`);
        }
      } else if (outcome.exports === undefined) {
        // A subpath of a dependency may need something the application installs
        // itself: a broker client, an exporter. Only what its package declares
        // as an optional peer, so a dependency a package forgot to declare
        // fails here. Never a dependency of the umbrella, and the package
        // itself has to load.
        const missing = missingPackage(outcome);
        const declared = missing !== undefined && (optionalPeers.get(entry.package) ?? []).includes(missing);

        if (isPackageRoot || outcome.code !== 'ERR_MODULE_NOT_FOUND' || !declared || dependencies.includes(missing)) {
          wrong.push(`${entry.specifier}: ${JSON.stringify(outcome)}`);
        }
      }
    }

    const needDriver = entries.filter(
      (entry) => !peers.includes(entry.package) && loaded?.[entry.specifier]?.exports === undefined,
    );

    check(
      'every entry of a dependency loads, every entry of an optional peer names the package to install',
      loaded !== null && wrong.length === 0,
      wrong.join('\n'),
    );

    // Per entry, not per package: a driver that starts needing a client, or a
    // memory driver that picks one up by mistake, changes this list.
    const expected = [
      'vercube/queue/strategies/BullMQStrategy (bullmq)',
      'vercube/queue/strategies/KafkaStrategy (kafkajs)',
      'vercube/queue/strategies/RabbitMQStrategy (amqplib)',
      'vercube/scheduler/cli (@vercube/cli)',
      'vercube/scheduler/stores/PostgresStore (pg)',
      'vercube/scheduler/stores/RedisStore (ioredis)',
      'vercube/storage/drivers/RedisStorage (ioredis)',
      'vercube/storage/drivers/S3Storage (@aws-sdk/client-s3)',
      'vercube/ws/adapters/RedisAdapter (ioredis)',
    ];
    const found = needDriver.map((entry) => `${entry.specifier} (${missingPackage(loaded[entry.specifier])})`).toSorted();

    const known = JSON.stringify(found) === JSON.stringify(expected);

    check(
      'the entries that need a package of their own are the known ones',
      known,
      known ? '' : `expected ${expected.join(', ')}\nfound ${found.join(', ')}`,
    );

    if (needDriver.length > 0) {
      console.log(
        `      entries that need a package of their own: ${needDriver.map((entry) => `${entry.specifier} (${missingPackage(loaded[entry.specifier])})`).join(', ')}`,
      );
    }

    const peerEntry = entries.find((entry) => peers.includes(entry.package));

    console.log(`      a missing peer says: ${loaded?.[peerEntry.specifier]?.message?.replaceAll(temp, '<tmp>')}`);

    report[manager] = { size: installSize(bare), cost: importCost(['', '@vercube/core', UMBRELLA], project) };
  }

  step('Numbers for the report');

  for (const [manager, { size, cost }] of Object.entries(report)) {
    const ms = (specifier) => `${cost[specifier].median.toFixed(1)} ms (fastest ${cost[specifier].min.toFixed(1)})`;

    console.log(`  ${manager}: an install of ${UMBRELLA} alone is ${size.mib.toFixed(1)} MB, ${size.packages} packages`);
    console.log(`  ${manager}: node with no import ${ms('')}, @vercube/core ${ms('@vercube/core')}, ${UMBRELLA} ${ms(UMBRELLA)}`);
  }
} finally {
  if (keep) {
    console.log(`\nKept ${temp}`);
  } else {
    rmSync(temp, { recursive: true, force: true });
  }
}

console.log(
  failures.length === 0 ? '\n✔ The umbrella package works as published' : `\n✖ Failed:\n  - ${failures.join('\n  - ')}`,
);
process.exitCode = failures.length === 0 ? 0 : 1;
