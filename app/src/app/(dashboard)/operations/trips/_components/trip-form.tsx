"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import {
    ApprovalNotice,
    isPendingApproval,
} from "@/components/ui/approval-notice";
import { useSession } from "@/components/providers/session-provider";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
    Form,
    FormControl,
    FormField,
    FormItem,
    FormLabel,
    FormMessage,
} from "@/components/ui/form";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { EntityPicker } from "@/components/ui/entity-picker";
import { CalendarIcon, Loader2 } from "lucide-react";
import { format } from "date-fns";
import { cn } from "@/lib/utils";
import { TripStatus, TRIP_STATUS_LABELS } from "@/lib/types";
import { createTrip, updateTrip } from "../actions";
import { toast } from "sonner";

// Helper for Zod 4 compatibility with react-hook-form
const numericString = (schema: z.ZodNumber) =>
    z.union([z.string(), z.number()]).pipe(z.coerce.number()).pipe(schema);

const optionalNumericString = (schema: z.ZodNumber) =>
    z.union([z.string(), z.number(), z.undefined(), z.null()]).pipe(z.coerce.number()).pipe(schema).optional().nullable();

const tripSchema = z.object({
    originCity: z.string().min(1, "Origin city is required"),
    originAddress: z.string().optional(),
    destinationCity: z.string().min(1, "Destination city is required"),
    destinationAddress: z.string().optional(),
    loadDescription: z.string().optional(),
    loadWeight: optionalNumericString(z.number()),
    // A count of pallets or crates, so whole. Everything measured below takes
    // decimals: 412.5 km is a distance, and an odometer reads to a tenth.
    loadUnits: optionalNumericString(z.number().int("Load units are a count — use a whole number").min(0)),
    estimatedMileage: numericString(z.number().positive("Estimated mileage is required")),
    actualMileage: optionalNumericString(z.number().min(0, "Cannot be negative")),
    startOdometer: optionalNumericString(z.number().min(0, "Cannot be negative")),
    endOdometer: optionalNumericString(z.number().min(0, "Cannot be negative")),
    revenue: numericString(z.number().min(0, "Revenue must be positive")),
    status: z.enum(["scheduled", "in_progress", "completed", "cancelled"]),
    scheduledDate: z.date({ error: "Scheduled date is required" }),
    startDate: z.date().optional().nullable(),
    endDate: z.date().optional().nullable(),
    truckId: z.string().min(1, "Truck is required"),
    driverId: z.string().min(1, "Driver is required"),
    customerId: z.string().optional(),
    notes: z.string().optional(),
});

type TripFormData = z.infer<typeof tripSchema>;

interface TripFormProps {
    trip?: {
        id: string;
        originCity: string;
        originAddress: string | null;
        destinationCity: string;
        destinationAddress: string | null;
        loadDescription: string | null;
        loadWeight: number | null;
        loadUnits: number | null;
        estimatedMileage: number;
        actualMileage: number | null;
        startOdometer: number | null;
        endOdometer: number | null;
        revenue: number;
        status: string;
        scheduledDate: Date;
        startDate: Date | null;
        endDate: Date | null;
        truckId: string;
        driverId: string;
        customerId: string | null;
        notes: string | null;
    };
    /**
     * Labels for the records the trip already points at, so the pickers read as
     * "ABC 222" rather than "Loading..." on first paint. The picker fetches
     * everything else itself.
     */
    selected?: {
        truck?: { label: string; description?: string };
        driver?: { label: string; description?: string };
        customer?: { label: string; description?: string };
    };
    showFinancials?: boolean;
}

