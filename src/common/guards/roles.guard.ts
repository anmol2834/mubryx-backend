import { Injectable, CanActivate, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { FastifyRequest } from 'fastify';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { UserRole } from '../enums/user-role.enum';
import { JwtPayload } from '../../modules/auth/types/jwt-payload.type';
import { ForbiddenException } from '../exceptions/app.exception';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    // Guards only HTTP; sockets authorise in the gateway / room manager.
    if (context.getType() !== 'http') return true;

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;
    // B2B authorization is organization-scoped and enforced by
    // B2bAccessGuard + the B2B services; platform roles never apply there.
    if (this.reflector.getAllAndOverride('b2b:route', [context.getHandler(), context.getClass()])) {
      return true;
    }

    const requiredRoles = this.reflector.getAllAndOverride<UserRole[]>(
      ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!requiredRoles || requiredRoles.length === 0) return true;

    const request = context
      .switchToHttp()
      .getRequest<FastifyRequest & { user: JwtPayload }>();
    const user = request.user;
    if (!user) {
      throw new ForbiddenException('Authentication required');
    }

    const userRoles: UserRole[] =
      Array.isArray((user as any).roles) && (user as any).roles.length > 0
        ? ((user as any).roles as UserRole[])
        : user.role
          ? [user.role as UserRole]
          : [];

    const hasMatchingRole = requiredRoles.some((requiredRole) =>
      userRoles.includes(requiredRole),
    );

    if (!hasMatchingRole) {
      throw new ForbiddenException('Insufficient role');
    }

    return true;
  }
}
