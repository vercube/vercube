// The application of Signals.test.ts: `health: true` and nothing else, on the
// built package, in a process of its own. Plain JavaScript, so the decorators
// are applied by hand.
import process from 'node:process';
import { Controller, createApp, Get } from '../../../dist/index.mjs';

class PingController {
  ping() {
    return { ok: true };
  }
}

Get('/ping')(PingController.prototype, 'ping', Object.getOwnPropertyDescriptor(PingController.prototype, 'ping'));
Controller('/')(PingController);

const app = await createApp({
  cfg: {
    production: true,
    dev: false,
    requestLogging: false,
    c12: { dotenv: false },
    health: true,
    shutdown: { drainDelay: Number(process.env.DRAIN_DELAY) },
    server: { host: '127.0.0.1', port: Number(process.env.PORT), static: { dirs: [] } },
  },
  setup: (app) => {
    app.container.bind(PingController);
  },
});

await app.listen();
process.stdout.write('READY\n');
