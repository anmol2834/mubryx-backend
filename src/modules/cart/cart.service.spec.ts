import * as dotenv from 'dotenv';
dotenv.config();

import { Test, TestingModule } from '@nestjs/testing';
import { CartService } from './cart.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PricingService } from '../pricing/pricing.service';
import { ConfigService } from '@nestjs/config';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { AddCartItemDto } from './dto/add-cart-item.dto';

describe('CartService (Integration with PostgreSQL)', () => {
  let service: CartService;
  let prisma: PrismaService;

  // Test data IDs
  let testUserId: string;
  let activeServiceId: string;
  let inactiveServiceId: string;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CartService,
        PrismaService,
        PricingService,
        ConfigService,
      ],
    }).compile();

    service = module.get<CartService>(CartService);
    prisma = module.get<PrismaService>(PrismaService);
    console.log('PRISMA_URL_IN_TEST:', process.env.DATABASE_URL);

    // Clean DB before all tests to prevent collisions, but only for test data
    await prisma.cartItem.deleteMany({ where: { cart: { user: { email: '__test__@mubryx.dev' } } } });
    await prisma.cart.deleteMany({ where: { user: { email: '__test__@mubryx.dev' } } });
    await prisma.service.deleteMany({ where: { title: { startsWith: '__TEST__' } } });
    await prisma.category.deleteMany({ where: { slug: 'test-category' } });
    await prisma.user.deleteMany({ where: { email: '__test__@mubryx.dev' } });

    // 1. Create User
    const user = await prisma.user.create({
      data: {
        email: '__test__@mubryx.dev',
        phone: '9999999999',
        isPhoneVerified: true,
      },
    });
    testUserId = user.id;

    // 2. Create Category
    const category = await prisma.category.create({
      data: {
        name: '__TEST__Category',
        slug: 'test-category',
      },
    });

    // 3. Create Services
    const activeService = await prisma.service.create({
      data: {
        title: '__TEST__ Active AC Cleaning',
        description: 'Test service',
        price: 1000,
        categoryId: category.id,
        isActive: true,
      },
    });
    activeServiceId = activeService.id;

    const inactiveService = await prisma.service.create({
      data: {
        title: '__TEST__ Old AC Cleaning',
        description: 'Test service',
        price: 500,
        categoryId: category.id,
        isActive: false,
      },
    });
    inactiveServiceId = inactiveService.id;
  });

  afterEach(async () => {
    // Clear carts and items between tests to maintain isolation
    await prisma.cartItem.deleteMany({ where: { cart: { user: { email: '__test__@mubryx.dev' } } } });
    await prisma.cart.deleteMany({ where: { user: { email: '__test__@mubryx.dev' } } });
  });

  afterAll(async () => {
    // Final cleanup of test data
    await prisma.cartItem.deleteMany({ where: { cart: { user: { email: '__test__@mubryx.dev' } } } });
    await prisma.cart.deleteMany({ where: { user: { email: '__test__@mubryx.dev' } } });
    await prisma.service.deleteMany({ where: { title: { startsWith: '__TEST__' } } });
    await prisma.category.deleteMany({ where: { slug: 'test-category' } });
    await prisma.user.deleteMany({ where: { email: '__test__@mubryx.dev' } });
    
    await prisma.$disconnect();
  });

  describe('addItem', () => {
    it('should create exactly 1 row when adding to an empty cart', async () => {
      const dto: AddCartItemDto = {
        serviceId: activeServiceId,
        quantity: 1,
      };

      await service.addItem(testUserId, dto);

      const items = await prisma.cartItem.findMany();
      expect(items.length).toBe(1);
      expect(items[0].quantity).toBe(1);
    });

    it('should increment quantity (1 row) when same item is added twice', async () => {
      const dto: AddCartItemDto = {
        serviceId: activeServiceId,
        quantity: 1,
      };

      await service.addItem(testUserId, dto);
      await service.addItem(testUserId, dto);

      const items = await prisma.cartItem.findMany();
      expect(items.length).toBe(1);
      expect(items[0].quantity).toBe(2);
    });

    it('should create distinct rows for different options', async () => {
      await service.addItem(testUserId, {
        serviceId: activeServiceId,
        quantity: 1,
        options: [{ optionKey: 'package', optionValue: 'Premium' }],
      });

      await service.addItem(testUserId, {
        serviceId: activeServiceId,
        quantity: 1,
        options: [{ optionKey: 'package', optionValue: 'Basic' }],
      });

      const items = await prisma.cartItem.findMany({ orderBy: { createdAt: 'asc' } });
      expect(items.length).toBe(2);
      expect(items[0].quantity).toBe(1);
      expect(items[1].quantity).toBe(1);
    }, 15000);

    it('should safely handle heavy concurrent adds (Race Condition check)', async () => {
      const dto: AddCartItemDto = {
        serviceId: activeServiceId,
        quantity: 1,
      };

      // Initialize the cart first so the 5 concurrent requests don't spawn 5 separate active carts
      await service.getOrCreateActiveCart(testUserId);

      // Add item 5 times simultaneously
      await Promise.all([
        service.addItem(testUserId, dto),
        service.addItem(testUserId, dto),
        service.addItem(testUserId, dto),
        service.addItem(testUserId, dto),
        service.addItem(testUserId, dto),
      ]);

      const items = await prisma.cartItem.findMany();
      expect(items.length).toBe(1);
      expect(items[0].quantity).toBe(5);
    });

    it('should throw NotFoundException if service is inactive', async () => {
      const dto: AddCartItemDto = {
        serviceId: inactiveServiceId,
        quantity: 1,
      };

      await expect(service.addItem(testUserId, dto)).rejects.toThrow(NotFoundException);
    });
  });

  describe('Optimistic Locking & Concurrency', () => {
    it('should throw ConflictException if expectedVersion does not match current version', async () => {
      // Setup initial cart
      await service.addItem(testUserId, { serviceId: activeServiceId, quantity: 1 });
      const cart = await service.getCartSummary(testUserId);
      const currentVersion = cart.version;

      // Simulate Client A updating successfully (which bumps the version on the server)
      const itemId = cart.items[0].id;
      await service.updateItem(testUserId, itemId, { quantity: 2, expectedVersion: currentVersion });

      // Simulate Client B attempting to update with the old version
      await expect(
        service.updateItem(testUserId, itemId, { quantity: 5, expectedVersion: currentVersion })
      ).rejects.toThrow(ConflictException);
    }, 15000);
  });

  describe('Option Hash Stability', () => {
    it('should produce identical hashes regardless of option order', async () => {
      await service.addItem(testUserId, {
        serviceId: activeServiceId,
        quantity: 1,
        options: [
          { optionKey: 'package', optionValue: 'Premium' },
          { optionKey: 'time', optionValue: 'Morning' },
        ],
      });

      await service.addItem(testUserId, {
        serviceId: activeServiceId,
        quantity: 1,
        options: [
          { optionKey: 'time', optionValue: 'Morning' },
          { optionKey: 'package', optionValue: 'Premium' },
        ],
      });

      // Since the options are identical, quantity should be 2 and only 1 row should exist
      const items = await prisma.cartItem.findMany();
      expect(items.length).toBe(1);
      expect(items[0].quantity).toBe(2);
    });
  });

  describe('Transaction Rollback', () => {
    it('should rollback transaction and not increment cart version on db error', async () => {
      // First, establish a cart
      await service.addItem(testUserId, { serviceId: activeServiceId, quantity: 1 });
      const cartBefore = await prisma.cart.findFirst({ where: { userId: testUserId } });

      // Now, try to add an item with a non-existent service ID to trigger a Foreign Key constraint failure inside the transaction
      const fakeServiceId = '00000000-0000-0000-0000-000000000000'; // valid UUID, but doesn't exist
      
      await expect(
        service.addItem(testUserId, { serviceId: fakeServiceId, quantity: 1 })
      ).rejects.toThrow(); // Will throw PrismaClientKnownRequestError

      const cartAfter = await prisma.cart.findFirst({ where: { userId: testUserId } });
      
      // Version should not have been incremented because the transaction rolled back
      expect(cartAfter!.version).toBe(cartBefore!.version);
    });
  });
});
