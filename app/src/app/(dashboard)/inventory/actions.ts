"use server";

import { revalidatePath } from "next/cache";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAuth, requireRole } from "@/lib/session";
import { gateChange } from "@/lib/edit-requests/gate";
import { sendPushToUsers } from "@/lib/push";
import { getTierConfig } from "@/lib/notification-tiers";
import {
  InsufficientStockError,
  formatQuantity,
  isValidQuantity,
  postStockExpense,
  roundQuantity,
  type StockDestination,
  type StockMovementType,
} from "@/lib/inventory";
import { handleActionError } from "@/lib/error-messages";

export interface InventoryItemInput {
  name: string;
  sku?: string;
  category?: string;
  unit?: string;
  quantity: number;
  minQuantity?: number;
  unitCost?: number;
  location?: string;
  supplier?: string;
  notes?: string;
  /**
   * Which kind of expense this item's cost is, so taking it out of stock
   * charges the right category without anyone deciding at the shelf.
   */
  defaultExpenseCategoryId?: string | null;
  /**
   * The managed label this item is filed under. Replaces `category`, which
   * was free text and gave one fleet "Brakes", "brakes" and "Brake Parts".
   */
  labelId?: string | null;
}

/** A label has to be this organisation's before it can be stored. */
async function validLabelId(
  organizationId: string,
  labelId: string | null | undefined,
): Promise<boolean> {
  if (!labelId) return true;
  const found = await prisma.inventoryLabel.findFirst({
    where: { id: labelId, organizationId },
    select: { id: true },
  });
  return Boolean(found);
}

/** An expense category has to be this organisation's before it can be stored. */
async function validCategoryId(
  organizationId: string,
  categoryId: string | null | undefined,
): Promise<boolean> {
  if (!categoryId) return true;
  const found = await prisma.expenseCategory.findFirst({
    where: { id: categoryId, organizationId },
    select: { id: true },
  });
  return Boolean(found);
}

/** Push a low-stock alert only when quantity CROSSES the threshold, not on every save while it stays low. */
async function maybeSendLowStockAlert(
  organizationId: string,
  item: { id: string; name: string; quantity: number; minQuantity: number },
  previousQuantity: number | null
) {
  const crossedIntoLowStock =
    item.quantity <= item.minQuantity && (previousQuantity === null || previousQuantity > item.minQuantity);
  if (!crossedIntoLowStock) return;

  const tierConfig = getTierConfig("low_stock");
  if (!tierConfig.channels.includes("webPush")) return;

  const recipients = await prisma.member.findMany({
    where: { organizationId, role: { in: tierConfig.roles } },
    select: { userId: true },
  });

  await sendPushToUsers(recipients.map((r) => r.userId), {
    title: "Low Stock Alert",
    body: `${item.name} is down to ${formatQuantity(item.quantity)} (min: ${formatQuantity(item.minQuantity)})`,
    url: `/inventory/${item.id}`,
    tag: `low-stock-${item.id}`,
  }).catch((err) => console.error("Failed to send low stock alert:", err));
}

/**
 * Reversing a posted cost is not implemented, on purpose.
 *
 * There is no "undo this movement" action in the product — stock is corrected
 * by an adjustment, which is its own movement, and deleting an inventory item
 * is refused while it has allocations. A deleted *item* should not take its
 * cost history with it either: the $40 of pads was still spent.
 *
 * So nothing calls for a reversal yet. When a movement becomes editable, this
 * is the shape it needs: delete the linked expense rather than writing a
 * negative one, because a parts expense has no ledger entry behind it and a
 * storeroom correction should not leave two rows for one tyre. Both
 * `StockMovement.expenseId` and `PartAllocation.expenseId` exist to make that
 * a one-line lookup when the day comes.
 */

async function recordMovement(
  tx: Prisma.TransactionClient,
  data: {
    organizationId: string;
    inventoryItemId: string;
    type: StockMovementType;
    quantity: number;
    quantityBefore: number;
    quantityAfter: number;
    destination?: string;
    reason?: string;
    performedById: string;
    /** Pass explicitly when the caller already knows the cost being applied. */
    unitCost?: number | null;
    /** Where it went, as references rather than the free-text destination. */
    truckId?: string | null;
    trailerId?: string | null;
    tripId?: string | null;
    driverId?: string | null;
    /** The expense this movement posted, so a correction can reverse it. */
    expenseId?: string | null;
  }
) {
  // Stamp the unit cost onto the movement so the money value of a past
  // movement doesn't silently change when the item is repriced later.
  const unitCost =
    data.unitCost !== undefined
      ? data.unitCost
      : (
          await tx.inventoryItem.findUnique({
            where: { id: data.inventoryItemId },
            select: { unitCost: true },
          })
        )?.unitCost ?? null;

  await tx.stockMovement.create({ data: { ...data, unitCost } });
}

