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

    // 3. Clean up legacy unreferenced placeholder services under Cleaning Services (where subCategoryId is null)
    const deletedPlaceholders = await prisma.service.deleteMany({
      where: {
        categoryId: cleaningCategory.id,
        subCategoryId: null,
      },
    });
    console.log(`Deleted ${deletedPlaceholders.count} legacy placeholder services.`);

    // 4. Upsert Subcategories
    console.log('Upserting Subcategories...');
    for (const sc of subcategories) {
      await prisma.subCategory.upsert({
        where: { slug: sc.slug },
        create: {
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
        update: {
          name: sc.name,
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
    console.log(`Successfully upserted ${subcategories.length} subcategories.`);

    // 5. Upsert Services
    console.log('Upserting Starter Services...');
    for (const svc of services) {
      await prisma.service.upsert({
        where: { id: svc.id },
        create: {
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
        update: {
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
    console.log(`Successfully upserted ${services.length} services.`);

    // 6. Invalidate Redis Caches
    if (redis) {
      console.log('Invalidating Redis catalog caches...');
      try {
        await redis.del('catalog:home_v2', 'catalog:unified_v2');
        const keys = await redis.keys('catalog:*');
        if (keys.length > 0) {
          await redis.del(...keys);
          console.log(`Flushed ${keys.length} catalog keys from Redis.`);
        }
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
