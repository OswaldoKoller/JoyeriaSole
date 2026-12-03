/**
 * Empaques entregados con la venta (ADR-027, pedido del cliente del 2026-12-02): lista y permisos,
 * entradas y correcciones con su libro, empaques al confirmar la venta (sin tocar total, pagos ni
 * comprobante), empaque olvidado agregado después y garantías de la base.
 */
import { randomUUID } from 'node:crypto';
import {
  ALL_PERMISSIONS,
  DEFAULT_ROLE_PERMISSIONS,
  ERROR_CODES,
  PERMISSIONS,
  type Permission,
} from '@joyeria/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../src/app.ts';
import { buildTestApp, login } from '../helpers/app.ts';
import { createTestUser, resetDatabase } from '../helpers/db.ts';
import { packagingStockOf, seedPackagingItems, stockPackaging } from '../helpers/packaging.ts';
import { balanceOf, createSellableVariant, seedPaymentMethods } from '../helpers/sales.ts';

// Cada escenario crea usuarios con Argon2 y varias sesiones: en una PC lenta supera los 20 s.
vi.setConfig({ testTimeout: 120_000 });

const PACKAGING = '/api/v1/packaging';
const SALES = '/api/v1/sales';
const MANAGER = [...DEFAULT_ROLE_PERMISSIONS.INVENTORY_MANAGER.permissions];
const SELLER = [...DEFAULT_ROLE_PERMISSIONS.SELLER.permissions];

let app: App;
let packagingId: Awaited<ReturnType<typeof seedPackagingItems>>;
beforeEach(async () => {
  app = await buildTestApp();
  await resetDatabase(app.prisma);
  await seedPaymentMethods(app.prisma);
  packagingId = await seedPackagingItems(app.prisma);
});
afterEach(() => app.close());

async function sessionWith(permissions: readonly Permission[]) {
  const { user, password } = await createTestUser(app.prisma, { permissions: [...permissions] });
  const { cookie } = await login(app, user.email, password);
  return { user, cookie };
}

const get = (url: string, cookie: string) =>
  app.inject({ method: 'GET', url, headers: { cookie } });

function send(
  method: 'POST' | 'PATCH',
  url: string,
  cookie: string,
  payload: unknown,
  key: string | null = null,
) {
  return app.inject({
    method,
    url,
    headers: { cookie, ...(key && { 'idempotency-key': key }) },
    payload: payload as object,
  });
}

async function openCash(cookie: string, openingAmount = '100') {
  const res = await send('POST', '/api/v1/cash/sessions', cookie, { openingAmount }, randomUUID());
  expect(res.statusCode).toBe(201);
  return res.json().data as { id: string };
}

/** Venta de una pieza en efectivo, con los empaques indicados. */
function saleBody(variantId: string, packaging: { itemId: string; quantity: number }[] = []) {
  return {
    items: [{ variantId, quantity: 1, expectedUnitPrice: '150.00' }],
    payments: [{ methodCode: 'CASH', amount: '150.00', tendered: '150.00' }],
    expectedTotal: '150.00',
    packaging,
  };
}

const sell = (cookie: string, body: unknown, key = randomUUID()) =>
  send('POST', SALES, cookie, body, key);

