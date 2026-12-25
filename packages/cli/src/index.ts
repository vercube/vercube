#!/usr/bin/env node
import { defineCommand, runMain } from 'citty';
import { version } from '../package.json';
import { BaseCommand } from './BaseCommand';
import { createCliContainer } from './CliContainer';
import { loadUserCommands } from './CommandLoader';
import { CommandRegistry } from './CommandRegistry';
import { AddCommand } from './Commands/Add';
import { BuildCommand } from './Commands/Build';
import { DevCommand } from './Commands/Dev';
import { FetchCommand } from './Commands/Fetch';
import { InitCommand } from './Commands/Init';
import { InspectCommand } from './Commands/Inspect';
import { TypegenCommand } from './Commands/Typegen';
import { logger } from './Scaffold/Prompter';

const container = createCliContainer();
const registry = container.resolve(CommandRegistry);

// Register built-in commands
registry.register(AddCommand);
registry.register(BuildCommand);
registry.register(DevCommand);
registry.register(InitCommand);
registry.register(FetchCommand);
registry.register(InspectCommand);
registry.register(TypegenCommand);

const [requested] = process.argv.slice(2);
const isBuiltIn = requested !== undefined && registry.has(requested);

// Load and register user-defined commands from vercube.config.ts (via jiti, zero build)
const { commands, error } = await loadUserCommands(process.cwd());
for (const UserCommand of commands) {
  registry.register(UserCommand as new () => BaseCommand);
}

// otherwise the command is only "unknown", and the reason is nowhere
if (error && !isBuiltIn) {
  logger.warn(
    `vercube.config.ts could not be loaded, so its commands are missing: ${error instanceof Error ? error.message : String(error)}`,
  );
}

const main = defineCommand({
  meta: {
    name: 'vercube',
    version,
    description: 'Vercube CLI',
  },
  subCommands: registry.buildCittyTree(container),
});

runMain(main);
