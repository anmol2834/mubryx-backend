import dns from 'dns';

// Ensure resilient DNS resolution across all cellular/hotspot networks for cloud services (Neon DB, FCM, Wasabi)
try {
  const originalLookup = dns.lookup;
  const resolver = new dns.promises.Resolver();
  resolver.setServers(['8.8.8.8', '1.1.1.1', '8.8.4.4']);

  dns.lookup = function (hostname: any, options: any, callback: any) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    if (
      hostname &&
      hostname !== 'localhost' &&
      hostname !== '127.0.0.1' &&
      !/^10\./.test(hostname) &&
      !/^192\.168\./.test(hostname)
    ) {
      resolver
        .resolve4(hostname)
        .then((addresses) => {
          if (addresses && addresses.length > 0) {
            if (options && options.all) {
              return callback(
                null,
                addresses.map((a) => ({ address: a, family: 4 })),
              );
            }
            return callback(null, addresses[0], 4);
          }
          return originalLookup(hostname, options, callback);
        })
        .catch(() => originalLookup(hostname, options, callback));
    } else {
      originalLookup(hostname, options, callback);
    }
  } as any;
} catch {
  // Graceful fallback
}

import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { ValidationPipe } from '@nestjs/common';
import helmet from '@fastify/helmet';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { join } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { ConfigService } from '@nestjs/config';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ReviewAccountService } from './modules/auth/services/review-account.service';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from './prisma/prisma.service';
import { RedisService } from './infrastructure/redis/redis.service';
import {
  createUploadsAccessHook,
  privateUploadsCacheHook,
} from './common/security/uploads-access.hook';

