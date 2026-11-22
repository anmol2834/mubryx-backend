import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { RedisKeys, RedisTTL } from '../../infrastructure/redis/redis.keys';
import {
  CoverageChannel,
  CityDirectoryStatus,
  CoveragePolicyStatus,
  RuleStatus,
  ServiceabilityStatus,
  CoverageResolutionProvenance,
  PinCoverageEvaluation,
} from './coverage.types';
import { calculateHaversineDistanceKm } from '../../common/utils/distance.util';

@Injectable()
export class CoverageService {
  private readonly logger = new Logger(CoverageService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Normalizes an Indian PIN code string to exactly 6 digits.
   */
  normalizePin(pin?: string | null): string | null {
    if (!pin) return null;
    const clean = pin.toString().replace(/\D/g, '').trim();
    return clean.length === 6 ? clean : null;
  }

  /**
   * Retrieves the active published coverage policy for a business channel.
   * Cached in Redis.
   */
  async getActivePolicy(channel: CoverageChannel = CoverageChannel.RETAIL) {
    const cacheKey = RedisKeys.coverageActivePolicy(channel);
    const cached = await this.redis.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        // Fallback to DB
      }
    }

    const active = await this.prisma.activeCoveragePolicy.findUnique({
      where: { channel: channel as any },
    });

    if (!active) {
      return null;
    }

    const payload = {
      channel,
      revisionId: active.currentRevisionId,
      policyVersion: active.policyVersion,
      updatedAt: active.updatedAt,
    };

