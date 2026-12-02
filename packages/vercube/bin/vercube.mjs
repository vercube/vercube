#!/usr/bin/env node
// The `vercube` command of the umbrella package: it forwards to `@vercube/cli`,
// which is an optional peer, installed as a development dependency. A
// production install of `vercube` therefore does not carry the build tools,
// and `vercube dev` still works in a project that has both.
//
// `@vercube/cli` declares the same command. Whichever of the two a package
// manager links, the command line that runs is the one of `@vercube/cli`.

import { createRequire } from 'node:module';

try {
  // importing the package runs the command line with the arguments of this process
  await import('@vercube/cli');
} catch (error) {
  // Only the package itself being absent. Anything else is an error of the
  // command line or of one of its dependencies and has to be seen as it is:
  // a missing dependency of `@vercube/cli` also has that name in its message,
  // as the importer, but not as what was not found.
  if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !/^Cannot find (?:package|module) ['"]@vercube\/cli['"]/.test(error.message)) {
    throw error;
  }

  // The version of this package: a newer `@vercube/cli` would bring a second
  // copy of core next to the one `vercube` pins.
  const { version } = createRequire(import.meta.url)('../package.json');

  console.error(
    [
      `The vercube command needs @vercube/cli, which is not installed. Add @vercube/cli@${version} to the development dependencies of the project, for example:`,
      '',
      `  pnpm add -D @vercube/cli@${version}`,
      '',
      'To start a new project instead, run `pnpm create vercube`.',
    ].join('\n'),
  );
  process.exit(1);
}
