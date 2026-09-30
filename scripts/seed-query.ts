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
  ssl: { rejectUnauthorized: false },
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

async function main() {
  const categories = await prisma.category.findMany({ take: 5 });
  console.log('Categories:', categories.map(c => ({ id: c.id, name: c.name, slug: c.slug })));

  const services = await prisma.service.findMany({ take: 5 });
  console.log('Services:', services.map(s => ({ id: s.id, title: s.title, price: s.price })));

  const brands = await prisma.brand.findMany({ take: 5 });
  console.log('Brands:', brands.map(b => ({ id: b.id, name: b.name })));

  const customers = await prisma.user.findMany({
    where: { role: 'CUSTOMER' },
    take: 5
  });
  console.log('Customers:', customers.map(u => ({ id: u.id, phone: u.phone, name: u.name })));
}

main()
  .catch(console.error)
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
