"use server";

import { assertRole, requireAuth, requireRole } from "@/lib/session";
import { gateChange } from "@/lib/edit-requests/gate";
import { resolvePeriod, type PeriodInput } from "@/lib/period-range";
import prisma from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { generateExpenseReportPDF } from "@/lib/reports/pdf-report-generator";
import {
  notifyExpenseCreated,
  notifyExpenseUpdated,
  notifyExpenseDeleted,
  notifyIfAccountOverdrawn,
} from "@/lib/notifications";
import { InsufficientBalanceError } from "@/lib/accounts";
import { isExpenseUnit } from "@/lib/expense-units";
import { debitAccountForExpense, creditAccountForExpense } from "@/lib/accounts-server";
import { handleActionError } from "@/lib/error-messages";

/**
 * Thrown when a supplier picked in the form no longer exists by the time the
 * expense is actually saved — most commonly because someone deleted that
 * supplier while this form was open in another tab. Without this check,
 * Prisma throws a raw "Foreign key constraint violated on the constraint:
 * expense_supplierId_fkey" straight from the database, which is meaningless
 * to a user.
 */
class SupplierNotFoundError extends Error {
  constructor() {
    super("The selected supplier no longer exists — it may have been deleted. Please refresh the page and choose another supplier.");
    this.name = "SupplierNotFoundError";
  }
}

export interface ExpenseFormData {
  categoryId: string;
  amount: number;
  /**
   * How much was bought and in what — 420 litres, 4 units, 6 hours.
   *
   * Optional, and optional on purpose: plenty of expenses have no sensible
   * quantity, and nothing recorded before 30 Sep 2026 has one. What it buys
   * is a truck page a supervisor can read without being shown money, and a
   * measured km-per-litre instead of one inferred from spending.
   */
  quantity?: number | null;
  unit?: string | null;
  date: Date;
  notes?: string;
  /**
   * A photographed receipt. The column has always existed and the form type
   * refers to it, but neither create nor update wrote it — so a receipt
   * attached here was silently dropped. The operations-side expense actions
   * have handled it all along.
   */
  receiptUrl?: string;
  truckIds?: string[];
  trailerIds?: string[];
  tripIds?: string[];
  driverIds?: string[];
  isBusinessExpense?: boolean;
  supplierId?: string;
  /**
   * Which of the three accounts the money came out of.
   *
   * Overrides the category's default, which until now was the only route to
   * an account at all — so "this tyre came out of petty cash" could not be
   * said. Null means "not out of one of the three accounts", which is an
   * answer and not a gap: nothing moves and nothing is pretended.
   */
  accountId?: string | null;
}

/**
 * The account an expense actually draws on: its own if one was chosen, else
 * whatever its category normally draws on.
 */
function drawsOn(
  accountId: string | null | undefined,
  category: { defaultAccountId: string | null } | null | undefined,
): string | null {
  return accountId ?? category?.defaultAccountId ?? null;
}

/** A blank, a zero or a negative means "not recorded", not 0. */
function normaliseQuantity(quantity: number | null | undefined): number | null {
  if (quantity === null || quantity === undefined) return null;
  if (!Number.isFinite(quantity) || quantity <= 0) return null;
  return Math.round(quantity * 1000) / 1000;
}

/**
 * The supplier only means something on a business expense, and "none chosen"
 * has to reach the database as no supplier at all.
 *
 * The supplier picker is optional, and leaving it empty gave the action an
 * empty string. That went straight into the foreign key, Postgres refused it,
 * and the error was reported as "the selected supplier no longer exists" — so
 * a business expense without a supplier could not be saved at all, and
 * switching the toggle on looked like it broke the form.
 */
function withSupplier(data: ExpenseFormData): ExpenseFormData {
  const supplierId = data.isBusinessExpense ? data.supplierId?.trim() || undefined : undefined;
  return { ...data, supplierId };
}

