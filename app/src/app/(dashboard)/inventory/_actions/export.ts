"use server";

/**
 * Downloads the stock list as a PDF, from the inventory page.
 *
 * Admin and supervisor, the same two roles that can open the page. Money is
 * on the document only for a role allowed to see stock value, decided here on
 * the server and never by the button that asked.
 */

import { prisma } from "@/lib/prisma";
import { assertRole } from "@/lib/session";
import { canViewInventoryValue } from "@/lib/permissions";
import { generateStockListPDF, type StockListGroup } from "@/lib/documents/stock-list";

/** The value the list's filter uses for "items with no category". */
const UNCATEGORISED = "__none__";

export async function exportStockListPDF(input?: {
  /** A category id, UNCATEGORISED, or nothing for the whole storeroom. */
  labelId?: string | null;
}) {
  const session = await assertRole(["admin", "supervisor"]);
  const organizationId = session.organizationId;

  try {
    const [organization, labels, items] = await Promise.all([
      prisma.organization.findUnique({ where: { id: organizationId } }),
      prisma.inventoryLabel.findMany({
        where: { organizationId },
        select: { id: true, name: true },
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      }),
      prisma.inventoryItem.findMany({
        where: { organizationId },
        select: {
          name: true,
          sku: true,
          category: true,
          labelId: true,
          unit: true,
          quantity: true,
          minQuantity: true,
          unitCost: true,
          location: true,
        },
        orderBy: { name: "asc" },
      }),
    ]);

    const wanted = input?.labelId || null;
    const scopeLabel =
      wanted === UNCATEGORISED
        ? "Uncategorised"
        : wanted
          ? labels.find((label) => label.id === wanted)?.name
          : undefined;
    if (wanted && !scopeLabel) {
      return { success: false as const, error: "That category no longer exists." };
    }

    // The storeroom's own order, then everything without a category.
    const groups: StockListGroup[] = labels.map((label) => ({ name: label.name, items: [] }));
    const byId = new Map(labels.map((label, index) => [label.id, groups[index]]));
    const uncategorised: StockListGroup = { name: "Uncategorised", items: [] };

    for (const item of items) {
      const group = item.labelId ? byId.get(item.labelId) : undefined;
      (group ?? uncategorised).items.push({
        name: item.name,
        sku: item.sku,
        unit: item.unit,
        quantity: item.quantity,
        minQuantity: item.minQuantity,
        unitCost: item.unitCost,
        location: item.location,
      });
    }
    groups.push(uncategorised);

    const chosen = groups.filter((group) => {
      if (group.items.length === 0) return false;
      if (!wanted) return true;
      return wanted === UNCATEGORISED ? group === uncategorised : group === byId.get(wanted);
    });

    const pdf = generateStockListPDF({
      organization,
      groups: chosen,
      showValue: canViewInventoryValue(session.role),
      scope: scopeLabel,
    });

    const slug = scopeLabel
      ? `-${scopeLabel.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}`
      : "";
    return {
      success: true as const,
      pdf: Buffer.from(pdf).toString("base64"),
      filename: `stock-list${slug}-${new Date().toISOString().split("T")[0]}.pdf`,
    };
  } catch (error) {
    console.error("Failed to export the stock list:", error);
    return { success: false as const, error: "Failed to generate the PDF." };
  }
}
