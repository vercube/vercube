import { defineRecipe } from '../Apply';
import type { Project } from '../Project';

const SETUP_NODE = `      - uses: actions/setup-node@v6
        with:
          node-version: 24`;

/**
 * The steps that install the project and build the site, per package manager.
 *
 * @param {string} packageManager - The package manager of the project
 * @param {boolean} isPinned - Whether package.json names its version, which the pnpm action refuses to be told twice
 * @returns {string} The steps, indented for the workflow
 */
function buildSteps(packageManager: string, isPinned: boolean): string {
  switch (packageManager) {
    case 'npm': {
      return `${SETUP_NODE}
          cache: npm
      - run: npm ci
      - run: npm run build:pages`;
    }
    case 'yarn': {
      return `${SETUP_NODE}
      - run: corepack enable
      - run: yarn install --frozen-lockfile
      - run: yarn run build:pages`;
    }
    case 'bun': {
      return `${SETUP_NODE}
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - run: bun run build:pages`;
    }
    case 'deno': {
      return `      - uses: denoland/setup-deno@v2
      - run: deno install --frozen
      - run: deno task build:pages`;
    }
    default: {
      return `      - uses: pnpm/action-setup@v4${isPinned ? '' : '\n        with:\n          version: latest'}
${SETUP_NODE}
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm run build:pages`;
    }
  }
}

/**
 * The workflow that builds the site and publishes it.
 *
 * @param {Project} project - The project
 * @returns {string} The content of pages.yml
 */
const workflow = (project: Project): string => `name: Pages

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: pages
  cancel-in-progress: true

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
${buildSteps(project.packageManager, isPinned(project))}
      - uses: actions/upload-pages-artifact@v4
        with:
          path: dist-static

  deploy:
    needs: build
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: \${{ steps.deployment.outputs.page_url }}
    steps:
      - id: deployment
        uses: actions/deploy-pages@v4
`;

/**
 * Whether package.json names the version of the package manager.
 *
 * @param {Project} project - The project
 * @returns {boolean} True when it does
 */
function isPinned(project: Project): boolean {
  return Boolean((JSON.parse(project.read('package.json') ?? '{}') as { packageManager?: string }).packageManager);
}

export const githubPagesRecipe = defineRecipe({
  id: 'github-pages',
  label: 'GitHub Pages (static files)',
  kind: 'deploy',
  // the workflow belongs at the repository root, and the web app of a fullstack
  // project is published by its own build
  unsupported: (project) =>
    project.layout === 'api'
      ? undefined
      : 'GitHub Pages serves static files only: publish the web app with its own build, and deploy the API to a target that runs code.',
  apply: ({ project }) => {
    project.createFile('.github/workflows/pages.yml', workflow(project));

    if (project.packageManager === 'yarn' && !isPinned(project)) {
      project.note(
        'The Pages workflow runs the Yarn of `packageManager` in package.json: name yours there, such as `yarn@4.9.2`',
      );
    }

    project.createFile('public/.gitkeep', '');
    project.addScript('build:pages', 'vercube build --target github-pages');
    project.addLines('.gitignore', ['dist-static']);
    project.note(
      '`build:pages` writes the static site to dist-static: files from public/, and the answer of every GET route that reads nothing from the request',
    );
    project.note('GitHub Pages runs no code: routes that need a server are listed by the build and are not part of the site');
    project.note('Turn Pages on once under Settings > Pages > Source: GitHub Actions');
  },
});
