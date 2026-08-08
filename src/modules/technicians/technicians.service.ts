import { Injectable, BadRequestException, ConflictException } from '@nestjs/common';
import { AuthService } from '@modules/auth/auth.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '@core/storage/storage.service';
import { OnboardingStatus, DocumentType } from '@prisma/client';
import {
  UpdateBasicInfoDto,
  UploadDocumentUrlDto,
  CompleteDocumentUploadDto,
  CompleteProfilePhotoDto,
  UpdateSkillsDto,
  UpdateExperienceDto
} from './dto/onboarding.dto';

@Injectable()
export class TechniciansService {
  constructor(
    private readonly authService: AuthService,
    private readonly prisma: PrismaService,
    private readonly storageService: StorageService,
  ) {}

  async requestOtp(phone: string) {
    return this.authService.sendOtp({ phone });
  }

  async verifyOtp(verifyDto: any) {
    // Rely on AuthService to verify code and create/find user
    const result = await this.authService.verifyOtp(verifyDto);

    // After successful verification, ensure they have a TechnicianProfile
    const user = result.user;

    let profile = await this.prisma.technicianProfile.findUnique({
      where: { userId: user.id },
    });

    if (!profile) {
      profile = await this.prisma.technicianProfile.create({
        data: {
          userId: user.id,
          fullName: user.fullName,
        },
      });
    }

    // Attach profile status to the result for the frontend
    return {
      ...result,
      onboardingStatus: profile.onboardingStatus,
    };
  }

  async getProfile(userId: string) {
    return this.prisma.technicianProfile.findUnique({
      where: { userId },
      include: {
        documents: true,
        experiences: true,
        skills: true,
      }
    });
  }

  async updateBasicInfo(userId: string, dto: UpdateBasicInfoDto) {
    return this.prisma.technicianProfile.update({
      where: { userId },
      data: dto,
    });
  }

  async uploadDocument(userId: string, type: DocumentType, file: Express.Multer.File) {
    const profile = await this.prisma.technicianProfile.findUnique({ where: { userId } });
    if (!profile) throw new BadRequestException('Profile not found');

    const ext = file.originalname.split('.').pop();
    const objectKey = `technicians/${profile.id}/documents/${type}_${Date.now()}.${ext}`;

    // Upload to Wasabi
    await this.storageService.uploadBuffer(objectKey, file.buffer, file.mimetype);

    try {
      // Check for existing document of this type to replace
      const existingDoc = await this.prisma.technicianDocument.findFirst({
        where: { technicianId: profile.id, type }
      });

      if (existingDoc) {
        // Delete old from Wasabi silently
        this.storageService.deleteObject(existingDoc.objectKey).catch(e => console.error(e));
        // Delete old from DB
        await this.prisma.technicianDocument.delete({ where: { id: existingDoc.id } });
      }

      // Save new document metadata
      return await this.prisma.technicianDocument.create({
        data: {
          technicianId: profile.id,
          type: type,
          objectKey: objectKey,
          mimeType: file.mimetype,
          fileSize: file.size,
        }
      });
    } catch (dbError) {
      // Cleanup Wasabi object if DB save fails
      await this.storageService.deleteObject(objectKey).catch(e => console.error(e));
      throw dbError;
    }
  }

  async uploadProfilePhoto(userId: string, file: Express.Multer.File) {
    const profile = await this.prisma.technicianProfile.findUnique({ where: { userId } });
    if (!profile) throw new BadRequestException('Profile not found');

    const ext = file.originalname.split('.').pop();
    const objectKey = `technicians/${profile.id}/photo_${Date.now()}.${ext}`;
    
    // Upload to Wasabi
    await this.storageService.uploadBuffer(objectKey, file.buffer, file.mimetype);

    try {
      if (profile.profilePhoto) {
        // Cleanup old photo from Wasabi
        this.storageService.deleteObject(profile.profilePhoto).catch(e => console.error(e));
      }

      return await this.prisma.technicianProfile.update({
        where: { userId },
        data: { profilePhoto: objectKey }
      });
    } catch (dbError) {
      await this.storageService.deleteObject(objectKey).catch(e => console.error(e));
      throw dbError;
    }
  }

  async updateSkills(userId: string, dto: UpdateSkillsDto) {
    const profile = await this.prisma.technicianProfile.findUnique({ where: { userId } });
    if (!profile) throw new BadRequestException('Profile not found');

    return this.prisma.technicianProfile.update({
      where: { userId },
      data: {
        skills: {
          set: dto.categoryIds.map(id => ({ id }))
        }
      },
      include: { skills: true }
    });
  }

  async updateExperience(userId: string, dto: UpdateExperienceDto) {
    const profile = await this.prisma.technicianProfile.findUnique({ where: { userId } });
    if (!profile) throw new BadRequestException('Profile not found');

    // Use transaction to delete old and insert new experiences
    await this.prisma.$transaction(async (prisma) => {
      await prisma.technicianExperience.deleteMany({
        where: { technicianId: profile.id }
      });

      if (dto.history && dto.history.length > 0) {
        await prisma.technicianExperience.createMany({
          data: dto.history.map(h => ({
            technicianId: profile.id,
            totalExperience: dto.totalExperience || 'Less than 1 Year',
            companyName: h.companyName,
            role: h.role,
            startDate: h.startDate,
            endDate: h.endDate,
            city: h.city,
            responsibilities: h.responsibilities
          }))
        });
      } else {
        // Create default record if no history is provided (e.g. Fresher or skipped)
        await prisma.technicianExperience.create({
          data: {
            technicianId: profile.id,
            totalExperience: dto.totalExperience || 'Less than 1 Year',
            companyName: 'Independent / Fresher',
            role: 'Technician',
            startDate: 'N/A',
            endDate: 'N/A',
          }
        });
      }
    });

    return this.getProfile(userId);
  }

  async submitApplication(userId: string) {
    const profile = await this.getProfile(userId);
    if (!profile) throw new BadRequestException('Profile not found');

    // Validation
    if (!profile.fullName || !profile.dateOfBirth || !profile.currentCity) {
      throw new BadRequestException('Basic information is incomplete');
    }
    
    const docTypes = profile.documents.map(d => d.type);
    if (!docTypes.includes('AADHAAR') || !docTypes.includes('PAN')) {
      throw new BadRequestException('Mandatory documents (AADHAAR, PAN) are missing');
    }

    if (!profile.profilePhoto) {
      throw new BadRequestException('Profile photo is missing');
    }

    if (!profile.skills || profile.skills.length === 0) {
      throw new BadRequestException('At least one skill must be selected');
    }

    return this.prisma.technicianProfile.update({
      where: { userId },
      data: {
        onboardingStatus: OnboardingStatus.SUBMITTED,
        submittedAt: new Date(),
      }
    });
  }
}
