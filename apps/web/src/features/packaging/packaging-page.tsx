import {
  PACKAGING_MOVEMENT_LABELS,
  PERMISSIONS,
  createPackagingItemSchema,
  formatSaleNumber,
  packagingCorrectionSchema,
  packagingEntrySchema,
  updatePackagingItemSchema,
  type PackagingItem,
} from '@joyeria/shared';
import { useState, type ReactNode, type SyntheticEvent } from 'react';
import { Link } from 'react-router';
import { Button } from '../../components/ui/button.tsx';
import { Input } from '../../components/ui/input.tsx';
import { Pagination } from '../../components/ui/pagination.tsx';
import { formatBs, formatDateTime } from '../../lib/format.ts';
import { SMALL_PAGE_SIZE } from '../../lib/paging.ts';
import { useDocumentTitle } from '../../lib/use-document-title.ts';
import { useHasPermission } from '../auth/use-auth.ts';
import {
  useCreatePackagingItem,
  usePackagingCorrection,
  usePackagingEntry,
  usePackagingItems,
  usePackagingMovements,
  useUpdatePackagingItem,
} from './use-packaging.ts';

type Panel = { itemId: string; mode: 'entry' | 'correction' | 'edit' | 'history' } | null;

const errorText = (cause: unknown, fallback: string) =>
  cause instanceof Error ? cause.message : fallback;

/**
 * Empaques (`/ventas/empaques`, ADR-027): bolsas y cajas que se regalan con la venta, con su propio
 * stock. El Administrador define la lista y el costo de referencia; el Administrador y el
 * Responsable registran entradas y correcciones. Nada se borra: se desactiva.
 */
