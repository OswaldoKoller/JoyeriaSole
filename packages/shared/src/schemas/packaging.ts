import { z } from 'zod';
import { businessDaySchema, withValidDateRange } from './inventory.ts';
import { moneyInputSchema, moneyOutputSchema, optionalText, pageQueryShape } from './money.ts';

/**
 * Empaques entregados con la venta (pedido del cliente del 2026-12-02, ADR-027): bolsas y cajas que
 * se regalan con cada compra. NO se cobran (no cambian el total, el comprobante ni la caja), tienen
 * su propia lista y su propio stock (no son productos del catálogo) y su costo es un valor fijo de
 * referencia que solo cambia el Administrador. Cada entrega guarda el costo del momento.
 */

/** Los cinco empaques acordados con el cliente y su costo inicial (Bs). La migración los crea. */
export const DEFAULT_PACKAGING_ITEMS = [
  { name: 'Caja Pandora', unitCost: '20.00' },
  { name: 'Caja Solé', unitCost: '5.50' },
  { name: 'Bolsa Pandora', unitCost: '10.00' },
  { name: 'Bolsa café / de regalo', unitCost: '1.00' },
  { name: 'Caja de envío', unitCost: '5.50' },
] as const;

/** Límites técnicos (no de negocio): unidades de un empaque por venta y empaques distintos. */
export const PACKAGING_MAX_QUANTITY = 99;
export const PACKAGING_MAX_LINES = 20;
export const PACKAGING_NAME_MAX_LENGTH = 100;
export const PACKAGING_NOTE_MAX_LENGTH = 300;
/** Unidades de una entrada de empaques (compra de bolsas o cajas). */
export const PACKAGING_ENTRY_MAX_QUANTITY = 100_000;

/**
 * Tipos de movimiento del stock de empaques: entrada (compra), corrección (con motivo), entregado
 * con una venta y agregado después a una venta ya registrada.
 */
export const PACKAGING_MOVEMENT_TYPES = ['ENTRY', 'CORRECTION', 'SALE', 'SALE_ADDED'] as const;
export type PackagingMovementType = (typeof PACKAGING_MOVEMENT_TYPES)[number];

export const PACKAGING_MOVEMENT_LABELS: Record<PackagingMovementType, string> = {
  ENTRY: 'Entrada',
  CORRECTION: 'Corrección',
  SALE: 'Entregado con la venta',
  SALE_ADDED: 'Agregado después a la venta',
};

const name = z
  .string()
  .trim()
  .min(2, 'El nombre debe tener al menos 2 caracteres')
  .max(PACKAGING_NAME_MAX_LENGTH, `El nombre admite hasta ${PACKAGING_NAME_MAX_LENGTH} caracteres`);

const minStock = z
  .number({ error: 'Indique el stock mínimo' })
  .int('El stock mínimo debe ser un número entero')
  .min(0, 'El stock mínimo no puede ser negativo')
  .max(PACKAGING_ENTRY_MAX_QUANTITY);

/** Empaque de la lista. `unitCost` es `null` para quien no ve costos (el Vendedor, P-02). */
export const packagingItemSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  unitCost: moneyOutputSchema.nullable(),
  stock: z.number().int(),
  minStock: z.number().int(),
  /** Stock en o por debajo del mínimo (con mínimo mayor que cero). */
  lowStock: z.boolean(),
  isActive: z.boolean(),
});

export const packagingListQuerySchema = z.strictObject({
  /** `true`: también los desactivados (pantalla «Empaques»). La venta solo usa los activos. */
  includeInactive: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
});

export const createPackagingItemSchema = z.strictObject({
  name,
  unitCost: moneyInputSchema,
  minStock: minStock.default(0),
});

