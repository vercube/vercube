/**
 * Levels evlog writes with `console.warn` and `console.error`, which go to
 * stderr. Everything else goes to stdout.
 */
const STDERR_LEVELS: ReadonlySet<string> = new Set(['warn', 'error', 'fatal']);

/**
 * How long an exiting process waits for a pipe that is full before it gives
 * up on the lines that are left. Counted from the last byte that went out.
 */
const STALLED_AFTER = 1000;

/** Milliseconds between two attempts to write to a full pipe. */
const RETRY_EVERY = 5;

const encoder = new TextEncoder();

/** Writes to a file descriptor and returns how many bytes it took. */
type WriteSync = (fd: number, chunk: Uint8Array) => number;

/** The part of a writable stream the output needs. */
interface OutputStream {
  write: (chunk: string | Uint8Array, callback?: (error?: Error | null) => void) => unknown;
  fd?: number;
  once?: (event: 'error', listener: () => void) => unknown;
  removeListener?: (event: 'error', listener: () => void) => unknown;
  listenerCount?: (event: 'error') => number;
}

/** The part of `process` the output needs, absent outside Node, Bun and Deno. */
interface OutputProcess {
  stdout?: OutputStream;
  stderr?: OutputStream;
  once?: (event: 'exit', listener: () => void) => unknown;
  getBuiltinModule?: (id: string) => { writeSync?: WriteSync } | undefined;
}

/**
 * Collects log lines and writes them once per turn of the event loop.
 *
 * A structured log line per request written with `console` is one synchronous
 * write per request, and under load that write is the single most expensive
 * thing a request does. Lines handed to this class within the same turn of
 * the event loop leave the process in one write instead, at the end of that
 * turn: a request served alone is logged as promptly as before, a hundred
 * served together cost one write.
 *
 * Lines are in memory for at most one turn. They are written synchronously
 * when the process exits, an uncaught exception included.
 */
export class BufferedOutput {
  /** Lines waiting for stdout. */
  private fOut: string = '';

  /** Lines waiting for stderr. */
  private fErr: string = '';

  /** Whether a flush is scheduled for the end of this turn. */
  private fScheduled: boolean = false;

  /** Whether the exit listener is installed. */
  private fGuarded: boolean = false;

  /** Bound once, so scheduling a flush allocates nothing. */
  private readonly fFlush = (): void => this.flush();

  /**
   * Whether this runtime has streams to write to and a way to defer a write.
   *
   * @returns {boolean} True on Node, Bun and Deno
   */
  public static supported(): boolean {
    const target = BufferedOutput.process();

    return typeof target?.stdout?.write === 'function' && typeof setImmediate === 'function';
  }

  /**
   * Queues a line.
   *
   * @param {string} level - The level of the event, which picks the stream
   * @param {string} line - The line, without a trailing newline
   * @returns {void}
   */
  public write(level: string, line: string): void {
    if (STDERR_LEVELS.has(level)) {
      this.fErr += `${line}\n`;
    } else {
      this.fOut += `${line}\n`;
    }

    if (!this.fScheduled) {
      this.fScheduled = true;
      this.guard();
      setImmediate(this.fFlush);
    }
  }

  /**
   * Writes what is queued.
   *
   * @returns {void}
   */
  public flush(): void {
    this.fScheduled = false;

    const target = BufferedOutput.process();

    if (this.fOut !== '') {
      const chunk = this.fOut;

      this.fOut = '';
      writeTo(target?.stdout, chunk);
    }

    if (this.fErr !== '') {
      const chunk = this.fErr;

      this.fErr = '';
      writeTo(target?.stderr ?? target?.stdout, chunk);
    }
  }

  /**
   * Writes what is queued before returning, for a process about to exit: a
   * write handed to a stream then may never happen.
   *
   * @returns {void}
   */
  public flushSync(): void {
    const target = BufferedOutput.process();
    const writeSync = target?.getBuiltinModule?.('node:fs')?.writeSync;

    if (typeof writeSync !== 'function') {
      this.flush();
      return;
    }

    for (const [chunk, stream] of [
      [this.fOut, target?.stdout],
      [this.fErr, target?.stderr],
    ] as const) {
      if (chunk === '') {
        continue;
      }

      const left = writeFully(writeSync, stream?.fd ?? 1, encoder.encode(chunk));

      if (left !== null) {
        // a descriptor that cannot be written to synchronously
        writeTo(stream, left);
      }
    }

    this.fOut = '';
    this.fErr = '';
    this.fScheduled = false;
  }

  /**
   * Makes sure queued lines are written when the process exits.
   *
   * @returns {void}
   * @private
   */
  private guard(): void {
    if (this.fGuarded) {
      return;
    }

    this.fGuarded = true;
    BufferedOutput.process()?.once?.('exit', () => this.flushSync());
  }

  /**
   * The `process` global, when there is one.
   *
   * @returns {OutputProcess | undefined} The process
   * @private
   */
  private static process(): OutputProcess | undefined {
    return (globalThis as { process?: OutputProcess }).process;
  }
}

/**
 * Writes all of a chunk to a file descriptor. A pipe takes as much as it has
 * room for, 64 KB as a rule, and refuses with `EAGAIN` while it is full, so
 * this goes on until the reader has made room for the rest.
 *
 * @param {WriteSync} writeSync - `fs.writeSync`
 * @param {number} fd - The file descriptor
 * @param {Uint8Array} bytes - What to write
 * @returns {Uint8Array | null} What could not be written, or null when everything was
 */
function writeFully(writeSync: WriteSync, fd: number, bytes: Uint8Array): Uint8Array | null {
  let left = bytes;
  let deadline = Date.now() + STALLED_AFTER;

  while (left.byteLength > 0) {
    try {
      left = left.subarray(writeSync(fd, left));
      deadline = Date.now() + STALLED_AFTER;
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'EAGAIN' || Date.now() >= deadline) {
        return left;
      }

      // the process is about to exit: there is no later to come back in
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_EVERY);
    }
  }

  return null;
}

/**
 * Writes to a stream the way `console` does: a stream that fails, such as a
 * pipe whose reader went away, must not take the process down with an
 * unhandled `error` event. A log line that cannot be written is dropped.
 *
 * @param {OutputStream | undefined} stream - The stream
 * @param {string | Uint8Array} chunk - What to write
 * @returns {void}
 */
function writeTo(stream: OutputStream | undefined, chunk: string | Uint8Array): void {
  if (!stream) {
    return;
  }

  // The failure may come synchronously (a file, a terminal) or later (a pipe).
  // A listener is held for the first case and added again by the callback for
  // the second, unless the application listens for stream errors itself.
  try {
    if (stream.listenerCount?.('error') === 0) {
      stream.once?.('error', ignore);
    }

    stream.write(chunk, (error) => {
      if (error && stream.listenerCount?.('error') === 0) {
        stream.once?.('error', ignore);
      }
    });
  } catch {
    // dropped
  } finally {
    stream.removeListener?.('error', ignore);
  }
}

/**
 * Ignores a stream error.
 *
 * @returns {void}
 */
function ignore(): void {}
