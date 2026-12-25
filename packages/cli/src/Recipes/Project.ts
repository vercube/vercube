import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { builders, generateCode, parseModule } from 'magicast';
import { getDefaultExportOptions } from 'magicast/helpers';
import { dirname, isAbsolute, join, relative } from 'pathe';
import { CliErrors } from '../Errors/Catalog';
import { CORE, listedRange, UMBRELLA } from './Manifest';
import { addToYamlMap, toYamlLine } from './Yaml';
import type { RecipeTypes } from './RecipeTypes';

/** A module parsed by magicast. */
type Module = ReturnType<typeof parseModule>;

/** The file a Vercube app is configured in. */
const CONFIG_FILE = 'vercube.config.ts';

/** Where the starter templates set up the container. */
const CONTAINER_FILE = 'src/boot/Container.ts';

/** The entry the starter templates build and run. */
const ENTRY_FILE = 'src/index.ts';

/** What Compose calls its file, in the order it looks for one. */
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'];

/** A name a statement needs imported: the module, whether it is its default export, whether it is a type. */
export type ImportSpec = string | { from: string; default?: boolean; type?: boolean };

/** Where a fullstack template keeps the Vercube app. */
const FULLSTACK_APP_DIR = 'apps/api';

/** Where a fullstack template keeps the web app. */
const FULLSTACK_WEB_DIR = 'apps/web';

/** A version or a range of the registry, as opposed to a path, a link or a URL. */
const REGISTRY_RANGE = /^(?:[\^~]?\d|[<>=*]|latest$|next$)/;

/**
 * A project recipes are applied to: the files of a fresh template, or of an
 * existing application for `vercube add`.
 *
 * Every helper is idempotent: it checks what is there before it adds
 * anything, so applying a recipe twice changes nothing. Code is edited through
 * its syntax tree (magicast), never by concatenating strings, so the edits
 * survive a project that no longer looks like the template.
 */
export class Project {
  /** The project root, where the lockfile and docker-compose.yml live. */
  public readonly root: string;

  /** The Vercube application: the root, or `apps/api` in a fullstack project. */
  public readonly appDir: string;

  /** The web application of a fullstack project, null otherwise. */
  public readonly webDir: string | null;

  /**
   * The version `@vercube/*` packages are pinned to: the version of the CLI,
   * or what the application's `vercube` is at when it lists that package next
   * to `@vercube/core`.
   */
  public readonly version: string;

  /** The package manager the project is installed with: `pnpm`, `npm`, `yarn`, `bun` or `deno`. */
  public readonly packageManager: string;

  /** What changed, for the summary. */
  private readonly fSummary: Omit<RecipeTypes.Summary, 'applied' | 'implied'> = {
    created: [],
    updated: [],
    dependencies: [],
    services: [],
    notes: [],
    builds: [],
  };

  /** Each file's content before this project first changed it, `null` for a file it created. */
  private readonly fOriginals: Map<string, string | null> = new Map();

  /** The directories this project created for its files, outermost first. */
  private readonly fDirectories: string[] = [];

  /**
   * @param {string} root - The project root
   * @param {object} options - Project settings
   * @param {string} options.version - The version `@vercube/*` packages are pinned to, unless the application also lists `vercube`
   * @param {string} [options.appDir] - The application, when it is not where the templates put it, such as `services/api` of a workspace
   * @param {string} [options.packageManager] - The package manager the project is installed with, `pnpm` when left out
   * @throws {RecipeError} When the directory holds no Vercube application, or one that installs the framework as `vercube` alone
   */
  constructor(root: string, options: { version: string; appDir?: string; packageManager?: string }) {
    this.root = root;
    this.packageManager = options.packageManager ?? 'pnpm';

    if (options.appDir) {
      this.appDir = options.appDir;
      this.webDir = existsSync(join(root, FULLSTACK_WEB_DIR, 'package.json')) ? join(root, FULLSTACK_WEB_DIR) : null;
    } else if (existsSync(join(root, FULLSTACK_APP_DIR, 'package.json'))) {
      this.appDir = join(root, FULLSTACK_APP_DIR);
      this.webDir = existsSync(join(root, FULLSTACK_WEB_DIR, 'package.json')) ? join(root, FULLSTACK_WEB_DIR) : null;
    } else if (existsSync(join(root, 'package.json'))) {
      this.appDir = root;
      this.webDir = null;
    } else {
      throw CliErrors.PACKAGE_JSON_MISSING({ root });
    }

    // a recipe must not wire Vercube into a package that is something else
    const pkg = JSON.parse(readFileSync(join(this.appDir, 'package.json'), 'utf8')) as Record<string, unknown>;
    const umbrella = listedRange(pkg, UMBRELLA);

    const file = relative(root, join(this.appDir, 'package.json'));

    if (!umbrella && !listedRange(pkg, CORE)) {
      throw CliErrors.NOT_A_VERCUBE_PROJECT({ file });
    }

    // A recipe writes `@vercube/<module>` imports. An application that lists
    // `vercube` alone cannot resolve those under a strict layout (pnpm), and
    // listing the scoped packages for it is no way out: they would sit next to
    // a range of `vercube`, and the first in-range move of that package (a
    // `pnpm up`, a refreshed lockfile) leaves the files of the recipe on one
    // core and the application's own `vercube` imports on another. That is a
    // second container, in which injection fails without an error. So such an
    // application is refused, before anything is written.
    if (umbrella && !listedRange(pkg, CORE)) {
      throw CliErrors.RECIPES_UNSUPPORTED_ON_VERCUBE({ file });
    }

    // An application that lists both names chose the scoped packages itself.
    // `vercube` pins every module to its own version, so a module a recipe
    // adds at the version of the CLI would be a second copy of that module,
    // and of core and di with it, whenever the two versions differ. The
    // packages follow `vercube`: the version that is installed, or, before the
    // first install, the range the application asks of `vercube` itself.
    const installed = umbrella ? installedManifest(this.appDir, UMBRELLA) : null;

    this.version =
      (installed?.version as string | undefined) ?? (umbrella && REGISTRY_RANGE.test(umbrella) ? umbrella : options.version);
  }

