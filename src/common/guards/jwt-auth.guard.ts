import {
  Injectable,
  ExecutionContext,
  UnauthorizedException,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

/** Same key as modules/b2b/b2b.decorators (kept literal to avoid an import cycle). */
const B2B_ROUTE_KEY = 'b2b:route';

/**
 * Registered globally (APP_GUARD) — every HTTP route requires a valid,
 * session-bound access token unless it is explicitly marked @Public().
 * Controllers may still list it in @UseGuards; the second run is skipped.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(@Optional() private readonly reflector?: Reflector) {
    super();
  }

  canActivate(context: ExecutionContext) {
    if (context.getType() !== 'http') {
      return true;
    }

    if (this.reflector) {
      const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);
      if (isPublic) {
        return true;
      }
      // B2B routes are authenticated by the global B2bAccessGuard (cookie
      // session + exact origin), never by a consumer/admin JWT.
      const isB2b = this.reflector.getAllAndOverride(B2B_ROUTE_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);
      if (isB2b) {
        return true;
      }
    }

    // Already authenticated by the global guard in this request.
    const request = context.switchToHttp().getRequest();
    if (request?.user) {
      return true;
    }

    return super.canActivate(context);
  }

  handleRequest(err: any, user: any, info: any) {
    if (err || !user) {
      throw err || new UnauthorizedException('Authentication required');
    }
    return user;
  }
}
