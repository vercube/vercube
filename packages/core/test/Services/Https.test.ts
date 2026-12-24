import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { get } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { Controller, createApp, Get, HttpServer, Request as Req } from '../../src';
import type { App, ConfigTypes } from '../../src';
import type { AddressInfo } from 'node:net';

@Controller('/')
class SchemeController {
  @Get('/scheme')
  public scheme(@Req() request: Request): unknown {
    return { scheme: new URL(request.url).protocol };
  }
}

const dir = mkdtempSync(join(tmpdir(), 'vercube-https-'));
const key = join(dir, 'key.pem');
const cert = join(dir, 'cert.pem');

/**
 * Writes a certificate for `localhost` with the `openssl` of the machine, so
 * no private key has to be kept in the repository.
 *
 * @returns {boolean} False when there is no `openssl`
 */
function createCertificate(): boolean {
  try {
    execFileSync(
      'openssl',
      // prettier-ignore
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
      { stdio: 'ignore' },
    );

    return true;
  } catch {
    return false;
  }
}

const hasCertificate = createCertificate();

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('server.https', () => {
  let app: App | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  /**
   * Creates an application that listens on a free port.
   *
   * @param {ConfigTypes.HttpsOptions | false} https - The option
   * @returns {Promise<App>} The application, not listening yet
   */
  async function build(https: ConfigTypes.HttpsOptions | false): Promise<App> {
    app = await createApp({
      cfg: { requestLogging: false, server: { host: '127.0.0.1', port: 0, https, static: { dirs: [] } } },
      configFile: false,
      setup: ({ container }) => {
        container.bind(SchemeController);
      },
    });

    return app;
  }

  /**
   * The port the application listens on.
   *
   * @returns {number} The port
   */
  function port(): number {
    const server = (app!.container.get(HttpServer) as unknown as { fServer: { node: { server: { address(): AddressInfo } } } })
      .fServer;

    return server.node.server.address().port;
  }

  /**
   * Requests `/scheme` over HTTPS, trusting the certificate of the test only.
   *
   * @returns {Promise<{ version: string; body: string }>} The HTTP version and the body of the answer
   */
  function request(): Promise<{ version: string; body: string }> {
    return new Promise((resolve, reject) => {
      get({ host: '127.0.0.1', servername: 'localhost', port: port(), path: '/scheme', ca: readFileSync(cert) }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (body += chunk));
        response.on('end', () => resolve({ version: response.httpVersion, body }));
      }).on('error', reject);
    });
  }

  it.skipIf(!hasCertificate)('should answer over HTTPS with the files it names, and over nothing else', async () => {
    await (await build({ key, cert })).listen();

    expect(await request()).toEqual({ version: '1.1', body: '{"scheme":"https:"}' });

    await expect(
      new Promise((resolve, reject) => {
        httpGet({ host: '127.0.0.1', port: port(), path: '/scheme' }, resolve).on('error', reject);
      }),
    ).rejects.toThrow();
  });

  it.skipIf(!hasCertificate)('should take the contents in place of the paths, with text in front', async () => {
    const inline = { key: readFileSync(key, 'utf8'), cert: `subject=CN = localhost\n${readFileSync(cert, 'utf8')}` };

    await (await build(inline)).listen();

    expect((await request()).body).toBe('{"scheme":"https:"}');
  });

  it('should refuse to listen without the certificate, and still answer `app.fetch()`', async () => {
    const missing = join(dir, 'missing.pem');
    const other = join(dir, 'other.pem');

    writeFileSync(other, 'not a certificate');

    const created = await build({ key: missing, cert: missing });

    expect((await created.fetch(new Request('http://localhost/scheme'))).status).toBe(200);
    await expect(created.listen()).rejects.toMatchObject({
      code: 'VERCUBE_CORE_HTTPS_CERTIFICATE_INVALID',
      message: `server.https.key cannot be read: ${missing}`,
    });

    await expect((await build({ key: other, cert: other })).listen()).rejects.toThrow(
      `server.https.key is not in PEM format: ${other}`,
    );
    await expect((await build({ cert: other } as ConfigTypes.HttpsOptions)).listen()).rejects.toThrow(
      'server.https.key cannot be read: undefined',
    );
  });
});