export const updatePackagingItemSchema = z
  .strictObject({
    name: name.optional(),
    unitCost: moneyInputSchema.optional(),
    minStock: minStock.optional(),
    isActive: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Indique al menos un cambio');

export const packagingIdParamsSchema = z.strictObject({ id: z.uuid() });

/** Entrada de empaques (compra o reposición). */
export const packagingEntrySchema = z.strictObject({
  quantity: z
    .number({ error: 'Indique la cantidad' })
    .int('La cantidad debe ser un número entero')
    .min(1, 'La cantidad mínima es 1')
    .max(PACKAGING_ENTRY_MAX_QUANTITY, 'La cantidad es demasiado grande'),
  note: optionalText(PACKAGING_NOTE_MAX_LENGTH, 'La observación es demasiado larga'),
});

/** Corrección del stock: se indica la cantidad REAL y el motivo; el sistema registra la diferencia. */
export const packagingCorrectionSchema = z.strictObject({
  countedStock: z
    .number({ error: 'Indique la cantidad real' })
    .int('La cantidad debe ser un número entero')
    .min(0, 'La cantidad no puede ser negativa')
    .max(PACKAGING_ENTRY_MAX_QUANTITY, 'La cantidad es demasiado grande'),
  reason: z
    .string({ error: 'Indique el motivo' })
    .trim()
    .min(3, 'Indique el motivo de la corrección')
    .max(PACKAGING_NOTE_MAX_LENGTH, 'El motivo es demasiado largo'),
});

export const packagingMovementSchema = z.strictObject({
  id: z.string(),
  type: z.enum(PACKAGING_MOVEMENT_TYPES),
  quantity: z.number().int(),
  balanceBefore: z.number().int(),
  balanceAfter: z.number().int(),
  /** Costo unitario del momento; `null` para quien no ve costos. */
  unitCost: moneyOutputSchema.nullable(),
  saleId: z.uuid().nullable(),
  saleNumber: z.number().int().nullable(),
  note: z.string().nullable(),
  userName: z.string(),
  createdAt: z.string(),
});

export const packagingMovementsQuerySchema = z.strictObject({ ...pageQueryShape });

// ---------------------------------------------------------------------------------------------
// Empaques en la venta
// ---------------------------------------------------------------------------------------------

export const salePackagingInputSchema = z.strictObject({
  itemId: z.uuid(),
  quantity: z
    .number()
    .int('La cantidad debe ser un número entero')
    .min(1, 'La cantidad mínima es 1')
    .max(PACKAGING_MAX_QUANTITY, `La cantidad máxima por empaque es ${PACKAGING_MAX_QUANTITY}`),
});

/** Lista de empaques de una venta: sin repetir el mismo empaque. */
export const salePackagingListSchema = z
  .array(salePackagingInputSchema)
  .max(PACKAGING_MAX_LINES, `Una venta admite hasta ${PACKAGING_MAX_LINES} empaques distintos`)
  .refine(
    (items) => new Set(items.map((item) => item.itemId)).size === items.length,
    'No repita el mismo empaque: cambie la cantidad',
  );

/** Empaque olvidado que se agrega a una venta ya registrada (no cambia montos ni comprobante). */
export const addSalePackagingSchema = z.strictObject({
  items: salePackagingListSchema.refine((items) => items.length > 0, 'Marque al menos un empaque'),
  note: optionalText(PACKAGING_NOTE_MAX_LENGTH, 'La observación es demasiado larga'),
});

/** Empaques entregados con una venta, SIN costos (las respuestas de ventas no llevan costos). */
export const salePackagingSchema = z.strictObject({
  itemId: z.uuid(),
  name: z.string(),
  quantity: z.number().int(),
  /** Agregado después de confirmar la venta. */
  addedLater: z.boolean(),
});

// ---------------------------------------------------------------------------------------------
// Reporte de empaques y ganancia real (Administrador y Responsable)
// ---------------------------------------------------------------------------------------------

/** Filtro del reporte: días de La Paz, ambos inclusive. */
export const profitReportFiltersObject = z.strictObject({
  from: businessDaySchema,
  to: businessDaySchema,
});

export const profitReportFiltersSchema = withValidDateRange(profitReportFiltersObject);

export const profitReportQuerySchema = withValidDateRange(
  profitReportFiltersObject.extend(pageQueryShape),
);

/** Totales: venta − costo de joyas − empaques = ganancia real (los cambios de pieza suman aparte). */
export const profitTotalsSchema = z.strictObject({
  /** Ventas + diferencias cobradas en cambios de pieza. */
  revenue: moneyOutputSchema,
  /** Costo de las joyas vendidas, más la diferencia de costo de los cambios de pieza. */
  jewelryCost: moneyOutputSchema,
  packagingCost: moneyOutputSchema,
  realProfit: moneyOutputSchema,
});

export const profitReportRowSchema = profitTotalsSchema.extend({
  kind: z.enum(['SALE', 'EXCHANGE']),
  /** Id de la venta o del cambio. */
  id: z.uuid(),
  /** VTA-… o CMB-… según `kind`. */
  number: z.number().int(),
  at: z.string(),
  sellerName: z.string(),
  /** La venta de la fila: la misma venta, o la venta a la que pertenece el cambio de pieza. */
  saleId: z.uuid(),
  saleNumber: z.number().int(),
  packaging: z.array(z.strictObject({ name: z.string(), quantity: z.number().int() })),
  /** Alguna pieza sin costo registrado: la ganancia de la fila está sobrestimada. */
  missingCost: z.boolean(),
});

export const profitReportSchema = z.strictObject({
  from: z.string(),
  to: z.string(),
  totals: profitTotalsSchema.extend({
    salesCount: z.number().int(),
    salesTotal: moneyOutputSchema,
    exchangesCount: z.number().int(),
    exchangesDifference: moneyOutputSchema,
    /** Filas (ventas o cambios) con alguna pieza sin costo registrado. */
    missingCostCount: z.number().int(),
  }),
  byPackaging: z.array(
    z.strictObject({
      itemId: z.uuid(),
      name: z.string(),
      quantity: z.number().int(),
      cost: moneyOutputSchema,
    }),
  ),
  bySeller: z.array(
    profitTotalsSchema.extend({
      sellerId: z.uuid(),
      sellerName: z.string(),
      salesCount: z.number().int(),
      exchangesCount: z.number().int(),
    }),
  ),
});

export type PackagingItem = z.infer<typeof packagingItemSchema>;
export type CreatePackagingItemInput = z.infer<typeof createPackagingItemSchema>;
export type UpdatePackagingItemInput = z.infer<typeof updatePackagingItemSchema>;
export type PackagingEntryInput = z.infer<typeof packagingEntrySchema>;
export type PackagingCorrectionInput = z.infer<typeof packagingCorrectionSchema>;
export type PackagingMovement = z.infer<typeof packagingMovementSchema>;
export type SalePackagingInput = z.infer<typeof salePackagingInputSchema>;
export type AddSalePackagingInput = z.infer<typeof addSalePackagingSchema>;
export type SalePackaging = z.infer<typeof salePackagingSchema>;
export type ProfitReportFilters = z.infer<typeof profitReportFiltersSchema>;
export type ProfitReportQuery = z.infer<typeof profitReportQuerySchema>;
export type ProfitReport = z.infer<typeof profitReportSchema>;
export type ProfitReportRow = z.infer<typeof profitReportRowSchema>;