describe('lista de empaques y permisos', () => {
  it('401 sin sesión; el Vendedor ve nombre y stock SIN costo y no administra', async () => {
    for (const [method, url] of [
      ['GET', PACKAGING],
      ['POST', PACKAGING],
      ['POST', `${PACKAGING}/${packagingId('Caja Pandora')}/entries`],
      ['GET', `${PACKAGING}/${packagingId('Caja Pandora')}/movements`],
    ] as const) {
      const res = await app.inject({ method, url, payload: {} });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }

    const seller = await sessionWith(SELLER);
    const list = await get(PACKAGING, seller.cookie);
    expect(list.statusCode).toBe(200);
    const items = list.json().data as { name: string; unitCost: string | null; stock: number }[];
    expect(items.map((item) => item.name)).toEqual([
      'Caja Pandora',
      'Caja Solé',
      'Bolsa Pandora',
      'Bolsa café / de regalo',
      'Caja de envío',
    ]);
    expect(items.every((item) => item.unitCost === null && item.stock === 0)).toBe(true);

    const id = packagingId('Caja Pandora');
    expect(
      (await send('POST', PACKAGING, seller.cookie, { name: 'Bolsa X', unitCost: '2' })).statusCode,
    ).toBe(403);
    expect(
      (await send('PATCH', `${PACKAGING}/${id}`, seller.cookie, { unitCost: '1' })).statusCode,
    ).toBe(403);
    expect(
      (await send('POST', `${PACKAGING}/${id}/entries`, seller.cookie, { quantity: 5 })).statusCode,
    ).toBe(403);
    expect((await get(`${PACKAGING}/${id}/movements`, seller.cookie)).statusCode).toBe(403);
    // Sin vender ni administrar empaques, ni siquiera la lista.
    const reader = await sessionWith([PERMISSIONS.CATALOG_READ, PERMISSIONS.INVENTORY_READ]);
    expect((await get(PACKAGING, reader.cookie)).statusCode).toBe(403);
  });

  it('el Responsable ve costos y repone, pero la lista y el costo solo los cambia el Administrador', async () => {
    const manager = await sessionWith(MANAGER);
    const list = await get(PACKAGING, manager.cookie);
    expect(list.json().data[0]).toMatchObject({ name: 'Caja Pandora', unitCost: '20.00' });
    const id = packagingId('Caja Solé');
    expect(
      (await send('POST', PACKAGING, manager.cookie, { name: 'Bolsa X', unitCost: '2' }))
        .statusCode,
    ).toBe(403);
    expect(
      (await send('PATCH', `${PACKAGING}/${id}`, manager.cookie, { unitCost: '6' })).statusCode,
    ).toBe(403);
    expect(
      (await send('POST', `${PACKAGING}/${id}/entries`, manager.cookie, { quantity: 5 }))
        .statusCode,
    ).toBe(201);
  });

  it('el Administrador agrega, renombra, cambia el costo y desactiva (con auditoría); nombre repetido → 409', async () => {
    const admin = await sessionWith(ALL_PERMISSIONS);
    const created = await send('POST', PACKAGING, admin.cookie, {
      name: 'Bolsa navideña',
      unitCost: '3.50',
      minStock: 10,
    });
    expect(created.statusCode).toBe(201);
    const item = created.json().data as { id: string };
    expect(created.json().data).toMatchObject({
      name: 'Bolsa navideña',
      unitCost: '3.50',
      stock: 0,
      minStock: 10,
      lowStock: true,
      isActive: true,
    });
    const duplicate = await send('POST', PACKAGING, admin.cookie, {
      name: 'caja pandora',
      unitCost: '1',
    });
    expect(duplicate.statusCode).toBe(409);
    for (const payload of [
      { name: 'X', unitCost: '1' },
      { name: 'Bolsa', unitCost: '-1' },
      { name: 'Bolsa', unitCost: '1', extra: 1 },
    ]) {
      expect(
        (await send('POST', PACKAGING, admin.cookie, payload)).statusCode,
        JSON.stringify(payload),
      ).toBe(400);
    }

    const renamed = await send('PATCH', `${PACKAGING}/${item.id}`, admin.cookie, {
      name: 'Bolsa de Navidad',
      unitCost: '4',
    });
    expect(renamed.json().data).toMatchObject({ name: 'Bolsa de Navidad', unitCost: '4.00' });
    const off = await send('PATCH', `${PACKAGING}/${item.id}`, admin.cookie, { isActive: false });
    expect(off.json().data.isActive).toBe(false);
    // La venta solo ofrece los activos; la pantalla de empaques los ve todos.
    expect((await get(PACKAGING, admin.cookie)).json().data).toHaveLength(5);
    expect((await get(`${PACKAGING}?includeInactive=true`, admin.cookie)).json().data).toHaveLength(
      6,
    );

    const actions = (
      await app.prisma.auditLog.findMany({ where: { entityId: item.id }, orderBy: { id: 'asc' } })
    ).map((row) => row.action);
    expect(actions).toEqual([
      'packaging_item.created',
      'packaging_item.updated',
      'packaging_item.deactivated',
    ]);
  });
});

