/**
 * Parts catalogue, end to end on the real server and a real PostgreSQL:
 * CSV import (twice, all-or-nothing), job-specific part lists for retail
 * booking items and B2B work orders, server-side applicability checks,
 * idempotent writes, measured quantities, verification before billing, and
 * what the admin sees on the booking / work order.
 */
import * as fs from 'fs';
import * as path from 'path';

import { importPartFamilies } from '../../src/modules/parts-catalog/part-family-import';
import {
  BASE,
  BUSINESS_ORIGIN,
  call,
  cookieFrom,
  logMark,
  makeTechnician,
  makeUserToken,
  onboardBody,
  otpFor,
  prisma,
  startStack,
  stopStack,
  uniq,
} from './b2b-harness';

jest.setTimeout(300_000);

const CSV_PATH = path.resolve(__dirname, '../../prisma/data/part-families.csv');
const CSV = fs.readFileSync(CSV_PATH, 'utf8');

/** The service categories the catalogue CSV refers to (slugs are the contract). */
const CATEGORIES: [string, string][] = [
  ['ac-repair', 'AC Repair'],
  ['washing-machine', 'Washing Machine'],
  ['refrigerator', 'Refrigerator'],
  ['plumbing', 'Plumbing'],
  ['water-purifier', 'Water Purifier'],
  ['electrician', 'Electrician'],
  ['water-dispenser', 'Water Dispenser'],
  ['geyser-repair', 'Geyser Repair'],
  ['microwave', 'Microwave'],
  ['air-cooler', 'Air Cooler'],
  ['tv-repair', 'TV Repair'],
  ['home-cleaning', 'Home Cleaning'],
];

const d = (r: { json: any }) => (r.json && 'data' in r.json && 'success' in r.json ? r.json.data : r.json);
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

type Tech = { technicianId: string; userId: string; token: string };
let admin: { userId: string; token: string };
const cat: Record<string, string> = {};
let vrvSub: string;
const svc: Record<string, string> = {};

async function usageCounts() {
  const [bsp, b2b, inv, invTx] = await Promise.all([
    prisma.bookingSparePart.count(),
    prisma.b2bJobPart.count(),
    prisma.booking.count({ where: { invoiceNumber: { not: null } } }),
    prisma.inventoryTransaction.count(),
  ]);
  return { bsp, b2b, inv, invTx };
}

