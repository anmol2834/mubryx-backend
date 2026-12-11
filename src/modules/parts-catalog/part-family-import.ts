/**
 * Part-family catalogue import (CSV → part_masters + part_category_maps).
 *
 * Repeatable and all-or-nothing:
 *  - validates the header, keys, units, states, categories (by slug, in the
 *    destination database) and subcategory restrictions before writing;
 *  - matches existing records only by familyKey / partCode, never by name;
 *  - on existing records updates only the imported descriptive fields and
 *    keeps partCode, OEM numbers, prices, approval, inventory and
 *    compatibility data untouched;
 *  - writes nothing when a row is rejected (apply fails with the report);
 *  - a second run of the same file reports every row unchanged and writes
 *    nothing.
 * The import never touches job usage, invoices or stock.
 */
import { createHash, randomUUID } from 'crypto';

import type { PrismaClient } from '../../generated/prisma/client';

export const FAMILY_COLUMNS = [
  'familyKey',
  'serviceCategoryId',
  'serviceCategorySlug',
  'serviceCategoryName',
  'subCategoryIdRestriction',
  'subCategorySlugRestriction',
  'existingApplianceEnum',
  'subsystem',
  'familyName',
  'searchAlias',
  'itemKind',
  'unit',
  'applicableDesign',
  'selectionChecks',
  'referenceKeys',
  'evidenceLevel',
  'approvalState',
] as const;

export type FamilyRow = Record<(typeof FAMILY_COLUMNS)[number], string>;

export const PART_UNITS = ['each', 'm', 'kg'] as const;
const STATES = ['DRAFT', 'APPROVED', 'RETIRED'] as const;
const APPLIANCES = [
  'AIR_CONDITIONER',
  'WASHING_MACHINE',
  'REFRIGERATOR',
  'GEYSER',
  'MICROWAVE_OVEN',
  'WATER_PURIFIER',
  'TELEVISION',
  'AIR_COOLER',
  'OTHER',
];
const KEY_RE = /^FAM-[0-9A-F]{12}$/;

export interface ImportRejection {
  line: number;
  familyKey: string;
  reason: string;
}

export interface ImportReport {
  mode: 'dry-run' | 'apply';
  file: string;
  rows: number;
  inserted: number;
  updated: number;
  unchanged: number;
  rejected: number;
  rejections: ImportRejection[];
  notes: string[];
  byCategory: Record<string, number>;
  byUnit: Record<string, number>;
  /** Job usage / billing / stock rows before and after (apply only). */
  untouched?: Record<string, { before: number; after: number }>;
  applied: boolean;
}

// ─── CSV ────────────────────────────────────────────────────────────────────

/** RFC 4180 CSV (quoted fields, doubled quotes, CRLF/LF, optional BOM). */
export function parseCsv(text: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
  }
  if (quoted) throw new Error('CSV ends inside a quoted field.');
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// ─── Mapping ────────────────────────────────────────────────────────────────

const clean = (v: string | undefined) => (v ?? '').trim();
const orNull = (v: string) => (v === '' ? null : v);

export function aliasesOf(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[;|]/)
        .map((a) => a.trim())
        .filter(Boolean),
    ),
  ];
}

