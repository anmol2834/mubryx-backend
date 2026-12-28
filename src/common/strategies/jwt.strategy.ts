import { Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { validateAccessTokenPayload } from '../security/session-validation';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    @Optional() private readonly redis?: RedisService,
  ) {
    const secret = configService.get<string>('jwt.accessSecret');
    if (!secret) {
      throw new Error('JWT_ACCESS_SECRET is not configured');
    }
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: secret,
    });
  }

  async validate(payload: any) {
    if (!payload?.sub || !payload?.role) {
      throw new UnauthorizedException('Invalid token payload');
    }

    // Session-bound check: logout/revocation and user deactivation take effect
    // immediately. Tokens issued before session binding carry no sessionId and
    // are rejected; clients recover automatically via /refresh.
    const identity = await validateAccessTokenPayload(this.prisma, this.redis, payload);
    if (!identity) {
      throw new UnauthorizedException(
        'Session expired or revoked. Please sign in again.',
      );
    }

    return {
      userId: identity.userId,
      id: identity.userId,
      sub: identity.userId,
      role: identity.role,
      roles: identity.roles,
      sessionId: identity.sessionId,
      platform: identity.platform,
    };
  }
}
