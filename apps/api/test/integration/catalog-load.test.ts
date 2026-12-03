/**
 * Carga única del catálogo de los PDF (`scripts/catalog-load-core.mjs`) contra la API real:
 * crea categorías, valores, productos y variantes por los endpoints normales (SKU, precio inicial,
 * auditoría), no toca el stock y no duplica nada al volver a ejecutarse.
 */
import { PERMISSIONS, type Permission } from '@joyeria/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildPlan,
  LoadError,
  REQUIRED_ATTRIBUTES,
  runLoad,
  type CatalogRecord,
  type LoadClient,
} from '../../../../scripts/catalog-load-core.mjs';
import type { App } from '../../src/app.ts';
import { buildTestApp, login } from '../helpers/app.ts';
import { createTestUser, resetDatabase } from '../helpers/db.ts';
import { makeImage, multipartPayload } from '../helpers/images.ts';

const LOADER: Permission[] = [
  PERMISSIONS.CATALOG_READ,
  PERMISSIONS.CATALOG_MANAGE,
  PERMISSIONS.PRICES_APPROVE,
];

function rec(id: number, overrides: Partial<CatalogRecord> = {}): CatalogRecord {
  return {
    record_id: `SOLE-${String(id).padStart(4, '0')}`,
    source_file: 'COLLARES SOLÉ.pdf',
    page_number: 63,
    name: `Pieza ${id}`,
    name_as_printed: `PIEZA ${id}`,
    category: 'collares',
    product_group: `pieza-${id}`,
    variant: null,
    attributes: { material: 'plata S925', frase: null },
    price_bs: 450,
    price_note: null,
    notes: null,
    printed_text: null,
    repeat_of: null,
    review_flags: [],
    ...overrides,
  };
}

const CHAIN_60 = rec(1, {
  name: 'Cadena Pandora Clásica',
  product_group: 'cadena-clasica',
  variant: 'largo: 60 cm',
  price_bs: 350,
});
const CHAIN_45 = rec(2, {
  name: 'Cadena Pandora Clásica',
  product_group: 'cadena-clasica',
  variant: 'largo: 45 cm',
  price_bs: 250,
});
const FLAGGED = rec(3, {
  name: 'Pulsera Corona Pandora',
  review_flags: ['El texto dice "PULSERA" pero la foto muestra un collar'],
  attributes: { material: 'plata S925', frase: null, color: 'azul' },
});
const REPEATED = rec(4, { name: 'Pieza repetida', repeat_of: 'COLLARES p.21' });
const JEWEL_BOX = rec(5, {
  name: 'Joyero Pandora Rosado',
  category: 'joyeros/estuches',
  price_bs: 620,
  attributes: { material: null, frase: null, alto_cm: 8 },
});

