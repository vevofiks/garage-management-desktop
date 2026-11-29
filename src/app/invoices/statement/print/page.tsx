"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { ArrowLeftIcon, DownloadIcon, Loader2Icon, PrinterIcon } from "lucide-react";
import { apiClient } from "@/lib/api-client";
import { queryKeys } from "@/lib/query-keys";
import { logToApp, waitForPrintAssets } from "@/lib/electron-log";
import { Button } from "@/components/ui/button";
import { MonthlyStatementDocument, type StatementData } from "../../_components/monthly-statement-document";

function statementFilename(statement: StatementData) {
  const safeName = statement.customer.name.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `Statement_${safeName}_${statement.period.month}.pdf`;
}

export default function StatementPrintPage() {
  const searchParams = useSearchParams();
  const customerId = searchParams.get("customer_id");
  const month = searchParams.get("month") || "";
  const autoDownloadTriggered = useRef(false);
  const printInFlight = useRef(false);
  const [isPrinting, setIsPrinting] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);

  const { data: statement, isLoading, isError } = useQuery<StatementData>({
    queryKey: queryKeys.invoices.statement(Number(customerId), month),
    queryFn: () =>
      apiClient.get<StatementData>(`/api/invoices/statement?customer_id=${customerId}&month=${month}`),
    enabled: !!customerId,
  });

  const runPrint = async () => {
    if (!statement) return;
    if (window.electronAPI?.printInvoice) {
      const readiness = await waitForPrintAssets();
      const res = await window.electronAPI.printInvoice({
        defaultFilename: statementFilename(statement),
        debugContext: {
          statementFor: statement.customer.name,
          month: statement.period.month,
          ...readiness,
        },
      });
      if (res?.success && res.usedFallback) {
        toast.warning("Printer didn't respond — statement opened in your PDF viewer, print from there");
      } else if (res?.success) {
        toast.success("Print job sent to printer");
      } else if (res && !res.success && res.error && !/cancel/i.test(res.error)) {
        toast.error(`Printing failed: ${res.error}`);
      }
      return;
    }
    window.print();
  };

  const handlePrint = async () => {
    if (printInFlight.current) return;
    printInFlight.current = true;
    setIsPrinting(true);
    try {
      await runPrint();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      logToApp("Statement print threw", { message });
      toast.error(`Print error: ${message}`);
    } finally {
      printInFlight.current = false;
      setIsPrinting(false);
    }
  };

  const handleDownload = async () => {
    if (!statement) return;
    setIsDownloading(true);
    try {
      const filename = statementFilename(statement);
      if (window.electronAPI?.downloadInvoice || window.electronAPI?.printInvoice) {
        await waitForPrintAssets();
        const payload = {
          defaultFilename: filename,
          debugContext: { statementFor: statement.customer.name, month: statement.period.month },
        };
        const res = window.electronAPI.downloadInvoice
          ? await window.electronAPI.downloadInvoice(payload)
          : await window.electronAPI.printInvoice!({ ...payload, saveAsPdf: true });
        if (res.canceled) return;
        if (!res.success) {
          toast.error(res.error || "Failed to save PDF");
          return;
        }
        toast.success("Statement saved as PDF");
        return;
      }
      toast.info("Choose 'Save as PDF' in the print dialog");
      window.print();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      toast.error(`Download error: ${message}`);
    } finally {
      setIsDownloading(false);
    }
  };

  useEffect(() => {
    if (!statement || autoDownloadTriggered.current) return;
    if (searchParams.get("download") !== "1") return;
    autoDownloadTriggered.current = true;
    void handleDownload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statement, searchParams]);

  if (!customerId) {
    return <div className="p-8 text-center text-sm text-muted-foreground">Choose a customer to print their statement.</div>;
  }
  if (isLoading) {
    return <div className="p-8 text-center text-sm text-muted-foreground">Loading statement…</div>;
  }
  if (isError || !statement) {
    return <div className="p-8 text-center text-sm text-destructive">Failed to load statement.</div>;
  }

  return (
    <div className="mx-auto max-w-4xl p-8 text-sm print:mx-0 print:max-w-none print:p-0">
      <div className="mb-6 flex items-center justify-between print:hidden">
        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            size="icon-sm"
            nativeButton={false}
            render={
              <Link
                href={`/invoices/statement?customer_id=${customerId}&month=${statement.period.month}`}
                aria-label="Back to statement"
              >
                <ArrowLeftIcon className="size-4" />
              </Link>
            }
          />
          <h1 className="text-lg font-semibold">
            Statement — {statement.customer.name} ({statement.period.label})
          </h1>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={handlePrint} disabled={isPrinting}>
            {isPrinting ? <Loader2Icon className="size-4 animate-spin" /> : <PrinterIcon className="size-4" />}
            Print
          </Button>
          <Button onClick={handleDownload} disabled={isDownloading}>
            {isDownloading ? <Loader2Icon className="size-4 animate-spin" /> : <DownloadIcon className="size-4" />}
            Download PDF
          </Button>
        </div>
      </div>
      <MonthlyStatementDocument statement={statement} />
    </div>
  );
}
