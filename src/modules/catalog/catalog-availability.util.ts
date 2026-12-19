import { BadRequestException } from '@nestjs/common';

export interface PriceValidationResult {
  price: number;
  discountPrice: number | null;
  effectivePrice: number;
  discountPercent: number | null;
}

/**
 * Safely rounds currency amounts to 2 decimal places (INR paise precision).
 */
export function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function toPaise(rupees: number): number {
  return Math.round(rupees * 100);
}

/**
 * Zero-safe effective unit price calculation.
 * Explicitly distinguishes null/undefined (no discount) from 0 (free/100% discounted).
 */
export function effectiveUnitPrice(
  price: number,
  discountPrice?: number | null,
): number {
  if (discountPrice !== null && discountPrice !== undefined && Number.isFinite(discountPrice)) {
    return roundCurrency(discountPrice);
  }
  return roundCurrency(price);
}

export function calculateDiscountPercent(
  price: number,
  discountPrice?: number | null,
): number | null {
  if (discountPrice === null || discountPrice === undefined) return null;
  if (!Number.isFinite(price) || price <= 0) return null;
  if (!Number.isFinite(discountPrice) || discountPrice >= price) return null;
  return Math.round(((price - discountPrice) / price) * 100);
}

function hasAtMostTwoDecimals(value: number): boolean {
  const scaled = value * 100;
  return Math.abs(scaled - Math.round(scaled)) < 1e-6;
}

/**
 * Strictly validates a base price and optional discount price pair.
 * Rejects NaN, Infinity, negative values, >2 decimal places, and discountPrice > price.
 */
export function validatePricePair(
  rawPrice: number,
  rawDiscountPrice?: number | null,
): PriceValidationResult {
  if (typeof rawPrice !== 'number' || !Number.isFinite(rawPrice)) {
    throw new BadRequestException('Base price must be a finite number.');
  }
  if (rawPrice < 0) {
    throw new BadRequestException('Base price cannot be negative.');
  }
  if (!hasAtMostTwoDecimals(rawPrice)) {
    throw new BadRequestException(
      'Base price can have at most 2 decimal places (paise precision).',
    );
  }

  let discountPrice: number | null = null;
  if (rawDiscountPrice !== null && rawDiscountPrice !== undefined) {
    if (typeof rawDiscountPrice !== 'number' || !Number.isFinite(rawDiscountPrice)) {
      throw new BadRequestException('Discounted price must be a finite number.');
    }
    if (rawDiscountPrice < 0) {
      throw new BadRequestException('Discounted price cannot be negative.');
    }
    if (!hasAtMostTwoDecimals(rawDiscountPrice)) {
      throw new BadRequestException(
        'Discounted price can have at most 2 decimal places (paise precision).',
      );
    }
    if (rawDiscountPrice > rawPrice) {
      throw new BadRequestException(
        'Discounted price cannot exceed the base price.',
      );
    }
    discountPrice = roundCurrency(rawDiscountPrice);
  }

  const price = roundCurrency(rawPrice);
  return {
    price,
    discountPrice,
    effectivePrice: effectiveUnitPrice(price, discountPrice),
    discountPercent: calculateDiscountPercent(price, discountPrice),
  };
}

export interface HierarchyNode {
  id: string;
  name?: string;
  title?: string;
  isActive: boolean;
  parentId?: string | null;
}

/**
 * Evaluates effective active state of a node walking up its parentId chain.
 * Protects against cycles using a visited set and bounds depth to prevent runaway walks.
 */
export function resolveChainActive(
  nodeId: string | null | undefined,
  nodeMap: Map<string, HierarchyNode>,
  maxDepth = 8,
): { active: boolean; inactiveNode: HierarchyNode | null; hasCycle: boolean } {
  if (!nodeId) return { active: true, inactiveNode: null, hasCycle: false };
  const visited = new Set<string>();
  let currentId: string | null | undefined = nodeId;
  let depth = 0;

  while (currentId && depth < maxDepth) {
    if (visited.has(currentId)) {
      return { active: false, inactiveNode: null, hasCycle: true };
    }
    visited.add(currentId);
    const node = nodeMap.get(currentId);
    if (!node) {
      return { active: false, inactiveNode: null, hasCycle: false };
    }
    if (!node.isActive) {
      return { active: false, inactiveNode: node, hasCycle: false };
    }
    currentId = node.parentId ?? null;
    depth += 1;
  }

  return { active: true, inactiveNode: null, hasCycle: false };
}

/**
 * Detects whether assigning `proposedParentId` to `entityId` creates a self-reference or cycle.
 */