describe('entradas, correcciones e historial', () => {
  it('una entrada suma, una corrección fija la cantidad real con motivo y todo queda en el libro', async () => {
    const manager = await sessionWith(MANAGER);
    const id = packagingId('Bolsa Pandora');
    const entry = await send('POST', `${PACKAGING}/${id}/entries`, manager.cookie, {
      quantity: 30,
      note: 'Compra de diciembre',
    });
    expect(entry.statusCode).toBe(201);
    expect(entry.json().data.stock).toBe(30);

    const same = await send('POST', `${PACKAGING}/${id}/corrections`, manager.cookie, {
      countedStock: 30,
      reason: 'Conteo',
    });
    expect(same.statusCode).toBe(422);
    expect(
      (await send('POST', `${PACKAGING}/${id}/corrections`, manager.cookie, { countedStock: 28 }))
        .statusCode,
    ).toBe(400);
    const corrected = await send('POST', `${PACKAGING}/${id}/corrections`, manager.cookie, {
      countedStock: 27,
      reason: 'Se mojaron 3 bolsas',
    });
    expect(corrected.json().data.stock).toBe(27);

    const history = await get(`${PACKAGING}/${id}/movements`, manager.cookie);
    expect(history.json().meta.total).toBe(2);
    expect(history.json().data).toMatchObject([
      {
        type: 'CORRECTION',
        quantity: -3,
        balanceBefore: 30,
        balanceAfter: 27,
        note: 'Se mojaron 3 bolsas',
        unitCost: '10.00',
      },
      {
        type: 'ENTRY',
        quantity: 30,
        balanceBefore: 0,
        balanceAfter: 30,
        note: 'Compra de diciembre',
      },
    ]);
    const audit = await app.prisma.auditLog.findMany({
      where: { entityId: id },
      orderBy: { id: 'asc' },
    });
    expect(audit.map((row) => row.action)).toEqual(['packaging.entry', 'packaging.correction']);
  });

  it('la entrada es idempotente con la misma Idempotency-Key', async () => {
    const manager = await sessionWith(MANAGER);
    const id = packagingId('Caja de envío');
    const key = randomUUID();
    const first = await send(
      'POST',
      `${PACKAGING}/${id}/entries`,
      manager.cookie,
      { quantity: 4 },
      key,
    );
    const again = await send(
      'POST',
      `${PACKAGING}/${id}/entries`,
      manager.cookie,
      { quantity: 4 },
      key,
    );
    expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
    expect(await packagingStockOf(app.prisma, id)).toBe(4);
  });
});

