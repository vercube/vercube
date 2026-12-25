import type { ConfigTypes } from '../Types/ConfigTypes';

/**
 * Default configuration for the Vercube application.
 * This configuration serves as the base settings and can be overridden by user configuration.
 */
export const defaultConfig: ConfigTypes.Config = {
  /**
   * Default logging level set to 'debug' for detailed logging output
   */
  logLevel: 'debug',

  /**
   * Production mode, on with `NODE_ENV=production`. Read when an application
   * is created, after its `.env` file: a bundle for a platform that sets no
   * `NODE_ENV` sets it itself, and its imports have run by then.
   */
  get production(): boolean {
    return process.env.NODE_ENV === 'production';
  },

  /**
   * Development mode, on without `NODE_ENV=production`
   */
  get dev(): boolean {
    return process.env.NODE_ENV !== 'production';
  },

  /**
   * Build configuration settings
   */
  build: {
    /**
     * Default root directory for the application
     */
    root: process.cwd(),

    /**
     * Default entry point for the application
     */
    entry: 'src/index.ts',

    /**
     * Default output settings
     */
    output: {
      /**
       * Main output directory for build artifacts
       */
      dir: 'dist',
      /**
       * Directory for public assets
       */
      publicDir: 'public',
    },

    /**
     * Default bundler set to 'rolldown'
     */
    bundler: 'rolldown',
  },

  /**
   * Server configuration settings
   */
  server: {
    /**
     * Default runtime environment set to 'node'
     */
    runtime: 'node',
    /**
     * Default host for local development
     */
    host: 'localhost',
    /**
     * Default port for the development server
     */
    port: 3000,
    /**
     * HTTPS disabled by default
     */
    https: false,
    /**
     * Default static server config
     */
    static: {
      dirs: ['public'],
    },
  },

  /**
   * Empty experimental features configuration
   */
  experimental: {},

  /**
   * Empty runtime configuration
   */
  runtime: {},
};
