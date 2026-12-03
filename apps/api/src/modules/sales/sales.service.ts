import {
  dayRangeLaPaz,
  formatMoney,
  isPaymentMethodCode,
  parseMoney,
  PERMISSIONS,
  REFERENCE_TYPES,
  saleDetailSchema,
  type AddSalePackagingInput,
  type CreateSaleInput,
  type PaymentMethod,
  type SaleDetail,
  type SaleListQuery,
  type SalePackaging,
  type SaleSummary,
} from '@joyeria/shared';
import type { FastifyRequest } from 'fastify';
import type { Prisma } from '../../generated/prisma/client.ts';
import { BusinessRuleError, IdempotencyKeyReusedError, NotFoundError } from '../../lib/errors.ts';
import { idempotentTransaction, type IdempotencyContext } from '../../lib/idempotency.ts';
import type { PrismaClient } from '../../lib/prisma.ts';
import { getAuth } from '../../plugins/auth.ts';
import { idempotencyOf, requiredIdempotencyOf } from '../../plugins/idempotency.ts';
import { recordAudit } from '../audit/audit.service.ts';
import { lockOpenCashSession } from '../cash/cash-locks.ts';
import { applyStockChanges } from '../inventory/stock-ledger.ts';
import { lockVariantsAndBalances } from '../inventory/stock-locks.ts';
import {
  deliverSalePackaging,
  type AppliedPackagingChange,
} from '../packaging/packaging-ledger.ts';
import { planPayments, planSale, type PaymentMethodRow } from './sale-math.ts';
import { loadVariantSnapshots } from './variant-snapshots.ts';

type Db = PrismaClient | Prisma.TransactionClient;

const saleInclude = {
  cashSession: { select: { number: true } },
  items: { orderBy: { id: 'asc' } },
  payments: { include: { method: { select: { code: true, sortOrder: true } } } },
  _count: { select: { prints: true } },
} satisfies Prisma.SaleInclude;
type SaleWithRelations = Prisma.SaleGetPayload<{ include: typeof saleInclude }>;