describe('empaques en la venta', () => {
  it('se descuentan al confirmar; el total, los pagos, el stock de joyas y el comprobante no cambian', async () => {
    const seller = await sessionWith(SELLER);
    const manager = await sessionWith(MANAGER);
    await openCash(manager.cookie);
    const caja = packagingId('Caja Pandora');
    const bolsa = packagingId('Bolsa café / de regalo');
    await stockPackaging(app.prisma, caja, 5, manager.user.id);
    await stockPackaging(app.prisma, bolsa, 10, manager.user.id);
    const variant = await createSellableVariant(app.prisma, { stock: 2 });

    const res = await sell(
      seller.cookie,
      saleBody(variant.id, [
        { itemId: caja, quantity: 1 },
        { itemId: bolsa, quantity: 2 },
      ]),
    );
    expect(res.statusCode).toBe(201);
    const sale = res.json().data as { id: string; total: string; packaging: unknown[] };
    expect(sale.total).toBe('150.00');
    expect(sale.packaging).toEqual([
      { itemId: caja, name: 'Caja Pandora', quantity: 1, addedLater: false },
      { itemId: bolsa, name: 'Bolsa café / de regalo', quantity: 2, addedLater: false },
    ]);
    // Sin costos en la respuesta de ventas (R-25), tampoco en los empaques.
    expect(JSON.stringify(res.json())).not.toMatch(/cost/i);
    expect(await packagingStockOf(app.prisma, caja)).toBe(4);
    expect(await packagingStockOf(app.prisma, bolsa)).toBe(8);
    expect(await balanceOf(app.prisma, variant.id)).toBe(1);

    const payments = await app.prisma.salePayment.findMany({ where: { saleId: sale.id } });
    expect(payments.map((payment) => payment.amount.toFixed(2))).toEqual(['150.00']);
    const receipt = await get(`${SALES}/${sale.id}/receipt`, seller.cookie);
    expect(receipt.statusCode).toBe(200);
    expect(JSON.stringify(receipt.json())).not.toMatch(/Caja Pandora|packaging/i);

    const movements = await app.prisma.packagingMovement.findMany({
      where: { saleId: sale.id },
      orderBy: { id: 'asc' },
    });
    expect(movements.map((m) => [m.type, m.quantity, m.unitCost.toFixed(2)])).toEqual([
      ['SALE', -1, '20.00'],
      ['SALE', -2, '1.00'],
    ]);
    const audit = await app.prisma.auditLog.findFirstOrThrow({
      where: { action: 'sale.created', entityId: sale.id },
    });
    expect(audit.after).toMatchObject({
      packaging: [
        { name: 'Caja Pandora', quantity: 1, unitCost: '20.00', balanceAfter: 4 },
        { name: 'Bolsa café / de regalo', quantity: 2, unitCost: '1.00', balanceAfter: 8 },
      ],
    });
  });

  it('sin la lista de empaques la venta funciona como antes', async () => {
    const seller = await sessionWith(SELLER);
    const manager = await sessionWith(MANAGER);
    await openCash(manager.cookie);
    const variant = await createSellableVariant(app.prisma, { stock: 1 });
    const { packaging, ...withoutPackaging } = saleBody(variant.id);
    expect(packaging).toEqual([]);
    const res = await sell(seller.cookie, withoutPackaging);
    expect(res.statusCode).toBe(201);
    expect(res.json().data.packaging).toEqual([]);
  });

  it('422 PACKAGING_UNAVAILABLE si falta stock o el empaque está desactivado: no se registra NADA', async () => {
    const seller = await sessionWith(SELLER);
    const manager = await sessionWith(MANAGER);
    await openCash(manager.cookie);
    const caja = packagingId('Caja Pandora');
    const sole = packagingId('Caja Solé');
    await stockPackaging(app.prisma, caja, 1, manager.user.id);
    await stockPackaging(app.prisma, sole, 3, manager.user.id);
    await app.prisma.packagingItem.update({ where: { id: sole }, data: { isActive: false } });
    const variant = await createSellableVariant(app.prisma, { stock: 2 });

    const res = await sell(
      seller.cookie,
      saleBody(variant.id, [
        { itemId: caja, quantity: 2 },
        { itemId: sole, quantity: 1 },
      ]),
    );
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe(ERROR_CODES.PACKAGING_UNAVAILABLE);
    expect(res.json().error.details.items).toEqual([
      { itemId: caja, name: 'Caja Pandora', available: 1, requested: 2 },
      { itemId: sole, name: 'Caja Solé', available: 0, requested: 1 },
    ]);
    expect(await app.prisma.sale.count()).toBe(0);
    expect(await balanceOf(app.prisma, variant.id)).toBe(2);
    expect(await packagingStockOf(app.prisma, caja)).toBe(1);
    expect(await app.prisma.packagingMovement.count({ where: { type: 'SALE' } })).toBe(0);
  });

  it('400 con empaque repetido, cantidad 0 o campos extra', async () => {
    const seller = await sessionWith(SELLER);
    const manager = await sessionWith(MANAGER);
    await openCash(manager.cookie);
    const caja = packagingId('Caja Pandora');
    const variant = await createSellableVariant(app.prisma, { stock: 2 });
    for (const packaging of [
      [
        { itemId: caja, quantity: 1 },
        { itemId: caja, quantity: 1 },
      ],
      [{ itemId: caja, quantity: 0 }],
      [{ itemId: caja, quantity: 1, unitCost: '0' }],
    ]) {
      const res = await sell(seller.cookie, saleBody(variant.id, packaging));
      expect(res.statusCode, JSON.stringify(packaging)).toBe(400);
    }
  });
});

