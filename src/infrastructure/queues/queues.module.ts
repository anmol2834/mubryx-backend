import { Module, Global } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { QUEUE_NAMES } from './queues.constants';

@Global()
@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const rawUrl = config.get<string>('REDIS_URL');
        if (!rawUrl || rawUrl === 'mock') {
          return {
            connection: {
              host: 'localhost',
              port: 6379,
              lazyConnect: true,
              maxRetriesPerRequest: null,
            },
          };
        }

        try {
          const parsed = new URL(rawUrl);
          const isTls = rawUrl.startsWith('rediss://');
          return {
            connection: {
              host: parsed.hostname,
              port: parseInt(parsed.port || '6379', 10),
              username: parsed.username
                ? decodeURIComponent(parsed.username)
                : undefined,
              password: parsed.password
                ? decodeURIComponent(parsed.password)
                : undefined,
              tls: isTls ? { rejectUnauthorized: false } : undefined,
              family: 4,
              maxRetriesPerRequest: null,
              keepAlive: 10000,
              connectTimeout: 20000,
              skipVersionCheck: true,
              retryStrategy: (times: number) => Math.min(times * 100, 3000),
            },
          };
        } catch {
          return {
            connection: {
              url: rawUrl,
              maxRetriesPerRequest: null,
            },
          };
        }
      },
    }),
    BullModule.registerQueue(
      {
        name: QUEUE_NAMES.INVOICE,
      },
      {
        name: QUEUE_NAMES.SEARCH_INDEXING,
      },
    ),
  ],
  exports: [BullModule],
})
export class QueuesModule {}
