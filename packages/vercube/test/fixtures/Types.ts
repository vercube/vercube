import { createClient as scopedCreateClient } from '@vercube/client';
import { type ConfigTypes as ScopedConfigTypes } from '@vercube/core';
import { Container as ScopedContainer, defineErrorCatalog as scopedDefine, type IOC as ScopedIOC } from '@vercube/di';
import { Logger as ScopedLogger, type LoggerTypes as ScopedLoggerTypes } from '@vercube/logger';
import { QueueManager as ScopedQueueManager, type QueueTypes as ScopedQueueTypes } from '@vercube/queue';
import { BullMQStrategy as ScopedBullMQStrategy } from '@vercube/queue/strategies/BullMQStrategy';
import { S3Storage as ScopedS3Storage } from '@vercube/storage/drivers/S3Storage';
import { createTestApp as scopedCreateTestApp } from '@vercube/testing';
import { testAuth as scopedTestAuth } from '@vercube/testing/auth';
import { testTelemetry as scopedTestTelemetry } from '@vercube/testing/telemetry';
import { testWebsocket as scopedTestWebsocket } from '@vercube/testing/ws';
// Types from `vercube/*` and from `@vercube/*` are the same types: every pair
// below is assigned in both directions. Checked three times: by the root
// `pnpm test:tscheck` against the sources, and by test/Types.test.ts against
// the built declarations under `moduleResolution` `bundler` and `nodenext`.
// scripts/umbrella/smoke.mjs checks it once more in an installed project, so
// this file imports only what `vercube` installs by itself: the entries of the
// optional peers are in TypesPeers.ts.
import { Container, defineErrorCatalog, Logger, type ConfigTypes, type IOC } from 'vercube';
import { createClient } from 'vercube/client';
import { type LoggerTypes } from 'vercube/logger';
import { QueueManager, type QueueTypes } from 'vercube/queue';
import { BullMQStrategy } from 'vercube/queue/strategies/BullMQStrategy';
import { S3Storage } from 'vercube/storage/drivers/S3Storage';
import { createTestApp } from 'vercube/testing';
import { testAuth } from 'vercube/testing/auth';
import { testTelemetry } from 'vercube/testing/telemetry';
import { testWebsocket } from 'vercube/testing/ws';

declare const manager: QueueManager;
declare const scopedManager: ScopedQueueManager;
declare const job: QueueTypes.JobRef;
declare const scopedJob: ScopedQueueTypes.JobRef;
declare const config: ConfigTypes.Config;
declare const scopedConfig: ScopedConfigTypes.Config;
declare const key: IOC.ServiceKey;
declare const scopedKey: ScopedIOC.ServiceKey;
declare const logger: Logger;
declare const scopedLogger: ScopedLogger;
declare const level: LoggerTypes.Level;
declare const scopedLevel: ScopedLoggerTypes.Level;
declare const bullmq: BullMQStrategy;
declare const scopedBullmq: ScopedBullMQStrategy;
declare const s3: S3Storage;
declare const scopedS3: ScopedS3Storage;

export const classes: [ScopedQueueManager, QueueManager, ScopedLogger, Logger] = [manager, scopedManager, logger, scopedLogger];
export const namespaces: [ScopedQueueTypes.JobRef, QueueTypes.JobRef, ScopedConfigTypes.Config, ConfigTypes.Config] = [
  job,
  scopedJob,
  config,
  scopedConfig,
];
export const keys: [ScopedIOC.ServiceKey, IOC.ServiceKey, ScopedLoggerTypes.Level, LoggerTypes.Level] = [
  key,
  scopedKey,
  level,
  scopedLevel,
];
export const drivers: [ScopedBullMQStrategy, BullMQStrategy, ScopedS3Storage, S3Storage] = [bullmq, scopedBullmq, s3, scopedS3];
export const container: ScopedContainer = new Container();
export const scopedContainer: Container = new ScopedContainer();
// the collision of the root entry: `vercube` exports the framework's `defineErrorCatalog`, not evlog's
export const define: typeof scopedDefine = defineErrorCatalog;
export const scopedDefinition: typeof defineErrorCatalog = scopedDefine;
export const client: typeof scopedCreateClient = createClient;
export const scopedClient: typeof createClient = scopedCreateClient;
export const testApp: typeof scopedCreateTestApp = createTestApp;
export const scopedTestApp: typeof createTestApp = scopedCreateTestApp;
// the entries of testing that need auth, telemetry and ws, which `vercube` installs next to it
export const extensions: [typeof scopedTestAuth, typeof scopedTestTelemetry, typeof scopedTestWebsocket] = [
  testAuth,
  testTelemetry,
  testWebsocket,
];
export const scopedExtensions: [typeof testAuth, typeof testTelemetry, typeof testWebsocket] = [
  scopedTestAuth,
  scopedTestTelemetry,
  scopedTestWebsocket,
];