/**
 * Atomically removes stock: the conditional updateMany only succeeds if enough
 * stock is still there at write time, so two people taking out the last units
 * at once can't drive quantity negative.
 */
async function decrementStock(
  tx: Prisma.TransactionClient,
  organizationId: string,
  inventoryItemId: string,
  quantity: number
) {
  const item = await tx.inventoryItem.findFirst({ where: { id: inventoryItemId, organizationId } });
  if (!item) throw new Error("Item not found");

  // A hair of tolerance, so taking out exactly what the shelf shows is never
  // refused because the stored double is a rounding error short of it.
  const result = await tx.inventoryItem.updateMany({
    where: { id: inventoryItemId, organizationId, quantity: { gte: quantity - 1e-9 } },
    data: { quantity: { decrement: quantity } },
  });
  if (result.count === 0) {
    throw new InsufficientStockError(item.name, item.quantity, quantity, item.unit);
  }

  const updated = await settleQuantity(tx, inventoryItemId);
  return { before: roundQuantity(updated.quantity + quantity), updated };
}

/**
 * Re-reads an item after an increment or decrement and snaps its quantity to
 * the stored precision. The row is locked by the update that came before it in
 * the same transaction, so nobody else's change can land in between.
 */
async function settleQuantity(tx: Prisma.TransactionClient, inventoryItemId: string) {
  const updated = await tx.inventoryItem.findUniqueOrThrow({ where: { id: inventoryItemId } });
  const settled = Math.max(0, roundQuantity(updated.quantity));
  if (settled === updated.quantity) return updated;
  return tx.inventoryItem.update({
    where: { id: inventoryItemId },
    data: { quantity: settled },
  });
}

function revalidateInventory(itemId?: string) {
  revalidatePath("/inventory");
  if (itemId) revalidatePath(`/inventory/${itemId}`);
}

/**
 * A stock level as typed into the item form: zero or more, rounded to the
 * stored precision. Null when it is not a usable number.
 */
function stockLevel(value: number | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return roundQuantity(value);
}

/** Quantity and reorder level checked and rounded, or the reason they can't be. */
function withStockLevels<T extends Partial<InventoryItemInput>>(
  data: T,
): { ok: true; data: T } | { ok: false; error: string } {
  const quantity = stockLevel(data.quantity);
  const minQuantity = stockLevel(data.minQuantity);
  if (quantity === null) return { ok: false, error: "Quantity must be zero or more" };
  if (minQuantity === null) return { ok: false, error: "Minimum quantity must be zero or more" };
  return {
    ok: true,
    data: {
      ...data,
      ...(quantity !== undefined && { quantity }),
      ...(minQuantity !== undefined && { minQuantity }),
    },
  };
}

const QUANTITY_ERROR = "Quantity must be greater than zero";

export async function createInventoryItem(input: InventoryItemInput) {
  const session = await requireRole(["admin", "supervisor"]);

  const levels = withStockLevels(input);
  if (!levels.ok) return { success: false as const, error: levels.error };
  const data = levels.data;

  try {
    if (!(await validCategoryId(session.organizationId, data.defaultExpenseCategoryId))) {
      return { success: false as const, error: "That expense category no longer exists" };
    }
    if (!(await validLabelId(session.organizationId, data.labelId))) {
      return { success: false as const, error: "That label no longer exists" };
    }
    if (data.sku) {
      const existing = await prisma.inventoryItem.findFirst({
        where: { sku: data.sku, organizationId: session.organizationId },
      });
      if (existing) {
        return { success: false as const, error: "An item with this SKU already exists" };
      }
    }

    const item = await prisma.$transaction(async (tx) => {
      const created = await tx.inventoryItem.create({
        data: {
          ...data,
          minQuantity: data.minQuantity ?? 5,
          organizationId: session.organizationId,
        },
      });

      if (created.quantity > 0) {
        await recordMovement(tx, {
          organizationId: session.organizationId,
          inventoryItemId: created.id,
          type: "in",
          quantity: created.quantity,
          quantityBefore: 0,
          quantityAfter: created.quantity,
          destination: data.supplier || undefined,
          reason: "Opening stock",
          performedById: session.user.id,
        });
      }

      return created;
    });

    await maybeSendLowStockAlert(session.organizationId, item, null);

    revalidateInventory();
    return { success: true as const, item };
  } catch (error) {
    return handleActionError(error, "Failed to create inventory item");
  }
}

