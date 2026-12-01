import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  cleanObjectKey,
  extractCanonicalKey,
  isMockStorageRef,
  MediaKeyResolveOptions,
} from '../media-key.util';

export type MigrationModelName =
  | 'TechnicianProfile'
  | 'TechnicianDocument'
  | 'Booking'
  | 'D2cTechnicianProfile'
  | 'D2cJobEvidence'
  | 'D2cJobDocument'
  | 'LocalOrphan'
  | 'WasabiOrphan';

export type MigrationItemStatus =
  | 'VERIFIED_EXISTING'
  | 'MIGRATED'
  | 'WOULD_UPLOAD'
  | 'MISSING_SOURCE'
  | 'MISSING_DESTINATION'
  | 'SKIPPED_MOCK'
  | 'CONFLICT_CHECKSUM_MISMATCH'
  | 'CONFLICT_CONCURRENT_DB_UPDATE'
  | 'FAILED';

export interface MigrationObjectSummary {
  size?: number;
  etag?: string;
  sha256?: string;
  contentType?: string;
}

export interface DestinationStorageAdapter {
  headObject(key: string): Promise<MigrationObjectSummary | null>;
  getObjectBuffer?(key: string): Promise<Buffer | null>;
  putObject(params: {
    key: string;
    body: Buffer;
    contentType: string;
    metadata?: Record<string, string>;
  }): Promise<void>;
}

export interface LegacyWasabiAdapter {
  isAvailable(): boolean;
  getUnavailableReason?(): string | null;
  listKeys?(): Promise<Array<{ key: string; size?: number }>>;
  getObjectBuffer(key: string): Promise<Buffer | null>;
}

export interface MigrationDbRecord {
  id: string;
  model: MigrationModelName;
  field: string;
  rawValue: string;
  expectedSha256?: string | null;
  mimeType?: string | null;
  needsDbNormalization?: boolean;
}

export interface MigrationDbAdapter {
  fetchRecords(include?: Set<MigrationModelName>): Promise<MigrationDbRecord[]>;
  updateRecordIfUnchanged(params: {
    model: MigrationModelName;
    id: string;
    field: string;
    expectedOldValue: string;
    newCanonicalValue: string;
  }): Promise<boolean>;
}

export interface MigrationCheckpointEntry {
  itemKey: string;
  model: MigrationModelName;
  recordId: string;
  field: string;
  objectKey: string | null;
  status: MigrationItemStatus;
  sourceKind?: 'local' | 'wasabi' | 'none';
  sourceSha256?: string;
  destinationSize?: number;
  dbUpdated: boolean;
  updatedAt: string;
  message?: string;
}

