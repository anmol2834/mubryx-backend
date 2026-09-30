import { PrismaClient } from '../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import * as dotenv from 'dotenv';
dotenv.config();

let connectionString = process.env.DATABASE_URL;
if (connectionString && connectionString.includes('sslmode=require')) {
  connectionString = connectionString.replace('sslmode=require', 'sslmode=verify-full');
}
const pool = new Pool({ connectionString, ssl: { rejectUnauthorized: false } });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function main() {
  const services = await prisma.service.findMany({
    where: { isActive: true, title: { contains: 'AC', mode: 'insensitive' } },
    take: 10
  });
  console.log('Available Services:');
  for (const s of services) {
    console.log(`- ID: ${s.id}, Title: "${s.title}", Price: ₹${s.price}`);
  }
}

main().finally(() => pool.end());
