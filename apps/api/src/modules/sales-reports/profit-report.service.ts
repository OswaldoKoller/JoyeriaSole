import {
  CSV_EXPORT_MAX_ROWS,
  dayRangeLaPaz,
  formatExchangeNumber,
  formatSaleNumber,
  type ProfitReport,
  type ProfitReportFilters,
  type ProfitReportQuery,
  type ProfitReportRow,
} from '@joyeria/shared';
import type { FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import { Prisma } from '../../generated/prisma/client.ts';
import { CSV_BOM, csvNumber, csvRow, formatLaPazTimestamp } from '../../lib/csv.ts';
import { BusinessRuleError } from '../../lib/errors.ts';
import type { PrismaClient } from '../../lib/prisma.ts';
import { recordAudit } from '../audit/audit.service.ts';
import type { CsvExport } from '../inventory/inventory-export.service.ts';

interface ReportRowSql {
  kind: 'SALE' | 'EXCHANGE';
  id: string;
  number: number;
  at: Date;
  seller_name: string;
  sale_id: string;
  sale_number: number;
  revenue: string;
  jewelry_cost: string;
  packaging_cost: string;
  real_profit: string;
  missing_cost: boolean;
}

/**
 * Filas del reporte en el periodo (CTE `report`): una por venta (en su fecha) y una por cambio de
 * pieza (en la fecha del cambio). Todo en Bs con 2 decimales:
 *   - venta: ingreso = total; costo de joyas = Σ cantidad × costo al vender (unit_cost_snapshot);
 *     empaques = Σ unidades × costo de referencia guardado en cada entrega (también los agregados
 *     después, que pertenecen a la venta);
 *   - cambio: ingreso = diferencia cobrada; costo = cantidad × (costo de la entregada − costo de la
 *     devuelta), con los costos guardados en sus movimientos del libro; sin empaques (2026-12-02).
 * Ganancia real = ingreso − costo de joyas − empaques. `missing_cost`: alguna pieza con costo 0.
 */
function reportCte(filters: ProfitReportFilters): Prisma.Sql {
  const start = dayRangeLaPaz(filters.from).start;
  const end = dayRangeLaPaz(filters.to).end;
  return Prisma.sql`
    WITH sale_rows AS (
      SELECT 'SALE'::text AS kind, s.id, s.number, s.sold_at AS at, s.seller_id, s.seller_name,
             s.id AS sale_id, s.number AS sale_number,
             s.total AS revenue,
             COALESCE((SELECT ROUND(SUM(i.quantity * i.unit_cost_snapshot), 2)
                         FROM sale_items i WHERE i.sale_id = s.id), 0) AS jewelry_cost,
             COALESCE((SELECT SUM(-m.quantity * m.unit_cost)
                         FROM packaging_movements m WHERE m.sale_id = s.id), 0) AS packaging_cost,
             EXISTS (SELECT 1 FROM sale_items i
                      WHERE i.sale_id = s.id AND i.unit_cost_snapshot = 0) AS missing_cost
        FROM sales s
       WHERE s.sold_at BETWEEN ${start} AND ${end}
    ),
    exchange_rows AS (
      SELECT 'EXCHANGE'::text AS kind, e.id, e.number, e.created_at AS at, e.seller_id,
             e.seller_name, s.id AS sale_id, s.number AS sale_number,
             e.difference AS revenue,
             ROUND(e.quantity * (COALESCE(dm.unit_cost, 0) - COALESCE(rm.unit_cost, 0)), 2)
               AS jewelry_cost,
             0::numeric AS packaging_cost,
             (COALESCE(dm.unit_cost, 0) = 0 OR COALESCE(rm.unit_cost, 0) = 0) AS missing_cost
        FROM sale_exchanges e
        JOIN sales s ON s.id = e.sale_id
        JOIN inventory_movements rm ON rm.id = e.returned_movement_id
        JOIN inventory_movements dm ON dm.id = e.delivered_movement_id
       WHERE e.created_at BETWEEN ${start} AND ${end}
    ),
    report AS (
      SELECT * FROM sale_rows
      UNION ALL
      SELECT * FROM exchange_rows
    )`;
}

/**
 * Reporte de empaques y ganancia real (pedido del cliente del 2026-12-02, ADR-027). Solo lectura;
 * contiene costos, por eso la ruta exige `sales-reports:read` y `costs:read`.
 */
export class ProfitReportService {
  /** `maxRows` solo cambia en las pruebas; en producción rige `CSV_EXPORT_MAX_ROWS`. */
  constructor(
    private readonly prisma: PrismaClient,
    private readonly maxRows: number = CSV_EXPORT_MAX_ROWS,
  ) {}

  /** Totales, empaques entregados y totales por vendedor del periodo. */
  async summary(filters: ProfitReportFilters): Promise<ProfitReport> {
    const cte = reportCte(filters);
    const start = dayRangeLaPaz(filters.from).start;
    const end = dayRangeLaPaz(filters.to).end;
    const [totals, sellers, packaging] = await Promise.all([
      this.prisma.$queryRaw<
        {
          sales_count: number;
          sales_total: string;
          exchanges_count: number;
          exchanges_difference: string;
          revenue: string;
          jewelry_cost: string;
          packaging_cost: string;
          real_profit: string;
          missing_cost_count: number;
        }[]
      >`${cte}
        SELECT COUNT(*) FILTER (WHERE kind = 'SALE')::int AS sales_count,
               ROUND(COALESCE(SUM(revenue) FILTER (WHERE kind = 'SALE'), 0), 2)::text AS sales_total,
               COUNT(*) FILTER (WHERE kind = 'EXCHANGE')::int AS exchanges_count,
               ROUND(COALESCE(SUM(revenue) FILTER (WHERE kind = 'EXCHANGE'), 0), 2)::text AS exchanges_difference,
               ROUND(COALESCE(SUM(revenue), 0), 2)::text AS revenue,
               ROUND(COALESCE(SUM(jewelry_cost), 0), 2)::text AS jewelry_cost,
               ROUND(COALESCE(SUM(packaging_cost), 0), 2)::text AS packaging_cost,
               ROUND(COALESCE(SUM(revenue - jewelry_cost - packaging_cost), 0), 2)::text AS real_profit,
               COUNT(*) FILTER (WHERE missing_cost)::int AS missing_cost_count
          FROM report`,
      this.prisma.$queryRaw<
        {
          seller_id: string;
          seller_name: string;
          sales_count: number;
          exchanges_count: number;
          revenue: string;
          jewelry_cost: string;
          packaging_cost: string;
          real_profit: string;
        }[]
      >`${cte}
        SELECT seller_id::text AS seller_id,
               (array_agg(seller_name ORDER BY at DESC))[1] AS seller_name,
               COUNT(*) FILTER (WHERE kind = 'SALE')::int AS sales_count,
               COUNT(*) FILTER (WHERE kind = 'EXCHANGE')::int AS exchanges_count,
               ROUND(COALESCE(SUM(revenue), 0), 2)::text AS revenue,
               ROUND(COALESCE(SUM(jewelry_cost), 0), 2)::text AS jewelry_cost,
               ROUND(COALESCE(SUM(packaging_cost), 0), 2)::text AS packaging_cost,
               ROUND(COALESCE(SUM(revenue - jewelry_cost - packaging_cost), 0), 2)::text AS real_profit
          FROM report
         GROUP BY seller_id
         ORDER BY SUM(revenue - jewelry_cost - packaging_cost) DESC, 2`,
      this.prisma.$queryRaw<{ item_id: string; name: string; quantity: number; cost: string }[]>`
        SELECT m.item_id::text AS item_id, i.name,
               SUM(-m.quantity)::int AS quantity,
               ROUND(SUM(-m.quantity * m.unit_cost), 2)::text AS cost
          FROM packaging_movements m
          JOIN sales s ON s.id = m.sale_id
          JOIN packaging_items i ON i.id = m.item_id
         WHERE s.sold_at BETWEEN ${start} AND ${end}
         GROUP BY m.item_id, i.name, i.sort_order
         ORDER BY i.sort_order, i.name`,
    ]);
    const total = totals[0];
    if (!total) throw new Error('El resumen del reporte no devolvió filas');
    return {
      from: filters.from,
      to: filters.to,
      totals: {
        salesCount: total.sales_count,
        salesTotal: total.sales_total,
        exchangesCount: total.exchanges_count,
        exchangesDifference: total.exchanges_difference,
        revenue: total.revenue,
        jewelryCost: total.jewelry_cost,
        packagingCost: total.packaging_cost,
        realProfit: total.real_profit,
        missingCostCount: total.missing_cost_count,
      },
      byPackaging: packaging.map((row) => ({
        itemId: row.item_id,
        name: row.name,
        quantity: row.quantity,
        cost: row.cost,
      })),
      bySeller: sellers.map((row) => ({
        sellerId: row.seller_id,
        sellerName: row.seller_name,
        salesCount: row.sales_count,
        exchangesCount: row.exchanges_count,
        revenue: row.revenue,
        jewelryCost: row.jewelry_cost,
        packagingCost: row.packaging_cost,
        realProfit: row.real_profit,
      })),
    };
  }

  /** Detalle por venta y por cambio de pieza, del más reciente al más antiguo (paginado). */
  async rows(
    query: ProfitReportQuery,
  ): Promise<{ data: ProfitReportRow[]; meta: { page: number; pageSize: number; total: number } }> {
    const cte = reportCte(query);
    const [count] = await this.prisma.$queryRaw<{ total: number }[]>`${cte}
      SELECT COUNT(*)::int AS total FROM report`;
    const rows = await this.selectRows(cte, {
      limit: query.pageSize,
      offset: (query.page - 1) * query.pageSize,
    });
    return {
      data: await this.withPackaging(rows),
      meta: { page: query.page, pageSize: query.pageSize, total: count?.total ?? 0 },
    };
  }

  /**
   * CSV del detalle (mismo formato que los reportes mínimos, P-44): primero se cuentan las filas,
   * se aplica el tope y se registra la auditoría; después se arma el archivo.
   */
  async exportCsv(filters: ProfitReportFilters, request: FastifyRequest): Promise<CsvExport> {
    const cte = reportCte(filters);
    const [count] = await this.prisma.$queryRaw<{ total: number }[]>`${cte}
      SELECT COUNT(*)::int AS total FROM report`;
    const total = count?.total ?? 0;
    if (total > this.maxRows) {
      throw new BusinessRuleError(
        `La exportación supera el máximo de ${String(this.maxRows)} filas (${String(total)} encontradas). Elija un periodo más corto e intente de nuevo.`,
      );
    }
    await recordAudit(
      this.prisma,
      {
        action: 'report.profit_exported',
        entityType: 'Report',
        metadata: { from: filters.from, to: filters.to, rows: total },
      },
      request,
    );
    const rows = await this.withPackaging(await this.selectRows(cte, { limit: total, offset: 0 }));
    const header = csvRow([
      'Tipo',
      'Número',
      'Fecha y hora',
      'Vendedor',
      'Venta',
      'Ingreso (Bs)',
      'Costo de joyas (Bs)',
      'Empaques entregados',
      'Gasto en empaques (Bs)',
      'Ganancia real (Bs)',
      'Costo no registrado',
    ]);
    function* lines() {
      yield CSV_BOM + header;
      for (const row of rows) {
        yield csvRow([
          row.kind === 'SALE' ? 'Venta' : 'Cambio de pieza',
          row.kind === 'SALE' ? formatSaleNumber(row.number) : formatExchangeNumber(row.number),
          formatLaPazTimestamp(new Date(row.at)),
          row.sellerName,
          formatSaleNumber(row.saleNumber),
          csvNumber(row.revenue),
          csvNumber(row.jewelryCost),
          row.packaging.map((item) => `${String(item.quantity)} × ${item.name}`).join(', '),
          csvNumber(row.packagingCost),
          csvNumber(row.realProfit),
          row.missingCost ? 'Sí' : 'No',
        ]);
      }
    }
    return {
      filename: `ganancia-real-${filters.from}-a-${filters.to}.csv`,
      rows: total,
      stream: Readable.from(lines()),
    };
  }

  private async selectRows(
    cte: Prisma.Sql,
    page: { limit: number; offset: number },
  ): Promise<ReportRowSql[]> {
    return this.prisma.$queryRaw<ReportRowSql[]>`${cte}
      SELECT kind, id::text AS id, number, at, seller_name,
             sale_id::text AS sale_id, sale_number,
             ROUND(COALESCE(revenue, 0), 2)::text AS revenue,
             ROUND(COALESCE(jewelry_cost, 0), 2)::text AS jewelry_cost,
             ROUND(COALESCE(packaging_cost, 0), 2)::text AS packaging_cost,
             ROUND(COALESCE(revenue - jewelry_cost - packaging_cost, 0), 2)::text AS real_profit,
             missing_cost
        FROM report
       ORDER BY at DESC, kind DESC, number DESC
       LIMIT ${page.limit} OFFSET ${page.offset}`;
  }

  /** Agrega a cada venta los empaques entregados (nombre del momento y unidades). */
  private async withPackaging(rows: ReportRowSql[]): Promise<ProfitReportRow[]> {
    const saleIds = rows.filter((row) => row.kind === 'SALE').map((row) => row.id);
    const packaging =
      saleIds.length === 0
        ? []
        : await this.prisma.$queryRaw<{ sale_id: string; name: string; quantity: number }[]>`
            SELECT sale_id::text AS sale_id, item_name AS name, SUM(-quantity)::int AS quantity
              FROM packaging_movements
             WHERE sale_id = ANY(${saleIds}::uuid[])
             GROUP BY sale_id, item_id, item_name
             ORDER BY MIN(id)`;
    const bySale = new Map<string, { name: string; quantity: number }[]>();
    for (const item of packaging) {
      bySale.set(item.sale_id, [
        ...(bySale.get(item.sale_id) ?? []),
        { name: item.name, quantity: item.quantity },
      ]);
    }
    return rows.map((row) => ({
      kind: row.kind,
      id: row.id,
      number: row.number,
      at: row.at.toISOString(),
      sellerName: row.seller_name,
      saleId: row.sale_id,
      saleNumber: row.sale_number,
      revenue: row.revenue,
      jewelryCost: row.jewelry_cost,
      packagingCost: row.packaging_cost,
      realProfit: row.real_profit,
      packaging: row.kind === 'SALE' ? (bySale.get(row.id) ?? []) : [],
      missingCost: row.missing_cost,
    }));
  }
}
