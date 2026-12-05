import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { B2bConfig } from '../b2b.config';
import { B2B_ROUTE_KEY, B2bRouteOptions } from '../b2b.decorators';
import { B2B_SESSION_COOKIE } from '../b2b.constants';
import { readCookie } from '../b2b-crypto.util';
import { B2bSessionService } from '../services/b2b-session.service';

/**
 * Global guard (APP_GUARD, registered after JwtAuthGuard and RolesGuard).
 * Does nothing for non-B2B routes. For B2B routes it is the authenticator:
 *  1. Exact-origin policy for EVERY method (reads included): the request must
 *     carry an Origin from B2B_WEB_ORIGINS. This is the CSRF control the
 *     unchanged Axios client is compatible with (it cannot add headers), and
 *     it also stops other *.mubryx.com / *.vercel.app sites that the global
 *     CORS policy would otherwise accept.
 *  2. Cache-Control: no-store on all B2B responses.
 *  3. Unless the route opts out, a live B2B session from the HTTP-only cookie.
 *     Bearer headers, platform-admin JWTs and the web DTO's accessToken are
 *     never accepted here.
 */
@Injectable()
export class B2bAccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly config: B2bConfig,
    private readonly sessions: B2bSessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const opts = this.reflector.getAllAndOverride<B2bRouteOptions | undefined>(
      B2B_ROUTE_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!opts) return true;

    const http = context.switchToHttp();
    const request = http.getRequest<any>();
    const reply = http.getResponse<any>();
    reply?.header?.('Cache-Control', 'no-store');
    reply?.header?.('Pragma', 'no-cache');

    const origin = request.headers?.origin as string | undefined;
    if (!this.config.isAllowedOrigin(origin)) {
      throw new ForbiddenException('Origin not allowed.');
    }

    if (!opts.session) return true;

    const token = readCookie(request.headers?.cookie, B2B_SESSION_COOKIE);
    const { actor } = await this.sessions.validate(token);
    if (!actor)
      throw new UnauthorizedException(
        'Your session has ended. Please sign in again.',
      );
    request.b2bActor = actor;
    return true;
  }
}
