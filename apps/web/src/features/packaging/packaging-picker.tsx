import type { PackagingItem } from '@joyeria/shared';
import { useId } from 'react';
import {
  maxPackagingQuantity,
  setPackagingQuantity,
  togglePackaging,
  type PackagingSelection,
} from './packaging-selection.ts';

/**
 * Casillas de empaques entregados (ADR-027): una por empaque activo, con su cantidad al marcarla.
 * Un empaque sin stock aparece deshabilitado con «Sin stock». No muestra costos (el Vendedor no los
 * ve) y deja claro que los empaques no se cobran.
 */
export function PackagingPicker({
  items,
  selection,
  onChange,
  disabled = false,
  legend = 'Empaques entregados',
}: {
  items: readonly PackagingItem[];
  selection: PackagingSelection;
  onChange: (next: PackagingSelection) => void;
  disabled?: boolean;
  legend?: string;
}) {
  const baseId = useId();
  const hintId = `${baseId}-hint`;
  return (
    <fieldset className="space-y-3" aria-describedby={hintId} disabled={disabled}>
      <legend className="text-sm font-semibold">{legend}</legend>
      <p id={hintId} className="text-xs text-stone-600">
        Bolsas y cajas que se regalan: no se cobran ni cambian el total ni el comprobante.
      </p>
      {items.length === 0 ? (
        <p className="text-sm text-stone-600">No hay empaques activos.</p>
      ) : (
        <ul className="space-y-2">
          {items.map((item) => {
            const checkboxId = `${baseId}-${item.id}`;
            const quantityId = `${checkboxId}-quantity`;
            const max = maxPackagingQuantity(item);
            const checked = item.id in selection;
            return (
              <li key={item.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-2">
                  <input
                    id={checkboxId}
                    type="checkbox"
                    className="size-4 accent-brand-700"
                    checked={checked}
                    disabled={max === 0}
                    onChange={(event) => {
                      onChange(togglePackaging(selection, item, event.target.checked));
                    }}
                  />
                  <label htmlFor={checkboxId} className="text-sm">
                    {item.name}
                  </label>
                  <span className="text-xs text-stone-500">
                    {max === 0 ? 'Sin stock' : `quedan ${String(item.stock)}`}
                  </span>
                </span>
                {checked && (
                  <span className="flex items-center gap-2">
                    <label htmlFor={quantityId} className="sr-only">
                      Cantidad de {item.name}
                    </label>
                    <input
                      id={quantityId}
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={max}
                      step={1}
                      value={selection[item.id]}
                      onChange={(event) => {
                        onChange(setPackagingQuantity(selection, item, Number(event.target.value)));
                      }}
                      className="min-h-9 w-20 rounded-lg border border-stone-300 px-2 py-1 text-right text-sm tabular-nums shadow-xs focus:border-brand-500 focus:ring-2 focus:ring-brand-100 focus:outline-none"
                    />
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </fieldset>
  );
}
