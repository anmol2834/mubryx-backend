export interface SkillCategoryLike {
  id: string;
  slug?: string | null;
}

export interface TargetServiceCategory {
  categoryId?: string | null;
  parentCategoryId?: string | null;
  categorySlug?: string | null;
}

/**
 * Authoritative strict skill check shared by both TASK_BASED (retail) and
 * JOB_BASED (B2B) dispatch/routing flows.
 *
 * - A technician with an empty skill list NEVER matches any service category.
 * - Matches only when the technician explicitly has the target category ID,
 *   its parent category ID (if hierarchical), or its normalized slug.
 */
export function technicianHasCategorySkill(
  skills: ReadonlyArray<SkillCategoryLike> | null | undefined,
  target: TargetServiceCategory,
): boolean {
  if (!Array.isArray(skills) || skills.length === 0) return false;

  const targetIds = new Set<string>();
  if (target.categoryId) targetIds.add(String(target.categoryId));
  if (target.parentCategoryId) targetIds.add(String(target.parentCategoryId));

  const targetSlug = target.categorySlug
    ? String(target.categorySlug).trim().toLowerCase()
    : null;

  if (targetIds.size === 0 && !targetSlug) return false;

  return skills.some((skill) => {
    if (!skill) return false;
    if (skill.id && targetIds.has(String(skill.id))) return true;
    if (
      targetSlug &&
      skill.slug &&
      String(skill.slug).trim().toLowerCase() === targetSlug
    ) {
      return true;
    }
    return false;
  });
}