/** A unit without a quantity says nothing, so it is dropped with it. */
function normaliseUnit(
  unit: string | null | undefined,
  quantity: number | null | undefined,
): string | null {
  if (normaliseQuantity(quantity) === null) return null;
  return isExpenseUnit(unit) ? unit : null;
}

export type ExpenseActionResponse = {
  success: boolean;
  error?: string;
  expense?: unknown;
};

export async function createExpense(data: ExpenseFormData): Promise<ExpenseActionResponse> {
  const user = await requireRole(["admin", "supervisor", "staff"]);
  data = withSupplier(data);

  try {
    const category = await prisma.expenseCategory.findUnique({
      where: { id: data.categoryId },
      select: { name: true, defaultAccountId: true },
    });

    const expense = await prisma.$transaction(async (tx) => {
      // Re-validate the supplier right before writing — it was only fetched
      // once, server-side, when the form loaded, so it may have since been
      // deleted by another user. Catching that here turns a raw Prisma FK
      // violation into a message the user can actually act on.
      if (data.isBusinessExpense && data.supplierId) {
        const supplier = await tx.supplier.findFirst({
          where: { id: data.supplierId, organizationId: user.organizationId },
          select: { id: true },
        });
        if (!supplier) {
          throw new SupplierNotFoundError();
        }
      }

      const created = await tx.expense.create({
        data: {
          organizationId: user.organizationId,
          categoryId: data.categoryId,
          amount: data.amount,
          quantity: normaliseQuantity(data.quantity),
          unit: normaliseUnit(data.unit, data.quantity),
          date: data.date,
          notes: data.notes,
          receiptUrl: data.receiptUrl,
          isBusinessExpense: data.isBusinessExpense || false,
          supplierId: data.isBusinessExpense ? data.supplierId : undefined,
          // Stored even when it matches the category's default, so a later
          // change to that default cannot rewrite where this money came from.
          accountId: drawsOn(data.accountId, category),
          truckExpenses: !data.isBusinessExpense && data.truckIds?.length
            ? {
                create: data.truckIds.map((truckId) => ({ truckId })),
              }
            : undefined,
          trailerExpenses: !data.isBusinessExpense && data.trailerIds?.length
            ? {
                create: data.trailerIds.map((trailerId) => ({ trailerId })),
              }
            : undefined,
          tripExpenses: !data.isBusinessExpense && data.tripIds?.length
            ? {
                create: data.tripIds.map((tripId) => ({ tripId })),
              }
            : undefined,
          driverExpenses: !data.isBusinessExpense && data.driverIds?.length
            ? {
                create: data.driverIds.map((driverId) => ({ driverId })),
              }
            : undefined,
        },
      });

      // Draw funds from the category's default account, if configured.
      // Categories with no default account skip accounting entirely.
      const drawnFrom = drawsOn(data.accountId, category);
      if (drawnFrom) {
        await debitAccountForExpense(tx, {
          accountId: drawnFrom,
          amount: data.amount,
          expenseId: created.id,
          description: data.notes || category?.name || "Expense",
          date: data.date,
          createdById: user.user.id,
        });
      }

      // Update supplier balance if business expense with supplier
      if (data.isBusinessExpense && data.supplierId) {
        await tx.supplier.update({
          where: { id: data.supplierId },
          data: { balance: { increment: data.amount } },
        });
      }

      return created;
    });

    // An expense paid out of an account can take it below zero now — the
    // person recording it is no longer shown the balance, so refusing would
    // either name the figure or stop the work. The owner is told instead.
    const drawnFromForNotice = drawsOn(data.accountId, category);
    if (drawnFromForNotice) {
      await notifyIfAccountOverdrawn({
        organizationId: user.organizationId,
        accountId: drawnFromForNotice,
        actorName: user.user.name,
        actorEmail: user.user.email,
        what: `an expense of $${data.amount.toFixed(2)} — ${data.notes || category?.name || "expense"}`,
      });
    }

    // Send admin notification
    notifyExpenseCreated(
      {
        id: expense.id,
        description: data.notes || category?.name || "Expense",
        category: category?.name || "Unknown",
        amount: data.amount,
        date: data.date,
      },
      user.organizationId,
      { name: user.user.name, email: user.user.email, role: user.role }
    ).catch((err) => console.error("Failed to send admin notification:", err));

    revalidatePath("/finance/expenses");
    revalidatePath("/finance/accounts");
    if (data.supplierId) {
      revalidatePath(`/suppliers/${data.supplierId}`);
    }
    return { success: true as const, expense };
  } catch (error) {
    if (error instanceof InsufficientBalanceError || error instanceof SupplierNotFoundError) {
      return { success: false as const, error: error.message };
    }
    return handleActionError(error, "Failed to create expense");
  }
}