  /**
   * The layout of the project: a single API, a workspace with the API in
   * `apps/api`, or such a workspace with a web app in `apps/web` too.
   */
  public get layout(): 'api' | 'workspace' | 'fullstack' {
    if (this.appDir === this.root) {
      return 'api';
    }

    return this.webDir ? 'fullstack' : 'workspace';
  }

  /**
   * What the helpers changed so far.
   */
  public get summary(): Omit<RecipeTypes.Summary, 'applied' | 'implied'> {
    return {
      created: [...this.fSummary.created],
      updated: [...this.fSummary.updated],
      dependencies: [...this.fSummary.dependencies],
      services: [...this.fSummary.services],
      notes: [...this.fSummary.notes],
      builds: [...this.fSummary.builds],
    };
  }

  /**
   * Whether a file of the application exists.
   *
   * @param {string} file - Path relative to the application
   * @returns {boolean} True when it exists
   */
  public exists(file: string): boolean {
    return existsSync(this.appPath(file));
  }

  /**
   * Reads a file of the application.
   *
   * @param {string} file - Path relative to the application
   * @returns {string | null} Its content, null when it does not exist
   */
  public read(file: string): string | null {
    const path = this.appPath(file);

    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  }

  /**
   * Creates a file of the application. An existing file is left alone: it may
   * be the user's own, and a recipe applied again must not undo their edits.
   *
   * @param {string} file - Path relative to the application
   * @param {string} content - The content
   * @returns {boolean} Whether the file was created
   */
  public createFile(file: string, content: string): boolean {
    const path = this.appPath(file);

    if (existsSync(path)) {
      return false;
    }

    this.write(path, content);

    return true;
  }

  /**
   * Adds dependencies to the application's package.json, leaving the ones it
   * already has. `@vercube/*` packages are pinned to {@link Project.version}.
   *
   * @param {RecipeTypes.Dependencies} dependencies - Name to version range
   * @param {object} [options] - Where to add them
   * @param {boolean} [options.dev] - Add them as devDependencies
   * @returns {void}
   */
  public addDependencies(dependencies: RecipeTypes.Dependencies, options: { dev?: boolean } = {}): void {
    this.editJson(join(this.appDir, 'package.json'), (pkg) => {
      const runtime = { ...(pkg.dependencies as Record<string, string> | undefined) };
      const dev = { ...(pkg.devDependencies as Record<string, string> | undefined) };
      let changed = false;

      for (const [name, range] of Object.entries(dependencies)) {
        if (runtime[name] !== undefined || (options.dev && dev[name] !== undefined)) {
          continue;
        }

        // needed at runtime but only installed for development: a production
        // install would leave it out, so it moves
        if (dev[name] !== undefined) {
          runtime[name] = dev[name];
          delete dev[name];
          changed = true;
          continue;
        }

        (options.dev ? dev : runtime)[name] = name.startsWith('@vercube/') ? this.version : range;
        this.fSummary.dependencies.push(name);
        changed = true;
      }

      if (changed) {
        pkg.dependencies = sortKeys(runtime);
        pkg.devDependencies = sortKeys(dev);
      }

      return changed;
    });
  }

  /**
   * Adds a script to the application's package.json, unless one by that name
   * exists.
   *
   * @param {string} name - Script name
   * @param {string} command - The command
   * @returns {void}
   */
  public addScript(name: string, command: string): void {
    this.editJson(join(this.appDir, 'package.json'), (pkg) => {
      const scripts = (pkg.scripts ?? {}) as Record<string, string>;

      if (scripts[name] !== undefined) {
        return false;
      }

      pkg.scripts = { ...scripts, [name]: command };

      return true;
    });
  }

