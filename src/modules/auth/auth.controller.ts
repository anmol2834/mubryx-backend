import {
  Controller,
  Post,
  Body,
  Headers,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { Public } from '../../common/decorators/public.decorator';

// OTP login, refresh and logout must be reachable without an access token.
@Public()
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('send-otp')
  async sendOtp(@Body() body: { phone: string }) {
    if (!body.phone) {
      throw new UnauthorizedException('Phone number is required');
    }
    return this.authService.sendOtp(body.phone);
  }

  @Post('verify-otp')
  async verifyOtp(
    @Body() body: { phone: string; code: string; fullName?: string },
    @Headers('user-agent') userAgent: string,
  ) {
    if (!body.phone || !body.code) {
      throw new UnauthorizedException('Phone and code are required');
    }
    return this.authService.verifyOtp(
      body.phone,
      body.code,
      body.fullName,
      userAgent,
    );
  }

  @Post('refresh')
  async refresh(
    @Body() body: { token?: string; refreshToken?: string } | undefined,
    @Headers('authorization') authHeader: string,
    @Headers('user-agent') userAgent: string,
  ) {
    let token = body?.token || body?.refreshToken;
    if (!token && authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    }

    if (!token) {
      throw new UnauthorizedException('Refresh token not provided');
    }

    return this.authService.refreshTokens(token, userAgent);
  }

  /**
   * Ends the caller's session. Accepts the refresh token (body / x-refresh-token)
   * and/or the access token (Authorization: Bearer) — the mobile apps send only
   * the access token, so its sessionId is what gets revoked.
   */
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(
    @Body() body: { refreshToken?: string; token?: string } | undefined,
    @Headers('x-refresh-token') refreshHeader: string,
    @Headers('authorization') authHeader: string,
  ) {
    const refreshToken = body?.refreshToken || body?.token || refreshHeader;
    const accessToken =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : undefined;
    await this.authService.logout(refreshToken, accessToken);
    return { message: 'Logged out successfully' };
  }
}