/** All pages of a catalogue search. */
async function allEntries(get: (cursor?: string) => Promise<any>) {
  const out: any[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 20; i++) {
    const page = await get(cursor);
    out.push(...page.items);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return out;
}

beforeAll(async () => {
  await startStack();
  admin = await makeUserToken('ADMIN');
  for (const [slug, name] of CATEGORIES) {
    const c = await prisma.category.upsert({ where: { slug }, update: {}, create: { slug, name } });
    cat[slug] = c.id;
  }
  vrvSub = (
    await prisma.subCategory.upsert({
      where: { slug: 'vrv-ac' },
      update: {},
      create: { slug: 'vrv-ac', name: 'VRV / VRF AC', categoryId: cat['ac-repair'] },
    })
  ).id;
  const mk = async (key: string, categorySlug: string, subCategoryId?: string) => {
    svc[key] = (
      await prisma.service.create({
        data: {
          categoryId: cat[categorySlug],
          subCategoryId: subCategoryId ?? null,
          title: `${key} ${uniq('svc')}`,
          description: 'd',
          price: 500,
        },
      })
    ).id;
  };
  await mk('ac', 'ac-repair');
  await mk('vrv', 'ac-repair', vrvSub);
  await mk('wm', 'washing-machine');
  await mk('wd', 'water-dispenser');
  await mk('cooler', 'air-cooler');
  await mk('clean', 'home-cleaning');
});

afterAll(async () => {
  await stopStack();
});

// ─── 0. Before the import (fresh database) ─────────────────────────────────

describe('before the catalogue is imported', () => {
  it('the technician is told the list is not loaded (not an empty list), and can still type a part', async () => {
    if (await prisma.partCategoryMap.count()) {
      // Shared test database already holds the catalogue; this case needs a fresh one.
      console.warn('skipped: catalogue already imported in this database');
      return;
    }
    const t = await makeTechnician('TASK_BASED');
    const customer = await prisma.user.create({ data: { phone: `6${Date.now().toString().slice(-9)}` } });
    const b = await prisma.booking.create({
      data: {
        bookingNumber: uniq('BK'),
        customerId: customer.id,
        idempotencyKey: uniq('idem'),
        snapshotLabel: 'Home',
        snapshotAddress: 'x',
        subtotal: 500,
        tax: 90,
        totalAmount: 590,
        status: 'SERVICE_STARTED',
        technicianId: t.technicianId,
        items: {
          create: {
            serviceId: svc.ac,
            serviceTitleSnapshot: 'ac',
            unitPrice: 500,
            lineTotal: 500,
            status: 'SERVICE_STARTED',
            technicianId: t.technicianId,
          },
        },
      },
      include: { items: true },
    });
    const r = await call('GET', `/technicians/bookings/${b.id}/items/${b.items[0].id}/parts`, {
      bearer: t.token,
      origin: null,
    });
    expect(r.status).toBe(200);
    expect(d(r)).toMatchObject({ available: false, items: [], nextCursor: null });
    expect(d(r).reason).toMatch(/not loaded/);
    const typed = await call('POST', `/technicians/bookings/${b.id}/spare-parts`, {
      bearer: t.token,
      origin: null,
      body: { bookingItemId: b.items[0].id, name: 'Capacitor 45 uF', quantity: 1 },
    });
    expect(typed.status).toBe(200);
    expect(d(typed)).toMatchObject({ status: 'PENDING_VERIFICATION', unitPrice: 0 });
  });
});

// ─── 1. Import ─────────────────────────────────────────────────────────────

describe('catalogue import', () => {
  it('rejects a bad file without writing anything', async () => {
    const before = await prisma.partMaster.count();
    const header = CSV.split(/\r?\n/)[0];
    const bad = [
      header,
      'FAM-AAAAAAAAAAAA,x,ac-repair,AC,,,AIR_CONDITIONER,Indoor,Valid one,,part,each,,,,,DRAFT',
      'FAM-BBBBBBBBBBBB,x,ac-repair,AC,,,AIR_CONDITIONER,Indoor,Bad unit,,part,litre,,,,,DRAFT',
      'FAM-CCCCCCCCCCCC,x,no-such-category,X,,,,Indoor,Unknown category,,part,each,,,,,DRAFT',
      'FAM-DDDDDDDDDDDD,x,washing-machine,WM,y,vrv-ac,,Drum,Wrong parent,,part,each,,,,,DRAFT',
      'FAM-AAAAAAAAAAAA,x,ac-repair,AC,,,,Indoor,Duplicate key,,part,each,,,,,DRAFT',
    ].join('\n');
    const r = await importPartFamilies(prisma, bad, { apply: true });
    expect(r.applied).toBe(false);
    expect(r.rejected).toBe(5);
    const reasons = r.rejections.map((x) => x.reason).join(' | ');
    expect(reasons).toMatch(/unit "litre"/);
    expect(reasons).toMatch(/no-such-category/);
    expect(reasons).toMatch(/does not belong to category "washing-machine"/);
    expect(reasons).toMatch(/appears more than once/);
    expect(await prisma.partMaster.count()).toBe(before);
    await expect(importPartFamilies(prisma, 'a,b\n1,2', { apply: true })).rejects.toThrow(/header does not match/);
  });

  it('imports all 700 families; a second run adds nothing; no usage, bills or stock', async () => {
    const usage = await usageCounts();
    const first = await importPartFamilies(prisma, CSV, { apply: true });
    expect(first).toMatchObject({ rows: 700, rejected: 0, applied: true });
    expect(first.inserted + first.updated + first.unchanged).toBe(700);
    expect(first.byUnit).toEqual({ each: 681, m: 17, kg: 2 });
    expect(first.byCategory['ac-repair/vrv-ac']).toBe(20);
    const parts = await prisma.partMaster.count();
    const maps = await prisma.partCategoryMap.count();

    const second = await importPartFamilies(prisma, CSV, { apply: true });
    expect(second).toMatchObject({ rows: 700, inserted: 0, updated: 0, unchanged: 700, rejected: 0 });
    expect(await prisma.partMaster.count()).toBe(parts);
    expect(await prisma.partCategoryMap.count()).toBe(maps);
    expect(await usageCounts()).toEqual(usage);

    const families = await prisma.partMaster.count({ where: { kind: 'FAMILY', familyKey: { startsWith: 'FAM-' } } });
    expect(families).toBeGreaterThanOrEqual(700);
    const sample = await prisma.partMaster.findUniqueOrThrow({ where: { familyKey: 'FAM-3208051AB4B1' } });
    expect(sample).toMatchObject({ name: 'Indoor fan motor', approvalState: 'DRAFT', unit: 'each', aliases: ['IDU motor'] });
    expect((sample.importSource as any).serviceCategoryId).toBe('0b134137-26ca-482c-b92d-89aab6bd347e');
  });
});

// ─── 2. Retail ─────────────────────────────────────────────────────────────

describe('retail bookings', () => {
  let tA: Tech; // AC technician
  let tB: Tech; // washing-machine technician
  let tC: Tech; // takes over the AC item later
  let bookingId: string;
  const item: Record<string, string> = {};

  const techCall = (t: Tech, method: string, p: string, body?: any) =>
    call(method, `/technicians/bookings${p}`, { bearer: t.token, origin: null, body });
  const search = (t: Tech, itemId: string, q = '', cursor?: string) =>
    techCall(
      t,
      'GET',
      `/${bookingId}/items/${itemId}/parts?limit=50${q ? `&q=${encodeURIComponent(q)}` : ''}${cursor ? `&cursor=${cursor}` : ''}`,
    );
  /** Imported families only (approved variants made by this or an earlier run also list, correctly). */
  const families = async (t: Tech, itemId: string) => (await entries(t, itemId)).filter((e) => e.kind === 'FAMILY');
  const entries = async (t: Tech, itemId: string, q = '') =>
    allEntries(async (c) => {
      const r = await search(t, itemId, q, c);
      expect(r.status).toBe(200);
      return d(r);
    });
  const family = (key: string) => prisma.partMaster.findUniqueOrThrow({ where: { familyKey: key } });
  const adminBooking = async () =>
    d(await call('GET', `/admin/bookings/${bookingId}?refresh=true`, { bearer: admin.token, origin: null }));

  beforeAll(async () => {
    [tA, tB, tC] = await Promise.all([
      makeTechnician('TASK_BASED'),
      makeTechnician('TASK_BASED'),
      makeTechnician('TASK_BASED'),
    ]);
    const customer = await prisma.user.create({ data: { phone: `8${Date.now().toString().slice(-9)}`, name: 'Customer' } });
    const b = await prisma.booking.create({
      data: {
        bookingNumber: uniq('BK'),
        customerId: customer.id,
        idempotencyKey: uniq('idem'),
        snapshotLabel: 'Home',
        snapshotAddress: 'Test address',
        subtotal: 1000,
        tax: 180,
        totalAmount: 1180,
        status: 'SERVICE_STARTED',
        technicianId: tA.technicianId,
      },
    });
    bookingId = b.id;
    const mkItem = async (key: string, serviceKey: string, t: Tech) => {
      item[key] = (
        await prisma.bookingItem.create({
          data: {
            bookingId,
            serviceId: svc[serviceKey],
            serviceTitleSnapshot: `${serviceKey} repair`,
            unitPrice: 500,
            lineTotal: 500,
            status: 'SERVICE_STARTED',
            technicianId: t.technicianId,
          },
        })
      ).id;
    };
    await mkItem('ac', 'ac', tA);
    await mkItem('wm', 'wm', tB);
    await mkItem('vrv', 'vrv', tA);
    await mkItem('wd', 'wd', tA);
    await mkItem('cooler', 'cooler', tA);
    await mkItem('clean', 'clean', tA);
  });

  it('each item lists only its own category; VRV-only parts only on the VRV item', async () => {
    const ac = await families(tA, item.ac);
    const vrv = await families(tA, item.vrv);
    const wm = await families(tB, item.wm);
    expect(ac).toHaveLength(89);
    expect(ac.every((e) => e.restrictedTo === null)).toBe(true);
    expect(vrv).toHaveLength(109);
    expect(vrv.filter((e) => e.restrictedTo === 'vrv-ac')).toHaveLength(20);
    expect(wm).toHaveLength(89);
    const acIds = new Set(ac.map((e) => e.id));
    expect(wm.some((e) => acIds.has(e.id))).toBe(false);
    // Deterministic order (name, id) and every entry is draft → verification only.
    // Alphabetical by the database's collation: byte order (C locale) or dictionary order (ICU/OS locale).
    const names = ac.map((e) => e.name);
    const byBytes = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const byDictionary = [...names].sort((a, b) => a.localeCompare(b, 'en'));
    expect([byBytes, byDictionary]).toContainEqual(names);
    expect(ac.every((e) => e.action === 'REQUEST_VERIFICATION' && e.price === null)).toBe(true);
    const page = d(await search(tA, item.ac));
    const acName = (await prisma.category.findUniqueOrThrow({ where: { id: cat['ac-repair'] } })).name;
    expect(page.item).toMatchObject({ id: item.ac, category: acName, subCategory: null });
  });

  it('searches name, alias and part code inside the eligible set only', async () => {
    expect((await entries(tA, item.ac, 'blower')).map((e) => e.name)).toContain('Cross-flow blower wheel');
    expect((await entries(tA, item.ac, 'IDU motor')).map((e) => e.name)).toEqual(['Indoor fan motor']);
    expect((await entries(tA, item.ac, 'fam-3208051ab4b1')).map((e) => e.name)).toEqual(['Indoor fan motor']);
    // A washing-machine word finds nothing on the AC item.
    expect(await entries(tA, item.ac, 'pulsator')).toHaveLength(0);
    expect((await entries(tB, item.wm, 'pulsator')).length).toBeGreaterThan(0);
  });

  it('dispenser and cooler lists stay separate; cleaning-only shows an empty list', async () => {
    const wd = await families(tA, item.wd);
    const cooler = await families(tA, item.cooler);
    expect(wd).toHaveLength(54);
    expect(cooler).toHaveLength(42);
    const wdIds = new Set(wd.map((e) => e.id));
    expect(cooler.some((e) => wdIds.has(e.id))).toBe(false);
    const clean = d(await search(tA, item.clean));
    expect(clean).toMatchObject({ available: true, items: [], nextCursor: null });
  });

  it('a technician cannot list or record on another technician’s item, nor use another category’s part', async () => {
    expect((await search(tA, item.wm)).status).toBe(403);
    const washerPart = (await entries(tB, item.wm))[0];
    const viaOwnItem = await techCall(tA, 'POST', `/${bookingId}/spare-parts`, {
      bookingItemId: item.ac,
      partId: washerPart.id,
      quantity: 1,
    });
    expect(viaOwnItem.status).toBe(422);
    expect(viaOwnItem.json.error).toBe('PART_NOT_APPLICABLE');
    const viaWasherItem = await techCall(tA, 'POST', `/${bookingId}/spare-parts`, {
      bookingItemId: item.wm,
      partId: washerPart.id,
      quantity: 1,
    });
    expect(viaWasherItem.status).toBe(403);
    // A VRV-only part on the standard AC item is refused too.
    const vrvOnly = (await entries(tA, item.vrv)).find((e) => e.restrictedTo === 'vrv-ac');
    const r = await techCall(tA, 'POST', `/${bookingId}/spare-parts`, {
      bookingItemId: item.ac,
      partId: vrvOnly.id,
      quantity: 1,
    });
    expect(r.json.error).toBe('PART_NOT_APPLICABLE');
  });

  it('draft family: recorded for verification, never charged, no SKU invented; admin sees it per item', async () => {
    const parts = await prisma.partMaster.count();
    const fan = await family('FAM-3208051AB4B1');
    const before = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    const r = await techCall(tA, 'POST', `/${bookingId}/spare-parts`, {
      bookingItemId: item.ac,
      partId: fan.id,
      quantity: 1,
      idempotencyKey: uniq('k'),
    });
    expect(r.status).toBe(200);
    expect(d(r)).toMatchObject({
      status: 'PENDING_VERIFICATION',
      unitPrice: 0,
      lineTotal: 0,
      partCode: 'FAM-3208051AB4B1',
      bookingItemId: item.ac,
      technicianId: tA.technicianId,
    });
    const washer = (await entries(tB, item.wm, 'pulsator'))[0];
    expect(
      (
        await techCall(tB, 'POST', `/${bookingId}/spare-parts`, {
          bookingItemId: item.wm,
          partId: washer.id,
          quantity: 1,
        })
      ).status,
    ).toBe(200);
    expect(await prisma.partMaster.count()).toBe(parts);
    // Six items × ₹500; the two pending lines add nothing.
    const after = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(before.totalAmount).toBe(1180);
    expect(after).toMatchObject({ subtotal: 3000, tax: 540, totalAmount: 3540 });

    const adm = await adminBooking();
    const lines = adm.spareParts as any[];
    const acLine = lines.find((l) => l.partCode === 'FAM-3208051AB4B1');
    const wmLine = lines.find((l) => l.name === washer.name);
    expect(acLine).toMatchObject({
      bookingItem: { id: item.ac, serviceTitleSnapshot: 'ac repair' },
      technicianId: tA.technicianId,
      technicianName: 'Dedicated Tech',
      unit: 'each',
      quantity: 1,
      status: 'PENDING_VERIFICATION',
    });
    expect(wmLine).toMatchObject({ bookingItem: { id: item.wm }, technicianId: tB.technicianId });

    // The admin confirms it at an authorised price: now it is billed.
    const ok = await call('POST', `/admin/bookings/${bookingId}/spare-parts/${acLine.id}/decision`, {
      bearer: admin.token,
      origin: null,
      body: { decision: 'CONFIRM', unitPrice: 450 },
    });
    expect(ok.status).toBe(200);
    const bk = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(bk.totalAmount).toBe(Math.round((3000 + 450) * 1.18 * 100) / 100);
    // A second decision on the same line is refused.
    expect(
      (
        await call('POST', `/admin/bookings/${bookingId}/spare-parts/${acLine.id}/decision`, {
          bearer: admin.token,
          origin: null,
          body: { decision: 'REJECT', reason: 'Changed my mind' },
        })
      ).status,
    ).toBe(409);
    const rej = await call('POST', `/admin/bookings/${bookingId}/spare-parts/${wmLine.id}/decision`, {
      bearer: admin.token,
      origin: null,
      body: { decision: 'REJECT', reason: 'No photo of the part' },
    });
    expect(rej.status).toBe(200);
    expect((d(rej).spareParts as any[]).find((l) => l.id === wmLine.id)).toMatchObject({ status: 'REJECTED' });
  });

  it('older apps (free text + typed price) still work, but the typed price is not billed', async () => {
    const before = (await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).totalAmount;
    const r = await techCall(tA, 'POST', `/${bookingId}/spare-parts`, {
      name: 'AC Capacitor 45uF',
      category: 'Capacitor',
      unitPrice: 450,
      quantity: 1,
    });
    expect(r.status).toBe(200);
    expect(d(r)).toMatchObject({ status: 'PENDING_VERIFICATION', unitPrice: 0, requestedUnitPrice: 450 });
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).totalAmount).toBe(before);
  });

  it('approved, priced variants: 1.5 m and 0.35 kg are charged exactly and survive reload', async () => {
    const pipe = await prisma.partMaster.findFirstOrThrow({
      where: { kind: 'FAMILY', unit: 'm', categoryMaps: { some: { categoryId: cat['ac-repair'], scopeKey: '*' } } },
    });
    const gas = await prisma.partMaster.findFirstOrThrow({
      where: { kind: 'FAMILY', unit: 'kg', categoryMaps: { some: { categoryId: cat['ac-repair'] } } },
    });
    const variant = (fam: typeof pipe, code: string, paise: number) =>
      prisma.partMaster.create({
        data: {
          partCode: code,
          name: `${fam.name} ${code}`,
          category: fam.category,
          kind: 'VARIANT',
          familyId: fam.id,
          approvalState: 'APPROVED',
          unit: fam.unit,
          sellingPricePaise: paise,
          oemNumbers: [`OEM-${code}`],
          searchText: `${fam.name} ${code}`.toLowerCase(),
        },
      });
    const pipeV = await variant(pipe, uniq('CU'), 25_000); // ₹250 / m
    const gasV = await variant(gas, uniq('R32'), 240_000); // ₹2,400 / kg
    const listed = await entries(tA, item.ac, pipeV.partCode);
    expect(listed).toEqual([expect.objectContaining({ id: pipeV.id, action: 'RECORD', price: 250, unit: 'm' })]);

    const before = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    const add = (partId: string, quantity: number) =>
      techCall(tA, 'POST', `/${bookingId}/spare-parts`, { bookingItemId: item.ac, partId, quantity });
    const p1 = await add(pipeV.id, 1.5);
    expect(d(p1)).toMatchObject({ status: 'CONFIRMED', quantity: 1.5, unit: 'm', unitPrice: 250, lineTotal: 375 });
    const p2 = await add(gasV.id, 0.35);
    expect(d(p2)).toMatchObject({ status: 'CONFIRMED', quantity: 0.35, unit: 'kg', unitPrice: 2400, lineTotal: 840 });
    // Counted units reject decimals; measured units reject more than 3 decimals.
    expect((await add((await family('FAM-3208051AB4B1')).id, 1.5)).json.error).toBe('INVALID_QUANTITY');
    expect((await add(pipeV.id, 1.2345)).json.error).toBe('INVALID_QUANTITY');

    const reloaded = d(await techCall(tA, 'GET', `/${bookingId}`));
    const mine = (reloaded.spareParts as any[]).filter((l) => [pipeV.id, gasV.id].includes(l.partId));
    expect(mine.map((l) => l.quantity).sort()).toEqual([0.35, 1.5]);
    const after = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    const taxable = Math.round((after.subtotal + 450 + 375 + 840) * 100) / 100;
    expect(after.totalAmount).toBe(Math.round((taxable + Math.round(taxable * 0.18 * 100) / 100) * 100) / 100);
    expect(after.totalAmount).toBeGreaterThan(before.totalAmount);

    // Edit to 2.25 m: ₹562.50. Remove: off the bill, kept on record.
    const ed = await techCall(tA, 'PATCH', `/${bookingId}/spare-parts/${d(p1).id}`, { quantity: 2.25 });
    expect(d(ed)).toMatchObject({ quantity: 2.25, lineTotal: 562.5 });
    expect((await techCall(tA, 'DELETE', `/${bookingId}/spare-parts/${d(p2).id}`)).status).toBe(200);
    const gone = await prisma.bookingSparePart.findUniqueOrThrow({ where: { id: d(p2).id } });
    expect(gone.removedAt).not.toBeNull();
    const reloaded2 = d(await techCall(tA, 'GET', `/${bookingId}`));
    expect((reloaded2.spareParts as any[]).some((l) => l.id === d(p2).id)).toBe(false);
    const final = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    const taxable2 = Math.round((final.subtotal + 450 + 562.5) * 100) / 100;
    expect(final.totalAmount).toBe(Math.round((taxable2 + Math.round(taxable2 * 0.18 * 100) / 100) * 100) / 100);
  });

  it('a replay creates one usage; two separate uses of the same part stay two', async () => {
    const fan = await family('FAM-3208051AB4B1');
    const key = uniq('tap');
    const send = () =>
      techCall(tA, 'POST', `/${bookingId}/spare-parts`, {
        bookingItemId: item.ac,
        partId: fan.id,
        quantity: 1,
        idempotencyKey: key,
      });
    const [a, b] = await Promise.all([send(), send()]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(d(a).id).toBe(d(b).id);
    expect(await prisma.bookingSparePart.count({ where: { bookingId, idempotencyKey: key } })).toBe(1);
    const other = (await entries(tA, item.ac, 'blower'))[0];
    const mismatch = await techCall(tA, 'POST', `/${bookingId}/spare-parts`, {
      bookingItemId: item.ac,
      partId: other.id,
      quantity: 1,
      idempotencyKey: key,
    });
    expect(mismatch.status).toBe(409);
    const second = await techCall(tA, 'POST', `/${bookingId}/spare-parts`, {
      bookingItemId: item.ac,
      partId: fan.id,
      quantity: 1,
      idempotencyKey: uniq('tap'),
    });
    expect(d(second).id).not.toBe(d(a).id);
  });

  it('a former assignee and a closed item cannot add parts', async () => {
    const fan = await family('FAM-3208051AB4B1');
    await prisma.bookingItem.update({ where: { id: item.ac }, data: { technicianId: tC.technicianId } });
    const former = await techCall(tA, 'POST', `/${bookingId}/spare-parts`, {
      bookingItemId: item.ac,
      partId: fan.id,
      quantity: 1,
    });
    expect(former.status).toBe(403);
    expect((await search(tA, item.ac)).status).toBe(403);
    await prisma.bookingItem.update({ where: { id: item.vrv }, data: { status: 'SERVICE_COMPLETED' } });
    const closed = await techCall(tA, 'POST', `/${bookingId}/spare-parts`, {
      bookingItemId: item.vrv,
      partId: fan.id,
      quantity: 1,
    });
    expect(closed.status).toBe(409);
  });

  it('an issued bill never changes: older lines keep their totals', async () => {
    const customer = await prisma.user.create({ data: { phone: `7${Date.now().toString().slice(-9)}` } });
    const billed = await prisma.booking.create({
      data: {
        bookingNumber: uniq('BK'),
        customerId: customer.id,
        idempotencyKey: uniq('idem'),
        snapshotLabel: 'Home',
        snapshotAddress: 'x',
        subtotal: 500,
        tax: 126,
        totalAmount: 826,
        status: 'SERVICE_STARTED',
        technicianId: tA.technicianId,
        invoiceNumber: uniq('INV'),
        items: {
          create: {
            serviceId: svc.ac,
            serviceTitleSnapshot: 'ac',
            unitPrice: 500,
            lineTotal: 500,
            status: 'SERVICE_STARTED',
            technicianId: tA.technicianId,
          },
        },
        spareParts: { create: { name: 'Legacy part', unitPrice: 100, quantity: 2 } },
      },
      include: { items: true, spareParts: true },
    });
    expect(billed.spareParts[0]).toMatchObject({ status: 'CONFIRMED', lineTotal: null, quantity: 2 });
    const r = await techCall(tA, 'POST', `/${billed.id}/spare-parts`, {
      bookingItemId: billed.items[0].id,
      name: 'Anything',
      quantity: 1,
    });
    expect(r.status).toBe(409);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: billed.id } })).totalAmount).toBe(826);
  });
});

