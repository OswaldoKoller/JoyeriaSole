/**
 * Plan de la carga única del catálogo extraído de los PDF (`scripts/catalog-load-core.mjs`).
 * La ejecución contra la API se prueba en `test/integration/catalog-load.test.ts`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildPlan,
  nameKey,
  parseVariant,
  type CatalogRecord,
} from '../../../../scripts/catalog-load-core.mjs';

let counter = 0;
function rec(overrides: Partial<CatalogRecord> & { attributes?: Record<string, unknown> } = {}) {
  counter += 1;
  const { attributes, ...rest } = overrides;
  return {
    record_id: `SOLE-${String(counter).padStart(4, '0')}`,
    source_file: 'ANILLOS SOLÉ.pdf',
    page_number: 3,
    name: `Anillo ${counter}`,
    name_as_printed: `ANILLO ${counter}`,
    category: 'anillos',
    product_group: `anillo-${counter}`,
    variant: null,
    price_bs: 350,
    price_note: null,
    notes: null,
    printed_text: null,
    repeat_of: null,
    review_flags: [],
    ...rest,
    attributes: { material: 'plata S925', frase: null, ...attributes },
  } satisfies CatalogRecord;
}

describe('parseVariant', () => {
  it('separa pares clave: valor', () => {
    expect(parseVariant('largo: 60 cm, talla: mediano')).toEqual([
      ['largo', '60 cm'],
      ['talla', 'mediano'],
    ]);
    expect(parseVariant('modelo: corona pandora rosé')).toEqual([
      ['modelo', 'corona pandora rosé'],
    ]);
    expect(parseVariant(null)).toEqual([]);
  });
});

describe('buildPlan', () => {
  it('omite los repetidos y los informa', () => {
    const plan = buildPlan([rec(), rec({ repeat_of: 'ANILLOS p.3' })]);
    expect(plan.products).toHaveLength(1);
    expect(plan.skipped).toEqual([expect.objectContaining({ reason: 'Repetido de ANILLOS p.3' })]);
  });

  it('agrupa las variantes de un product_group en un producto con ejes', () => {
    const group = 'collares-cadena';
    const plan = buildPlan([
      rec({
        category: 'collares',
        product_group: group,
        name: 'Cadena',
        variant: 'largo: 60 cm',
        price_bs: 350,
      }),
      rec({
        category: 'collares',
        product_group: group,
        name: 'Cadena',
        variant: 'largo: 45 cm',
        price_bs: 250,
      }),
    ]);
    expect(plan.products).toHaveLength(1);
    const [product] = plan.products;
    expect(product?.axes).toEqual(['longitud']);
    expect(product?.variants.map((variant) => [variant.values, variant.salePrice])).toEqual([
      [{ longitud: '60 cm' }, '350'],
      [{ longitud: '45 cm' }, '250'],
    ]);
    expect(plan.options.longitud).toEqual(['60 cm', '45 cm']);
    expect(plan.categories).toEqual(['Collares']);
  });

  it('usa las iniciales en mayúscula y los demás valores con mayúscula inicial', () => {
    const plan = buildPlan([
      rec({ category: 'dijes', product_group: 'g', name: 'Inicial', variant: 'inicial: A' }),
      rec({ category: 'dijes', product_group: 'g', name: 'Inicial', variant: 'inicial: B' }),
      rec({ category: 'dijes', product_group: 'h', name: 'Llaves', variant: 'color: rojo' }),
    ]);
    expect(plan.options.inicial).toEqual(['A', 'B']);
    expect(plan.options.color).toEqual(['Rojo']);
  });

  it('distingue nombres repetidos con la frase y, si no alcanza, con el origen', () => {
    const plan = buildPlan([
      rec({ category: 'dijes', name: 'Corazón', attributes: { frase: 'AMOR' } }),
      rec({ category: 'dijes', name: 'Corazón', attributes: { frase: 'FE' } }),
      rec({ category: 'dijes', name: 'Pluma', page_number: 38 }),
      rec({ category: 'dijes', name: 'Pluma', page_number: 38 }),
      rec({ category: 'anillos', name: 'Corazón' }),
    ]);
    expect(plan.products.map((product) => product.name)).toEqual([
      'Corazón «AMOR»',
      'Corazón «FE»',
      'Pluma',
      'Pluma (ANILLOS SOLÉ, página 38)',
      'Corazón',
    ]);
  });

  it('marca para revisar las fichas con avisos y los anota en la descripción', () => {
    const plan = buildPlan([
      rec({ review_flags: ['Precio ilegible'], price_bs: null, attributes: { frase: 'TE AMO' } }),
    ]);
    const [product] = plan.products;
    expect(product?.profileIncomplete).toBe(true);
    expect(product?.variants[0]?.salePrice).toBeUndefined();
    expect(product?.description).toContain('«TE AMO»');
    expect(product?.description).toContain('Revisar: Precio ilegible');
    expect(product?.description).toMatch(
      /Origen: catálogo ANILLOS SOLÉ, página 3 \(registro SOLE-\d+\)\./,
    );
  });

  it('solo pone características que están en el registro y nunca las que son ejes', () => {
    const plan = buildPlan([
      rec({
        attributes: {
          material: null,
          color: 'azul',
          acabado: 'baño de oro rosa',
          linea: 'PANDORA ME',
        },
      }),
      rec({ product_group: 'x', variant: 'color: rosa', attributes: { color: 'rosa' } }),
      rec({ product_group: 'x', variant: 'color: lila', attributes: { color: 'lila' } }),
      rec({ category: 'joyeros/estuches', attributes: { material: null, alto_cm: 8 } }),
    ]);
    expect(plan.products[0]?.attributes).toEqual([
      { code: 'acabado', value: 'Baño de oro rosa' },
      { code: 'coleccion', value: 'Pandora ME' },
      { code: 'color', value: 'Azul' },
    ]);
    expect(plan.products[1]?.attributes).toEqual([{ code: 'material', value: 'Plata S925' }]);
    expect(plan.products[2]?.attributes).toEqual([{ code: 'dimensiones', text: 'Alto 8 cm' }]);
    expect(plan.products[2]?.category).toBe('Joyeros');
  });

  it('rechaza categorías y ejes desconocidos', () => {
    expect(() => buildPlan([rec({ category: 'relojes' })])).toThrow(/Categoría desconocida/);
    expect(() => buildPlan([rec({ variant: 'peso: 3 g' })])).toThrow(/Eje desconocido/);
  });

  it('procesa el catálogo completo sin nombres repetidos por categoría', () => {
    const file = path.resolve(
      import.meta.dirname,
      '../../../../docs/business/catalogo-2026/productos_catalogo.json',
    );
    const data = JSON.parse(readFileSync(file, 'utf8')) as { items: CatalogRecord[] };
    const plan = buildPlan(data.items);
    const kept = data.items.length - plan.skipped.length;
    expect(plan.products.reduce((sum, product) => sum + product.variants.length, 0)).toBe(kept);
    const names = plan.products.map((product) => `${product.category}|${nameKey(product.name)}`);
    expect(new Set(names).size).toBe(names.length);
    expect(plan.products.every((product) => product.description.length <= 2000)).toBe(true);
    expect(plan.products.every((product) => product.name.length <= 200)).toBe(true);
  });
});