  /**
   * Adds environment variables to `.env.example`, which is committed, and to
   * `.env`, which the app reads in development. A variable already in a file
   * keeps its value.
   *
   * @param {Record<string, string>} variables - Name to value
   * @param {string} [comment] - Line written above them, such as the module name
   * @param {Record<string, string>} [example] - Values for `.env.example` where they differ, such as a placeholder for a generated secret
   * @returns {void}
   * @throws {RecipeError} When a value spans lines, which would write a second variable
   */
  public addEnv(variables: Record<string, string>, comment?: string, example: Record<string, string> = {}): void {
    for (const [name, value] of Object.entries({ ...variables, ...example })) {
      if (/[\n\r]/.test(value)) {
        throw CliErrors.ENV_VALUE_MULTILINE({ name });
      }
    }

    for (const file of ['.env.example', '.env']) {
      const values = file === '.env.example' ? { ...variables, ...example } : variables;
      const path = join(this.appDir, file);
      const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
      const present = new Set(
        current
          .split('\n')
          .map((line) => /^\s*(?:export\s+)?([\w.]+)\s*=/.exec(line)?.[1])
          .filter(Boolean),
      );
      const missing = Object.entries(values).filter(([name]) => !present.has(name));

      if (missing.length === 0) {
        continue;
      }

      const block = [comment ? `# ${comment}` : null, ...missing.map(([name, value]) => `${name}=${value}`)]
        .filter(Boolean)
        .join('\n');
      const separator = separatorAfter(current);

      this.write(path, `${current}${separator}${block}\n`);
    }
  }

  /**
   * Adds a service to the compose file at the project root, unless one by that
   * name exists. A project without a compose file gets a `docker-compose.yml`.
   * A file that cannot be edited safely is left alone, and a note says what to
   * add to it.
   *
   * @param {string} name - Service name, such as `redis`
   * @param {RecipeTypes.ComposeService} service - The service definition
   * @returns {void}
   */
  public addComposeService(name: string, service: RecipeTypes.ComposeService): void {
    const file = COMPOSE_FILES.find((candidate) => existsSync(join(this.root, candidate))) ?? 'docker-compose.yml';
    const path = join(this.root, file);
    const source = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const edited = addToYamlMap(source, 'services', { [name]: service });

    if (edited === null) {
      this.note(`Add this service to ${file}, which could not be edited: ${toYamlLine({ [name]: service })}`);
    } else if (edited !== source) {
      this.write(path, edited);
      this.fSummary.services.push(name);
    }
  }

  /**
   * Registers a plugin in `vercube.config.ts`: imports it and adds
   * `[Plugin, options]` to `plugins`. A plugin already listed is left alone.
   *
   * @param {object} plugin - The plugin
   * @param {string} plugin.name - The class name, such as `QueuePlugin`
   * @param {string} plugin.from - The module it is imported from
   * @param {string} [plugin.options] - The options, as code: `{ autoStart: false }`
   * @param {Record<string, ImportSpec>} [plugin.imports] - Other names the options use, name to module
   * @returns {void}
   * @throws {RecipeError} When there is no `vercube.config.ts` with a config object
   */
  public addPlugin(plugin: { name: string; from: string; options?: string; imports?: Record<string, ImportSpec> }): void {
    this.editModule(CONFIG_FILE, (mod) => {
      const config = this.configObject(mod);

      // assigned first and read back: magicast proxies the array on read
      if (config.plugins === undefined) {
        config.plugins = [];
      }

      const plugins = config.plugins as unknown[] & { $type?: string };

      if (plugins.$type !== 'array') {
        throw CliErrors.PLUGINS_NOT_ARRAY({ file: CONFIG_FILE, name: plugin.name, from: plugin.from });
      }

      if (plugins.map((entry) => pluginName(entry)).includes(plugin.name)) {
        return false;
      }

      addImport(mod, plugin.name, plugin.from);
      addImports(mod, plugin.imports);

      // `withPluginOptions` type-checks the options against the plugin, a
      // `[Plugin, options]` tuple would take anything
      if (plugin.options) {
        addImport(mod, 'withPluginOptions', '@vercube/core');
      }

      plugins.push(builders.raw(plugin.options ? `withPluginOptions(${plugin.name}, ${plugin.options})` : plugin.name));

      return true;
    });
  }

  /**
   * Sets a top-level option of `vercube.config.ts`, unless it is set.
   *
   * @param {string} key - The option, such as `health`
   * @param {string} value - Its value, as code
   * @returns {void}
   * @throws {RecipeError} When there is no `vercube.config.ts` with a config object
   */
  public setConfig(key: string, value: string): void {
    this.editModule(CONFIG_FILE, (mod) => {
      const config = this.configObject(mod);

      if (config[key] !== undefined) {
        return false;
      }

      config[key] = builders.raw(value);

      return true;
    });
  }

