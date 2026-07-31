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

    const user = await this.prisma.user.create({
      data: {
        fullName: createUserDto.fullName,
        phone: createUserDto.phone || null,
        email: createUserDto.email || null,
        password: hashedPassword,
      },
    });

    return this.sanitizeUser(user);
  }

  async findByEmail(email: string) {
    return this.prisma.user.findUnique({
      where: { email },
    });
  }

  async findByPhone(phone: string) {
    return this.prisma.user.findUnique({
      where: { phone },
    });
  }

  async findByGoogleId(googleId: string) {
    return this.prisma.user.findUnique({
      where: { googleId },
    });
  }

  async findByAppleId(appleId: string) {
    return this.prisma.user.findUnique({
      where: { appleId },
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
        return this.prisma.user.update({
          where: { id: existingUser.id },
          data: {
            ...(googleId ? { googleId } : {}),
            ...(appleId ? { appleId } : {}),
            ...(avatar && !existingUser.avatar ? { avatar } : {}),
            isEmailVerified: true,
          },
        });
      }
    }

    // Create new OAuth user
    return this.prisma.user.create({
      data: {
        fullName: fullName || 'User',
        email: email || null,
        googleId: googleId || null,
        appleId: appleId || null,
        avatar: avatar || null,
        isEmailVerified: !!email,
      },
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
      data: { hashedRefreshToken },
    });
  }

  async setPhoneVerified(userId: string, isPhoneVerified = true) {
    return this.prisma.user.update({
      where: { id: userId },
      data: { isPhoneVerified },
    });
  }

  sanitizeUser(user: any) {
    if (!user) return null;
    const { password, hashedRefreshToken, ...result } = user;
    return result;
  }
}
