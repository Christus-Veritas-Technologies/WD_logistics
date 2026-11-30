import { PageHeader } from "@/components/layout/page-header";
import { ExpenseForm } from "../_components/expense-form";
import { NoAccess } from "@/components/layout/no-access";
import { pageAccess } from "@/lib/session";
import { canViewExpensesPage } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { listAccountOptions } from "@/lib/accounts-server";
import prisma from "@/lib/prisma";

interface NewExpensePageProps {
    searchParams: Promise<{
        tripId?: string;
        truckId?: string;
        driverId?: string;
        supplier?: string;
        business?: string;
    }>;
}

export default async function NewExpensePage({ searchParams }: NewExpensePageProps) {
    const access = await pageAccess(["admin", "supervisor"]);
    if (!access.allowed) return <NoAccess role={access.role} what="recording an expense" />;
    const user = access.session;
    const params = await searchParams;

    // Check if user can view expenses page
    if (!canViewExpensesPage(user.role)) {
        redirect("/dashboard");
    }

    // Categories, trucks, trailers, trips, drivers and suppliers used to be
    // preloaded here. The form's pickers search for them instead — which also
    // removes the old 30-day cut-off on the trip list, so an expense can now be
    // attached to a trip that ran last quarter.
    const prefilledTripId = params.tripId || undefined;
    const prefilledTruckId = params.truckId || undefined;
    const prefilledDriverId = params.driverId || undefined;
    const prefilledSupplierId = params.supplier || undefined;
    const prefilledIsBusinessExpense = params.business === "true";

    // The three accounts, so "paid from" can be answered. Created here if
    // missing: a form with no account to choose is how an expense ends up
    // moving no balance.
    const accounts = await listAccountOptions(user.organizationId);

    // The names of whatever the link pre-filled. A picker given only an id
    // shows "Loading…" until someone opens it, so "Add expense" from a
    // supplier's page arrived with a supplier field that never said which
    // supplier it was.
    const orgId = user.organizationId;
    const [supplier, truck, driver, trip] = await Promise.all([
        prefilledSupplierId
            ? prisma.supplier.findFirst({
                  where: { id: prefilledSupplierId, organizationId: orgId },
                  select: { id: true, name: true, contactPerson: true },
              })
            : null,
        prefilledTruckId
            ? prisma.truck.findFirst({
                  where: { id: prefilledTruckId, organizationId: orgId },
                  select: { id: true, registrationNo: true },
              })
            : null,
        prefilledDriverId
            ? prisma.driver.findFirst({
                  where: { id: prefilledDriverId, organizationId: orgId },
                  select: { id: true, firstName: true, lastName: true },
              })
            : null,
        prefilledTripId
            ? prisma.trip.findFirst({
                  where: { id: prefilledTripId, organizationId: orgId },
                  select: { id: true, originCity: true, destinationCity: true },
              })
            : null,
    ]);

    return (
        <div className="flex flex-col gap-6">
            <PageHeader
                title="Add Expense"
                description="Record a new business expense"
            />
            <div className="w-full">
                <ExpenseForm
                    accounts={accounts}
                    initialSelected={{
                        supplier: supplier
                            ? {
                                  id: supplier.id,
                                  label: supplier.name,
                                  description: supplier.contactPerson ?? undefined,
                              }
                            : undefined,
                        trucks: truck ? [{ id: truck.id, label: truck.registrationNo }] : undefined,
                        drivers: driver
                            ? [{ id: driver.id, label: `${driver.firstName} ${driver.lastName}` }]
                            : undefined,
                        trips: trip
                            ? [{ id: trip.id, label: `${trip.originCity} → ${trip.destinationCity}` }]
                            : undefined,
                    }}
                    prefilledTripId={trip?.id}
                    prefilledTruckId={truck?.id}
                    prefilledDriverId={driver?.id}
                    prefilledSupplierId={supplier?.id}
                    prefilledIsBusinessExpense={prefilledIsBusinessExpense}
                />
            </div>
        </div>
    );
}