  /**
   * Sets one option inside a top-level option of `vercube.config.ts`, such as
   * `dts` of `build`, next to the ones that are set there already.
   *
   * @param {string} key - The top-level option, such as `build`
   * @param {string} option - The option inside it
   * @param {string} value - Its value, as code
   * @returns {boolean} Whether it has that value now: false when it is set to another, or `key` is not an object literal
   * @throws {RecipeError} When there is no `vercube.config.ts` with a config object
   */
  public setConfigOption(key: string, option: string, value: string): boolean {
    let isSet = false;

    this.editModule(CONFIG_FILE, (mod) => {
      const config = this.configObject(mod);
      const current = config[key] as ({ $type?: string } & Record<string, unknown>) | undefined;

      if (current === undefined) {
        config[key] = builders.raw(`{ ${option}: ${value} }`);
      } else if (current?.$type === 'object' && current[option] === undefined) {
        current[option] = builders.raw(value);
      } else {
        isSet = current?.$type === 'object' && String(current[option]) === value;

        return false;
      }

      isSet = true;

      return true;
    });

    return isSet;
  }

  /**
   * The driver of a storage mounted in `src/boot/Container.ts`. Mounting a
   * second one under the same name replaces it, so a recipe asks first.
   *
   * @param {string} [name] - The mount, `default` when left out, which is what a mount without a name is called
   * @returns {string | null} The class of the last mount under the name, `''` when it is not a plain class name, null when there is none
   */
  public mountedStorage(name: string = 'default'): string | null {
    const source = this.read(CONTAINER_FILE);

    if (source === null) {
      return null;
    }

    let driver: string | null = null;

    visitCalls((parseModule(source).$ast as any).body, 'mount', (call) => {
      const option = (key: string): any =>
        call.arguments[0]?.properties?.find((property: any) => (property.key?.name ?? property.key?.value) === key)?.value;
      const storage = option('storage');

      if (storage && (option('name')?.value ?? (option('name') ? null : 'default')) === name) {
        driver = storage.type === 'Identifier' ? storage.name : '';
      }
    });

    return driver;
  }

  /**
   * Binds a class in the container setup, `src/boot/Container.ts`: imports it
   * and adds `container.bind(Class)`. A class already bound is left alone.
   *
   * @param {object} binding - The class
   * @param {string} binding.name - The class name
   * @param {string} binding.from - The module it is imported from, such as `@/jobs/EmailJobs`
   * @param {boolean} [binding.default] - Whether it is the module's default export
   * @returns {void}
   * @throws {RecipeError} When the container setup cannot be found
   */
  public bind(binding: { name: string; from: string; default?: boolean }): void {
    this.editModule(CONTAINER_FILE, (mod) => {
      const setup = findContainerSetup(mod);

      if (!setup) {
        throw CliErrors.CONTAINER_SETUP_NOT_FOUND({ file: CONTAINER_FILE, binding: binding.name });
      }

      if (setup.body.some((statement: any) => isBindOf(statement, setup.param, binding.name))) {
        return false;
      }

      addImport(mod, binding.name, binding.from, binding.default);
      setup.body.push({ type: 'ExpressionStatement', expression: builders.raw(`${setup.param}.bind(${binding.name})`).$ast });

      return true;
    });
  }

  /**
   * Adds a statement to the end of the container setup in
   * `src/boot/Container.ts`, such as mounting a storage. A statement that is
   * there already, ignoring whitespace, is not added again.
   *
   * @param {string} code - The statement; `container` is the setup's container parameter
   * @param {Record<string, ImportSpec>} [imports] - Names it uses, name to module
   * @returns {void}
   * @throws {RecipeError} When the container setup cannot be found
   */
  public addToContainer(code: string, imports?: Record<string, ImportSpec>): void {
    this.editModule(CONTAINER_FILE, (mod) => {
      const setup = findContainerSetup(mod);

      if (!setup) {
        throw CliErrors.CONTAINER_SETUP_NOT_FOUND({ file: CONTAINER_FILE, code });
      }

      // the variable, not a property or a string that happens to say "container"
      const statements = parseStatements(code).map((statement) => renameIdentifier(statement, 'container', setup.param));

      if (hasStatements(setup.body, statements)) {
        return false;
      }

      addImports(mod, imports);
      setup.body.push(...statements);

      return true;
    });
  }

  /**
   * Adds a statement to the entry, `src/index.ts`: right before the
   * `createApp()` call, or at the end. A statement that is there already,
   * ignoring whitespace, is not added again.
   *
   * @param {string} code - The statement
   * @param {object} [options] - Where and what it needs
   * @param {'before-create-app' | 'end'} [options.position] - Where it goes, the end by default
   * @param {Record<string, ImportSpec>} [options.imports] - Names it uses, name to module
   * @returns {void}
   * @throws {RecipeError} When the entry or its `createApp()` call cannot be found
   */
  public addToEntry(
    code: string,
    options: { position?: 'before-create-app' | 'end'; imports?: Record<string, ImportSpec> } = {},
  ): void {
    this.editModule(ENTRY_FILE, (mod) => {
      const body = (mod.$ast as any).body as any[];

      const statements = parseStatements(code);

      if (hasStatements(body, statements)) {
        return false;
      }

      if (options.position === 'before-create-app') {
        const index = body.findIndex((statement) => callsFunction(statement, 'createApp'));

        if (index === -1) {
          throw CliErrors.CREATE_APP_NOT_FOUND({ file: ENTRY_FILE, code });
        }

        body.splice(index, 0, ...statements);
      } else {
        body.push(...statements);
      }

      addImports(mod, options.imports);

      return true;
    });
  }

