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
import { ImageUpload } from "@/components/ui/image-upload";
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
import { Loader2 } from "lucide-react";
import { TRUCK_STATUS_LABELS } from "@/lib/types";
import { createTruck, updateTruck } from "../actions";
import { toast } from "sonner";
import { ExpiryReminderPopover } from "@/components/fleet/expiry-reminder-popover";
import { EXPIRY_FIELDS, type ReminderDays } from "@/lib/expiry-reminders";

// Helper for Zod 4 compatibility with react-hook-form
const numericString = (schema: z.ZodNumber) =>
    z.union([z.string(), z.number()]).pipe(z.coerce.number()).pipe(schema);

const truckSchema = z.object({
    registrationNo: z.string().min(1, "Registration number is required"),
    make: z.string().min(1, "Make is required"),
    model: z.string().min(1, "Model is required"),
    year: numericString(z.number().min(1990).max(new Date().getFullYear() + 1)),
    status: z.enum(["active", "in_service", "in_repair", "inactive", "decommissioned"]),
    currentMileage: numericString(z.number().min(0)),
    image: z.string().optional(),
    notes: z.string().optional(),
    crossBorderInsuranceExpiration: z.string().optional().or(z.literal("")),
    crossBorderPermitExpiration: z.string().optional().or(z.literal("")),
    vehicleLicenseExpiration: z.string().optional().or(z.literal("")),
    certificateOfFitnessExpiration: z.string().optional().or(z.literal("")),
});

type TruckFormData = z.infer<typeof truckSchema>;

interface TruckFormProps {
    truck?: {
        id: string;
        registrationNo: string;
        make: string;
        model: string;
        year: number;
        status: string;
        currentMileage: number;
        image: string | null;
        notes: string | null;
        crossBorderInsuranceExpiration: Date | null;
        crossBorderPermitExpiration: Date | null;
        vehicleLicenseExpiration: Date | null;
        certificateOfFitnessExpiration: Date | null;
    };
    reminders?: ReminderDays;
}

type TruckExpiryField = Extract<keyof TruckFormData, `${string}Expiration`>;

