import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['packages/**/test/**/*.test.ts', 'playground/test/**/*.test.ts'],
    projects: ['packages/*', 'playground'],
    coverage: {
      reporter: ['text', 'json', 'html'],
      include: ['packages/**/src/**/*.ts'],
      exclude: [
        'packages/**/src/**/*.d.ts',
        'packages/**/src/**/*.test.ts',
        'packages/**/src/**/*.mock.ts',
        // this is only proxy for the cli package
        'packages/create-app/**',
        // this package is not needed to be tested
        'packages/cli/**',
        // we should no test types
        'packages/**/Types/**',
        // bundlers
        'packages/devkit/src/Bundlers/**',
        // adapters as external dependencies
        'packages/serverless/src/Adapters/**/index.ts',
        'packages/serverless/src/index.ts',
        // nitro runtime handler - requires full Nitro stack at runtime
        'packages/nitro/src/runtime/RouteHandler.ts',
        // storage manager - defensive optional-chaining/nullish-coalescing patterns after DI injection
        'packages/nitro/src/runtime/Storage.ts',
        // type-only declarations
        'packages/nitro/src/types/**',
        // hooks
        'packages/**/src/Hooks/**',
        // playground
        'playground/**',
        // the devtools UI is a browser bundle inlined into a string at build
        // time; node coverage cannot say anything useful about it
        'packages/devtools/ui/**',
        // the umbrella package is one-line re-exports written by
        // scripts/umbrella/generate.mjs; its tests run them in plain Node
        // processes, which v8 coverage of the test process does not see
        'packages/vercube/src/**',
      ],
    },
  },
  resolve: {
    alias: {
      '@vercube/*': './packages/$1/src',
    },
  },
});
