import {
  Controller,
  Get,
  Patch,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  UseGuards,
  Request,
} from '@nestjs/common';
import { UsersService } from './users.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import {
  RequestCustomerEmailChangeOtpDto,
  UpdateCustomerProfileDto,
  VerifyCustomerEmailChangeOtpDto,
} from './dto/users.dto';

@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @UseGuards(JwtAuthGuard)
  @Get('me')
  async getMe(@Request() req: any) {
    const userId = req.user.userId;
    return this.usersService.findById(userId);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('me')
  async updateMe(
    @Request() req: any,
    @Body() dto: UpdateCustomerProfileDto,
  ) {
    const userId = req.user.userId;
    return this.usersService.updateProfile(userId, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post('me/email/request-otp')
  @HttpCode(HttpStatus.OK)
  async requestEmailChangeOtp(
    @Request() req: any,
    @Body() dto: RequestCustomerEmailChangeOtpDto,
  ) {
    const userId = req.user.userId;
    return this.usersService.requestEmailChangeOtp(userId, dto.newEmail);
  }

  @UseGuards(JwtAuthGuard)
  @Post('me/email/verify')
  @HttpCode(HttpStatus.OK)
  async verifyEmailChangeOtp(
    @Request() req: any,
    @Body() dto: VerifyCustomerEmailChangeOtpDto,
  ) {
    const userId = req.user.userId;
    return this.usersService.verifyEmailChangeOtp(userId, dto.code);
  }
}
