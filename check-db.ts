import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL as string,
});
const prisma: any = new PrismaClient({ adapter });

async function run() {
  const categories = await prisma.category.findMany();
  console.log('Category placements:', categories.map((c: any) => ({ name: c.name, placement: c.placement })));
  
  const services = await prisma.service.findMany({ select: { title: true, isPopular: true } });
  console.log('Service isPopular:', services);
}

run().finally(() => prisma.$disconnect());