export function TripForm({ trip, selected, showFinancials = true }: TripFormProps) {
    const router = useRouter();
    const [isLoading, setIsLoading] = useState(false);
    // Non-admins are editing a request, not the record — see
    // lib/edit-requests/gate.ts. The banner below says so, and the
    // reason travels with the change for the admin who reviews it.
    const { role } = useSession();
    const needsApproval = role !== "admin";
    const [approvalReason, setApprovalReason] = useState("");
    const [reasonError, setReasonError] = useState<string | undefined>();
    const isEditing = !!trip;

    const form = useForm<TripFormData>({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        resolver: zodResolver(tripSchema) as any,
        defaultValues: {
            originCity: trip?.originCity ?? "",
            originAddress: trip?.originAddress ?? "",
            destinationCity: trip?.destinationCity ?? "",
            destinationAddress: trip?.destinationAddress ?? "",
            loadDescription: trip?.loadDescription ?? "",
            loadWeight: trip?.loadWeight ?? null,
            loadUnits: trip?.loadUnits ?? null,
            estimatedMileage: trip?.estimatedMileage ?? 0,
            actualMileage: trip?.actualMileage ?? null,
            startOdometer: trip?.startOdometer ?? null,
            endOdometer: trip?.endOdometer ?? null,
            revenue: trip?.revenue ?? 0,
            status: (trip?.status as TripFormData["status"]) ?? "scheduled",
            scheduledDate: trip?.scheduledDate ?? undefined,
            startDate: trip?.startDate ?? null,
            endDate: trip?.endDate ?? null,
            truckId: trip?.truckId ?? "",
            driverId: trip?.driverId ?? "",
            customerId: trip?.customerId ?? undefined,
            notes: trip?.notes ?? "",
        },
    });

    const onSubmit = async (data: TripFormData) => {
        setIsLoading(true);
        try {
            if (isEditing && needsApproval && approvalReason.trim().length < 5) {
                setReasonError("Give a short reason so the admin knows why.");
                setIsLoading(false);
                return;
            }
            const result = isEditing
                ? await updateTrip(trip.id, {
                    ...data,
                    customerId: data.customerId || null,
                }, approvalReason)
                : await createTrip({
                    originCity: data.originCity,
                    originAddress: data.originAddress,
                    destinationCity: data.destinationCity,
                    destinationAddress: data.destinationAddress,
                    loadDescription: data.loadDescription,
                    loadWeight: data.loadWeight,
                    loadUnits: data.loadUnits,
                    estimatedMileage: data.estimatedMileage,
                    actualMileage: data.actualMileage,
                    startOdometer: data.startOdometer,
                    endOdometer: data.endOdometer,
                    revenue: data.revenue,
                    scheduledDate: data.scheduledDate,
                    startDate: data.startDate,
                    endDate: data.endDate,
                    truckId: data.truckId,
                    driverId: data.driverId,
                    customerId: data.customerId || null,
                    notes: data.notes,
                });

            if (isPendingApproval(result)) {

                toast.success(result.message);

                // Back to the list, not to the request queue: Edit Requests is
                // admin only (ACCESS_CONTROL.md), so a supervisor filing a
                // request was being sent straight to a no-access page instead
                // of a confirmation.
                router.push("/operations/trips");

                return;

            }

            if (result.success) {
                toast.success(isEditing ? "Trip updated successfully" : "Trip created successfully");

                // The driver message is sent as part of creating the trip, and
                // it can fail independently — the agent may be down, or the
                // driver may have no number. Saying so here is the whole point
                // of item 5: the trip still saved, but nobody has been told.
                const notify = (result as { notify?: { status: string; error?: string } }).notify;
                if (notify && notify.status !== "sent") {
                    toast.warning(
                        notify.error ??
                            "The trip was saved, but the driver could not be messaged.",
                        {
                            description:
                                "Open the trip to see why, and to resend once it is fixed.",
                            duration: 10000,
                        },
                    );
                }
                if (isEditing) {
                    router.push("/operations/trips");
                } else {
                    // Redirect to create invoice with prefilled data, linked
                    // back to this trip. `amount`/`tripId` must match the
                    // param names finance/invoices/new/page.tsx actually
                    // reads — this previously sent "subtotal" (silently
                    // ignored) and never sent tripId at all, so the invoice
                    // amount never prefilled and never linked back to the trip.
                    const params = new URLSearchParams();
                    if (data.customerId) params.set("customerId", data.customerId);
                    params.set("amount", data.revenue.toString());
                    if (result.trip?.id) params.set("tripId", result.trip.id);
                    router.push(`/finance/invoices/new?${params.toString()}`);
                }
            } else {
                toast.error(result.error || "An error occurred");
            }
        } catch {
            toast.error("An error occurred");
        } finally {
            setIsLoading(false);
        }
    };

    return (
        <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
                {/* Route Information */}
                <div className="grid gap-4 sm:grid-cols-2">
                    <FormField
                        control={form.control}
                        name="originCity"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Origin City</FormLabel>
                                <FormControl>
                                    <Input placeholder="e.g. Harare" {...field} />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    <FormField
                        control={form.control}
                        name="destinationCity"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Destination City</FormLabel>
                                <FormControl>
                                    <Input placeholder="e.g. Nyamapanda" {...field} />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                    <FormField
                        control={form.control}
                        name="originAddress"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Origin Address (Optional)</FormLabel>
                                <FormControl>
                                    <Input placeholder="Full address" {...field} />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    <FormField
                        control={form.control}
                        name="destinationAddress"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Destination Address (Optional)</FormLabel>
                                <FormControl>
                                    <Input placeholder="Full address" {...field} />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                </div>

                {/* Assignment */}
                <div className="grid gap-4 sm:grid-cols-2 md:grid-cols-3">
                    <FormField
                        control={form.control}
                        name="truckId"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Truck</FormLabel>
                                <FormControl>
                                    <EntityPicker
                                        kind="truck"
                                        value={field.value}
                                        onChange={(id) => field.onChange(id ?? "")}
                                        initialLabel={selected?.truck?.label}
                                        initialDescription={selected?.truck?.description}
                                        defaultFilters={{ status: "active" }}
                                    />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    <FormField
                        control={form.control}
                        name="driverId"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Driver</FormLabel>
                                <FormControl>
                                    <EntityPicker
                                        kind="driver"
                                        value={field.value}
                                        onChange={(id) => field.onChange(id ?? "")}
                                        initialLabel={selected?.driver?.label}
                                        initialDescription={selected?.driver?.description}
                                        defaultFilters={{ status: "active" }}
                                    />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    <FormField
                        control={form.control}
                        name="customerId"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Customer (Optional)</FormLabel>
                                <FormControl>
                                    <EntityPicker
                                        kind="customer"
                                        value={field.value ?? null}
                                        onChange={(id) => field.onChange(id ?? undefined)}
                                        initialLabel={selected?.customer?.label}
                                        initialDescription={selected?.customer?.description}
                                        clearable
                                        clearLabel="No customer"
                                        placeholder="Select a customer"
                                    />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                </div>

                {/* Dates */}
                <div className={cn("grid gap-4 sm:grid-cols-2", isEditing ? "lg:grid-cols-4" : "lg:grid-cols-3")}>
                    <FormField
                        control={form.control}
                        name="scheduledDate"
                        render={({ field }) => (
                            <FormItem className="flex flex-col">
                                <FormLabel>Scheduled Date</FormLabel>
                                <Popover>
                                    <PopoverTrigger asChild>
                                        <FormControl>
                                            <Button
                                                variant="outline"
                                                className={cn(
                                                    "w-full pl-3 text-left font-normal",
                                                    !field.value && "text-muted-foreground"
                                                )}
                                            >
                                                {field.value ? format(field.value, "PPP") : "Pick a date"}
                                                <CalendarIcon className="ml-auto h-4 w-4 opacity-50" />
                                            </Button>
                                        </FormControl>
                                    </PopoverTrigger>
                                    <PopoverContent className="w-auto p-0" align="start">
                                        <Calendar
                                            mode="single"
                                            selected={field.value}
                                            onSelect={field.onChange}
                                            initialFocus
                                        />
                                    </PopoverContent>
                                </Popover>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    <FormField
                        control={form.control}
                        name="startDate"
                        render={({ field }) => (
                            <FormItem className="flex flex-col">
                                <FormLabel>Start Date (Optional)</FormLabel>
                                <Popover>
                                    <PopoverTrigger asChild>
                                        <FormControl>
                                            <Button
                                                variant="outline"
                                                className={cn(
                                                    "w-full pl-3 text-left font-normal",
                                                    !field.value && "text-muted-foreground"
                                                )}
                                            >
                                                {field.value ? format(field.value, "PPP") : "Pick a date"}
                                                <CalendarIcon className="ml-auto h-4 w-4 opacity-50" />
                                            </Button>
                                        </FormControl>
                                    </PopoverTrigger>
                                    <PopoverContent className="w-auto p-0" align="start">
                                        <Calendar
                                            mode="single"
                                            selected={field.value ?? undefined}
                                            onSelect={field.onChange}
                                            initialFocus
                                        />
                                    </PopoverContent>
                                </Popover>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    <FormField
                        control={form.control}
                        name="endDate"
                        render={({ field }) => (
                            <FormItem className="flex flex-col">
                                <FormLabel>End Date (Optional)</FormLabel>
                                <Popover>
                                    <PopoverTrigger asChild>
                                        <FormControl>
                                            <Button
                                                variant="outline"
                                                className={cn(
                                                    "w-full pl-3 text-left font-normal",
                                                    !field.value && "text-muted-foreground"
                                                )}
                                            >
                                                {field.value ? format(field.value, "PPP") : "Pick a date"}
                                                <CalendarIcon className="ml-auto h-4 w-4 opacity-50" />
                                            </Button>
                                        </FormControl>
                                    </PopoverTrigger>
                                    <PopoverContent className="w-auto p-0" align="start">
                                        <Calendar
                                            mode="single"
                                            selected={field.value ?? undefined}
                                            onSelect={field.onChange}
                                            initialFocus
                                        />
                                    </PopoverContent>
                                </Popover>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    {isEditing && (
                        <FormField
                            control={form.control}
                            name="status"
                            render={({ field }) => (
                                <FormItem>
                                    <FormLabel>Status</FormLabel>
                                    <Select onValueChange={field.onChange} defaultValue={field.value}>
                                        <FormControl>
                                            <SelectTrigger>
                                                <SelectValue placeholder="Select status" />
                                            </SelectTrigger>
                                        </FormControl>
                                        <SelectContent>
                                            {Object.entries(TRIP_STATUS_LABELS).map(([value, label]) => (
                                                <SelectItem key={value} value={value}>
                                                    {label}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                    <FormMessage />
                                </FormItem>
                            )}
                        />
                    )}
                </div>

                {/* Load Information */}
                <FormField
                    control={form.control}
                    name="loadDescription"
                    render={({ field }) => (
                        <FormItem>
                            <FormLabel>Load Description (Optional)</FormLabel>
                            <FormControl>
                                <Textarea placeholder="Describe the cargo..." className="min-h-20" {...field} />
                            </FormControl>
                            <FormMessage />
                        </FormItem>
                    )}
                />

                <div className="grid gap-4 sm:grid-cols-2">
                    <FormField
                        control={form.control}
                        name="loadWeight"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Load Weight (kg)</FormLabel>
                                <FormControl>
                                    <Input
                                        type="number"
                                        inputMode="decimal"
                                        min="0"
                                        step="any"
                                        placeholder="0"
                                        {...field}
                                        value={field.value ?? ""}
                                        onChange={(e) =>
                                            field.onChange(e.target.value ? Number(e.target.value) : null)
                                        }
                                    />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    <FormField
                        control={form.control}
                        name="loadUnits"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Load Units (Optional)</FormLabel>
                                <FormControl>
                                    <Input
                                        type="number"
                                        min="0"
                                        step="1"
                                        placeholder="0"
                                        {...field}
                                        value={field.value ?? ""}
                                        onChange={(e) =>
                                            field.onChange(e.target.value ? Number(e.target.value) : null)
                                        }
                                    />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                </div>

                {/* Mileage & Financial */}
                <div className="grid gap-4 sm:grid-cols-2">
                    <FormField
                        control={form.control}
                        name="estimatedMileage"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Estimated Mileage (km)</FormLabel>
                                <FormControl>
                                    <Input type="number" inputMode="decimal" min="0" step="any" placeholder="0" {...field} />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    {showFinancials && (
                        <FormField
                            control={form.control}
                            name="revenue"
                            render={({ field }) => (
                                <FormItem>
                                    <FormLabel>Revenue ($)</FormLabel>
                                    <FormControl>
                                        <Input type="number" step="0.01" placeholder="0.00" {...field} />
                                    </FormControl>
                                    <FormMessage />
                                </FormItem>
                            )}
                        />
                    )}
                </div>

                {isEditing && (
                    <div className="grid gap-4 sm:grid-cols-3">
                        <FormField
                            control={form.control}
                            name="actualMileage"
                            render={({ field }) => (
                                <FormItem>
                                    <FormLabel>Actual Mileage (km)</FormLabel>
                                    <FormControl>
                                        <Input
                                            type="number"
                                            inputMode="decimal"
                                            min="0"
                                            step="any"
                                            placeholder="0"
                                            {...field}
                                            value={field.value ?? ""}
                                            onChange={(e) =>
                                                field.onChange(e.target.value ? Number(e.target.value) : null)
                                            }
                                        />
                                    </FormControl>
                                    <FormMessage />
                                </FormItem>
                            )}
                        />
                        <FormField
                            control={form.control}
                            name="startOdometer"
                            render={({ field }) => (
                                <FormItem>
                                    <FormLabel>Start Odometer</FormLabel>
                                    <FormControl>
                                        <Input
                                            type="number"
                                            inputMode="decimal"
                                            min="0"
                                            step="any"
                                            placeholder="0"
                                            {...field}
                                            value={field.value ?? ""}
                                            onChange={(e) =>
                                                field.onChange(e.target.value ? Number(e.target.value) : null)
                                            }
                                        />
                                    </FormControl>
                                    <FormMessage />
                                </FormItem>
                            )}
                        />
                        <FormField
                            control={form.control}
                            name="endOdometer"
                            render={({ field }) => (
                                <FormItem>
                                    <FormLabel>End Odometer</FormLabel>
                                    <FormControl>
                                        <Input
                                            type="number"
                                            inputMode="decimal"
                                            min="0"
                                            step="any"
                                            placeholder="0"
                                            {...field}
                                            value={field.value ?? ""}
                                            onChange={(e) =>
                                                field.onChange(e.target.value ? Number(e.target.value) : null)
                                            }
                                        />
                                    </FormControl>
                                    <FormMessage />
                                </FormItem>
                            )}
                        />
                    </div>
                )}

                <FormField
                    control={form.control}
                    name="notes"
                    render={({ field }) => (
                        <FormItem>
                            <FormLabel>Notes (Optional)</FormLabel>
                            <FormControl>
                                <Textarea
                                    placeholder="Additional notes about this trip..."
                                    className="min-h-25"
                                    {...field}
                                />
                            </FormControl>
                            <FormMessage />
                        </FormItem>
                    )}
                />

                {isEditing && needsApproval && (

                    <ApprovalNotice

                        value={approvalReason}

                        onChange={(value) => {

                            setApprovalReason(value);

                            setReasonError(undefined);

                        }}

                        noun="trip"

                        error={reasonError}

                    />

                )}


                <div className="flex justify-end gap-2 pt-4">
                    <Button
                        type="button"
                        variant="outline"
                        onClick={() => router.back()}
                        disabled={isLoading}
                    >
                        Cancel
                    </Button>
                    <Button type="submit" disabled={isLoading}>
                        {isLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                        {isEditing ? "Update Trip" : "Create Trip"}
                    </Button>
                </div>
            </form>
        </Form>
    );
}
