import { PACKAGING_MAX_QUANTITY, type PackagingItem } from '@joyeria/shared';
import { describe, expect, it } from 'vitest';
import {
  applyPackagingAvailable,
  packagingInput,
  packagingSummary,
  selectedPackaging,
  sentPackaging,
  setPackagingQuantity,
  togglePackaging,
} from './packaging-selection.ts';

function item(id: string, name: string, stock: number): PackagingItem {
  return { id, name, stock, unitCost: null, minStock: 0, lowStock: false, isActive: true };
}

const caja = item('caja', 'Caja Pandora', 3);
const bolsa = item('bolsa', 'Bolsa café', 200);
const vacia = item('vacia', 'Caja Solé', 0);

describe('selección de empaques', () => {
  it('marca con 1 unidad, desmarca y no permite marcar un empaque sin stock', () => {
    const marked = togglePackaging({}, caja, true);
    expect(marked).toEqual({ caja: 1 });
    expect(togglePackaging(marked, caja, false)).toEqual({});
    expect(togglePackaging(marked, vacia, true)).toEqual({ caja: 1 });
  });

  it('la cantidad queda entre 1 y el stock (y el tope técnico)', () => {
    const marked = togglePackaging({}, caja, true);
    expect(setPackagingQuantity(marked, caja, 9)).toEqual({ caja: 3 });
    expect(setPackagingQuantity(marked, caja, 0)).toEqual({ caja: 1 });
    expect(setPackagingQuantity(marked, caja, Number.NaN)).toEqual({ caja: 1 });
    const many = togglePackaging({}, bolsa, true);
    expect(setPackagingQuantity(many, bolsa, 500)).toEqual({ bolsa: PACKAGING_MAX_QUANTITY });
    // Un empaque no marcado no se agrega al cambiar la cantidad.
    expect(setPackagingQuantity({}, caja, 2)).toEqual({});
  });

  it('el cuerpo de la venta sigue el orden de la lista y descarta lo que ya no está o no tiene stock', () => {
    const selection = { bolsa: 2, caja: 5, desactivada: 1 };
    expect(packagingInput(selection, [caja, bolsa])).toEqual([
      { itemId: 'caja', quantity: 3 },
      { itemId: 'bolsa', quantity: 2 },
    ]);
    expect(packagingInput({ vacia: 1 }, [vacia])).toEqual([]);
    expect(selectedPackaging(selection, [caja, bolsa])).toEqual([
      { name: 'Caja Pandora', quantity: 3 },
      { name: 'Bolsa café', quantity: 2 },
    ]);
  });

  it('aplica lo que informó la API: desmarca lo agotado y baja al disponible', () => {
    expect(
      applyPackagingAvailable({ caja: 3, bolsa: 2, otra: 1 }, [
        { itemId: 'caja', available: 0 },
        { itemId: 'bolsa', available: 1 },
      ]),
    ).toEqual({ bolsa: 1, otra: 1 });
  });

  it('lee los empaques del cuerpo ya fijado de la venta (no del stock actual)', () => {
    const cajaId = '01900000-0000-7000-8000-0000000000c1';
    const otraId = '01900000-0000-7000-8000-0000000000c9';
    const body = JSON.stringify({
      items: [],
      packaging: [
        { itemId: cajaId, quantity: 3 },
        { itemId: otraId, quantity: 1 },
      ],
    });
    // Aunque el stock de la lista haya bajado a 1, se muestra lo que se envía.
    expect(sentPackaging(body, [{ ...caja, id: cajaId, stock: 1 }])).toEqual([
      { name: 'Caja Pandora', quantity: 3 },
      { name: 'Empaque', quantity: 1 },
    ]);
    expect(sentPackaging(JSON.stringify({ items: [] }), [caja])).toEqual([]);
    expect(sentPackaging('{roto', [caja])).toEqual([]);
  });

  it('resume los empaques en texto', () => {
    expect(
      packagingSummary([
        { name: 'Caja Pandora', quantity: 1 },
        { name: 'Bolsa café', quantity: 2 },
      ]),
    ).toBe('1 × Caja Pandora, 2 × Bolsa café');
    expect(packagingSummary([])).toBe('');
  });
});
