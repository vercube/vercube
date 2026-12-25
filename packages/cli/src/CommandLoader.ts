import { loadVercubeConfig } from '@vercube/core';

/** What {@link loadUserCommands} found. */
export interface UserCommands {
  /** The command classes, none when the project defines none. */
  commands: (new () => unknown)[];
  /** Why `vercube.config.ts` could not be loaded, when it could not. */
  error?: unknown;
}

/**
 * Loads the command classes of `vercube.config.ts`: its `cli.commands`, and
 * the ones its plugins register. The file is compiled on the fly, no build is
 * needed.
 *
 * An error does not stop the CLI. `vercube add` and `vercube init` work without
 * a config, and `vercube dev` reports the error itself.
 *
 * @param cwd - directory to look for `vercube.config.ts` in (typically `process.cwd()`)
 * @returns the commands, and the error that kept them from loading
 */
export async function loadUserCommands(cwd: string): Promise<UserCommands> {
  try {
    const config = await loadVercubeConfig(undefined, { cwd });

    return { commands: config.cli?.commands ?? [] };
  } catch (error) {
    return { commands: [], error };
  }
}
