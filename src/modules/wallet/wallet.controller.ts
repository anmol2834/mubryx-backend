import {
  Controller,
  Post,
  Body,
  UseGuards,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RechargeWalletDto } from './dto/recharge-wallet.dto';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { WalletService } from './wallet.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '../../common/enums/user-role.enum';

@ApiTags('Wallet')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('technicians/wallet')
export class WalletController {
  constructor(
    private readonly walletService: WalletService,
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Manual wallet top-up (no payment gateway yet — business decision).
   * Enabled by default; set ALLOW_SIMULATED_WALLET_RECHARGE=false to switch it
   * off once the Razorpay create-order / verify-payment flow is live.
   * Amount is bounded by RechargeWalletDto (₹1 – ₹50,000 per request).
   */
  @Post('recharge')
  @Roles(UserRole.TECHNICIAN)
  @ApiOperation({ summary: 'Manually recharge the technician wallet' })
  async rechargeWallet(
    @CurrentUser() user: any,
    @Body() body: RechargeWalletDto,
  ) {
    const manualRechargeEnabled =
      this.configService.get<string>('ALLOW_SIMULATED_WALLET_RECHARGE') !==
      'false';
    if (!manualRechargeEnabled) {
      throw new ForbiddenException(
        'Direct wallet recharge is disabled. Please recharge via online payment.',
      );
    }

    const userId = user?.id || user?.sub;
    if (!userId) throw new BadRequestException('User ID not found in token');

    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
    });

    if (!profile) {
      throw new BadRequestException('Technician profile not found');
    }

    const updatedWallet = await this.walletService.rechargeWallet(
      profile.id,
      body.amount,
      `MANUAL_RECHARGE_${Date.now()}`,
    );

    return {
      message: `Successfully recharged ${body.amount}`,
      wallet: updatedWallet,
    };
  }
}