  /**
   * Sets the default export of the entry, `src/index.ts`: replaces the
   * `{ fetch }` object the templates export, or adds one at the end. For a
   * platform that runs the module's default export, such as Cloudflare Workers.
   *
   * @param {string} code - The statements, the last of which is the `export default`
   * @param {object} [options] - What they need and what they make redundant
   * @param {Record<string, ImportSpec>} [options.imports] - Names the code uses, name to module
   * @param {string[]} [options.unused] - Imported names to drop when nothing uses them any more
   * @returns {void}
   * @throws {RecipeError} When the entry cannot be found, or already exports something else by default
   */
  public setDefaultExport(code: string, options: { imports?: Record<string, ImportSpec>; unused?: string[] } = {}): void {
    this.editModule(ENTRY_FILE, (mod) => {
      const body = (mod.$ast as any).body as any[];
      const statements = parseStatements(code);

      if (hasStatements(body, statements)) {
        return false;
      }

      const index = body.findIndex((statement) => statement.type === 'ExportDefaultDeclaration');

      if (index === -1) {
        body.push(...statements);
      } else if (isFetchExport(body[index])) {
        body.splice(index, 1, ...statements);
      } else {
        // whatever else it exports is the user's, and replacing it would lose it
        throw CliErrors.DEFAULT_EXPORT_CONFLICT({ file: ENTRY_FILE, code });
      }

      addImports(mod, options.imports);

      for (const name of options.unused ?? []) {
        // once in the import itself: nothing else names it
        if (mod.imports[name] && (mod.generate().code.match(new RegExp(String.raw`\b${name}\b`, 'g')) ?? []).length === 1) {
          delete mod.imports[name];
        }
      }

      return true;
    });
  }

