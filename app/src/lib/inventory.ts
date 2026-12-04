import type { Prisma } from "@/generated/prisma/client";

export type StockMovementType = "in" | "out" | "adjustment";

export const STOCK_MOVEMENT_LABELS: Record<StockMovementType, string> = {
  in: "Stock In",
  out: "Taken Out",
  adjustment: "Adjustment",
};

/**
 * Stock is measured as well as counted — 0.5 litre of brake fluid, 12.5 kg of
 * grease — so quantities are decimals. Three places is finer than anyone
 * weighs or pours, and rounding to it on every write keeps floating point from
 * leaving 0.30000000000000004 litres on the shelf after 0.1 is taken out three
 * times.
 */
export const QUANTITY_DECIMALS = 3;

export function roundQuantity(quantity: number): number {
  const factor = 10 ** QUANTITY_DECIMALS;
  const rounded = Math.round(quantity * factor) / factor;
  // -0 reads as "-0" in some places; it means nothing.
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** Something that can be moved in or out: a real number above zero. */
export function isValidQuantity(quantity: unknown): quantity is number {
  return typeof quantity === "number" && Number.isFinite(quantity) && roundQuantity(quantity) > 0;
}

/** 0.5, 12, 1,250.75 — no trailing zeros, no float noise. */
export function formatQuantity(quantity: number): string {
  return roundQuantity(quantity).toLocaleString("en-US", {
    maximumFractionDigits: QUANTITY_DECIMALS,
  });
}

export class InsufficientStockError extends Error {
  constructor(itemName: string, available: number, requested: number, unit: string | null) {
    super(
      `Only ${formatQuantity(available)} ${unit || "units"} of ${itemName} in stock (requested ${formatQuantity(requested)})`,
    );
    this.name = "InsufficientStockError";
  }
}

/**
 * Where a part went. Exactly one of these, or none for "somewhere else" — the
 * workshop, the yard, staff PPE — whose cost is then a business expense.
 */
export interface StockDestination {
  truckId?: string | null;
  trailerId?: string | null;
  tripId?: string | null;
  driverId?: string | null;
}

/** True when the stock went to a truck, trailer, trip or driver on record. */
export function hasStockDestination(destination: StockDestination): boolean {
  return Boolean(
    destination.truckId || destination.trailerId || destination.tripId || destination.driverId,
  );
}

/**
 * Turn stock leaving the storeroom into a cost on the thing that got it, or a
 * business expense when nothing on record got it.
 *
 * Nothing in the inventory flow created an expense before this — a grep for
 * "expense" across the whole inventory folder matched nothing — so a $20 brake
 * pad fitted to a truck contributed $0 to that truck's costs, to its category
 * breakdown, to its maintenance spend and to every report. The parts left the
 * shelf and the money left the story.
 *
 * ## No account is debited, deliberately
 *
 * The cash went when the parts were *bought*. Debiting an account again when
 * they are *consumed* would count the same money twice — which is why this
 * writes the expense with `isPaid: true` and never calls
 * `debitAccountForExpense`. The client chose this on 12 Oct. Anyone
 * "fixing" it later should read this paragraph first.
 *
 * Quantity and unit are carried onto the expense, so the truck page can show a
 * supervisor "2 brake pads" without showing them a figure — the same fields
 * the fuel-litres work added in September.
 */
export async function postStockExpense(
  tx: Prisma.TransactionClient,
  params: {
    organizationId: string;
    categoryId: string;
    item: { id: string; name: string; unit: string | null };
    quantity: number;
    unitCost: number;
    date: Date;
    destination: StockDestination;
    reason?: string | null;
  },
) {
  const amount = Math.round(params.unitCost * params.quantity * 100) / 100;

  const expense = await tx.expense.create({
    data: {
      organizationId: params.organizationId,
      categoryId: params.categoryId,
      amount,
      quantity: params.quantity,
      unit: params.item.unit || "units",
      description: `${params.item.name} from stock`,
      notes: params.reason || null,
      date: params.date,
      // The money left when the stock was bought — see the note above.
      isPaid: true,
      paidDate: params.date,
      // One of these, matching the destination, so the existing cost engine
      // (lib/metrics/truck-costs.ts) finds it with the queries it already runs.
      ...(params.destination.truckId
        ? { truckExpenses: { create: { truckId: params.destination.truckId } } }
        : {}),
      ...(params.destination.trailerId
        ? { trailerExpenses: { create: { trailerId: params.destination.trailerId } } }
        : {}),
      ...(params.destination.tripId
        ? { tripExpenses: { create: { tripId: params.destination.tripId } } }
        : {}),
      ...(params.destination.driverId
        ? { driverExpenses: { create: { driverId: params.destination.driverId } } }
        : {}),
      // Nothing named: the cost is the company's, not the fleet's. Marking it
      // as an overhead is what keeps it from being an orphan that counts in the
      // company total and in none of the attribution — the same rule the
      // expense forms enforce.
      isBusinessExpense: !hasStockDestination(params.destination),
    },
  });

  return { expense, amount };
}
