# Parts catalogue: job-specific spare parts

Technicians see and record only the parts that fit the job in hand: a retail
booking item, or a B2B work order. The server decides what fits and what is
charged. Admin sees every part used: which item, by whom, how many, and when.
Admin also sees whether each part is billed, in the retail booking drawer and
in the B2B work-order drawer (which the B2B billing page uses too).

## What was audited and changed

| Area | Files |
| --- | --- |
| Schema | `prisma/schema.prisma`, migration `20261210100000_parts_catalogue` (additive) |
| Import | `src/modules/parts-catalog/part-family-import.ts`, `prisma/scripts/import-part-families.ts` |
| Shared lookup | `src/modules/parts-catalog/part-catalog.service.ts`, `part-usage.util.ts`, `parts-catalog.module.ts` |
| Retail backend | `technicians/technician-booking.service.ts` + controller, `booking/booking-parts-pricing.service.ts`, `invoice.service.ts`, `pdf-invoice.service.ts`, `estimate-revision.service.ts`, `assignment.service.ts`, `admin/services/admin-bookings.service.ts` + controller |
| B2B backend | `b2b/services/b2b-job.service.ts`, `b2b-work-order-admin.service.ts`, `dto/b2b-job.dto.ts`, `dto/b2b-work-order.dto.ts`, technician + admin controllers, `b2b.module.ts` |
| Technician app | `src/features/parts-catalog/*` (new picker), `features/b2b-jobs/JobSheets.tsx` (part sheet, pinned Add part), `sheet.tsx` (`SheetFrame`), `JobPanes.tsx`, `api.ts`; `screens/JobDetails/*` (retail Add spare part, cards, hook, types) |
| Admin | `components/bookings/BookingSparePartsPanel.tsx`, `app/(dashboard)/bookings/page.tsx`, `app/api/bookings/[id]/spare-parts/[partId]/decision/route.ts`, `components/b2b/service-requests/WorkOrderJobSection.tsx` + `WorkOrderDrawer.tsx`, `lib/b2b-admin.ts` |
| Tests | `test/b2b/parts-catalogue.e2e-spec.ts` (new), `technician-lifecycle.spec.ts` (new providers) |

## Rules

- **Families are not charges.** The 700 imported rows are `FAMILY` entries,
  all `DRAFT`. Choosing a family records a line as `PENDING_VERIFICATION` with
  no price. It is never billed until an admin confirms it (retail: with the
  price per unit).
- **Charged lines.** A line is recorded `CONFIRMED` only for an `APPROVED`,
  active `VARIANT` (or placed `SKU`) that has fitment, i.e. OEM numbers or
  compatibility rows. Retail also needs `sellingPricePaise > 0`, and the price
  is taken from the server, never from the app.
- **B2B pricing stays admin-led.** B2B lines never carry a price. Only
  `CONFIRMED`, not removed lines count in `partsBilling`.
- **Scope.** A job's scope is its service's category (plus parent categories)
  and, if it has one, its subcategory.
  - An entry is eligible when it is mapped category-wide (`scopeKey '*'`) or
    to exactly that subcategory. A variant inherits its family's mapping.
  - VRV-only parts (`vrv-ac`, 20 families) appear only on `vrv-ac` services.
  - There is no `OTHER` cross-match and no fallback to the full catalogue: a
    service without a category returns `available: false` with a reason.
  - Water Dispenser has its own `water-dispenser` category (54 families).
- **Re-checked on every write.** Each add, edit or remove checks the job, the
  item, the assignee and the lock state again, so a part picked on another
  job or item is refused (`PART_NOT_APPLICABLE`).
- **Snapshots.** A line stores name, code, unit, unit price, line total,
  technician id and technician name at the time it was recorded.
  - Issued invoices and lines recorded before this change keep their totals:
    `lineTotal` is null on old rows, and billing falls back to
    unit price × quantity.
  - Bookings with an invoice number, or that are finalized, completed or
    cancelled, refuse changes (409).
- **Quantities.** Counted units take whole numbers. Measured units (m, ft,
  kg, g, l, ml) take up to 3 decimals, e.g. 1.5 m or 0.35 kg. Money is
  computed in paise × thousandths, so 0.35 × ₹2,400 is exactly ₹840.
- **Idempotency.** The app sends an `idempotencyKey`.
  - Unique per booking (retail) and per work order (B2B).
  - A replay returns the same line; two concurrent sends make one line.
  - The same key with a different part returns 409.
  - Using the same part twice with different keys records two separate lines.
- **Removal.** A retail line is soft-removed: `removedAt` is set, the line
  leaves the bill and stays on record. B2B keeps its existing remove-with-reason
  flow.
- **Old apps** that send `{ name, unitPrice, quantity }` still work. The line
  is recorded `PENDING_VERIFICATION`: the typed price is kept as
  `requestedUnitPrice` and is not billed.
