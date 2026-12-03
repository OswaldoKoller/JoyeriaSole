import { DEFAULT_PACKAGING_ITEMS } from '@joyeria/shared';
import type { PrismaClient } from '../../src/lib/prisma.ts';
import {
  applyPackagingChanges,
  lockPackagingItem,
} from '../../src/modules/packaging/packaging-ledger.ts';

/**
 * `resetDatabase` vacía también los empaques que siembra la migración: las pruebas los recrean con
 * esto y reciben el id por nombre.
 */
export async function seedPackagingItems(prisma: PrismaClient) {
  const ids = new Map<string, string>();
  for (const [index, item] of DEFAULT_PACKAGING_ITEMS.entries()) {
    const row = await prisma.packagingItem.create({
      data: { name: item.name, unitCost: item.unitCost, sortOrder: index + 1 },
    });
    ids.set(item.name, row.id);
  }
  const id = (name: (typeof DEFAULT_PACKAGING_ITEMS)[number]['name']) => {
    const found = ids.get(name);
    if (!found) throw new Error(`Falta el empaque ${name}`);
    return found;
  };
  return id;
}

/** Entrada de empaques con el libro real (para pruebas que no prueban la entrada). */
export function stockPackaging(
  prisma: PrismaClient,
  itemId: string,
  quantity: number,
  userId: string,
) {
  return prisma.$transaction(async (tx) => {
    const item = await lockPackagingItem(tx, itemId);
    return applyPackagingChanges(tx, [{ item, type: 'ENTRY', quantity, userId }]);
  });
}

export const packagingStockOf = async (prisma: PrismaClient, itemId: string) =>
  (await prisma.packagingItem.findUniqueOrThrow({ where: { id: itemId } })).stock;
