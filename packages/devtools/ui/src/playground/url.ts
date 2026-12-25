/**
 * Path templates and URLs of the route playground.
 *
 * Everything here is a pure function of its arguments, so the URL preview, the
 * request that is sent and the exported snippets cannot disagree.
 */

/** One placeholder of a route template. */
export interface PathParam {
  /**
   * Name the value is entered under: `id` for `:id`, `*` and `**` for
   * wildcards, and the position for an expression without a name, `0` for the
   * first, which is the name `@Param()` reads it under.
   */
  name: string;
  /** True for `**`, `:name+` and `:name*`, which swallow the rest of the path, slashes included. */
  rest: boolean;
  /** Set for `:name?` and `:name*`, which the path may go without. */
  optional?: true;
}

/** A name and a value: a query entry, a header, a form field. */
export interface Pair {
  name: string;
  value: string;
}

/** A path built from a template. */
export interface BuiltPath {
  path: string;
  /** Placeholders that had no value. They stay in the path as written. */
  missing: string[];
}

/** A placeholder and how it is shown while it has no value. */
interface Placeholder extends PathParam {
  text: string;
}

/** The name at the start of a string. */
const NAME = /^[A-Za-z_]\w*/;

/**
 * Finds the end of a parenthesised expression. The router accepts a route only
 * when the parentheses of a segment close in it.
 *
 * @param segment - A template segment
 * @param start - Index of the opening parenthesis
 * @returns The index after the closing one
 */
function endOfGroup(segment: string, start: number): number {
  let depth = 0;

  for (let index = start; index < segment.length; index++) {
    if (segment[index] === '\\') {
      index++;
    } else if (segment[index] === '(') {
      depth++;
    } else if (segment[index] === ')' && --depth === 0) {
      return index + 1;
    }
  }

  return segment.length;
}

/**
 * Takes a route template apart: for each segment, its literal text and its
 * placeholders.
 *
 * The router's syntax is `:name` for one segment (or part of one), with an
 * optional expression (`:id(\d+)`) and modifier: `?` for a value that may be
 * left out, `+` for one or more segments, `*` for any number of them. `*` is
 * an unnamed segment, `**` or `**:name` the rest of the path, `(\d+)` an
 * expression without a name, and a backslash makes the next character literal.
 *
 * @param template - Route template
 * @returns The parts of every segment
 */
function parseTemplate(template: string): (string | Placeholder)[][] {
  let unnamed = 0;

  return template.split('/').map((segment) => {
    if (segment === '**') {
      unnamed++;

      return [{ name: '**', rest: true, text: segment }];
    }

    if (segment.startsWith('**:')) {
      return [{ name: segment.slice(3), rest: true, text: segment }];
    }

    const parts: (string | Placeholder)[] = [];
    let index = 0;

    while (index < segment.length) {
      const char = segment[index];
      const name = char === ':' ? NAME.exec(segment.slice(index + 1))?.[0] : undefined;

      if (char === '\\' && index + 1 < segment.length) {
        parts.push(segment[index + 1]);
        index += 2;
      } else if (name !== undefined) {
        index += 1 + name.length;

        if (segment[index] === '(') {
          index = endOfGroup(segment, index);
        }

        const modifier = /[*+?]/.exec(segment[index] ?? '')?.[0];

        if (modifier !== undefined) {
          index++;
        }

        // Shown without the expression and the modifier: in a URL a `?` starts
        // the query and a backslash is a slash.
        parts.push({
          name,
          rest: modifier === '+' || modifier === '*',
          ...(modifier === '?' || modifier === '*' ? { optional: true } : {}),
          text: `:${name}`,
        });
      } else if (char === '(') {
        index = endOfGroup(segment, index);
        parts.push({ name: String(unnamed), rest: false, text: `:${unnamed}` });
        unnamed++;
      } else if (char === '*') {
        index++;
        unnamed++;
        parts.push({ name: '*', rest: false, text: '*' });
      } else {
        parts.push(char);
        index++;
      }
    }

    return parts;
  });
}

/**
 * Lists the placeholders of a route template, in order.
 *
 * @param template - Route template, such as `/users/:id`
 * @returns The placeholders
 */
export function pathParams(template: string): PathParam[] {
  return parseTemplate(template)
    .flat()
    .filter((part) => typeof part !== 'string')
    .map(({ name, rest, optional }) => (optional ? { name, rest, optional } : { name, rest }));
}