export async function updateInventoryItem(id: string, data: Partial<InventoryItemInput>,
  /**
   * Why the change is wanted. Required for anyone but an admin, whose
   * edit becomes a request rather than a write — see lib/edit-requests.
   */
  reason?: string,
) {
  const session = await requireAuth();

  const levels = withStockLevels(data);
  if (!levels.ok) return { success: false as const, error: levels.error };
  data = levels.data;

  // Admins write directly; everyone else's change becomes a request an
  // admin accepts or refuses. Everything below runs either for an admin,
  // or while an approved request is being replayed.
  const gate = await gateChange({
    entityType: "inventory_item",
    entityId: id,
    data: data as unknown as Record<string, unknown>,
    action: "update",
    reason,
  });
  if (!gate.proceed) return gate.response;

  try {
    const item = await prisma.inventoryItem.findFirst({
      where: { id, organizationId: session.organizationId },
    });

    if (!item) {
      return { success: false as const, error: "Item not found" };
    }

    if (!(await validCategoryId(session.organizationId, data.defaultExpenseCategoryId))) {
      return { success: false as const, error: "That expense category no longer exists" };
    }
    if (!(await validLabelId(session.organizationId, data.labelId))) {
      return { success: false as const, error: "That label no longer exists" };
    }

    if (data.sku && data.sku !== item.sku) {
      const existing = await prisma.inventoryItem.findFirst({
        where: { sku: data.sku, organizationId: session.organizationId, NOT: { id } },
      });
      if (existing) {
        return { success: false as const, error: "An item with this SKU already exists" };
      }
    }

    const updatedItem = await prisma.$transaction(async (tx) => {
      const updated = await tx.inventoryItem.update({ where: { id }, data });

      if (data.quantity !== undefined && data.quantity !== item.quantity) {
        await recordMovement(tx, {
          organizationId: session.organizationId,
          inventoryItemId: id,
          type: "adjustment",
          quantity: roundQuantity(Math.abs(data.quantity - item.quantity)),
          quantityBefore: item.quantity,
          quantityAfter: updated.quantity,
          reason: "Quantity corrected via the edit form",
          performedById: session.user.id,
        });
      }

      return updated;
    });

    await maybeSendLowStockAlert(session.organizationId, updatedItem, item.quantity);

    revalidateInventory(id);
    return { success: true as const, item: updatedItem };
  } catch (error) {
    return handleActionError(error, "Failed to update inventory item");
  }
}