describe('empaque olvidado agregado después', () => {
  async function scenario() {
    const seller = await sessionWith(SELLER);
    const other = await sessionWith(SELLER);
    const manager = await sessionWith(MANAGER);
    const session = await openCash(manager.cookie);
    const caja = packagingId('Caja Pandora');
    await stockPackaging(app.prisma, caja, 5, manager.user.id);
    const variant = await createSellableVariant(app.prisma, { stock: 3 });
    const sale = (await sell(seller.cookie, saleBody(variant.id))).json().data as { id: string };
    return { seller, other, manager, session, caja, sale };
  }

  const add = (saleId: string, cookie: string, body: unknown, key: string | null = null) =>
    send('POST', `${SALES}/${saleId}/packaging`, cookie, body, key);

  it('el vendedor lo agrega a SU venta mientras la caja está abierta, sin cambiar la venta', async () => {
    const { seller, other, caja, sale } = await scenario();
    const res = await add(sale.id, seller.cookie, {
      items: [{ itemId: caja, quantity: 1 }],
      note: 'Se olvidó marcar',
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.packaging).toEqual([
      { itemId: caja, name: 'Caja Pandora', quantity: 1, addedLater: true },
    ]);
    expect(res.json().data.total).toBe('150.00');
    expect(await packagingStockOf(app.prisma, caja)).toBe(4);
    const audit = await app.prisma.auditLog.findFirstOrThrow({
      where: { action: 'sale.packaging_added', entityId: sale.id },
    });
    expect(audit.after).toMatchObject({ note: 'Se olvidó marcar', packaging: [{ quantity: 1 }] });

    // Venta ajena: no se revela (404). Sin empaques marcados: 400.
    expect(
      (await add(sale.id, other.cookie, { items: [{ itemId: caja, quantity: 1 }] })).statusCode,
    ).toBe(404);
    expect((await add(sale.id, seller.cookie, { items: [] })).statusCode).toBe(400);
  });

  it('con la caja cerrada el vendedor ya no puede; el Responsable sí', async () => {
    const { seller, manager, session, caja, sale } = await scenario();
    const closed = await send(
      'POST',
      `/api/v1/cash/sessions/${session.id}/close`,
      manager.cookie,
      { countedCash: '250' },
      randomUUID(),
    );
    expect(closed.statusCode).toBe(200);

    const denied = await add(sale.id, seller.cookie, { items: [{ itemId: caja, quantity: 1 }] });
    expect(denied.statusCode).toBe(422);
    expect(denied.json().error.message).toMatch(/caja de esta venta ya se cerró/);
    expect(await packagingStockOf(app.prisma, caja)).toBe(5);

    const allowed = await add(sale.id, manager.cookie, { items: [{ itemId: caja, quantity: 2 }] });
    expect(allowed.statusCode).toBe(201);
    expect(await packagingStockOf(app.prisma, caja)).toBe(3);
  });

  it('es idempotente con la misma clave y responde 422 sin stock', async () => {
    const { seller, caja, sale } = await scenario();
    const key = randomUUID();
    const body = { items: [{ itemId: caja, quantity: 2 }] };
    const first = await add(sale.id, seller.cookie, body, key);
    const again = await add(sale.id, seller.cookie, body, key);
    expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
    expect(await packagingStockOf(app.prisma, caja)).toBe(3);

    const tooMany = await add(sale.id, seller.cookie, { items: [{ itemId: caja, quantity: 9 }] });
    expect(tooMany.statusCode).toBe(422);
    expect(tooMany.json().error.code).toBe(ERROR_CODES.PACKAGING_UNAVAILABLE);
  });
});

describe('garantías de la base', () => {
  it('el libro es de solo inserción y el stock no se cambia sin movimiento ni queda negativo', async () => {
    const admin = await sessionWith(ALL_PERMISSIONS);
    const id = packagingId('Caja Pandora');
    await stockPackaging(app.prisma, id, 3, admin.user.id);

    await expect(
      app.prisma.$executeRaw`UPDATE packaging_movements SET quantity = 9`,
    ).rejects.toThrow(/append-only/);
    await expect(app.prisma.$executeRaw`DELETE FROM packaging_movements`).rejects.toThrow(
      /append-only/,
    );
    await expect(
      app.prisma.$executeRaw`UPDATE packaging_items SET stock = 10 WHERE id = ${id}::uuid`,
    ).rejects.toThrow(/no coincide con su libro/);
    await expect(
      app.prisma.$executeRaw`UPDATE packaging_items SET stock = -1 WHERE id = ${id}::uuid`,
    ).rejects.toThrow();
    await expect(app.prisma.packagingItem.delete({ where: { id } })).rejects.toThrow();
    expect(await packagingStockOf(app.prisma, id)).toBe(3);
  });
});