  /**
   * Edits a JSON file of the application, such as tsconfig.json. Written back
   * only when `edit` reports a change. Comments are not kept.
   *
   * @param {string} file - Path relative to the application
   * @param {(json: Record<string, any>) => boolean} edit - Returns whether it changed something
   * @returns {void}
   * @throws {RecipeError} When the file is missing or is not plain JSON
   */
  public updateJson(file: string, edit: (json: Record<string, any>) => boolean): void {
    const path = join(this.appDir, file);

    if (!existsSync(path)) {
      throw CliErrors.JSON_FILE_NOT_FOUND({ file: relative(this.root, path) });
    }

    try {
      this.editJson(path, edit);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw CliErrors.JSON_NOT_PLAIN({ file: relative(this.root, path) });
      }

      throw error;
    }
  }

  /**
   * Appends lines to a text file of the application, such as `.gitignore`,
   * leaving out the ones it has. The file is created when missing.
   *
   * @param {string} file - Path relative to the application
   * @param {string[]} lines - The lines
   * @returns {void}
   */
  public addLines(file: string, lines: string[]): void {
    const path = join(this.appDir, file);
    const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const present = new Set(current.split('\n').map((line) => line.trim()));
    const missing = lines.filter((line) => !present.has(line.trim()));

    if (missing.length > 0) {
      this.write(path, `${current}${separatorAfter(current)}${missing.join('\n')}\n`);
    }
  }

  /**
   * Allows packages a recipe adds to run their install scripts. pnpm refuses to
   * install a package with an unapproved build script; the CLI writes the
   * approvals to pnpm-workspace.yaml when the project uses pnpm.
   *
   * @param {string[]} packages - Package names
   * @returns {void}
   */
  public allowBuilds(packages: string[]): void {
    for (const name of packages) {
      if (!this.fSummary.builds.includes(name)) {
        this.fSummary.builds.push(name);
      }
    }
  }

  /**
   * Puts every file this project changed back as it was, and removes the ones
   * it created, with the directories it created for them. Used when a recipe
   * fails halfway, so a project is never left with some of a module's edits,
   * nor with the empty directories of files that are gone again.
   *
   * @returns {string[]} The files that could not be restored
   */
  public rollback(): string[] {
    const failed: string[] = [];

    // every file is tried: one that cannot be restored must not keep the others changed
    for (const [path, content] of [...this.fOriginals].toReversed()) {
      try {
        if (content === null) {
          rmSync(path, { force: true });
        } else {
          writeFileSync(path, content);
        }
      } catch {
        failed.push(relative(this.root, path));
      }
    }

    this.fOriginals.clear();

    // innermost first. Only a directory this project made, and only while it
    // is empty: `rmdir` refuses one that holds something, which then is not ours
    for (const directory of this.fDirectories.toReversed()) {
      try {
        rmdirSync(directory);
      } catch {
        // not empty, or gone already
      }
    }

    this.fDirectories.length = 0;

    return failed;
  }

  /**
   * Leaves a one-line note for the summary, such as a command to run.
   *
   * @param {string} note - The note
   * @returns {void}
   */
  public note(note: string): void {
    if (!this.fSummary.notes.includes(note)) {
      this.fSummary.notes.push(note);
    }
  }

  /**
   * Resolves a path of the application, refusing one that leaves it.
   *
   * @param {string} file - Path relative to the application
   * @returns {string} The absolute path
   * @throws {RecipeError} When the path is outside the application
   */
  private appPath(file: string): string {
    const path = join(this.appDir, file);
    const inside = relative(this.appDir, path);

    if (inside.startsWith('..') || isAbsolute(inside)) {
      throw CliErrors.PATH_OUTSIDE_APP({ file });
    }

    return path;
  }

  /**
   * The config object of `vercube.config.ts`, `defineConfig({ ... })` or a
   * plain default export.
   *
   * @param {Module} mod - The parsed config file
   * @returns {Record<string, any>} The object, proxied by magicast
   * @throws {RecipeError} When the default export is not a config object
   */
  private configObject(mod: Module): Record<string, any> {
    let config: Record<string, any> | undefined;

    try {
      config = getDefaultExportOptions(mod) as Record<string, any>;
    } catch {
      config = undefined;
    }

    if ((config as { $type?: string } | undefined)?.$type !== 'object') {
      throw CliErrors.CONFIG_EXPORT_UNSUPPORTED({ file: CONFIG_FILE });
    }

    return config!;
  }

  /**
   * Parses a TypeScript file of the application, lets `edit` change it and
   * writes it back when it reports a change.
   *
   * @param {string} file - Path relative to the application
   * @param {(mod: Module) => boolean} edit - Returns whether it changed something
   * @returns {void}
   * @throws {RecipeError} When the file is missing or does not parse
   */
  private editModule(file: string, edit: (mod: Module) => boolean): void {
    const path = join(this.appDir, file);

    if (!existsSync(path)) {
      throw CliErrors.SOURCE_FILE_NOT_FOUND({ file: relative(this.root, path) });
    }

    let mod: Module;

    try {
      mod = parseModule(readFileSync(path, 'utf8'));
    } catch (error) {
      throw CliErrors.SOURCE_FILE_UNPARSABLE({ file: relative(this.root, path), reason: (error as Error).message });
    }

    if (edit(mod)) {
      this.write(path, generateCode(mod).code);
    }
  }

  /**
   * Reads a JSON file, lets `edit` change it and writes it back when it
   * reports a change, two-space indented as package managers write it.
   *
   * @param {string} path - Absolute path
   * @param {(json: Record<string, unknown>) => boolean} edit - Returns whether it changed something
   * @returns {void}
   */
  private editJson(path: string, edit: (json: Record<string, unknown>) => boolean): void {
    const json = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;

    if (edit(json)) {
      this.write(path, `${JSON.stringify(json, null, 2)}\n`);
    }
  }

  /**
   * Writes a file and records it for the summary. Unchanged content is not
   * written.
   *
   * @param {string} path - Absolute path
   * @param {string} content - The content
   * @returns {void}
   */
  private write(path: string, content: string): void {
    const exists = existsSync(path);

    if (exists && readFileSync(path, 'utf8') === content) {
      return;
    }

    // what it held before the first change, for rollback()
    if (!this.fOriginals.has(path)) {
      this.fOriginals.set(path, exists ? readFileSync(path, 'utf8') : null);
    }

    this.makeDirectory(dirname(path));
    writeFileSync(path, content);

    const file = relative(this.root, path);
    const list = exists ? this.fSummary.updated : this.fSummary.created;

    if (!this.fSummary.created.includes(file) && !list.includes(file)) {
      list.push(file);
    }
  }

  /**
   * Creates a directory with the ones above it that are missing, and records
   * each one it made for {@link Project.rollback}.
   *
   * @param {string} directory - Absolute path
   * @returns {void}
   */
  private makeDirectory(directory: string): void {
    const missing: string[] = [];

    for (let current = directory; !existsSync(current) && dirname(current) !== current; current = dirname(current)) {
      missing.unshift(current);
    }

    mkdirSync(directory, { recursive: true });
    this.fDirectories.push(...missing);
  }
}

/**
 * Reads the `package.json` of an installed package, found the way Node finds
 * it: through the `node_modules` of each directory up from the application.
 *
 * @param {string} from - The directory to start in
 * @param {string} name - The package name
 * @returns {Record<string, unknown> | null} The manifest, null when the package is not installed
 */