describe('carga única del catálogo', () => {
  let app: App;
  let cookie: string;

  beforeEach(async () => {
    app = await buildTestApp();
    await resetDatabase(app.prisma);
    for (const code of REQUIRED_ATTRIBUTES) {
      await app.prisma.attribute.create({
        data: {
          code,
          name: code,
          dataType: code === 'dimensiones' ? 'TEXT' : 'OPTION',
          ...(code === 'longitud' && { unit: 'cm' }),
          isSystem: true,
        },
      });
    }
    const loader = await createTestUser(app.prisma, { permissions: LOADER });
    ({ cookie } = await login(app, loader.user.email, loader.password));
  });
  afterEach(() => app.close());

  function client(sessionCookie: string): LoadClient {
    return {
      async request(method, path, body) {
        const response = await app.inject({
          method: method as 'GET' | 'POST' | 'PATCH',
          url: path,
          headers: sessionCookie ? { cookie: sessionCookie } : {},
          ...(body !== undefined && { payload: body as Record<string, unknown> }),
        });
        return { status: response.statusCode, body: response.json<unknown>() };
      },
      async upload(path, file) {
        const body = multipartPayload(file);
        const response = await app.inject({
          method: 'POST',
          url: path,
          headers: {
            'content-type': body.contentType,
            ...(sessionCookie && { cookie: sessionCookie }),
          },
          payload: body.payload,
        });
        return { status: response.statusCode, body: response.json<unknown>() };
      },
    };
  }

  it('la simulación consulta pero no crea nada', async () => {
    const plan = buildPlan([CHAIN_60, CHAIN_45, FLAGGED, REPEATED, JEWEL_BOX]);
    const report = await runLoad(plan, client(cookie), { apply: false });
    expect(report.created).toEqual({
      attributes: 0,
      options: 4,
      categories: 2,
      products: 3,
      variants: 4,
      photos: 0,
    });
    expect(report.skipped).toHaveLength(1);
    expect(await app.prisma.product.count()).toBe(0);
    expect(await app.prisma.category.count()).toBe(0);
    expect(await app.prisma.attributeOption.count()).toBe(0);
  });

  it('crea productos, variantes y precios iniciales sin tocar el stock', async () => {
    const plan = buildPlan([CHAIN_60, CHAIN_45, FLAGGED, REPEATED, JEWEL_BOX]);
    const report = await runLoad(plan, client(cookie), { apply: true });
    expect(report.errors).toEqual([]);
    expect(report.created).toEqual({
      attributes: 0,
      options: 4,
      categories: 2,
      products: 3,
      variants: 4,
      photos: 0,
    });

    const chain = await app.prisma.product.findFirstOrThrow({
      where: { name: 'Cadena Pandora Clásica' },
      include: {
        category: true,
        variants: { orderBy: { sku: 'asc' } },
        attributeValues: { include: { option: true } },
        variantAxes: true,
      },
    });
    expect(chain.category.name).toBe('Collares');
    expect(chain.variants.map((variant) => [variant.label, variant.salePrice.toString()])).toEqual([
      ['60 cm', '350'],
      ['45 cm', '250'],
    ]);
    expect(chain.variants.every((variant) => /^SKU-\d{6}$/.test(variant.sku))).toBe(true);
    expect(chain.attributeValues.map((value) => value.option?.value)).toEqual(['Plata S925']);
    expect(chain.profileIncomplete).toBe(false);
    expect(chain.description).toContain('Origen: catálogo COLLARES SOLÉ, página 63');

    const flagged = await app.prisma.product.findFirstOrThrow({
      where: { name: 'Pulsera Corona Pandora' },
    });
    expect(flagged.profileIncomplete).toBe(true);
    expect(flagged.description).toContain('Revisar: El texto dice "PULSERA"');

    const box = await app.prisma.product.findFirstOrThrow({
      where: { name: 'Joyero Pandora Rosado' },
      include: { category: true, attributeValues: true },
    });
    expect(box.category.name).toBe('Joyeros');
    expect(box.attributeValues.map((value) => value.valueText)).toEqual(['Alto 8 cm']);

    expect(await app.prisma.product.count({ where: { name: 'Pieza repetida' } })).toBe(0);
    expect(await app.prisma.priceChange.count({ where: { origin: 'INITIAL' } })).toBe(4);
    expect(await app.prisma.inventoryMovement.count()).toBe(0);
    expect(await app.prisma.productVariant.count({ where: { costPrice: { not: 0 } } })).toBe(0);
    expect(await app.prisma.auditLog.count({ where: { action: 'product.created' } })).toBe(3);
    expect(await app.prisma.auditLog.count({ where: { action: 'variant.created' } })).toBe(1);

    const item = report.items.find((entry) => entry.name === 'Cadena Pandora Clásica');
    expect(item?.recordIds).toEqual(['SOLE-0001', 'SOLE-0002']);
    expect(item?.skus.map((sku) => sku.label)).toEqual(['60 cm', '45 cm']);
  });

  it('al repetirse no duplica y completa las variantes que falten', async () => {
    await runLoad(buildPlan([CHAIN_60, FLAGGED]), client(cookie), { apply: true });
    const again = await runLoad(buildPlan([CHAIN_60, CHAIN_45, FLAGGED]), client(cookie), {
      apply: true,
    });
    expect(again.errors).toEqual([]);
    expect(again.created).toMatchObject({ categories: 0, options: 1, products: 0, variants: 1 });
    expect(again.existing).toEqual({ products: 2, variants: 2, photos: 0 });
    expect(await app.prisma.product.count()).toBe(2);
    expect(await app.prisma.productVariant.count()).toBe(3);

    const third = await runLoad(buildPlan([CHAIN_60, CHAIN_45, FLAGGED]), client(cookie), {
      apply: true,
    });
    expect(third.created).toMatchObject({ products: 0, variants: 0, options: 0 });
    expect(await app.prisma.productVariant.count()).toBe(3);
  });

  it('al repetirse marca como incompleta la ficha que quedó sin marca por un corte', async () => {
    await runLoad(buildPlan([CHAIN_60, FLAGGED]), client(cookie), { apply: true });
    // simula una carga cortada entre el alta del producto y la marca de ficha incompleta
    await app.prisma.product.updateMany({ data: { profileIncomplete: false } });
    const again = await runLoad(buildPlan([CHAIN_60, FLAGGED]), client(cookie), { apply: true });
    expect(again.errors).toEqual([]);
    const products = await app.prisma.product.findMany({
      select: { name: true, profileIncomplete: true },
    });
    expect(products.filter((product) => product.profileIncomplete)).toHaveLength(1);
  });

  it('sube la foto de portada una sola vez, aunque se repita la carga', async () => {
    const bytes = await makeImage('jpeg', 600, 600);
    const photoFor = (product: { recordIds: string[] }) =>
      product.recordIds.includes('SOLE-0003')
        ? { name: 'SOLE-0003.jpg', type: 'image/jpeg', bytes }
        : null;
    const plan = buildPlan([CHAIN_60, FLAGGED]);
    const first = await runLoad(plan, client(cookie), { apply: true, photoFor });
    expect(first.errors).toEqual([]);
    expect(first.created.photos).toBe(1);
    expect(first.withoutPhoto).toHaveLength(1);
    expect(await app.prisma.productPhoto.count()).toBe(1);

    const again = await runLoad(plan, client(cookie), { apply: true, photoFor });
    expect(again.created.photos).toBe(0);
    expect(again.existing.photos).toBe(1);
    expect(await app.prisma.productPhoto.count()).toBe(1);
  });

  it('sin sesión (401) o sin permiso de catálogo (403) no carga nada', async () => {
    const plan = buildPlan([FLAGGED]);
    await expect(runLoad(plan, client(''), { apply: true })).rejects.toMatchObject({ status: 401 });

    const reader = await createTestUser(app.prisma, { permissions: [PERMISSIONS.CATALOG_READ] });
    const readerCookie = (await login(app, reader.user.email, reader.password)).cookie;
    const error = await runLoad(plan, client(readerCookie), { apply: true }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(LoadError);
    expect((error as LoadError).status).toBe(403);
    expect(await app.prisma.product.count()).toBe(0);
  });

  it('informa por producto un dato rechazado por la API (400) y sigue con el resto', async () => {
    const tooLong = rec(6, { name: 'x'.repeat(10), price_bs: 12_345_678_901 });
    const report = await runLoad(buildPlan([tooLong, FLAGGED]), client(cookie), { apply: true });
    expect(report.errors).toEqual([
      expect.objectContaining({ error: expect.stringContaining('400') }),
    ]);
    expect(await app.prisma.product.count()).toBe(1);
  });
});
