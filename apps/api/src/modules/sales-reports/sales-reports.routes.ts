import {
  PERMISSIONS,
  pageMetaSchema,
  profitReportFiltersSchema,
  profitReportQuerySchema,
  profitReportRowSchema,
  profitReportSchema,
} from '@joyeria/shared';
import type { FastifyReply } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { CsvExport } from '../inventory/inventory-export.service.ts';
import { ProfitReportService } from './profit-report.service.ts';

/** Cuerpo del CSV: se transmite como flujo, así que la respuesta no se serializa con Zod. */
const csvResponse = z.string();
/** Las exportaciones leen mucho y dejan rastro de auditoría: tope por minuto más estricto. */
const EXPORT_RATE_LIMIT = { max: 20, timeWindow: '1 minute' } as const;

/**
 * Reportes de ventas bajo `/reports` (ADR-027): empaques entregados y ganancia real. Contienen
 * costos: exigen `sales-reports:read` Y `costs:read` (el Vendedor no tiene ninguno, P-02).
 */
export const salesReportsRoutes: FastifyPluginAsyncZod = async (app) => {
  const service = new ProfitReportService(app.prisma);
  const canRead = app.requirePermission(PERMISSIONS.SALES_REPORTS_READ, PERMISSIONS.COSTS_READ);

  app.get(
    '/profit',
    {
      preValidation: canRead,
      schema: {
        querystring: profitReportFiltersSchema,
        response: { 200: z.strictObject({ data: profitReportSchema }) },
      },
    },
    async (request) => ({ data: await service.summary(request.query) }),
  );

  app.get(
    '/profit/rows',
    {
      preValidation: canRead,
      schema: {
        querystring: profitReportQuerySchema,
        response: {
          200: z.strictObject({ data: z.array(profitReportRowSchema), meta: pageMetaSchema }),
        },
      },
    },
    async (request) => service.rows(request.query),
  );

  app.get(
    '/profit/export.csv',
    {
      preValidation: canRead,
      config: { rateLimit: EXPORT_RATE_LIMIT },
      schema: { querystring: profitReportFiltersSchema, response: { 200: csvResponse } },
    },
    async (request, reply) => sendCsv(reply, await service.exportCsv(request.query, request)),
  );
};

/** Cabeceras de una descarga CSV: adjunto con nombre con fecha, sin caché, sin adivinar el tipo. */
function sendCsv(reply: FastifyReply, file: CsvExport) {
  return reply
    .header('content-type', 'text/csv; charset=utf-8')
    .header('content-disposition', `attachment; filename="${file.filename}"`)
    .header('x-content-type-options', 'nosniff')
    .header('x-export-rows', String(file.rows))
    .send(file.stream);
}
