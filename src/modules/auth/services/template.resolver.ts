import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type ActorType = 'CUSTOMER' | 'TECHNICIAN' | 'ADMIN' | 'D2C';
export type OtpPurpose = 'LOGIN' | 'REGISTRATION' | 'PASSWORD_RESET';

@Injectable()
export class TemplateResolver {
  private readonly logger = new Logger(TemplateResolver.name);

  constructor(private readonly configService: ConfigService) {}

  /**
   * Resolves the required 2Factor template name based on actor and purpose.
   * Throws an error if the template is not configured.
   */
  resolve(actor: string | ActorType, purpose: string | OtpPurpose): string {
    const internalKey = `${actor.toUpperCase()}_${purpose.toUpperCase()}`;
    const envKey = `TWOFACTOR_TEMPLATE_${internalKey}`;

    let templateName = this.configService.get<string>(envKey);

    if (!templateName && actor.toUpperCase() === 'D2C' && purpose.toUpperCase() === 'LOGIN') {
      templateName = this.configService.get<string>('TWOFACTOR_TEMPLATE_TECHNICIAN_LOGIN');
    }

    if (!templateName && actor.toUpperCase() === 'ADMIN' && purpose.toUpperCase() === 'LOGIN') {
      templateName =
        this.configService.get<string>('TWOFACTOR_TEMPLATE_ADMIN_LOGIN') ||
        this.configService.get<string>('TWOFACTOR_TEMPLATE_CUSTOMER_LOGIN');
    }

    if (!templateName && purpose.toUpperCase() === 'LOGIN') {
      templateName = this.configService.get<string>('TWOFACTOR_TEMPLATE_CUSTOMER_LOGIN');
    }

    if (!templateName) {
      throw new Error(`2Factor template for ${actor} ${purpose} is not configured.`);
    }

    return templateName;
  }
}
