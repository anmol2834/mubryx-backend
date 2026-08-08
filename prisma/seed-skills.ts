import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL as string,
});
const prisma: any = new PrismaClient({ adapter });

const servicesData = [
  {
    title: 'AC Repair',
    description: 'Expert AC repair and maintenance',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h20"/><path d="M12 2v20"/><path d="M18 6l-6 6 6 6"/><path d="M6 6l6 6-6 6"/></svg>`
  },
  {
    title: 'Washing Machine',
    description: 'Washing machine repair and service',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="2" width="16" height="20" rx="2" ry="2"/><path d="M4 7h16"/><circle cx="12" cy="14" r="4"/></svg>`
  },
  {
    title: 'Refrigerator',
    description: 'Refrigerator repair and maintenance',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><path d="M5 10h14"/><path d="M9 10v4"/><path d="M9 2v4"/></svg>`
  },
  {
    title: 'Microwave',
    description: 'Microwave repair and fixing',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="12" rx="2" ry="2"/><path d="M15 6v12"/><path d="M18 10h.01"/><path d="M18 14h.01"/></svg>`
  },
  {
    title: 'Water Purifier',
    description: 'Water purifier service and installation',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>`
  },
  {
    title: 'Geyser Repair',
    description: 'Water heater and geyser repair',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 2h10v20H7z"/><path d="M12 2v20"/><path d="M7 10h10"/><path d="M7 14h10"/></svg>`
  },
  {
    title: 'Electrician',
    description: 'Electrical repairs and wiring',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>`
  },
  {
    title: 'Plumbing',
    description: 'Plumbing services and pipe repair',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>`
  },
  {
    title: 'TV Repair',
    description: 'Television and display repair',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="15" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg>`
  },
  {
    title: 'Water Dispenser',
    description: 'Water dispenser maintenance',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="2" ry="2"/><path d="M6 10h12"/><path d="M12 10v4"/><circle cx="12" cy="16" r="1"/></svg>`
  },
  {
    title: 'Air Cooler',
    description: 'Air cooler repair and service',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><path d="M12 8v8"/><path d="M8 12h8"/><circle cx="12" cy="12" r="2"/></svg>`
  }
];

async function main() {
  console.log('Seeding skills as services...');
  
  // Find or create a default category
  const category = await prisma.category.upsert({
    where: { slug: 'general-skills' },
    update: {},
    create: {
      name: 'General Skills',
      slug: 'general-skills',
      description: 'General technician skills',
    }
  });

  // Clear existing services to replace with these 11 (only if they are old test data)
  // We will just clear them all for now to strictly match the requirement
  await prisma.service.deleteMany({});
  
  for (const item of servicesData) {
    await prisma.service.create({
      data: {
        categoryId: category.id,
        title: item.title,
        description: item.description,
        price: 499, // default
        icon: item.icon,
      }
    });
  }

  console.log('Successfully seeded 11 services.');
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
