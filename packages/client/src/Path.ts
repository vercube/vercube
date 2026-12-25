import { ClientErrors } from './Errors/Catalog';

/** A `:name` or `**:name` placeholder of a route template. */
const PLACEHOLDER = /(\*\*)?:([A-Za-z_]\w*)/y;

/**
 * Whether the `?` at `index`, right after a placeholder or a group, makes it
 * optional. It starts a query string when text follows it, as in
 * `/users/:id?at=12:30`.
 *
 * @param path - The route template
 * @param index - Where the `?` would be
 * @returns True for the modifier
 */
function isOptional(path: string, index: number): boolean {
  return path[index] === '?' && !/^\w|^[^/#]*=/.test(path.slice(index + 1));
}

/**
 * @param path - The route template
 * @param start - Index of the `(` that opens an expression
 * @returns The index after the `)` that closes it
 */
function endOfExpression(path: string, start: number): number {
  let depth = 0;

  for (let index = start; index < path.length; index++) {
    if (path[index] === '\\') {
      index++;
    } else if (path[index] === '(') {
      depth++;
    } else if (path[index] === ')' && --depth === 0) {
      return index + 1;
    }
  }

  return path.length;
}

/** What a stretch of a route template turned into. */
interface Filled {
  text: string;
  /** Whether a placeholder in it got a value. */
  filled: boolean;
  /** The first placeholder without one. */
  missing?: string;
}

/**
 * Fills a route template the way the router reads it:
 *
 * - `:name`, with or without an expression (`:id(\d+)`), takes one segment
 * - `:name+`, `:name*`, `**:name` and the wildcards `*` and `**` keep the
 *   slashes of their value
 * - `:name?`, `:name*`, a wildcard at the end and a `{group}?` are left out
 *   when they have no value, with the slash in front of them
 * - a wildcard or an expression without a name is numbered, `'0'` the first
 *
 * An expression without a name and without a value is left as written: to a
 * client without a route map, `/wiki/Mercury_(planet)` is a plain path.
 *
 * @param path - The route template, and possibly a query string
 * @param params - Values by placeholder name
 * @returns The path
 */
export function fillPath(path: string, params: Record<string, unknown> = {}): string {
  let index = 0;
  let unnamed = 0;

  const valueOf = (name: string, keepSlashes: boolean): string | undefined => {
    const value = params[name];

    // an empty value would leave `/users/`, which is another route
    if (value === undefined || value === null || value === '') {
      return undefined;
    }

    const segments = keepSlashes ? String(value).split('/') : [String(value)];

    // the URL parser resolves these, so `../admin` would reach another route
    if (segments.some((segment) => segment === '.' || segment === '..')) {
      throw ClientErrors.INVALID_PATH_PARAMETER({ name, path });
    }

    return segments.map(encodeURIComponent).join('/');
  };

  // up to the end of the path, or of the `{group}` the index is in
  const fill = (inGroup: boolean): Filled => {
    const result: Filled = { text: '', filled: false };

    const put = (name: string, value: string | undefined, start: number, optional: boolean): void => {
      if (value !== undefined) {
        result.text += value;
        result.filled = true;
      } else if (!optional) {
        result.missing ??= name;
      } else if (path[start - 1] === '/' && /^(?:[/?#}]|$)/.test(path.slice(index))) {
        // it was the whole segment
        result.text = result.text.slice(0, -1);
      }
    };

    while (index < path.length) {
      const char = path[index];
      const start = index;

      PLACEHOLDER.lastIndex = index;

      const [match, wildcard, name] = PLACEHOLDER.exec(path) ?? [];

      // only the path has placeholders: `?at=12:30` is a query
      if (char === '?' || char === '#' || (inGroup && char === '}')) {
        break;
      }

      if (char === '\\' && index + 1 < path.length) {
        result.text += path[index + 1].replace(/[?#]/, encodeURIComponent);
        index += 2;
      } else if (char === '{' && path.includes('}', index)) {
        index++;

        const group = fill(true);

        index++;

        const optional = isOptional(path, index);

        index += optional ? 1 : 0;

        if (group.filled || !optional) {
          result.text += group.text;
          result.filled ||= group.filled;
          result.missing ??= group.missing;
        }
      } else if (match) {
        index += match.length;

        const end = path[index] === '(' ? endOfExpression(path, index) : index;
        const anything = path.slice(index, end) === '(.*)';

        index = end;

        const modifier = isOptional(path, index) ? '?' : /[+*]/.exec(path[index] ?? '')?.[0];
        const repeated = modifier === '+' || modifier === '*';

        index += modifier ? 1 : 0;
        put(name, valueOf(name, Boolean(wildcard) || repeated || anything), start, modifier === '?' || modifier === '*');
      } else if (char === '*') {
        const double = path[index + 1] === '*';
        const key = String(unnamed++);

        index += double ? 2 : 1;

        // the router matches the path without it at the end of a route, and without a `**` anywhere
        const optional = /^(?:[?#]|$)/.test(path.slice(index)) || (double && path[index] === '/');

        // `_` is what the router calls a `**` too
        put(key, valueOf(key, true) ?? (double ? valueOf('_', true) : undefined), start, optional);
      } else if (char === '(') {
        const key = String(unnamed++);

        index = endOfExpression(path, index);

        const expression = path.slice(start, index);
        const value = valueOf(key, expression === '(.*)');

        if (value === undefined) {
          result.text += expression;
        } else {
          put(key, value, start, false);
        }
      } else {
        result.text += char;
        index++;
      }
    }

    return result;
  };

  const { text, missing } = fill(false);

  if (missing !== undefined) {
    throw ClientErrors.MISSING_PATH_PARAMETER({ name: missing, path });
  }

  return (text === '' && path.startsWith('/') ? '/' : text) + path.slice(index);
}
