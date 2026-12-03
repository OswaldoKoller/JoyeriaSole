import {
  formatExchangeNumber,
  formatSaleNumber,
  profitReportFiltersSchema,
  todayInLaPaz,
} from '@joyeria/shared';
import { useState, type ReactNode, type SyntheticEvent } from 'react';
import { Link } from 'react-router';
import { Button } from '../../components/ui/button.tsx';
import { Input } from '../../components/ui/input.tsx';
import { Pagination } from '../../components/ui/pagination.tsx';
import { formatBs, formatDateTime } from '../../lib/format.ts';
import { useDocumentTitle } from '../../lib/use-document-title.ts';
import { ExportCsvButton } from '../inventory/export-csv-button.tsx';
import { packagingSummary } from './packaging-selection.ts';
import { useProfitReport, useProfitReportRows } from './use-packaging.ts';

/** Primer día del mes de una fecha «AAAA-MM-DD». */
function monthStart(day: string): string {
  return `${day.slice(0, 8)}01`;
}

/**
 * Reporte de empaques y ganancia real (`/ventas/reporte-ganancia`, ADR-027). Solo el Administrador
 * y el Responsable (incluye costos). Ganancia real = ventas y diferencias cobradas en cambios de
 * pieza − costo de las joyas − gasto en empaques.
 */