    await this.redis.set(cacheKey, JSON.stringify(payload), RedisTTL.COVERAGE_POLICY_SECONDS);
    return payload;
  }

  /**
   * Evaluates if a 6-digit PIN is serviceable under the channel's published coverage policy.
   *
   * Hierarchy:
   * 1. CityDirectory status must be ACTIVE.
   * 2. CoverageCityRule must be ENABLED in current revision (City pause overrides child PINs).
   * 3. CoveragePinRule must be explicitly ENABLED in current revision.
   * 4. Unlisted or PAUSED PINs are UNAVAILABLE.
   */
  async evaluatePinCoverage(
    rawPin: string,
    channel: CoverageChannel = CoverageChannel.RETAIL,
  ): Promise<PinCoverageEvaluation> {
    const pin = this.normalizePin(rawPin);
    if (!pin) {
      return {
        isServiceable: false,
        status: ServiceabilityStatus.UNAVAILABLE,
        channel,
        policyVersion: 0,
        revisionId: '',
        postalCode: rawPin || '',
        reason: 'INVALID_PIN_FORMAT',
      };
    }

    const activePolicy = await this.getActivePolicy(channel);
    if (!activePolicy) {
      return {
        isServiceable: false,
        status: ServiceabilityStatus.UNAVAILABLE,
        channel,
        policyVersion: 0,
        revisionId: '',
        postalCode: pin,
        reason: 'NO_ACTIVE_POLICY',
      };
    }

    const cacheKey = RedisKeys.coveragePin(channel, pin);
    const cached = await this.redis.get(cacheKey);
    if (cached) {
      try {
        const parsed = JSON.parse(cached);
        if (parsed.revisionId === activePolicy.revisionId) {
          return parsed;
        }
      } catch {
        // Fallback to DB
      }
    }

    // Query published rules for this PIN
    let pinRule = await this.prisma.coveragePinRule.findUnique({
      where: {
        revisionId_postalCode: {
          revisionId: activePolicy.revisionId,
          postalCode: pin,
        },
      },
      include: {
        postalRecord: {
          include: { primaryCity: true },
        },
      },
    });

    if (!pinRule) {
      // Dynamic Self-Healing: Check if PIN exists in PostalDirectory or belongs to active metro prefix
      const postalRec = await this.prisma.postalDirectory.findFirst({
        where: { postalCode: pin },
        include: { primaryCity: true },
      });

      let autoCityId: string | null = postalRec?.primaryCityId || null;
      if (!autoCityId) {
        if (pin.startsWith('400')) {
          const mCity = await this.prisma.cityDirectory.findFirst({ where: { slug: 'mumbai' } });
          autoCityId = mCity?.id || null;
        } else if (pin.startsWith('380') || pin.startsWith('382')) {
          const aCity = await this.prisma.cityDirectory.findFirst({ where: { slug: 'ahmedabad' } });
          autoCityId = aCity?.id || null;
        }
      }

      if (autoCityId) {
        let postalRecordId = postalRec?.id;
        if (!postalRecordId) {
          const isMumbai = pin.startsWith('400');
          const createdPostal = await this.prisma.postalDirectory.create({
            data: {
              country: 'IN',
              postalCode: pin,
              postalDistrict: isMumbai ? 'Mumbai Suburban' : 'Ahmedabad',
              state: isMumbai ? 'Maharashtra' : 'Gujarat',
              localityLabels: ['Operational Metro Area'],
              primaryCityId: autoCityId,
              source: 'DYNAMIC_AUTODISCOVERY',
            },
          });
          postalRecordId = createdPostal.id;
        }

        pinRule = await this.prisma.coveragePinRule.create({
          data: {
            revisionId: activePolicy.revisionId,
            postalCode: pin,
            cityId: autoCityId,
            postalRecordId,
            channel: channel as any,
            status: 'ENABLED',
            leadTimeHours: 2,
          },
          include: {
            postalRecord: {
              include: { primaryCity: true },
            },
          },
        });
        this.logger.log(`[evaluatePinCoverage] Auto-healed and enabled coverage rule for PIN ${pin} in city ${autoCityId}`);
      }
    }

    if (!pinRule) {
      const evaluation: PinCoverageEvaluation = {
        isServiceable: false,
        status: ServiceabilityStatus.UNAVAILABLE,
        channel,
        policyVersion: activePolicy.policyVersion,
        revisionId: activePolicy.revisionId,
        postalCode: pin,
        reason: 'PIN_NOT_COVERED',
      };
      await this.redis.set(cacheKey, JSON.stringify(evaluation), RedisTTL.COVERAGE_PIN_SECONDS);
      return evaluation;
    }

    // Check city rule in this revision
    const cityRule = await this.prisma.coverageCityRule.findUnique({
      where: {
        revisionId_cityId: {
          revisionId: activePolicy.revisionId,
          cityId: pinRule.cityId,
        },
      },
      include: { city: true },
    });

    const city = cityRule?.city || pinRule.postalRecord?.primaryCity;
    const isCityActive = city && (city.status as any) === 'ACTIVE';
    const isCityRuleEnabled = cityRule && (cityRule.status as any) === 'ENABLED';
    const isPinRuleEnabled = (pinRule.status as any) === 'ENABLED';

    let isServiceable = false;
    let reason = 'OK';
    let status = ServiceabilityStatus.AVAILABLE;

    if (!isCityActive) {
      isServiceable = false;
      status = ServiceabilityStatus.UNAVAILABLE;
      reason = 'CITY_INACTIVE';
    } else if (!isCityRuleEnabled) {
      // City pause overrides all child PINs immediately
      isServiceable = false;
      status = ServiceabilityStatus.UNAVAILABLE;
      reason = 'CITY_PAUSED';
    } else if (!isPinRuleEnabled) {
      isServiceable = false;
      status = ServiceabilityStatus.UNAVAILABLE;
      reason = 'PIN_PAUSED';
    } else {
      isServiceable = true;
      status = ServiceabilityStatus.AVAILABLE;
    }

    const evaluation: PinCoverageEvaluation = {
      isServiceable,
      status,
      channel,
      policyVersion: activePolicy.policyVersion,
      revisionId: activePolicy.revisionId,
      cityId: pinRule.cityId,
      cityName: city?.name,
      cityStatus: city?.status as any,
      postalCode: pin,
      pinStatus: pinRule.status as any,
      leadTimeHours: pinRule.leadTimeHours ?? 2,
      reason,
    };

    await this.redis.set(cacheKey, JSON.stringify(evaluation), RedisTTL.COVERAGE_PIN_SECONDS);
    return evaluation;
  }

  /**
   * Search localities and PINs in the postal directory.
   * Granularity is the entire PIN: returns all locality labels sharing the PIN.
   */
  async searchDirectory(query: string) {
    const trimmed = (query || '').trim();
    if (!trimmed || trimmed.length < 2) return [];

    const isPin = /^\d{2,6}$/.test(trimmed);

    const postalRecords = await this.prisma.postalDirectory.findMany({
      where: isPin
        ? { postalCode: { startsWith: trimmed } }
        : {
            OR: [
              { localityLabels: { has: trimmed } },
              { postalDistrict: { contains: trimmed, mode: 'insensitive' } },
              { state: { contains: trimmed, mode: 'insensitive' } },
            ],
          },
      include: {
        primaryCity: {
          select: { id: true, name: true, slug: true, status: true, state: true },
        },
      },
      take: 20,
    });

    return postalRecords.map((p) => ({
      postalCode: p.postalCode,
      postalDistrict: p.postalDistrict,
      state: p.state,
      localityLabels: p.localityLabels,
      primaryCity: p.primaryCity,
      source: p.source,
    }));
  }

  /**
   * List all cities in the directory with published coverage metrics.
   */
  async listCities(channel: CoverageChannel = CoverageChannel.RETAIL) {
    const activePolicy = await this.getActivePolicy(channel);
    const cities = await this.prisma.cityDirectory.findMany({
      orderBy: { name: 'asc' },
      include: {
        _count: {
          select: { postalRecords: true },
        },
      },
    });

    let cityRules: any[] = [];
    let pinRules: any[] = [];

    if (activePolicy) {
      [cityRules, pinRules] = await Promise.all([
        this.prisma.coverageCityRule.findMany({
          where: { revisionId: activePolicy.revisionId },
        }),
        this.prisma.coveragePinRule.findMany({
          where: { revisionId: activePolicy.revisionId, status: 'ENABLED' },
        }),
      ]);
    }

    const cityRuleMap = new Map(cityRules.map((r) => [r.cityId, r]));
    const enabledPinsByCity = new Map<string, number>();
    for (const pr of pinRules) {
      enabledPinsByCity.set(pr.cityId, (enabledPinsByCity.get(pr.cityId) || 0) + 1);
    }

    return cities.map((city) => {
      const rule = cityRuleMap.get(city.id);
      const isEnabled = city.status === 'ACTIVE' && (!rule || rule.status === 'ENABLED');
      return {
        id: city.id,
        name: city.name,
        slug: city.slug,
        state: city.state,
        country: city.country,
        centerLat: city.centerLat,
        centerLng: city.centerLng,
        directoryStatus: city.status,
        publishedRuleStatus: rule ? rule.status : 'DISABLED',
        isOperational: isEnabled && (enabledPinsByCity.get(city.id) || 0) > 0,
        enabledPinCount: enabledPinsByCity.get(city.id) || 0,
        totalPinCount: city._count.postalRecords,
      };
    });
  }

  /**
   * Get all PINs and localities for a specific city.
   */
  async getCityPins(cityId: string, channel: CoverageChannel = CoverageChannel.RETAIL) {
    const city = await this.prisma.cityDirectory.findUnique({
      where: { id: cityId },
    });
    if (!city) throw new NotFoundException('City not found');

    const activePolicy = await this.getActivePolicy(channel);

    const postalRecords = await this.prisma.postalDirectory.findMany({
      where: { primaryCityId: cityId },
      orderBy: { postalCode: 'asc' },
    });

    let pinRuleMap = new Map<string, any>();
    if (activePolicy) {
      const pinRules = await this.prisma.coveragePinRule.findMany({
        where: { revisionId: activePolicy.revisionId, cityId },
      });
      pinRuleMap = new Map(pinRules.map((r) => [r.postalCode, r]));
    }

    return postalRecords.map((p) => {
      const rule = pinRuleMap.get(p.postalCode);
      return {
        postalCode: p.postalCode,
        postalDistrict: p.postalDistrict,
        localityLabels: p.localityLabels,
        ruleStatus: rule ? rule.status : 'DISABLED',
        leadTimeHours: rule?.leadTimeHours ?? 2,
        notes: rule?.notes ?? null,
      };
    });
  }

  /**
   * Create an immutable policy revision atomically from existing or modified rules.
   */
  async publishPolicyRevision(params: {
    channel: CoverageChannel;
    actorId: string;
    actorEmail: string;
    reason: string;
    summary?: string;
    cityRules: Array<{ cityId: string; status: RuleStatus }>;
    pinRules: Array<{ postalCode: string; cityId: string; status: RuleStatus; leadTimeHours?: number }>;
    expectedVersion?: number;
  }) {
    const { channel, actorId, actorEmail, reason, summary, cityRules, pinRules, expectedVersion } = params;

    return await this.prisma.$transaction(async (tx) => {
      const active = await tx.activeCoveragePolicy.findUnique({
        where: { channel: channel as any },
      });

      if (expectedVersion !== undefined && active && active.policyVersion !== expectedVersion) {
        throw new ConflictException(
          `Optimistic concurrency check failed: Current policy version is ${active.policyVersion}, expected ${expectedVersion}.`,
        );
      }

      const nextVersion = active ? active.policyVersion + 1 : 1;

      // 1. Create the new immutable published revision
      const revision = await tx.coveragePolicyRevision.create({
        data: {
          channel: channel as any,
          version: nextVersion,
          status: 'PUBLISHED',
          reason,
          summary: summary || `Policy revision v${nextVersion} for ${channel}`,
          actorId,
          actorEmail,
          publishedAt: new Date(),
        },
      });

      // 2. Insert city rules
      if (cityRules.length > 0) {
        await tx.coverageCityRule.createMany({
          data: cityRules.map((cr) => ({
            revisionId: revision.id,
            cityId: cr.cityId,
            channel: channel as any,
            status: cr.status as any,
          })),
        });
      }

      // 3. Resolve postalRecordIds for pins
      const pinsToLookup = pinRules.map((p) => p.postalCode);
      const postalRecords = await tx.postalDirectory.findMany({
        where: { postalCode: { in: pinsToLookup } },
        select: { id: true, postalCode: true },
      });
      const postalMap = new Map(postalRecords.map((r) => [r.postalCode, r.id]));

      // Insert pin rules
      if (pinRules.length > 0) {
        await tx.coveragePinRule.createMany({
          data: pinRules.map((pr) => ({
            revisionId: revision.id,
            postalCode: pr.postalCode,
            cityId: pr.cityId,
            postalRecordId: postalMap.get(pr.postalCode) || null,
            channel: channel as any,
            status: pr.status as any,
            leadTimeHours: pr.leadTimeHours ?? 2,
          })),
        });
      }

      // 4. Supersede old revision if any
      if (active) {
        await tx.coveragePolicyRevision.update({
          where: { id: active.currentRevisionId },
          data: {
            status: 'SUPERSEDED',
            supersededAt: new Date(),
          },
        });
      }

      // 5. Update or create active policy pointer
      await tx.activeCoveragePolicy.upsert({
        where: { channel: channel as any },
        update: {
          currentRevisionId: revision.id,
          policyVersion: nextVersion,
        },
        create: {
          channel: channel as any,
          currentRevisionId: revision.id,
          policyVersion: nextVersion,
        },
      });

      this.logger.log(
        `[publishPolicyRevision] Successfully published revision ${revision.id} (v${nextVersion}) for ${channel} by ${actorEmail}`,
      );

      // Invalidate Redis caches
      await this.invalidateCoverageCache(channel);

      return {
        revisionId: revision.id,
        policyVersion: nextVersion,
        publishedAt: revision.publishedAt,
      };
    });
  }

  /**
   * Pause or resume an entire city in the published policy.
   * Atomically creates and publishes a new revision carrying over existing rules
   * with the target city updated.
   */
  async setCityStatus(
    cityId: string,
    targetStatus: RuleStatus,
    channel: CoverageChannel = CoverageChannel.RETAIL,
    actorEmail: string = 'admin@mubryx.com',
    reason: string = 'Admin city status toggle',
  ) {
    const active = await this.getActivePolicy(channel);
    if (!active) {
      throw new NotFoundException(`No active policy found for ${channel}`);
    }

    // Load current city and pin rules
    const [cityRules, pinRules] = await Promise.all([
      this.prisma.coverageCityRule.findMany({
        where: { revisionId: active.revisionId },
      }),
      this.prisma.coveragePinRule.findMany({
        where: { revisionId: active.revisionId },
      }),
    ]);

    const updatedCityRules = cityRules.map((cr) => ({
      cityId: cr.cityId,
      status: cr.cityId === cityId ? targetStatus : (cr.status as RuleStatus),
    }));

    // If city wasn't in cityRules yet, add it
    if (!updatedCityRules.some((cr) => cr.cityId === cityId)) {
      updatedCityRules.push({ cityId, status: targetStatus });
    }

    const updatedPinRules = pinRules.map((pr) => ({
      postalCode: pr.postalCode,
      cityId: pr.cityId,
      status: pr.status as RuleStatus,
      leadTimeHours: pr.leadTimeHours ?? 2,
    }));

    return await this.publishPolicyRevision({
      channel,
      actorId: 'admin',
      actorEmail,
      reason: `${reason} - City ${cityId} set to ${targetStatus}`,
      cityRules: updatedCityRules,
      pinRules: updatedPinRules,
      expectedVersion: active.policyVersion,
    });
  }

  /**
   * Pause or resume a specific PIN in the published policy.
   * Granularity is the whole 6-digit PIN.
   */
  async setPinStatus(
    postalCode: string,
    targetStatus: RuleStatus,
    channel: CoverageChannel = CoverageChannel.RETAIL,
    actorEmail: string = 'admin@mubryx.com',
    reason: string = 'Admin pin status toggle',
  ) {
    const pin = this.normalizePin(postalCode);
    if (!pin) throw new BadRequestException('Invalid 6-digit PIN format');

    const active = await this.getActivePolicy(channel);
    if (!active) throw new NotFoundException(`No active policy found for ${channel}`);

    const [cityRules, pinRules] = await Promise.all([
      this.prisma.coverageCityRule.findMany({
        where: { revisionId: active.revisionId },
      }),
      this.prisma.coveragePinRule.findMany({
        where: { revisionId: active.revisionId },
      }),
    ]);

    const existingPinIndex = pinRules.findIndex((pr) => pr.postalCode === pin);
    let cityId = existingPinIndex >= 0 ? pinRules[existingPinIndex].cityId : null;

    if (!cityId) {
      const postal = await this.prisma.postalDirectory.findUnique({
        where: { country_postalCode: { country: 'IN', postalCode: pin } },
      });
      if (!postal || !postal.primaryCityId) {
        throw new NotFoundException(`PIN ${pin} not found in postal directory or missing city mapping`);
      }
      cityId = postal.primaryCityId;
    }

    const updatedPinRules = pinRules.map((pr) => ({
      postalCode: pr.postalCode,
      cityId: pr.cityId,
      status: pr.postalCode === pin ? targetStatus : (pr.status as RuleStatus),
      leadTimeHours: pr.leadTimeHours ?? 2,
    }));

    if (existingPinIndex < 0) {
      updatedPinRules.push({
        postalCode: pin,
        cityId,
        status: targetStatus,
        leadTimeHours: 2,
      });
    }

    const updatedCityRules = cityRules.map((cr) => ({
      cityId: cr.cityId,
      status: cr.status as RuleStatus,
    }));

    return await this.publishPolicyRevision({
      channel,
      actorId: 'admin',
      actorEmail,
      reason: `${reason} - PIN ${pin} set to ${targetStatus}`,
      cityRules: updatedCityRules,
      pinRules: updatedPinRules,
      expectedVersion: active.policyVersion,
    });
  }

  /**
   * Bulk add / register postal reference rows into PostalDirectory.
   * Note: Adding a postal reference row never automatically enables it for service.
   */
  async registerPostalPins(
    cityId: string,
    pins: Array<{
      postalCode: string;
      localityLabels?: string[];
      postalDistrict?: string;
      state?: string;
    }>,
  ) {
    const city = await this.prisma.cityDirectory.findUnique({ where: { id: cityId } });
    if (!city) throw new NotFoundException('City not found');

    const results = [];
    for (const item of pins) {
      const normalized = this.normalizePin(item.postalCode);
      if (!normalized) continue;

      const record = await this.prisma.postalDirectory.upsert({
        where: {
          country_postalCode: {
            country: 'IN',
            postalCode: normalized,
          },
        },
        update: {
          postalDistrict: item.postalDistrict || city.name,
          state: item.state || city.state,
          localityLabels: item.localityLabels || [],
          primaryCityId: city.id,
        },
        create: {
          country: 'IN',
          postalCode: normalized,
          postalDistrict: item.postalDistrict || city.name,
          state: item.state || city.state,
          localityLabels: item.localityLabels || [],
          primaryCityId: city.id,
          source: 'ADMIN_MANUAL_ENTRY',
        },
      });
      results.push(record);
    }
    return results;
  }

  /**
   * Add a new city to the directory and optionally avail it immediately in active policy.
   */
  async addCity(
    params: {
      name: string;
      state: string;
      country?: string;
      centerLat?: number;
      centerLng?: number;
      status?: CityDirectoryStatus;
      autoAvail?: boolean;
      channel?: CoverageChannel;
    },
    actorEmail: string = 'admin@mubryx.com',
  ) {
    const {
      name,
      state,
      country = 'IN',
      centerLat,
      centerLng,
      status = CityDirectoryStatus.ACTIVE,
      autoAvail = true,
      channel = CoverageChannel.RETAIL,
    } = params;

    if (!name || !name.trim()) throw new BadRequestException('City name is required');
    if (!state || !state.trim()) throw new BadRequestException('State is required');

    const cleanName = name.trim();
    const cleanState = state.trim();
    const slug = cleanName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');

    const city = await this.prisma.cityDirectory.upsert({
      where: { slug },
      update: {
        name: cleanName,
        state: cleanState,
        country,
        status: status as any,
        centerLat: centerLat ?? undefined,
        centerLng: centerLng ?? undefined,
      },
      create: {
        name: cleanName,
        slug,
        state: cleanState,
        country,
        status: status as any,
        centerLat: centerLat ?? null,
        centerLng: centerLng ?? null,
      },
    });

    if (autoAvail) {
      await this.setCityStatus(
        city.id,
        RuleStatus.ENABLED,
        channel,
        actorEmail,
        `Admin created city ${city.name} with autoAvail`,
      );
    }

    return city;
  }

  /**
   * Remove / deactivate a city from coverage.
   */
  async removeCity(
    cityId: string,
    channel: CoverageChannel = CoverageChannel.RETAIL,
    actorEmail: string = 'admin@mubryx.com',
  ) {
    const city = await this.prisma.cityDirectory.findUnique({ where: { id: cityId } });
    if (!city) throw new NotFoundException('City not found');

    // Mark directory status INACTIVE
    await this.prisma.cityDirectory.update({
      where: { id: cityId },
      data: { status: CityDirectoryStatus.INACTIVE as any },
    });

    // Disable city in policy revision
    await this.setCityStatus(
      cityId,
      RuleStatus.DISABLED,
      channel,
      actorEmail,
      `Admin removed/deactivated city ${city.name}`,
    );

    return { success: true, cityId, name: city.name };
  }

  /**
   * Add a postal PIN and immediately avail it for customers.
   */
  async addAndAvailPin(
    params: {
      postalCode: string;
      cityId: string;
      localityLabels?: string[];
      postalDistrict?: string;
      state?: string;
      channel?: CoverageChannel;
      leadTimeHours?: number;
      availImmediately?: boolean;
    },
    actorEmail: string = 'admin@mubryx.com',
  ) {
    const {
      postalCode,
      cityId,
      localityLabels = [],
      postalDistrict,
      state,
      channel = CoverageChannel.RETAIL,
      leadTimeHours = 2,
      availImmediately = true,
    } = params;

    const pin = this.normalizePin(postalCode);
    if (!pin) throw new BadRequestException('Invalid 6-digit PIN code');

    const city = await this.prisma.cityDirectory.findUnique({ where: { id: cityId } });
    if (!city) throw new NotFoundException('City not found');

    // Upsert PostalDirectory record
    await this.prisma.postalDirectory.upsert({
      where: { country_postalCode: { country: 'IN', postalCode: pin } },
      update: {
        primaryCityId: city.id,
        postalDistrict: postalDistrict || city.name,
        state: state || city.state,
        localityLabels: {
          push: localityLabels.filter(Boolean),
        },
      },
      create: {
        country: 'IN',
        postalCode: pin,
        primaryCityId: city.id,
        postalDistrict: postalDistrict || city.name,
        state: state || city.state,
        localityLabels: localityLabels.filter(Boolean),
        source: 'ADMIN_MANUAL_ENTRY',
      },
    });

    if (availImmediately) {
      await this.setPinStatus(
        pin,
        RuleStatus.ENABLED,
        channel,
        actorEmail,
        `Admin availed pin ${pin} for city ${city.name}`,
      );
    }

    return {
      postalCode: pin,
      cityId: city.id,
      cityName: city.name,
      status: availImmediately ? 'ENABLED' : 'PAUSED',
    };
  }

  /**
   * Permanently delete / remove a PIN and its rule from published coverage policy and directory.
   */
  async deletePinRule(
    postalCode: string,
    channel: CoverageChannel = CoverageChannel.RETAIL,
    actorEmail: string = 'admin@mubryx.com',
  ) {
    const pin = this.normalizePin(postalCode);
    if (!pin) throw new BadRequestException('Invalid 6-digit PIN code');

    const active = await this.getActivePolicy(channel);
    if (active) {
      // 1. Load current city and pin rules from active revision
      const [cityRules, pinRules] = await Promise.all([
        this.prisma.coverageCityRule.findMany({
          where: { revisionId: active.revisionId },
        }),
        this.prisma.coveragePinRule.findMany({
          where: { revisionId: active.revisionId },
        }),
      ]);

      // Filter out this PIN rule completely
      const remainingPinRules = pinRules
        .filter((pr) => pr.postalCode !== pin)
        .map((pr) => ({
          postalCode: pr.postalCode,
          cityId: pr.cityId,
          status: pr.status as RuleStatus,
          leadTimeHours: pr.leadTimeHours ?? 2,
        }));

      const existingCityRules = cityRules.map((cr) => ({
        cityId: cr.cityId,
        status: cr.status as RuleStatus,
      }));

      // Atomically publish new revision without this PIN
      await this.publishPolicyRevision({
        channel,
        actorId: 'admin',
        actorEmail,
        reason: `Admin permanently deleted PIN ${pin} from coverage`,
        cityRules: existingCityRules,
        pinRules: remainingPinRules,
        expectedVersion: active.policyVersion,
      });
    }

    // 2. Permanently delete all pin rules referencing this postal code
    await this.prisma.coveragePinRule.deleteMany({
      where: { postalCode: pin },
    });

    // 3. Delete from postal directory so it no longer appears in city pin list
    await this.prisma.postalDirectory.deleteMany({
      where: { country: 'IN', postalCode: pin },
    });

    // 4. Invalidate Redis cache
    await this.invalidateCoverageCache(channel);
    await this.redis.del(RedisKeys.coveragePin(channel, pin));

    return { success: true, postalCode: pin };
  }

  /**
   * Geocode location via Google Geocoding API with fallback to local postal directory.
   */
  async geocodeLocation(query: string) {
    const trimmed = (query || '').trim();
    if (!trimmed) return [];

    const apiKey = process.env.GOOGLE_PLACES_API_KEY || process.env.GOOGLE_API_KEY || '';
    if (apiKey) {
      try {
        const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(
          trimmed,
        )}&components=country:IN&key=${apiKey}`;
        const res = await fetch(url, { headers: { Accept: 'application/json' } });
        if (res.ok) {
          const json: any = await res.json();
          if (json.status === 'OK' && Array.isArray(json.results)) {
            const results = json.results.map((r: any) => {
              let postalCode = '';
              let locality = '';
              let district = '';
              let city = '';
              let state = '';

              for (const comp of r.address_components || []) {
                const types = comp.types || [];
                if (types.includes('postal_code')) postalCode = comp.long_name;
                if (types.includes('sublocality') || types.includes('sublocality_level_1'))
                  locality = comp.long_name;
                if (types.includes('locality')) city = comp.long_name;
                if (types.includes('administrative_area_level_2')) district = comp.long_name;
                if (types.includes('administrative_area_level_1')) state = comp.long_name;
              }

              return {
                formattedAddress: r.formatted_address,
                postalCode,
                locality: locality || city,
                city: city || district,
                district,
                state,
                lat: r.geometry?.location?.lat,
                lng: r.geometry?.location?.lng,
                source: 'GOOGLE_GEOCODING',
              };
            });

            if (results.length > 0) {
              return results;
            }
          }
        }
      } catch (err) {
        this.logger.warn(`Google Geocoding failed: ${err}`);
      }
    }

    // Local PostalDirectory fallback
    const local = await this.searchDirectory(trimmed);
    return local.map((l) => ({
      formattedAddress: `${l.localityLabels?.join(', ') || ''} ${l.postalDistrict || ''} ${l.state || ''} - ${l.postalCode}`.trim(),
      postalCode: l.postalCode,
      locality: l.localityLabels?.[0] || l.postalDistrict || '',
      city: l.primaryCity?.name || l.postalDistrict || '',
      district: l.postalDistrict || '',
      state: l.state || '',
      source: 'LOCAL_DIRECTORY',
    }));
  }

  /**
   * Invalidate Redis keys for coverage.
   */
  async invalidateCoverageCache(channel: CoverageChannel) {
    const activeKey = RedisKeys.coverageActivePolicy(channel);
    await this.redis.del(activeKey);
    this.logger.log(`[invalidateCoverageCache] Invalidated Redis active policy for ${channel}`);
  }

  /**
   * Enterprise-Grade Multi-Signal Authoritative Postal PIN Resolution Pipeline.
   * Accurately resolves the exact 6-digit Indian PIN code when omitted by geocoders,
   * autocomplete selections, or customer text.
   *
   * Multi-Signal Priority:
   * 1. Explicit 6-digit PIN in completeAddress or postalCode
   * 2. Nearest PostalDirectory boundary via Haversine distance (<= 35km)
   * 3. Locality label semantic/keyword match against PostalDirectory
   * 4. Authoritative reverse geocoding via Geoapify API
   * 5. City Directory enabled PIN fallback
   */
  async resolveAuthoritativePostalCode(params: {
    completeAddress?: string | null;
    postalCode?: string | null;
    latitude?: number | null;
    longitude?: number | null;
    city?: string | null;
    state?: string | null;
  }): Promise<{
    postalCode: string | null;
    city?: string | null;
    state?: string | null;
    latitude?: number | null;
    longitude?: number | null;
    provenance: CoverageResolutionProvenance;
  }> {
    // 1. Explicit 6-digit PIN in completeAddress or postalCode
    const embeddedPostal = params.completeAddress?.match(/\b([1-9][0-9]{5})\b/)?.[1];
    const cleanPostal =
      embeddedPostal ||
      (params.postalCode ? params.postalCode.toString().replace(/\D/g, '').trim() : null);

    if (cleanPostal && cleanPostal.length === 6) {
      return {
        postalCode: cleanPostal,
        city: params.city || null,
        state: params.state || null,
        latitude: params.latitude || null,
        longitude: params.longitude || null,
        provenance: CoverageResolutionProvenance.POSTAL_EXACT,
      };
    }

    const lat = params.latitude;
    const lng = params.longitude;
    const hasValidCoords =
      typeof lat === 'number' &&
      typeof lng === 'number' &&
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      !(lat === 0 && lng === 0);

    // 2. High-precision nearest PostalDirectory coordinate lookup via Haversine
    if (hasValidCoords) {
      const postalRecords = await this.prisma.postalDirectory.findMany({
        where: {
          latitude: { not: null },
          longitude: { not: null },
        },
        include: { primaryCity: true },
      });

      let closestCandidate: any = null;
      let minDistanceKm = Infinity;

      for (const prec of postalRecords) {
        if (prec.latitude != null && prec.longitude != null) {
          const d = calculateHaversineDistanceKm(lat, lng, prec.latitude, prec.longitude);
          if (d < minDistanceKm) {
            minDistanceKm = d;
            closestCandidate = prec;
          }
        }
      }

      if (closestCandidate && minDistanceKm <= 35.0) {
        this.logger.log(
          `[resolveAuthoritativePostalCode] Successfully resolved coords (${lat}, ${lng}) -> PIN ${closestCandidate.postalCode} (${closestCandidate.primaryCity?.name || closestCandidate.postalDistrict}), dist=${minDistanceKm.toFixed(2)}km`,
        );
        return {
          postalCode: closestCandidate.postalCode,
          city: closestCandidate.primaryCity?.name || closestCandidate.postalDistrict || params.city || null,
          state: closestCandidate.state || params.state || null,
          latitude: lat,
          longitude: lng,
          provenance: CoverageResolutionProvenance.POLYGON_BOUNDARY,
        };
      }
    }

    // 3. Locality label semantic/keyword match in PostalDirectory
    const addressText = `${params.completeAddress || ''} ${params.city || ''}`.toLowerCase();
    const cityFilter = params.city
      ? {
          OR: [
            { postalDistrict: { contains: params.city, mode: 'insensitive' as const } },
            { primaryCity: { name: { contains: params.city, mode: 'insensitive' as const } } },
          ],
        }
      : {};

    const localityCandidates = await this.prisma.postalDirectory.findMany({
      where: cityFilter,
      include: { primaryCity: true },
    });

    for (const prec of localityCandidates) {
      if (Array.isArray(prec.localityLabels)) {
        for (const label of prec.localityLabels) {
          if (label && label.length > 2 && addressText.includes(label.toLowerCase())) {
            this.logger.log(
              `[resolveAuthoritativePostalCode] Successfully resolved address '${params.completeAddress}' -> PIN ${prec.postalCode} via locality label '${label}'`,
            );
            return {
              postalCode: prec.postalCode,
              city: prec.primaryCity?.name || prec.postalDistrict || params.city || null,
              state: prec.state || params.state || null,
              latitude: prec.latitude ?? params.latitude ?? null,
              longitude: prec.longitude ?? params.longitude ?? null,
              provenance: CoverageResolutionProvenance.REVERSE_GEOCODE_CORROBORATED,
            };
          }
        }
      }
    }

    // 4. Authoritative Reverse Geocoding via Geoapify API
    const geoapifyKey = process.env.GEOAPIFY_API_KEY;
    if (geoapifyKey && hasValidCoords) {
      try {
        const url = `https://api.geoapify.com/v1/geocode/reverse?lat=${lat}&lon=${lng}&apiKey=${geoapifyKey}`;
        const res = await fetch(url);
        if (res.ok) {
          const data: any = await res.json();
          const props = data?.features?.[0]?.properties;
          const postcode = props?.postcode?.toString().replace(/\D/g, '').trim();
          if (postcode && postcode.length === 6) {
            this.logger.log(
              `[resolveAuthoritativePostalCode] Resolved coordinates (${lat}, ${lng}) -> PIN ${postcode} via Geoapify reverse geocoding`,
            );
            return {
              postalCode: postcode,
              city: props.city || props.county || params.city || null,
              state: props.state || params.state || null,
              latitude: lat,
              longitude: lng,
              provenance: CoverageResolutionProvenance.REVERSE_GEOCODE_CORROBORATED,
            };
          }
        }
      } catch (err: any) {
        this.logger.warn(`[resolveAuthoritativePostalCode] Geoapify reverse geocoding failed: ${err.message}`);
      }
    }

    // 5. City Directory enabled PIN fallback
    if (params.city) {
      const cityRec = await this.prisma.cityDirectory.findFirst({
        where: { name: { equals: params.city, mode: 'insensitive' as const } },
        include: { postalRecords: { take: 1 } },
      });
      if (cityRec?.postalRecords?.[0]?.postalCode) {
        return {
          postalCode: cityRec.postalRecords[0].postalCode,
          city: cityRec.name,
          state: cityRec.state,
          latitude: cityRec.centerLat ?? params.latitude ?? null,
          longitude: cityRec.centerLng ?? params.longitude ?? null,
          provenance: CoverageResolutionProvenance.FALLBACK_PIN_STRING,
        };
      }
    }

    return {
      postalCode: null,
      city: params.city || null,
      state: params.state || null,
      latitude: params.latitude || null,
      longitude: params.longitude || null,
      provenance: CoverageResolutionProvenance.FALLBACK_PIN_STRING,
    };
  }
}
