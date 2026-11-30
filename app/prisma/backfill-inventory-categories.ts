/**
 * Files every inventory item that still carries only the old free-text
 * `category` under a managed stock category (`InventoryLabel`).
 *
 * Managed categories replaced the free text in October, but nothing moved the
 * items that already existed. So a storeroom whose parts were all typed in as
 * "Brakes", "Filters", "Tyres" had no categories at all on the list: no filter
 * tabs, every item "Uncategorised" as far as the filters knew, and the client
 * asked for a way to group items that, in practice, they already had.
 *
 * The derivation: for each organisation, every distinct free-text category
 * (trimmed, inner spaces collapsed, compared without case — "Brakes" and
 * "brakes " are one) becomes a category, reusing an existing one of the same
 * name if there is one, and the items written under it are attached to it. The
 * name kept is the spelling most items used. The free-text column is left as
 * it is, so nothing is lost and the next run can see what it already did.
 *
 * Items that already have a managed category are never touched, even if their
 * free text says something else — someone chose that category on purpose.
 *
 * Run:
 *   bun prisma/backfill-inventory-categories.ts            # dry run, prints the plan
 *   bun prisma/backfill-inventory-categories.ts --apply    # writes it
 *
 * Idempotent: an item that has a category is skipped, and a category that
 * already exists is reused, so a second run finds nothing to do.
 */

import { prisma } from "../src/lib/prisma";

const APPLY = process.argv.includes("--apply");

/** Same tidying the categories dialog applies to a name typed into it. */
function cleanName(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

async function main() {
  const organizations = await prisma.organization.findMany({
    select: { id: true, name: true },
  });

  let totalCreated = 0;
  let totalFiled = 0;
  const unsure: string[] = [];

  for (const org of organizations) {
    const items = await prisma.inventoryItem.findMany({
      where: { organizationId: org.id, labelId: null, category: { not: null } },
      select: { id: true, name: true, category: true },
    });
    if (items.length === 0) continue;

    console.log(`\n=== ${org.name} ===`);

    // Group by the case-insensitive name; remember each spelling's count.
    const groups = new Map<string, { itemIds: string[]; spellings: Map<string, number> }>();
    for (const item of items) {
      const name = cleanName(item.category ?? "");
      if (name.length < 2) {
        // Too short to be a name the dialog would accept. Listed, not guessed.
        if (name.length > 0) unsure.push(`${org.name}: "${item.name}" is filed under "${name}"`);
        continue;
      }
      const key = name.toLowerCase();
      const group = groups.get(key) ?? { itemIds: [] as string[], spellings: new Map<string, number>() };
      group.itemIds.push(item.id);
      group.spellings.set(name, (group.spellings.get(name) ?? 0) + 1);
      groups.set(key, group);
    }

    const existing = await prisma.inventoryLabel.findMany({
      where: { organizationId: org.id },
      select: { id: true, name: true, sortOrder: true },
    });
    const byName = new Map(existing.map((label) => [label.name.toLowerCase(), label]));
    let nextSort = existing.reduce((max, label) => Math.max(max, label.sortOrder), -1) + 1;

    // Alphabetical, so the filter tabs come out in a sensible order.
    const ordered = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));

    for (const [key, group] of ordered) {
      const spelling = [...group.spellings.entries()].sort((a, b) => b[1] - a[1])[0][0];
      const found = byName.get(key);
      const verb = found ? `reuse "${found.name}"` : `create "${spelling}"`;
      console.log(`  ${verb} — ${group.itemIds.length} item(s)`);

      if (!APPLY) {
        if (!found) totalCreated++;
        totalFiled += group.itemIds.length;
        continue;
      }

      await prisma.$transaction(async (tx) => {
        const label =
          found ??
          (await tx.inventoryLabel.create({
            data: { organizationId: org.id, name: spelling, sortOrder: nextSort++ },
            select: { id: true, name: true, sortOrder: true },
          }));
        if (!found) {
          byName.set(key, label);
          totalCreated++;
        }
        // labelId: null again, so an item someone categorised in the meantime
        // keeps their choice.
        const result = await tx.inventoryItem.updateMany({
          where: { id: { in: group.itemIds }, labelId: null },
          data: { labelId: label.id },
        });
        totalFiled += result.count;
      });
    }
  }

  console.log(
    `\n${APPLY ? "Done" : "Dry run"}: ${totalCreated} categor${totalCreated === 1 ? "y" : "ies"} ${
      APPLY ? "created" : "to create"
    }, ${totalFiled} item(s) ${APPLY ? "filed" : "to file"}.`,
  );
  if (unsure.length > 0) {
    console.log("\nLeft alone — file these by hand:");
    for (const line of unsure) console.log(`  ${line}`);
  }
  if (!APPLY) console.log("\nRe-run with --apply to write.");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
