import { Module } from '@nestjs/common';

import { PartCatalogService } from './part-catalog.service';

@Module({
  providers: [PartCatalogService],
  exports: [PartCatalogService],
})
export class PartsCatalogModule {}
