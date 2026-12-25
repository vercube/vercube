import { defineConfig } from 'tsdown';
// @ts-expect-error - allowImportingTsExtensions is enabled in tsconfig.json TSDown does not support it
import defaultConfig from '../../tsdown.config.ts';

// return config for tsdown
export default defineConfig({
  ...defaultConfig,
  // one output per generated entry, at the path of its subpath
  entry: ['./src/**/*.ts'],
  deps: {
    // Every entry is a re-export. A bundled copy of a module would be a second
    // class identity, and the container resolves by identity, so nothing of
    // the framework may ever be inlined, whether it is a dependency or a peer.
    neverBundle: [/^@vercube\//],
    onlyBundle: false,
  },
});