export async function updateExpense(id: string, data: ExpenseFormData,
  /**
   * Why the change is wanted. Required for anyone but an admin, whose
   * edit becomes a request rather than a write — see lib/edit-requests.
   */
  reason?: string,
): Promise<ExpenseActionResponse> {
  const user = await requireAuth();
  data = withSupplier(data);

  // Admins write directly; everyone else's change becomes a request an
  // admin accepts or refuses. Everything below runs either for an admin,
  // or while an approved request is being replayed.
  const gate = await gateChange({
    entityType: "expense",
    entityId: id,
    data: data as unknown as Record<string, unknown>,
    action: "update",
    reason,
  });
  if (!gate.proceed) return gate.response;

  try {
    // Verify ownership and get old data for supplier balance adjustment
    const existing = await prisma.expense.findUnique({
      where: { id },
      select: {
        organizationId: true,
        amount: true,
        date: true,
        accountId: true,
        isBusinessExpense: true,
        supplierId: true,
        isPaid: true,
        category: { select: { defaultAccountId: true } },
      },
    });

    if (!existing || existing.organizationId !== user.organizationId) {
      return { success: false as const, error: "Expense not found" };
    }

    // Get category name for notification
    const category = await prisma.expenseCategory.findUnique({
      where: { id: data.categoryId },
      select: { name: true, defaultAccountId: true },
    });

    await prisma.$transaction(async (tx) => {
      // Re-validate the (possibly newly-selected) supplier before writing —
      // see the identical check in createExpense for why.
      if (data.isBusinessExpense && data.supplierId) {
        const supplier = await tx.supplier.findFirst({
          where: { id: data.supplierId, organizationId: user.organizationId },
          select: { id: true },
        });
        if (!supplier) {
          throw new SupplierNotFoundError();
        }
      }

      // Reverse the old account impact, then apply the new one. Crediting
      // back before debiting means a same-account edit (just the amount
      // changed) nets out correctly instead of risking a false overdraft.
      // Credited back to whatever it was taken from — which may not be the
      // category's default any more, if either was changed since.
      const previouslyDrawnFrom = drawsOn(existing.accountId, existing.category);
      if (previouslyDrawnFrom) {
        await creditAccountForExpense(tx, {
          accountId: previouslyDrawnFrom,
          amount: existing.amount,
          expenseId: id,
          description: "Expense updated (reversal)",
          // Dated with the expense's own date, not today. A correction to a
          // September fuel bill belongs in September: dating the credit today
          // and the re-debit in September split one edit across two periods,
          // so every opening and closing figure after it disagreed with the
          // account.
          date: existing.date,
          createdById: user.user.id,
        });
      }
      const nowDrawnFrom = drawsOn(data.accountId, category);
      if (nowDrawnFrom) {
        await debitAccountForExpense(tx, {
          accountId: nowDrawnFrom,
          amount: data.amount,
          expenseId: id,
          description: data.notes || category?.name || "Expense",
          date: data.date,
          createdById: user.user.id,
        });
      }

      // Handle supplier balance changes for unpaid expenses
      if (!existing.isPaid) {
        // If expense was linked to a supplier, decrement old supplier balance
        if (existing.isBusinessExpense && existing.supplierId) {
          await tx.supplier.update({
            where: { id: existing.supplierId },
            data: { balance: { decrement: existing.amount } },
          });
        }

        // If expense is now linked to a supplier, increment new supplier balance
        if (data.isBusinessExpense && data.supplierId) {
          await tx.supplier.update({
            where: { id: data.supplierId },
            data: { balance: { increment: data.amount } },
          });
        }
      }

      // Update the expense
      await tx.expense.update({
        where: { id },
        data: {
          categoryId: data.categoryId,
          amount: data.amount,
          quantity: normaliseQuantity(data.quantity),
          unit: normaliseUnit(data.unit, data.quantity),
          date: data.date,
          notes: data.notes,
          receiptUrl: data.receiptUrl,
          isBusinessExpense: data.isBusinessExpense || false,
          supplierId: data.supplierId ?? null,
          accountId: drawsOn(data.accountId, category),
        },
      });

      // Clear associations if now a business expense
      if (data.isBusinessExpense) {
        await tx.truckExpense.deleteMany({ where: { expenseId: id } });
        await tx.trailerExpense.deleteMany({ where: { expenseId: id } });
        await tx.tripExpense.deleteMany({ where: { expenseId: id } });
        await tx.driverExpense.deleteMany({ where: { expenseId: id } });
      } else {
        // Update truck associations
        if (data.truckIds !== undefined) {
          await tx.truckExpense.deleteMany({ where: { expenseId: id } });
          if (data.truckIds.length > 0) {
            await tx.truckExpense.createMany({
              data: data.truckIds.map((truckId) => ({ truckId, expenseId: id })),
            });
          }
        }

        // Update trailer associations
        if (data.trailerIds !== undefined) {
          await tx.trailerExpense.deleteMany({ where: { expenseId: id } });
          if (data.trailerIds.length > 0) {
            await tx.trailerExpense.createMany({
              data: data.trailerIds.map((trailerId) => ({ trailerId, expenseId: id })),
            });
          }
        }

        // Update trip associations
        if (data.tripIds !== undefined) {
          await tx.tripExpense.deleteMany({ where: { expenseId: id } });
          if (data.tripIds.length > 0) {
            await tx.tripExpense.createMany({
              data: data.tripIds.map((tripId) => ({ tripId, expenseId: id })),
            });
          }
        }

        // Update driver associations
        if (data.driverIds !== undefined) {
          await tx.driverExpense.deleteMany({ where: { expenseId: id } });
          if (data.driverIds.length > 0) {
            await tx.driverExpense.createMany({
              data: data.driverIds.map((driverId) => ({ driverId, expenseId: id })),
            });
          }
        }
      }
    });

    const changedDrawnFrom = drawsOn(data.accountId, category);
    if (changedDrawnFrom) {
      await notifyIfAccountOverdrawn({
        organizationId: user.organizationId,
        accountId: changedDrawnFrom,
        actorName: user.user.name,
        actorEmail: user.user.email,
        what: `an expense changed to $${data.amount.toFixed(2)} — ${data.notes || category?.name || "expense"}`,
      });
    }

    // Send admin notification
    notifyExpenseUpdated(
      {
        id,
        description: data.notes || category?.name || "Expense",
        category: category?.name || "Unknown",
        amount: data.amount,
        date: data.date,
      },
      user.organizationId,
      { name: user.user.name, email: user.user.email, role: user.role }
    ).catch((err) => console.error("Failed to send admin notification:", err));

    revalidatePath("/finance/expenses");
    revalidatePath(`/finance/expenses/${id}`);
    if (existing.supplierId) {
      revalidatePath(`/suppliers/${existing.supplierId}`);
    }
    if (data.supplierId) {
      revalidatePath(`/suppliers/${data.supplierId}`);
    }
    revalidatePath("/finance/accounts");
    return { success: true as const };
  } catch (error) {
    if (error instanceof InsufficientBalanceError || error instanceof SupplierNotFoundError) {
      return { success: false as const, error: error.message };
    }
    return handleActionError(error, "Failed to update expense");
  }
}