export interface MigrationOptions {
  dryRun: boolean;
  verifyOnly?: boolean;
  resume?: boolean;
  forceRecheck?: boolean;
  overwriteConflicts?: boolean;
  includeUnreferenced?: boolean;
  concurrency?: number;
  limit?: number;
  includeModels?: Set<MigrationModelName>;
  localRoots: string[];
  checkpointPath?: string;
  snapshotPath?: string;
  reportPath?: string;
  keyResolveOptions?: MediaKeyResolveOptions;
  logger?: {
    log: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
}

export interface MigrationReport {
  startedAt: string;
  completedAt: string;
  mode: 'DRY_RUN' | 'VERIFY_ONLY' | 'APPLY';
  wasabiInventoryStatus: 'OK' | 'UNAVAILABLE' | 'DISABLED';
  wasabiInventoryReason?: string | null;
  snapshotPath?: string;
  checkpointPath?: string;
  totals: {
    discoveredDbRecords: number;
    discoveredLocalFiles: number;
    discoveredWasabiObjects: number;
    processed: number;
    migrated: number;
    verifiedExisting: number;
    wouldUpload: number;
    dbUpdated: number;
    missingSource: number;
    missingDestination: number;
    skippedMock: number;
    resumedSkipped: number;
    conflicts: number;
    failed: number;
  };
  byModel: Record<string, Record<string, number>>;
  items: MigrationCheckpointEntry[];
}

const DEFAULT_LOGGER = {
  log: (msg: string) => console.log(msg),
  warn: (msg: string) => console.warn(msg),
  error: (msg: string) => console.error(msg),
};

export function redactSensitiveValue(value: string | null | undefined): string {
  if (!value) return '';
  return value.split('?')[0].split('#')[0];
}

export function inferContentType(key: string, explicitMime?: string | null): string {
  if (explicitMime && explicitMime.trim()) return explicitMime.trim();
  const ext = path.extname(key).toLowerCase();
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'application/octet-stream';
}

export function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function walkLocalFiles(roots: string[]): Array<{ key: string; fullPath: string; size: number }> {
  const results: Array<{ key: string; fullPath: string; size: number }> = [];
  const seenKeys = new Set<string>();

  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;

    const visit = (dir: string) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          visit(fullPath);
        } else if (entry.isFile()) {
          const rel = path.relative(root, fullPath).replace(/\\/g, '/');
          const canonical = extractCanonicalKey(rel);
          if (canonical && !seenKeys.has(canonical)) {
            seenKeys.add(canonical);
            const stat = fs.statSync(fullPath);
            results.push({ key: canonical, fullPath, size: stat.size });
          }
        }
      }
    };

    visit(root);
  }

  return results;
}

export class WasabiToS3Migrator {
  constructor(
    private readonly db: MigrationDbAdapter,
    private readonly destination: DestinationStorageAdapter,
    private readonly wasabi: LegacyWasabiAdapter | null,
  ) {}

  async run(options: MigrationOptions): Promise<MigrationReport> {
    const logger = options.logger || DEFAULT_LOGGER;
    const startedAt = new Date().toISOString();
    const mode: MigrationReport['mode'] = options.verifyOnly
      ? 'VERIFY_ONLY'
      : options.dryRun
        ? 'DRY_RUN'
        : 'APPLY';

    const concurrency = Math.max(1, Math.min(16, options.concurrency ?? 4));
    const dbRecords = await this.db.fetchRecords(options.includeModels);
    const localFiles = walkLocalFiles(options.localRoots);

    let wasabiKeys: Array<{ key: string; size?: number }> = [];
    let wasabiInventoryStatus: MigrationReport['wasabiInventoryStatus'] = 'DISABLED';
    let wasabiInventoryReason: string | null = null;

    if (this.wasabi) {
      if (this.wasabi.isAvailable() && this.wasabi.listKeys) {
        try {
          wasabiKeys = await this.wasabi.listKeys();
          wasabiInventoryStatus = 'OK';
        } catch (err: any) {
          wasabiInventoryStatus = 'UNAVAILABLE';
          wasabiInventoryReason = `${err?.name || 'Error'}: ${err?.message || 'Wasabi list failed'}`;
          logger.warn(`[Inventory] Wasabi listing unavailable (${wasabiInventoryReason}); continuing with DB + local inventory.`);
        }
      } else {
        wasabiInventoryStatus = 'UNAVAILABLE';
        wasabiInventoryReason =
          this.wasabi.getUnavailableReason?.() || 'Legacy Wasabi client not configured';
      }
    }

    // Build work queue from DB records + unreferenced local/Wasabi keys
    const referencedCanonicalKeys = new Set<string>();
    const workItems: MigrationDbRecord[] = [];

    for (const rec of dbRecords) {
      const canonical = !isMockStorageRef(rec.rawValue)
        ? extractCanonicalKey(rec.rawValue, options.keyResolveOptions)
        : null;
      if (canonical) referencedCanonicalKeys.add(canonical);
      workItems.push(rec);
    }

    if (options.includeUnreferenced !== false) {
      for (const local of localFiles) {
        if (
          !referencedCanonicalKeys.has(local.key) &&
          (!options.includeModels || options.includeModels.has('LocalOrphan'))
        ) {
          referencedCanonicalKeys.add(local.key);
          workItems.push({
            id: local.key,
            model: 'LocalOrphan',
            field: 'localFile',
            rawValue: local.key,
          });
        }
      }
      for (const obj of wasabiKeys) {
        const canonical = extractCanonicalKey(obj.key, options.keyResolveOptions);
        if (
          canonical &&
          !referencedCanonicalKeys.has(canonical) &&
          (!options.includeModels || options.includeModels.has('WasabiOrphan'))
        ) {
          referencedCanonicalKeys.add(canonical);
          workItems.push({
            id: canonical,
            model: 'WasabiOrphan',
            field: 'wasabiObject',
            rawValue: canonical,
          });
        }
      }
    }

    const boundedItems =
      typeof options.limit === 'number' && options.limit > 0
        ? workItems.slice(0, options.limit)
        : workItems;

    // Load checkpoint if resuming
    const checkpointMap = new Map<string, MigrationCheckpointEntry>();
    if (options.resume && options.checkpointPath && fs.existsSync(options.checkpointPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(options.checkpointPath, 'utf-8'));
        const entries: MigrationCheckpointEntry[] = Array.isArray(raw?.items) ? raw.items : [];
        for (const entry of entries) {
          if (entry?.itemKey) {
            checkpointMap.set(entry.itemKey, entry);
          }
        }
        logger.log(`[Checkpoint] Loaded ${checkpointMap.size} prior entries from ${options.checkpointPath}`);
      } catch (err: any) {
        logger.warn(`[Checkpoint] Failed reading checkpoint file: ${err?.message}`);
      }
    }

