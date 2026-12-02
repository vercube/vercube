import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PACKAGE, REPO } from './Utils';

type Manifest = Record<string, any>;

const read = (file: string): Manifest => JSON.parse(readFileSync(file, 'utf8')) as Manifest;

const umbrella = read(join(PACKAGE, 'package.json'));

/** The manifests of the workspace packages, by name. */
const workspace = new Map<string, Manifest>(
  readdirSync(join(REPO, 'packages'))
    .map((dir) => join(REPO, 'packages', dir, 'package.json'))
    .filter((file) => existsSync(file))
    .map((file) => [read(file).name as string, read(file)]),
);

/**
 * What the release relies on. Nothing lists the packages to publish: the
 * release bumps every `package.json` under `packages` and publishes every package
 * that is not private, dependencies first. So `vercube` is released like the
 * others as long as the things below hold.
 */
describe('the release of the package', () => {
  it('is published, publicly, like every other package', () => {
    expect(umbrella.private).toBeUndefined();
    expect(umbrella.publishConfig).toEqual(workspace.get('@vercube/core')!.publishConfig);
  });

  it('has the version of every package it brings or forwards to', () => {
    // `workspace:*` is published as that exact version: a package left behind
    // by the bump would make `vercube` ask for a release that does not exist
    const needed = Object.keys({ ...umbrella.dependencies, ...umbrella.peerDependencies });

    expect(needed.length).toBeGreaterThan(0);

    for (const name of needed) {
      expect(workspace.get(name)?.version, name).toBe(umbrella.version);
      expect(workspace.get(name)?.private, name).toBeUndefined();
    }
  });

  it('follows the range convention of the workspace: exact dependencies, caret peers', () => {
    expect(new Set(Object.values(umbrella.dependencies))).toEqual(new Set(['workspace:*']));
    expect(new Set(Object.values(umbrella.peerDependencies))).toEqual(new Set(['workspace:^']));
  });

  it('is built and published after everything it needs', () => {
    // A recursive build or publish goes through the workspace dependencies
    // first. Listed as a devDependency too, an optional peer is one of them
    // whatever the tool makes of a peer on its own.
    for (const name of Object.keys(umbrella.peerDependencies)) {
      expect(umbrella.devDependencies[name], name).toBe('workspace:*');
    }
  });
});
