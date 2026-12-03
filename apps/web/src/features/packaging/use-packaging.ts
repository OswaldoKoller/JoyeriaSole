import type {
  AddSalePackagingInput,
  CreatePackagingItemInput,
  PackagingCorrectionInput,
  PackagingEntryInput,
  PackagingItem,
  PackagingMovement,
  ProfitReport,
  ProfitReportRow,
  SaleDetail,
  UpdatePackagingItemInput,
} from '@joyeria/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api-client.ts';
import { useAttemptKeys } from '../../lib/idempotency.ts';
import { useListQuery, type Paged } from '../../lib/paging.ts';
import { salesKeys } from '../sales/use-sales.ts';

/**
 * Empaques entregados con la venta (ADR-027): lista y stock, entradas y correcciones, empaque
 * olvidado en una venta y reporte de ganancia real.
 */
export const packagingKeys = {
  all: ['packaging'] as const,
  list: (includeInactive: boolean) => ['packaging', 'list', includeInactive] as const,
  movements: (id: string, page: number) => ['packaging', 'movements', id, page] as const,
  report: ['profit-report'] as const,
  summary: (from: string, to: string) => ['profit-report', 'summary', from, to] as const,
  rows: (from: string, to: string, page: number) =>
    ['profit-report', 'rows', from, to, page] as const,
};

/** Lista de empaques. La venta usa solo los activos; la pantalla «Empaques», todos. */
export function usePackagingItems(includeInactive = false, enabled = true) {
  return useQuery({
    queryKey: packagingKeys.list(includeInactive),
    enabled,
    queryFn: async () =>
      (
        await api.get<{ data: PackagingItem[] }>(
          `/packaging?includeInactive=${String(includeInactive)}`,
        )
      ).data,
  });
}

function useInvalidatePackaging() {
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: packagingKeys.all });
}

export function useCreatePackagingItem() {
  const invalidate = useInvalidatePackaging();
  return useMutation({
    mutationFn: async (input: CreatePackagingItemInput) =>
      (await api.post<{ data: PackagingItem }>('/packaging', input)).data,
    onSuccess: invalidate,
  });
}

export function useUpdatePackagingItem() {
  const invalidate = useInvalidatePackaging();
  return useMutation({
    mutationFn: async ({ id, input }: { id: string; input: UpdatePackagingItemInput }) =>
      (await api.patch<{ data: PackagingItem }>(`/packaging/${id}`, input)).data,
    onSuccess: invalidate,
  });
}

/** Entrada de empaques: una clave por intento, reutilizada si se reintenta (no suma dos veces). */
export function usePackagingEntry() {
  const invalidate = useInvalidatePackaging();
  const attempt = useAttemptKeys();
  return useMutation({
    mutationFn: async ({ id, input }: { id: string; input: PackagingEntryInput }) =>
      (
        await api.post<{ data: PackagingItem }>(`/packaging/${id}/entries`, input, {
          idempotencyKey: attempt.keyFor({ id, input }),
        })
      ).data,
    onSettled: (_data, error) => {
      attempt.settle(error);
    },
    onSuccess: invalidate,
  });
}

export function usePackagingCorrection() {
  const invalidate = useInvalidatePackaging();
  const attempt = useAttemptKeys();
  return useMutation({
    mutationFn: async ({ id, input }: { id: string; input: PackagingCorrectionInput }) =>
      (
        await api.post<{ data: PackagingItem }>(`/packaging/${id}/corrections`, input, {
          idempotencyKey: attempt.keyFor({ id, input }),
        })
      ).data,
    onSettled: (_data, error) => {
      attempt.settle(error);
    },
    onSuccess: invalidate,
  });
}

export function usePackagingMovements(id: string, page: number) {
  return useListQuery(packagingKeys.movements(id, page), () =>
    api.get<Paged<PackagingMovement>>(
      `/packaging/${id}/movements?page=${String(page)}&pageSize=10`,
    ),
  );
}

/** Empaque olvidado: no cambia la venta; solo registra la salida de empaques ligada a ella. */
export function useAddSalePackaging(saleId: string) {
  const client = useQueryClient();
  const attempt = useAttemptKeys();
  return useMutation({
    mutationFn: async (input: AddSalePackagingInput) =>
      (
        await api.post<{ data: SaleDetail }>(`/sales/${saleId}/packaging`, input, {
          idempotencyKey: attempt.keyFor(input),
        })
      ).data,
    onSettled: (_data, error) => {
      attempt.settle(error);
    },
    onSuccess: (sale) => {
      client.setQueryData(salesKeys.detail(sale.id), sale);
      void client.invalidateQueries({ queryKey: packagingKeys.all });
      void client.invalidateQueries({ queryKey: packagingKeys.report });
    },
  });
}

export function useProfitReport(from: string, to: string) {
  return useQuery({
    queryKey: packagingKeys.summary(from, to),
    queryFn: async () =>
      (await api.get<{ data: ProfitReport }>(`/reports/profit?from=${from}&to=${to}`)).data,
  });
}

export function useProfitReportRows(from: string, to: string, page: number) {
  return useListQuery(packagingKeys.rows(from, to, page), () =>
    api.get<Paged<ProfitReportRow>>(
      `/reports/profit/rows?from=${from}&to=${to}&page=${String(page)}&pageSize=25`,
    ),
  );
}
