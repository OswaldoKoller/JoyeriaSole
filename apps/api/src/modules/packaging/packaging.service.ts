import {
  packagingItemSchema,
  type CreatePackagingItemInput,
  type PackagingCorrectionInput,
  type PackagingEntryInput,
  type PackagingItem,
  type PackagingMovement,
  type UpdatePackagingItemInput,
} from '@joyeria/shared';
import type { FastifyRequest } from 'fastify';
import type { Prisma, PackagingItem as PackagingItemRow } from '../../generated/prisma/client.ts';
import { idempotentTransaction } from '../../lib/idempotency.ts';
import { BusinessRuleError, ConflictError, NotFoundError } from '../../lib/errors.ts';
import { canSeeCosts } from '../../lib/permissions.ts';
import type { PrismaClient } from '../../lib/prisma.ts';
import { getAuth } from '../../plugins/auth.ts';
import { idempotencyOf } from '../../plugins/idempotency.ts';
import { recordAudit } from '../audit/audit.service.ts';
import { applyPackagingChanges, lockPackagingItem } from './packaging-ledger.ts';

function toItem(row: PackagingItemRow, withCost: boolean): PackagingItem {
  return {
    id: row.id,
    name: row.name,
    unitCost: withCost ? row.unitCost.toFixed(2) : null,
    stock: row.stock,
    minStock: row.minStock,
    lowStock: row.minStock > 0 && row.stock <= row.minStock,
    isActive: row.isActive,
  };
}

/** Estado auditado de un empaque (siempre con costo: la auditoría es del Administrador). */
function auditState(row: PackagingItemRow) {
  return {
    name: row.name,
    unitCost: row.unitCost.toFixed(2),
    stock: row.stock,
    minStock: row.minStock,
    isActive: row.isActive,
  };
}

/**
 * Lista de empaques y su stock (ADR-027). La lista y el costo los administra el Administrador
 * (`settings:manage`); las entradas y correcciones de stock, quien tenga `packaging:manage`. El
 * Vendedor solo ve nombre y stock (sin costos, P-02).
 */
export class PackagingService {
  constructor(private readonly prisma: PrismaClient) {}

