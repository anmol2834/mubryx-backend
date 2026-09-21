import * as dotenv from 'dotenv';
dotenv.config();

import { PrismaClient } from '../../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import Redis from 'ioredis';
import * as fs from 'fs';
import * as path from 'path';
import { createId } from '@paralleldrive/cuid2';

interface ParsedServiceRecord {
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
}

function parseCSV(content: string): string[][] {
  const lines: string[][] = [];
  let currentLine: string[] = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    const nextChar = content[i + 1];

    if (char === '"') {
      if (inQuotes && nextChar === '"') {
        currentField += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      currentLine.push(currentField);
      currentField = '';
    } else if ((char === '\r' || char === '\n') && !inQuotes) {
      if (char === '\r' && nextChar === '\n') i++;
      currentLine.push(currentField);
      if (currentLine.some((f) => f.trim().length > 0)) {
        lines.push(currentLine);
      }
      currentLine = [];
      currentField = '';
    } else {
      currentField += char;
    }
  }
  if (currentField || currentLine.length > 0) {
    currentLine.push(currentField);
    if (currentLine.some((f) => f.trim().length > 0)) {
      lines.push(currentLine);
    }
  }
  return lines;
}

function normalize(str: string): string {
  return str
    .replace(/^Mubryx_/i, '')
    .replace(/_Services\.csv$/i, '')
    .replace(/_and_/gi, ' & ')
    .replace(/_/g, ' ')
    .toLowerCase()
    .trim();
}