function installedManifest(from: string, name: string): Record<string, unknown> | null {
  for (let dir = from; ; dir = dirname(dir)) {
    const file = join(dir, 'node_modules', name, 'package.json');

    if (existsSync(file)) {
      return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    }

    if (dirname(dir) === dir) {
      return null;
    }
  }
}

/**
 * Lists the files of a directory, recursively, relative to it.
 *
 * @param {string} dir - The directory
 * @returns {string[]} The files
 */
export function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)));
}

/**
 * Imports a name into a module, unless it is imported already.
 *
 * @param {Module} mod - The module
 * @param {string} name - The local name
 * @param {string} from - The module it comes from
 * @param {boolean} [isDefault] - Whether it is the default export
 * @param {boolean} [isType] - Whether it is a type, imported with `import type`
 * @returns {void}
 */
function addImport(mod: Module, name: string, from: string, isDefault?: boolean, isType?: boolean): void {
  const existing = mod.imports[name] as { from?: string; imported?: string } | undefined;

  if (existing) {
    // the same name from another module would bind or register the wrong class
    if (existing.from !== from || (existing.imported === 'default') !== Boolean(isDefault)) {
      throw CliErrors.IMPORT_NAME_CONFLICT({ name, existing: existing.from, from });
    }

    return;
  }

  if (!isType) {
    mod.imports.$append({ imported: isDefault ? 'default' : name, local: name, from });

    return;
  }

  // `import type`, which magicast cannot write: `verbatimModuleSyntax` needs it
  // for a type, and a value import of a type-only export fails at runtime
  const body = (mod.$ast as any).body as any[];
  const last = body.findLastIndex((statement) => statement.type === 'ImportDeclaration');
  const statement = isDefault ? `import type ${name} from '${from}';` : `import type { ${name} } from '${from}';`;

  body.splice(last + 1, 0, ...parseStatements(statement));
}

/**
 * Imports names into a module, unless they are imported already.
 *
 * @param {Module} mod - The module
 * @param {Record<string, ImportSpec>} [imports] - Name to module
 * @returns {void}
 */
function addImports(mod: Module, imports?: Record<string, ImportSpec>): void {
  for (const [name, spec] of Object.entries(imports ?? {})) {
    const {
      from,
      default: isDefault,
      type: isType,
    } = typeof spec === 'string' ? { from: spec, default: false, type: false } : spec;

    addImport(mod, name, from, isDefault, isType);
  }
}

/**
 * Parses statements to AST nodes.
 *
 * @param {string} code - The statements
 * @returns {any[]} The nodes
 */
function parseStatements(code: string): any[] {
  return (parseModule(code).$ast as any).body;
}

/** Node properties that say where code is, not what it is. */
const POSITION_KEYS = new Set([
  'loc',
  'start',
  'end',
  'range',
  'extra',
  'comments',
  'leadingComments',
  'trailingComments',
  'innerComments',
  'tokens',
  'original',
]);

/**
 * A key that is equal for two nodes holding the same code, whatever their
 * formatting: the node without its positions and comments.
 *
 * @param {any} node - The node
 * @returns {string} The key
 */
function astKey(node: any): string {
  return JSON.stringify(node, (key, value) => (POSITION_KEYS.has(key) ? undefined : value));
}

/**
 * Whether a list of statements already holds every given statement, compared
 * by syntax, so formatting differs freely while a different literal does not.
 *
 * @param {any[]} body - The statements
 * @param {any[]} statements - The statements to look for
 * @returns {boolean} True when they are all there
 */
function hasStatements(body: any[], statements: any[]): boolean {
  const present = new Set(body.map((statement) => astKey(statement)));

  return statements.every((statement) => present.has(astKey(statement)));
}

/**
 * Renames an identifier used as a variable within a node, leaving property
 * names and strings alone.
 *
 * @param {any} node - The node, changed in place
 * @param {string} from - The name
 * @param {string} to - The new name
 * @returns {any} The node
 */
function renameIdentifier(node: any, from: string, to: string): any {
  if (from === to) {
    return node;
  }

  const visit = (current: any, parent: any, key: string): void => {
    if (!current || typeof current !== 'object') {
      return;
    }

    if (Array.isArray(current)) {
      for (const item of current) {
        visit(item, parent, key);
      }

      return;
    }

    const isPropertyName =
      (parent?.type === 'MemberExpression' && key === 'property' && !parent.computed) ||
      ((parent?.type === 'ObjectProperty' || parent?.type === 'Property') && key === 'key' && !parent.computed);

    if (current.type === 'Identifier' && current.name === from && !isPropertyName) {
      current.name = to;
    }

    for (const [childKey, child] of Object.entries(current)) {
      if (!POSITION_KEYS.has(childKey)) {
        visit(child, current, childKey);
      }
    }
  };

  visit(node, null, '');

  return node;
}

/**
 * Whether a node calls a function by name somewhere inside it.
 *
 * @param {any} node - The node
 * @param {string} name - The function name
 * @returns {boolean} True when it does
 */
