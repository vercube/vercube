import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { CliErrors } from '../Errors/Catalog';

/** What the static export needs to know about a route, a subset of the `routes` introspection section. */
export interface StaticRoute {
  method: string;
  /** Route template, such as `/users/:id`. */
  path: string;
  args: Array<{ type: string }>;
  /** Set on `@Sse()` routes. */
  sse?: true;
  /** Set on infrastructure routes: health probes, devtools. */
  internal?: true;
}

/** One file the export wrote. */
export interface StaticFile {
  /** The path that was requested. */
  path: string;
  /** Where the response was written, relative to the output directory. */
  file: string;
  bytes: number;
}

/** One route or path the export left out. */
export interface StaticSkip {
  /** `GET /users/:id`, or the requested path. */
  route: string;
  reason: string;
}

/** What a static export did. */
export interface StaticReport {
  directory: string;
  written: StaticFile[];
  skipped: StaticSkip[];
  /** Static directories copied into the output. */
  copied: string[];
}

/** Options of {@link exportStatic}. */
export interface StaticExportOptions {
  /** Answers a request, as the built application does. */
  fetch: (request: Request) => Response | Promise<Response>;
  /** The routes of the application. */
  routes: StaticRoute[];
  /** Where the files go. Emptied first. */
  directory: string;
  /**
   * The project the export belongs to. The output has to be a directory of its
   * own inside it. Defaults to the current directory.
   */
  root?: string;
  /** Directories the output must not be, contain or be inside of, such as `src` and the build output. */
  protect?: string[];
  /**
   * Directories copied into the output before anything is rendered, such as
   * `public`, from the root of the project. Their files get the URLs the server
   * has them at: a single directory is the root of the site, and each of
   * several is served under its own name.
   */
  publicDirs?: string[];
  /** Paths to render besides the routes that need no input, such as `/users/1` for `/users/:id`. */
  paths?: string[];
  /** The origin requests are made against. Only its host can show up in a response. */
  origin?: string;
  /** Milliseconds a path may take to answer in full, 30000 by default. A handler or a stream that never ends is given up on. */
  timeout?: number;
  /** Writes `.nojekyll` and a `404.html`, which GitHub Pages looks for. */
  githubPages?: boolean;
}

export { StaticExportError } from './StaticExportError';

/**
 * Left in a directory the export wrote, so the next run knows the directory
 * is its own to empty.
 */
const MARKER = '.vercube-static';

/** The fallback page of a static host that has no `index.html` to fall back to. */
const NOT_FOUND_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Not found</title>
  </head>
  <body>
    <h1>Not found</h1>
  </body>