export async function takeOutStock(data: {
  inventoryItemId: string;
  quantity: number;
  destination: string;
  reason: string;
  /**
   * Where it went, as a record rather than a sentence. When this names
   * something, the cost of the parts lands on it.
   */
  truckId?: string | null;
  trailerId?: string | null;
  tripId?: string | null;
  driverId?: string | null;
  /**
   * Which expense category the cost posts to. Required when a destination is
   * named — otherwise there is nowhere for the money to land. Pre-filled from
   * the item's own default by the form.
   */
  expenseCategoryId?: string | null;
}) {
  const session = await requireRole(["admin", "supervisor"]);

  const destination = data.destination.trim();
  const reason = data.reason.trim();
  if (!isValidQuantity(data.quantity)) {
    return { success: false as const, error: QUANTITY_ERROR };
  }
  data = { ...data, quantity: roundQuantity(data.quantity) };
  if (!destination) {
    return { success: false as const, error: "Say where the stock is going" };
  }
  if (!reason) {
    return { success: false as const, error: "Say why the stock is being taken out" };
  }

  const going: StockDestination = {
    truckId: data.truckId || null,
    trailerId: data.trailerId || null,
    tripId: data.tripId || null,
    driverId: data.driverId || null,
  };
  const named = Object.values(going).filter(Boolean).length;
  if (named > 1) {
    return {
      success: false as const,
      error: "Stock goes to one place at a time — pick a truck, a trailer, a trip or a driver.",
    };
  }

  try {
    const item = await prisma.inventoryItem.findFirst({
      where: { id: data.inventoryItemId, organizationId: session.organizationId },
      select: { id: true, name: true, unit: true, unitCost: true, defaultExpenseCategoryId: true },
    });
    if (!item) {
      return { success: false as const, error: "Item not found" };
    }

    // The cost only lands somewhere if we know both where it went and what
    // kind of cost it is. Say which is missing rather than silently writing
    // nothing, which is what the old behaviour amounted to.
    //
    // "Somewhere else" — the workshop, staff PPE — used to post nothing at all,
    // so work suits and T-shirts left the shelf and their cost left the books.
    // It now posts a business expense, which needs a category just the same.
    // An item with no unit cost has nothing to post, so it only needs one when
    // a record is named, as before.
    const categoryId = data.expenseCategoryId || item.defaultExpenseCategoryId;
    const priced = (item.unitCost ?? 0) > 0;
    const postCost = Boolean(categoryId) && priced;
    if (!categoryId && (named === 1 || priced)) {
      return {
        success: false as const,
        error:
          "Choose which kind of expense this is, so the cost lands in the right place. The item can carry a default for next time.",
      };
    }

    const { before, updated, posted } = await prisma.$transaction(async (tx) => {
      const result = await decrementStock(tx, session.organizationId, data.inventoryItemId, data.quantity);

      const expense = postCost
        ? await postStockExpense(tx, {
            organizationId: session.organizationId,
            categoryId: categoryId!,
            item,
            quantity: data.quantity,
            unitCost: item.unitCost!,
            date: new Date(),
            destination: going,
            reason,
          })
        : null;

      await recordMovement(tx, {
        organizationId: session.organizationId,
        inventoryItemId: data.inventoryItemId,
        type: "out",
        quantity: data.quantity,
        quantityBefore: result.before,
        quantityAfter: result.updated.quantity,
        destination,
        reason,
        performedById: session.user.id,
        ...going,
        expenseId: expense?.expense.id ?? null,
      });
      return { ...result, posted: expense };
    });

    await maybeSendLowStockAlert(session.organizationId, updated, before);

    revalidateInventory(data.inventoryItemId);
    // The truck, trailer, trip or driver now carries the cost, so its page is
    // stale.
    if (going.truckId) revalidatePath(`/fleet/trucks/${going.truckId}`);
    if (going.trailerId) revalidatePath(`/fleet/trailers/${going.trailerId}`);
    if (going.tripId) revalidatePath(`/operations/trips/${going.tripId}`);
    if (going.driverId) revalidatePath(`/fleet/drivers/${going.driverId}`);
    if (posted) revalidatePath("/finance/expenses");

    return { success: true as const, item: updated, postedAmount: posted?.amount ?? null };
  } catch (error) {
    if (error instanceof InsufficientStockError) {
      return { success: false as const, error: error.message };
    }
    return handleActionError(error, "Failed to take out stock");
  }
}

export async function addStock(data: {
  inventoryItemId: string;
  quantity: number;
  source?: string;
  reason?: string;
}) {
  const session = await requireRole(["admin", "supervisor"]);

  if (!isValidQuantity(data.quantity)) {
    return { success: false as const, error: QUANTITY_ERROR };
  }
  data = { ...data, quantity: roundQuantity(data.quantity) };

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const item = await tx.inventoryItem.findFirst({
        where: { id: data.inventoryItemId, organizationId: session.organizationId },
      });
      if (!item) throw new Error("Item not found");

      await tx.inventoryItem.update({
        where: { id: item.id },
        data: { quantity: { increment: data.quantity } },
      });
      const result = await settleQuantity(tx, item.id);

      await recordMovement(tx, {
        organizationId: session.organizationId,
        inventoryItemId: item.id,
        type: "in",
        quantity: data.quantity,
        quantityBefore: roundQuantity(result.quantity - data.quantity),
        quantityAfter: result.quantity,
        destination: data.source?.trim() || undefined,
        reason: data.reason?.trim() || undefined,
        performedById: session.user.id,
      });

      return result;
    });

    revalidateInventory(data.inventoryItemId);
    return { success: true as const, item: updated };
  } catch (error) {
    return handleActionError(error, "Failed to add stock");
  }
}

export async function deleteInventoryItem(id: string,
  /**
   * Why the change is wanted. Required for anyone but an admin, whose
   * edit becomes a request rather than a write — see lib/edit-requests.
   */
  reason?: string,
) {
  const session = await requireAuth();

  // Admins write directly; everyone else's change becomes a request an
  // admin accepts or refuses. Everything below runs either for an admin,
  // or while an approved request is being replayed.
  const gate = await gateChange({
    entityType: "inventory_item",
    entityId: id,
    data: {},
    action: "delete",
    reason,
  });
  if (!gate.proceed) return gate.response;

  try {
    const item = await prisma.inventoryItem.findFirst({
      where: { id, organizationId: session.organizationId },
      include: { _count: { select: { allocations: true } } },
    });

    if (!item) {
      return { success: false as const, error: "Item not found" };
    }

    if (item._count.allocations > 0) {
      return { success: false as const, error: "Cannot delete an item with existing allocations" };
    }

    await prisma.inventoryItem.delete({ where: { id } });

    revalidateInventory();
    return { success: true as const };
  } catch (error) {
    return handleActionError(error, "Failed to delete inventory item");
  }
}

