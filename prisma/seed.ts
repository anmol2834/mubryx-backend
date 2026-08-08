import 'dotenv/config';
import { PrismaClient, CategoryPlacement } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL as string,
});
const prisma: any = new PrismaClient({ adapter });

async function main() {
  console.log('Seeding Mubryx Database with UI-driven data...');

  // --- QUICK SERVICES ---
  const quickServicesData = [
    { id: '11111111-1111-4000-8000-000000000001', slug: 'ac-repair', name: 'AC Service', icon: 'ac', iconBg: '#EEF6FF', iconColor: '#1565C0', displayOrder: 1 },
    { id: '11111111-1111-4000-8000-000000000002', slug: 'washing-machine', name: 'Washing Machine', icon: 'washing', iconBg: '#F0FAF0', iconColor: '#2E7D32', displayOrder: 2 },
    { id: '11111111-1111-4000-8000-000000000003', slug: 'refrigerator', name: 'Refrigerator', icon: 'fridge', iconBg: '#EDFAFA', iconColor: '#00838F', displayOrder: 3 },
    { id: '11111111-1111-4000-8000-000000000004', slug: 'microwave', name: 'Microwave', icon: 'microwave', iconBg: '#FFF7EE', iconColor: '#E65100', displayOrder: 4 },
    { id: '11111111-1111-4000-8000-000000000005', slug: 'water-purifier', name: 'Water Purifier', icon: 'water', iconBg: '#F0F1FB', iconColor: '#3949AB', displayOrder: 5 },
    { id: '11111111-1111-4000-8000-000000000006', slug: 'television', name: 'Television', icon: 'tv', iconBg: '#FEF0F5', iconColor: '#C2185B', displayOrder: 6 },
    { id: '11111111-1111-4000-8000-000000000007', slug: 'electrical', name: 'Electrician', icon: 'zap', iconBg: '#FEFDE8', iconColor: '#F9A825', displayOrder: 7 },
    { id: '11111111-1111-4000-8000-000000000008', slug: 'plumbing', name: 'Plumbing', icon: 'wrench', iconBg: '#F8F0FC', iconColor: '#7B1FA2', displayOrder: 8 },
    { id: '11111111-1111-4000-8000-000000000009', slug: 'water-dispenser', name: 'Water Dispenser', icon: 'dispenser', iconBg: '#EDFAF7', iconColor: '#00695C', displayOrder: 9 },
    { id: '11111111-1111-4000-8000-000000000010', slug: 'air-cooler', name: 'Air Cooler', icon: 'fan', iconBg: '#EDF7FF', iconColor: '#0277BD', displayOrder: 10 },
  ];

  const quickCategories: Record<string, any> = {};
  for (const qs of quickServicesData) {
    quickCategories[qs.slug] = await prisma.category.upsert({
      where: { slug: qs.slug },
      update: {
        placement: CategoryPlacement.QUICK_SERVICE,
        icon: qs.icon,
        iconBg: qs.iconBg,
        iconColor: qs.iconColor,
        displayOrder: qs.displayOrder,
      },
      create: {
        id: qs.id,
        name: qs.name,
        slug: qs.slug,
        icon: qs.icon,
        iconBg: qs.iconBg,
        iconColor: qs.iconColor,
        displayOrder: qs.displayOrder,
        placement: CategoryPlacement.QUICK_SERVICE,
      }
    });
  }

  // --- APPLIANCES ---
  const appliancesData = [
    { slug: 'ac-repair', name: 'AC Repair', color: '#E3F2FD', image: 'ac-service.webp', displayOrder: 1 },
    { slug: 'refrigerator', name: 'Refrigerator', color: '#E0F7FA', image: 'fridge-service.webp', displayOrder: 2 },
    { slug: 'washing-machine', name: 'Washing Machine', color: '#E8F5E9', image: 'washing-machine-service.webp', displayOrder: 3 },
    { slug: 'microwave', name: 'Microwave', color: '#FFF3E0', image: 'microwave-service.webp', displayOrder: 4 },
    { slug: 'water-purifier', name: 'Water Purifier', color: '#E8EAF6', image: 'water-purifier-service.webp', displayOrder: 5 },
    { slug: 'television', name: 'Television', color: '#FCE4EC', image: 'tv-service.webp', displayOrder: 6 },
  ];

  for (const app of appliancesData) {
    await prisma.category.upsert({
      where: { slug: app.slug },
      update: {
        bgColor: app.color,
        image: app.image,
      },
      create: {
        name: app.name,
        slug: app.slug,
        bgColor: app.color,
        image: app.image,
        placement: CategoryPlacement.APPLIANCE,
        displayOrder: app.displayOrder,
      }
    });
  }

  // --- POPULAR PROBLEMS (SERVICES) ---
  const popularProblemsData = [
    {
      id: '33333333-3333-4000-8000-000000000001',
      categoryId: quickCategories['ac-repair'].id,
      title: 'AC Not Cooling',
      description: 'Gas refill, filter clean & full checkup',
      price: 499,
      discountPrice: 499, // keeping it same for simplicity
      rating: 4.9,
      reviewCount: 1250,
      isPopular: true,
      tag: 'Most Booked',
      tagColor: '#1565C0',
      tagBg: '#E3F2FD',
      iconColor: '#1565C0',
      iconBg: '#EEF6FF',
      svgType: 'thermometer',
    },
    {
      id: '33333333-3333-4000-8000-000000000002',
      categoryId: quickCategories['washing-machine'].id,
      title: 'Washing Machine Leak',
      description: 'Seal replacement & drum inspection',
      price: 399,
      discountPrice: 399,
      rating: 4.8,
      reviewCount: 890,
      isPopular: true,
      tag: 'Quick Fix',
      tagColor: '#00695C',
      tagBg: '#E0F2F1',
      iconColor: '#00695C',
      iconBg: '#EDFAF7',
      svgType: 'droplets',
    },
    {
      id: '33333333-3333-4000-8000-000000000003',
      categoryId: quickCategories['refrigerator'].id,
      title: 'Fridge Not Cooling',
      description: 'Compressor check & gas recharge',
      price: 549,
      discountPrice: 549,
      rating: 4.9,
      reviewCount: 1040,
      isPopular: true,
      tag: 'Expert Care',
      tagColor: '#6A1B9A',
      tagBg: '#F3E5F5',
      iconColor: '#6A1B9A',
      iconBg: '#F8F0FC',
      svgType: 'snowflake',
    },
    {
      id: '33333333-3333-4000-8000-000000000004',
      categoryId: quickCategories['microwave'].id,
      title: 'Microwave Not Heating',
      description: 'Magnetron & capacitor inspection',
      price: 299,
      discountPrice: 299,
      rating: 4.7,
      reviewCount: 450,
      isPopular: true,
      tag: 'Same Day',
      tagColor: '#E65100',
      tagBg: '#FFF3E0',
      iconColor: '#E65100',
      iconBg: '#FFF7EE',
      svgType: 'flame',
    },
  ];

  for (const prob of popularProblemsData) {
    const existing = await prisma.service.findFirst({
      where: { id: prob.id }
    });

    if (existing) {
      await prisma.service.update({
        where: { id: existing.id },
        data: prob,
      });
    } else {
      await prisma.service.create({
        data: prob,
      });
    }
  }

  // Create Coupons
  await prisma.coupon.upsert({
    where: { code: 'MUBRYX50' },
    update: {},
    create: {
      code: 'MUBRYX50',
      description: 'Get 50% discount on your service booking up to ₹150',
      discountPercent: 50,
      maxDiscount: 150,
      minAmount: 299,
      isActive: true,
    },
  });

  await prisma.coupon.upsert({
    where: { code: 'WELCOME100' },
    update: {},
    create: {
      code: 'WELCOME100',
      description: 'Flat ₹100 OFF on your first booking above ₹399',
      flatDiscount: 100,
      minAmount: 399,
      isActive: true,
    },
  });

  console.log('Database seeded successfully!');
}

main()
  .catch((e) => {
    console.error('Error seeding database:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
