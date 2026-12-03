import {
  PACKAGING_MAX_QUANTITY,
  salePackagingListSchema,
  type PackagingItem,
  type SalePackagingInput,
} from '@joyeria/shared';
import { z } from 'zod';

/**
 * Empaques marcados en una venta (ADR-027): id del empaque → unidades. Lógica PURA (sin React ni
 * red). Los empaques no se cobran: nada de esto cambia el total.
 */
export type PackagingSelection = Record<string, number>;

/** Tope de unidades de un empaque: su stock y el límite técnico. */
export function maxPackagingQuantity(item: Pick<PackagingItem, 'stock'>): number {
  return Math.max(0, Math.min(item.stock, PACKAGING_MAX_QUANTITY));
}

/** Marca (1 unidad) o desmarca un empaque. Sin stock no se puede marcar. */
export function togglePackaging(
  selection: PackagingSelection,
  item: Pick<PackagingItem, 'id' | 'stock'>,
  checked: boolean,
): PackagingSelection {
  const rest = Object.fromEntries(Object.entries(selection).filter(([id]) => id !== item.id));
  if (!checked || maxPackagingQuantity(item) === 0) return rest;
  return { ...rest, [item.id]: 1 };
}

/** Cambia las unidades de un empaque marcado, siempre entre 1 y su tope. */
export function setPackagingQuantity(
  selection: PackagingSelection,
  item: Pick<PackagingItem, 'id' | 'stock'>,
  quantity: number,
): PackagingSelection {
  if (!(item.id in selection)) return selection;
  const max = maxPackagingQuantity(item);
  if (max === 0) return togglePackaging(selection, item, false);
  const whole = Number.isFinite(quantity) ? Math.floor(quantity) : 1;
  return { ...selection, [item.id]: Math.max(1, Math.min(whole, max)) };
}

/**
 * Cuerpo `packaging` de la venta: solo los empaques marcados que siguen en la lista (activos), en
 * el orden de la lista y con el tope de su stock.
 */
export function packagingInput(
  selection: PackagingSelection,
  items: readonly PackagingItem[],
): SalePackagingInput[] {
  return items.flatMap((item) => {
    const quantity = selection[item.id];
    if (!quantity) return [];
    const max = maxPackagingQuantity(item);
    return max === 0 ? [] : [{ itemId: item.id, quantity: Math.min(quantity, max) }];
  });
}

/**
 * Aplica lo que informó la API (`422 PACKAGING_UNAVAILABLE`): desmarca lo que ya no tiene stock y
 * baja las unidades al disponible.
 */
export function applyPackagingAvailable(
  selection: PackagingSelection,
  failures: readonly { itemId: string; available: number }[],
): PackagingSelection {
  const available = new Map(failures.map((failure) => [failure.itemId, failure.available]));
  return Object.fromEntries(
    Object.entries(selection).flatMap(([itemId, quantity]) => {
      const limit = available.get(itemId);
      if (limit === undefined) return [[itemId, quantity]];
      return limit <= 0 ? [] : [[itemId, Math.min(quantity, limit)]];
    }),
  );
}

/** «1 × Caja Pandora, 2 × Bolsa café» (texto de la revisión y de los detalles). */
export function packagingSummary(entries: readonly { name: string; quantity: number }[]): string {
  return entries.map((entry) => `${String(entry.quantity)} × ${entry.name}`).join(', ');
}

const sentBodySchema = z.object({ packaging: salePackagingListSchema.default([]) });

/**
 * Empaques del cuerpo YA FIJADO de la venta (el intento guardado con su `Idempotency-Key`), con su
 * nombre: la revisión y «resultado incierto» muestran exactamente lo que se envía, aunque el stock
 * de la lista cambie mientras se cobra. Un cuerpo ilegible no muestra empaques.
 */
export function sentPackaging(
  body: string,
  items: readonly PackagingItem[],
): { name: string; quantity: number }[] {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return [];
  }
  const parsed = sentBodySchema.safeParse(raw);
  if (!parsed.success) return [];
  const names = new Map(items.map((item) => [item.id, item.name]));
  return parsed.data.packaging.map((entry) => ({
    name: names.get(entry.itemId) ?? 'Empaque',
    quantity: entry.quantity,
  }));
}

/** Las mismas líneas que `packagingInput`, con su nombre (para mostrarlas). */
export function selectedPackaging(
  selection: PackagingSelection,
  items: readonly PackagingItem[],
): { name: string; quantity: number }[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  return packagingInput(selection, items).map((entry) => ({
    name: byId.get(entry.itemId)?.name ?? '',
    quantity: entry.quantity,
  }));
}
