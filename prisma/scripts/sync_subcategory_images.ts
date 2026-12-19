import * as dotenv from 'dotenv';
dotenv.config();

import { PrismaClient } from '../../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import Redis from 'ioredis';

// Exact 1:1 mapping of subcategories to the image assets added in public/images/cleaning and assets/images/cleaning
const SUBCATEGORY_IMAGE_MAPPING: Record<
  string,
  { image: string; imageSlug: string; imageFile: string }
> = {
  'full-home-cleaning': {
    image: '/images/cleaning/full-home-cleaning.webp',
    imageSlug: 'full-home-cleaning',
    imageFile: 'full-home-cleaning.webp',
  },
  'sofa-cleaning': {
    image: '/images/cleaning/sofa-cleaning.webp',
    imageSlug: 'sofa-cleaning',
    imageFile: 'sofa-cleaning.webp',
  },
  'bathroom-cleaning': {
    image: '/images/cleaning/bathroom-cleaning.webp',
    imageSlug: 'bathroom-cleaning',
    imageFile: 'bathroom-cleaning.webp',
  },
  'kitchen-cleaning': {
    image: '/images/cleaning/kitchen-cleaning.webp',
    imageSlug: 'kitchen-cleaning',
    imageFile: 'kitchen-cleaning.webp',
  },
  'bedroom-cleaning': {
    image: '/images/cleaning/bedroom-cleaning.webp',
    imageSlug: 'bedroom-cleaning',
    imageFile: 'bedroom-cleaning.webp',
  },
  'living-room-cleaning': {
    image: '/images/cleaning/living-room-cleaning.webp',
    imageSlug: 'living-room-cleaning',
    imageFile: 'living-room-cleaning.webp',
  },

  'window-glass-cleaning': {
    image: '/images/cleaning/window-cleaning.webp',
    imageSlug: 'window-cleaning',
    imageFile: 'window-cleaning.webp',
  },
  'curtain-cleaning': {
    image: '/images/cleaning/curtain-cleaning.webp',
    imageSlug: 'curtain-cleaning',
    imageFile: 'curtain-cleaning.webp',
  },
  'furniture-cleaning': {
    image: '/images/cleaning/furniture-cleaning.webp',
    imageSlug: 'furniture-cleaning',
    imageFile: 'furniture-cleaning.webp',
  },
  'floor-tile-cleaning': {
    image: '/images/cleaning/floor-cleaning.webp',
    imageSlug: 'floor-cleaning',
    imageFile: 'floor-cleaning.webp',
  },
  'balcony-outdoor-cleaning': {
    image: '/images/cleaning/balcony-outdoor-cleaning.webp',
    imageSlug: 'balcony-outdoor-cleaning',
    imageFile: 'balcony-outdoor-cleaning.webp',
  },
  'water-tank-cleaning': {
    image: '/images/cleaning/watertank-cleaning.webp',
    imageSlug: 'watertank-cleaning',
    imageFile: 'watertank-cleaning.webp',
  },
  'commercial-cleaning': {
    image: '/images/cleaning/commercial-cleaning.webp',
    imageSlug: 'commercial-cleaning',
    imageFile: 'commercial-cleaning.webp',
  },
  'office-cleaning': {
    image: '/images/cleaning/office-cleaning.webp',
    imageSlug: 'office-cleaning',
    imageFile: 'office-cleaning.webp',
  },
  'retail-showroom-cleaning': {
    image: '/images/cleaning/showroom-cleaning.webp',
    imageSlug: 'showroom-cleaning',
    imageFile: 'showroom-cleaning.webp',
  },
  'restaurant-cafe-cleaning': {
    image: '/images/cleaning/restaurant-cleaning.webp',
    imageSlug: 'restaurant-cleaning',
    imageFile: 'restaurant-cleaning.webp',
  },
  'industrial-warehouse-cleaning': {
    image: '/images/cleaning/warehouse-cleaning.webp',
    imageSlug: 'warehouse-cleaning',
    imageFile: 'warehouse-cleaning.webp',
  },
  'event-venue-cleaning': {
    image: '/images/cleaning/event-cleaning.webp',
    imageSlug: 'event-cleaning',
    imageFile: 'event-cleaning.webp',
  },
};

async function syncSubcategoryImages() {
  console.log('=== Starting Enterprise Subcategory Images & Slugs Sync ===');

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
      console.log('✓ Connected to Redis for cache invalidation.');
    } catch (err: any) {
      console.warn('! Could not connect to Redis (skipping cache invalidation):', err.message);
      redis = null;
    }
  }

  try {
    const cleaningCategory = await prisma.category.findUnique({
      where: { slug: 'cleaning-services' },
    });

    if (!cleaningCategory) {
      throw new Error('Category "cleaning-services" not found in database.');
    }
    console.log(`✓ Cleaning category verified: ${cleaningCategory.name} (${cleaningCategory.id})`);

    const subCategories = await prisma.subCategory.findMany({
      where: { categoryId: cleaningCategory.id },
    });
    console.log(`✓ Found ${subCategories.length} subcategories under Cleaning Services.`);

    const isDryRun = process.argv.includes('--dry-run');
    const allowOverwrite = process.argv.includes('--overwrite');
    console.log(
      `Mode: ${isDryRun ? 'DRY RUN' : allowOverwrite ? 'OVERWRITE' : 'SAFE (only fills missing images; preserves admin uploads)'}`,
    );

    let updatedCount = 0;
    let skippedCount = 0;
    for (const sc of subCategories) {
      const mapping = SUBCATEGORY_IMAGE_MAPPING[sc.slug];
      if (!mapping) {
        console.warn(`! No image mapping found for slug: ${sc.slug}`);
        continue;
      }

      if (!allowOverwrite && (sc.imageKey || (sc.image && sc.image.trim().length > 0))) {
        skippedCount++;
        continue;
      }

      const existingMeta = (sc.metadata as Record<string, any>) || {};
      const updatedMeta = {
        ...existingMeta,
        imageSlug: mapping.imageSlug,
        imageFile: mapping.imageFile,
      };

      if (!isDryRun) {
        await prisma.subCategory.update({
          where: { id: sc.id },
          data: {
            image: mapping.image,
            metadata: updatedMeta,
            version: { increment: 1 },
          },
        });
      }

      console.log(`✓ [${sc.slug}] -> Image: ${mapping.image} | ImageSlug: ${mapping.imageSlug}`);
      updatedCount++;
    }

    console.log(`✓ Summary: updated=${updatedCount}, preserved=${skippedCount}`);

    // Bump catalog revision
    if (redis && !isDryRun && updatedCount > 0) {
      console.log('Bumping catalog revision in Redis...');
      try {
        await redis.incr('catalog:rev');
        await redis.del('catalog:home_v3', 'catalog:home_v4', 'catalog:unified_v3', 'catalog:unified_v4');
      } catch (err: any) {
        console.warn('! Redis key flush error:', err.message);
      }
    }

    console.log('=== Subcategory Images & Slugs Sync Complete! ===');
  } catch (err) {
    console.error('Sync Error:', err);
    throw err;
  } finally {
    await prisma.$disconnect();
    await pool.end();
    if (redis) {
      redis.disconnect();
    }
  }
}

syncSubcategoryImages().catch((err) => {
  console.error(err);
  process.exit(1);
});