- **No stock movement.** Nothing here writes inventory. Stock is not consumed
  twice, because it is not consumed by this flow at all.

## API

Technician (retail, bearer):

- `GET /technicians/bookings/:id/items/:itemId/parts?q&cursor&limit` returns
  `{ item: { id, serviceTitle, category, subCategory }, available, reason, items, nextCursor }`.
  - `limit` is at most 50 (default 30); results are sorted by name, then id;
    `cursor` is the last id.
  - Search matches name, aliases, part code and OEM numbers, with every word
    required.
  - Errors: 403 if the item is someone else's, 404 if it is not on the
    booking, 409 if it is closed.
- `POST /technicians/bookings/:id/spare-parts` takes
  `{ bookingItemId, partId | name, quantity, unit?, idempotencyKey? }`.
  - Responds 200 with the line, including `status`, `unitPrice`, `lineTotal`
    and `partCode`.
- `PATCH /technicians/bookings/:id/spare-parts/:partId { quantity }` and
  `DELETE …/:partId` act on your own lines only.

Technician (B2B):

- `GET /technicians/b2b/jobs/:id/parts/catalog?q&cursor&limit` returns
  `{ job: { id, serviceTitle, category, subCategory }, available, reason, items, nextCursor }`.
- `POST /technicians/b2b/jobs/:id/parts`
  `{ partId | name, quantity, unit?, photoId, partNumber?, serialNumber?, idempotencyKey? }`
  - A photo is still required. "No parts used" and recorded parts still
    exclude each other (`PARTS_RECORDED`).

Admin:

- `POST /admin/bookings/:id/spare-parts/:partId/decision`
  `{ decision: 'CONFIRM', unitPrice }` or `{ decision: 'REJECT', reason }`
  - Recalculates the booking total, writes an audit log entry and returns the
    booking detail.
- `POST /admin/b2b/work-orders/:id/parts/:partId/decision`
  `{ decision, reason? }`
  - Writes an internal event and an audit log entry, notifies the technician,
    and returns the work-order detail with `job.partsBilling`.

Errors use the existing envelope. The `error` field carries a code:
`PART_NOT_APPLICABLE`, `PART_NOT_FOUND`, `CATALOGUE_UNAVAILABLE`,
`ITEM_REQUIRED`, `INVALID_QUANTITY`, `INVALID_UNIT`, `IDEMPOTENCY_MISMATCH`,
`PART_STATE`, `BOOKING_FINAL`.

## Running it on Neon (you run these; nothing has been run on Neon)

1. Apply the pending migrations, in order:
   `20261208100000_b2b_day_reports`, `20261209100000_b2b_part_source_optional`,
   `20261210100000_parts_catalogue`.

   ```
   npx prisma migrate deploy
   ```

2. Dry run of `prisma/data/part-families.csv` (shipped in this repo). It
   writes nothing and lists every rejected row with its line number and reason:

   ```
   npm run parts:import -- --report import-dry-run.json
   ```

   The dry run needs these category slugs to exist:
   - `ac-repair` (with subcategory `vrv-ac`)
   - `washing-machine`, `refrigerator`, `plumbing`, `water-purifier`
   - `electrician`, `water-dispenser`, `geyser-repair`, `microwave`
   - `air-cooler`, `tv-repair`

   If any slug is missing, the dry run rejects that category's rows and exits
   with code 1.

3. Apply. A single transaction: all 700 rows or nothing.

   ```
   npm run parts:import -- --apply --report import-apply.json
   ```

4. Run the same `--apply` command again. It should report
   `inserted 0, updated 0, unchanged 700`.

Until step 3 has run, the parts list is empty. Technicians then see
"The spare-parts list is not loaded on the server yet" rather than an empty
list, can still type a part (recorded for checking), and the server logs a
warning with the import command. This was the cause of "spare parts not
fetching" on 2026-12-10: the migration had been applied on Neon but the
import had not.

A read-only dry run against Neon on 2026-12-10, with a server-enforced
read-only session, reported 700 rows to insert and 0 rejected.
The import was then applied to Neon the same day: 700 families, 700
category links (20 VRV-only); existing spare-part lines, invoices and stock
unchanged.

## Reconciliation (local PostgreSQL)

| Run | Rows | Inserted | Updated | Unchanged | Rejected |
| --- | --- | --- | --- | --- | --- |
| 1st apply | 700 | 700 | 0 | 0 | 0 |
| 2nd apply | 700 | 0 | 0 | 700 | 0 |

- **Units:** each 681, m 17, kg 2.
- **Families per category:**
  - AC: 89 category-wide, plus 20 limited to `vrv-ac`
  - Washing machine 89, refrigerator 77, plumbing 77, water purifier 62,
    electrician 59, water dispenser 54
  - Geyser 45, microwave 45, air cooler 42, TV 41
