import { PrismaClient } from '../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import * as dotenv from 'dotenv';
dotenv.config();

let connectionString = process.env.DATABASE_URL;
if (connectionString && connectionString.includes('sslmode=require')) {
  connectionString = connectionString.replace('sslmode=require', 'sslmode=verify-full');
}
const pool = new Pool({
  connectionString,
  ssl: { rejectUnauthorized: false },
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

async function main() {
  const diag = await prisma.serviceDiagnostic.findFirst({
    where: { bookingId: 'cmufhlpr60000yccm7bbexyhq' },
    include: {
      symptoms: true,
      findings: true,
      evidences: true,
      faults: true,
      resolutions: true,
      revisions: true,
      brand: true
    }
  });

  console.log('--- SERVER DIAGNOSTIC RECORD ---');
  if (!diag) {
    console.log('No diagnostic record found on server yet.');
  } else {
    console.log('Diagnostic ID:', diag.id);
    console.log('Brand:', diag.brand.name);
    console.log('Category:', diag.applianceCategory);
    console.log('Certainty / State:', diag.certainty);
    console.log('Symptoms Count:', diag.symptoms.length, diag.symptoms.map(s => s.symptomCode));
    console.log('Findings Count:', diag.findings.length, diag.findings.map(f => f.findingCode));
    console.log('Revisions Count:', diag.revisions.length);
    for (const rev of diag.revisions) {
      console.log(`- Rev #${rev.revisionNumber}: ${rev.changeReason} by ${rev.modifiedByTechId}`);
    }
  }
}

main()
  .catch(console.error)
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
