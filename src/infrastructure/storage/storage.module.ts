import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { STORAGE_PROVIDER } from './storage.provider';
import { MockStorageProvider } from './mock-storage.provider';
import { WasabiStorageProvider } from './wasabi-storage.provider';
import { S3StorageProvider } from './s3-storage.provider';

@Global()
@Module({
  providers: [
    {
      provide: STORAGE_PROVIDER,
      useFactory: (config: ConfigService) => {
        const provider = config.get<string>('storage.provider') || 'mock';
        const isProduction = config.get<boolean>('app.isProduction');

        if (isProduction && provider === 'mock') {
          throw new Error(
            'STORAGE_PROVIDER=mock is prohibited in production. Set STORAGE_PROVIDER=s3 (or explicit legacy provider) before starting the server.',
          );
        }

        if (provider === 's3') {
          return new S3StorageProvider(config);
        }
        if (provider === 'wasabi') {
          return new WasabiStorageProvider(config);
        }
        return new MockStorageProvider();
      },
      inject: [ConfigService],
    },
  ],
  exports: [STORAGE_PROVIDER],
})
export class StorageModule {}
