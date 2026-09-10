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
  ssl:
    process.env.NODE_ENV === 'production' ||
    connectionString?.includes('neon.tech')
      ? { rejectUnauthorized: false }
      : undefined,
});

const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

async function main() {
  const adminPhones = process.env.ADMIN_PHONES
    ? process.env.ADMIN_PHONES.split(',').map((p) => p.trim())
    : ['8080827726', '8264983605'];

  console.log(`[SeedAdmin] Seeding admin accounts for: ${adminPhones.join(', ')}`);

  for (const phone of adminPhones) {
    const user = await prisma.user.upsert({
      where: { phone },
      update: {
        role: 'ADMIN',
        isActive: true,
      },
      create: {
        phone,
        role: 'ADMIN',
        isActive: true,
        name: 'System Administrator',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });

    console.log(`[SeedAdmin] Verified admin user: ${user.phone} (ID: ${user.id}, Role: ${user.role})`);
  }
}

main()
  .catch((err) => {
    console.error('[SeedAdmin] Error seeding admin users:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