    // Write redacted pre-apply DB snapshot before mutating anything
    if (mode === 'APPLY' && options.snapshotPath) {
      const snapshotPayload = {
        createdAt: new Date().toISOString(),
        recordCount: dbRecords.length,
        records: dbRecords.map((r) => ({
          id: r.id,
          model: r.model,
          field: r.field,
          rawValueRedacted: redactSensitiveValue(r.rawValue),
          expectedSha256: r.expectedSha256 || null,
        })),
      };
      fs.mkdirSync(path.dirname(options.snapshotPath), { recursive: true });
      fs.writeFileSync(options.snapshotPath, JSON.stringify(snapshotPayload, null, 2), 'utf-8');
      logger.log(`[Snapshot] Wrote pre-migration DB snapshot (${dbRecords.length} rows) to ${options.snapshotPath}`);
    }

    const results: MigrationCheckpointEntry[] = [];
    let resumedSkipped = 0;

    let cursor = 0;
    const processNext = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= boundedItems.length) return;
        const item = boundedItems[idx];
        const itemKey = `${item.model}:${item.id}:${item.field}`;

        const prior = checkpointMap.get(itemKey);
        if (
          options.resume &&
          !options.forceRecheck &&
          prior &&
          (prior.status === 'MIGRATED' ||
            prior.status === 'VERIFIED_EXISTING' ||
            prior.status === 'SKIPPED_MOCK')
        ) {
          resumedSkipped++;
          results.push(prior);
          continue;
        }

        const entry = await this.processItem(item, itemKey, mode, options);
        results.push(entry);
        checkpointMap.set(itemKey, entry);

        if (options.checkpointPath) {
          this.persistCheckpoint(options.checkpointPath, mode, Array.from(checkpointMap.values()));
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, Math.max(1, boundedItems.length)) }, () =>
        processNext(),
      ),
    );

    const totals = {
      discoveredDbRecords: dbRecords.length,
      discoveredLocalFiles: localFiles.length,
      discoveredWasabiObjects: wasabiKeys.length,
      processed: results.length,
      migrated: 0,
      verifiedExisting: 0,
      wouldUpload: 0,
      dbUpdated: 0,
      missingSource: 0,
      missingDestination: 0,
      skippedMock: 0,
      resumedSkipped,
      conflicts: 0,
      failed: 0,
    };

    const byModel: Record<string, Record<string, number>> = {};
    for (const r of results) {
      byModel[r.model] = byModel[r.model] || {};
      byModel[r.model][r.status] = (byModel[r.model][r.status] || 0) + 1;
      if (r.dbUpdated) totals.dbUpdated++;
      switch (r.status) {
        case 'MIGRATED':
          totals.migrated++;
          break;
        case 'VERIFIED_EXISTING':
          totals.verifiedExisting++;
          break;
        case 'WOULD_UPLOAD':
          totals.wouldUpload++;
          break;
        case 'MISSING_SOURCE':
          totals.missingSource++;
          break;
        case 'MISSING_DESTINATION':
          totals.missingDestination++;
          break;
        case 'SKIPPED_MOCK':
          totals.skippedMock++;
          break;
        case 'CONFLICT_CHECKSUM_MISMATCH':
        case 'CONFLICT_CONCURRENT_DB_UPDATE':
          totals.conflicts++;
          break;
        case 'FAILED':
          totals.failed++;
          break;
      }
    }

    const report: MigrationReport = {
      startedAt,
      completedAt: new Date().toISOString(),
      mode,
      wasabiInventoryStatus,
      wasabiInventoryReason,
      snapshotPath: options.snapshotPath,
      checkpointPath: options.checkpointPath,
      totals,
      byModel,
      items: results,
    };

    if (options.reportPath) {
      fs.mkdirSync(path.dirname(options.reportPath), { recursive: true });
      fs.writeFileSync(options.reportPath, JSON.stringify(report, null, 2), 'utf-8');
    }

    return report;
  }

  private persistCheckpoint(
    checkpointPath: string,
    mode: string,
    items: MigrationCheckpointEntry[],
  ) {
    fs.mkdirSync(path.dirname(checkpointPath), { recursive: true });
    fs.writeFileSync(
      checkpointPath,
      JSON.stringify({ updatedAt: new Date().toISOString(), mode, items }, null, 2),
      'utf-8',
    );
  }

  private resolveUnderRoot(root: string, objectKey: string): string | null {
    if (!root) return null;
    const safeRel = cleanObjectKey(objectKey);
    const absRoot = path.resolve(root);
    const candidate = path.resolve(absRoot, safeRel);
    if (!candidate.startsWith(absRoot + '\\') && !candidate.startsWith(absRoot + '/')) {
      return null;
    }
    return fs.existsSync(candidate) ? candidate : null;
  }

  private async readSourceBuffer(
    objectKey: string,
    options: MigrationOptions,
  ): Promise<{ buffer: Buffer; sourceKind: 'local' | 'wasabi' } | null> {
    for (const root of options.localRoots) {
      const candidate = this.resolveUnderRoot(root, objectKey);
      if (candidate) {
        const buffer = fs.readFileSync(candidate);
        if (buffer.length > 0) {
          return { buffer, sourceKind: 'local' };
        }
      }
    }

    if (this.wasabi && this.wasabi.isAvailable()) {
      const buf = await this.wasabi.getObjectBuffer(objectKey);
      if (buf && buf.length > 0) {
        return { buffer: buf, sourceKind: 'wasabi' };
      }
    }

    return null;
  }

  private async processItem(
    item: MigrationDbRecord,
    itemKey: string,
    mode: MigrationReport['mode'],
    options: MigrationOptions,
  ): Promise<MigrationCheckpointEntry> {
    const now = new Date().toISOString();

    if (isMockStorageRef(item.rawValue)) {
      return {
        itemKey,
        model: item.model,
        recordId: item.id,
        field: item.field,
        objectKey: null,
        status: 'SKIPPED_MOCK',
        sourceKind: 'none',
        dbUpdated: false,
        updatedAt: now,
        message: 'Skipped synthetic mock:// reference',
      };
    }

    const objectKey = extractCanonicalKey(item.rawValue, options.keyResolveOptions);
    if (!objectKey) {
      return {
        itemKey,
        model: item.model,
        recordId: item.id,
        field: item.field,
        objectKey: null,
        status: 'FAILED',
        sourceKind: 'none',
        dbUpdated: false,
        updatedAt: now,
        message: `Unrecognized media reference format: ${redactSensitiveValue(item.rawValue)}`,
      };
    }

    try {
      const existingHead = await this.destination.headObject(objectKey);

      if (existingHead) {
        // Verify expected SHA-256 if recorded (e.g. D2cJobEvidence) or against destination bytes
        let destSha256 = existingHead.sha256;
        if (!destSha256 && this.destination.getObjectBuffer) {
          const destBuf = await this.destination.getObjectBuffer(objectKey);
          if (destBuf) destSha256 = sha256Hex(destBuf);
        }

        if (
          item.expectedSha256 &&
          destSha256 &&
          destSha256.toLowerCase() !== item.expectedSha256.toLowerCase()
        ) {
          return {
            itemKey,
            model: item.model,
            recordId: item.id,
            field: item.field,
            objectKey,
            status: 'CONFLICT_CHECKSUM_MISMATCH',
            sourceSha256: item.expectedSha256,
            destinationSize: existingHead.size,
            dbUpdated: false,
            updatedAt: now,
            message: `Destination checksum ${destSha256} does not match expected ${item.expectedSha256}`,
          };
        }

        const sourceForCompare =
          options.forceRecheck || mode === 'VERIFY_ONLY'
            ? await this.readSourceBuffer(objectKey, options)
            : null;
        if (sourceForCompare) {
          const srcHash = sha256Hex(sourceForCompare.buffer);
          if (destSha256 && srcHash !== destSha256 && !options.overwriteConflicts) {
            return {
              itemKey,
              model: item.model,
              recordId: item.id,
              field: item.field,
              objectKey,
              status: 'CONFLICT_CHECKSUM_MISMATCH',
              sourceKind: sourceForCompare.sourceKind,
              sourceSha256: srcHash,
              destinationSize: existingHead.size,
              dbUpdated: false,
              updatedAt: now,
              message: `Destination SHA-256 differs from ${sourceForCompare.sourceKind} source`,
            };
          }
        }

        let dbUpdated = false;
        if (
          mode === 'APPLY' &&
          item.model !== 'LocalOrphan' &&
          item.model !== 'WasabiOrphan' &&
          item.rawValue !== objectKey
        ) {
          const ok = await this.db.updateRecordIfUnchanged({
            model: item.model,
            id: item.id,
            field: item.field,
            expectedOldValue: item.rawValue,
            newCanonicalValue: objectKey,
          });
          if (!ok) {
            return {
              itemKey,
              model: item.model,
              recordId: item.id,
              field: item.field,
              objectKey,
              status: 'CONFLICT_CONCURRENT_DB_UPDATE',
              destinationSize: existingHead.size,
              dbUpdated: false,
              updatedAt: now,
              message: 'Row changed concurrently before conditional DB normalization',
            };
          }
          dbUpdated = true;
        }

        return {
          itemKey,
          model: item.model,
          recordId: item.id,
          field: item.field,
          objectKey,
          status: 'VERIFIED_EXISTING',
          sourceSha256: destSha256,
          destinationSize: existingHead.size,
          dbUpdated,
          updatedAt: now,
        };
      }

      if (mode === 'VERIFY_ONLY') {
        return {
          itemKey,
          model: item.model,
          recordId: item.id,
          field: item.field,
          objectKey,
          status: 'MISSING_DESTINATION',
          sourceKind: 'none',
          dbUpdated: false,
          updatedAt: now,
          message: 'Object not present in destination S3 bucket',
        };
      }

      const source = await this.readSourceBuffer(objectKey, options);
      if (!source) {
        return {
          itemKey,
          model: item.model,
          recordId: item.id,
          field: item.field,
          objectKey,
          status: 'MISSING_SOURCE',
          sourceKind: 'none',
          dbUpdated: false,
          updatedAt: now,
          message: 'Object missing in destination S3 and unavailable in local uploads or legacy Wasabi',
        };
      }

      const computedSha = sha256Hex(source.buffer);
      if (
        item.expectedSha256 &&
        computedSha.toLowerCase() !== item.expectedSha256.toLowerCase()
      ) {
        return {
          itemKey,
          model: item.model,
          recordId: item.id,
          field: item.field,
          objectKey,
          status: 'CONFLICT_CHECKSUM_MISMATCH',
          sourceKind: source.sourceKind,
          sourceSha256: computedSha,
          dbUpdated: false,
          updatedAt: now,
          message: `Source SHA-256 ${computedSha} disagrees with DB checksumSha256 ${item.expectedSha256}`,
        };
      }

      if (mode === 'DRY_RUN') {
        return {
          itemKey,
          model: item.model,
          recordId: item.id,
          field: item.field,
          objectKey,
          status: 'WOULD_UPLOAD',
          sourceKind: source.sourceKind,
          sourceSha256: computedSha,
          destinationSize: source.buffer.length,
          dbUpdated: false,
          updatedAt: now,
          message: `Dry-run: would upload ${source.buffer.length} bytes from ${source.sourceKind}`,
        };
      }

      // APPLY: upload + verify HeadObject + conditional DB update
      await this.destination.putObject({
        key: objectKey,
        body: source.buffer,
        contentType: inferContentType(objectKey, item.mimeType),
        metadata: {
          sha256: computedSha,
          migratedfrom: source.sourceKind,
        },
      });

      const verified = await this.destination.headObject(objectKey);
      if (
        !verified ||
        (typeof verified.size === 'number' && verified.size !== source.buffer.length) ||
        (verified.sha256 && verified.sha256.toLowerCase() !== computedSha.toLowerCase())
      ) {
        return {
          itemKey,
          model: item.model,
          recordId: item.id,
          field: item.field,
          objectKey,
          status: 'FAILED',
          sourceKind: source.sourceKind,
          sourceSha256: computedSha,
          dbUpdated: false,
          updatedAt: now,
          message: 'Post-upload S3 HEAD verification failed size or checksum check',
        };
      }

      let dbUpdated = false;
      if (
        item.model !== 'LocalOrphan' &&
        item.model !== 'WasabiOrphan' &&
        item.rawValue !== objectKey
      ) {
        const ok = await this.db.updateRecordIfUnchanged({
          model: item.model,
          id: item.id,
          field: item.field,
          expectedOldValue: item.rawValue,
          newCanonicalValue: objectKey,
        });
        if (!ok) {
          return {
            itemKey,
            model: item.model,
            recordId: item.id,
            field: item.field,
            objectKey,
            status: 'CONFLICT_CONCURRENT_DB_UPDATE',
            sourceKind: source.sourceKind,
            sourceSha256: computedSha,
            destinationSize: source.buffer.length,
            dbUpdated: false,
            updatedAt: now,
            message: 'Uploaded object to S3, but DB row changed concurrently before normalization',
          };
        }
        dbUpdated = true;
      }

      return {
        itemKey,
        model: item.model,
        recordId: item.id,
        field: item.field,
        objectKey,
        status: 'MIGRATED',
        sourceKind: source.sourceKind,
        sourceSha256: computedSha,
        destinationSize: source.buffer.length,
        dbUpdated,
        updatedAt: now,
      };
    } catch (err: any) {
      return {
        itemKey,
        model: item.model,
        recordId: item.id,
        field: item.field,
        objectKey,
        status: 'FAILED',
        dbUpdated: false,
        updatedAt: now,
        message: redactSensitiveValue(err?.message || 'Unexpected error'),
      };
    }
  }
}
