import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL as string,
});
const prisma: any = new PrismaClient({ adapter });

async function main() {
  console.log('Seeding Mubryx Database...');

  // Create Categories
  const acCategory = await prisma.category.upsert({
    where: { slug: 'ac-repair' },
    update: {},
    create: {
      name: 'AC Repair & Service',
      slug: 'ac-repair',
      icon: 'wind',
      image: 'https://images.unsplash.com/photo-1621905251189-08b45d6a269e?auto=format&fit=crop&w=600&q=80',
      description: 'Expert AC repair, servicing, and installation by verified technicians.',
    },
  });

  const plumbingCategory = await prisma.category.upsert({
    where: { slug: 'plumbing' },
    update: {},
    create: {
      name: 'Plumbing Services',
      slug: 'plumbing',
      icon: 'droplet',
      image: 'https://images.unsplash.com/photo-1585704032915-c3400ca199e7?auto=format&fit=crop&w=600&q=80',
      description: 'Quick resolution for tap leaks, pipe repairs, and drain blockages.',
    },
  });

  const electricalCategory = await prisma.category.upsert({
    where: { slug: 'electrical' },
    update: {},
    create: {
      name: 'Electrical Repairs',
      slug: 'electrical',
      icon: 'zap',
      image: 'https://images.unsplash.com/photo-1621905252507-b35492cc74b4?auto=format&fit=crop&w=600&q=80',
      description: 'Wiring, switch replacements, fan installation, and safety checks.',
    },
  });

  const cleaningCategory = await prisma.category.upsert({
    where: { slug: 'home-cleaning' },
    update: {},
    create: {
      name: 'Home Cleaning',
      slug: 'home-cleaning',
      icon: 'sparkles',
      image: 'https://images.unsplash.com/photo-1581578731548-c64695cc6952?auto=format&fit=crop&w=600&q=80',
      description: 'Deep home cleaning, sofa sanitization, and bathroom scrubbing.',
    },
  });

  // Create Services
  await prisma.service.createMany({
    data: [
      {
        categoryId: acCategory.id,
        title: 'Split AC Deep Foam Jet Service',
        description: 'Comprehensive foam jet cleaning of indoor and outdoor unit coils for enhanced cooling efficiency.',
        price: 599,
        discountPrice: 499,
        rating: 4.9,
        reviewCount: 1240,
        duration: '45 mins',
        image: 'https://images.unsplash.com/photo-1621905251189-08b45d6a269e?auto=format&fit=crop&w=600&q=80',
        features: ['Intense pressure foam wash', 'Filter & drain tray cleaning', 'Gas level check included'],
      },
      {
        categoryId: acCategory.id,
        title: 'AC Gas Refill / Top Up',
        description: 'Complete leak check and R32 / R410 refrigerant gas charging with 30 days cooling warranty.',
        price: 2499,
        discountPrice: 2199,
        rating: 4.8,
        reviewCount: 850,
        duration: '60 mins',
        image: 'https://images.unsplash.com/photo-1621905251189-08b45d6a269e?auto=format&fit=crop&w=600&q=80',
        features: ['Leak identification & soldering', 'Precision vacuuming', '30-day warranty'],
      },
      {
        categoryId: plumbingCategory.id,
        title: 'Tap & Mixer Fitting / Repair',
        description: 'Fix dripping taps, replace washer cartridges, or install brand new bath fittings cleanly.',
        price: 249,
        discountPrice: 199,
        rating: 4.7,
        reviewCount: 620,
        duration: '30 mins',
        image: 'https://images.unsplash.com/photo-1585704032915-c3400ca199e7?auto=format&fit=crop&w=600&q=80',
        features: ['Spare parts replacement', 'No mess guarantee', 'Water flow testing'],
      },
      {
        categoryId: electricalCategory.id,
        title: 'Ceiling Fan Installation & Repair',
        description: 'Assembly, heavy bracket hook mounting, wiring connection, and speed regulator repair.',
        price: 299,
        discountPrice: 249,
        rating: 4.85,
        reviewCount: 940,
        duration: '40 mins',
        image: 'https://images.unsplash.com/photo-1621905252507-b35492cc74b4?auto=format&fit=crop&w=600&q=80',
        features: ['Secure hook installation', 'Capacitor testing', 'Regulator verification'],
      },
      {
        categoryId: cleaningCategory.id,
        title: 'Full House Deep Cleaning (2 BHK)',
        description: 'Thorough mechanized scrubbing, cobweb removal, window glass polishing, and floor sanitization.',
        price: 3499,
        discountPrice: 2999,
        rating: 4.9,
        reviewCount: 2100,
        duration: '4 hours',
        image: 'https://images.unsplash.com/photo-1581578731548-c64695cc6952?auto=format&fit=crop&w=600&q=80',
        features: ['Single-disc floor scrubbing', 'Bathroom & kitchen degreasing', 'Eco-friendly chemicals'],
      },
    ],
    skipDuplicates: true,
  });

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
