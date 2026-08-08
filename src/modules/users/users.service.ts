import { Injectable, NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateUserDto } from './dto/create-user.dto';
import * as argon2 from 'argon2';

@Injectable()
export class UsersService {
  constructor(private prisma: PrismaService) {}

  async create(createUserDto: CreateUserDto) {
    if (!createUserDto.phone && !createUserDto.email) {
      throw new BadRequestException('Either phone or email must be provided');
    }

    if (createUserDto.email) {
      const existingEmail = await this.findByEmail(createUserDto.email);
      if (existingEmail) {
        throw new ConflictException('User with this email already exists');
      }
    }

    if (createUserDto.phone) {
      const existingPhone = await this.findByPhone(createUserDto.phone);
      if (existingPhone) {
        throw new ConflictException('User with this phone number already exists');
      }
    }

    const hashedPassword = createUserDto.password
      ? await argon2.hash(createUserDto.password)
      : null;

    const dataToCreate: any = {};
    if (createUserDto.fullName !== undefined) {
      dataToCreate.fullName = createUserDto.fullName;
    }
    if (createUserDto.phone) dataToCreate.phone = createUserDto.phone;
    if (createUserDto.email) dataToCreate.email = createUserDto.email;
    if (hashedPassword) dataToCreate.password = hashedPassword;
    if (createUserDto.role) dataToCreate.role = createUserDto.role;

    const user = await this.prisma.user.create({
      data: dataToCreate,
    });

    return this.sanitizeUser(user);
  }

  async update(id: string, updateData: any) {
    const user = await this.prisma.user.update({
      where: { id },
      data: updateData,
    });
    return user;
  }

  async findByEmail(email: string) {
    return this.prisma.user.findUnique({
      where: { email } as any,
    });
  }

  async findByPhone(phone: string) {
    if (!phone) return null;
    const cleanDigits = phone.replace(/\D/g, '');
    const mobile10Digit = cleanDigits.slice(-10);
    const phoneVariations = Array.from(
      new Set([phone.trim(), mobile10Digit, `+91${mobile10Digit}`, `91${mobile10Digit}`, `+91 ${mobile10Digit}`])
    );

    return this.prisma.user.findFirst({
      where: {
        phone: { in: phoneVariations },
      },
    });
  }

  async findByGoogleId(googleId: string) {
    return this.prisma.user.findUnique({
      where: { googleId } as any,
    });
  }

  async findByAppleId(appleId: string) {
    return this.prisma.user.findUnique({
      where: { appleId } as any,
    });
  }

  async createOrLinkOAuthUser(params: {
    email?: string;
    fullName?: string;
    googleId?: string;
    appleId?: string;
    avatar?: string;
  }) {
    const { email, fullName, googleId, appleId, avatar } = params;

    // First lookup by OAuth provider ID
    if (googleId) {
      const existingUser = await this.findByGoogleId(googleId);
      if (existingUser) return existingUser;
    }

    if (appleId) {
      const existingUser = await this.findByAppleId(appleId);
      if (existingUser) return existingUser;
    }

    // Second lookup by email if available
    if (email) {
      const existingUser = await this.findByEmail(email);
      if (existingUser) {
        // Link OAuth provider to existing user
        const updateData: any = { isEmailVerified: true };
        if (googleId) updateData.googleId = googleId;
        if (appleId) updateData.appleId = appleId;
        if (avatar && !(existingUser as any).avatar) updateData.avatar = avatar;
        if (fullName && (existingUser.fullName === 'User' || existingUser.fullName === 'Google User' || existingUser.fullName === 'Apple User' || !existingUser.fullName)) {
          updateData.fullName = fullName;
        }

        return this.prisma.user.update({
          where: { id: existingUser.id },
          data: updateData,
        });
      }
    }

    // Create new OAuth user
    const dataToCreate: any = {
      fullName: fullName || null,
      isEmailVerified: !!email,
    };
    if (email) dataToCreate.email = email;
    if (googleId) dataToCreate.googleId = googleId;
    if (appleId) dataToCreate.appleId = appleId;
    if (avatar) dataToCreate.avatar = avatar;

    return this.prisma.user.create({
      data: dataToCreate,
    });
  }

  async findByPhoneOrEmail(identifier: string) {
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identifier);
    if (isEmail) {
      return this.findByEmail(identifier);
    }
    return this.findByPhone(identifier);
  }

  async findById(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  async updateRefreshToken(userId: string, hashedRefreshToken: string | null) {
    await this.prisma.user.update({
      where: { id: userId },
      data: { hashedRefreshToken } as any,
    });
  }

  async setPhoneVerified(userId: string, isPhoneVerified = true) {
    await this.prisma.user.update({
      where: { id: userId },
      data: { isPhoneVerified } as any,
    });
  }

  sanitizeUser(user: any) {
    if (!user) return null;
    const { password, hashedRefreshToken, ...result } = user;
    return result;
  }
}