export function wouldCreateCycle(
  entityId: string,
  proposedParentId: string | null | undefined,
  nodeMap: Map<string, { id: string; parentId?: string | null }>,
  maxDepth = 16,
): boolean {
  if (!proposedParentId) return false;
  if (proposedParentId === entityId) return true;

  const visited = new Set<string>([entityId]);
  let currentId: string | null | undefined = proposedParentId;
  let depth = 0;

  while (currentId && depth < maxDepth) {
    if (visited.has(currentId)) return true;
    visited.add(currentId);
    const node = nodeMap.get(currentId);
    if (!node) return false;
    currentId = node.parentId ?? null;
    depth += 1;
  }
  return false;
}

export interface EffectiveAvailabilityResult {
  effectivelyAvailable: boolean;
  blockedReasons: string[];
}

/**
 * Authoritative effective availability evaluator for any Service record.
 * Checks:
 *  1. Service's own `isActive`
 *  2. Category + all Category ancestors
 *  3. SubCategory (when set) + all SubCategory ancestors
 *  4. Parent Service (when set) + all Parent Service ancestors
 */
export function computeServiceEffectiveAvailability(
  service: {
    id: string;
    isActive: boolean;
    categoryId: string;
    subCategoryId?: string | null;
    parentId?: string | null;
  },
  categoryMap: Map<string, HierarchyNode>,
  subCategoryMap: Map<string, HierarchyNode>,
  serviceParentMap?: Map<string, HierarchyNode>,
): EffectiveAvailabilityResult {
  const blockedReasons: string[] = [];

  if (!service.isActive) {
    blockedReasons.push('Service is individually paused.');
  }

  const catChain = resolveChainActive(service.categoryId, categoryMap);
  if (!catChain.active) {
    if (catChain.hasCycle) {
      blockedReasons.push('Category hierarchy contains a circular reference.');
    } else if (catChain.inactiveNode) {
      const label = catChain.inactiveNode.name || 'Category';
      blockedReasons.push(
        catChain.inactiveNode.id === service.categoryId
          ? `Category "${label}" is paused.`
          : `Ancestor category "${label}" is paused.`,
      );
    } else {
      blockedReasons.push('Assigned category is missing or unavailable.');
    }
  }

  if (service.subCategoryId) {
    const subChain = resolveChainActive(service.subCategoryId, subCategoryMap);
    if (!subChain.active) {
      if (subChain.hasCycle) {
        blockedReasons.push('Subcategory hierarchy contains a circular reference.');
      } else if (subChain.inactiveNode) {
        const label = subChain.inactiveNode.name || 'Subcategory';
        blockedReasons.push(
          subChain.inactiveNode.id === service.subCategoryId
            ? `Subcategory "${label}" is paused.`
            : `Ancestor subcategory "${label}" is paused.`,
        );
      } else {
        blockedReasons.push('Assigned subcategory is missing or unavailable.');
      }
    }
  }

  if (service.parentId && serviceParentMap) {
    const parentChain = resolveChainActive(service.parentId, serviceParentMap);
    if (!parentChain.active) {
      if (parentChain.hasCycle) {
        blockedReasons.push('Service variant hierarchy contains a circular reference.');
      } else if (parentChain.inactiveNode) {
        const label = parentChain.inactiveNode.title || 'Parent service';
        blockedReasons.push(`Parent service "${label}" is paused.`);
      } else {
        blockedReasons.push('Parent service is missing or unavailable.');
      }
    }
  }

  return {
    effectivelyAvailable: blockedReasons.length === 0,
    blockedReasons,
  };
}

/**
 * Builds a strict Prisma where clause for direct-level availability filtering.
 * For deep ancestor checks (>1 level), pair with `computeServiceEffectiveAvailability`.
 */
export function buildEffectiveServiceWhere(): Record<string, any> {
  return {
    isActive: true,
    Category: {
      isActive: true,
      OR: [{ parentId: null }, { parent: { isActive: true } }],
    },
    AND: [
      {
        OR: [
          { subCategoryId: null },
          {
            subCategory: {
              isActive: true,
              OR: [{ parentId: null }, { parent: { isActive: true } }],
            },
          },
        ],
      },
      {
        OR: [{ parentId: null }, { parent: { isActive: true } }],
      },
    ],
  };
}

export function isServiceDirectlyAvailable(service: {
  isActive?: boolean | null;
  Category?: { isActive?: boolean | null; parent?: { isActive?: boolean | null } | null } | null;
  subCategory?: { isActive?: boolean | null; parent?: { isActive?: boolean | null } | null } | null;
  parent?: { isActive?: boolean | null } | null;
} | null | undefined): boolean {
  if (!service || !service.isActive) return false;
  if (service.Category && !service.Category.isActive) return false;
  if (service.Category?.parent && !service.Category.parent.isActive) return false;
  if (service.subCategory && !service.subCategory.isActive) return false;
  if (service.subCategory?.parent && !service.subCategory.parent.isActive) return false;
  if (service.parent && !service.parent.isActive) return false;
  return true;
}
