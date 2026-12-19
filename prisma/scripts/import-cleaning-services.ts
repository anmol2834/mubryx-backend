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

    const isDryRun = process.argv.includes('--dry-run');
    const forceReplace = process.argv.includes('--force-replace');
    const allowOverwrite = process.argv.includes('--overwrite');

    console.log(`\nTotal parsed services: ${allServicesToInsert.length}`);
    console.log(
      `Mode: ${isDryRun ? 'DRY RUN (no DB writes)' : forceReplace ? 'FORCE REPLACE' : allowOverwrite ? 'OVERWRITE MATCHED' : 'SAFE ADDITIVE (preserves admin edits)'}`,
    );

    if (forceReplace && !isDryRun) {
      const deletedPlaceholders = await prisma.service.deleteMany({
        where: {
          categoryId: rootCategory.id,
          subCategoryId: { in: targetedSubCategoryIds },
        },
      });
      console.log(`✓ Removed ${deletedPlaceholders.count} services (--force-replace).`);
    }

    let created = 0;
    let updated = 0;
    let preserved = 0;
    for (const row of allServicesToInsert) {
      const existing = forceReplace
        ? null
        : await prisma.service.findFirst({
            where: {
              categoryId: rootCategory.id,
              subCategoryId: row.subCategoryId,
              title: { equals: row.title, mode: 'insensitive' },
            },
          });

      if (!existing) {
        created++;
        if (!isDryRun) {
          await prisma.service.create({ data: row });
        }
      } else if (allowOverwrite) {
        updated++;
        if (!isDryRun) {
          await prisma.service.update({
            where: { id: existing.id },
            data: {
              description: row.description,
              price: row.price,
              discountPrice: row.discountPrice,
              duration: row.duration,
              features: row.features,
              isActive: row.isActive,
              isPopular: row.isPopular,
              tag: row.tag,
              version: { increment: 1 },
            },
          });
        }
      } else {
        preserved++;
      }
    }

    console.log(`Summary: create=${created}, update=${updated}, preserved=${preserved}`);

    // 4. Bump catalog revision when mutations occurred
    if (redis && !isDryRun && created + updated > 0) {
      console.log('Bumping catalog revision...');
      try {
        await redis.incr('catalog:rev');
        await redis.del('catalog:home_v3', 'catalog:home_v4', 'catalog:unified_v3', 'catalog:unified_v4');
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
