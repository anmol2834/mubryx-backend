import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

require('dotenv').config();

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

async function main() {
  const services = await prisma.service.findMany({
    select: { title: true, features: true, price: true },
    take: 3
  });
  console.log(JSON.stringify(services, null, 2));
}

main().finally(() => prisma.$disconnect());
