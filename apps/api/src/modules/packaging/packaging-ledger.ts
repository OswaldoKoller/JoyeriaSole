import { ERROR_CODES, type PackagingMovementType, type SalePackagingInput } from '@joyeria/shared';
import type { Prisma } from '../../generated/prisma/client.ts';
import { BusinessRuleError, NotFoundError } from '../../lib/errors.ts';

/**
 * Libro de empaques (ADR-027). ÚNICO lugar que escribe `packaging_movements` y el stock de
 * `packaging_items`, siempre juntos y en la misma transacción (triggers diferidos en la base:
 * stock = último saldo del libro). El libro es de solo inserción.
 *
 * Orden de bloqueo: los empaques se bloquean por id, DESPUÉS de la caja, las variantes y los saldos
 * del inventario (la venta los toma en ese orden). Las entradas y correcciones solo bloquean
 * empaques, así que no hay ciclo posible con la venta ni con el cierre de caja.
 */

export interface LockedPackagingItem {
  id: string;
  name: string;
  unitCost: string;
  stock: number;
  isActive: boolean;
}

/** Bloquea (FOR UPDATE) los empaques indicados, en orden de id. */
export async function lockPackagingItems(
  tx: Prisma.TransactionClient,
  itemIds: readonly string[],
): Promise<Map<string, LockedPackagingItem>> {
  const ids = [...new Set(itemIds)].sort();
  if (ids.length === 0) return new Map();
  const rows = await tx.$queryRaw<
    { id: string; name: string; unit_cost: string; stock: number; is_active: boolean }[]
  >`
    SELECT id::text AS id, name, unit_cost::text AS unit_cost, stock, is_active
    FROM packaging_items
    WHERE id = ANY(${ids}::uuid[])
    ORDER BY id
    FOR UPDATE`;
  return new Map(
    rows.map((row) => [
      row.id,
      {
        id: row.id,
        name: row.name,
        unitCost: row.unit_cost,
        stock: row.stock,
        isActive: row.is_active,
      },
    ]),
  );
}

/** Bloquea un empaque; inexistente → 404. */
export async function lockPackagingItem(
  tx: Prisma.TransactionClient,
  itemId: string,
): Promise<LockedPackagingItem> {
  const item = (await lockPackagingItems(tx, [itemId])).get(itemId);
  if (!item) throw new NotFoundError('Empaque no encontrado');
  return item;
}

export interface PackagingChange {
  item: LockedPackagingItem;
  type: PackagingMovementType;
  /** Con signo: positivo entra, negativo sale. Nunca 0. */
  quantity: number;
  saleId?: string;
  note?: string | null;
  userId: string;
}

export interface AppliedPackagingChange {
  movementId: bigint;
  itemId: string;
  name: string;
  quantity: number;
  balanceBefore: number;
  balanceAfter: number;
  unitCost: string;
}

/**
 * Registra los movimientos y actualiza el stock de cada empaque. Los empaques deben venir
 * BLOQUEADOS (`lockPackagingItems`): el saldo de partida es el leído bajo el bloqueo y se va
 * actualizando si un mismo empaque aparece dos veces. Nunca deja stock negativo.
 */
export async function applyPackagingChanges(
  tx: Prisma.TransactionClient,
  changes: readonly PackagingChange[],
): Promise<AppliedPackagingChange[]> {
  const current = new Map<string, number>();
  const applied: AppliedPackagingChange[] = [];
  for (const change of changes) {
    if (!Number.isInteger(change.quantity) || change.quantity === 0) {
      throw new Error('Un movimiento de empaques necesita una cantidad entera distinta de cero');
    }
    const before = current.get(change.item.id) ?? change.item.stock;
    const after = before + change.quantity;
    if (after < 0) {
      throw new BusinessRuleError(
        `No hay stock suficiente de ${change.item.name}: quedan ${String(before)}.`,
        {
          items: [
            {
              itemId: change.item.id,
              name: change.item.name,
              available: before,
              requested: -change.quantity,
            },
          ],
        },
        ERROR_CODES.PACKAGING_UNAVAILABLE,
      );
    }
    const movement = await tx.packagingMovement.create({
      data: {
        itemId: change.item.id,
        itemName: change.item.name,
        type: change.type,
        quantity: change.quantity,
        balanceBefore: before,
        balanceAfter: after,
        unitCost: change.item.unitCost,
        saleId: change.saleId ?? null,
        note: change.note ?? null,
        userId: change.userId,
      },
      select: { id: true },
    });
    await tx.packagingItem.update({ where: { id: change.item.id }, data: { stock: after } });
    current.set(change.item.id, after);
    applied.push({
      movementId: movement.id,
      itemId: change.item.id,
      name: change.item.name,
      quantity: change.quantity,
      balanceBefore: before,
      balanceAfter: after,
      unitCost: change.item.unitCost,
    });
  }
  return applied;
}

/**
 * Empaques que se entregan con una venta (al confirmarla o agregados después): bloquea, comprueba
 * que estén activos y con stock suficiente y registra las salidas. Si alguno no se puede entregar,
 * responde `422 PACKAGING_UNAVAILABLE` con TODOS los que fallan y no registra nada (la transacción
 * de la venta se revierte): la pantalla los marca «Sin stock» y el vendedor confirma sin ellos.
 */
export async function deliverSalePackaging(
  tx: Prisma.TransactionClient,
  input: {
    items: readonly SalePackagingInput[];
    saleId: string;
    type: Extract<PackagingMovementType, 'SALE' | 'SALE_ADDED'>;
    userId: string;
    note?: string | null;
  },
): Promise<AppliedPackagingChange[]> {
  if (input.items.length === 0) return [];
  const locked = await lockPackagingItems(
    tx,
    input.items.map((item) => item.itemId),
  );
  const failures = input.items.flatMap((item) => {
    const found = locked.get(item.itemId);
    if (found?.isActive && found.stock >= item.quantity) return [];
    return [
      {
        itemId: item.itemId,
        name: found?.name ?? null,
        available: found?.isActive ? found.stock : 0,
        requested: item.quantity,
      },
    ];
  });
  if (failures.length > 0) {
    const names = failures.map((failure) => failure.name ?? 'un empaque que ya no existe');
    throw new BusinessRuleError(
      `No se puede entregar: ${names.join(', ')} (sin stock suficiente o desactivado). Desmárquelo o ajuste la cantidad.`,
      { items: failures },
      ERROR_CODES.PACKAGING_UNAVAILABLE,
    );
  }
  return applyPackagingChanges(
    tx,
    input.items.map((item) => {
      const found = locked.get(item.itemId);
      if (!found) throw new Error('Empaque bloqueado no encontrado');
      return {
        item: found,
        type: input.type,
        quantity: -item.quantity,
        saleId: input.saleId,
        note: input.note ?? null,
        userId: input.userId,
      };
    }),
  );
}
