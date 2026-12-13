// The application of Signals.test.ts: `health: true` and nothing else, on the
// built package, in a process of its own. Plain JavaScript, so the decorators
// are applied by hand.
import process from 'node:process';
import { Controller, createApp, Get } from '../../../dist/index.mjs';

class PingController {
  ping() {
    return { ok: true };
  }

  async slow() {
    await new Promise((done) => setTimeout(done, Number(process.env.SLOW)));

    return { slow: 'done' };
  }
}

for (const [name, path] of [
  ['ping', '/ping'],
  ['slow', '/slow'],
]) {
  Get(path)(PingController.prototype, name, Object.getOwnPropertyDescriptor(PingController.prototype, name));
}

Controller('/')(PingController);

const app = await createApp({
  cfg: {
    production: true,
    dev: false,
    logLevel: 'error',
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

app.onClose(() => {
  process.stdout.write('CLOSED\n');
});

await app.listen();
process.stdout.write('READY\n');

// a test run that was killed leaves nobody to stop this process
// oxlint-disable-next-line unicorn/no-process-exit
setTimeout(() => process.exit(2), 60_000).unref();
