const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaClient } = require('../dist/generated/prisma/client');

function parseEnv(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, 'utf8');
  const env = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      env[key] = val;
    }
  }
  return env;
}

const env = parseEnv(path.join(__dirname, '..', '.env'));
let connStr = env.DATABASE_URL || process.env.DATABASE_URL;
if (connStr && connStr.includes('sslmode=require')) {
  connStr = connStr.replace('sslmode=require', 'sslmode=verify-full');
}

const pool = new Pool({
  connectionString: connStr,
  ssl: { rejectUnauthorized: false }
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

const cities = [
  {
    name: 'Ahmedabad',
    slug: 'ahmedabad',
    state: 'Gujarat',
    country: 'IN',
    centerLat: 23.0225,
    centerLng: 72.5714,
    aliases: ['Amdavad', 'Ahmedabad City'],
    pins: [
      { postalCode: '380015', district: 'Ahmedabad', labels: ['Satellite', 'Vastrapur', 'Jodhpur Char Rasta', 'Bodakdev'] },
      { postalCode: '380054', district: 'Ahmedabad', labels: ['Thaltej', 'Gurukul', 'Drive In Road', 'Memnagar'] },
      { postalCode: '380058', district: 'Ahmedabad', labels: ['Bopal', 'South Bopal', 'Ghuma'] },
      { postalCode: '380059', district: 'Ahmedabad', labels: ['Science City', 'Sola', 'Ghatlodiya'] },
      { postalCode: '380001', district: 'Ahmedabad', labels: ['Lal Darwaja', 'Bhadra', 'Ratanpole'] },
      { postalCode: '380006', district: 'Ahmedabad', labels: ['Ellis Bridge', 'Paldi', 'Ambawadi'] },
      { postalCode: '380009', district: 'Ahmedabad', labels: ['Navrangpura', 'CG Road', 'Ashram Road', 'Commerce Six Roads'] },
      { postalCode: '380013', district: 'Ahmedabad', labels: ['Naranpura', 'Wadaj', 'Usmanpura'] },
      { postalCode: '380051', district: 'Ahmedabad', labels: ['Prahlad Nagar', 'Makarba', 'Vejalpur'] },
      { postalCode: '380052', district: 'Ahmedabad', labels: ['Memnagar', 'Subhash Bridge', 'RTO'] }
    ]
  },
  {
    name: 'Gandhinagar',
    slug: 'gandhinagar',
    state: 'Gujarat',
    country: 'IN',
    centerLat: 23.2156,
    centerLng: 72.6369,
    aliases: ['Gandhinagar Capital'],
    pins: [
      { postalCode: '382010', district: 'Gandhinagar', labels: ['Sector 10', 'Sector 11', 'Sector 12'] },
      { postalCode: '382016', district: 'Gandhinagar', labels: ['Sector 16', 'Sector 21', 'Sector 22'] },
      { postalCode: '382021', district: 'Gandhinagar', labels: ['Infocity', 'Kudasan', 'Bhaijipura', 'Raysan'] }
    ]
  },
  {
    name: 'Mumbai',
    slug: 'mumbai',
    state: 'Maharashtra',
    country: 'IN',
    centerLat: 19.0760,
    centerLng: 72.8777,
    aliases: ['Bombay', 'Mumbai Suburban'],
    pins: [
      { postalCode: '400001', district: 'Mumbai', labels: ['Fort', 'Colaba', 'Nariman Point', 'Marine Lines'] },
      { postalCode: '400050', district: 'Mumbai Suburban', labels: ['Bandra West', 'Pali Hill', 'Khar West'] },
      { postalCode: '400053', district: 'Mumbai Suburban', labels: ['Andheri West', 'Lokhandwala', 'Versova'] },
      { postalCode: '400076', district: 'Mumbai Suburban', labels: ['Powai', 'Hiranandani Gardens', 'IIT Bombay'] },
      { postalCode: '400092', district: 'Mumbai Suburban', labels: ['Borivali West', 'Gorai', 'IC Colony'] }
    ]
  },
  {
    name: 'Chennai',
    slug: 'chennai',
    state: 'Tamil Nadu',
    country: 'IN',
    centerLat: 13.0827,
    centerLng: 80.2707,
    aliases: ['Madras'],
    pins: [
      { postalCode: '600001', district: 'Chennai', labels: ['George Town', 'Parry Corner', 'Mannady'] },
      { postalCode: '600004', district: 'Chennai', labels: ['Mylapore', 'Mandaveli', 'Santhome'] },
      { postalCode: '600018', district: 'Chennai', labels: ['Teynampet', 'Alwarpet'] },
      { postalCode: '600028', district: 'Chennai', labels: ['RA Puram', 'Abhiramapuram'] },
      { postalCode: '600096', district: 'Kanchipuram', labels: ['OMR', 'Perungudi', 'Thoraipakkam'] }
    ]
  }
];

async function seed() {
  console.log('--- Starting Coverage Seed ---');
  const cityRecords = [];
  const postalRecords = [];

  for (const c of cities) {
    const city = await prisma.cityDirectory.upsert({
      where: { slug: c.slug },
      update: {
        name: c.name,
        state: c.state,
        country: c.country,
        centerLat: c.centerLat,
        centerLng: c.centerLng,
        aliases: c.aliases,
        status: 'ACTIVE'
      },
      create: {
        name: c.name,
        slug: c.slug,
        state: c.state,
        country: c.country,
        centerLat: c.centerLat,
        centerLng: c.centerLng,
        aliases: c.aliases,
        status: 'ACTIVE'
      }
    });
    cityRecords.push(city);
    console.log(`City: ${city.name} (${city.id})`);

    for (const p of c.pins) {
      const postal = await prisma.postalDirectory.upsert({
        where: {
          country_postalCode: {
            country: c.country,
            postalCode: p.postalCode
          }
        },
        update: {
          postalDistrict: p.district,
          state: c.state,
          localityLabels: p.labels,
          primaryCityId: city.id,
          source: 'INDIA_POST_OFFICIAL'
        },
        create: {
          country: c.country,
          postalCode: p.postalCode,
          postalDistrict: p.district,
          state: c.state,
          localityLabels: p.labels,
          primaryCityId: city.id,
          source: 'INDIA_POST_OFFICIAL'
        }
      });
      postalRecords.push({ postal, cityId: city.id });
    }
  }

  // Publish baseline policy for RETAIL and D2C
  const channels = ['RETAIL', 'D2C'];
  for (const channel of channels) {
    let existingActive = await prisma.activeCoveragePolicy.findUnique({
      where: { channel }
    });

    if (existingActive) {
      console.log(`Active coverage policy already exists for ${channel} (revision: ${existingActive.currentRevisionId})`);
      continue;
    }

    const revision = await prisma.coveragePolicyRevision.create({
      data: {
        channel,
        version: 1,
        status: 'PUBLISHED',
        summary: `Initial baseline coverage policy for ${channel}`,
        reason: 'System Bootstrap',
        actorId: 'system',
        actorEmail: 'system@mubryx.com',
        publishedAt: new Date()
      }
    });

    for (const city of cityRecords) {
      await prisma.coverageCityRule.create({
        data: {
          revisionId: revision.id,
          cityId: city.id,
          channel,
          status: 'ENABLED'
        }
      });
    }

    for (const item of postalRecords) {
      await prisma.coveragePinRule.create({
        data: {
          revisionId: revision.id,
          postalCode: item.postal.postalCode,
          cityId: item.cityId,
          postalRecordId: item.postal.id,
          channel,
          status: 'ENABLED'
        }
      });
    }

    await prisma.activeCoveragePolicy.create({
      data: {
        channel,
        currentRevisionId: revision.id,
        policyVersion: 1
      }
    });

    console.log(`Created & published policy revision 1 for ${channel}: ${revision.id} with ${postalRecords.length} PINs across ${cityRecords.length} cities.`);
  }

  console.log('--- Coverage Seed Finished Successfully ---');
}

seed()
  .catch((e) => {
    console.error('Seed failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
