import { createServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';

/**
 * The few Redis commands the storage sends, over a real socket, so the tests
 * run the real `ioredis` against an outage: the server can stop, come back on
 * the same port, and keep connections open without answering.
 */
export class RedisServer {
  /** Values by full key */
  public readonly data: Map<string, string> = new Map();

  /** Names of the commands received, in order */
  public readonly commands: string[] = [];

  /** While true, commands are received and never answered */
  public silent: boolean = false;

  /** Open connections */
  private readonly fSockets: Set<Socket> = new Set();

  /** The listening server, null while it is down */
  private fServer: Server | null = null;

  /** Port of the first start, kept for the next ones */
  private fPort: number = 0;

  /** @returns {string} Connection URL */
  public get url(): string {
    return `redis://127.0.0.1:${this.fPort}`;
  }

  /** @returns {number} Number of open connections */
  public get connections(): number {
    return this.fSockets.size;
  }

  /** @returns {Promise<void>} Resolves once it listens */
  public async start(): Promise<void> {
    const server = createServer((socket) => this.accept(socket));

    await new Promise<void>((resolve) => server.listen(this.fPort, '127.0.0.1', resolve));

    this.fServer = server;
    this.fPort = (server.address() as AddressInfo).port;
  }

  /** @returns {Promise<void>} Resolves once the port is closed and every connection is cut */
  public async stop(): Promise<void> {
    const server = this.fServer;

    this.fServer = null;

    if (!server) {
      return;
    }

    const closed = new Promise<void>((resolve) => server.close(() => resolve()));

    for (const socket of this.fSockets) {
      socket.destroy();
    }

    await closed;
  }

  private accept(socket: Socket): void {
    let buffered = '';

    this.fSockets.add(socket);
    socket.on('close', () => this.fSockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      buffered += chunk.toString('latin1');

      for (let parsed = parse(buffered); parsed; parsed = parse(buffered)) {
        buffered = buffered.slice(parsed.length);
        this.commands.push(parsed.args[0].toLowerCase());

        if (!this.silent) {
          socket.write(this.answer(parsed.args));

          if (parsed.args[0].toLowerCase() === 'quit') {
            socket.end();
          }
        }
      }
    });
  }

  private answer([name, ...args]: string[]): string {
    switch (name.toLowerCase()) {
      case 'ping': {
        return '+PONG\r\n';
      }
      case 'info': {
        return bulk('redis_version:7.4.0\r\nloading:0\r\n');
      }
      case 'client':
      case 'quit': {
        return '+OK\r\n';
      }
      case 'get': {
        return bulk(this.data.get(args[0]));
      }
      case 'set': {
        this.data.set(args[0], args[1]);
        return '+OK\r\n';
      }
      case 'del': {
        return `:${args.filter((key) => this.data.delete(key)).length}\r\n`;
      }
      case 'scan': {
        const pattern = glob(args[args.findIndex((arg) => arg.toUpperCase() === 'MATCH') + 1]);
        const keys = [...this.data.keys()].filter((key) => pattern.test(key));

        return `*2\r\n${bulk('0')}*${keys.length}\r\n${keys.map((key) => bulk(key)).join('')}`;
      }
      default: {
        return `-ERR unknown command '${name}'\r\n`;
      }
    }
  }
}

/** Reads one complete command off the front of the buffer, null while it is cut short. */
function parse(buffer: string): { args: string[]; length: number } | null {
  const head = /^\*(\d+)\r\n/.exec(buffer);

  if (!head) {
    return null;
  }

  const args: string[] = [];
  let offset = head[0].length;

  for (let index = 0; index < Number(head[1]); index++) {
    const size = /^\$(\d+)\r\n/.exec(buffer.slice(offset));

    if (!size || buffer.length < offset + size[0].length + Number(size[1]) + 2) {
      return null;
    }

    const start = offset + size[0].length;

    args.push(buffer.slice(start, start + Number(size[1])));
    offset = start + Number(size[1]) + 2;
  }

  return { args, length: offset };
}

function bulk(value: string | undefined): string {
  return value === undefined ? '$-1\r\n' : `$${value.length}\r\n${value}\r\n`;
}

/** A SCAN pattern as a regular expression: `*` and backslash escapes are all the storage uses. */
function glob(pattern: string): RegExp {
  const source = pattern.replaceAll(/\\(.)|(\*)|([^\w:])/g, (_match, escaped, star, other) =>
    star ? '.*' : `\\${escaped ?? other}`,
  );

  return new RegExp(`^${source}$`);
}
