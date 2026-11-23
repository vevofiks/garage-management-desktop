"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { FileTextIcon, PlusIcon } from "lucide-react";
import { apiClient, ApiError } from "@/lib/api-client";
import { queryKeys } from "@/lib/query-keys";
import { formatCurrency, formatDateOnly, formatVehicleShort } from "@/lib/format";
import { type CustomerType } from "@/lib/schemas/customer";
import { InvoiceCustomerCell } from "@/components/customer-list-cell";
import { PAYMENT_METHOD_LABELS, type PaymentMethod } from "@/lib/schemas/invoice";
import { PageHeader } from "@/components/page-header";
import { Pagination } from "@/components/pagination";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

type Invoice = {
  id: number;
  customer_id: number;
  customer_name: string;
  customer_type: CustomerType;
  customer_phone: string | null;
  vehicle_number: string | null;
  vehicle_model: string | null;
  driver_name: string | null;
  driver_phone: string | null;
  total_amount: number;
  paid_amount: number;
  payment_status: "unpaid" | "partial" | "paid";
  payment_method: PaymentMethod;
  service_date: string;
  created_at: string;
};

type StatusFilter = "all" | "unpaid" | "partial" | "paid" | "credit";

type InvoicePage = {
  data: Invoice[];
  page: number;
  totalPages: number;
  total: number;
};

const STATUS_BADGE: Record<Invoice["payment_status"], "default" | "secondary" | "destructive"> = {
  paid: "default",
  partial: "secondary",
  unpaid: "destructive",
};

export default function InvoicesPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const initialFilter = searchParams.get("filter") === "credit" ? "credit" : "all";
  const [status, setStatus] = useState<StatusFilter>(initialFilter);
  const [page, setPage] = useState(1);

  useEffect(() => {
    const timeout = setTimeout(() => setDebounced(search), 250);
    return () => clearTimeout(timeout);
  }, [search]);

  const filterKey = `${debounced}|${status}`;
  const [prevFilterKey, setPrevFilterKey] = useState(filterKey);
  if (filterKey !== prevFilterKey) {
    setPrevFilterKey(filterKey);
    setPage(1);
  }

  const statusParam = status === "credit" ? "all" : status;
  const paymentMethodParam = status === "credit" ? "credit" : "all";

  const { data: result, isLoading } = useQuery<InvoicePage>({
    queryKey: queryKeys.invoices.list({ q: debounced, status, page }),
    queryFn: () =>
      apiClient.get<InvoicePage>(
        `/api/invoices?page=${page}&status=${statusParam}&payment_method=${paymentMethodParam}${
          debounced ? `&q=${encodeURIComponent(debounced)}` : ""
        }`
      ),
  });
  const invoices = result?.data;

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiClient.delete(`/api/invoices/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.invoices.all });
      toast.success("Invoice deleted");
    },
    onError: (error: ApiError) => toast.error(error.message || "Failed to delete invoice"),
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Invoices"
        actions={
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              nativeButton={false}
              render={
                <Link href="/invoices/statement">
                  <FileTextIcon className="size-4 mr-1.5" /> Monthly Statement
                </Link>
              }
            />
            <Button nativeButton={false} render={<Link href="/invoices/new">New Invoice</Link>} />
          </div>
        }
      />

      <div className="flex gap-3">
        <Input
          placeholder="Search by customer, invoice, vehicle number, or model…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="max-w-md"
        />
        <Select value={status} onValueChange={(val) => val && setStatus(val as StatusFilter)}>
          <SelectTrigger className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            <SelectItem value="unpaid">Unpaid</SelectItem>
            <SelectItem value="partial">Partial</SelectItem>
            <SelectItem value="paid">Paid</SelectItem>
            <SelectItem value="credit">Credit</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-12">#</TableHead>
              <TableHead>Invoice</TableHead>
              <TableHead>Customer</TableHead>
              <TableHead>Vehicle</TableHead>
              <TableHead>Total</TableHead>
              <TableHead>Paid</TableHead>
              <TableHead>Method</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Service Date</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading &&
              Array.from({ length: 5 }).map((_, i) => (
                <TableRow key={i}>
                  {Array.from({ length: 10 }).map((_, j) => (
                    <TableCell key={j}>
                      <Skeleton className="h-4 w-full max-w-24" />
                    </TableCell>
                  ))}
                </TableRow>
              ))}

            {!isLoading &&
              invoices?.map((invoice, index) => (
                <TableRow
                  key={invoice.id}
                  className="cursor-pointer"
                  onClick={() => router.push(`/invoices/${invoice.id}`)}
                >
                  <TableCell className="text-muted-foreground text-xs font-medium">
                    {(page - 1) * 10 + index + 1}
                  </TableCell>
                  <TableCell className="font-medium">
                    <Link
                      href={`/invoices/${invoice.id}`}
                      className="hover:underline"
                      onClick={(e) => e.stopPropagation()}
                    >
                      INV-{invoice.id}
                    </Link>
                  </TableCell>
                  <TableCell>
                    <InvoiceCustomerCell
                      name={invoice.customer_name}
                      customerType={invoice.customer_type}
                      phone={invoice.customer_phone}
                      driverName={invoice.driver_name}
                      driverPhone={invoice.driver_phone}
                      vehicleNumber={invoice.vehicle_number}
                      vehicleModel={invoice.vehicle_model}
                    />
                  </TableCell>
                  <TableCell>
                    {invoice.customer_type === "company"
                      ? "—"
                      : formatVehicleShort(invoice.vehicle_number, invoice.vehicle_model)}
                  </TableCell>
                  <TableCell>{formatCurrency(invoice.total_amount)}</TableCell>
                  <TableCell>{formatCurrency(invoice.paid_amount)}</TableCell>
                  <TableCell>
                    <Badge variant={invoice.payment_method === "credit" ? "outline" : "secondary"}>
                      {PAYMENT_METHOD_LABELS[invoice.payment_method]}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Badge variant={STATUS_BADGE[invoice.payment_status]}>
                      {invoice.payment_status}
                    </Badge>
                  </TableCell>
                  <TableCell>{formatDateOnly(invoice.service_date, invoice.created_at)}</TableCell>
                  <TableCell className="text-right" onClick={(e) => e.stopPropagation()}>
                    <div className="flex justify-end gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        nativeButton={false}
                        render={<Link href={`/invoices/${invoice.id}/edit`}>Edit</Link>}
                      />
                      <AlertDialog>
                      <AlertDialogTrigger
                        render={
                          <Button variant="destructive" size="sm">
                            Delete
                          </Button>
                        }
                      />
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Delete INV-{invoice.id}?</AlertDialogTitle>
                          <AlertDialogDescription>
                            This permanently removes this invoice and its line items. This can&apos;t
                            be undone.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>Cancel</AlertDialogCancel>
                          <AlertDialogAction
                            variant="destructive"
                            onClick={() => deleteMutation.mutate(invoice.id)}
                          >
                            Delete
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                    </div>
                  </TableCell>
                </TableRow>
              ))}

            {!isLoading && invoices?.length === 0 && (
              <TableRow>
                <TableCell colSpan={10} className="text-center py-6 text-muted-foreground">
                  {debounced || status !== "all" ? "No invoices match your filters." : "No invoices yet."}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      {result && (
        <Pagination
          page={result.page}
          totalPages={result.totalPages}
          total={result.total}
          onPageChange={setPage}
        />
      )}
    </div>
  );
}
