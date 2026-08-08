import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { CartModule } from '../src/modules/cart/cart.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { PricingService } from '../src/modules/pricing/pricing.service';
import { ConfigService } from '@nestjs/config';

import { JwtAuthGuard } from '../src/modules/auth/guards/jwt-auth.guard';

describe('CartController (e2e)', () => {
  let app: INestApplication;
  let prismaService: any;

  beforeEach(async () => {
    prismaService = {
      cart: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
      cartItem: { upsert: jest.fn(), update: jest.fn(), delete: jest.fn() },
      service: { findFirst: jest.fn() },
      $transaction: jest.fn((cb) => cb(prismaService)),
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [CartModule],
    })
      .overrideProvider(PrismaService)
      .useValue(prismaService)
      .overrideProvider(PricingService)
      .useValue({ calculateCartSummary: jest.fn().mockReturnValue({}) })
      .overrideProvider(ConfigService)
      .useValue({ get: jest.fn() })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleFixture.createNestApplication();
    
    // Bind ValidationPipe like main.ts does
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('/cart/items (POST) - should throw 400 if options array has invalid objects', async () => {
    const invalidPayload = {
      serviceId: 'service_1',
      quantity: 1,
      options: [
        {
          optionKey: 'a'.repeat(200), // Exceeds MaxLength(100)
          optionValue: 'b',
        }
      ]
    };

    const response = await request(app.getHttpServer())
      .post('/cart/items')
      .send(invalidPayload);

    expect(response.status).toBe(400);
    expect(response.body.message).toEqual(
      expect.arrayContaining([
        expect.stringContaining('optionKey must be shorter than or equal to 100 characters')
      ])
    );
  });

  it('/cart/items (POST) - should throw 400 if quantity is negative', async () => {
    const invalidPayload = {
      serviceId: 'service_1',
      quantity: -5,
    };

    const response = await request(app.getHttpServer())
      .post('/cart/items')
      .send(invalidPayload);

    expect(response.status).toBe(400);
    expect(response.body.message).toEqual(
      expect.arrayContaining([
        expect.stringContaining('quantity must not be less than 1')
      ])
    );
  });
});
