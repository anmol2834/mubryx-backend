import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-local';
import { AuthService } from '../auth.service';

@Injectable()
export class LocalStrategy extends PassportStrategy(Strategy) {
  constructor(private authService: AuthService) {
    super({
      usernameField: 'identifier',
      passwordField: 'password',
      passReqToCallback: true,
    });
  }

  async validate(req: any, identifier: string, password: string): Promise<any> {
    const loginIdentifier =
      req.body?.identifier ||
      req.body?.username ||
      req.body?.phone ||
      req.body?.email ||
      identifier;

    const loginPassword = req.body?.password || password;

    const user = await this.authService.validateUser(loginIdentifier, loginPassword);
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }
    return user;
  }
}