export function TruckForm({ truck, reminders: initialReminders }: TruckFormProps) {
    const router = useRouter();
    const [isLoading, setIsLoading] = useState(false);
    // Non-admins are editing a request, not the record — see
    // lib/edit-requests/gate.ts. The banner below says so, and the
    // reason travels with the change for the admin who reviews it.
    const { role } = useSession();
    const needsApproval = role !== "admin";
    const [approvalReason, setApprovalReason] = useState("");
    const [reasonError, setReasonError] = useState<string | undefined>();
    const [isUploading, setIsUploading] = useState(false);
    const [reminders, setReminders] = useState<ReminderDays>(initialReminders ?? {});
    const isEditing = !!truck;

    const form = useForm<TruckFormData>({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        resolver: zodResolver(truckSchema) as any,
        defaultValues: {
            registrationNo: truck?.registrationNo ?? "",
            make: truck?.make ?? "",
            model: truck?.model ?? "",
            year: truck?.year ?? undefined,
            status: (truck?.status as TruckFormData["status"]) ?? "active",
            currentMileage: truck?.currentMileage ?? 0,
            image: truck?.image ?? "",
            notes: truck?.notes ?? "",
            crossBorderInsuranceExpiration: truck?.crossBorderInsuranceExpiration ? truck.crossBorderInsuranceExpiration.toISOString().split("T")[0] : "",
            crossBorderPermitExpiration: truck?.crossBorderPermitExpiration ? truck.crossBorderPermitExpiration.toISOString().split("T")[0] : "",
            vehicleLicenseExpiration: truck?.vehicleLicenseExpiration ? truck.vehicleLicenseExpiration.toISOString().split("T")[0] : "",
            certificateOfFitnessExpiration: truck?.certificateOfFitnessExpiration ? truck.certificateOfFitnessExpiration.toISOString().split("T")[0] : "",
        },
    });

    const onSubmit = async (data: TruckFormData) => {
        setIsLoading(true);
        try {
            const submitData = {
                ...data,
                crossBorderInsuranceExpiration: data.crossBorderInsuranceExpiration ? new Date(data.crossBorderInsuranceExpiration) : undefined,
                crossBorderPermitExpiration: data.crossBorderPermitExpiration ? new Date(data.crossBorderPermitExpiration) : undefined,
                vehicleLicenseExpiration: data.vehicleLicenseExpiration ? new Date(data.vehicleLicenseExpiration) : undefined,
                certificateOfFitnessExpiration: data.certificateOfFitnessExpiration ? new Date(data.certificateOfFitnessExpiration) : undefined,
                reminders,
            };

            if (isEditing && needsApproval && approvalReason.trim().length < 5) {

                setReasonError("Give a short reason so the admin knows why.");

                setIsLoading(false);

                return;

            }

            const result = isEditing
                ? await updateTruck(truck.id, submitData, approvalReason)
                : await createTruck(submitData);

            if (isPendingApproval(result)) {

                toast.success(result.message);

                // Back to the list, not to the request queue: Edit Requests is
                // admin only (ACCESS_CONTROL.md), so a supervisor filing a
                // request was being sent straight to a no-access page instead
                // of a confirmation.
                router.push("/fleet/trucks");

                return;

            }

            if (result.success) {
                toast.success(isEditing ? "Truck updated successfully" : "Truck created successfully");
                router.push("/fleet/trucks");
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
                <div className="grid gap-4 sm:grid-cols-2">
                    <FormField
                        control={form.control}
                        name="registrationNo"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Registration Number</FormLabel>
                                <FormControl>
                                    <Input placeholder="ABC-1234" {...field} />
                                </FormControl>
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
                                            {Object.entries(TRUCK_STATUS_LABELS).map(([value, label]) => (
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

                <div className="grid gap-4 sm:grid-cols-2">
                    <FormField
                        control={form.control}
                        name="make"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Make</FormLabel>
                                <FormControl>
                                    <Input placeholder="Ford" {...field} />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    <FormField
                        control={form.control}
                        name="model"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Model</FormLabel>
                                <FormControl>
                                    <Input placeholder="F-150" {...field} />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                    <FormField
                        control={form.control}
                        name="year"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Year</FormLabel>
                                <FormControl>
                                    <Input type="number" {...field} />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    <FormField
                        control={form.control}
                        name="currentMileage"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Current Mileage (km)</FormLabel>
                                <FormControl>
                                    {/* step="any": without it the browser only
                                        accepts whole kilometres. */}
                                    <Input type="number" inputMode="decimal" min="0" step="any" {...field} />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                </div>

                <FormField
                    control={form.control}
                    name="image"
                    render={({ field }) => (
                        <FormItem>
                            <FormLabel>Truck Image</FormLabel>
                            <FormControl>
                                <ImageUpload
                                    value={field.value}
                                    onChange={field.onChange}
                                    onUploadingChange={setIsUploading}
                                    folder="trucks"
                                    placeholder="Upload truck image"
                                    aspect="video"
                                    disabled={isLoading}
                                />
                            </FormControl>
                            <FormMessage />
                        </FormItem>
                    )}
                />

                <div className="space-y-4">
                    <div>
                        <h3 className="text-sm font-medium text-muted-foreground">Document Expiry Dates (Optional)</h3>
                        <p className="text-xs text-muted-foreground">
                            Use the bell next to each date to choose when you get reminded.
                        </p>
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                        {EXPIRY_FIELDS.truck.map(({ field: expiryField, label }) => (
                            <FormField
                                key={expiryField}
                                control={form.control}
                                name={expiryField as TruckExpiryField}
                                render={({ field }) => (
                                    <FormItem>
                                        <div className="flex items-center justify-between gap-2">
                                            <FormLabel>{label} Expiration</FormLabel>
                                            <ExpiryReminderPopover
                                                documentLabel={label}
                                                value={reminders[expiryField] ?? []}
                                                onChange={(days) =>
                                                    setReminders((prev) => ({ ...prev, [expiryField]: days }))
                                                }
                                                disabled={isLoading}
                                            />
                                        </div>
                                        <FormControl>
                                            <Input type="date" {...field} />
                                        </FormControl>
                                        <FormMessage />
                                    </FormItem>
                                )}
                            />
                        ))}
                    </div>
                </div>

                <FormField
                    control={form.control}
                    name="notes"
                    render={({ field }) => (
                        <FormItem>
                            <FormLabel>Notes</FormLabel>
                            <FormControl>
                                <Textarea
                                    placeholder="Additional notes about this truck..."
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

                        noun="truck"

                        error={reasonError}

                    />

                )}


                <div className="flex justify-end gap-2 pt-4">
                    <Button
                        type="button"
                        variant="outline"
                        onClick={() => router.back()}
                        disabled={isLoading || isUploading}
                    >
                        Cancel
                    </Button>
                    <Button type="submit" disabled={isLoading || isUploading}>
                        {isLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                        {isEditing ? "Update Truck" : "Create Truck"}
                    </Button>
                </div>
            </form>
        </Form>
    );
}