export async function deleteExpense(id: string,
  /**
   * Why the change is wanted. Required for anyone but an admin, whose
   * edit becomes a request rather than a write — see lib/edit-requests.
   */
  reason?: string,
) {
  const user = await requireAuth();

  // Admins write directly; everyone else's change becomes a request an
  // admin accepts or refuses. Everything below runs either for an admin,
  // or while an approved request is being replayed.
  const gate = await gateChange({
    entityType: "expense",
    entityId: id,
    data: {},
    action: "delete",
    reason,
  });
  if (!gate.proceed) return gate.response;

  // Verify ownership and get details for notification and supplier balance
  const existing = await prisma.expense.findUnique({
    where: { id },
    select: {
      organizationId: true,
      notes: true,
      amount: true,
      date: true,
      accountId: true,
      isBusinessExpense: true,
      supplierId: true,
      isPaid: true,
      category: { select: { name: true, defaultAccountId: true } },
    },
  });

  if (!existing || existing.organizationId !== user.organizationId) {
    throw new Error("Expense not found");
  }

  await prisma.$transaction(async (tx) => {
    // If unpaid business expense with supplier, decrement supplier balance
    if (existing.isBusinessExpense && existing.supplierId && !existing.isPaid) {
      await tx.supplier.update({
        where: { id: existing.supplierId },
        data: { balance: { decrement: existing.amount } },
      });
    }

    // Credit the funds back to the account this expense drew from
    const refundTo = drawsOn(existing.accountId, existing.category);
    if (refundTo) {
      await creditAccountForExpense(tx, {
        accountId: refundTo,
        amount: existing.amount,
        expenseId: id,
        description: existing.notes || existing.category.name || "Expense deleted",
        // The money goes back in the period it came out of — see the note on
        // the reversal in updateExpense.
        date: existing.date,
        createdById: user.user.id,
      });
    }

    await tx.expense.delete({ where: { id } });
  });

  revalidatePath("/finance/accounts");

  // Send admin notification
  notifyExpenseDeleted(
    existing.notes || existing.category.name || "Expense",
    user.organizationId,
    { name: user.user.name, email: user.user.email, role: user.role }
  ).catch((err) => console.error("Failed to send admin notification:", err));

  revalidatePath("/finance/expenses");
  if (existing.supplierId) {
    revalidatePath(`/suppliers/${existing.supplierId}`);
  }
}

