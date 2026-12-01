import * as dns from 'dns';
// Neon / public Postgres DNS workaround on local Windows resolvers
dns.setServers(['8.8.8.8', '1.1.1.1', '8.8.4.4']);

import 'dotenv/config';
import * as path from 'path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  S3Client,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { PrismaClient } from '../generated/prisma/client';
import { cleanObjectKey } from '../infrastructure/storage/media-key.util';
import {
  DestinationStorageAdapter,
  LegacyWasabiAdapter,
  MigrationDbAdapter,
  MigrationDbRecord,
  MigrationModelName,
  WasabiToS3Migrator,
} from '../infrastructure/storage/migration/wasabi-s3-migrator';

async function streamToBuffer(body: any): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  if (typeof body.transformToByteArray === 'function') {
    const arr = await body.transformToByteArray();
    return Buffer.from(arr);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function parseArgs(argv: string[]) {
  const args = new Set<string>();
  const kv = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq !== -1) {
      kv.set(token.slice(2, eq), token.slice(eq + 1));
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      kv.set(token.slice(2), argv[++i]);
    } else {
      args.add(token.slice(2));
    }
  }
  return { args, kv };
}

async function main() {
  const { args, kv } = parseArgs(process.argv.slice(2));
  const apply = args.has('apply');
  const verifyOnly = args.has('verify-only');
  const dryRun = !apply && !verifyOnly;
  const resume = args.has('resume');
  const forceRecheck = args.has('force-recheck');
  const overwriteConflicts = args.has('overwrite-conflicts');

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const checkpointPath =
    kv.get('checkpoint') || path.join(process.cwd(), 'logs', 's3-migration-checkpoint.json');
  const snapshotPath =
    kv.get('snapshot') || path.join(process.cwd(), 'logs', `s3-migration-snapshot-${stamp}.json`);
  const reportPath =
    kv.get('report') || path.join(process.cwd(), 'logs', `s3-migration-report-${stamp}.json`);

  const concurrency = Number(kv.get('concurrency') || 4);
  const limitRaw = kv.get('limit');
  const limit = limitRaw ? Number(limitRaw) : undefined;
  const includeRaw = kv.get('include');
  const includeModels = includeRaw
    ? new Set(includeRaw.split(',').map((s) => s.trim()) as MigrationModelName[])
    : undefined;

  const region = process.env['AWS_REGION']?.trim() || 'ap-south-1';
  const bucket = process.env['AWS_S3_BUCKET_NAME']?.trim();
  if (!bucket) {
    throw new Error('AWS_S3_BUCKET_NAME must be configured before running storage:migrate');
  }

  const endpoint = process.env['AWS_S3_ENDPOINT']?.trim() || undefined;
  const forcePathStyle = process.env['AWS_S3_FORCE_PATH_STYLE'] === 'true';

  // Use AWS SDK v3 default credential provider chain (never hardcode secrets)
  const s3 = new S3Client({
    region,
    ...(endpoint ? { endpoint } : {}),
    ...(forcePathStyle ? { forcePathStyle: true } : {}),
    maxAttempts: 3,
    requestHandler: new NodeHttpHandler({
      connectionTimeout: 5000,
      requestTimeout: 30000,
    }),
  });

  const wasabiEndpoint = process.env['WASABI_ENDPOINT']?.trim();
  const wasabiRegion = process.env['WASABI_REGION']?.trim();
  const wasabiBucket = process.env['WASABI_BUCKET_NAME']?.trim() || 'mubryx-technician-private';
  const wasabiAccessKey = process.env['WASABI_ACCESS_KEY_ID']?.trim();
  const wasabiSecretKey = process.env['WASABI_SECRET_ACCESS_KEY']?.trim();

  let wasabiBlockedReason: string | null = null;
  const wasabiClient =
    wasabiEndpoint && wasabiRegion && wasabiAccessKey && wasabiSecretKey
      ? new S3Client({
          endpoint: wasabiEndpoint,
          region: wasabiRegion,
          credentials: { accessKeyId: wasabiAccessKey, secretAccessKey: wasabiSecretKey },
          forcePathStyle: true,
          maxAttempts: 2,
          requestHandler: new NodeHttpHandler({
            connectionTimeout: 4000,
            requestTimeout: 10000,
          }),
        })
      : null;

  const wasabiAdapter: LegacyWasabiAdapter | null = wasabiClient
    ? {
        isAvailable: () => !wasabiBlockedReason,
        getUnavailableReason: () => wasabiBlockedReason,
        async listKeys() {
          const keys: Array<{ key: string; size?: number }> = [];
          let continuationToken: string | undefined;
          try {
            do {
              const out = await wasabiClient.send(
                new ListObjectsV2Command({
                  Bucket: wasabiBucket,
                  ContinuationToken: continuationToken,
                }),
              );
              for (const obj of out.Contents || []) {
                if (obj.Key) {
                  keys.push({ key: cleanObjectKey(obj.Key), size: obj.Size });
                }
              }
              continuationToken = out.NextContinuationToken;
            } while (continuationToken);
            return keys;
          } catch (err: any) {
            wasabiBlockedReason = `${err?.name || 'Error'}: ${err?.message || 'Wasabi unavailable'}`;
            throw err;
          }
        },
        async getObjectBuffer(key: string) {
          if (wasabiBlockedReason) return null;
          try {
            const out = await wasabiClient.send(
              new GetObjectCommand({ Bucket: wasabiBucket, Key: cleanObjectKey(key) }),
            );
            return streamToBuffer(out.Body);
          } catch (err: any) {
            const status = err?.$metadata?.httpStatusCode;
            const name = err?.name || err?.Code || '';
            if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') {
              return null;
            }
            if (status === 403 || name === 'AccountProblem' || name === 'AccessDenied') {
              wasabiBlockedReason = `${name}: ${err?.message}`;
              return null;
            }
            throw err;
          }
        },
      }
    : null;

  const destinationAdapter: DestinationStorageAdapter = {
    async headObject(key: string) {
      try {
        const res = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return {
          size: res.ContentLength,
          etag: res.ETag?.replace(/"/g, ''),
          sha256: res.Metadata?.['sha256'],
          contentType: res.ContentType,
        };
      } catch (err: any) {
        const status = err?.$metadata?.httpStatusCode;
        const name = err?.name || err?.Code || '';
        if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') {
          return null;
        }
        throw err;
      }
    },
    async getObjectBuffer(key: string) {
      try {
        const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return streamToBuffer(res.Body);
      } catch (err: any) {
        const status = err?.$metadata?.httpStatusCode;
        const name = err?.name || err?.Code || '';
        if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') {
          return null;
        }
        throw err;
      }
    },
    async putObject({ key, body, contentType, metadata }) {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          Metadata: metadata,
        }),
      );
    },
  };

  const databaseUrl = process.env['DATABASE_URL'];
  if (!databaseUrl) {
    throw new Error('DATABASE_URL must be configured');
  }
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: databaseUrl.includes('sslmode=') ? { rejectUnauthorized: false } : undefined,
  });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

  const dbAdapter: MigrationDbAdapter = {
    async fetchRecords(include?: Set<MigrationModelName>): Promise<MigrationDbRecord[]> {
      const records: MigrationDbRecord[] = [];
      const want = (m: MigrationModelName) => !include || include.has(m);

      if (want('TechnicianProfile')) {
        const rows = await prisma.technicianProfile.findMany({
          where: { profilePhoto: { not: null } },
          select: { id: true, profilePhoto: true },
        });
        for (const r of rows) {
          if (r.profilePhoto) {
            records.push({
              id: r.id,
              model: 'TechnicianProfile',
              field: 'profilePhoto',
              rawValue: r.profilePhoto,
            });
          }
        }
      }

      if (want('TechnicianDocument')) {
        const rows = await prisma.technicianDocument.findMany({
          select: { id: true, objectKey: true, mimeType: true },
        });
        for (const r of rows) {
          records.push({
            id: r.id,
            model: 'TechnicianDocument',
            field: 'objectKey',
            rawValue: r.objectKey,
            mimeType: r.mimeType,
          });
        }
      }

      if (want('Booking')) {
        const rows = await prisma.booking.findMany({
          where: { invoiceUrl: { not: null } },
          select: { id: true, invoiceUrl: true },
        });
        for (const r of rows) {
          if (r.invoiceUrl) {
            records.push({
              id: r.id,
              model: 'Booking',
              field: 'invoiceUrl',
              rawValue: r.invoiceUrl,
              mimeType: 'application/pdf',
            });
          }
        }
      }

      if (want('D2cTechnicianProfile')) {
        const rows = await prisma.d2cTechnicianProfile.findMany({
          select: {
            id: true,
            profilePhotoUrl: true,
            aadhaarPhotoUrl: true,
            drivingLicenseUrl: true,
          },
        });
        for (const r of rows) {
          for (const field of ['profilePhotoUrl', 'aadhaarPhotoUrl', 'drivingLicenseUrl'] as const) {
            const val = r[field];
            if (val) {
              records.push({
                id: r.id,
                model: 'D2cTechnicianProfile',
                field,
                rawValue: val,
              });
            }
          }
        }
      }

      if (want('D2cJobEvidence')) {
        const rows = await prisma.d2cJobEvidence.findMany({
          select: { id: true, objectKey: true, fileUrl: true, checksumSha256: true, mimeType: true },
        });
        for (const r of rows) {
          records.push({
            id: r.id,
            model: 'D2cJobEvidence',
            field: 'objectKey',
            rawValue: r.objectKey || r.fileUrl,
            expectedSha256: r.checksumSha256,
            mimeType: r.mimeType,
          });
          if (r.fileUrl && r.fileUrl !== r.objectKey) {
            records.push({
              id: r.id,
              model: 'D2cJobEvidence',
              field: 'fileUrl',
              rawValue: r.fileUrl,
              expectedSha256: r.checksumSha256,
              mimeType: r.mimeType,
            });
          }
        }
      }

      if (want('D2cJobDocument')) {
        const rows = await prisma.d2cJobDocument.findMany({
          select: { id: true, objectKey: true, fileUrl: true, mimeType: true },
        });
        for (const r of rows) {
          const val = r.objectKey || r.fileUrl;
          if (val) {
            records.push({
              id: r.id,
              model: 'D2cJobDocument',
              field: r.objectKey ? 'objectKey' : 'fileUrl',
              rawValue: val,
              mimeType: r.mimeType,
            });
          }
        }
      }

      return records;
    },

    async updateRecordIfUnchanged({
      model,
      id,
      field,
      expectedOldValue,
      newCanonicalValue,
    }): Promise<boolean> {
      let res: { count: number } = { count: 0 };
      switch (model) {
        case 'TechnicianProfile':
          res = await prisma.technicianProfile.updateMany({
            where: { id, profilePhoto: expectedOldValue },
            data: { profilePhoto: newCanonicalValue },
          });
          break;
        case 'TechnicianDocument':
          res = await prisma.technicianDocument.updateMany({
            where: { id, objectKey: expectedOldValue },
            data: { objectKey: newCanonicalValue },
          });
          break;
        case 'Booking':
          res = await prisma.booking.updateMany({
            where: { id, invoiceUrl: expectedOldValue },
            data: { invoiceUrl: newCanonicalValue },
          });
          break;
        case 'D2cTechnicianProfile':
          res = await prisma.d2cTechnicianProfile.updateMany({
            where: { id, [field]: expectedOldValue },
            data: { [field]: newCanonicalValue },
          });
          break;
        case 'D2cJobEvidence':
          res = await prisma.d2cJobEvidence.updateMany({
            where: { id, [field]: expectedOldValue },
            data: {
              [field]: newCanonicalValue,
              ...(field === 'fileUrl' ? { objectKey: newCanonicalValue } : {}),
            },
          });
          break;
        case 'D2cJobDocument':
          res = await prisma.d2cJobDocument.updateMany({
            where: { id, [field]: expectedOldValue },
            data: {
              fileUrl: newCanonicalValue,
              objectKey: newCanonicalValue,
            },
          });
          break;
        default:
          return true;
      }
      return res.count > 0;
    },
  };

  const legacyUploadDirs = (process.env['LEGACY_UPLOAD_DIRS'] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const localRoots = [path.join(process.cwd(), 'public', 'uploads'), ...legacyUploadDirs];

  try {
    const migrator = new WasabiToS3Migrator(dbAdapter, destinationAdapter, wasabiAdapter);
    const report = await migrator.run({
      dryRun,
      verifyOnly,
      resume,
      forceRecheck,
      overwriteConflicts,
      concurrency,
      limit,
      includeModels,
      localRoots,
      checkpointPath,
      snapshotPath: apply ? snapshotPath : undefined,
      reportPath,
      keyResolveOptions: {
        s3Bucket: bucket,
        s3Region: region,
        legacyBuckets: [wasabiBucket],
      },
    });

    console.log('\n=== Wasabi/Local -> S3 Migration Summary ===');
    console.log(`Mode:                    ${report.mode}`);
    console.log(`Bucket:                  ${bucket} (${region})`);
    console.log(`Wasabi Inventory:        ${report.wasabiInventoryStatus}${report.wasabiInventoryReason ? ` (${report.wasabiInventoryReason})` : ''}`);
    console.log(`Discovered DB Rows:      ${report.totals.discoveredDbRecords}`);
    console.log(`Discovered Local Files:  ${report.totals.discoveredLocalFiles}`);
    console.log(`Discovered Wasabi Objs:  ${report.totals.discoveredWasabiObjects}`);
    console.log(`Processed Items:         ${report.totals.processed} (resumedSkipped=${report.totals.resumedSkipped})`);
    console.log(`Migrated:                ${report.totals.migrated}`);
    console.log(`Verified Existing:       ${report.totals.verifiedExisting}`);
    console.log(`Would Upload (Dry-Run):  ${report.totals.wouldUpload}`);
    console.log(`DB Normalized:           ${report.totals.dbUpdated}`);
    console.log(`Skipped (mock://):       ${report.totals.skippedMock}`);
    console.log(`Missing Source:          ${report.totals.missingSource}`);
    console.log(`Missing Destination:     ${report.totals.missingDestination}`);
    console.log(`Conflicts:               ${report.totals.conflicts}`);
    console.log(`Failed:                  ${report.totals.failed}`);
    console.log(`Report JSON:             ${reportPath}`);
    if (report.snapshotPath) {
      console.log(`Pre-Apply Snapshot:      ${report.snapshotPath}`);
    }

    if (report.totals.failed > 0 || report.totals.conflicts > 0) {
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[storage:migrate] Fatal error:', err?.message || err);
  process.exit(1);
});
