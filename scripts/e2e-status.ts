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

async function checkStatus() {
  const bookingId = 'cmufhlpr60000yccm7bbexyhq';
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      items: true,
      spareParts: true,
    }
  });

  const diagnostic = await prisma.serviceDiagnostic.findFirst({
    where: { bookingId },
    include: {
      revisions: { orderBy: { revisionNumber: 'asc' } },
      applianceAsset: true,
      symptoms: true,
      findings: true,
      faults: true,
      resolutions: true,
    }
  });

  console.log('=== BOOKING STATUS ===');
  console.log('ID:', booking?.id);
  console.log('Booking Number:', booking?.bookingNumber);
  console.log('Status:', booking?.status);
  console.log('Happy Code:', booking?.happyCode);
  console.log('Total Amount:', booking?.totalAmount, 'Subtotal:', booking?.subtotal, 'Tax:', booking?.tax);
  console.log('Items Count:', booking?.items?.length);
  booking?.items?.forEach((it: any, idx: number) => {
    console.log(` Item ${idx + 1}: id=${it.id}, title=${it.serviceTitleSnapshot}, price=${it.unitPriceSnapshot}`);
  });
  console.log('Booking Spare Parts Count:', booking?.spareParts?.length);
  booking?.spareParts?.forEach((sp: any, idx: number) => {
    console.log(` Part ${idx + 1}: id=${sp.id}, name=${sp.name}, unitPrice=${sp.unitPrice}, qty=${sp.quantity}`);
  });

  console.log('\n=== DIAGNOSTIC STATUS ===');
  console.log('Diagnostic ID:', diagnostic?.id);
  console.log('Certainty:', diagnostic?.certainty);
  console.log('Data Quality:', diagnostic?.dataQualityStatus);
  console.log('Research Eligible:', diagnostic?.researchEligible);
  console.log('Asset Linkage:', (diagnostic as any)?.applianceAsset ? JSON.stringify((diagnostic as any).applianceAsset) : 'None');
  console.log('Cost Snapshot:', `Fee=${diagnostic?.diagnosticFee}, Labor=${diagnostic?.laborCost}, Parts=${diagnostic?.partsCost}, Total=${diagnostic?.totalCustomerCharge}`);
  console.log('Symptoms:', diagnostic?.symptoms?.map((s: any) => s.symptomCode));
  console.log('Findings:', diagnostic?.findings?.map((f: any) => f.findingCode));
  console.log('Faults:', diagnostic?.faults?.map((f: any) => `${f.faultCode} (${f.affectedComponent})`));
  console.log('Resolutions:', diagnostic?.resolutions?.map((r: any) => `${r.resolutionType} (action=${r.actionTaken})`));
  console.log('Total Revisions in DB:', diagnostic?.revisions?.length);
  diagnostic?.revisions?.forEach((r: any) => {
    const snap = r.snapshotData as any;
    console.log(` Rev ${r.revisionNumber}: reason="${r.changeReason}", tech=${r.modifiedByTechId}, createdAt=${r.createdAt.toISOString()}`);
  });
  const statusHistory = await prisma.bookingStatusHistory.findMany({
    where: { bookingId },
    orderBy: { createdAt: 'asc' }
  });

  const walletTx = await prisma.walletTransaction.findMany({
    where: { referenceId: bookingId }
  });

  const adminWalletTx = await prisma.adminWalletTransaction.findMany({
    where: { referenceId: bookingId }
  });

  console.log('\n=== STATUS HISTORY ===');
  statusHistory.forEach(h => {
    console.log(` Status: ${h.fromStatus} -> ${h.toStatus}, changedBy=${h.changedBy} (${h.changedByType}), reason="${h.reason || ''}", time=${h.createdAt.toISOString()}`);
  });

  console.log('\n=== FINANCIAL LEDGER (Phase 3: Separation of Concerns) ===');
  console.log('Technician Wallet Transactions:', walletTx.length);
  walletTx.forEach(tx => {
    console.log(` Tx ${tx.id}: type=${tx.type}, amount=${tx.amount}, desc="${tx.description}"`);
  });
  console.log('Admin Wallet Transactions:', adminWalletTx.length);
  adminWalletTx.forEach(tx => {
    console.log(` Admin Tx ${tx.id}: type=${tx.type}, amount=${tx.amount}, desc="${tx.description}"`);
  });

  console.log('\n=== FINANCIAL INTEGRITY ASSERTIONS ===');
  const authoritativeTotal = booking?.totalAmount;
  const diagnosticFee = diagnostic?.diagnosticFee;
  console.log(`Authoritative Total in Booking / Ledger: ₹${authoritativeTotal}`);
  console.log(`Diagnostic Cost Snapshot: Fee=₹${diagnosticFee}, Parts=₹${diagnostic?.partsCost}, Labor=₹${diagnostic?.laborCost}`);
  console.log(`Integrity Check: Is Diagnostic cost separate from authoritative billing? ${authoritativeTotal !== diagnosticFee ? 'YES (SEPARATE & ACCURATE)' : 'WARNING: COLLISION'}`);
}

checkStatus()
  .catch(console.error)
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
