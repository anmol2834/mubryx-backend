import { installCloudDnsFallback } from './prisma/cloud-dns';

installCloudDnsFallback();

import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { ValidationPipe } from '@nestjs/common';
import helmet from '@fastify/helmet';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { ConfigService } from '@nestjs/config';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { registerB2bOriginPolicy } from './modules/b2b/b2b-origin.policy';
import { B2bConfig } from './modules/b2b/b2b.config';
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
  const trustProxyEnv = process.env.TRUST_PROXY;
  const trustProxy =
    trustProxyEnv === 'false'
      ? false
      : trustProxyEnv && /^\d+$/.test(trustProxyEnv)
        ? parseInt(trustProxyEnv, 10)
        : trustProxyEnv || true;

  const fastifyAdapter = new FastifyAdapter({
    logger: false,
    trustProxy,
    requestIdHeader: 'x-request-id',
    genReqId: (req: any) => {
      const incoming = req.headers['x-request-id'];
      if (
        typeof incoming === 'string' &&
        incoming.length > 0 &&
        incoming.length <= 128 &&
        /^[a-zA-Z0-9._:-]+$/.test(incoming)
      ) {
        return incoming;
      }
      return `req_${randomUUID()}`;
    },
    keepAliveTimeout: 65000,
    connectionTimeout: 10000,
    requestTimeout: 30000,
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
  // Ensure Node headersTimeout exceeds keepAliveTimeout (65s) to prevent ALB/Nginx 502 races.
  if (fastifyInstance.server) {
    fastifyInstance.server.headersTimeout = 66000;
  }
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
    logger.error({ err }, 'Fatal uncaughtException — shutting down cleanly');
    void app
      .close()
      .catch(() => undefined)
      .finally(() => process.exit(1));
  });

  process.on('unhandledRejection', (reason: any) => {
    if (reason?.code === 'ECONNRESET' || reason?.message?.includes('ECONNRESET')) {
      logger.warn(`Network socket rejection (ECONNRESET) intercepted gracefully: ${reason.message}`);
      return;
    }
    logger.error({ err: reason }, 'Unhandled Rejection');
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

  // Ensure local legacy upload root exists; /uploads/* and /api/v1/uploads/* are served
  // through D2cPublicFilesController (S3-first + local disk fallback) after uploadsAccessHook.
  const uploadsDir = join(process.cwd(), 'public', 'uploads');
  if (!existsSync(uploadsDir)) {
    mkdirSync(uploadsDir, { recursive: true });
  }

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
      files: 6,
      fields: 25,
      parts: 35,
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
    exposedHeaders: ['Content-Disposition', 'Content-Length', 'x-request-id'],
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

  // B2B routes: only exact business-web origins may read/mutate with credentials.
  registerB2bOriginPolicy(app.getHttpAdapter().getInstance(), app.get(B2bConfig));

  const apiPrefix = configService.get<string>('API_PREFIX') || 'api/v1';
  app.setGlobalPrefix(apiPrefix, {
    exclude: [
      'public/(.*)',
      'images/(.*)',
      'uploads/(.*)',
      'd2c/documents/(.*)',
      'api/v1/public/(.*)',
      'api/v1/uploads/(.*)',
      'api/v1/d2c/documents/(.*)',
    ],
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