export async function allocatePart(data: {
  inventoryItemId: string;
  truckId: string;
  allocatedById: string;
  quantity: number;
  reason?: string;
  /**
   * Which expense category the parts' cost posts to. Falls back to the item's
   * own default, which is how this stays one click for the common case.
   */
  expenseCategoryId?: string | null;
}) {
  const session = await requireRole(["admin", "supervisor"]);

  if (!isValidQuantity(data.quantity)) {
    return { success: false as const, error: QUANTITY_ERROR };
  }
  data = { ...data, quantity: roundQuantity(data.quantity) };

  try {
    const [truck, employee] = await Promise.all([
      prisma.truck.findFirst({ where: { id: data.truckId, organizationId: session.organizationId } }),
      prisma.employee.findFirst({ where: { id: data.allocatedById, organizationId: session.organizationId } }),
    ]);
    if (!truck || !employee) {
      return { success: false as const, error: "Truck or employee not found" };
    }

    const item = await prisma.inventoryItem.findFirst({
      where: { id: data.inventoryItemId, organizationId: session.organizationId },
      select: { id: true, name: true, unit: true, unitCost: true, defaultExpenseCategoryId: true },
    });
    if (!item) {
      return { success: false as const, error: "Item not found" };
    }

    // The whole point of the client's request: fitting a $20 brake pad to a
    // truck should make that truck's costs go up by $20. It needs a category
    // to post to and a price to post — without either, the allocation still
    // happens and the cost does not, which is the old behaviour and is said
    // plainly in the result rather than silently.
    const categoryId = data.expenseCategoryId || item.defaultExpenseCategoryId;
    const unitCost = item.unitCost ?? 0;
    const postCost = Boolean(categoryId) && unitCost > 0;

    const reason =
      data.reason?.trim() || `Allocated by ${employee.firstName} ${employee.lastName}`;

    const { before, updated, posted } = await prisma.$transaction(async (tx) => {
      const result = await decrementStock(tx, session.organizationId, data.inventoryItemId, data.quantity);

      const expense = postCost
        ? await postStockExpense(tx, {
            organizationId: session.organizationId,
            categoryId: categoryId!,
            item,
            quantity: data.quantity,
            unitCost,
            date: new Date(),
            destination: { truckId: data.truckId },
            reason,
          })
        : null;

      await tx.partAllocation.create({
        data: {
          inventoryItemId: data.inventoryItemId,
          truckId: data.truckId,
          allocatedById: data.allocatedById,
          quantity: data.quantity,
          reason: data.reason,
          // Stamped here, so the value of this allocation stays right after
          // the part is repriced — the movement beside it has done this since
          // September and the allocation did not.
          unitCost: item.unitCost,
          expenseId: expense?.expense.id ?? null,
        },
      });

      await recordMovement(tx, {
        organizationId: session.organizationId,
        inventoryItemId: data.inventoryItemId,
        type: "out",
        quantity: data.quantity,
        quantityBefore: result.before,
        quantityAfter: result.updated.quantity,
        destination: `Truck ${truck.registrationNo}`,
        reason,
        performedById: session.user.id,
        truckId: data.truckId,
        expenseId: expense?.expense.id ?? null,
      });
      return { ...result, posted: expense };
    });

    await maybeSendLowStockAlert(session.organizationId, updated, before);

    revalidateInventory(data.inventoryItemId);
    revalidatePath(`/fleet/trucks/${data.truckId}`);
    if (posted) revalidatePath("/finance/expenses");

    return {
      success: true as const,
      postedAmount: posted?.amount ?? null,
      // So the caller can say "no cost was recorded, and here is why" instead
      // of implying the truck's figures moved when they did not.
      notPostedBecause: posted
        ? null
        : !categoryId
          ? "no expense category is set for this item"
          : "this item has no unit cost recorded",
    };
  } catch (error) {
    if (error instanceof InsufficientStockError) {
      return { success: false as const, error: error.message };
    }
    return handleActionError(error, "Failed to allocate part");
  }
}