</html>
`;

/**
 * Sorts the routes of an application into the ones a static host can serve
 * and the ones that need a server.
 *
 * A route can be rendered ahead of time when it is a `GET` that reads nothing
 * from the request: no parameter, query, header, body or cookie. Its answer is
 * the same for everybody, so it can be a file.
 *
 * @param {StaticRoute[]} routes - The routes of the application
 * @returns {{ paths: string[]; skipped: StaticSkip[] }} The paths to render, and why each other route is left out
 */
export function selectStaticRoutes(routes: StaticRoute[]): { paths: string[]; skipped: StaticSkip[] } {
  const paths: string[] = [];
  const skipped: StaticSkip[] = [];

  for (const route of routes) {
    if (route.internal || route.method === 'OPTIONS') {
      continue;
    }

    const name = `${route.method} ${route.path}`;

    if (route.method === 'HEAD') {
      // the twin every GET registers says nothing new; one without a GET has no body to save
      if (!routes.some((other) => other.method === 'GET' && other.path === route.path)) {
        skipped.push({ route: name, reason: 'a HEAD has no body to save' });
      }
    } else if (route.method !== 'GET') {
      skipped.push({ route: name, reason: `a ${route.method} needs a server` });
    } else if (route.sse) {
      skipped.push({ route: name, reason: 'an event stream needs a server' });
    } else if (/[:*({\\]/.test(route.path)) {
      skipped.push({ route: name, reason: 'the path has parameters: list the paths to render with --routes' });
    } else if (route.args.length > 0) {
      const kinds = [...new Set(route.args.map((arg) => arg.type))].join(', ');

      skipped.push({
        route: name,
        reason: `the handler reads the request (${kinds}): list the path with --routes to render it anyway`,
      });
    } else {
      // `@Controller('/api/posts')` with `@Get('/')` is the route `/api/posts/`:
      // the file is `api/posts`, which a static host serves without the slash
      paths.push(route.path.length > 1 ? route.path.replace(/\/+$/, '') : route.path);
    }
  }

  return { paths: [...new Set(paths)], skipped };
}

/**
 * The file a rendered path is written to. A page becomes `index.html` in a
 * directory of its name, which is how a static host serves `/about`. Anything
 * else keeps the path it was requested at, so `fetch('/api/posts')` works
 * against the export as it does against the server.
 *
 * @param {string} path - The requested path, such as `/api/posts`
 * @param {string | null} contentType - The `Content-Type` of the response
 * @returns {string} The file, relative to the output directory
 */
export function staticFileFor(path: string, contentType: string | null): string {
  const clean = path
    .split(/[?#]/)[0]
    .replaceAll(/^\/+|\/+$/g, '')
    .split('/')
    .map(decodeSegment)
    .join('/');
  const html = (contentType ?? '').toLowerCase().startsWith('text/html');

  if (html) {
    return clean === '' || clean.endsWith('.html') ? clean || 'index.html' : `${clean}/index.html`;
  }

  if (clean === '') {
    return (contentType ?? '').toLowerCase().includes('json') ? 'index.json' : 'index';
  }

  return clean;
}

/**
 * Writes an application as static files: copies its public directories, then
 * requests every path that can be rendered ahead of time and saves the
 * answers.
 *
 * Nothing fails silently. A route that needs a server, a path that did not
 * answer 200 and a file that would overwrite another are all in the report.
 *
 * @param {StaticExportOptions} options - What to render and where to
 * @returns {Promise<StaticReport>} What was written, copied and left out
 */
export async function exportStatic(options: StaticExportOptions): Promise<StaticReport> {
  const directory = resolve(options.directory);
  const origin = options.origin ?? 'http://localhost';
  const timeout = options.timeout ?? 30_000;
  const root = resolve(options.root ?? process.cwd());
  // the default `public` is merged into the directories of the project, so one can be named twice
  const publicDirs = [...new Set((options.publicDirs ?? []).map((dir) => resolve(root, dir)))];
  const selected = selectStaticRoutes(options.routes);
  const report: StaticReport = { directory, written: [], skipped: [...selected.skipped], copied: [] };

  assertOutput(directory, root, [...(options.protect ?? []), ...publicDirs]);

  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, MARKER), 'Written by `vercube build --target`. The directory is emptied on every export.\n');

  for (const source of publicDirs) {
    if (existsSync(source) && statSync(source).isDirectory()) {
      const name = publicDirs.length > 1 ? relative(root, source) : '';

      if (!isInside(root, source) && name !== '') {
        // its name would lead out of the output directory as well
        report.skipped.push({
          route: name.split(sep).join('/'),
          reason: 'one of several public directories, and outside the project: no URL leads to it on the server either',
        });
        continue;
      }

      report.skipped.push(...copyPublic(source, join(directory, name)).map((file) => skippedLink(join(name, file))));
      report.copied.push(source);
    }
  }

  const requested = (options.paths ?? []).map((path) => (path.startsWith('/') ? path : `/${path}`));

  // a path listed by hand is rendered whatever its route reads, so it is not "left out"
  report.skipped = report.skipped.filter(
    (skip) => !requested.some((path) => skip.route === `GET ${path}` || skip.route === `GET ${path}/`),
  );

  const explicit = new Set(requested);
  const paths = [...new Set([...selected.paths, ...requested])];

  for (const path of paths) {
    // resolved the way a server would, so `/a/../b` is `/b` before it names a file
    const url = new URL(path, origin);
    const deadline = Date.now() + timeout;
    let response: Response;
    let body: Uint8Array = EMPTY;

    try {
      const answer = await answerWithin(options.fetch, url, timeout);

      if (answer === TIMED_OUT) {
        report.skipped.push({
          route: `GET ${path}`,
          reason: `did not answer within ${timeout / 1000}s: a request that waits for something needs a server`,
        });
        continue;
      }

      response = answer;

      if (response.status === 200) {
        // the whole body: a stream is only a file once it has ended
        const read = await readBody(response, Math.max(0, deadline - Date.now()));

        if (read === TIMED_OUT) {
          report.skipped.push({
            route: `GET ${path}`,
            reason: `did not finish within ${timeout / 1000}s: a stream that does not end needs a server`,
          });
          continue;
        }

        body = read;
      }
    } catch (error) {
      report.skipped.push({ route: `GET ${path}`, reason: `the request failed: ${(error as Error).message}` });
      continue;
    }

    if (response.status !== 200) {
      // release the body of an answer that is not kept
      await response.body?.cancel().catch(() => {});
      report.skipped.push({
        route: `GET ${path}`,
        reason: explicit.has(path)
          ? `answered ${response.status}`
          : `answered ${response.status}, a static host can only serve a 200`,
      });
      continue;
    }

    const file = staticFileFor(url.pathname, response.headers.get('content-type'));
    const target = join(directory, file);

    // never outside the output directory, whatever the path says
    if (target !== directory && !target.startsWith(directory + sep)) {
      report.skipped.push({ route: `GET ${path}`, reason: 'the path leaves the output directory' });
      continue;
    }

    const conflict = findConflict(directory, file);

    if (conflict) {
      report.skipped.push({ route: `GET ${path}`, reason: conflict });
      continue;
    }

    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
    report.written.push({ path, file, bytes: body.byteLength });
  }

  if (options.githubPages) {
    // For a site published from a branch: without it GitHub runs Jekyll over
    // the files, which drops the ones starting with an underscore. A deploy
    // through GitHub Actions runs no Jekyll and leaves dotfiles out anyway.
    writeFileSync(join(directory, '.nojekyll'), '');

    const notFound = join(directory, '404.html');
    const index = join(directory, 'index.html');

    if (!existsSync(notFound)) {
      // a single-page application answers unknown paths with itself and routes on the client
      if (existsSync(index)) {
        cpSync(index, notFound);
      } else {
        writeFileSync(notFound, NOT_FOUND_PAGE);
      }
    }
  }

  return report;
}

/** The body of an answer that has none. */
const EMPTY = new Uint8Array(0);

/** What {@link answerWithin} and {@link readBody} resolve to when the time is up. */
const TIMED_OUT: unique symbol = Symbol('timed out');

/**
 * Asks for a path, for a limited time. When it is up the request is aborted, so
 * a handler that listens to its signal stops.
 *
 * @param {StaticExportOptions['fetch']} fetch - Answers the request
 * @param {URL} url - The path to ask for
 * @param {number} ms - How long the answer may take
 * @returns {Promise<Response | typeof TIMED_OUT>} The response, or `TIMED_OUT`
 */
async function answerWithin(fetch: StaticExportOptions['fetch'], url: URL, ms: number): Promise<Response | typeof TIMED_OUT> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const expired = new Promise<typeof TIMED_OUT>((settle) => {
    timer = setTimeout(() => {
      settle(TIMED_OUT);
      controller.abort();
    }, ms);
  });

  try {
    // called in here, so a handler that throws at once rejects like any other
    const answer = (async () => fetch(new Request(url, { signal: controller.signal })))();

    // an answer that comes after all is dropped with its body, and a failure is not reported twice
    answer.then((late) => (controller.signal.aborted ? late.body?.cancel() : undefined)).catch(() => {});

    return await Promise.race([answer, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Copies a public directory the way the server reads it: a link is followed to
 * the file it names, and one that leaves the directory is left out. The copy
 * holds no links, so nothing written into it later can end up elsewhere.
 *
 * @param {string} source - The directory
 * @param {string} target - Where its files go
 * @returns {string[]} The links left out, relative to the directory
 */
function copyPublic(source: string, target: string): string[] {
  const root = realpathSync(source);
  const skipped: string[] = [];

  const copy = (path: string, parents: string[]): void => {
    for (const name of readdirSync(join(source, path))) {
      const file = join(path, name);
      let real: string;

      try {
        real = realpathSync(join(source, file));
      } catch {
        // the link names nothing
        skipped.push(file);
        continue;
      }

      if (!real.startsWith(root + sep) || parents.includes(real)) {
        skipped.push(file);
      } else if (statSync(real).isDirectory()) {
        copy(file, [...parents, real]);
      } else {
        mkdirSync(dirname(join(target, file)), { recursive: true });
        copyFileSync(real, join(target, file));
      }
    }
  };

  mkdirSync(target, { recursive: true });
  copy('', [root]);

  return skipped;
}

/**
 * How a link that was not copied is reported.
 *
 * @param {string} file - The link, relative to the output directory
 * @returns {StaticSkip} The entry of the report
 */
function skippedLink(file: string): StaticSkip {
  return {
    route: `/${file.split(sep).join('/')}`,
    reason: 'the link leaves its public directory or leads nowhere, and the server does not serve it either',
  };
}

/**
 * Reads the body of a response to its end, for a limited time. A body that is
 * still going when the time is up is cancelled, so its source stops and the
 * process is free to exit.
 *
 * @param {Response} response - The response
 * @param {number} ms - How long the body may take
 * @returns {Promise<Uint8Array | typeof TIMED_OUT>} The body, or `TIMED_OUT`
 */
async function readBody(response: Response, ms: number): Promise<Uint8Array | typeof TIMED_OUT> {
  const reader = response.body?.getReader();

  if (!reader) {
    return EMPTY;
  }

  const chunks: Uint8Array[] = [];
  let size = 0;
  let expired = false;

  const timer = setTimeout(() => {
    expired = true;
    reader.cancel().catch(() => {});
  }, ms);

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      chunks.push(value);
      size += value.byteLength;
    }
  } catch (error) {
    if (!expired) {
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }

  if (expired) {
    return TIMED_OUT;
  }

  const body = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return body;
}

/**
 * Decodes one segment of a path for use as a file name: a static host looks
 * for `café`, not `caf%C3%A9`. A segment that would decode to something that
 * is not a name (a separator, a parent directory) is kept as it is.
 *
 * @param {string} segment - A segment of a URL path
 * @returns {string} The file name
 */
function decodeSegment(segment: string): string {
  try {
    const decoded = decodeURIComponent(segment);

    return /[\\/\0]/.test(decoded) || decoded === '..' || decoded === '.' ? segment : decoded;
  } catch {
    return segment;
  }
}

/**
 * Refuses an output directory that the export must not empty: anything that
 * is not a directory of its own inside the project, and a directory that has
 * files in it the export did not write.
 *
 * @param {string} directory - The output directory
 * @param {string} root - The project
 * @param {string[]} reserved - Directories of the project the output must stay clear of
 * @returns {void}
 * @throws {StaticExportError} When the directory is not safe to empty
 */
function assertOutput(directory: string, root: string, reserved: string[]): void {
  if (directory === root || !isInside(root, directory)) {
    throw CliErrors.STATIC_OUTPUT_OUTSIDE_PROJECT({ directory });
  }

  for (const other of [
    join(root, 'src'),
    join(root, 'node_modules'),
    join(root, '.git'),
    ...reserved.map((path) => resolve(path)),
  ]) {
    if (isInside(other, directory) || isInside(directory, other)) {
      throw CliErrors.STATIC_OUTPUT_OVERLAPS({ directory, other });
    }
  }

  if (existsSync(directory) && !existsSync(join(directory, MARKER)) && readdirSync(directory).length > 0) {
    throw CliErrors.STATIC_OUTPUT_NOT_EMPTY({ directory });
  }
}

/**
 * Whether a path is a directory or lies in it.
 *
 * @param {string} parent - The directory
 * @param {string} child - The path
 * @returns {boolean} True when it does
 */
function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child);

  return path === '' || (!path.startsWith('..') && !path.startsWith(sep) && !/^[a-zA-Z]:/.test(path));
}

/**
 * Tells why a file cannot be written: a file system has no place for both
 * `api/posts` (a file) and `api/posts/1` (a file in a directory of that name).
 *
 * @param {string} directory - The output directory
 * @param {string} file - The file about to be written, relative to it
 * @returns {string | undefined} The reason, or undefined when the file can be written
 */
function findConflict(directory: string, file: string): string | undefined {
  const target = join(directory, file);

  if (existsSync(target)) {
    return statSync(target).isDirectory()
      ? `${file} is already a directory: a static host cannot serve a path and paths under it unless the first is a page`
      : `${file} was already written by a public file or another route`;
  }

  const segments = file.split('/');

  for (let depth = 1; depth < segments.length; depth++) {
    const parent = join(directory, ...segments.slice(0, depth));

    if (existsSync(parent) && !statSync(parent).isDirectory()) {
      return `${segments.slice(0, depth).join('/')} is already a file, so nothing can be written under it`;
    }
  }

  return undefined;
}

/**
 * Renders a report for the terminal.
 *
 * @param {StaticReport} report - What the export did
 * @returns {string[]} One line per file and per route left out
 */
export function formatStaticReport(report: StaticReport): string[] {
  const lines: string[] = [];

  for (const file of report.written) {
    lines.push(`  ${file.path} -> ${file.file} (${file.bytes} B)`);
  }

  if (report.skipped.length > 0) {
    lines.push('', 'Not exported:');

    for (const skip of report.skipped) {
      lines.push(`  ${skip.route}: ${skip.reason}`);
    }
  }

  return lines;
}