export function PackagingPage() {
  useDocumentTitle('Empaques');
  const canStock = useHasPermission(PERMISSIONS.PACKAGING_MANAGE);
  const canConfigure = useHasPermission(PERMISSIONS.SETTINGS_MANAGE);
  const canSeeCost = useHasPermission(PERMISSIONS.COSTS_READ);
  const items = usePackagingItems(true);
  const update = useUpdatePackagingItem();
  const [panel, setPanel] = useState<Panel>(null);
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState('');
  const [rowError, setRowError] = useState('');
  const low = (items.data ?? []).filter((item) => item.isActive && item.lowStock);

  function open(itemId: string, mode: NonNullable<Panel>['mode']) {
    setNotice('');
    setRowError('');
    setPanel((current) =>
      current?.itemId === itemId && current.mode === mode ? null : { itemId, mode },
    );
  }

  function done(message: string) {
    setPanel(null);
    setCreating(false);
    setNotice(message);
  }

  async function toggleActive(item: PackagingItem) {
    setNotice('');
    setRowError('');
    try {
      await update.mutateAsync({ id: item.id, input: { isActive: !item.isActive } });
      setNotice(item.isActive ? `${item.name} desactivado.` : `${item.name} activado.`);
    } catch (cause) {
      setRowError(errorText(cause, 'No se pudo cambiar el estado'));
    }
  }

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Empaques</h1>
          <p className="text-sm text-stone-600">
            Bolsas y cajas que se regalan con cada venta. No se cobran: su costo es interno y se usa
            en el reporte de ganancia real.
          </p>
        </div>
        {canConfigure && (
          <Button
            onClick={() => {
              setNotice('');
              setCreating((value) => !value);
            }}
          >
            Nuevo empaque
          </Button>
        )}
      </div>

      {notice && (
        <p role="status" className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">
          {notice}
        </p>
      )}
      {rowError && (
        <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">
          {rowError}
        </p>
      )}
      {low.length > 0 && (
        <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
          En o bajo el stock mínimo:{' '}
          {low.map((item) => `${item.name} (${String(item.stock)})`).join(', ')}.
        </p>
      )}

      {creating && (
        <Card>
          <CreateForm
            onCancel={() => {
              setCreating(false);
            }}
            onDone={(name) => {
              done(`Empaque «${name}» creado.`);
            }}
          />
        </Card>
      )}

      <Card>
        {items.isPending && <p role="status">Cargando empaques…</p>}
        {items.isError && (
          <p role="alert" className="text-sm text-red-700">
            No se pudieron cargar los empaques.
          </p>
        )}
        {items.data && (
          <ul className="divide-y divide-stone-100">
            {items.data.map((item) => (
              <li key={item.id} className="space-y-3 py-4 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="font-medium">
                      {item.name}
                      {!item.isActive && (
                        <span className="ml-2 rounded-full bg-stone-100 px-2 py-0.5 text-xs text-stone-700">
                          Inactivo
                        </span>
                      )}
                      {item.isActive && item.lowStock && (
                        <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-900">
                          Bajo mínimo
                        </span>
                      )}
                    </p>
                    <p className="text-sm text-stone-700">
                      Stock <strong className="tabular-nums">{item.stock}</strong> · mínimo{' '}
                      <span className="tabular-nums">{item.minStock}</span>
                      {canSeeCost && item.unitCost !== null && (
                        <> · costo {formatBs(item.unitCost)}</>
                      )}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {canStock && item.isActive && (
                      <Button
                        variant="secondary"
                        aria-label={`Registrar entrada de ${item.name}`}
                        onClick={() => {
                          open(item.id, 'entry');
                        }}
                      >
                        Registrar entrada
                      </Button>
                    )}
                    {canStock && (
                      <Button
                        variant="secondary"
                        aria-label={`Corregir stock de ${item.name}`}
                        onClick={() => {
                          open(item.id, 'correction');
                        }}
                      >
                        Corregir stock
                      </Button>
                    )}
                    {canConfigure && (
                      <Button
                        variant="secondary"
                        aria-label={`Editar ${item.name}`}
                        onClick={() => {
                          open(item.id, 'edit');
                        }}
                      >
                        Editar
                      </Button>
                    )}
                    {canConfigure && (
                      <Button
                        variant="secondary"
                        aria-label={`${item.isActive ? 'Desactivar' : 'Activar'} ${item.name}`}
                        disabled={update.isPending}
                        onClick={() => void toggleActive(item)}
                      >
                        {item.isActive ? 'Desactivar' : 'Activar'}
                      </Button>
                    )}
                    {(canStock || canConfigure) && (
                      <Button
                        variant="secondary"
                        aria-label={`Historial de ${item.name}`}
                        aria-expanded={panel?.itemId === item.id && panel.mode === 'history'}
                        onClick={() => {
                          open(item.id, 'history');
                        }}
                      >
                        Historial
                      </Button>
                    )}
                  </div>
                </div>
                {panel?.itemId === item.id && panel.mode === 'entry' && (
                  <EntryForm
                    item={item}
                    onCancel={() => {
                      setPanel(null);
                    }}
                    onDone={(stock) => {
                      done(`Entrada registrada: ${item.name} queda con ${String(stock)}.`);
                    }}
                  />
                )}
                {panel?.itemId === item.id && panel.mode === 'correction' && (
                  <CorrectionForm
                    item={item}
                    onCancel={() => {
                      setPanel(null);
                    }}
                    onDone={(stock) => {
                      done(`Stock corregido: ${item.name} queda con ${String(stock)}.`);
                    }}
                  />
                )}
                {panel?.itemId === item.id && panel.mode === 'edit' && (
                  <EditForm
                    item={item}
                    onCancel={() => {
                      setPanel(null);
                    }}
                    onDone={() => {
                      done(`Empaque «${item.name}» actualizado.`);
                    }}
                  />
                )}
                {panel?.itemId === item.id && panel.mode === 'history' && (
                  <History item={item} showCost={canSeeCost} />
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </section>
  );
}

function Card({ children }: { children: ReactNode }) {
  return (
    <div className="space-y-4 rounded-xl border border-stone-200 bg-white p-5 shadow-xs">
      {children}
    </div>
  );
}

function FormShell({
  title,
  error,
  pending,
  submitLabel,
  onSubmit,
  onCancel,
  children,
}: {
  title: string;
  error: string;
  pending: boolean;
  submitLabel: string;
  onSubmit: () => Promise<void>;
  onCancel: () => void;
  children: ReactNode;
}) {
  return (
    <form
      onSubmit={(event: SyntheticEvent<HTMLFormElement>) => {
        event.preventDefault();
        void onSubmit();
      }}
      className="space-y-3 rounded-lg border border-stone-200 bg-stone-50 p-4"
    >
      <h2 className="text-sm font-semibold">{title}</h2>
      <div className="grid gap-3 sm:grid-cols-2">{children}</div>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={pending}>
          {pending ? 'Guardando…' : submitLabel}
        </Button>
        <Button variant="secondary" onClick={onCancel} disabled={pending}>
          Cancelar
        </Button>
      </div>
    </form>
  );
}

function EntryForm({
  item,
  onCancel,
  onDone,
}: {
  item: PackagingItem;
  onCancel: () => void;
  onDone: (stock: number) => void;
}) {
  const entry = usePackagingEntry();
  const [quantity, setQuantity] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  return (
    <FormShell
      title={`Entrada de ${item.name}`}
      error={error}
      pending={entry.isPending}
      submitLabel="Guardar entrada"
      onCancel={onCancel}
      onSubmit={async () => {
        if (quantity.trim() === '') {
          setError('Indique la cantidad');
          return;
        }
        const parsed = packagingEntrySchema.safeParse({ quantity: Number(quantity), note });
        if (!parsed.success) {
          setError(parsed.error.issues[0]?.message ?? 'Revise la cantidad');
          return;
        }
        try {
          onDone((await entry.mutateAsync({ id: item.id, input: parsed.data })).stock);
        } catch (cause) {
          setError(errorText(cause, 'No se pudo registrar la entrada'));
        }
      }}
    >
      <Input
        label="Cantidad que entra"
        type="number"
        min={1}
        step={1}
        value={quantity}
        onChange={(event) => {
          setQuantity(event.target.value);
        }}
      />
      <Input
        label="Observación (opcional)"
        value={note}
        maxLength={300}
        onChange={(event) => {
          setNote(event.target.value);
        }}
      />
    </FormShell>
  );
}

function CorrectionForm({
  item,
  onCancel,
  onDone,
}: {
  item: PackagingItem;
  onCancel: () => void;
  onDone: (stock: number) => void;
}) {
  const correction = usePackagingCorrection();
  const [counted, setCounted] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  return (
    <FormShell
      title={`Corregir stock de ${item.name} (hoy: ${String(item.stock)})`}
      error={error}
      pending={correction.isPending}
      submitLabel="Guardar corrección"
      onCancel={onCancel}
      onSubmit={async () => {
        const parsed = packagingCorrectionSchema.safeParse({
          countedStock: counted === '' ? Number.NaN : Number(counted),
          reason,
        });
        if (!parsed.success) {
          setError(parsed.error.issues[0]?.message ?? 'Revise los datos');
          return;
        }
        try {
          onDone((await correction.mutateAsync({ id: item.id, input: parsed.data })).stock);
        } catch (cause) {
          setError(errorText(cause, 'No se pudo corregir el stock'));
        }
      }}
    >
      <Input
        label="Cantidad real"
        type="number"
        min={0}
        step={1}
        value={counted}
        onChange={(event) => {
          setCounted(event.target.value);
        }}
      />
      <Input
        label="Motivo"
        value={reason}
        maxLength={300}
        onChange={(event) => {
          setReason(event.target.value);
        }}
      />
    </FormShell>
  );
}

function EditForm({
  item,
  onCancel,
  onDone,
}: {
  item: PackagingItem;
  onCancel: () => void;
  onDone: () => void;
}) {
  const update = useUpdatePackagingItem();
  const [name, setName] = useState(item.name);
  const [unitCost, setUnitCost] = useState(item.unitCost ?? '');
  const [minStock, setMinStock] = useState(String(item.minStock));
  const [error, setError] = useState('');
  return (
    <FormShell
      title={`Editar ${item.name}`}
      error={error}
      pending={update.isPending}
      submitLabel="Guardar cambios"
      onCancel={onCancel}
      onSubmit={async () => {
        const parsed = updatePackagingItemSchema.safeParse({
          name,
          unitCost,
          minStock: Number(minStock),
        });
        if (!parsed.success) {
          setError(parsed.error.issues[0]?.message ?? 'Revise los datos');
          return;
        }
        try {
          await update.mutateAsync({ id: item.id, input: parsed.data });
          onDone();
        } catch (cause) {
          setError(errorText(cause, 'No se pudo guardar'));
        }
      }}
    >
      <Input
        label="Nombre"
        value={name}
        maxLength={100}
        onChange={(event) => {
          setName(event.target.value);
        }}
      />
      <Input
        label="Costo de referencia (Bs)"
        inputMode="decimal"
        value={unitCost}
        onChange={(event) => {
          setUnitCost(event.target.value);
        }}
      />
      <Input
        label="Stock mínimo (0 = sin aviso)"
        type="number"
        min={0}
        step={1}
        value={minStock}
        onChange={(event) => {
          setMinStock(event.target.value);
        }}
      />
      <p className="self-end text-xs text-stone-600">
        Cambiar el costo no altera las ventas ya registradas: cada una guarda el costo del momento.
      </p>
    </FormShell>
  );
}

function CreateForm({
  onCancel,
  onDone,
}: {
  onCancel: () => void;
  onDone: (name: string) => void;
}) {
  const create = useCreatePackagingItem();
  const [name, setName] = useState('');
  const [unitCost, setUnitCost] = useState('');
  const [minStock, setMinStock] = useState('0');
  const [error, setError] = useState('');
  return (
    <FormShell
      title="Nuevo empaque"
      error={error}
      pending={create.isPending}
      submitLabel="Crear empaque"
      onCancel={onCancel}
      onSubmit={async () => {
        const parsed = createPackagingItemSchema.safeParse({
          name,
          unitCost,
          minStock: Number(minStock),
        });
        if (!parsed.success) {
          setError(parsed.error.issues[0]?.message ?? 'Revise los datos');
          return;
        }
        try {
          onDone((await create.mutateAsync(parsed.data)).name);
        } catch (cause) {
          setError(errorText(cause, 'No se pudo crear el empaque'));
        }
      }}
    >
      <Input
        label="Nombre del empaque"
        value={name}
        maxLength={100}
        onChange={(event) => {
          setName(event.target.value);
        }}
      />
      <Input
        label="Costo de referencia (Bs)"
        inputMode="decimal"
        value={unitCost}
        onChange={(event) => {
          setUnitCost(event.target.value);
        }}
      />
      <Input
        label="Stock mínimo (0 = sin aviso)"
        type="number"
        min={0}
        step={1}
        value={minStock}
        onChange={(event) => {
          setMinStock(event.target.value);
        }}
      />
    </FormShell>
  );
}

function History({ item, showCost }: { item: PackagingItem; showCost: boolean }) {
  const [page, setPage] = useState(1);
  const movements = usePackagingMovements(item.id, page);
  return (
    <div className="space-y-2 rounded-lg border border-stone-200 p-4">
      <h2 className="text-sm font-semibold">Historial de {item.name}</h2>
      {movements.isPending && <p role="status">Cargando historial…</p>}
      {movements.isError && (
        <p role="alert" className="text-sm text-red-700">
          No se pudo cargar el historial.
        </p>
      )}
      {movements.data && movements.data.data.length === 0 && (
        <p className="text-sm text-stone-600">Sin movimientos todavía.</p>
      )}
      {movements.data && movements.data.data.length > 0 && (
        <div className="overflow-x-auto">
          <table className="table-cards w-full text-left text-sm">
            <caption className="sr-only">Movimientos de {item.name}</caption>
            <thead>
              <tr className="border-b border-stone-200 text-stone-600">
                <th scope="col" className="py-2 pr-3 font-medium">
                  Fecha
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Movimiento
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Cantidad
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Queda
                </th>
                {showCost && (
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Costo
                  </th>
                )}
                <th scope="col" className="py-2 font-medium">
                  Detalle
                </th>
              </tr>
            </thead>
            <tbody>
              {movements.data.data.map((movement) => (
                <tr key={movement.id} className="border-b border-stone-100 align-top">
                  <td className="py-2 pr-3">{formatDateTime(movement.createdAt)}</td>
                  <td data-label="Movimiento" className="py-2 pr-3">
                    {PACKAGING_MOVEMENT_LABELS[movement.type]}
                  </td>
                  <td data-label="Cantidad" className="py-2 pr-3 tabular-nums">
                    {movement.quantity > 0 ? `+${String(movement.quantity)}` : movement.quantity}
                  </td>
                  <td data-label="Queda" className="py-2 pr-3 tabular-nums">
                    {movement.balanceAfter}
                  </td>
                  {showCost && (
                    <td data-label="Costo" className="py-2 pr-3 tabular-nums">
                      {movement.unitCost ? formatBs(movement.unitCost) : '—'}
                    </td>
                  )}
                  <td data-label="Detalle" className="py-2">
                    {movement.userName}
                    {movement.saleId && movement.saleNumber !== null && (
                      <>
                        {' · '}
                        <Link
                          to={`/ventas/${movement.saleId}`}
                          className="text-brand-700 underline"
                        >
                          {formatSaleNumber(movement.saleNumber)}
                        </Link>
                      </>
                    )}
                    {movement.note && <> · {movement.note}</>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {movements.data && (
        <Pagination
          page={page}
          total={movements.data.meta.total}
          pageSize={SMALL_PAGE_SIZE}
          onPageChange={setPage}
          noun="movimientos"
        />
      )}
    </div>
  );
}
