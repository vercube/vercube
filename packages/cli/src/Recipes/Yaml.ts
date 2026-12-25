import { isDeepStrictEqual } from 'node:util';
import { parseYAML, stringifyYAML } from 'confbox/yaml';

/** A parsed YAML map. */
type YamlMap = Record<string, unknown>;

/**
 * Adds entries to a top-level map of a YAML file, such as `services` of a
 * compose file. An entry that is there already stays as it is.
 *
 * The entries are inserted as text and the rest of the file is not touched.
 * Printing the parsed file again would lose its comments, write a merge key as
 * `'<<'`, which Compose rejects, and turn `0440` into `440`. The result is
 * parsed and compared with what it should say, so a layout this function does
 * not understand is reported instead of broken.
 *
 * @param {string} source - The file, empty for a new one
 * @param {string} key - The top-level key
 * @param {Record<string, unknown>} entries - The entries to add
 * @returns {string | null} The new file, the same text when nothing is missing, null when it has to be edited by hand
 */
export function addToYamlMap(source: string, key: string, entries: YamlMap): string | null {
  const before = parse(source);
  const map = before ? (before[key] ?? {}) : null;

  if (!before || !isMap(map)) {
    return null;
  }

  const missing = Object.fromEntries(Object.entries(entries).filter(([name]) => !Object.hasOwn(map, name)));

  if (Object.keys(missing).length === 0) {
    return source;
  }

  const result = insert(source, key, missing);

  return isDeepStrictEqual(parse(result), { ...before, [key]: { ...map, ...missing } }) ? result : null;
}

/**
 * Writes entries as one line of YAML, for a note about what to add by hand.
 *
 * @param {Record<string, unknown>} entries - The entries
 * @returns {string} The line: `redis: {"image":"redis:7-alpine"}`
 */
export function toYamlLine(entries: YamlMap): string {
  return (
    Object.entries(entries)
      // a package name may start with `@`, which YAML reserves
      .map(([name, value]) => `${/^\w[\w-]*$/.test(name) ? name : JSON.stringify(name)}: ${JSON.stringify(value)}`)
      .join(', ')
  );
}

/**
 * @param {string} source - A YAML file
 * @returns {YamlMap | null} Its top-level map, null when it is something else or cannot be parsed
 */
function parse(source: string): YamlMap | null {
  // nothing but comments, which the parser refuses
  if (source.split('\n').every((line) => /^\s*(?:#|$)/.test(line))) {
    return {};
  }

  try {
    const value: unknown = parseYAML(source) ?? {};

    return isMap(value) ? value : null;
  } catch {
    // such as the `!reset` tag of Compose
    return null;
  }
}

/**
 * @param {unknown} value - A parsed value
 * @returns {boolean} Whether it is a map
 */
function isMap(value: unknown): value is YamlMap {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Inserts entries at the end of a top-level map, indented as the ones there.
 *
 * @param {string} source - The file
 * @param {string} key - The top-level key, added at the end of the file when it is not there
 * @param {YamlMap} entries - The entries
 * @returns {string} The new file
 */
function insert(source: string, key: string, entries: YamlMap): string {
  const cr = source.includes('\r\n') ? '\r' : '';
  const lines = (source === '' || source.endsWith('\n') ? source : `${source}${cr}\n`).split('\n');
  const inline = new RegExp(String.raw`^((["']?)${key}\2\s*:\s*)\{(.*)\}(\s*(?:#.*)?)$`);
  const header = new RegExp(String.raw`^(["']?)${key}\1\s*:(?:\s+&\S+)?\s*(?:#.*)?$`);
  let start = lines.findIndex((line) => inline.test(line) || header.test(line));

  if (start === -1) {
    // the last line is the empty one after the final newline
    start = lines.length - 1;
    lines.splice(start, 0, `${key}:${cr}`);
  }

  const [, name, , content, rest] = inline.exec(lines[start]) ?? [];

  if (content?.trim()) {
    lines[start] = `${name}{${content.trimEnd().replace(/,$/, '')}, ${toYamlLine(entries)} }${rest}`;

    return lines.join('\n');
  }

  if (name) {
    lines[start] = `${name.trimEnd()}${rest}`;
  }

  let end = start;
  let indent = 0;

  // the map goes on until the next key at the start of a line
  for (let index = start + 1; index < lines.length; index++) {
    const width = lines[index].search(/\S/);

    if (width > 0) {
      end = index;
      indent ||= lines[index][width] === '#' ? 0 : width;
    } else if (width === 0 && !lines[index].startsWith('#')) {
      break;
    }
  }

  const spaced = lines.slice(start + 1, end).some((line) => line.trim() === '');
  const added = stringifyYAML(entries, { indent: indent || 2 })
    .trimEnd()
    .split('\n')
    .map((line) => `${' '.repeat(indent || 2)}${line}${cr}`);

  lines.splice(end + 1, 0, ...(spaced ? [cr] : []), ...added);

  return lines.join('\n');
}
