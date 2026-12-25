/**
 * A path in OpenAPI templating.
 */
export interface OpenApiPath {
  /** Path in OpenAPI syntax, e.g. `/pages/{id}`. */
  path: string;
  /** Names of the path parameters, in order of appearance. */
  params: string[];
  /** Names of the parameters of the route this path goes without. */
  absent: string[];
  /** Regular expressions parameters are constrained with, by name. */
  patterns: Record<string, string>;
}

/** A path parameter of a route template. */
interface PathParam {
  name: string;
  pattern?: string;
}

/** Part of a route template: text, a parameter, or parts the path may go without. */
type PathPart = string | PathParam | { optional: PathPart[] };

/**
 * Converts a rou3 1.0 route path to OpenAPI path templating.
 *
 * - `:name` becomes `{name}`; its modifier (`?`, `+`, `*`) and regular
 *   expression (`:id(\d+)`) are dropped from the path, the expression
 *   becoming its `pattern`
 * - `**:name` (named catch-all) becomes `{name}`
 * - `**` (unnamed catch-all) becomes `{_}`
 * - an unnamed `*`, `(regex)` or `*.png` becomes `{0}`, `{1}`, ... in order
 * - `\:` and `\*` are literal characters, not parameters
 *
 * A path parameter is always required in OpenAPI, so a route that matches
 * without one is several paths: `/pages/:id?` is `/pages/{id}` and `/pages`.
 * The same goes for `:id*` and for a `{group}?`.
 *
 * Parameter names match the keys rou3 puts into `event.params`, so the
 * documented parameters are the ones `@Param` reads. The path always starts
 * with `/`, as rou3 adds it when routing.
 *
 * @param path - The route path as registered in the router.
 * @returns The OpenAPI paths, the one with every parameter first.
 */
export function toOpenApiPaths(path: string): OpenApiPath[] {
  const paths = new Map<string, OpenApiPath>();

  for (const parts of expand(parsePath(path))) {
    const result: OpenApiPath = { path: '', params: [], absent: [], patterns: {} };

    for (const part of parts) {
      if (typeof part === 'string') {
        result.path += part;
        continue;
      }

      result.path += `{${part.name}}`;
      result.params.push(part.name);

      if (part.pattern) {
        result.patterns[part.name] = part.pattern;
      }
    }

    if (!result.path.startsWith('/')) {
      result.path = `/${result.path}`;
    }

    const shape = pathShape(result.path);

    // `/:a?/:b?` is `/{a}` and `/{b}` too, which are one path; the router reads `a` from it
    if (!paths.has(shape)) {
      paths.set(shape, result);
    }
  }

  const [full, ...shorter] = paths.values();

  for (const reading of shorter) {
    reading.absent = full.params.filter((name) => !reading.params.includes(name));
  }

  return [full, ...shorter];
}

/**
 * What a path looks like to whoever matches it, for telling whether two are
 * the same: `/a/{id}` and `/a/{name}/` are.
 *
 * @param path - A path in OpenAPI syntax.
 * @returns The path without parameter names and without a trailing slash.
 */
export function pathShape(path: string): string {
  return path.replaceAll(/\{\w+\}/g, '{}').replace(/(.)\/$/, '$1');
}

/**
 * Lists every way to read a path with its optional parts present or left out.
 *
 * @param parts - The parts of the path.
 * @returns The parts of each reading, the one that leaves nothing out first.
 */
function expand(parts: PathPart[]): (string | PathParam)[][] {
  let readings: (string | PathParam)[][] = [[]];

  for (const part of parts) {
    const choices = typeof part === 'object' && 'optional' in part ? [...expand(part.optional), []] : [[part]];

    readings = readings.flatMap((reading) => choices.map((choice) => [...reading, ...choice]));
  }

  return readings;
}

/**
 * Takes a route path apart.
 *
 * @param path - The route path.
 * @returns Its parts.
 */
function parsePath(path: string): PathPart[] {
  const parts: PathPart[] = [];
  // where the parts of the `{group}` being read go, as groups do not nest
  let group: PathPart[] | undefined;
  let unnamedIndex = 0;
  let index = 0;

  while (index < path.length) {
    const char = path[index];
    const target = group ?? parts;
    const segmentStart = index === 0 || path[index - 1] === '/';

    // an escaped character is a literal
    if (char === '\\' && index + 1 < path.length) {
      target.push(path[index + 1]);
      index += 2;
      continue;
    }

    if (char === '{' && !group && path.includes('}', index)) {
      group = [];
      index++;
      continue;
    }

    if (char === '}' && group) {
      const optional = path[index + 1] === '?';

      parts.push(...(optional ? [{ optional: group }] : group));
      group = undefined;
      index += optional ? 2 : 1;
      continue;
    }

    const named = /^(\*\*)?:([A-Za-z_]\w*)/.exec(path.slice(index));

    if (named) {
      const expression = readGroup(path, index + named[0].length);
      const modifier = /[?+*]/.exec(path[expression.end] ?? '')?.[0];
      const param: PathParam = { name: named[2], ...(expression.pattern ? { pattern: expression.pattern } : {}) };

      index = expression.end + (modifier ? 1 : 0);

      if (modifier !== '?' && modifier !== '*') {
        target.push(param);
      } else if (segmentStart && target.at(-1) === '/' && (index === path.length || path[index] === '/')) {
        // the parameter is the whole segment, which goes with it
        target.pop();
        target.push({ optional: ['/', param] });
      } else {
        target.push({ optional: [param] });
      }

      continue;
    }

    if (char === '(') {
      const expression = readGroup(path, index);

      index = expression.end;
      target.push({ name: String(unnamedIndex++), ...(expression.pattern ? { pattern: expression.pattern } : {}) });
      continue;
    }

    if (char === '*') {
      const catchAll = path[index + 1] === '*';

      index += catchAll ? 2 : 1;
      target.push({ name: catchAll ? '_' : String(unnamedIndex) });
      unnamedIndex++;
      continue;
    }

    target.push(char);
    index++;
  }

  return parts;
}

/**
 * Reads a parenthesized regular expression starting at `start`, if there is one.
 *
 * @param path - The route path.
 * @param start - Where the group would start.
 * @returns The expression, without its parentheses, and the index after it.
 */
function readGroup(path: string, start: number): { pattern?: string; end: number } {
  if (path[start] !== '(') {
    return { end: start };
  }

  let depth = 0;

  for (let index = start; index < path.length; index++) {
    if (path[index] === '\\') {
      index++;
      continue;
    }

    if (path[index] === '(') {
      depth++;
    } else if (path[index] === ')' && --depth === 0) {
      return { pattern: path.slice(start + 1, index), end: index + 1 };
    }
  }

  return { pattern: path.slice(start + 1), end: path.length };
}