  async list(includeInactive: boolean, request: FastifyRequest): Promise<PackagingItem[]> {
    const rows = await this.prisma.packagingItem.findMany({
      where: includeInactive ? {} : { isActive: true },
      orderBy: [{ isActive: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    });
    const withCost = canSeeCosts(request);
    return rows.map((row) => toItem(row, withCost));
  }

  async create(input: CreatePackagingItemInput, request: FastifyRequest): Promise<PackagingItem> {
    return this.prisma.$transaction(async (tx) => {
      await this.assertNameFree(tx, input.name);
      const last = await tx.packagingItem.aggregate({ _max: { sortOrder: true } });
      const row = await tx.packagingItem.create({
        data: {
          name: input.name,
          unitCost: input.unitCost,
          minStock: input.minStock,
          sortOrder: (last._max.sortOrder ?? 0) + 1,
        },
      });
      await recordAudit(
        tx,
        {
          action: 'packaging_item.created',
          entityType: 'PackagingItem',
          entityId: row.id,
          after: auditState(row),
        },
        request,
      );
      return toItem(row, canSeeCosts(request));
    });
  }

  async update(
    id: string,
    input: UpdatePackagingItemInput,
    request: FastifyRequest,
  ): Promise<PackagingItem> {
    return this.prisma.$transaction(async (tx) => {
      await lockPackagingItem(tx, id);
      const previous = await tx.packagingItem.findUniqueOrThrow({ where: { id } });
      if (input.name && input.name.toLowerCase() !== previous.name.toLowerCase()) {
        await this.assertNameFree(tx, input.name, id);
      }
      const updated = await tx.packagingItem.update({ where: { id }, data: input });
      await recordAudit(
        tx,
        {
          action:
            previous.isActive !== updated.isActive
              ? updated.isActive
                ? 'packaging_item.activated'
                : 'packaging_item.deactivated'
              : 'packaging_item.updated',
          entityType: 'PackagingItem',
          entityId: id,
          before: auditState(previous),
          after: auditState(updated),
        },
        request,
      );
      return toItem(updated, canSeeCosts(request));
    });
  }

  /** Entrada (compra o reposición). Idempotente con `Idempotency-Key` opcional. */
  async entry(
    id: string,
    input: PackagingEntryInput,
    request: FastifyRequest,
  ): Promise<PackagingItem> {
    const { user } = getAuth(request);
    return idempotentTransaction(
      this.prisma,
      { context: idempotencyOf(request), responseSchema: packagingItemSchema },
      async (tx) => {
        const item = await lockPackagingItem(tx, id);
        const [applied] = await applyPackagingChanges(tx, [
          {
            item,
            type: 'ENTRY',
            quantity: input.quantity,
            note: input.note ?? null,
            userId: user.id,
          },
        ]);
        await recordAudit(
          tx,
          {
            action: 'packaging.entry',
            entityType: 'PackagingItem',
            entityId: id,
            after: {
              name: item.name,
              quantity: input.quantity,
              balanceBefore: applied?.balanceBefore ?? null,
              balanceAfter: applied?.balanceAfter ?? null,
              movementId: applied?.movementId.toString() ?? null,
              note: input.note ?? null,
            },
          },
          request,
        );
        return toItem(
          await tx.packagingItem.findUniqueOrThrow({ where: { id } }),
          canSeeCosts(request),
        );
      },
    );
  }

  /** Corrección: se indica la cantidad real y el motivo; se registra la diferencia. */
  async correction(
    id: string,
    input: PackagingCorrectionInput,
    request: FastifyRequest,
  ): Promise<PackagingItem> {
    const { user } = getAuth(request);
    return idempotentTransaction(
      this.prisma,
      { context: idempotencyOf(request), responseSchema: packagingItemSchema },
      async (tx) => {
        const item = await lockPackagingItem(tx, id);
        const difference = input.countedStock - item.stock;
        if (difference === 0) {
          throw new BusinessRuleError(
            `El stock de ${item.name} ya es ${String(item.stock)}: no hay nada que corregir.`,
          );
        }
        const [applied] = await applyPackagingChanges(tx, [
          { item, type: 'CORRECTION', quantity: difference, note: input.reason, userId: user.id },
        ]);
        await recordAudit(
          tx,
          {
            action: 'packaging.correction',
            entityType: 'PackagingItem',
            entityId: id,
            before: { stock: item.stock },
            after: {
              name: item.name,
              stock: input.countedStock,
              difference,
              reason: input.reason,
              movementId: applied?.movementId.toString() ?? null,
            },
          },
          request,
        );
        return toItem(
          await tx.packagingItem.findUniqueOrThrow({ where: { id } }),
          canSeeCosts(request),
        );
      },
    );
  }

  /** Historial de movimientos de un empaque, del más reciente al más antiguo. */
  async movements(
    id: string,
    query: { page: number; pageSize: number },
    request: FastifyRequest,
  ): Promise<{
    data: PackagingMovement[];
    meta: { page: number; pageSize: number; total: number };
  }> {
    const exists = await this.prisma.packagingItem.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!exists) throw new NotFoundError('Empaque no encontrado');
    const withCost = canSeeCosts(request);
    const [rows, total] = await Promise.all([
      this.prisma.packagingMovement.findMany({
        where: { itemId: id },
        include: { user: { select: { name: true } }, sale: { select: { number: true } } },
        orderBy: { id: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.prisma.packagingMovement.count({ where: { itemId: id } }),
    ]);
    return {
      data: rows.map((row) => ({
        id: row.id.toString(),
        type: row.type,
        quantity: row.quantity,
        balanceBefore: row.balanceBefore,
        balanceAfter: row.balanceAfter,
        unitCost: withCost ? row.unitCost.toFixed(2) : null,
        saleId: row.saleId,
        saleNumber: row.sale?.number ?? null,
        note: row.note,
        userName: row.user.name,
        createdAt: row.createdAt.toISOString(),
      })),
      meta: { page: query.page, pageSize: query.pageSize, total },
    };
  }

  private async assertNameFree(tx: Prisma.TransactionClient, name: string, exceptId?: string) {
    const duplicate = await tx.packagingItem.findFirst({
      where: {
        name: { equals: name, mode: 'insensitive' },
        ...(exceptId && { id: { not: exceptId } }),
      },
      select: { id: true },
    });
    if (duplicate) throw new ConflictError('Ya existe un empaque con ese nombre.');
  }
}