/**
 * The figures behind the Analytics tab on the Expenses page.
 *
 * Takes the page's period. It used to take a number of days and default to 30,
 * with its own dropdown in the corner of the tab, so the same page showed a
 * table for the selected period and charts for the last thirty days, and the
 * two totals disagreed with no way to tell which was wrong.
 */
export async function getExpensesForCharts(period?: PeriodInput) {
  const user = await requireRole(["admin", "supervisor"]);

  const range = resolvePeriod(period, "1m");

  const expenses = await prisma.expense.findMany({
    where: {
      organizationId: user.organizationId,
      date: {
        gte: range.from,
        lte: range.to,
      },
    },
    include: {
      category: {
        select: {
          name: true,
          color: true,
        },
      },
      truckExpenses: {
        include: {
          truck: {
            select: {
              registrationNo: true,
            },
          },
        },
      },
      tripExpenses: {
        include: {
          trip: {
            select: {
              originCity: true,
              destinationCity: true,
            },
          },
        },
      },
      driverExpenses: {
        include: {
          driver: {
            select: {
              firstName: true,
              lastName: true,
            },
          },
        },
      },
    },
    orderBy: { date: "desc" },
  });

  // Aggregate by category
  const categoryMap = new Map<string, { amount: number; count: number; color: string }>();
  expenses.forEach((expense) => {
    const existing = categoryMap.get(expense.category.name) || { amount: 0, count: 0, color: expense.category.color || "#71717a" };
    categoryMap.set(expense.category.name, {
      amount: existing.amount + expense.amount,
      count: existing.count + 1,
      color: expense.category.color || "#71717a",
    });
  });

  // A cost named against several trucks is split evenly between them, which
  // is the rule the truck cost breakdown and every report already use. These
  // three charts added the *whole* amount to each one, so a tyre bill covering
  // two trucks was counted twice and the bars added up to more than the total
  // card beside them.
  const share = (amount: number, links: number) => (links > 0 ? amount / links : 0);

  // Aggregate by truck
  const truckMap = new Map<string, number>();
  expenses.forEach((expense) => {
    const each = share(expense.amount, expense.truckExpenses.length);
    expense.truckExpenses.forEach((te) => {
      const current = truckMap.get(te.truck.registrationNo) || 0;
      truckMap.set(te.truck.registrationNo, current + each);
    });
  });

  // Aggregate by trip
  const tripMap = new Map<string, number>();
  expenses.forEach((expense) => {
    const each = share(expense.amount, expense.tripExpenses.length);
    expense.tripExpenses.forEach((te) => {
      const key = `${te.trip.originCity}→${te.trip.destinationCity}`;
      const current = tripMap.get(key) || 0;
      tripMap.set(key, current + each);
    });
  });

  // Aggregate by driver
  const driverMap = new Map<string, number>();
  expenses.forEach((expense) => {
    const each = share(expense.amount, expense.driverExpenses.length);
    expense.driverExpenses.forEach((de) => {
      const key = `${de.driver.firstName} ${de.driver.lastName}`;
      const current = driverMap.get(key) || 0;
      driverMap.set(key, current + each);
    });
  });

  // Aggregate by month
  const monthMap = new Map<string, number>();
  expenses.forEach((expense) => {
    const month = new Date(expense.date).toLocaleDateString("en-US", { month: "short", year: "numeric" });
    const current = monthMap.get(month) || 0;
    monthMap.set(month, current + expense.amount);
  });

  const total = expenses.reduce((sum, expense) => sum + expense.amount, 0);

  return {
    byCategory: Array.from(categoryMap.entries())
      .map(([category, data]) => ({ category, amount: data.amount, count: data.count, color: data.color }))
      .sort((a, b) => b.amount - a.amount),
    byTruck: Array.from(truckMap.entries())
      .map(([truck, amount]) => ({ truck, amount }))
      .sort((a, b) => b.amount - a.amount),
    byTrip: Array.from(tripMap.entries())
      .map(([trip, amount]) => ({ trip, amount }))
      .sort((a, b) => b.amount - a.amount),
    byDriver: Array.from(driverMap.entries())
      .map(([driver, amount]) => ({ driver, amount }))
      .sort((a, b) => b.amount - a.amount),
    byMonth: Array.from(monthMap.entries())
      .map(([month, amount]) => ({ month, amount }))
      .sort((a, b) => new Date(a.month).getTime() - new Date(b.month).getTime()),
    total,
    periodLabel: range.label,
  };
}

