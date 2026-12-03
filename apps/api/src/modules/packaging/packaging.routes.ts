import {
  PERMISSIONS,
  createPackagingItemSchema,
  packagingCorrectionSchema,
  packagingEntrySchema,
  packagingIdParamsSchema,
  packagingItemSchema,
  packagingListQuerySchema,
  packagingMovementSchema,
  packagingMovementsQuerySchema,
  pageMetaSchema,
  updatePackagingItemSchema,
} from '@joyeria/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { idempotencyHeadersSchema } from '../../plugins/idempotency.ts';
import { PackagingService } from './packaging.service.ts';

const one = z.strictObject({ data: packagingItemSchema });

/**
 * Empaques entregados con la venta (ADR-027), bajo `/packaging`:
 *   - leer la lista: quien vende (para marcar las casillas), quien repone y el Administrador;
 *   - crear, renombrar, cambiar el costo o desactivar: `settings:manage` (solo el Administrador);
 *   - entradas y correcciones de stock: `packaging:manage` (Administrador y Responsable).
 * Ninguna ruta borra empaques ni movimientos (se desactivan; el libro es de solo inserción).
 */
export const packagingRoutes: FastifyPluginAsyncZod = async (app) => {
  const service = new PackagingService(app.prisma);
  const canStock = app.requirePermission(PERMISSIONS.PACKAGING_MANAGE);

  app.get(
    '/',
    {
      preValidation: app.requireAnyPermission(
        PERMISSIONS.SALES_CREATE,
        PERMISSIONS.PACKAGING_MANAGE,
        PERMISSIONS.SETTINGS_MANAGE,
      ),
      schema: {
        querystring: packagingListQuerySchema,
        response: { 200: z.strictObject({ data: z.array(packagingItemSchema) }) },
      },
    },
    async (request) => ({
      data: await service.list(request.query.includeInactive, request),
    }),
  );

  app.post(
    '/',
    {
      preValidation: app.requirePermission(PERMISSIONS.SETTINGS_MANAGE),
      schema: { body: createPackagingItemSchema, response: { 201: one } },
    },
    async (request, reply) =>
      reply.status(201).send({ data: await service.create(request.body, request) }),
  );

  app.patch(
    '/:id',
    {
      preValidation: app.requirePermission(PERMISSIONS.SETTINGS_MANAGE),
      schema: {
        params: packagingIdParamsSchema,
        body: updatePackagingItemSchema,
        response: { 200: one },
      },
    },
    async (request) => ({
      data: await service.update(request.params.id, request.body, request),
    }),
  );

  app.post(
    '/:id/entries',
    {
      preValidation: canStock,
      schema: {
        headers: idempotencyHeadersSchema,
        params: packagingIdParamsSchema,
        body: packagingEntrySchema,
        response: { 200: one, 201: one },
      },
    },
    async (request, reply) => {
      const data = await service.entry(request.params.id, request.body, request);
      return reply.status(request.idempotentReplay ? 200 : 201).send({ data });
    },
  );

  app.post(
    '/:id/corrections',
    {
      preValidation: canStock,
      schema: {
        headers: idempotencyHeadersSchema,
        params: packagingIdParamsSchema,
        body: packagingCorrectionSchema,
        response: { 200: one, 201: one },
      },
    },
    async (request, reply) => {
      const data = await service.correction(request.params.id, request.body, request);
      return reply.status(request.idempotentReplay ? 200 : 201).send({ data });
    },
  );

  app.get(
    '/:id/movements',
    {
      preValidation: app.requireAnyPermission(
        PERMISSIONS.PACKAGING_MANAGE,
        PERMISSIONS.SETTINGS_MANAGE,
      ),
      schema: {
        params: packagingIdParamsSchema,
        querystring: packagingMovementsQuerySchema,
        response: {
          200: z.strictObject({ data: z.array(packagingMovementSchema), meta: pageMetaSchema }),
        },
      },
    },
    async (request) => service.movements(request.params.id, request.query, request),
  );
};