export function ProfitReportPage() {
  useDocumentTitle('Reporte de ganancia');
  const today = todayInLaPaz();
  const [range, setRange] = useState({ from: monthStart(today), to: today });
  const [draft, setDraft] = useState(range);
  const [error, setError] = useState('');
  const [page, setPage] = useState(1);
  const report = useProfitReport(range.from, range.to);
  const rows = useProfitReportRows(range.from, range.to, page);
  const data = report.data;
  const totals = data?.totals;

  function apply(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = profitReportFiltersSchema.safeParse(draft);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Revise las fechas');
      return;
    }
    setError('');
    setPage(1);
    setRange(parsed.data);
  }

  return (
    <section className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Reporte de empaques y ganancia</h1>
        <p className="text-sm text-stone-600">
          Ganancia real = ventas y diferencias cobradas en cambios de pieza − costo de las joyas −
          gasto en empaques. Los empaques no se cobran al cliente.
        </p>
      </div>

      <form
        onSubmit={apply}
        className="flex flex-wrap items-end gap-3 rounded-xl border border-stone-200 bg-white p-5 shadow-xs"
      >
        <Input
          label="Desde"
          type="date"
          value={draft.from}
          onChange={(event) => {
            setDraft((current) => ({ ...current, from: event.target.value }));
          }}
        />
        <Input
          label="Hasta"
          type="date"
          value={draft.to}
          onChange={(event) => {
            setDraft((current) => ({ ...current, to: event.target.value }));
          }}
        />
        <Button type="submit">Ver reporte</Button>
        <div className="ml-auto">
          <ExportCsvButton
            path={`/reports/profit/export.csv?from=${range.from}&to=${range.to}`}
            subject="el reporte"
            hint="Incluye costos: compártalo solo con quien corresponda."
          />
        </div>
        {error && (
          <p role="alert" className="w-full text-sm text-red-700">
            {error}
          </p>
        )}
      </form>

      {report.isPending && <p role="status">Calculando el reporte…</p>}
      {report.isError && (
        <p role="alert" className="text-sm text-red-700">
          No se pudo cargar el reporte: {report.error.message}
        </p>
      )}

      {data && totals && (
        <>
          <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" aria-label="Totales del periodo">
            <Figure label="Ventas" value={formatBs(totals.salesTotal)}>
              {totals.salesCount} {totals.salesCount === 1 ? 'venta' : 'ventas'}
            </Figure>
            <Figure label="Cambios de pieza" value={formatBs(totals.exchangesDifference)}>
              {totals.exchangesCount} {totals.exchangesCount === 1 ? 'cambio' : 'cambios'}{' '}
              (diferencias cobradas)
            </Figure>
            <Figure label="Costo de joyas" value={formatBs(totals.jewelryCost)} />
            <Figure label="Gasto en empaques" value={formatBs(totals.packagingCost)} />
            <Figure label="Ganancia real" value={formatBs(totals.realProfit)} strong />
          </dl>
          {totals.missingCostCount > 0 && (
            <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
              {totals.missingCostCount === 1
                ? '1 venta o cambio tiene'
                : `${String(totals.missingCostCount)} ventas o cambios tienen`}{' '}
              piezas sin costo registrado: su ganancia aparece mayor de lo real. Registre el costo
              de esas piezas (ingresos de mercadería) para corregirlo.
            </p>
          )}

          <div className="grid gap-6 lg:grid-cols-2">
            <Panel title="Empaques entregados">
              {data.byPackaging.length === 0 ? (
                <p className="text-sm text-stone-600">No se entregaron empaques en el periodo.</p>
              ) : (
                <table className="w-full text-left text-sm">
                  <caption className="sr-only">Empaques entregados en el periodo</caption>
                  <thead>
                    <tr className="border-b border-stone-200 text-stone-600">
                      <th scope="col" className="py-2 pr-3 font-medium">
                        Empaque
                      </th>
                      <th scope="col" className="py-2 pr-3 text-right font-medium">
                        Unidades
                      </th>
                      <th scope="col" className="py-2 text-right font-medium">
                        Gasto
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.byPackaging.map((item) => (
                      <tr key={item.itemId} className="border-b border-stone-100">
                        <td className="py-2 pr-3">{item.name}</td>
                        <td className="py-2 pr-3 text-right tabular-nums">{item.quantity}</td>
                        <td className="py-2 text-right tabular-nums">{formatBs(item.cost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Panel>
            <Panel title="Por vendedor">
              {data.bySeller.length === 0 ? (
                <p className="text-sm text-stone-600">Sin ventas en el periodo.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="table-cards w-full text-left text-sm">
                    <caption className="sr-only">Ganancia real por vendedor</caption>
                    <thead>
                      <tr className="border-b border-stone-200 text-stone-600">
                        <th scope="col" className="py-2 pr-3 font-medium">
                          Vendedor
                        </th>
                        <th scope="col" className="py-2 pr-3 text-right font-medium">
                          Ventas
                        </th>
                        <th scope="col" className="py-2 pr-3 text-right font-medium">
                          Empaques
                        </th>
                        <th scope="col" className="py-2 text-right font-medium">
                          Ganancia real
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.bySeller.map((seller) => (
                        <tr key={seller.sellerId} className="border-b border-stone-100">
                          <td className="py-2 pr-3">{seller.sellerName}</td>
                          <td data-label="Ventas" className="py-2 pr-3 text-right tabular-nums">
                            {seller.salesCount} · {formatBs(seller.revenue)}
                          </td>
                          <td data-label="Empaques" className="py-2 pr-3 text-right tabular-nums">
                            {formatBs(seller.packagingCost)}
                          </td>
                          <td
                            data-label="Ganancia real"
                            className="py-2 text-right font-medium tabular-nums"
                          >
                            {formatBs(seller.realProfit)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Panel>
          </div>
        </>
      )}

      <Panel title="Detalle por venta y cambio de pieza">
        {rows.isError && (
          <p role="alert" className="text-sm text-red-700">
            No se pudo cargar el detalle.
          </p>
        )}
        {rows.data && rows.data.data.length === 0 && (
          <p className="text-sm text-stone-600">Sin ventas ni cambios en el periodo.</p>
        )}
        {rows.data && rows.data.data.length > 0 && (
          <div className="overflow-x-auto" aria-busy={rows.isPlaceholderData}>
            <table className="table-cards w-full text-left text-sm">
              <caption className="sr-only">Detalle de la ganancia real</caption>
              <thead>
                <tr className="border-b border-stone-200 text-stone-600">
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Documento
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Vendedor
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    Ingreso
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    Costo joyas
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Empaques
                  </th>
                  <th scope="col" className="py-2 text-right font-medium">
                    Ganancia real
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.data.data.map((row) => (
                  <tr key={`${row.kind}-${row.id}`} className="border-b border-stone-100 align-top">
                    <td className="py-2 pr-3">
                      {row.kind === 'SALE' ? (
                        <Link to={`/ventas/${row.id}`} className="text-brand-700 underline">
                          Venta {formatSaleNumber(row.number)}
                        </Link>
                      ) : (
                        <Link to={`/cambios/${row.id}`} className="text-brand-700 underline">
                          Cambio {formatExchangeNumber(row.number)}
                        </Link>
                      )}
                      <span className="block text-xs text-stone-600">
                        {formatDateTime(row.at)}
                        {row.kind === 'EXCHANGE' && ` · de ${formatSaleNumber(row.saleNumber)}`}
                      </span>
                    </td>
                    <td data-label="Vendedor" className="py-2 pr-3">
                      {row.sellerName}
                    </td>
                    <td data-label="Ingreso" className="py-2 pr-3 text-right tabular-nums">
                      {formatBs(row.revenue)}
                    </td>
                    <td data-label="Costo joyas" className="py-2 pr-3 text-right tabular-nums">
                      {formatBs(row.jewelryCost)}
                      {row.missingCost && (
                        <span className="block text-xs text-amber-800">costo no registrado</span>
                      )}
                    </td>
                    <td data-label="Empaques" className="py-2 pr-3">
                      {row.packaging.length > 0 ? packagingSummary(row.packaging) : '—'}
                      {row.packaging.length > 0 && (
                        <span className="block text-xs text-stone-600 tabular-nums">
                          {formatBs(row.packagingCost)}
                        </span>
                      )}
                    </td>
                    <td
                      data-label="Ganancia real"
                      className="py-2 text-right font-medium tabular-nums"
                    >
                      {formatBs(row.realProfit)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {rows.data && (
          <Pagination
            page={page}
            total={rows.data.meta.total}
            onPageChange={setPage}
            noun="filas"
          />
        )}
      </Panel>
    </section>
  );
}

function Figure({
  label,
  value,
  strong = false,
  children,
}: {
  label: string;
  value: string;
  strong?: boolean;
  children?: ReactNode;
}) {
  return (
    <div
      className={`rounded-xl border p-4 ${strong ? 'border-brand-200 bg-brand-50' : 'border-stone-200 bg-white'}`}
    >
      <dt className="text-sm text-stone-600">{label}</dt>
      <dd className={`tabular-nums ${strong ? 'text-2xl font-semibold' : 'text-xl font-medium'}`}>
        {value}
      </dd>
      {children && <dd className="text-xs text-stone-600">{children}</dd>}
    </div>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-3 rounded-xl border border-stone-200 bg-white p-5 shadow-xs">
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
    </div>
  );
}