export async function exportExpensesPDF(period?: PeriodInput) {
  const user = await assertRole(["admin"]);

  // Follows the page's period selector rather than dumping every expense
  // ever recorded into one PDF.
  const range = resolvePeriod(period, "1m");

  const expenses = await prisma.expense.findMany({
    where: {
      organizationId: user.organizationId,
      date: { gte: range.from, lte: range.to },
    },
    include: {
      category: {
        select: { name: true, color: true },
      },
      truckExpenses: {
        include: {
          truck: { select: { registrationNo: true } },
        },
      },
      tripExpenses: {
        include: {
          trip: { select: { originCity: true, destinationCity: true } },
        },
      },
      driverExpenses: {
        include: {
          driver: { select: { firstName: true, lastName: true } },
        },
      },
    },
    orderBy: { date: "desc" },
  });

  try {
    const pdfBytes = generateExpenseReportPDF({
      expenses: expenses.map((expense) => ({
        date: expense.date,
        category: expense.category.name,
        description: expense.notes ?? "",
        amount: expense.amount,
        trucks: expense.truckExpenses.map((te) => te.truck.registrationNo),
        trips: expense.tripExpenses.map((te) => `${te.trip.originCity}→${te.trip.destinationCity}`),
        drivers: expense.driverExpenses.map((de) => `${de.driver.firstName} ${de.driver.lastName}`),
      })),
      period: { startDate: range.from, endDate: range.to },
    });

    const base64 = Buffer.from(pdfBytes).toString("base64");

    return {
      success: true as const,
      data: base64,
      filename: `expenses-report-${new Date().toISOString().split("T")[0]}.pdf`,
      mimeType: "application/pdf",
    };
  } catch (error) {
    return handleActionError(error, "Failed to generate PDF report", "Failed to generate PDF");
  }
}


