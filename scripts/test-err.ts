import axios from 'axios';
import { PrismaClient } from '../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import * as jwt from 'jsonwebtoken';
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
  const booking = await prisma.booking.findUnique({
    where: { id: 'cmufhlpr60000yccm7bbexyhq' },
    include: { technician: { include: { user: true } } }
  });
  const techUser = booking?.technician?.user;
  if (!techUser) {
    console.log('Technician user not found for booking');
    return;
  }
  console.log('Found tech user:', techUser.id, techUser.phone, techUser.role);
  const secret = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET || 'default-secret';
  const token = jwt.sign(
    { sub: techUser.id, role: techUser.role, phone: techUser.phone },
    secret,
    { expiresIn: '1d' }
  );

  const payload = {
    applianceCategory: "AIR_CONDITIONER",
    brand: "Daikin",
    modelNumber: "FTKF50TV16U",
    symptoms: [
      { symptomCode: "AC_WATER_LEAK_INDOOR", isPrimary: true }
    ],
    findings: [
      { findingCode: "AC_COMPRESSOR_WINDING_OPEN_GROUND", isAbnormal: true }
    ],
    faults: [
      {
        faultedComponent: "INDOOR_BLOWER_MOTOR",
        rootCauseCategory: "MAINTENANCE_NEGLECT_DIRT_ACCUMULATION",
        isPrimary: true
      }
    ],
    resolutions: [
      {
        resolutionType: "TEMPORARY_STABILIZATION",
        isPrimary: true
      }
    ],
    certainty: "CONFIRMED_OBSERVED",
    evidences: [
      {
        evidenceType: "INSTRUMENT_MEASUREMENT",
        description: "SUCTION_PRESSURE",
        measurementValue: 65,
        measurementUnit: "PSI",
        referenceMin: 0,
        referenceMax: 250,
        isAbnormal: true
      }
    ],
    bookingItemId: "cmufhlpv70001yccml27ysvvi",
    mode: "CONFIRM",
    baseRevision: 2,
    clientInstanceId: "175dd587-efb4-44f8-b0be-c9d8f61461d3",
    clientSubmissionId: "test-err-check-1",
    clientSequence: 1
  };

  try {
    const res = await axios.post(
      'http://localhost:3000/api/v1/technicians/bookings/cmufhlpr60000yccm7bbexyhq/items/cmufhlpv70001yccml27ysvvi/diagnostic',
      payload,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    console.log('Success! Status:', res.status, res.data);
  } catch (err: any) {
    console.log('Error message:', err?.message);
    console.log('Error status:', err?.response?.status);
    console.log('Error data:', JSON.stringify(err?.response?.data, null, 2));
  }
}

main().finally(async () => {
  await prisma.$disconnect();
  await pool.end();
});
