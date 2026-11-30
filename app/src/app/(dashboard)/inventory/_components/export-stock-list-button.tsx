"use client";

/**
 * Downloads what the list is showing: the whole storeroom, or the one category
 * picked in the filter above it.
 */

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Download, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { exportStockListPDF } from "../_actions/export";

export function ExportStockListButton({ labelId }: { labelId?: string | null }) {
    const [isLoading, setIsLoading] = useState(false);

    const handleExport = async () => {
        setIsLoading(true);
        try {
            const result = await exportStockListPDF({ labelId });
            if (!result.success) {
                toast.error(result.error);
                return;
            }

            const bytes = Uint8Array.from(atob(result.pdf), (c) => c.charCodeAt(0));
            const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
            const link = document.createElement("a");
            link.href = url;
            link.download = result.filename;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            URL.revokeObjectURL(url);

            toast.success("Stock list downloaded");
        } catch {
            toast.error("Could not download the stock list.");
        } finally {
            setIsLoading(false);
        }
    };

    return (
        <Button variant="outline" onClick={handleExport} disabled={isLoading}>
            {isLoading ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
                <Download className="mr-2 h-4 w-4" />
            )}
            Download PDF
        </Button>
    );
}