/**
 * Export the expenses recorded against one truck (or every truck) as a PDF.
 *
 * Backs the export buttons on finance/expenses/by-truck, which listed each
 * truck's expenses and per-truck totals on screen but offered no way to take
 * any of it away.
 */
export async function exportTruckExpensesPDF(truckId?: string, period?: PeriodInput) {
  const session = await assertRole(["admin"]);

  try {
    // The export covers the period the page is showing, not all of history.
    const range = resolvePeriod(period, "3m");
    const truckExpenses = await prisma.truckExpense.findMany({
      where: {
        expense: {
          organizationId: session.organizationId,
          date: { gte: range.from, lte: range.to },
        },
        ...(truckId ? { truckId } : {}),
      },
      include: {
        truck: { select: { registrationNo: true, make: true, model: true } },
        expense: { include: { category: { select: { name: true } } } },
      },
      orderBy: { expense: { date: "desc" } },
    });

    if (truckExpenses.length === 0) {
      return {
        success: false as const,
        error: `There are no truck expenses in ${range.label.toLowerCase()} to export.`,
      };
    }

    // One truck: the category column is enough. All trucks: lead the
    // description with the registration so rows stay attributable.
    const expenses = truckExpenses.map((te) => ({
      date: te.expense.date,
      category: te.expense.category.name,
      description: truckId
        ? te.expense.description || "-"
        : `${te.truck.registrationNo} — ${te.expense.description || "No description"}`,
      amount: te.expense.amount,
      reference: te.expense.vendor || te.expense.reference || undefined,
    }));

    const byCategory = Object.values(
      expenses.reduce<Record<string, { category: string; amount: number; count: number }>>(
        (acc, e) => {
          const bucket = (acc[e.category] ??= { category: e.category, amount: 0, count: 0 });
          bucket.amount += e.amount;
          bucket.count += 1;
          return acc;
        },
        {}
      )
    ).sort((a, b) => b.amount - a.amount);

    // The header prints the period that was asked for, not the span of the
    // rows that happened to match — an empty February must still say February.
    const pdfBytes = generateExpenseReportPDF({
      expenses,
      byCategory,
      period: { startDate: range.from, endDate: range.to },
    });

    const label = truckId
      ? truckExpenses[0]!.truck.registrationNo.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase()
      : "all-trucks";

    return {
      success: true as const,
      pdf: Buffer.from(pdfBytes).toString("base64"),
      filename: `truck-expenses-${label}-${new Date().toISOString().split("T")[0]}.pdf`,
    };
  } catch (error) {
    return handleActionError(error, "Failed to generate PDF report", "Failed to export truck expenses PDF");
  }
}