/** El detalle agrega los empaques entregados (sin costos: las respuestas de ventas no los llevan). */
const saleDetailInclude = {
  ...saleInclude,
  packaging: {
    select: { itemId: true, itemName: true, quantity: true, type: true },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.SaleInclude;

/** Empaques de una venta, sumados por empaque y por momento (al confirmar / agregado después). */
function salePackaging(
  movements: { itemId: string; itemName: string; quantity: number; type: string }[],
): SalePackaging[] {
  const grouped = new Map<string, SalePackaging>();
  for (const movement of movements) {
    const addedLater = movement.type === 'SALE_ADDED';
    const key = `${movement.itemId}:${String(addedLater)}`;
    const current = grouped.get(key);
    grouped.set(key, {
      itemId: movement.itemId,
      name: current?.name ?? movement.itemName,
      quantity: (current?.quantity ?? 0) - movement.quantity,
      addedLater,
    });
  }
  return [...grouped.values()];
}

/** Resumen auditado de los empaques entregados (con el costo de referencia del momento). */
function packagingAudit(applied: AppliedPackagingChange[]) {
  return applied.map((change) => ({
    itemId: change.itemId,
    name: change.name,
    quantity: -change.quantity,
    unitCost: change.unitCost,
    balanceAfter: change.balanceAfter,
    movementId: change.movementId.toString(),
  }));
}

const optionalMoney = (value: Prisma.Decimal | null) => (value === null ? null : value.toFixed(2));

/** Códigos de medio de una venta, en el orden del catálogo (solo los conocidos). */
function methodCodes(payments: { method: { code: string; sortOrder: number } }[]) {
  return [...payments]
    .sort((a, b) => a.method.sortOrder - b.method.sortOrder)
    .flatMap(({ method }) => (isPaymentMethodCode(method.code) ? [method.code] : []));
}

/** ¿Puede ver las ventas de todos? Sin `sales:read-all`, solo las propias (D-02). */
export function canReadAllSales(request: FastifyRequest): boolean {
  return getAuth(request).user.permissions.includes(PERMISSIONS.SALES_READ_ALL);
}

/**
 * Venta de mostrador (E1; ADR-022). Una venta confirmada es INMUTABLE: este servicio solo crea y
 * consulta; no existe edición, borrado ni reversión (DEC-V07). El stock se descuenta SOLO con
 * `applyStockChanges` del módulo de inventario (movimiento SALE). Ninguna respuesta contiene costos.
 * Los empaques entregados (ADR-027) se registran en su propio libro (`modules/packaging`) y no
 * tocan la venta; agregar uno olvidado después tampoco la modifica.
 */
export class SalesService {
  constructor(private readonly prisma: PrismaClient) {}

  /** V1 · Medios de pago activos. */
  async paymentMethods(): Promise<PaymentMethod[]> {
    const rows = await this.prisma.paymentMethod.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
    });
    return rows.flatMap((row) =>
      isPaymentMethodCode(row.code) ? [{ code: row.code, name: row.name, isCash: row.isCash }] : [],
    );
  }

  /**
   * V2 · Confirmación atómica e idempotente (clave obligatoria). Orden (plan 11 §4.5 y §3.12):
   *  1. repetición (clave genérica y columna `client_request_id`), antes de exigir caja;
   *  2. FOR SHARE de la sesión abierta (422 CASH_SESSION_REQUIRED);
   *  3. FOR UPDATE de variantes y saldos en el orden global del libro;
   *  4. repetición bajo bloqueo; 5. validaciones con datos vigentes; 6. pagos;
   *  7. libro (`applyStockChanges`, SALE); 8. venta, líneas, pagos y auditoría; 9. COMMIT
   *     (triggers diferidos de integridad); 10. ante cualquier error, se vuelve a buscar la repetición.
   */
  async create(input: CreateSaleInput, request: FastifyRequest): Promise<SaleDetail> {
    const context = requiredIdempotencyOf(request);
    const { user } = getAuth(request);
    try {
      return await idempotentTransaction(
        this.prisma,
        { context, responseSchema: saleDetailSchema },
        async (tx) => {
          const replay = await this.domainReplay(tx, context, user.id);
          if (replay) return replay;

          const session = await lockOpenCashSession(tx);
          const variantIds = input.items.map((item) => item.variantId);
          await lockVariantsAndBalances(tx, variantIds);
          const lockedReplay = await this.domainReplay(tx, context, user.id);
          if (lockedReplay) return lockedReplay;

          const plan = planSale(
            input.items,
            input.expectedTotal,
            await loadVariantSnapshots(tx, variantIds),
          );
          const methods = await tx.paymentMethod.findMany({
            where: { code: { in: input.payments.map((payment) => payment.methodCode) } },
          });
          const payments = planPayments(
            input.payments,
            plan.totalCents,
            new Map<string, PaymentMethodRow>(methods.map((method) => [method.code, method])),
          );

          const [generated] = await tx.$queryRaw<{ id: string }[]>`SELECT uuidv7()::text AS id`;
          if (!generated) throw new Error('No se pudo generar el identificador de la venta');
          const saleId = generated.id;

          const applied = await applyStockChanges(
            tx,
            plan.lines.map((line) => ({
              variantId: line.variantId,
              type: 'SALE' as const,
              quantity: -line.quantity,
              unitCost: line.unitCost,
              referenceType: REFERENCE_TYPES.SALE,
              referenceId: saleId,
              userId: user.id,
              label: line.sku,
            })),
            { requireActive: true },
          );

          const sale = await tx.sale.create({
            data: {
              id: saleId,
              cashSessionId: session.id,
              sellerId: user.id,
              sellerName: user.name,
              total: plan.total,
              clientRequestId: context.key,
              requestHash: context.requestHash,
            },
          });
          await tx.saleItem.createMany({
            data: plan.lines.map((line, index) => {
              const movement = applied[index];
              if (!movement) throw new Error('Falta el movimiento de una línea de la venta');
              return {
                saleId,
                variantId: line.variantId,
                quantity: line.quantity,
                unitPrice: line.unitPrice,
                lineTotal: line.lineTotal,
                unitCostSnapshot: line.unitCost,
                sku: line.sku,
                productName: line.productName,
                variantLabel: line.variantLabel,
                movementId: movement.movementId,
              };
            }),
          });
          await tx.salePayment.createMany({
            data: payments.map((payment) => ({
              saleId,
              methodId: payment.methodId,
              methodIsCash: payment.isCash,
              methodName: payment.methodName,
              amount: formatMoney(payment.amountCents),
              tenderedAmount:
                payment.tenderedCents === null ? null : formatMoney(payment.tenderedCents),
              changeGiven: payment.changeCents === null ? null : formatMoney(payment.changeCents),
              reference: payment.reference,
            })),
          });
          // Empaques (ADR-027): después de la venta (la FK los liga a ella) y con los empaques
          // bloqueados al final del orden global. No cambian el total, los pagos ni la caja.
          const packaging = await deliverSalePackaging(tx, {
            items: input.packaging,
            saleId,
            type: 'SALE',
            userId: user.id,
          });
          await recordAudit(
            tx,
            {
              action: 'sale.created',
              entityType: 'Sale',
              entityId: saleId,
              after: {
                number: sale.number,
                cashSessionId: session.id,
                cashSessionNumber: session.number,
                total: plan.total,
                items: plan.lines.map((line, index) => ({
                  variantId: line.variantId,
                  sku: line.sku,
                  quantity: line.quantity,
                  unitPrice: line.unitPrice,
                  lineTotal: line.lineTotal,
                  movementId: applied[index]?.movementId.toString() ?? null,
                  balanceAfter: applied[index]?.balanceAfter ?? null,
                })),
                payments: payments.map((payment) => ({
                  methodCode: payment.methodCode,
                  amount: formatMoney(payment.amountCents),
                  tendered:
                    payment.tenderedCents === null ? null : formatMoney(payment.tenderedCents),
                  changeGiven:
                    payment.changeCents === null ? null : formatMoney(payment.changeCents),
                })),
                packaging: packagingAudit(packaging),
              },
            },
            request,
          );
          return this.loadDetail(tx, saleId);
        },
      );
    } catch (error) {
      // Paso 10: si la venta de esta clave ya existe (p. ej. la respuesta se perdió y el reintento
      // chocó con el índice único), se responde la repetición en vez del error.
      if (error instanceof IdempotencyKeyReusedError) throw error;
      const replay = await this.domainReplay(this.prisma, context, user.id);
      if (replay) return replay;
      throw error;
    }
  }

  /** V3 · Listado paginado (más recientes primero). Sin `sales:read-all`, solo las propias. */
  async list(
    query: SaleListQuery,
    request: FastifyRequest,
  ): Promise<{ data: SaleSummary[]; meta: { page: number; pageSize: number; total: number } }> {
    const { user } = getAuth(request);
    const meta = { page: query.page, pageSize: query.pageSize };
    const readAll = canReadAllSales(request);
    if (!readAll && query.sellerId && query.sellerId !== user.id) {
      return { data: [], meta: { ...meta, total: 0 } };
    }
    const sellerId = readAll ? query.sellerId : user.id;
    const where: Prisma.SaleWhereInput = {
      ...(sellerId && { sellerId }),
      ...(query.number && { number: query.number }),
      ...(query.cashSessionId && { cashSessionId: query.cashSessionId }),
      ...(query.methodCode && { payments: { some: { method: { code: query.methodCode } } } }),
      ...((query.from || query.to) && {
        soldAt: {
          ...(query.from && { gte: dayRangeLaPaz(query.from).start }),
          ...(query.to && { lte: dayRangeLaPaz(query.to).end }),
        },
      }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.sale.findMany({
        where,
        include: saleInclude,
        orderBy: [{ soldAt: 'desc' }, { number: 'desc' }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.prisma.sale.count({ where }),
    ]);
    return { data: rows.map((row) => this.toSummary(row)), meta: { ...meta, total } };
  }

  /** V4 · Detalle. Inexistente o ajena sin `sales:read-all` → 404 (no revela existencia). */
  async get(id: string, request: FastifyRequest): Promise<SaleDetail> {
    await this.assertVisible(this.prisma, id, request);
    return this.loadDetail(this.prisma, id);
  }

  /** 404 si la venta no existe o es ajena y la persona solo ve las suyas. */
  async assertVisible(db: Db, id: string, request: FastifyRequest): Promise<void> {
    const sale = await db.sale.findUnique({ where: { id }, select: { sellerId: true } });
    if (!sale || (!canReadAllSales(request) && sale.sellerId !== getAuth(request).user.id)) {
      throw new NotFoundError('Venta no encontrada');
    }
  }

  /**
   * Agrega a una venta YA REGISTRADA un empaque que se olvidó marcar (ADR-027). No modifica la
   * venta: ni líneas, ni total, ni pagos, ni comprobante (DEC-V07); solo registra la salida del
   * stock de empaques ligada a la venta, con auditoría. Quien tiene `packaging:manage` puede
   * hacerlo en cualquier venta y en cualquier momento; el vendedor, solo en sus ventas y mientras
   * la caja de la venta siga abierta (decisión del 2026-12-02).
   */
  async addPackaging(
    id: string,
    input: AddSalePackagingInput,
    request: FastifyRequest,
  ): Promise<SaleDetail> {
    const { user } = getAuth(request);
    const manager = user.permissions.includes(PERMISSIONS.PACKAGING_MANAGE);
    return idempotentTransaction(
      this.prisma,
      { context: idempotencyOf(request), responseSchema: saleDetailSchema },
      async (tx) => {
        const sale = await tx.sale.findUnique({
          where: { id },
          select: { number: true, sellerId: true, cashSessionId: true },
        });
        // Una venta ajena (sin `packaging:manage`) responde 404, igual que el detalle (D-02).
        if (!sale || (!manager && sale.sellerId !== user.id)) {
          throw new NotFoundError('Venta no encontrada');
        }
        if (!manager) {
          // Mismo orden de bloqueo que la venta: primero la caja (compartido), luego los empaques.
          const [session] = await tx.$queryRaw<{ status: string }[]>`
            SELECT status::text AS status FROM cash_sessions
            WHERE id = ${sale.cashSessionId}::uuid FOR SHARE`;
          if (session?.status !== 'OPEN') {
            throw new BusinessRuleError(
              'La caja de esta venta ya se cerró: pida al Administrador o al Responsable de inventario que registre el empaque.',
            );
          }
        }
        const applied = await deliverSalePackaging(tx, {
          items: input.items,
          saleId: id,
          type: 'SALE_ADDED',
          userId: user.id,
          note: input.note ?? null,
        });
        await recordAudit(
          tx,
          {
            action: 'sale.packaging_added',
            entityType: 'Sale',
            entityId: id,
            after: {
              number: sale.number,
              packaging: packagingAudit(applied),
              note: input.note ?? null,
            },
          },
          request,
        );
        return this.loadDetail(tx, id);
      },
    );
  }

  async loadDetail(db: Db, id: string): Promise<SaleDetail> {
    const sale = await db.sale.findUnique({ where: { id }, include: saleDetailInclude });
    if (!sale) throw new NotFoundError('Venta no encontrada');
    const payments = [...sale.payments].sort((a, b) => a.method.sortOrder - b.method.sortOrder);
    const change = payments.reduce(
      (sum, payment) =>
        sum + (payment.changeGiven ? parseMoney(payment.changeGiven.toFixed(2)) : 0n),
      0n,
    );
    return {
      ...this.toSummary(sale),
      // Sin unit_cost_snapshot: ninguna respuesta de ventas contiene costos (R-25).
      items: sale.items.map((item) => ({
        variantId: item.variantId,
        sku: item.sku,
        productName: item.productName,
        variantLabel: item.variantLabel,
        quantity: item.quantity,
        unitPrice: item.unitPrice.toFixed(2),
        lineTotal: item.lineTotal.toFixed(2),
      })),
      payments: payments.flatMap((payment) =>
        isPaymentMethodCode(payment.method.code)
          ? [
              {
                methodCode: payment.method.code,
                methodName: payment.methodName,
                amount: payment.amount.toFixed(2),
                tendered: optionalMoney(payment.tenderedAmount),
                changeGiven: optionalMoney(payment.changeGiven),
                reference: payment.reference,
              },
            ]
          : [],
      ),
      changeGiven: formatMoney(change),
      receiptPrints: sale._count.prints,
      packaging: salePackaging(sale.packaging),
    };
  }

  private toSummary(sale: SaleWithRelations): SaleSummary {
    return {
      id: sale.id,
      number: sale.number,
      soldAt: sale.soldAt.toISOString(),
      sellerId: sale.sellerId,
      sellerName: sale.sellerName,
      total: sale.total.toFixed(2),
      itemsCount: sale.items.length,
      paymentMethods: methodCodes(sale.payments),
      cashSessionId: sale.cashSessionId,
      cashSessionNumber: sale.cashSession.number,
    };
  }

  /**
   * Repetición por la columna de dominio `sales.client_request_id` (cubre una clave genérica vencida
   * y el paso 10). Misma clave con otro cuerpo u otro vendedor → 409 IDEMPOTENCY_KEY_REUSED.
   * El hash no incluye la sesión de caja, la hora ni el usuario (I-4): el usuario se compara aparte.
   */
  private async domainReplay(
    db: Db,
    context: IdempotencyContext,
    userId: string,
  ): Promise<SaleDetail | null> {
    const sale = await db.sale.findUnique({
      where: { clientRequestId: context.key },
      select: { id: true, requestHash: true, sellerId: true },
    });
    if (!sale) return null;
    if (sale.requestHash !== context.requestHash || sale.sellerId !== userId) {
      throw new IdempotencyKeyReusedError();
    }
    context.onReplay?.();
    return this.loadDetail(db, sale.id);
  }
}