/**
 * Encodes a value for the rest-of-path placeholder, keeping its slashes.
 *
 * @param value - The entered value
 * @returns The encoded path fragment
 */
function encodeRest(value: string): string {
  return value
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

/**
 * Fills a route template with values.
 *
 * A placeholder without a value is left in place, so the preview shows what is
 * still missing, and is reported so the caller can refuse to send. One that is
 * optional is left out instead, with its segment when it is all of it.
 *
 * @param template - Route template
 * @param values - Values by placeholder name
 * @returns The path and the placeholders left unfilled
 */
export function buildPath(template: string, values: Record<string, string>): BuiltPath {
  const missing: string[] = [];
  const segments: string[] = [];

  for (const parts of parseTemplate(template)) {
    let segment = '';
    let leftOut = false;

    for (const part of parts) {
      if (typeof part === 'string') {
        segment += part;
        continue;
      }

      const value = values[part.name] ?? '';

      if (value !== '') {
        segment += part.rest ? encodeRest(value) : encodeURIComponent(value);
      } else if (part.optional) {
        leftOut = true;
      } else {
        missing.push(part.name);
        segment += part.text;
      }
    }

    if (segment !== '' || !leftOut) {
      segments.push(segment);
    }
  }

  return { path: segments.join('/') || '/', missing };
}

/**
 * Serialises query entries. An entry without a name or without a value is
 * left out; a name may repeat.
 *
 * @param query - The entries
 * @returns The query string without the question mark, or an empty string
 */
export function buildQuery(query: Pair[]): string {
  const params = new URLSearchParams();

  for (const { name, value } of query) {
    if (name.trim() && value !== '') {
      params.append(name.trim(), value);
    }
  }

  return params.toString();
}

/**
 * Builds the path and query of a request.
 *
 * @param template - Route template
 * @param values - Path values by placeholder name
 * @param query - Query entries
 * @returns The target relative to the origin, and the placeholders left unfilled
 */
export function buildTarget(template: string, values: Record<string, string>, query: Pair[]): BuiltPath {
  const { path, missing } = buildPath(template, values);
  const search = buildQuery(query);

  return { path: search ? `${path}?${search}` : path, missing };
}

/** The URL a target resolves to, or why it must not be sent. */
export type ResolvedTarget = { ok: true; href: string } | { ok: false; reason: string };

/**
 * Percent-decodes a path for comparison, leaving it as written when it holds
 * a sequence that is not valid.
 *
 * @param path - A URL path
 * @returns The decoded path
 */
function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Resolves a built target the way the browser will, and refuses it when the
 * request would not go where the form says.
 *
 * `fetch` treats its argument as a URL reference, not as a path. A target that
 * starts with two slashes names another host, and `.` and `..` segments are
 * removed before the request leaves, so the text that was built and the
 * request that is sent can differ. This resolves the target once, checks that
 * the result is still this origin and still the path that was built, and
 * returns the one URL that is shown, confirmed, exported and sent.
 *
 * @param target - Path and query, as {@link buildTarget} returns them
 * @param origin - Origin of the page, such as `http://localhost:3000`
 * @returns The resolved URL, or the reason nothing may be sent
 */
export function resolveTarget(target: string, origin: string): ResolvedTarget {
  const mark = target.indexOf('?');
  const path = mark === -1 ? target : target.slice(0, mark);
  const search = mark === -1 ? '' : target.slice(mark);

  let base: URL;
  let resolved: URL;

  try {
    base = new URL(origin);
    resolved = new URL(target, base);
  } catch {
    return { ok: false, reason: 'This does not form a URL.' };
  }

  if (resolved.origin !== base.origin) {
    return {
      ok: false,
      reason: `This would be sent to ${resolved.origin}, not to this application. A path cannot start with two slashes.`,
    };
  }

  // The parser may percent-encode a character the template wrote plainly,
  // which changes the spelling and not the path, so the two are compared
  // decoded. A removed dot segment survives no decoding.
  if (resolved.pathname !== path && decodePath(resolved.pathname) !== decodePath(path)) {
    return {
      ok: false,
      reason: `The browser would send ${resolved.pathname} instead of ${path}: "." and ".." segments are resolved before a request leaves.`,
    };
  }

  if (resolved.search !== search || resolved.hash !== '') {
    return { ok: false, reason: 'The query of this URL would change on the way out.' };
  }

  return { ok: true, href: resolved.href };
}
