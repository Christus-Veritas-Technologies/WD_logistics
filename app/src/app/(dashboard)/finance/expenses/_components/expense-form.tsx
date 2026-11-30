"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import {
    ApprovalNotice,
    isPendingApproval,
} from "@/components/ui/approval-notice";
import { useSession } from "@/components/providers/session-provider";
import { EntityPicker, EntityMultiPicker } from "@/components/ui/entity-picker";
import type { EntityOption } from "@/lib/entity-picker/config";
import {
    Form,
    FormControl,
    FormField,
    FormItem,
    FormLabel,
    FormMessage,
    FormDescription,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import {
    EXPENSE_UNITS,
    EXPENSE_UNIT_VALUES,
    type ExpenseUnit,
} from "@/lib/expense-units";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { createExpense, updateExpense, type ExpenseFormData } from "../actions";
import { Loader2, Truck, Container, User, MapPin, AlertCircle, Building2 } from "lucide-react";
import { showAlert } from "@/components/ui/custom-alert";
import { toast } from "sonner";

const expenseSchema = z.object({
    categoryId: z.string().min(1, "Category is required"),
    // The amount <Input type="number"> hands react-hook-form a raw string on
    // every keystroke — plain z.number() rejected it outright ("Expected
    // number, received string"), which is why this field always errored.
    // z.coerce.number() converts before validating, matching the pattern
    // already used correctly in operations/expenses/_components/expense-form.tsx.
    amount: z.coerce.number().positive("Amount must be positive"),
    // Blank means "not recorded" and must stay blank — an empty <input
    // type="number"> arrives as "", which z.coerce.number() would turn into
    // 0, and a zero litres on a fuel expense is worse than nothing.
    quantity: z
        .union([z.literal(""), z.coerce.number().positive("Quantity must be positive")])
        .optional(),
    unit: z.enum(EXPENSE_UNIT_VALUES).optional(),
    date: z.date(),
    notes: z.string().optional(),
    isBusinessExpense: z.boolean(),
    supplierId: z.string().optional(),
    accountId: z.string().optional(),
    truckIds: z.array(z.string()).optional(),
    trailerIds: z.array(z.string()).optional(),
    tripIds: z.array(z.string()).optional(),
    driverIds: z.array(z.string()).optional(),
}).refine(
    (data) => {
        // Business expenses don't need truck/trailer/trip/driver association
        if (data.isBusinessExpense) {
            return true;
        }
        const hasTruck = data.truckIds && data.truckIds.length > 0;
        const hasTrailer = data.trailerIds && data.trailerIds.length > 0;
        const hasTrip = data.tripIds && data.tripIds.length > 0;
        const hasDriver = data.driverIds && data.driverIds.length > 0;
        return hasTruck || hasTrailer || hasTrip || hasDriver;
    },
    {
        message: "You must associate this expense with at least one truck, trailer, trip, or driver",
        path: ["truckIds"], // This will show the error on the associations section
    }
);

interface ExpenseFormProps {
    /**
     * Labels for the records this expense is already linked to, so the pickers
     * show names rather than ids before their first fetch. Everything else the
     * pickers look up themselves.
     */
    initialSelected?: {
        category?: EntityOption;
        supplier?: EntityOption;
        trucks?: EntityOption[];
        trailers?: EntityOption[];
        trips?: EntityOption[];
        drivers?: EntityOption[];
    };
    /**
     * Cash, Bank, Petty Cash — so "paid from" can be answered. Names only; no
     * balance is sent to the browser.
     */
    accounts?: Array<{ id: string; name: string }>;
    expense?: {
        id: string;
        categoryId: string;
        accountId?: string | null;
        amount: number;
        quantity?: number | null;
        unit?: string | null;
        date: Date;
        vendor: string | null;
        reference: string | null;
        notes: string | null;
        receiptUrl: string | null;
        isBusinessExpense: boolean;
        supplierId: string | null;
        truckExpenses: Array<{ truckId: string }>;
        trailerExpenses?: Array<{ trailerId: string }>;
        tripExpenses: Array<{ tripId: string }>;
        driverExpenses: Array<{ driverId: string }>;
    };
    prefilledTripId?: string;
    prefilledTruckId?: string;
    prefilledDriverId?: string;
    prefilledSupplierId?: string;
    prefilledIsBusinessExpense?: boolean;
}

/** The Select's value for "not out of one of the accounts". */
const NO_ACCOUNT = "__none__";

export function ExpenseForm({ initialSelected, accounts = [], expense, prefilledTripId, prefilledTruckId, prefilledDriverId, prefilledSupplierId, prefilledIsBusinessExpense }: ExpenseFormProps) {
    const router = useRouter();
    const [isSubmitting, setIsSubmitting] = useState(false);
    // Once the user has named an account themselves, changing the category
    // stops moving it under them.
    const [accountTouched, setAccountTouched] = useState(Boolean(expense?.accountId));
    // Non-admins are editing a request, not the record — see
    // lib/edit-requests/gate.ts. The banner below says so, and the
    // reason travels with the change for the admin who reviews it.
    const { role } = useSession();
    const needsApproval = role !== "admin";
    const [approvalReason, setApprovalReason] = useState("");
    const [reasonError, setReasonError] = useState<string | undefined>();

    const form = useForm<z.infer<typeof expenseSchema>>({
        // `as any` because z.coerce.number() on `amount` makes the schema's
        // input type (unknown) differ from its output type (number), which
        // zodResolver's generics reject. Same cast as report-generator.tsx.
        resolver: zodResolver(expenseSchema) as any,
        defaultValues: {
            categoryId: expense?.categoryId || "",
            accountId: expense?.accountId ?? "",
            amount: expense?.amount || 0,
            quantity: expense?.quantity ?? "",
            unit: (expense?.unit as ExpenseUnit | undefined) ?? undefined,
            date: expense?.date || new Date(),
            notes: expense?.notes || "",
            isBusinessExpense: expense?.isBusinessExpense ?? prefilledIsBusinessExpense ?? false,
            supplierId: expense?.supplierId || prefilledSupplierId || "",
            truckIds: expense?.truckExpenses.map(te => te.truckId) || (prefilledTruckId ? [prefilledTruckId] : []),
            trailerIds: expense?.trailerExpenses?.map(te => te.trailerId) || [],
            tripIds: expense?.tripExpenses.map(te => te.tripId) || (prefilledTripId ? [prefilledTripId] : []),
            driverIds: expense?.driverExpenses?.map(de => de.driverId) || (prefilledDriverId ? [prefilledDriverId] : []),
        },
    });

    // Watch for business expense toggle
    const isBusinessExpense = form.watch("isBusinessExpense");

    // Watch for association changes to clear errors
    const truckIds = form.watch('truckIds');
    const trailerIds = form.watch('trailerIds');
    const tripIds = form.watch('tripIds');
    const driverIds = form.watch('driverIds');

    // Trailers count too: an expense linked to a trailer alone is linked, and
    // the schema below has always accepted it, but the "Select at least one"
    // warning stayed up beside it.
    const hasAssociation = isBusinessExpense || (truckIds && truckIds.length > 0) ||
        (trailerIds && trailerIds.length > 0) ||
        (tripIds && tripIds.length > 0) ||
        (driverIds && driverIds.length > 0);

    // What flipping the toggle does, done when it is flipped rather than in an
    // effect. The effect also ran on mount, so it wiped the supplier a page
    // had pre-filled before anyone had touched anything, and it forgot
    // trailers, which stayed linked to an "overhead".
    const setBusinessExpense = (on: boolean) => {
        form.setValue('isBusinessExpense', on, { shouldValidate: form.formState.isSubmitted });
        if (on) {
            form.setValue('truckIds', []);
            form.setValue('trailerIds', []);
            form.setValue('tripIds', []);
            form.setValue('driverIds', []);
        } else {
            form.setValue('supplierId', '');
        }
    };

    const onSubmit = async (values: z.infer<typeof expenseSchema>) => {
        setIsSubmitting(true);
        try {
            const data: ExpenseFormData = {
                categoryId: values.categoryId,
                amount: values.amount,
                quantity: values.quantity === "" || values.quantity === undefined ? null : values.quantity,
                unit: values.unit ?? null,
                date: values.date,
                notes: values.notes,
                isBusinessExpense: values.isBusinessExpense,
                supplierId: values.isBusinessExpense ? values.supplierId : undefined,
                accountId: values.accountId || null,
                truckIds: values.isBusinessExpense ? [] : values.truckIds,
                trailerIds: values.isBusinessExpense ? [] : values.trailerIds,
                tripIds: values.isBusinessExpense ? [] : values.tripIds,
                driverIds: values.isBusinessExpense ? [] : values.driverIds,
            };

            const result = expense
                ? await updateExpense(expense.id, data, approvalReason)
                : await createExpense(data);

            if (isPendingApproval(result)) {

                toast.success(result.message);

                // Back to the list, not to the request queue: Edit Requests is
                // admin only (ACCESS_CONTROL.md), so a supervisor filing a
                // request was being sent straight to a no-access page instead
                // of a confirmation.
                router.push("/finance/expenses");

                return;

            }

            if (result.success) {
                toast.success(expense ? "Expense updated successfully" : "Expense created successfully");
                router.push("/finance/expenses");
            } else {
                showAlert(result.error || "Failed to save expense");
            }
        } catch (error) {
            console.error("Failed to save expense:", error);
            showAlert(error instanceof Error ? error.message : "Failed to save expense");
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
                <div className="grid gap-4 grid-cols-1 sm:grid-cols-2">
                    <FormField
                        control={form.control}
                        name="categoryId"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Category *</FormLabel>
                                <FormControl>
                                    <EntityPicker
                                        kind="expenseCategory"
                                        value={field.value}
                                        onChange={(id) => field.onChange(id ?? "")}
                                        onSelect={(option) => {
                                            // Offer the account this category
                                            // normally draws on, unless the
                                            // user has already said otherwise.
                                            if (accountTouched) return;
                                            const fromCategory = option?.data?.defaultAccountId;
                                            form.setValue(
                                                "accountId",
                                                typeof fromCategory === "string" ? fromCategory : ""
                                            );
                                        }}
                                        initialSelected={initialSelected?.category}
                                        placeholder="Select category"
                                    />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />

                    {/* Which account the money actually came out of. Until now
                        the category's default was the only route to an account
                        at all, so "this tyre came out of petty cash" could not
                        be said — and when the defaults were missing, as they
                        were out of the box, no expense moved any balance. */}
                    <FormField
                        control={form.control}
                        name="accountId"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Paid from</FormLabel>
                                <Select
                                    value={field.value || NO_ACCOUNT}
                                    onValueChange={(value) => {
                                        setAccountTouched(true);
                                        field.onChange(value === NO_ACCOUNT ? "" : value);
                                    }}
                                >
                                    <FormControl>
                                        <SelectTrigger>
                                            <SelectValue placeholder="Not from an account" />
                                        </SelectTrigger>
                                    </FormControl>
                                    <SelectContent>
                                        <SelectItem value={NO_ACCOUNT}>
                                            Not from an account
                                        </SelectItem>
                                        {accounts.map((account) => (
                                            <SelectItem key={account.id} value={account.id}>
                                                {account.name}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                <FormDescription>
                                    {field.value
                                        ? "This account goes down by the amount above."
                                        : "No account balance changes — use this for money that has not left one of the three accounts."}
                                </FormDescription>
                                <FormMessage />
                            </FormItem>
                        )}
                    />

                    <FormField
                        control={form.control}
                        name="amount"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Amount *</FormLabel>
                                <FormControl>
                                    <Input
                                        type="number"
                                        step="0.01"
                                        placeholder="0.00"
                                        {...field}
                                    />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />

                    {/* What the money bought. Optional — most expenses have no
                        sensible quantity — but on fuel it is what a supervisor
                        is shown instead of the amount, and what makes km per
                        litre a measurement rather than a guess. */}
                    <FormField
                        control={form.control}
                        name="quantity"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Quantity</FormLabel>
                                <FormControl>
                                    <Input
                                        type="number"
                                        inputMode="decimal"
                                        step="any"
                                        min="0"
                                        placeholder="e.g. 420"
                                        {...field}
                                        value={field.value ?? ""}
                                    />
                                </FormControl>
                                <FormDescription>
                                    Litres of fuel, tyres fitted, hours of labour — leave blank if it does not apply.
                                </FormDescription>
                                <FormMessage />
                            </FormItem>
                        )}
                    />

                    <FormField
                        control={form.control}
                        name="unit"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Unit</FormLabel>
                                <Select
                                    onValueChange={field.onChange}
                                    value={field.value ?? ""}
                                >
                                    <FormControl>
                                        <SelectTrigger>
                                            <SelectValue placeholder="Select unit" />
                                        </SelectTrigger>
                                    </FormControl>
                                    <SelectContent>
                                        {EXPENSE_UNITS.map((unit) => (
                                            <SelectItem key={unit.value} value={unit.value}>
                                                {unit.label}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                </div>

                {/* Association Selection - Required */}
                <div className="space-y-4">
                    {/* Business Expense Toggle */}
                    <FormField
                        control={form.control}
                        name="isBusinessExpense"
                        render={({ field }) => (
                            <FormItem className="flex flex-row items-center justify-between rounded-lg border p-4">
                                <div className="space-y-0.5">
                                    <FormLabel className="flex items-center gap-2">
                                        <Building2 className="h-4 w-4" />
                                        Business Expense
                                    </FormLabel>
                                    <FormDescription>
                                        Toggle this if this is a general business expense (not tied to a specific truck, trip, or driver)
                                    </FormDescription>
                                </div>
                                <FormControl>
                                    <Switch
                                        checked={field.value}
                                        onCheckedChange={setBusinessExpense}
                                    />
                                </FormControl>
                            </FormItem>
                        )}
                    />

                    {/* Supplier Selection - Only show for business expenses */}
                    {isBusinessExpense && (
                        <FormField
                            control={form.control}
                            name="supplierId"
                            render={({ field }) => (
                                <FormItem>
                                    <FormLabel className="flex items-center gap-2">
                                        <Building2 className="h-4 w-4" />
                                        Supplier
                                    </FormLabel>
                                    <FormControl>
                                        <EntityPicker
                                            kind="supplier"
                                            value={field.value ?? null}
                                            onChange={(id) => field.onChange(id ?? undefined)}
                                            initialSelected={initialSelected?.supplier}
                                            clearable
                                            clearLabel="No supplier"
                                            placeholder="Select supplier (optional)"
                                        />
                                    </FormControl>
                                    <FormDescription>
                                        Optionally associate this expense with a supplier to track amounts owed
                                    </FormDescription>
                                    <FormMessage />
                                </FormItem>
                            )}
                        />
                    )}

                    {/* Association Section - Only show for non-business expenses */}
                    {!isBusinessExpense && (
                        <>
                            <div className="flex items-center gap-2">
                                <h3 className="text-sm font-medium">Associate Expense With *</h3>
                                {!hasAssociation && form.formState.isSubmitted && (
                                    <span className="text-sm text-destructive flex items-center gap-1">
                                        <AlertCircle className="h-4 w-4" />
                                        Select at least one
                                    </span>
                                )}
                            </div>
                            <p className="text-sm text-muted-foreground -mt-2">
                                You must associate this expense with at least one truck, trip, or driver
                            </p>
                        </>
                    )}

                    {!isBusinessExpense && (
                        <div className="grid gap-4 grid-cols-1 sm:grid-cols-2 lg:grid-cols-4">
                            <FormField
                                control={form.control}
                                name="truckIds"
                                render={({ field }) => (
                                    <FormItem className="flex flex-col">
                                        <FormLabel className="flex items-center gap-2">
                                            <Truck className="h-4 w-4" />
                                            Truck
                                        </FormLabel>
                                        <FormControl>
                                            <EntityMultiPicker
                                                kind="truck"
                                                value={field.value ?? []}
                                                onChange={field.onChange}
                                                initialSelected={initialSelected?.trucks}
                                                placeholder="Select trucks"
                                            />
                                        </FormControl>
                                        <FormMessage />
                                    </FormItem>
                                )}
                            />

                            <FormField
                                control={form.control}
                                name="trailerIds"
                                render={({ field }) => (
                                    <FormItem className="flex flex-col">
                                        <FormLabel className="flex items-center gap-2">
                                            <Container className="h-4 w-4" />
                                            Trailer
                                        </FormLabel>
                                        <FormControl>
                                            <EntityMultiPicker
                                                kind="trailer"
                                                value={field.value ?? []}
                                                onChange={field.onChange}
                                                initialSelected={initialSelected?.trailers}
                                                placeholder="Select trailers"
                                            />
                                        </FormControl>
                                        <FormMessage />
                                    </FormItem>
                                )}
                            />

                            <FormField
                                control={form.control}
                                name="tripIds"
                                render={({ field }) => (
                                    <FormItem className="flex flex-col">
                                        <FormLabel className="flex items-center gap-2">
                                            <MapPin className="h-4 w-4" />
                                            Trip
                                        </FormLabel>
                                        <FormControl>
                                            <EntityMultiPicker
                                                kind="trip"
                                                value={field.value ?? []}
                                                onChange={field.onChange}
                                                initialSelected={initialSelected?.trips}
                                                placeholder="Select trips"
                                            />
                                        </FormControl>
                                        <FormMessage />
                                    </FormItem>
                                )}
                            />

                            <FormField
                                control={form.control}
                                name="driverIds"
                                render={({ field }) => (
                                    <FormItem className="flex flex-col">
                                        <FormLabel className="flex items-center gap-2">
                                            <User className="h-4 w-4" />
                                            Driver
                                        </FormLabel>
                                        <FormControl>
                                            <EntityMultiPicker
                                                kind="driver"
                                                value={field.value ?? []}
                                                onChange={field.onChange}
                                                initialSelected={initialSelected?.drivers}
                                                placeholder="Select drivers"
                                            />
                                        </FormControl>
                                        <FormMessage />
                                    </FormItem>
                                )}
                            />
                        </div>
                    )}
                </div>

                <FormField
                    control={form.control}
                    name="notes"
                    render={({ field }) => (
                        <FormItem>
                            <FormLabel>Notes</FormLabel>
                            <FormControl>
                                <Textarea
                                    placeholder="Additional notes"
                                    className="min-h-[100px]"
                                    {...field}
                                />
                            </FormControl>
                            <FormMessage />
                        </FormItem>
                    )}
                />

                {expense && needsApproval && (

                    <ApprovalNotice

                        value={approvalReason}

                        onChange={(value) => {

                            setApprovalReason(value);

                            setReasonError(undefined);

                        }}

                        noun="expense"

                        error={reasonError}

                    />

                )}


                <div className="flex gap-4">
                    <Button type="submit" disabled={isSubmitting}>
                        {isSubmitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                        {expense ? "Update Expense" : "Create Expense"}
                    </Button>
                    <Button
                        type="button"
                        variant="outline"
                        onClick={() => router.back()}
                        disabled={isSubmitting}
                    >
                        Cancel
                    </Button>
                </div>
            </form>
        </Form>
    );
}
