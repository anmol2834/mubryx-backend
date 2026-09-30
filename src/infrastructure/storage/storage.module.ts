import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { STORAGE_PROVIDER } from './storage.provider';
import { MockStorageProvider } from './mock-storage.provider';
import { WasabiStorageProvider } from './wasabi-storage.provider';

@Global()
@Module({
  providers: [
    {
      provide: STORAGE_PROVIDER,
      useFactory: (config: ConfigService) => {
        const provider = config.get<string>('storage.provider');
        // Falls back to MockStorageProvider if provider is 'mock' or wasabi is inactive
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
