import {
  PACKAGING_NOTE_MAX_LENGTH,
  addSalePackagingSchema,
  formatSaleNumber,
} from '@joyeria/shared';
import { useState, type SyntheticEvent } from 'react';
import { Button } from '../../components/ui/button.tsx';
import { Dialog } from '../../components/ui/dialog.tsx';
import { PackagingPicker } from './packaging-picker.tsx';
import { packagingInput, type PackagingSelection } from './packaging-selection.ts';
import { useAddSalePackaging, usePackagingItems } from './use-packaging.ts';

/**
 * Empaque que se olvidó marcar al vender (ADR-027). No modifica la venta (ni total, ni pagos, ni
 * comprobante): solo descuenta el stock de empaques y lo liga a la venta para el reporte.
 */
export function AddSalePackagingDialog({
  saleId,
  saleNumber,
  onClose,
  onAdded,
}: {
  saleId: string;
  saleNumber: number;
  onClose: () => void;
  onAdded: () => void;
}) {
  const items = usePackagingItems();
  const add = useAddSalePackaging(saleId);
  const [selection, setSelection] = useState<PackagingSelection>({});
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  async function submit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = addSalePackagingSchema.safeParse({
      items: packagingInput(selection, items.data ?? []),
      note,
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Revise los empaques marcados');
      return;
    }
    setError('');
    try {
      await add.mutateAsync(parsed.data);
      onAdded();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No se pudo registrar el empaque');
      void items.refetch();
    }
  }

  return (
    <Dialog
      title={`Agregar empaque a la venta ${formatSaleNumber(saleNumber)}`}
      onClose={onClose}
      busy={add.isPending}
    >
      <form onSubmit={(event) => void submit(event)} className="space-y-4">
        <p className="text-sm text-stone-700">
          Para un empaque que se entregó y no se marcó al vender. La venta no cambia: solo se
          descuenta del stock de empaques.
        </p>
        {items.isPending && <p role="status">Cargando empaques…</p>}
        {items.isError && (
          <p role="alert" className="text-sm text-red-700">
            No se pudieron cargar los empaques.
          </p>
        )}
        {items.data && (
          <PackagingPicker items={items.data} selection={selection} onChange={setSelection} />
        )}
        <div className="space-y-1">
          <label htmlFor="sale-packaging-note" className="block text-sm font-medium">
            Observación (opcional)
          </label>
          <textarea
            id="sale-packaging-note"
            value={note}
            maxLength={PACKAGING_NOTE_MAX_LENGTH}
            rows={2}
            onChange={(event) => {
              setNote(event.target.value);
            }}
            className="block w-full rounded-lg border border-stone-300 px-3 py-2 text-sm"
          />
        </div>
        {error && (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={add.isPending}>
            Cancelar
          </Button>
          <Button type="submit" disabled={add.isPending}>
            {add.isPending ? 'Guardando…' : 'Guardar empaques'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
