require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');

async function main() {
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter });

  const result = await prisma.$queryRawUnsafe(`
    SELECT
        id,
        title,
        "isActive"
    FROM "Service"
    WHERE id = 'f87fd813-d00e-4010-8819-13d9df32ae16';
  `);
  console.log(result);
}

main()
  .catch(e => console.error(e))
  .finally(() => process.exit(0));
