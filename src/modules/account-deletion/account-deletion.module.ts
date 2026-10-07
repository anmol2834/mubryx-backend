import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { RedisModule } from '../../infrastructure/redis/redis.module';
import { AdminModule } from '../admin/admin.module';
import { AccountDeletionController } from './controllers/account-deletion.controller';
import { AdminAccountDeletionController } from './controllers/admin-account-deletion.controller';
import { AccountDeletionService } from './services/account-deletion.service';

@Module({
  imports: [PrismaModule, RedisModule, AdminModule],
  controllers: [AccountDeletionController, AdminAccountDeletionController],
  providers: [AccountDeletionService],
  exports: [AccountDeletionService],
})
export class AccountDeletionModule {}
