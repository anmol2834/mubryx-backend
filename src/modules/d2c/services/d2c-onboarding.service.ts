import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../../infrastructure/storage/storage.provider';
import { resolveStoredMediaUrl } from '../../../infrastructure/storage/media-key.util';
import {
  D2cCity,
  D2cOnboardingStatus,
} from '../../../generated/prisma/client';
import {
  D2cKycDocumentType,
  D2cUpdatePersonalInfoDto,
  D2cUpdateSkillsDto,
} from '../dto/d2c-onboarding.dto';

const ALLOWED_CITIES_MAP: Record<string, D2cCity> = {
  AHMEDABAD: D2cCity.AHMEDABAD,
  GANDHINAGAR: D2cCity.GANDHINAGAR,
  MUMBAI: D2cCity.MUMBAI,
  CHENNAI: D2cCity.CHENNAI,
};

@Injectable()
export class D2cOnboardingService {
  private readonly logger = new Logger(D2cOnboardingService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_PROVIDER)
    private readonly storageProvider: StorageProvider,
  ) {}

  /**
   * Helper: Ensure D2C technician profile exists for authenticated user.
   * Auto-provisions DRAFT profile if missing to prevent spurious 401 logouts.
   */
  private async ensureProfile(userId: string) {
    let profile = await this.prisma.d2cTechnicianProfile.findUnique({
      where: { userId },
      include: {
        user: {
          select: {
            id: true,
            phone: true,
            name: true,
            role: true,
          },
        },
      },
    });

    if (!profile) {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, phone: true, name: true, role: true },
      });

      if (!user) {
        throw new UnauthorizedException('User account no longer exists. Please log in again.');
      }

      profile = await this.prisma.d2cTechnicianProfile.create({
        data: {
          userId,
          fullName: user.name || null,
          onboardingStatus: D2cOnboardingStatus.DRAFT,
          operatingCity: D2cCity.AHMEDABAD,
          servicePincode: '380001',
          selectedSkills: [],
          experienceYears: '0-1 Years',
          hasOwnVehicle: false,
          hasOwnToolkit: false,
        },
        include: {
          user: {
            select: {
              id: true,
              phone: true,
              name: true,
              role: true,
            },
          },
        },
      });

      this.logger.log(
        `[ensureProfile] Auto-provisioned DRAFT D2C profile for user ${userId} (${user.phone})`,
      );
    }

    return profile;
  }

  private async resolveD2cProfileUrls<T extends { profilePhotoUrl?: string | null; aadhaarPhotoUrl?: string | null; drivingLicenseUrl?: string | null }>(
    profile: T,
  ): Promise<T> {
    const [profilePhotoUrl, aadhaarPhotoUrl, drivingLicenseUrl] = await Promise.all([
      resolveStoredMediaUrl(this.storageProvider, profile.profilePhotoUrl, 7200),
      resolveStoredMediaUrl(this.storageProvider, profile.aadhaarPhotoUrl, 7200),
      resolveStoredMediaUrl(this.storageProvider, profile.drivingLicenseUrl, 7200),
    ]);
    return {
      ...profile,
      profilePhotoUrl,
      aadhaarPhotoUrl,
      drivingLicenseUrl,
    };
  }

  /**
   * Get D2C technician profile & onboarding progress.
   */
  async getProfile(userId: string) {
    const profile = await this.ensureProfile(userId);
    return this.resolveD2cProfileUrls(profile);
  }

  /**
   * Update personal details.
   * Strictly enforces operating cities: Ahmedabad, Gandhinagar, Mumbai, Chennai.
   */
  async updatePersonalInfo(userId: string, dto: D2cUpdatePersonalInfoDto) {
    const profile = await this.ensureProfile(userId);

    let resolvedCity: D2cCity | undefined;
    if (dto.city) {
      const normalizedCity = dto.city.trim().toUpperCase().replace(/\s+/g, '');
      resolvedCity = ALLOWED_CITIES_MAP[normalizedCity];
      if (!resolvedCity) {
        throw new BadRequestException(
          'Mubryx D2C operations are strictly restricted to: Ahmedabad, Gandhinagar, Mumbai, and Chennai.',
        );
      }
    }

    const resolvedName = dto.fullName?.trim() || dto.name?.trim();
    const resolvedLocality = dto.localityArea?.trim() || dto.locality?.trim();
    const resolvedPincode = dto.servicePincode?.trim() || dto.pincode?.trim();
    const resolvedExp =
      typeof dto.experienceYears === 'number'
        ? `${dto.experienceYears} Years`
        : dto.experienceYears?.trim();

    const updatedProfile = await this.prisma.d2cTechnicianProfile.update({
      where: { id: profile.id },
      data: {
        ...(resolvedName ? { fullName: resolvedName } : {}),
        ...(dto.alternatePhone !== undefined
          ? { alternatePhone: dto.alternatePhone }
          : {}),
        ...(resolvedCity ? { operatingCity: resolvedCity } : {}),
        ...(resolvedLocality ? { localityArea: resolvedLocality } : {}),
        ...(resolvedPincode ? { servicePincode: resolvedPincode } : {}),
        ...(resolvedExp ? { experienceYears: resolvedExp } : {}),
      },
    });

    if (resolvedName) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { name: resolvedName },
      });
    }

    return {
      success: true,
      message: 'Personal details updated successfully.',
      data: updatedProfile,
    };
  }

  /**
   * Update service skills and field gear logistics.
   */
  async updateSkills(userId: string, dto: D2cUpdateSkillsDto) {
    const profile = await this.ensureProfile(userId);

    const skills = dto.selectedSkills || dto.skills;
    if (skills && !Array.isArray(skills)) {
      throw new BadRequestException('Skills must be an array of strings.');
    }

    const resolvedExp =
      typeof dto.experienceYears === 'number'
        ? `${dto.experienceYears} Years`
        : dto.experienceYears?.trim();

    const updatedProfile = await this.prisma.d2cTechnicianProfile.update({
      where: { id: profile.id },
      data: {
        ...(skills ? { selectedSkills: skills } : {}),
        ...(resolvedExp ? { experienceYears: resolvedExp } : {}),
        ...(dto.hasOwnVehicle !== undefined
          ? { hasOwnVehicle: dto.hasOwnVehicle }
          : {}),
        ...(dto.hasOwnToolkit !== undefined
          ? { hasOwnToolkit: dto.hasOwnToolkit }
          : {}),
      },
    });

    return {
      success: true,
      message: 'Skills and logistics updated successfully.',
      data: updatedProfile,
    };
  }

  /**
   * Upload KYC document (PROFILE_PHOTO, AADHAAR_FRONT, DRIVING_LICENSE) to Wasabi S3.
   */
  async uploadDocument(
    userId: string,
    documentType: string,
    fileData: { buffer: Buffer; filename: string; mimetype: string },
  ) {
    const profile = await this.ensureProfile(userId);

    const upperDocType = documentType?.toUpperCase();
    if (
      upperDocType !== D2cKycDocumentType.PROFILE_PHOTO &&
      upperDocType !== D2cKycDocumentType.AADHAAR_FRONT &&
      upperDocType !== D2cKycDocumentType.DRIVING_LICENSE
    ) {
      throw new BadRequestException(
        `Invalid document type. Allowed types: ${Object.values(
          D2cKycDocumentType,
        ).join(', ')}`,
      );
    }

    const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    if (!allowedMimes.includes(fileData.mimetype)) {
      throw new BadRequestException(
        'Invalid document file type. Allowed formats: JPEG, PNG, WEBP, PDF.',
      );
    }

    const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
    if (fileData.buffer.length > MAX_FILE_SIZE) {
      throw new BadRequestException('Document file size exceeds the 10MB limit.');
    }

    const rawExt = fileData.filename.split('.').pop()?.toLowerCase() || 'jpg';
    const ext = ['jpeg', 'jpg', 'png', 'webp', 'pdf'].includes(rawExt) ? rawExt : 'jpg';
    const objectKey = `d2c/technicians/${profile.id}/kyc/${upperDocType}_${Date.now()}_${crypto.randomUUID().slice(0, 6)}.${ext}`;

    const storedRef = await this.storageProvider.upload({
      key: objectKey,
      buffer: fileData.buffer,
      mimeType: fileData.mimetype,
      isPrivate: upperDocType !== D2cKycDocumentType.PROFILE_PHOTO,
    });

    const fieldName =
      upperDocType === D2cKycDocumentType.PROFILE_PHOTO
        ? 'profilePhotoUrl'
        : upperDocType === D2cKycDocumentType.AADHAAR_FRONT
        ? 'aadhaarPhotoUrl'
        : 'drivingLicenseUrl';

    let previousRef: string | null = null;
    let updatedProfile: any;
    try {
      updatedProfile = await this.prisma.$transaction(async (tx) => {
        const current = await tx.d2cTechnicianProfile.findUnique({
          where: { id: profile.id },
          select: {
            profilePhotoUrl: true,
            aadhaarPhotoUrl: true,
            drivingLicenseUrl: true,
          },
        });
        previousRef = (current as any)?.[fieldName] || null;

        return tx.d2cTechnicianProfile.update({
          where: { id: profile.id },
          data: { [fieldName]: storedRef },
        });
      });
    } catch (err) {
      await this.storageProvider.delete(objectKey).catch(() => null);
      throw err;
    }

    if (previousRef && previousRef !== storedRef) {
      await this.storageProvider.delete(previousRef).catch(() => null);
    }

    const resolvedProfile = await this.resolveD2cProfileUrls(updatedProfile);
    const signedUrl = (resolvedProfile as any)[fieldName] || storedRef;

    this.logger.log(
      `KYC document uploaded for technician ${profile.id}: type=${upperDocType}, key=${objectKey}`,
    );

    return {
      success: true,
      message: `${upperDocType} uploaded successfully.`,
      documentType: upperDocType,
      fileUrl: signedUrl,
      objectKey,
      data: resolvedProfile,
    };
  }

  /**
   * Submit complete onboarding application for Operations review.
   */
  async submitApplication(userId: string) {
    const profile = await this.ensureProfile(userId);

    if (!profile.fullName || profile.fullName.trim().length < 3) {
      throw new BadRequestException('Full legal name is mandatory (minimum 3 characters).');
    }

    if (!profile.localityArea || profile.localityArea.trim().length < 2) {
      throw new BadRequestException('Locality / Area is mandatory.');
    }

    if (!profile.servicePincode || profile.servicePincode.trim().length !== 6) {
      throw new BadRequestException('Valid 6-digit postal zip / pincode is mandatory.');
    }

    if (!profile.selectedSkills || profile.selectedSkills.length === 0) {
      throw new BadRequestException('Please select at least one appliance specialization.');
    }

    if (!profile.profilePhotoUrl) {
      throw new BadRequestException('Profile ID photo is mandatory.');
    }

    if (!profile.aadhaarPhotoUrl) {
      throw new BadRequestException('Aadhaar Card document is mandatory.');
    }

    if (!profile.drivingLicenseUrl) {
      throw new BadRequestException('Driving License document is mandatory.');
    }

    const updatedProfile = await this.prisma.d2cTechnicianProfile.update({
      where: { id: profile.id },
      data: {
        onboardingStatus: D2cOnboardingStatus.UNDER_REVIEW,
        submittedAt: new Date(),
      },
    });

    this.logger.log(
      `D2C Onboarding application submitted: profileId=${profile.id}, techName=${profile.fullName}`,
    );

    return {
      success: true,
      message:
        'Your onboarding application has been submitted and is currently under review by Mubryx Operations.',
      onboardingStatus: updatedProfile.onboardingStatus,
      submittedAt: updatedProfile.submittedAt,
    };
  }

  /**
   * Toggle Online / Offline technician duty state.
   */
  async updateDutyStatus(userId: string, isOnline: boolean) {
    const profile = await this.ensureProfile(userId);

    if (isOnline && profile.onboardingStatus !== D2cOnboardingStatus.APPROVED) {
      throw new BadRequestException(
        `Cannot go online. Technician onboarding status is "${profile.onboardingStatus}". Operational review and approval required.`,
      );
    }

    const updated = await this.prisma.d2cTechnicianProfile.update({
      where: { id: profile.id },
      data: {
        isOnline: Boolean(isOnline),
        lastActiveAt: new Date(),
      },
    });

    this.logger.log(
      `Technician duty status updated: profileId=${profile.id}, isOnline=${updated.isOnline}`,
    );

    return {
      success: true,
      isOnline: updated.isOnline,
      lastActiveAt: updated.lastActiveAt,
      message: updated.isOnline
        ? 'Technician is now Online and ready for dispatches.'
        : 'Technician is now Offline.',
    };
  }

  /**
   * Update current GPS location (latitude & longitude) on app entry or post-job completion.
   */
  async updateLocation(userId: string, latitude: number, longitude: number) {
    const profile = await this.ensureProfile(userId);

    const updated = await this.prisma.d2cTechnicianProfile.update({
      where: { id: profile.id },
      data: {
        currentLatitude: latitude,
        currentLongitude: longitude,
        lastActiveAt: new Date(),
      },
    });

    this.logger.log(
      `Technician location updated: profileId=${profile.id}, lat=${latitude}, lng=${longitude}`,
    );

    return {
      success: true,
      currentLatitude: updated.currentLatitude,
      currentLongitude: updated.currentLongitude,
      lastActiveAt: updated.lastActiveAt,
      message: 'Technician coordinates synchronized successfully.',
    };
  }
}
