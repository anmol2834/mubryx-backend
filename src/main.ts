import { NestFactory, HttpAdapterHost } from '@nestjs/core';
import { ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ExpressAdapter } from '@nestjs/platform-express';
import helmet from 'helmet';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import { Logger } from 'nestjs-pino';
import express from 'express';

import { AppModule } from './app.module';
import { AllExceptionsFilter } from '@core/filters/all-exceptions.filter';
import { TransformInterceptor } from '@core/interceptors/transform.interceptor';

const server = express();

async function bootstrap() {
  const app = await NestFactory.create(
    AppModule,
    new ExpressAdapter(server),
    { bufferLogs: true }
  );

  // Use Pino for logging
  const logger = app.get(Logger);
  app.useLogger(logger);

  // Graceful shutdown
  app.enableShutdownHooks();

  // Security middlewares
  app.use(helmet());
  app.enableCors({
    origin: true,
    credentials: true,
  });

  // Performance middlewares
  app.use(compression());

  // Parser middlewares
  app.use(cookieParser());

  // Global Pipes
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
    }),
  );

  // Global Filters & Interceptors
  const httpAdapterHost = app.get(HttpAdapterHost);
  app.useGlobalFilters(new AllExceptionsFilter(httpAdapterHost));
  app.useGlobalInterceptors(new TransformInterceptor());

  // API Versioning
  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: '1',
  });

  // Swagger OpenAPI Setup
  const config = new DocumentBuilder()
    .setTitle('Mubryx API')
    .setDescription('The enterprise backend for Mubryx on-demand services.')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api-docs', app, document);

  await app.init();

  if (!process.env.VERCEL) {
    const configService = app.get(ConfigService);
    const port = configService.get<number>('app.port', 3000);
    await app.listen(port);
    logger.log(`Application successfully started on port ${port}`, 'Bootstrap');
  }
}

bootstrap();

export default server;