- **Category maps:** 700.
- **Unchanged by both runs:**
  - `booking_spare_parts`, `b2b_job_parts` (26 before and after)
  - invoices, `inventory_transactions`, `part_request_items`
- **Source fields:** every one of the 700 rows was compared field by field
  against the CSV after the import, and all matched.
- **A file with any bad row is refused whole**, for example an unknown unit,
  an unknown category, a subcategory under the wrong category, or a duplicate
  key. Nothing is written.

What each item lists (families):

| Service | Parts listed |
| --- | --- |
| Standard AC | 89 |
| VRV AC | 109 (89 + 20 VRV-only) |
| Washing machine | 89, none shared with AC |
| Water dispenser | 54 |
| Air cooler | 42, none shared with the dispenser |
| Home cleaning | 0: an empty list, with no fallback |

## Tests

- **`npm run test:e2e` on `test/b2b`:** 82 passed, 1 skipped (a skip that
  predates this work). The new `parts-catalogue.e2e-spec.ts` runs 14 tests:
  - Import twice; a bad file is refused with nothing written.
  - AC and washing machine on one booking: each item sees only its own
    parts. Another technician's item gives 403, and a washer part on the AC
    item gives `PART_NOT_APPLICABLE`.
  - Standard AC vs VRV: VRV-only parts are refused on standard AC.
  - Dispenser, cooler and cleaning-only lists.
  - Draft family: recorded for checking, ₹0, no SKU created. The admin sees it
    per item, confirms at ₹450 and the bill updates. A second decision gives
    409. A rejection is not billed.
  - Old free-text client: the typed price is not billed.
  - Approved variants:
    - 1.5 m at ₹250 = ₹375 and 0.35 kg at ₹2,400 = ₹840, both surviving a
      reload.
    - Decimals on counted units and more than 3 decimals are refused.
    - An edit to 2.25 m gives ₹562.50; a removal leaves the bill.
  - Replay and concurrency: one line; a mismatched key gives 409; two real
    uses make two lines.
  - Reassigned item: the former assignee gets 403. A closed item gives 409.
  - An invoiced booking with an old line keeps its total and refuses changes.
  - B2B:
    - The VRV job lists its own catalogue; another business's technician
      gets 404.
    - A photographed part is recorded once under a concurrent replay.
    - A part from the wrong category is refused.
    - 0.35 kg typed is accepted; "no parts" is blocked.
    - The admin sees the code, technician and photo; `partsBilling` moves
      after confirmation; the business view is unchanged.
- **Unit tests:** 18 of 21 suites pass. `technician-lifecycle.spec` was
  updated for the new providers. The two suites still failing,
  `geo-dispatch.spec` and `booking-matching.spec`, test dispatch radius and
  constants this change does not touch.
- **Technician app harness:** 16 of 16 (isolated Jest + RNTL against the real
  screens).
  - The day report sends no `pendingNote`.
  - The part sheet lists this job's parts, with Add part pinned and sending
    `partId` plus an idempotency key.
  - A retry reuses the key; a different part gets a new one.
  - 1.5 m is accepted and 1.2345 is refused.
  - The list shows error with retry, and an unavailable state without other
    parts.
  - Search, including the no-match state.
- **Typecheck:**
  - Backend, technician app, admin and business web: clean.
  - Lint: the new and changed code is clean. Errors that predate this work
    remain in untouched files.

## Rollback

All schema changes are additive. Usage rows written since the release keep
the job history, so they are never dropped.

1. **App or server only:** redeploy the previous build. Old servers ignore the
   new columns. Old apps keep working against the new server (free text →
   verification).
2. **Remove the imported catalogue but keep usage:** delete only imported
   families that no job used.

   ```sql
   DELETE FROM part_masters p
   WHERE p.kind = 'FAMILY' AND p."familyKey" LIKE 'FAM-%'
     AND NOT EXISTS (SELECT 1 FROM booking_spare_parts b WHERE b."partId" = p.id)
     AND NOT EXISTS (SELECT 1 FROM b2b_job_parts j WHERE j."partId" = p.id)
     AND NOT EXISTS (SELECT 1 FROM part_masters v WHERE v."familyId" = p.id);
   ```

   Category maps go with them (cascade). Families that were used stay, and
   can be set `isActive = false` to hide them from technicians.
3. **Do not drop the new columns** while any line is `PENDING_VERIFICATION`
   or has a decimal quantity. Dropping them would lose what was used and by
   whom. If the columns truly must go, first export
   `booking_spare_parts` / `b2b_job_parts` with the new columns.

## Not done yet

- **No admin screen for variants and prices.** Without one, nothing is
  charged automatically: every imported family is DRAFT, so each line waits
  for an admin check. Approved, priced variants (with `sellingPricePaise` and
  OEM numbers) currently have to be created in the database.
- **Run locally only.** Nothing has been run on Neon, on a device or in a
  browser.
