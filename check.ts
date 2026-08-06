import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
async function main() {
  const dups = await prisma.$queryRaw`SELECT "cartId", "serviceId", "optionHash", COUNT(*) FROM "CartItem" GROUP BY "cartId", "serviceId", "optionHash" HAVING COUNT(*) > 1`;
  console.log('DUPLICATES:', dups);
}
main().catch(console.error).finally(() => prisma.$disconnect());