export async function importCleaningServices() {
  console.log('=== Mubryx Enterprise Cleaning Services Ingestion ===');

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
      redis = new Redis(process.env.REDIS_URL, { lazyConnect: true });
      await redis.connect();
      console.log('✓ Connected to Redis.');
    } catch (err: any) {
      console.warn('! Could not connect to Redis (skipping cache invalidation):', err.message);
      redis = null;
    }
  }

  try {
    const rootCategory = await prisma.category.findUnique({
      where: { slug: 'cleaning-services' },
    });

    if (!rootCategory) {
      throw new Error('Root Category "cleaning-services" does not exist in DB.');
    }
    console.log(`✓ Verified Cleaning Category: ${rootCategory.name} (${rootCategory.id})`);

    const subCategories = await prisma.subCategory.findMany({
      where: { categoryId: rootCategory.id },
    });
    console.log(`✓ Loaded ${subCategories.length} subcategories from DB.`);

    const csvDir = 'C:/Users/anmol/Downloads/cleaning service data';
    if (!fs.existsSync(csvDir)) {
      throw new Error(`Directory not found: ${csvDir}`);
    }

    const files = fs.readdirSync(csvDir).filter((f) => f.endsWith('.csv'));
    console.log(`✓ Found ${files.length} CSV files in ${csvDir}`);

    const allServicesToInsert: ParsedServiceRecord[] = [];
    const targetedSubCategoryIds: string[] = [];

    for (const file of files) {
      const normFile = normalize(file);
      const match = subCategories.find((sc) => {
        const scNorm = sc.name.toLowerCase().trim();
        const scSlugNorm = sc.slug.replace(/-/g, ' ').toLowerCase().trim();
        return (
          scNorm === normFile ||
          scSlugNorm === normFile ||
          scNorm.replace('&', 'and') === normFile.replace('&', 'and') ||
          scNorm.replace(' & ', ' and ') === normFile.replace(' & ', ' and ')
        );
      });

      if (!match) {
        throw new Error(`Failed to match CSV file "${file}" with any subcategory in DB!`);
      }

      targetedSubCategoryIds.push(match.id);

      const filePath = path.join(csvDir, file);
      const rawContent = fs.readFileSync(filePath, 'utf-8');
      const rows = parseCSV(rawContent);

      if (rows.length < 2) {
        console.warn(`! File ${file} has no data rows.`);
        continue;
      }

      const header = rows[0].map((h) => h.replace(/^\ufeff/, '').trim());
      const dataRows = rows.slice(1);

      for (const r of dataRows) {
        const rowObj: Record<string, string> = {};
        header.forEach((colName, idx) => {
          rowObj[colName] = r[idx] ?? '';
        });

        const title = (rowObj.title || '').trim();
        if (!title) continue;

        const description = (rowObj.description || '').trim();
        const price = parseFloat(rowObj.price) || 0;
        const discountPrice =
          rowObj.discountPrice && rowObj.discountPrice.trim() !== ''
            ? parseFloat(rowObj.discountPrice)
            : null;
        const duration = (rowObj.duration || '45 mins').trim();

        let features: string[] = [];
        try {
          if (rowObj.features) {
            const parsed = JSON.parse(rowObj.features);
            if (Array.isArray(parsed)) features = parsed.map((s: any) => String(s).trim());
          }
        } catch {
          features = [];
        }

        const isActive = String(rowObj.isActive).toLowerCase() === 'true';
        const isPopular = String(rowObj.isPopular).toLowerCase() === 'true';

        allServicesToInsert.push({
          id: createId(),
          categoryId: rootCategory.id,
          subCategoryId: match.id,
          title,
          description,
          price,
          discountPrice,
          rating: 4.8,
          reviewCount: 0,
          duration,
          image: null,
          features,
          isActive,
          isPopular,
          tag: isPopular ? 'Popular' : null,
        });
      }

      console.log(`  - Matched "${file}" -> "${match.name}" (${dataRows.length} services)`);
    }

    console.log(`\nTotal parsed services to ingest: ${allServicesToInsert.length}`);

    // 1. Remove legacy placeholder starter services under the 19 targeted subcategories
    const deletedPlaceholders = await prisma.service.deleteMany({
      where: {
        categoryId: rootCategory.id,
        subCategoryId: { in: targetedSubCategoryIds },
      },
    });
    console.log(`✓ Cleaned up ${deletedPlaceholders.count} legacy starter placeholder services.`);

    // 2. Insert all 512 parsed services in chunks
    const CHUNK_SIZE = 50;
    let insertedTotal = 0;
    for (let i = 0; i < allServicesToInsert.length; i += CHUNK_SIZE) {
      const chunk = allServicesToInsert.slice(i, i + CHUNK_SIZE);
      await prisma.service.createMany({
        data: chunk,
      });
      insertedTotal += chunk.length;
      console.log(`  Inserted chunk: ${insertedTotal} / ${allServicesToInsert.length}`);
    }

    console.log(`✓ Successfully inserted ${insertedTotal} services into Service table!`);

    // 3. Update cleaning_catalog_seed.json
    const seedJsonPath = path.join(__dirname, '../data/cleaning_catalog_seed.json');
    if (fs.existsSync(seedJsonPath)) {
      const currentSeed = JSON.parse(fs.readFileSync(seedJsonPath, 'utf-8'));
      // Keep services for subcategories that were NOT in CSV
      const preservedServices = (currentSeed.services || []).filter(
        (s: any) => !targetedSubCategoryIds.includes(s.subCategoryId)
      );
      const updatedServices = [...preservedServices, ...allServicesToInsert];
      currentSeed.services = updatedServices;
      fs.writeFileSync(seedJsonPath, JSON.stringify(currentSeed, null, 2), 'utf-8');
      console.log(`✓ Updated ${seedJsonPath} with ${updatedServices.length} total services.`);
    }

    // 4. Invalidate Redis Caches
    if (redis) {
      console.log('Flushing Redis catalog caches...');
      try {
        const keys = await redis.keys('catalog:*');
        if (keys.length > 0) {
          await redis.del(...keys);
          console.log(`✓ Flushed ${keys.length} catalog keys from Redis.`);
        }
        await redis.del('service:stats:*');
      } catch (err: any) {
        console.warn('! Redis flush warning:', err.message);
      }
    }

    console.log('\n=== Ingestion Completed Successfully! ===');
  } catch (error) {
    console.error('Ingestion Error:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
    await pool.end();
    if (redis) {
      redis.disconnect();
    }
  }
}

if (require.main === module) {
  importCleaningServices();
}
