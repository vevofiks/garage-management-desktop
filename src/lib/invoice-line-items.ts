import type { InvoiceItemFormData } from './schemas/invoice';

export const ITEM_TYPE_LABELS: Record<InvoiceItemFormData['type'], string> = {
  labor: 'Labor',
  part: 'Parts',
  discount: 'Discount',
};

export type FormServiceLineItem = {
  kind: 'service';
  description: string;
  amount: number;
};

export type FormDiscountLineItem = {
  kind: 'discount';
  description: string;
  amount: number;
};

export type FormLineItem = FormServiceLineItem | FormDiscountLineItem;

export function defaultServiceLine(): FormServiceLineItem {
  return {
    kind: 'service',
    description: '',
    amount: 0,
  };
}

export function defaultDiscountLine(): FormDiscountLineItem {
  return {
    kind: 'discount',
    description: 'Loyalty Discount',
    amount: 0,
  };
}

/** Form rows → API/storage line items. Service rows always save as labor.
 * Amount may be 0 so a service can be added now and priced later. */
export function flattenFormLineItems(items: FormLineItem[]): InvoiceItemFormData[] {
  const result: InvoiceItemFormData[] = [];

  for (const item of items) {
    const description = item.description.trim();
    if (!description) continue;

    if (item.kind === 'discount') {
      result.push({ description, type: 'discount', amount: item.amount });
      continue;
    }

    result.push({ description, type: 'labor', amount: item.amount });
  }

  return result;
}

/** API/storage line items → editable form rows (one row per stored item).
 * Legacy part rows load as plain service lines so old invoices stay editable. */
export function expandToFormLineItems(items: InvoiceItemFormData[]): FormLineItem[] {
  return items.map((item) => {
    if (item.type === 'discount') {
      return { kind: 'discount', description: item.description, amount: item.amount };
    }
    return {
      kind: 'service',
      description: item.description,
      amount: item.amount,
    };
  });
}

export function computeFormLineItemsTotal(items: FormLineItem[]): number {
  return flattenFormLineItems(items).reduce(
    (sum, item) => (item.type === 'discount' ? sum - item.amount : sum + item.amount),
    0
  );
}
