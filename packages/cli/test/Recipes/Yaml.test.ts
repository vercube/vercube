import { parseYAML } from 'confbox/yaml';
import { describe, expect, it } from 'vitest';
import { addToYamlMap } from '../../src/Recipes/Yaml';

const REDIS = { redis: { image: 'redis:7-alpine', ports: ['127.0.0.1:6379:6379'] } };

/** The lines an edit added. Everything else has to be as it was, in the same order. */
function added(source: string, result: string | null): string {
  const left = source.split('\n');
  const lines: string[] = [];

  for (const line of result!.split('\n')) {
    if (line === left[0]) {
      left.shift();
    } else {
      lines.push(line);
    }
  }

  expect(left).toEqual([]);

  return lines.join('\n');
}

describe('addToYamlMap', () => {
  it('leaves merge keys, octal numbers, comments and quotes as they are', () => {
    const source = `# the local stack
x-common: &common
  restart: unless-stopped # always

services:
  # the database
  db:
    <<: *common
    image: "postgres:17-alpine"
    secrets:
      - source: password
        mode: 0440
  # a note about what is not here yet

# only for tests
secrets:
  password:
    file: ./password.txt
`;
    const result = addToYamlMap(source, 'services', REDIS);

    expect(added(source, result)).toBe(`  redis:\n    image: redis:7-alpine\n    ports:\n      - 127.0.0.1:6379:6379`);
    // inside `services`, before the comment of the next key
    expect(result!.indexOf('redis:')).toBeLessThan(result!.indexOf('# only for tests'));
  });

  it.each([
    ['four spaces', 'services:\n    db:\n        image: postgres\n', '    redis:\n        image'],
    ['one space', 'services:\n db:\n  image: postgres\n', ' redis:\n  image'],
    ['a blank line between entries', 'services:\n  a:\n    image: a\n\n  b:\n    image: b\n', '\n\n  redis:\n    image'],
    ['no final newline', 'services:\n  db:\n    image: postgres', 'image: postgres\n  redis:'],
    ['an anchor on the map', 'services: &all\n  db:\n    image: postgres\n', '  redis:'],
    ['a quoted key', '"services":\n  db:\n    image: postgres\n', '  redis:'],
    ['an empty map', 'services: {} # none yet\nvolumes: {}\n', 'services: # none yet\n  redis:'],
    ['a key without a value', 'services:\nvolumes:\n  data:\n', 'services:\n  redis:'],
    ['no such key', 'volumes:\n  data:\n', 'volumes:\n  data:\nservices:\n  redis:'],
    ['comments only', '# nothing here\n', '# nothing here\nservices:\n  redis:'],
    ['an empty file', '', 'services:\n  redis:'],
    ['a map on one line', 'services: { db: { image: postgres } } # short\n', '{ image: postgres }, redis: {"image"'],
    [
      'a map on one line, with a trailing comma',
      'services: { db: { image: postgres }, }\n',
      '{ image: postgres }, redis: {"image"',
    ],
    [
      'a text block at the end',
      'services:\n  db:\n    command: |\n      # one\n\n      two\nvolumes: {}\n',
      '      two\n\n  redis:',
    ],
  ])('reads a file with %s', (_, source, expected) => {
    const result = addToYamlMap(source, 'services', REDIS)!;
    // the parser refuses a file without content
    const before = parseYAML<{ services?: object }>(source.includes(':') ? source : '{}');

    expect(result).toContain(expected);
    expect(parseYAML(result)).toEqual({ ...before, services: { ...before.services, ...REDIS } });
  });

  it('keeps Windows line endings', () => {
    const result = addToYamlMap('services:\r\n  db:\r\n    image: postgres\r\n', 'services', { redis: { image: 'redis' } });

    expect(result).toBe('services:\r\n  db:\r\n    image: postgres\r\n  redis:\r\n    image: redis\r\n');
  });

  it('changes nothing when every entry is there, whatever it says', () => {
    const source = 'services:\n  redis:   { image: "redis:6" }\n';

    expect(addToYamlMap(source, 'services', REDIS)).toBe(source);
  });

  it('quotes a name YAML would not read as text', () => {
    const entries = { '@parcel/watcher': true };

    for (const source of ['allowBuilds:\n  esbuild: false\n', 'allowBuilds: { esbuild: false }\n']) {
      expect(parseYAML(addToYamlMap(source, 'allowBuilds', entries)!)).toEqual({
        allowBuilds: { esbuild: false, '@parcel/watcher': true },
      });
    }
  });

  it.each([
    ['a tag it does not know', 'services:\n  db:\n    ports: !reset []\n'],
    ['several documents', 'services:\n  db: {}\n---\nservices:\n  db: {}\n'],
    ['a list under the key', 'services:\n  - db\n'],
    ['a list', '- services\n'],
    ['one JSON object', '{"volumes": {}}\n'],
    ['a map on several lines in braces', 'services: {\n  db: { image: postgres }\n}\n'],
    ['broken syntax', 'services: [\n'],
  ])('gives up on a file with %s', (_, source) => {
    expect(addToYamlMap(source, 'services', REDIS)).toBeNull();
  });
});