// ─── 3. B2B ────────────────────────────────────────────────────────────────

describe('business work orders', () => {
  let t1: Tech;
  let tOther: Tech;
  let cookie: string;
  let jobId: string;

  const tech = (t: Tech, method: string, p: string, body?: any) =>
    call(method, `/technicians/b2b${p}`, { bearer: t.token, origin: null, body });
  async function photo(t: Tech, id: string) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(Buffer.concat([PNG, Buffer.from(uniq('px'))]))], { type: 'image/png' }), 'p.png');
    const r = await fetch(`${BASE}/technicians/b2b/jobs/${id}/photos?kind=PART`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${t.token}` },
      body: form,
    });
    const json: any = await r.json();
    return json?.data ?? json;
  }

  beforeAll(async () => {
    const onboard = async () => {
      const body = onboardBody();
      const r = await call('POST', '/admin/b2b/organizations', { body, bearer: admin.token, origin: null });
      expect(r.status).toBe(201);
      return { body, org: r.json.data.organization };
    };
    const A = await onboard();
    const B = await onboard();
    await prisma.b2bBranch.updateMany({
      where: { organizationId: { in: [A.org.id, B.org.id] } },
      data: { isPinCovered: true },
    });
    [t1, tOther] = await Promise.all([makeTechnician('JOB_BASED'), makeTechnician('JOB_BASED')]);
    for (const [org, t] of [
      [A.org.id, t1],
      [B.org.id, tOther],
    ] as const) {
      const r = await call('POST', `/admin/b2b/organizations/${org}/technicians`, {
        bearer: admin.token,
        origin: null,
        body: { technicianIds: [t.technicianId] },
      });
      expect(r.status).toBe(200);
    }
    // Business owner signs in (password, then OTP).
    const o = await prisma.b2bOrganization.findUniqueOrThrow({ where: { id: A.org.id }, select: { ownerMemberId: true } });
    const s1 = await call('POST', '/b2b/auth/login', {
      body: { mode: 'USER_ID', identifier: A.body.loginId, password: A.body.password },
    });
    const mark = logMark();
    await call('POST', '/b2b/auth/member-challenge', {
      body: { challengeToken: s1.json.challengeToken, memberId: o.ownerMemberId },
    });
    const otp = await otpFor(A.body.owner.phone, mark);
    const v = await call('POST', '/b2b/auth/verify', {
      body: { challengeToken: s1.json.challengeToken, memberId: o.ownerMemberId, otp },
    });
    cookie = cookieFrom(v.setCookie);
    const wo = await fetch(`${BASE}/b2b/work-orders`, {
      method: 'POST',
      headers: {
        Origin: BUSINESS_ORIGIN,
        Cookie: cookie,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': `wo_${uniq('k')}`,
      },
      body: JSON.stringify({
        branchId: A.org.branches[0].id,
        serviceId: svc.vrv,
        issueSummary: 'VRV indoor unit in the lobby is not cooling',
      }),
    }).then((r) => r.json());
    jobId = wo.id;
    expect((await tech(t1, 'POST', `/jobs/${jobId}/accept`, {})).status).toBe(200);
    const biz = await call('GET', `/b2b/work-orders/${jobId}`, { cookie });
    const start = await tech(t1, 'POST', `/jobs/${jobId}/start`, { otp: biz.json.job.codes.startOtp });
    expect(start.status).toBe(200);
  });

  it('lists the job’s category parts (VRV included) and nothing for another business’s technician', async () => {
    const list = await allEntries(async (c) => {
      const r = await tech(t1, 'GET', `/jobs/${jobId}/parts/catalog?limit=50${c ? `&cursor=${c}` : ''}`);
      expect(r.status).toBe(200);
      return d(r);
    });
    // 109 families, plus the approved variants of category-wide AC families made above.
    expect(list.filter((e) => e.kind === 'FAMILY')).toHaveLength(109);
    expect(list.filter((e) => e.kind === 'VARIANT').every((e) => e.action === 'RECORD' && e.price === null)).toBe(true);
    const page = d(await tech(t1, 'GET', `/jobs/${jobId}/parts/catalog?q=refnet`));
    const sub = await prisma.subCategory.findUniqueOrThrow({ where: { id: vrvSub } });
    const acName = (await prisma.category.findUniqueOrThrow({ where: { id: cat['ac-repair'] } })).name;
    expect(page.job).toMatchObject({ category: acName, subCategory: sub.name });
    expect(page.items.map((e: any) => e.restrictedTo)).toContain('vrv-ac');
    expect((await tech(tOther, 'GET', `/jobs/${jobId}/parts/catalog`)).status).toBe(404);
  });

  it('records a photographed catalogue part once (replay-safe); admin sees it and must verify before billing', async () => {
    const motor = (await prisma.partMaster.findUniqueOrThrow({ where: { familyKey: 'FAM-3208051AB4B1' } })).id;
    const ph = await photo(t1, jobId);
    const key = uniq('tap');
    const body = { partId: motor, quantity: 1, photoId: ph.id, serialNumber: 'SN-1', idempotencyKey: key };
    const [a, b] = await Promise.all([
      tech(t1, 'POST', `/jobs/${jobId}/parts`, body),
      tech(t1, 'POST', `/jobs/${jobId}/parts`, body),
    ]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(await prisma.b2bJobPart.count({ where: { workOrderId: jobId, idempotencyKey: key } })).toBe(1);
    const line = (d(a).parts as any[]).find((p) => p.partCode === 'FAM-3208051AB4B1');
    expect(line).toMatchObject({
      name: 'Indoor fan motor',
      unit: 'pcs',
      quantity: 1,
      status: 'PENDING_VERIFICATION',
      serialNumber: 'SN-1',
      photoUrl: expect.any(String),
    });
    // Another business's technician cannot add to it.
    expect((await tech(tOther, 'POST', `/jobs/${jobId}/parts`, { ...body, idempotencyKey: uniq('tap') })).status).toBe(404);
    // A washer part on this AC job is refused by the server.
    const washer = await prisma.partMaster.findFirstOrThrow({
      where: { kind: 'FAMILY', categoryMaps: { some: { categoryId: cat['washing-machine'] } } },
    });
    const wrong = await tech(t1, 'POST', `/jobs/${jobId}/parts`, {
      partId: washer.id,
      quantity: 1,
      photoId: (await photo(t1, jobId)).id,
    });
    expect(wrong.json.error).toBe('PART_NOT_APPLICABLE');
    // Measured material: 0.35 kg, typed (free text → verification).
    const gas = await tech(t1, 'POST', `/jobs/${jobId}/parts`, {
      name: 'R32 refrigerant top-up',
      quantity: 0.35,
      unit: 'kg',
      photoId: (await photo(t1, jobId)).id,
    });
    expect(gas.status).toBe(201);
    expect((d(gas).parts as any[]).find((p) => p.name === 'R32 refrigerant top-up')).toMatchObject({ quantity: 0.35, unit: 'kg' });
    expect((await tech(t1, 'PUT', `/jobs/${jobId}/parts/none`, { noPartsUsed: true })).json.error).toBe('PARTS_RECORDED');

    const adm = async () => d(await call('GET', `/admin/b2b/work-orders/${jobId}`, { bearer: admin.token, origin: null }));
    const before = await adm();
    expect(before.job.partsBilling).toEqual({ billable: 0, pendingVerification: 2, removedOrRejected: 0 });
    const adminLine = (before.job.parts as any[]).find((p) => p.id === line.id);
    expect(adminLine).toMatchObject({ technicianName: 'Dedicated Tech', partCode: 'FAM-3208051AB4B1', photoUrl: expect.any(String) });
    const ok = await call('POST', `/admin/b2b/work-orders/${jobId}/parts/${line.id}/decision`, {
      bearer: admin.token,
      origin: null,
      body: { decision: 'CONFIRM' },
    });
    expect(ok.status).toBe(200);
    expect((await adm()).job.partsBilling).toEqual({ billable: 1, pendingVerification: 1, removedOrRejected: 0 });
    // The business view is unchanged in shape: no verification fields.
    const biz = await call('GET', `/b2b/work-orders/${jobId}`, { cookie });
    const bizLine = (biz.json.job.parts as any[]).find((p) => p.id === line.id);
    expect(bizLine.status).toBeUndefined();
    expect(bizLine.partId).toBeUndefined();
  });
});
