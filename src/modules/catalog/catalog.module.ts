import { Module } from '@nestjs/common';
import { StorageModule } from '../../infrastructure/storage/storage.module';
import { CatalogController } from './catalog.controller';
import { CatalogMediaController } from './catalog-media.controller';
import { CatalogService } from './catalog.service';
import { CatalogCacheService } from './catalog-cache.service';
import { CatalogMediaService } from './catalog-media.service';

@Module({
  imports: [StorageModule],
  controllers: [CatalogController, CatalogMediaController],
  providers: [CatalogService, CatalogCacheService, CatalogMediaService],
  exports: [CatalogService, CatalogCacheService, CatalogMediaService],
})
export class CatalogModule {}
