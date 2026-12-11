/**
 * Import the part-family catalogue CSV.
 *
 *   npx ts-node --transpile-only prisma/scripts/import-part-families.ts \
 *     --file ../parts-research/Mubryx-Part-Families-Staging.csv            # dry run (default)
 *   ... --apply                                                             # write, all-or-nothing
 *   ... --report out.json                                                   # also save the report
 *
 * Uses DATABASE_URL (from the environment or .env). Exit code 0 = clean,
 * 1 = rejected rows or error (nothing written), 2 = bad arguments.
 */
import * as dotenv from 'dotenv';
dotenv.config();

import { PrismaPg } from '@prisma/adapter-pg';
import * as fs from 'fs';
import * as path from 'path';
import { Pool } from 'pg';

import { PrismaClient } from '../../src/generated/prisma/client';
import { importPartFamilies } from '../../src/modules/parts-catalog/part-family-import';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const file = arg('file') ?? path.join(__dirname, '..', 'data', 'part-families.csv');
  const apply = process.argv.includes('--apply');
  const reportPath = arg('report');
  if (!fs.existsSync(file)) {
    console.error(`CSV not found: ${file}
Usage: import-part-families.ts [--file <csv>] [--apply] [--report <json>]`);
    process.exit(2);
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set.');
    process.exit(2);
  }
  let host = '?';
  try {
    const u = new URL(url);
    host = `${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname}`;
  } catch {
    /* keep '?' */
  }
  console.log(`Target database: ${host}`);
  console.log(`Mode: ${apply ? 'APPLY (transactional)' : 'dry run (no writes)'}`);

  const pool = new Pool({ connectionString: url, max: 3 });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
  try {
    const text = fs.readFileSync(path.resolve(file), 'utf8');
    const report = await importPartFamilies(prisma, text, { apply, file: path.resolve(file) });
    const { rejections, notes, ...summary } = report;
    console.log(JSON.stringify(summary, null, 2));
    for (const n of notes) console.log(`note: ${n}`);
    for (const r of rejections) console.log(`REJECTED line ${r.line} ${r.familyKey}: ${r.reason}`);
    if (reportPath) fs.writeFileSync(path.resolve(reportPath), JSON.stringify(report, null, 2));
    if (report.rejected) process.exitCode = 1;
  } catch (e: any) {
    console.error(`Import failed, nothing written: ${e?.message ?? e}`);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

void main();
