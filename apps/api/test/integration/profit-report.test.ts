/**
 * Reporte de empaques y ganancia real (ADR-027): ganancia = venta − costo de joyas − empaques;
 * cambios de pieza como filas aparte; piezas sin costo marcadas; permisos y CSV con auditoría.
 */
import { randomUUID } from 'node:crypto';
import {
  ALL_PERMISSIONS,
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSIONS,
  todayInLaPaz,
  type Permission,
} from '@joyeria/shared';
import type { FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../src/app.ts';
import { ProfitReportService } from '../../src/modules/sales-reports/profit-report.service.ts';
import { buildTestApp, login } from '../helpers/app.ts';
import { createTestUser, resetDatabase } from '../helpers/db.ts';
import { seedPackagingItems, stockPackaging } from '../helpers/packaging.ts';
import { createSellableVariant, seedPaymentMethods } from '../helpers/sales.ts';

vi.setConfig({ testTimeout: 120_000 });

const REPORT = '/api/v1/reports/profit';
const MANAGER = [...DEFAULT_ROLE_PERMISSIONS.INVENTORY_MANAGER.permissions];
const SELLER = [...DEFAULT_ROLE_PERMISSIONS.SELLER.permissions];

let app: App;
beforeEach(async () => {
  app = await buildTestApp();
  await resetDatabase(app.prisma);
  await seedPaymentMethods(app.prisma);
});
afterEach(() => app.close());

async function sessionWith(permissions: readonly Permission[]) {
  const { user, password } = await createTestUser(app.prisma, { permissions: [...permissions] });
  const { cookie } = await login(app, user.email, password);
  return { user, cookie };
}

const get = (url: string, cookie: string) =>
  app.inject({ method: 'GET', url, headers: { cookie } });

const post = (url: string, cookie: string, payload: unknown) =>
  app.inject({
    method: 'POST',
    url,
    headers: { cookie, 'idempotency-key': randomUUID() },
    payload: payload as object,
  });

const cash = (amount: string) => ({ methodCode: 'CASH', amount, tendered: amount });

/**
 * Escenario con números conocidos (todo en Bs):
 *   - Venta A (vendedora A): joya de 150 con costo 60, Caja Pandora ×1 (20) y Bolsa café ×2 (1 c/u);
 *     después se agrega otra Bolsa café → empaques 23, ganancia 150 − 60 − 23 = 67.
 *   - Venta B (vendedora B): joya de 150 SIN costo registrado → ganancia 150 (marcada).
 *   - Cambio de la venta A por una joya de 200 con costo 90: se cobran 50 y el costo sube 30
 *     → ganancia del cambio 20.
 * Totales: ingreso 350, joyas 90, empaques 23, ganancia real 237.
 */
async function scenario() {
  const sellerA = await sessionWith(SELLER);
  const sellerB = await sessionWith(SELLER);
  const manager = await sessionWith(MANAGER);
  expect(
    (await post('/api/v1/cash/sessions', manager.cookie, { openingAmount: '0' })).statusCode,
  ).toBe(201);
  const packagingId = await seedPackagingItems(app.prisma);
  const caja = packagingId('Caja Pandora');
  const bolsa = packagingId('Bolsa café / de regalo');
  await stockPackaging(app.prisma, caja, 10, manager.user.id);
  await stockPackaging(app.prisma, bolsa, 10, manager.user.id);

  const ring = await createSellableVariant(app.prisma, { stock: 2, cost: '60.0000' });
  const noCost = await createSellableVariant(app.prisma, { stock: 2, cost: '0.0000' });
  const better = await createSellableVariant(app.prisma, {
    stock: 2,
    cost: '90.0000',
    price: '200.00',
  });

  const saleA = await post('/api/v1/sales', sellerA.cookie, {
    items: [{ variantId: ring.id, quantity: 1, expectedUnitPrice: '150.00' }],
    payments: [cash('150.00')],
    expectedTotal: '150.00',
    packaging: [
      { itemId: caja, quantity: 1 },
      { itemId: bolsa, quantity: 2 },
    ],
  });
  expect(saleA.statusCode).toBe(201);
  const saleB = await post('/api/v1/sales', sellerB.cookie, {
    items: [{ variantId: noCost.id, quantity: 1, expectedUnitPrice: '150.00' }],
    payments: [cash('150.00')],
    expectedTotal: '150.00',
  });
  expect(saleB.statusCode).toBe(201);
  const saleAId = saleA.json().data.id as string;
  const later = await post(`/api/v1/sales/${saleAId}/packaging`, manager.cookie, {
    items: [{ itemId: bolsa, quantity: 1 }],
  });
  expect(later.statusCode).toBe(201);

  const item = await app.prisma.saleItem.findFirstOrThrow({ where: { saleId: saleAId } });
  const exchange = await post('/api/v1/sale-exchanges', sellerA.cookie, {
    saleId: saleAId,
    sourceItemId: item.id,
    deliveredVariantId: better.id,
    quantity: 1,
    expectedDeliveredUnitPrice: '200.00',
    payments: [cash('50.00')],
  });
  expect(exchange.statusCode, exchange.body).toBe(201);
  return { sellerA, sellerB, manager, saleAId, saleBId: saleB.json().data.id as string };
}

const today = todayInLaPaz();
const range = `from=${today}&to=${today}`;

describe('permisos y validación', () => {
  it('401 sin sesión; 403 al Vendedor y a quien no ve costos; 400 con fechas inválidas', async () => {
    for (const url of [
      `${REPORT}?${range}`,
      `${REPORT}/rows?${range}`,
      `${REPORT}/export.csv?${range}`,
    ]) {
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(401);
    }
    const seller = await sessionWith(SELLER);
    const noCosts = await sessionWith([PERMISSIONS.SALES_REPORTS_READ, PERMISSIONS.SALES_READ_ALL]);
    for (const { cookie } of [seller, noCosts]) {
      expect((await get(`${REPORT}?${range}`, cookie)).statusCode).toBe(403);
      expect((await get(`${REPORT}/export.csv?${range}`, cookie)).statusCode).toBe(403);
    }
    const manager = await sessionWith(MANAGER);
    for (const query of [
      '',
      `from=${today}`,
      'from=2026-12-10&to=2026-12-01',
      'from=2026-02-31&to=2026-03-01',
    ]) {
      expect((await get(`${REPORT}?${query}`, manager.cookie)).statusCode, query).toBe(400);
    }
    const empty = await get(`${REPORT}?${range}`, manager.cookie);
    expect(empty.statusCode).toBe(200);
    expect(empty.json().data.totals).toMatchObject({
      salesCount: 0,
      revenue: '0.00',
      realProfit: '0.00',
      missingCostCount: 0,
    });
  });
});

describe('ganancia real', () => {
  it('totales, empaques entregados, por vendedor y detalle (venta − costo de joyas − empaques)', async () => {
    const { manager, sellerA, sellerB, saleAId, saleBId } = await scenario();

    const summary = await get(`${REPORT}?${range}`, manager.cookie);
    expect(summary.statusCode).toBe(200);
    const data = summary.json().data;
    expect(data.totals).toEqual({
      salesCount: 2,
      salesTotal: '300.00',
      exchangesCount: 1,
      exchangesDifference: '50.00',
      revenue: '350.00',
      jewelryCost: '90.00',
      packagingCost: '23.00',
      realProfit: '237.00',
      missingCostCount: 1,
    });
    expect(data.byPackaging).toEqual([
      { itemId: expect.any(String), name: 'Caja Pandora', quantity: 1, cost: '20.00' },
      { itemId: expect.any(String), name: 'Bolsa café / de regalo', quantity: 3, cost: '3.00' },
    ]);
    expect(data.bySeller).toEqual([
      {
        sellerId: sellerB.user.id,
        sellerName: sellerB.user.name,
        salesCount: 1,
        exchangesCount: 0,
        revenue: '150.00',
        jewelryCost: '0.00',
        packagingCost: '0.00',
        realProfit: '150.00',
      },
      {
        sellerId: sellerA.user.id,
        sellerName: sellerA.user.name,
        salesCount: 1,
        exchangesCount: 1,
        revenue: '200.00',
        jewelryCost: '90.00',
        packagingCost: '23.00',
        realProfit: '87.00',
      },
    ]);

    const rows = await get(`${REPORT}/rows?${range}`, manager.cookie);
    expect(rows.json().meta).toEqual({ page: 1, pageSize: 25, total: 3 });
    expect(rows.json().data).toMatchObject([
      {
        kind: 'EXCHANGE',
        saleId: saleAId,
        revenue: '50.00',
        jewelryCost: '30.00',
        packagingCost: '0.00',
        realProfit: '20.00',
        packaging: [],
        missingCost: false,
      },
      {
        kind: 'SALE',
        id: saleBId,
        revenue: '150.00',
        jewelryCost: '0.00',
        realProfit: '150.00',
        packaging: [],
        missingCost: true,
      },
      {
        kind: 'SALE',
        id: saleAId,
        revenue: '150.00',
        jewelryCost: '60.00',
        packagingCost: '23.00',
        realProfit: '67.00',
        packaging: [
          { name: 'Caja Pandora', quantity: 1 },
          { name: 'Bolsa café / de regalo', quantity: 3 },
        ],
        missingCost: false,
      },
    ]);
    const page2 = await get(`${REPORT}/rows?${range}&page=2&pageSize=2`, manager.cookie);
    expect(page2.json().data.map((row: { id: string }) => row.id)).toEqual([saleAId]);

    // Otro periodo: sin filas.
    const other = await get(`${REPORT}?from=2026-01-01&to=2026-01-31`, manager.cookie);
    expect(other.json().data.totals.salesCount).toBe(0);
  });

  it('el costo del empaque es el del momento de la entrega: cambiarlo después no altera el reporte', async () => {
    const { manager } = await scenario();
    const admin = await sessionWith(ALL_PERMISSIONS);
    const caja = await app.prisma.packagingItem.findFirstOrThrow({
      where: { name: 'Caja Pandora' },
    });
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/packaging/${caja.id}`,
      headers: { cookie: admin.cookie },
      payload: { unitCost: '99' },
    });
    expect(patched.statusCode).toBe(200);
    const summary = await get(`${REPORT}?${range}`, manager.cookie);
    expect(summary.json().data.totals.packagingCost).toBe('23.00');
  });
});

describe('CSV', () => {
  it('descarga el detalle con BOM y separador «;», y registra la exportación en auditoría', async () => {
    const { manager } = await scenario();
    const res = await get(`${REPORT}/export.csv?${range}`, manager.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="ganancia-real-${today}-a-${today}.csv"`,
    );
    expect(res.headers['x-export-rows']).toBe('3');
    const lines = res.body.split('\r\n').filter(Boolean);
    expect(lines[0]?.startsWith('﻿Tipo;Número;')).toBe(true);
    expect(lines).toHaveLength(4);
    expect(lines.find((line) => line.startsWith('Cambio de pieza'))).toMatch(
      /;50\.00;30\.00;;0\.00;20\.00;No$/,
    );
    expect(
      lines.some((line) =>
        /;150\.00;60\.00;1 × Caja Pandora, 3 × Bolsa café \/ de regalo;23\.00;67\.00;No$/.test(
          line,
        ),
      ),
    ).toBe(true);
    expect(lines.some((line) => /;150\.00;0\.00;;0\.00;150\.00;Sí$/.test(line))).toBe(true);

    const audit = await app.prisma.auditLog.findFirstOrThrow({
      where: { action: 'report.profit_exported' },
    });
    expect(audit.metadata).toEqual({ from: today, to: today, rows: 3 });
    expect(audit.userId).toBe(manager.user.id);
  });

  it('respeta el tope de filas', async () => {
    await scenario();
    const service = new ProfitReportService(app.prisma, 2);
    await expect(
      service.exportCsv({ from: today, to: today }, {} as FastifyRequest),
    ).rejects.toThrow(/supera el máximo de 2 filas/);
  });
});
