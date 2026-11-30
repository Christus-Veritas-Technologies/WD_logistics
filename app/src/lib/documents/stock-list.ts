import "server-only";

/**
 * The storeroom's stock list, as a document: what is on the shelves now,
 * grouped by the categories the storeroom defined, with what needs reordering
 * called out first.
 *
 * It is not the Inventory Valuation report. That one is admin-only, lives
 * under Reports and is about money over a period. This is the list a
 * supervisor prints to walk the shelves with, so its money columns appear
 * only for someone allowed to see stock value (ACCESS_CONTROL.md: the value
 * breakdown is admin-only).
 */

import {
  createDocument,
  drawHeader,
  drawKpiRow,
  drawNotes,
  drawPeriodLine,
  drawSectionHeading,
  drawTable,
  ensureSpace,
  finalise,
  money,
  shortDate,
  type OrganizationLike,
  type TableColumn,
} from "@/lib/documents/kit";
import { formatQuantity } from "@/lib/inventory";

export interface StockListItem {
  name: string;
  sku: string | null;
  unit: string | null;
  quantity: number;
  minQuantity: number;
  unitCost: number | null;
  location: string | null;
}

export interface StockListGroup {
  /** The category's name, or "Uncategorised". */
  name: string;
  items: StockListItem[];
}

const isLow = (item: StockListItem) => item.quantity <= item.minQuantity;
const value = (item: StockListItem) =>
  Math.round((item.unitCost ?? 0) * item.quantity * 100) / 100;
const qty = (amount: number, unit: string | null) =>
  `${formatQuantity(amount)}${unit ? ` ${unit}` : ""}`;

/**
 * Room for a heading, the table's header and its first few rows (and its
 * total), so a category never starts on the last line of a page with all of
 * its items on the next.
 */
const keepTogether = (rows: number, withFoot: boolean) =>
  6 + 9 + 8.5 * Math.min(Math.max(rows, 1), 3) + (withFoot ? 9 : 0);

export function generateStockListPDF(params: {
  organization: OrganizationLike | null;
  /** In the order the storeroom put its categories, uncategorised last. */
  groups: StockListGroup[];
  showValue: boolean;
  /** Set when the list was narrowed to one category before downloading. */
  scope?: string;
  asOf?: Date;
}): Uint8Array {
  const { groups, showValue } = params;
  const asOf = params.asOf ?? new Date();
  const items = groups.flatMap((group) => group.items);
  const low = items.filter(isLow);
  const totalValue = items.reduce((sum, item) => sum + value(item), 0);

  const ctx = createDocument({
    organization: params.organization,
    orientation: "landscape",
    title: params.scope ? `Stock list — ${params.scope}` : "Stock list",
  });

  drawHeader(ctx, { title: "Stock List", date: asOf });
  drawPeriodLine(
    ctx,
    params.scope
      ? `Stock on hand as at ${shortDate(asOf)} · category: ${params.scope}`
      : `Stock on hand as at ${shortDate(asOf)} · all categories`,
  );

  drawKpiRow(ctx, [
    { label: "Items", value: String(items.length) },
    { label: "Categories", value: String(groups.length) },
    {
      label: "At or below minimum",
      value: String(low.length),
      tone: low.length > 0 ? "danger" : "green",
    },
    ...(showValue ? [{ label: "Stock value", value: money(totalValue) }] : []),
  ]);

  // ---- What needs reordering, first: it is why most people print this ----
  if (low.length > 0) {
    ensureSpace(ctx, keepTogether(low.length, false));
    drawSectionHeading(ctx, "Needs reordering");
    drawTable(
      ctx,
      [
        { header: "Item", key: "name" },
        { header: "Category", key: "category" },
        { header: "In stock", key: "quantity", align: "right" },
        { header: "Minimum", key: "minQuantity", align: "right" },
        { header: "Short by", key: "short", align: "right" },
        { header: "Location", key: "location" },
      ],
      groups.flatMap((group) =>
        group.items.filter(isLow).map((item) => ({
          name: item.name,
          category: group.name,
          quantity: qty(item.quantity, item.unit),
          minQuantity: qty(item.minQuantity, item.unit),
          // "At or below": an item exactly at its minimum is short by nothing
          // yet, and saying "0" is more honest than inventing a shortfall.
          short: qty(Math.max(0, item.minQuantity - item.quantity), item.unit),
          location: item.location ?? "—",
        })),
      ),
    );
  }

  // ---- One table per category ----
  const columns: TableColumn[] = [
    { header: "Item", key: "name" },
    { header: "SKU", key: "sku" },
    { header: "In stock", key: "quantity", align: "right" },
    { header: "Minimum", key: "minQuantity", align: "right" },
    { header: "Status", key: "status" },
    { header: "Location", key: "location" },
    ...(showValue
      ? ([
          { header: "Unit cost", key: "unitCost", align: "right" },
          { header: "Value", key: "value", align: "right" },
        ] satisfies TableColumn[])
      : []),
  ];

  if (groups.length === 0) {
    drawSectionHeading(ctx, "Stock");
    drawTable(ctx, columns, [], { emptyMessage: "No items in stock." });
  }

  for (const group of groups) {
    const groupValue = group.items.reduce((sum, item) => sum + value(item), 0);
    ensureSpace(ctx, keepTogether(group.items.length, showValue));
    drawSectionHeading(
      ctx,
      `${group.name} · ${group.items.length} ${group.items.length === 1 ? "item" : "items"}`,
    );
    drawTable(
      ctx,
      columns,
      group.items.map((item) => ({
        name: item.name,
        sku: item.sku ?? "—",
        quantity: qty(item.quantity, item.unit),
        minQuantity: qty(item.minQuantity, item.unit),
        status: item.quantity <= 0 ? "Out of stock" : isLow(item) ? "Low" : "In stock",
        location: item.location ?? "—",
        unitCost: item.unitCost === null ? "—" : money(item.unitCost),
        value: money(value(item)),
      })),
      showValue
        ? { footByKey: { name: `${group.name} total`, value: money(groupValue) } }
        : undefined,
    );
  }

  drawNotes(
    ctx,
    "About this list",
    "Quantities are what the system holds at the moment of download, in each " +
      "item's own unit, and may be fractional (0.5 litre). An item is flagged " +
      "when it is at or below the minimum set on it." +
      (showValue
        ? " Value is quantity times the item's current unit cost; an item with " +
          "no cost recorded values at nothing."
        : ""),
  );

  return finalise(ctx, { note: "Stock List" });
}