function callsFunction(node: any, name: string): boolean {
  if (!node || typeof node !== 'object') {
    return false;
  }

  if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === name) {
    return true;
  }

  return Object.entries(node).some(([key, child]) => !POSITION_KEYS.has(key) && callsFunction(child, name));
}

/**
 * Visits every call of a method by name inside a node, in source order.
 *
 * @param {any} node - The node
 * @param {string} method - The method name, `mount` for `manager.mount()`
 * @param {(call: any) => void} visit - Receives each call
 * @returns {void}
 */
function visitCalls(node: any, method: string, visit: (call: any) => void): void {
  if (!node || typeof node !== 'object') {
    return;
  }

  if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' && node.callee.property?.name === method) {
    visit(node);
  }

  for (const [key, child] of Object.entries(node)) {
    if (!POSITION_KEYS.has(key)) {
      visitCalls(child, method, visit);
    }
  }
}

/**
 * Whether a statement is the default export of the templates, `{ fetch:
 * app.fetch.bind(app) }`. A handler with code of its own is the user's.
 *
 * @param {any} statement - An `export default` statement
 * @returns {boolean} True when replacing it loses nothing
 */
function isFetchExport(statement: any): boolean {
  const declaration = statement?.declaration;
  const property =
    declaration?.type === 'ObjectExpression' && declaration.properties.length === 1 ? declaration.properties[0] : null;

  if ((property?.key?.name ?? property?.key?.value) !== 'fetch') {
    return false;
  }

  let handler = property.value;

  while (handler?.type === 'TSAsExpression' || handler?.type === 'TSSatisfiesExpression') {
    handler = handler.expression;
  }

  const app = handler?.arguments?.[0]?.name;

  return (
    app !== undefined &&
    handler.arguments.length === 1 &&
    handler.callee?.property?.name === 'bind' &&
    handler.callee.object?.property?.name === 'fetch' &&
    handler.callee.object.object?.name === app
  );
}

/**
 * The class name of a `plugins` entry: `Plugin`, `[Plugin, options]` or
 * `withPluginOptions(Plugin, options)`.
 *
 * @param {unknown} entry - The entry, proxied by magicast
 * @returns {string | undefined} The name
 */
function pluginName(entry: unknown): string | undefined {
  const node = (entry as { $ast?: any })?.$ast ?? entry;
  let target = node;

  if (node?.type === 'ArrayExpression') {
    target = node.elements[0];
  } else if (node?.type === 'CallExpression') {
    target = node.arguments[0];
  }

  return target?.type === 'Identifier' ? target.name : undefined;
}

/**
 * Finds the function the container is set up in: an exported function whose
 * first parameter is the container, `useContainer` in the starter templates.
 *
 * @param {Module} mod - The parsed file
 * @returns {{ body: any[]; param: string } | null} Its statements and the parameter name
 */
function findContainerSetup(mod: Module): { body: any[]; param: string } | null {
  const exported: any[] = [];
  const local: any[] = [];

  for (const statement of (mod.$ast as any).body) {
    const isExport = statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration';
    const declaration = isExport ? statement.declaration : statement;

    if (declaration?.type === 'FunctionDeclaration') {
      (isExport ? exported : local).push(declaration);
    }
  }

  // the exported setup is the one the entry calls; a local helper only when nothing is exported
  const candidates = exported.length > 0 ? exported : local;

  const setup =
    candidates.find((fn) => fn.id?.name === 'useContainer') ??
    candidates.find((fn) => fn.params[0]?.typeAnnotation?.typeAnnotation?.typeName?.name === 'Container');
  const param = setup?.params[0]?.name;

  return setup && param ? { body: setup.body.body, param } : null;
}

/**
 * Whether a statement is `container.bind(Name)`.
 *
 * @param {any} statement - The statement
 * @param {string} param - The container parameter name
 * @param {string} name - The class name
 * @returns {boolean} True when it binds the class
 */
function isBindOf(statement: any, param: string, name: string): boolean {
  const call = statement?.type === 'ExpressionStatement' ? statement.expression : null;

  return (
    call?.type === 'CallExpression' &&
    call.callee?.type === 'MemberExpression' &&
    call.callee.object?.name === param &&
    call.callee.property?.name === 'bind' &&
    call.arguments[0]?.type === 'Identifier' &&
    call.arguments[0].name === name
  );
}

/**
 * What goes between the content of a file and a block appended to it: a blank
 * line, unless the file is empty or already ends in one.
 *
 * @param {string} current - The content
 * @returns {string} The separator
 */
function separatorAfter(current: string): string {
  if (current === '' || current.endsWith('\n\n')) {
    return '';
  }

  return current.endsWith('\n') ? '\n' : '\n\n';
}

/**
 * Sorts an object by key, as package managers keep dependency lists.
 *
 * @param {Record<string, string>} object - The object
 * @returns {Record<string, string>} A sorted copy
 */
function sortKeys(object: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(object).toSorted(([a], [b]) => a.localeCompare(b)));
}
