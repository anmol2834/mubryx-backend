import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DestinationStorageAdapter,
  LegacyWasabiAdapter,
  MigrationDbAdapter,
  MigrationDbRecord,
  sha256Hex,
  WasabiToS3Migrator,
} from '../wasabi-s3-migrator';

describe('WasabiToS3Migrator', () => {
  let tmpDir: string;
  let localRoot: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-migrator-test-'));
    localRoot = path.join(tmpDir, 'uploads');
    fs.mkdirSync(localRoot, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeLocalFile(relKey: string, content: string): Buffer {
    const buf = Buffer.from(content);
    const full = path.join(localRoot, relKey);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, buf);
    return buf;
  }

  function createFakeS3(initial: Record<string, Buffer> = {}): {
    store: Map<string, { body: Buffer; metadata?: Record<string, string> }>;
    adapter: DestinationStorageAdapter;
    putCalls: number;
  } {
    const store = new Map<string, { body: Buffer; metadata?: Record<string, string> }>();
    for (const [k, v] of Object.entries(initial)) {
      store.set(k, { body: v, metadata: { sha256: sha256Hex(v) } });
    }
    const state = {
      store,
      putCalls: 0,
      adapter: {
        async headObject(key: string) {
          const item = store.get(key);
          if (!item) return null;
          return { size: item.body.length, sha256: item.metadata?.sha256 };
        },
        async getObjectBuffer(key: string) {
          return store.get(key)?.body || null;
        },
        async putObject({ key, body, metadata }: any) {
          state.putCalls++;
          store.set(key, { body: Buffer.from(body), metadata });
        },
      },
    };
    return state;
  }

  function createFakeDb(initial: MigrationDbRecord[]) {
    const rows = initial.map((r) => ({ ...r }));
    const updates: Array<{ id: string; newVal: string }> = [];
    const adapter: MigrationDbAdapter = {
      async fetchRecords() {
        return rows.map((r) => ({ ...r }));
      },
      async updateRecordIfUnchanged({ id, expectedOldValue, newCanonicalValue }) {
        const target = rows.find((r) => r.id === id && r.rawValue === expectedOldValue);
        if (!target) return false;
        target.rawValue = newCanonicalValue;
        updates.push({ id, newVal: newCanonicalValue });
        return true;
      },
    };
    return { rows, updates, adapter };
  }

  it('defaults to dry-run without uploading to S3 or mutating DB', async () => {
    writeLocalFile('invoices/b1/INV-1.pdf', 'pdf-bytes');
    const s3 = createFakeS3();
    const db = createFakeDb([
      { id: 'b1', model: 'Booking', field: 'invoiceUrl', rawValue: '/uploads/invoices/b1/INV-1.pdf' },
      { id: 't-mock', model: 'TechnicianProfile', field: 'profilePhoto', rawValue: 'mock://storage/x.jpg' },
    ]);

    const migrator = new WasabiToS3Migrator(db.adapter, s3.adapter, null);
    const report = await migrator.run({
      dryRun: true,
      localRoots: [localRoot],
      reportPath: path.join(tmpDir, 'dry-report.json'),
    });

    expect(report.mode).toBe('DRY_RUN');
    expect(report.totals.wouldUpload).toBe(1);
    expect(report.totals.skippedMock).toBe(1);
    expect(report.totals.migrated).toBe(0);
    expect(report.totals.dbUpdated).toBe(0);
    expect(s3.putCalls).toBe(0);
    expect(db.updates).toHaveLength(0);
  });

  it('migrates local and Wasabi files in apply mode, normalizes DB, and supports resume checkpoint', async () => {
    const invBuf = writeLocalFile('invoices/b1/INV-1.pdf', 'pdf-bytes-1');
    const wasabiBuf = Buffer.from('wasabi-aadhaar-bytes');

    const s3 = createFakeS3();
    const db = createFakeDb([
      {
        id: 'b1',
        model: 'Booking',
        field: 'invoiceUrl',
        rawValue: '/uploads/invoices/b1/INV-1.pdf?sig=secret_token',
      },
      {
        id: 'td1',
        model: 'TechnicianDocument',
        field: 'objectKey',
        rawValue: 'https://s3.ap-southeast-1.wasabisys.com/mubryx-technician-private/technicians/t1/documents/AADHAAR_1.jpg?X-Amz-Signature=leak',
      },
      {
        id: 'ev1',
        model: 'D2cJobEvidence',
        field: 'fileUrl',
        rawValue: '/public/uploads/d2c/jobs/j1/evidence/PRE_1.jpg',
        expectedSha256: sha256Hex(Buffer.from('ev-bytes')),
      },
    ]);
    writeLocalFile('d2c/jobs/j1/evidence/PRE_1.jpg', 'ev-bytes');

    const wasabi: LegacyWasabiAdapter = {
      isAvailable: () => true,
      listKeys: async () => [{ key: 'technicians/t1/documents/AADHAAR_1.jpg', size: wasabiBuf.length }],
      getObjectBuffer: async (key) =>
        key === 'technicians/t1/documents/AADHAAR_1.jpg' ? wasabiBuf : null,
    };

    const checkpointPath = path.join(tmpDir, 'checkpoint.json');
    const snapshotPath = path.join(tmpDir, 'snapshot.json');
    const reportPath = path.join(tmpDir, 'report.json');

    const migrator = new WasabiToS3Migrator(db.adapter, s3.adapter, wasabi);
    const applyReport = await migrator.run({
      dryRun: false,
      localRoots: [localRoot],
      checkpointPath,
      snapshotPath,
      reportPath,
    });

    expect(applyReport.mode).toBe('APPLY');
    expect(applyReport.totals.migrated).toBe(3);
    expect(applyReport.totals.dbUpdated).toBe(3);
    expect(applyReport.totals.failed).toBe(0);
    expect(s3.store.get('invoices/b1/INV-1.pdf')?.body.equals(invBuf)).toBe(true);
    expect(s3.store.get('technicians/t1/documents/AADHAAR_1.jpg')?.body.equals(wasabiBuf)).toBe(true);
    expect(db.rows.find((r) => r.id === 'b1')?.rawValue).toBe('invoices/b1/INV-1.pdf');
    expect(db.rows.find((r) => r.id === 'td1')?.rawValue).toBe('technicians/t1/documents/AADHAAR_1.jpg');

    // Ensure snapshot redacted query strings / signatures
    const snapshotRaw = fs.readFileSync(snapshotPath, 'utf-8');
    expect(snapshotRaw).not.toContain('secret_token');
    expect(snapshotRaw).not.toContain('X-Amz-Signature');

    // Second run with --resume skips all previously completed items without hitting S3 PutObject
    const prevPutCalls = s3.putCalls;
    const resumeReport = await migrator.run({
      dryRun: false,
      resume: true,
      localRoots: [localRoot],
      checkpointPath,
    });
    expect(resumeReport.totals.resumedSkipped).toBe(3);
    expect(s3.putCalls).toBe(prevPutCalls);
  });

  it('detects checksum conflicts and concurrent DB updates without clobbering', async () => {
    const s3 = createFakeS3({
      'd2c/jobs/j1/evidence/PRE_1.jpg': Buffer.from('corrupted-or-different-bytes'),
    });
    const db = createFakeDb([
      {
        id: 'ev1',
        model: 'D2cJobEvidence',
        field: 'objectKey',
        rawValue: 'd2c/jobs/j1/evidence/PRE_1.jpg',
        expectedSha256: sha256Hex(Buffer.from('expected-original-bytes')),
      },
    ]);

    const migrator = new WasabiToS3Migrator(db.adapter, s3.adapter, null);
    const report = await migrator.run({
      dryRun: false,
      localRoots: [localRoot],
    });

    expect(report.totals.conflicts).toBe(1);
    expect(s3.putCalls).toBe(0);

    // Concurrent DB update conflict test
    writeLocalFile('technicians/t1/photo.jpg', 'new-photo');
    const concurrentDb: MigrationDbAdapter = {
      fetchRecords: async () => [
        { id: 'tp1', model: 'TechnicianProfile', field: 'profilePhoto', rawValue: '/public/uploads/technicians/t1/photo.jpg' },
      ],
      updateRecordIfUnchanged: async () => false, // simulate concurrent update
    };
    const migrator2 = new WasabiToS3Migrator(concurrentDb, s3.adapter, null);
    const conflictReport = await migrator2.run({
      dryRun: false,
      localRoots: [localRoot],
    });
    expect(conflictReport.totals.conflicts).toBe(1);
    expect(conflictReport.items[0].status).toBe('CONFLICT_CONCURRENT_DB_UPDATE');
  });

  it('verify-only reports missing destination objects accurately', async () => {
    const s3 = createFakeS3({
      'invoices/b1/INV-1.pdf': Buffer.from('ok'),
    });
    const db = createFakeDb([
      { id: 'b1', model: 'Booking', field: 'invoiceUrl', rawValue: 'invoices/b1/INV-1.pdf' },
      { id: 'b2', model: 'Booking', field: 'invoiceUrl', rawValue: 'invoices/b2/INV-2.pdf' },
    ]);

    const migrator = new WasabiToS3Migrator(db.adapter, s3.adapter, null);
    const report = await migrator.run({
      dryRun: false,
      verifyOnly: true,
      localRoots: [localRoot],
    });

    expect(report.mode).toBe('VERIFY_ONLY');
    expect(report.totals.verifiedExisting).toBe(1);
    expect(report.totals.missingDestination).toBe(1);
    expect(s3.putCalls).toBe(0);
  });
});
