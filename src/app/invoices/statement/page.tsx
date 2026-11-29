"use client";

import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeftIcon,
  CalendarIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  FileTextIcon,
  PrinterIcon,
  UsersIcon,
} from "lucide-react";
import { apiClient } from "@/lib/api-client";
import { queryKeys } from "@/lib/query-keys";
import { formatCurrency } from "@/lib/format";
import { formatCustomerListName } from "@/lib/customer-list";
import { type CustomerType } from "@/lib/schemas/customer";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { CustomerPicker, type SelectedCustomer } from "@/components/customer-picker";
import { MonthlyStatementDocument, type StatementData } from "../_components/monthly-statement-document";

function formatMonthValue(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function statementHref(customerId: number, month: string, download = false) {
  const params = new URLSearchParams({ customer_id: String(customerId), month });
  if (download) params.set("download", "1");
  return `/invoices/statement/print?${params.toString()}`;
}

export default function MonthlyStatementPage() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const [, startTransition] = useTransition();

  const customerIdParam = searchParams.get("customer_id");
  const monthParam = searchParams.get("month");
  const customerIdNumber = customerIdParam ? parseInt(customerIdParam, 10) : null;

  const [selectedCustomer, setSelectedCustomer] = useState<SelectedCustomer | null>(null);
  const [selectedMonth, setSelectedMonth] = useState<string>(() => {
    if (monthParam && /^\d{4}-\d{2}$/.test(monthParam)) return monthParam;
    return formatMonthValue(new Date());
  });

  const { data: customerDetails } = useQuery<{
    id: number;
    name: string;
    customer_type: CustomerType;
  }>({
    queryKey: queryKeys.customers.detail(customerIdNumber || 0),
    queryFn: () => apiClient.get(`/api/customers/${customerIdNumber}`),
    enabled: !!customerIdNumber && !selectedCustomer,
  });

  useEffect(() => {
    if (customerDetails && !selectedCustomer) {
      setSelectedCustomer({
        id: customerDetails.id,
        name: formatCustomerListName(customerDetails.name, customerDetails.customer_type),
        customer_type: customerDetails.customer_type,
      });
    }
  }, [customerDetails, selectedCustomer]);

  const syncUrl = (customer: SelectedCustomer | null, month: string) => {
    startTransition(() => {
      const params = new URLSearchParams();
      if (customer) params.set("customer_id", String(customer.id));
      params.set("month", month);
      router.replace(`/invoices/statement?${params.toString()}`);
    });
  };

  const handleSelectCustomer = (customer: SelectedCustomer | null) => {
    setSelectedCustomer(customer);
    syncUrl(customer, selectedMonth);
  };

  const handleMonthChange = (newMonth: string) => {
    setSelectedMonth(newMonth);
    syncUrl(selectedCustomer, newMonth);
  };

  const handleStepMonth = (direction: -1 | 1) => {
    const [year, month] = selectedMonth.split("-").map(Number);
    handleMonthChange(formatMonthValue(new Date(year, month - 1 + direction, 1)));
  };

  const activeCustomerId = selectedCustomer?.id || customerIdNumber;
  const { data: statement, isLoading, isError } = useQuery<StatementData>({
    queryKey: queryKeys.invoices.statement(activeCustomerId || 0, selectedMonth),
    queryFn: () =>
      apiClient.get<StatementData>(
        `/api/invoices/statement?customer_id=${activeCustomerId}&month=${selectedMonth}`
      ),
    enabled: !!activeCustomerId,
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Monthly Customer Statement"
        actions={
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              nativeButton={false}
              render={
                <Link href="/invoices">
                  <ArrowLeftIcon className="size-4" /> Back to Invoices
                </Link>
              }
            />
            {statement && activeCustomerId && (
              <>
                <Button
                  variant="outline"
                  nativeButton={false}
                  render={
                    <Link href={statementHref(activeCustomerId, statement.period.month)}>
                      <PrinterIcon className="size-4" /> Print
                    </Link>
                  }
                />
                <Button
                  nativeButton={false}
                  render={
                    <Link href={statementHref(activeCustomerId, statement.period.month, true)}>
                      <DownloadIcon className="size-4" /> Download PDF
                    </Link>
                  }
                />
              </>
            )}
          </div>
        }
      />

      <div className="grid gap-4 md:grid-cols-3">
        <Card className="md:col-span-2">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm font-semibold">
              <UsersIcon className="size-4 text-muted-foreground" />
              1. Select Customer
            </CardTitle>
          </CardHeader>
          <CardContent>
            <CustomerPicker selected={selectedCustomer} onSelect={handleSelectCustomer} />
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm font-semibold">
              <CalendarIcon className="size-4 text-muted-foreground" />
              2. Billing Month
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" size="icon-sm" onClick={() => handleStepMonth(-1)} title="Previous month">
                <ChevronLeftIcon className="size-4" />
              </Button>
              <Input
                type="month"
                value={selectedMonth}
                onChange={(event) => event.target.value && handleMonthChange(event.target.value)}
                className="text-center font-medium"
              />
              <Button type="button" variant="outline" size="icon-sm" onClick={() => handleStepMonth(1)} title="Next month">
                <ChevronRightIcon className="size-4" />
              </Button>
            </div>
            {statement?.availableMonths && statement.availableMonths.length > 0 && (
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">Months with invoices:</span>
                <div className="flex flex-wrap gap-1">
                  {statement.availableMonths.slice(0, 6).map((month) => {
                    const [year, monthNumber] = month.split("-").map(Number);
                    const label = new Date(year, monthNumber - 1, 1).toLocaleDateString("en-US", {
                      month: "short",
                      year: "2-digit",
                    });
                    return (
                      <Button
                        key={month}
                        type="button"
                        variant={month === selectedMonth ? "default" : "secondary"}
                        size="sm"
                        className="h-6 px-2 text-xs"
                        onClick={() => handleMonthChange(month)}
                      >
                        {label}
                      </Button>
                    );
                  })}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {statement && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/40 px-4 py-3 text-xs">
          <div className="flex items-center gap-2">
            <FileTextIcon className="size-4 text-[#9f1616]" />
            <span>
              Statement for <strong>{statement.customer.name}</strong> ({statement.period.label}) ·{" "}
              <strong>{statement.summary.invoice_count}</strong> invoice(s) · Total billed{" "}
              <strong>{formatCurrency(statement.summary.invoiced_amount)}</strong> · Balance due{" "}
              <strong>{formatCurrency(statement.summary.balance_due)}</strong>
            </span>
          </div>
        </div>
      )}

      {!activeCustomerId ? (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center justify-center py-16 text-center">
            <div className="mb-4 rounded-full bg-muted p-4 text-muted-foreground">
              <FileTextIcon className="size-8" />
            </div>
            <h3 className="text-base font-semibold">No customer selected</h3>
            <p className="mt-1 max-w-sm text-sm text-muted-foreground">
              Choose a customer and a month to see every invoice, payment, and the balance still owed.
            </p>
          </CardContent>
        </Card>
      ) : isLoading ? (
        <div className="space-y-4">
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : isError || !statement ? (
        <Card className="border-destructive">
          <CardContent className="py-8 text-center text-sm text-destructive">
            Failed to load statement. Check the customer and try again.
          </CardContent>
        </Card>
      ) : (
        <div className="mx-auto max-w-4xl">
          <MonthlyStatementDocument statement={statement} />
        </div>
      )}
    </div>
  );
}
