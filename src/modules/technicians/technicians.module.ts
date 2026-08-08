import { Module } from '@nestjs/common';
import { TechniciansController } from './technicians.controller';
import { TechniciansService } from './technicians.service';
import { AuthModule } from '@modules/auth/auth.module';
import { UsersModule } from '@modules/users/users.module';

@Module({
  imports: [AuthModule, UsersModule],
  controllers: [TechniciansController],
  providers: [TechniciansService]
})
export class TechniciansModule {}