export function searchTextOf(p: {
  name: string;
  aliases: string[];
  partCode: string;
  oemNumbers?: string[];
}): string {
  return [p.name, ...p.aliases, p.partCode, ...(p.oemNumbers ?? [])]
    .join(' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

interface Planned {
  row: FamilyRow;
  line: number;
  categoryId: string;
  subCategoryId: string | null;
  fields: {
    name: string;
    category: string;
    unit: string;
    aliases: string[];
    subsystem: string | null;
    itemKind: string | null;
    applicableDesign: string | null;
    selectionChecks: string | null;
    referenceKeys: string | null;
    evidenceLevel: string | null;
    importSource: FamilyRow;
    importHash: string;
  };
}

function plan(
  row: FamilyRow,
  line: number,
  categoryId: string,
  subCategoryId: string | null,
): Planned {
  const name = clean(row.familyName);
  const aliases = aliasesOf(row.searchAlias);
  const fields = {
    name,
    // part_masters.category is a free grouping label; families use subsystem.
    category: clean(row.subsystem) || 'General',
    unit: clean(row.unit),
    aliases,
    subsystem: orNull(clean(row.subsystem)),
    itemKind: orNull(clean(row.itemKind)),
    applicableDesign: orNull(clean(row.applicableDesign)),
    selectionChecks: orNull(clean(row.selectionChecks)),
    referenceKeys: orNull(clean(row.referenceKeys)),
    evidenceLevel: orNull(clean(row.evidenceLevel)),
    importSource: row,
  };
  const importHash = createHash('sha256')
    .update(JSON.stringify({ ...fields, categoryId, subCategoryId }))
    .digest('hex');
  return { row, line, categoryId, subCategoryId, fields: { ...fields, importHash } };
}

// ─── Import ─────────────────────────────────────────────────────────────────

export async function importPartFamilies(
  prisma: PrismaClient,
  csvText: string,
  opts: { apply: boolean; file?: string },
): Promise<ImportReport> {
  const report: ImportReport = {
    mode: opts.apply ? 'apply' : 'dry-run',
    file: opts.file ?? '(inline)',
    rows: 0,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    rejected: 0,
    rejections: [],
    notes: [],
    byCategory: {},
    byUnit: {},
    applied: false,
  };
  const reject = (line: number, familyKey: string, reason: string) =>
    report.rejections.push({ line, familyKey: familyKey || '(blank)', reason });

  const table = parseCsv(csvText);
  if (!table.length) throw new Error('The CSV file is empty.');
  const header = table[0].map((h) => h.trim());
  const missing = FAMILY_COLUMNS.filter((c) => !header.includes(c));
  const extra = header.filter((h) => !(FAMILY_COLUMNS as readonly string[]).includes(h));
  const dupCols = header.filter((h, i) => header.indexOf(h) !== i);
  if (missing.length || extra.length || dupCols.length) {
    throw new Error(
      `CSV header does not match. Missing: ${missing.join(', ') || 'none'}; unexpected: ${
        extra.join(', ') || 'none'
      }; duplicated: ${dupCols.join(', ') || 'none'}.`,
    );
  }

  const rows: { row: FamilyRow; line: number }[] = [];
  table.slice(1).forEach((cells, i) => {
    const line = i + 2;
    if (cells.length !== header.length) {
      reject(line, cells[header.indexOf('familyKey')] ?? '', `has ${cells.length} fields, expected ${header.length}`);
      return;
    }
    const row = Object.fromEntries(header.map((h, j) => [h, cells[j]])) as FamilyRow;
    rows.push({ row, line });
  });
  report.rows = table.length - 1;

  // Destination categories, resolved by slug (CSV IDs are source references).
  const catSlugs = [...new Set(rows.map((r) => clean(r.row.serviceCategorySlug)).filter(Boolean))];
  const subSlugs = [...new Set(rows.map((r) => clean(r.row.subCategorySlugRestriction)).filter(Boolean))];
  const [cats, subs] = await Promise.all([
    prisma.category.findMany({ where: { slug: { in: catSlugs } }, select: { id: true, slug: true, isActive: true } }),
    prisma.subCategory.findMany({
      where: { slug: { in: subSlugs } },
      select: { id: true, slug: true, categoryId: true },
    }),
  ]);
  const catBySlug = new Map(cats.map((c) => [c.slug, c]));
  const subBySlug = new Map(subs.map((s) => [s.slug, s]));
  for (const c of cats) if (!c.isActive) report.notes.push(`Category "${c.slug}" exists but is inactive.`);

  // Duplicate keys and duplicate (scope, name) within the file.
  const keyCount = new Map<string, number>();
  const nameCount = new Map<string, number>();
  for (const { row } of rows) {
    const k = clean(row.familyKey);
    keyCount.set(k, (keyCount.get(k) ?? 0) + 1);
    const n = `${clean(row.serviceCategorySlug)}|${clean(row.subCategorySlugRestriction)}|${clean(row.familyName).toLowerCase()}`;
    nameCount.set(n, (nameCount.get(n) ?? 0) + 1);
  }

  const planned: Planned[] = [];
  let sourceIdDiffers = 0;
  for (const { row, line } of rows) {
    const key = clean(row.familyKey);
    const problems: string[] = [];
    if (!KEY_RE.test(key)) problems.push('familyKey must look like FAM-XXXXXXXXXXXX');
    if ((keyCount.get(key) ?? 0) > 1) problems.push('familyKey appears more than once');
    if (!clean(row.familyName)) problems.push('familyName is empty');
    else if (clean(row.familyName).length > 120) problems.push('familyName is longer than 120 characters');
    const n = `${clean(row.serviceCategorySlug)}|${clean(row.subCategorySlugRestriction)}|${clean(row.familyName).toLowerCase()}`;
    if ((nameCount.get(n) ?? 0) > 1) problems.push('the same familyName appears twice in this category scope');
    if (!(PART_UNITS as readonly string[]).includes(clean(row.unit)))
      problems.push(`unit "${row.unit}" is not one of ${PART_UNITS.join(', ')}`);
    if (!(STATES as readonly string[]).includes(clean(row.approvalState)))
      problems.push(`approvalState "${row.approvalState}" is not one of ${STATES.join(', ')}`);
    const appliance = clean(row.existingApplianceEnum);
    if (appliance && !APPLIANCES.includes(appliance)) problems.push(`existingApplianceEnum "${appliance}" is unknown`);

    const cat = catBySlug.get(clean(row.serviceCategorySlug));
    if (!clean(row.serviceCategorySlug)) problems.push('serviceCategorySlug is empty');
    else if (!cat) problems.push(`service category "${row.serviceCategorySlug}" does not exist in this database`);
    let subId: string | null = null;
    const subSlug = clean(row.subCategorySlugRestriction);
    if (subSlug) {
      const sub = subBySlug.get(subSlug);
      if (!sub) problems.push(`subcategory "${subSlug}" does not exist in this database`);
      else if (cat && sub.categoryId !== cat.id)
        problems.push(`subcategory "${subSlug}" does not belong to category "${row.serviceCategorySlug}"`);
      else subId = sub.id;
    } else if (clean(row.subCategoryIdRestriction)) {
      problems.push('subCategoryIdRestriction is set without subCategorySlugRestriction');
    }
    if (problems.length) {
      reject(line, key, problems.join('; '));
      continue;
    }
    if (cat && clean(row.serviceCategoryId) && clean(row.serviceCategoryId) !== cat.id) sourceIdDiffers++;
    planned.push(plan(row, line, cat!.id, subId));
  }
  if (sourceIdDiffers)
    report.notes.push(
      `${sourceIdDiffers} rows carry a source category ID that differs from this database; matched by slug (source IDs are kept in importSource).`,
    );

  // Existing records: by familyKey, and by partCode (a family's partCode is its key).
  const keys = planned.map((p) => p.row.familyKey.trim());
  const existing = await prisma.partMaster.findMany({
    where: { OR: [{ familyKey: { in: keys } }, { partCode: { in: keys } }] },
    select: {
      id: true,
      partCode: true,
      familyKey: true,
      kind: true,
      approvalState: true,
      importHash: true,
      oemNumbers: true,
      categoryMaps: { select: { categoryId: true, scopeKey: true } },
    },
  });
  const byKey = new Map(existing.map((e) => [e.familyKey ?? e.partCode, e]));

  const toInsert: Planned[] = [];
  const toUpdate: { p: Planned; id: string; oem: string[]; addMap: boolean }[] = [];
  const good: Planned[] = [];
  for (const p of planned) {
    const key = p.row.familyKey.trim();
    const e = byKey.get(key);
    if (!e) {
      toInsert.push(p);
      good.push(p);
      continue;
    }
    if (e.kind !== 'FAMILY' || (e.familyKey && e.familyKey !== key) || e.partCode !== key) {
      reject(p.line, key, `partCode ${key} already belongs to a ${e.kind} record that is not this family; not merged`);
      continue;
    }
    good.push(p);
    const scopeKey = p.subCategoryId ?? '*';
    const hasMap = e.categoryMaps.some((m) => m.categoryId === p.categoryId && m.scopeKey === scopeKey);
    if (e.importHash === p.fields.importHash && hasMap) report.unchanged++;
    else toUpdate.push({ p, id: e.id, oem: e.oemNumbers, addMap: !hasMap });
    if (e.approvalState !== p.row.approvalState.trim())
      report.notes.push(`${key}: kept approval state ${e.approvalState} (file says ${p.row.approvalState.trim()}).`);
  }

  report.rejected = report.rejections.length;
  report.inserted = toInsert.length;
  report.updated = toUpdate.length;
  for (const p of good) {
    const c = p.row.serviceCategorySlug.trim() + (p.subCategoryId ? `/${p.row.subCategorySlugRestriction.trim()}` : '');
    report.byCategory[c] = (report.byCategory[c] ?? 0) + 1;
    report.byUnit[p.fields.unit] = (report.byUnit[p.fields.unit] ?? 0) + 1;
  }
  if (report.inserted + report.updated + report.unchanged + report.rejected !== report.rows)
    throw new Error('Internal reconciliation error: counts do not add up to the number of rows.');

  if (!opts.apply) return report;
  if (report.rejected) {
    report.notes.push('Nothing was written: fix the rejected rows and run again.');
    return report;
  }

  const guard = async () => {
    const [bsp, b2b, inv, invTx, preq] = await Promise.all([
      prisma.bookingSparePart.count(),
      prisma.b2bJobPart.count(),
      prisma.booking.count({ where: { invoiceNumber: { not: null } } }),
      prisma.inventoryTransaction.count(),
      prisma.partRequestItem.count(),
    ]);
    return { booking_spare_parts: bsp, b2b_job_parts: b2b, invoices: inv, inventory_transactions: invTx, part_request_items: preq };
  };
  const before = await guard();

  await prisma.$transaction(
    async (tx) => {
      if (toInsert.length) {
        const rowsNew = toInsert.map((p) => ({ id: randomUUID(), p }));
        await tx.partMaster.createMany({
          data: rowsNew.map(({ id, p }) => ({
            id,
            partCode: p.row.familyKey.trim(),
            familyKey: p.row.familyKey.trim(),
            kind: 'FAMILY' as const,
            approvalState: p.row.approvalState.trim() as (typeof STATES)[number],
            isActive: true,
            ...p.fields,
            importSource: p.fields.importSource as any,
            searchText: searchTextOf({ name: p.fields.name, aliases: p.fields.aliases, partCode: p.row.familyKey.trim() }),
          })),
        });
        await tx.partCategoryMap.createMany({
          data: rowsNew.map(({ id, p }) => ({
            partId: id,
            categoryId: p.categoryId,
            subCategoryId: p.subCategoryId,
            scopeKey: p.subCategoryId ?? '*',
          })),
        });
      }
      for (const u of toUpdate) {
        const key = u.p.row.familyKey.trim();
        await tx.partMaster.update({
          where: { id: u.id },
          data: {
            ...u.p.fields,
            familyKey: key,
            importSource: u.p.fields.importSource as any,
            searchText: searchTextOf({ name: u.p.fields.name, aliases: u.p.fields.aliases, partCode: key, oemNumbers: u.oem }),
          },
        });
        if (u.addMap)
          await tx.partCategoryMap.upsert({
            where: {
              partId_categoryId_scopeKey: {
                partId: u.id,
                categoryId: u.p.categoryId,
                scopeKey: u.p.subCategoryId ?? '*',
              },
            },
            create: {
              partId: u.id,
              categoryId: u.p.categoryId,
              subCategoryId: u.p.subCategoryId,
              scopeKey: u.p.subCategoryId ?? '*',
            },
            update: {},
          });
      }
    },
    { timeout: 120_000, maxWait: 20_000 },
  );

  const after = await guard();
  report.untouched = Object.fromEntries(
    Object.keys(before).map((k) => [k, { before: (before as any)[k], after: (after as any)[k] }]),
  );
  report.applied = true;
  return report;
}
