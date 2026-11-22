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
  ssl: { rejectUnauthorized: false },
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

async function seedVrv() {
  console.log('--- Starting VRV AC Catalog Seeding ---');

  // 1. Locate parent AC Repair category
  let acCategory = await prisma.category.findFirst({
    where: {
      OR: [
        { slug: 'ac-repair' },
        { name: { contains: 'AC', mode: 'insensitive' } },
      ],
    },
  });

  if (!acCategory) {
    console.log('AC Repair category not found by slug/name. Looking up by ID 0b134137-26ca-482c-b92d-89aab6bd347e');
    acCategory = await prisma.category.findUnique({
      where: { id: '0b134137-26ca-482c-b92d-89aab6bd347e' },
    });
  }

  if (!acCategory) {
    throw new Error('AC Repair parent category not found in DB!');
  }

  console.log(`Parent AC Category: ${acCategory.name} (${acCategory.id})`);

  // 2. Create or update VRV / VRF subcategory
  const subCategory = await prisma.subCategory.upsert({
    where: { slug: 'vrv-ac' },
    update: {
      name: 'Commercial VRV / VRF AC Systems',
      categoryId: acCategory.id,
      description:
        'Specialized enterprise maintenance, digital diagnostic scan, and chemical overhaul for commercial VRV and VRF multi-split air conditioning systems.',
      isActive: true,
      displayOrder: 1,
    },
    create: {
      name: 'Commercial VRV / VRF AC Systems',
      slug: 'vrv-ac',
      categoryId: acCategory.id,
      description:
        'Specialized enterprise maintenance, digital diagnostic scan, and chemical overhaul for commercial VRV and VRF multi-split air conditioning systems.',
      isActive: true,
      displayOrder: 1,
    },
  });

  console.log(`SubCategory: ${subCategory.name} (${subCategory.id})`);

  // 3. Create Commercial VRV Services
  const vrvServices = [
    {
      title: 'VRV/VRF Diagnostic & Performance Audit',
      description:
        'Authoritative commercial VRV/VRF audit: inverter PCB waveform analysis, thermistor resistance testing, electronic expansion valve (EEV) calibration, and high/low pressure digital gauge readout.',
      price: 1499,
      discountPrice: 1199,
      duration: '90 mins',
      rating: 4.9,
      reviewCount: 42,
      features: [
        'High-precision electronic manifold test',
        'Inverter compressor IPM module test',
        'Electronic Expansion Valve (EEV) check',
        'Itemized system performance health sheet',
      ],
      tag: 'Commercial',
      isActive: true,
      isPopular: true,
    },
    {
      title: 'VRV/VRF Multi-Split Chemical Power Jet Service',
      description:
        'Heavy-duty chemical foam cleaning for outdoor multi-compressor heat exchangers and indoor cassette/ducted units with anti-fungal drainage flush.',
      price: 2499,
      discountPrice: 1999,
      duration: '120 mins',
      rating: 4.9,
      reviewCount: 68,
      features: [
        'Commercial grade alkaline foam wash',
        'Deep condensate drain anti-clog flush',
        'Centrifugal blower wheel static balancing',
        'Static air velocity & delta-T verification',
      ],
      tag: 'Certified Clean',
      isActive: true,
      isPopular: true,
    },
    {
      title: 'VRV/VRF Nitrogen Pressure Leak Test & Gas Charging',
      description:
        'Specialized leak isolation with dry nitrogen holding at 500 PSI, micron-level electronic vacuuming, and digital weight-scale refrigerant top-up.',
      price: 3999,
      discountPrice: 3499,
      duration: '150 mins',
      rating: 4.8,
      reviewCount: 35,
      features: [
        '500 PSI dry nitrogen pressure test',
        'Sub-500 micron triple evacuation',
        'Precision digital scale gas charging',
        'Subcooling & superheat optimization',
      ],
      tag: 'Precision',
      isActive: true,
      isPopular: false,
    },
  ];

  for (const s of vrvServices) {
    const existing = await prisma.service.findFirst({
      where: {
        title: s.title,
        categoryId: acCategory.id,
      },
    });

    if (existing) {
      await prisma.service.update({
        where: { id: existing.id },
        data: {
          subCategoryId: subCategory.id,
          description: s.description,
          price: s.price,
          discountPrice: s.discountPrice,
          duration: s.duration,
          features: s.features,
          tag: s.tag,
          isActive: s.isActive,
          isPopular: s.isPopular,
        },
      });
      console.log(`Updated Service: ${s.title} (${existing.id})`);
    } else {
      const created = await prisma.service.create({
        data: {
          categoryId: acCategory.id,
          subCategoryId: subCategory.id,
          title: s.title,
          description: s.description,
          price: s.price,
          discountPrice: s.discountPrice,
          duration: s.duration,
          rating: s.rating,
          reviewCount: s.reviewCount,
          features: s.features,
          tag: s.tag,
          isActive: s.isActive,
          isPopular: s.isPopular,
        },
      });
      console.log(`Created Service: ${s.title} (${created.id})`);
    }
  }

  console.log('--- VRV AC Catalog Seeding Complete ---');
}

seedVrv()
  .catch((err) => {
    console.error('Seed VRV failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
