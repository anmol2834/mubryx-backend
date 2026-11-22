require('dotenv').config();
const { Pool } = require('pg');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaClient } = require('../dist/generated/prisma/client');

let connStr = process.env.DATABASE_URL;
if (connStr && connStr.includes('sslmode=require')) connStr = connStr.replace('sslmode=require', 'sslmode=verify-full');
const pool = new Pool({ connectionString: connStr, ssl: { rejectUnauthorized: false } });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

const PIN_COORDINATES = {
  // Ahmedabad
  '380015': { lat: 23.0280, lng: 72.5200 }, // Satellite / Vastrapur / Jodhpur
  '380054': { lat: 23.0560, lng: 72.5080 }, // Thaltej / Bodakdev
  '380058': { lat: 23.0330, lng: 72.4680 }, // Bopal / South Bopal
  '380059': { lat: 23.0970, lng: 72.5360 }, // Gota / Chandlodiya
  '380001': { lat: 23.0250, lng: 72.5830 }, // Bhadra / Lal Darwaja
  '380006': { lat: 23.0180, lng: 72.5630 }, // Ellisbridge / Paldi
  '380009': { lat: 23.0360, lng: 72.5610 }, // Navrangpura
  '380013': { lat: 23.0640, lng: 72.5690 }, // Nava Vadaj
  '380051': { lat: 22.9980, lng: 72.5020 }, // Makarba / Sarkhej
  '380052': { lat: 23.0520, lng: 72.5350 }, // Memnagar / Gurukul

  // Gandhinagar
  '382010': { lat: 23.2180, lng: 72.6390 }, // Sector 10
  '382016': { lat: 23.2320, lng: 72.6450 }, // Sector 16
  '382021': { lat: 23.2430, lng: 72.6510 }, // Sector 21

  // Mumbai
  '400001': { lat: 18.9320, lng: 72.8340 }, // Fort / Colaba
  '400050': { lat: 19.0550, lng: 72.8300 }, // Bandra West
  '400053': { lat: 19.1360, lng: 72.8270 }, // Andheri West
  '400076': { lat: 19.1170, lng: 72.9050 }, // Powai
  '400092': { lat: 19.2310, lng: 72.8560 }, // Borivali West

  // Chennai
  '600001': { lat: 13.0900, lng: 80.2850 }, // George Town
  '600004': { lat: 13.0360, lng: 80.2670 }, // Mylapore
  '600018': { lat: 13.0400, lng: 80.2500 }, // Teynampet
  '600028': { lat: 13.0230, lng: 80.2560 }, // Raja Annamalaipuram
  '600096': { lat: 12.9650, lng: 80.2440 }, // Perungudi
};

async function seedPostalCentroids() {
  console.log('Seeding postal centroids for 23 operational PINs...');
  let updated = 0;

  for (const [pin, coords] of Object.entries(PIN_COORDINATES)) {
    const res = await prisma.postalDirectory.updateMany({
      where: { postalCode: pin },
      data: {
        latitude: coords.lat,
        longitude: coords.lng,
      },
    });
    if (res.count > 0) updated += res.count;
  }

  console.log(`Successfully updated coordinates for ${updated} postal records.`);
}

seedPostalCentroids().finally(() => pool.end());