async function bootstrap() {
  const fastifyAdapter = new FastifyAdapter({
    logger: false,
    requestIdHeader: 'x-request-id',
    genReqId: (req: any) => {
      return (
        (req.headers['x-request-id'] as string) ||
        `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`
      );
    },
    keepAliveTimeout: 65000,
    rewriteUrl: (req: any) => {
      if (req.url && req.url.includes('//')) {
        return req.url.replace(/\/{2,}/g, '/');
      }
      return req.url;
    },
  });

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    fastifyAdapter,
    { bufferLogs: true },
  );

  const configService = app.get(ConfigService);
  const logger = app.get(Logger);
  app.useLogger(logger);

  // Private uploads (KYC documents, invoices) — must be registered BEFORE the
  // static file plugins below so the hook is inherited by all of them.
  const fastifyInstance = app.getHttpAdapter().getInstance();
  fastifyInstance.addHook(
    'onRequest',
    createUploadsAccessHook({
      jwtService: app.get(JwtService, { strict: false }),
      jwtSecret: configService.get<string>('jwt.accessSecret') as string,
      prisma: app.get(PrismaService, { strict: false }),
      redis: app.get(RedisService, { strict: false }),
      logger: { warn: (msg: string) => logger.warn(msg) },
    }),
  );
  fastifyInstance.addHook('onSend', privateUploadsCacheHook);

  process.on('uncaughtException', (err: any) => {
    if (err?.code === 'ECONNRESET' || err?.message?.includes('ECONNRESET')) {
      logger.warn(`Network socket reset (ECONNRESET) intercepted gracefully: ${err.message}`);
      return;
    }
    logger.error('Uncaught Exception:', err);
  });

  process.on('unhandledRejection', (reason: any) => {
    if (reason?.code === 'ECONNRESET' || reason?.message?.includes('ECONNRESET')) {
      logger.warn(`Network socket rejection (ECONNRESET) intercepted gracefully: ${reason.message}`);
      return;
    }
    logger.error('Unhandled Rejection:', reason);
  });

  await app.register(helmet as any, {
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  });

  // Register static file serving for public folder
  const publicDir = join(process.cwd(), 'public');
  await app.register(fastifyStatic as any, {
    root: publicDir,
    prefix: '/public/', // Serves as /public/...
    maxAge: '30d',
  });

  await app.register(fastifyStatic as any, {
    root: publicDir,
    prefix: '/api/v1/public/',
    decorateReply: false,
    maxAge: '30d',
  });

  // Register static serving for uploads at /uploads/ and /api/v1/uploads/
  const uploadsDir = join(process.cwd(), 'public', 'uploads');
  if (!existsSync(uploadsDir)) {
    mkdirSync(uploadsDir, { recursive: true });
  }
  await app.register(fastifyStatic as any, {
    root: uploadsDir,
    prefix: '/uploads/',
    decorateReply: false,
    maxAge: '30d',
  });

  await app.register(fastifyStatic as any, {
    root: uploadsDir,
    prefix: '/api/v1/uploads/',
    decorateReply: false,
    maxAge: '30d',
  });

  // Register static serving for images at /images/, /api/images/, and /api/v1/images/
  await app.register(fastifyStatic as any, {
    root: join(__dirname, '..', 'public', 'images'),
    prefix: '/images/',
    decorateReply: false,
    maxAge: '30d',
    immutable: true,
  });

  await app.register(fastifyStatic as any, {
    root: join(__dirname, '..', 'public', 'images'),
    prefix: '/api/images/',
    decorateReply: false,
    maxAge: '30d',
    immutable: true,
  });

  await app.register(fastifyStatic as any, {
    root: join(__dirname, '..', 'public', 'images'),
    prefix: '/api/v1/images/',
    decorateReply: false,
    maxAge: '30d',
    immutable: true,
  });

  await app.register(fastifyMultipart as any, {
    limits: {
      fileSize: 25 * 1024 * 1024, // 25MB limit for high-res camera captures & PDF bills
    },
  });

  const rawCorsOrigins =
    configService.get<string>('CORS_ORIGINS') ||
    configService.get<string>('CORS_ORIGIN') ||
    '';
  const configuredOrigins = rawCorsOrigins
    .split(',')
    .map((o) => o.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);

  const isWildcardAllowed =
    configuredOrigins.includes('*') || configuredOrigins.length === 0;

  const defaultAllowedOrigins = [
    'https://mubryx.com',
    'https://www.mubryx.com',
    'https://api.mubryx.com',
    'https://admin.mubryx.com',
    'https://partner.mubryx.com',
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:3002',
    'http://localhost:5173',
    'http://localhost:8081',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:3001',
    'http://127.0.0.1:3002',
    ...configuredOrigins,
  ];

  const trustedOrigins = new Set(defaultAllowedOrigins);

  app.enableCors({
    origin: (origin, callback) => {
      // Allow non-browser agents (mobile apps, server-to-server, curl)
      if (!origin) {
        return callback(null, true);
      }
      if (
        isWildcardAllowed ||
        trustedOrigins.has(origin) ||
        /^https?:\/\/(?:[a-zA-Z0-9-]+\.)*mubryx\.com(?::\d+)?$/.test(origin) ||
        /^https?:\/\/(?:[a-zA-Z0-9-]+\.)*vercel\.app$/.test(origin) ||
        /^https?:\/\/(localhost|127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})(:\d+)?$/.test(origin)
      ) {
        return callback(null, true);
      }
      logger.warn(`CORS rejected origin: ${origin}`);
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'x-request-id',
      'x-refresh-token',
      'x-access-token',
      'x-idempotency-key',
      'X-Idempotency-Key',
      'x-client-platform',
      'x-client-version',
      'x-app-version',
      'x-device-id',
      'Accept',
      'Origin',
      'X-Requested-With',
      'Cache-Control',
      'Pragma',
      'sentry-trace',
      'baggage',
    ],
  });

  const apiPrefix = configService.get<string>('API_PREFIX') || 'api/v1';
  app.setGlobalPrefix(apiPrefix, {
    exclude: ['public/(.*)', 'images/(.*)', 'uploads/(.*)'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new GlobalExceptionFilter());
  app.useGlobalInterceptors(new TransformInterceptor());

  if (process.env.NODE_ENV !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('Mubryx API')
      .setDescription('Mubryx Home Services Platform API')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document);
  }

  app.enableShutdownHooks();

  // Seed review account OTP in Redis on startup if review account is enabled
  try {
    const reviewAccountService = app.get(ReviewAccountService);
    const reviewPhone = reviewAccountService.getReviewPhone();
    if (reviewAccountService.isEnabled() && reviewPhone) {
      await reviewAccountService.seedReviewOtp(reviewPhone, 'all');
      logger.log(
        `[REVIEW] Seeded review OTP on startup for phone ending in ****${reviewPhone.slice(-4)}`,
      );
    }
  } catch (err: any) {
    logger.warn(`Failed to seed review account on bootstrap: ${err.message}`);
  }

  const rawPort = process.env.PORT || configService.get('PORT');
  const port = Number(rawPort) || 3000;
  await app.listen(port, '0.0.0.0');
  logger.log(`Application is running on: http://0.0.0.0:${port}/${apiPrefix}`);
}
bootstrap();
