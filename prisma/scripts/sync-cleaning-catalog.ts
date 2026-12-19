import * as dotenv from 'dotenv';
dotenv.config();

import { PrismaClient } from '../../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import Redis from 'ioredis';
import * as fs from 'fs';
import * as path from 'path';

interface SubCategorySeedItem {
  id: string;
  categoryId: string;
  name: string;
  slug: string;
  description: string;
  image: string | null;
  vertical: string;
  displayOrder: number;
  isActive: boolean;
  pricingSource: string;
  notes: string;
  metadata: any;
}

interface ServiceSeedItem {
  id: string;
  categoryId: string;
  subCategoryId: string;
  title: string;
  description: string;
  price: number;
  discountPrice: number | null;
  rating: number;
  reviewCount: number;
  duration: string;
  image: string | null;
  features: string[];
  isActive: boolean;
  isPopular: boolean;
  tag: string | null;
  parentId: string | null;
}

async function run() {
  console.log('--- Starting Enterprise Cleaning Catalog Sync ---');

  let connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is missing.');
  }
  if (connectionString.includes('sslmode=require')) {
    connectionString = connectionString.replace('sslmode=require', 'sslmode=verify-full');
  }

  const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
  });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });

  let redis: Redis | null = null;
  if (process.env.REDIS_URL) {
    try {
      redis = new Redis(process.env.REDIS_URL, {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        retryStrategy: () => null,
      });
      redis.on('error', () => {});
      await redis.connect();
      console.log('Connected to Redis for cache invalidation.');
    } catch (err: any) {
      console.warn('Could not connect to Redis (skipping cache invalidation):', err.message);
      redis = null;
    }
  }

  try {
    // 1. Ensure Root Category "Cleaning Services" exists and has placement: CLEANING
    const categorySlug = 'cleaning-services';
    let cleaningCategory = await prisma.category.findUnique({
      where: { slug: categorySlug },
    });

    if (!cleaningCategory) {
      console.log(`Creating Category "${categorySlug}"...`);
      cleaningCategory = await prisma.category.create({
        data: {
          id: '408a58f8-d43c-4eb1-bd75-1b5b22146a3f',
          name: 'Cleaning Services',
          slug: categorySlug,
          description: 'Professional home, office, and deep cleaning services by verified experts.',
          placement: 'CLEANING',
          displayOrder: 11,
          icon: 'sparkles',
          iconBg: '#EEF2FF',
          iconColor: '#4F46E5',
          bgColor: '#F5F7FF',
        },
      });
    } else {
      console.log(`Updating Category "${categorySlug}" with placement: CLEANING...`);
      cleaningCategory = await prisma.category.update({
        where: { id: cleaningCategory.id },
        data: {
          placement: 'CLEANING',
        },
      });
    }
    console.log(`Verified Cleaning Category: ID=${cleaningCategory.id}`);

    // 2. Load the seed dataset generated from master Excel
    const dataFilePath = path.join(__dirname, '../data/cleaning_catalog_seed.json');
    if (!fs.existsSync(dataFilePath)) {
      throw new Error(`Seed data file not found at ${dataFilePath}`);
    }
    const seedPayload = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'));
    const subcategories: SubCategorySeedItem[] = seedPayload.subcategories;
    const services: ServiceSeedItem[] = seedPayload.services;

    console.log(`Loaded ${subcategories.length} subcategories and ${services.length} services.`);

    const isDryRun = process.argv.includes('--dry-run');
    const allowOverwrite = process.argv.includes('--overwrite');
    console.log(
      `Mode: ${isDryRun ? 'DRY RUN (no DB writes)' : allowOverwrite ? 'EXPLICIT OVERWRITE' : 'SAFE ADDITIVE (preserves admin edits)'}`,
    );

    // 3. Do NOT delete existing services automatically; count placeholders only for reporting
    const placeholderCount = await prisma.service.count({
      where: {
        categoryId: cleaningCategory.id,
        subCategoryId: null,
      },
    });
    if (placeholderCount > 0) {
      console.log(`Found ${placeholderCount} uncategorized services under Cleaning (preserved; pass --overwrite only if intentional).`);
    }

    // 4. Safe additive sync for Subcategories (preserves admin edits unless --overwrite is explicitly set)
    let subCreated = 0;
    let subSkipped = 0;
    let subOverwritten = 0;
    for (const sc of subcategories) {
      const existing = await prisma.subCategory.findUnique({ where: { slug: sc.slug } });
      if (!existing) {
        subCreated++;
        if (!isDryRun) {
          await prisma.subCategory.create({
            data: {
              id: sc.id,
              categoryId: cleaningCategory.id,
              name: sc.name,
              slug: sc.slug,
              description: sc.description,
              image: sc.image,
              vertical: sc.vertical,
              displayOrder: sc.displayOrder,
              isActive: sc.isActive,
              pricingSource: sc.pricingSource,
              notes: sc.notes,
              metadata: sc.metadata,
            },
          });
        }
      } else if (allowOverwrite) {
        subOverwritten++;
        if (!isDryRun) {
          await prisma.subCategory.update({
            where: { id: existing.id },
            data: {
              name: sc.name,
              description: sc.description,
              image: existing.imageKey ? existing.image : sc.image,
              vertical: sc.vertical,
              displayOrder: sc.displayOrder,
              isActive: sc.isActive,
              pricingSource: sc.pricingSource,
              notes: sc.notes,
              metadata: { ...((existing.metadata as Record<string, any>) || {}), ...(sc.metadata || {}) },
              version: { increment: 1 },
            },
          });
        }
      } else {
        subSkipped++;
      }
    }
    console.log(`Subcategories summary: create=${subCreated}, overwrite=${subOverwritten}, preserved=${subSkipped}`);

    // 5. Safe additive sync for Services (preserves admin prices, descriptions, images, ratings, status)
    let svcCreated = 0;
    let svcSkipped = 0;
    let svcOverwritten = 0;
    for (const svc of services) {
      const existing = await prisma.service.findUnique({ where: { id: svc.id } });
      if (!existing) {
        svcCreated++;
        if (!isDryRun) {
          await prisma.service.create({
            data: {
              id: svc.id,
              categoryId: cleaningCategory.id,
              subCategoryId: svc.subCategoryId,
              title: svc.title,
              description: svc.description,
              price: svc.price,
              discountPrice: svc.discountPrice,
              rating: svc.rating,
              reviewCount: svc.reviewCount,
              duration: svc.duration,
              image: svc.image,
              features: svc.features,
              isActive: svc.isActive,
              isPopular: svc.isPopular,
              tag: svc.tag,
            },
          });
        }
      } else if (allowOverwrite) {
        svcOverwritten++;
        if (!isDryRun) {
          await prisma.service.update({
            where: { id: svc.id },
            data: {
              title: svc.title,
              description: svc.description,
              price: svc.price,
              discountPrice: svc.discountPrice,
              duration: svc.duration,
              image: existing.imageKey ? existing.image : svc.image,
              features: svc.features,
              isActive: svc.isActive,
              isPopular: svc.isPopular,
              tag: svc.tag,
              version: { increment: 1 },
            },
          });
        }
      } else {
        svcSkipped++;
      }
    }
    console.log(`Services summary: create=${svcCreated}, overwrite=${svcOverwritten}, preserved=${svcSkipped}`);

    // 6. Bump catalog revision & clear Redis caches when mutations occurred
    if (redis && !isDryRun && (subCreated + subOverwritten + svcCreated + svcOverwritten > 0)) {
      console.log('Bumping catalog revision and invalidating Redis caches...');
      try {
        await redis.incr('catalog:rev');
        await redis.del('catalog:home_v2', 'catalog:home_v3', 'catalog:home_v4', 'catalog:unified_v2', 'catalog:unified_v3', 'catalog:unified_v4');
      } catch (err: any) {
        console.warn('Failed to clear Redis keys:', err.message);
      }
    }

    console.log('--- Cleaning Catalog Sync Completed Successfully! ---');
  } catch (error) {
    console.error('Migration & Seed Error:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
    await pool.end();
    if (redis) {
      redis.disconnect();
    }
  }
}

run();
