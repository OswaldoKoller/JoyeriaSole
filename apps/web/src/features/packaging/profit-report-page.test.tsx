import { todayInLaPaz, type ProfitReport, type ProfitReportRow } from '@joyeria/shared';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { mockApi } from '../../test/api-mock.ts';
import { renderWithProviders } from '../../test/render.tsx';
import { ProfitReportPage } from './profit-report-page.tsx';

const SELLER_ID = '01900000-0000-7000-8000-0000000000a1';
const SALE_ID = '01900000-0000-7000-8000-00000000e001';

const REPORT: ProfitReport = {
  from: '2026-12-01',
  to: '2026-12-02',
  totals: {
    salesCount: 2,
    salesTotal: '300.00',
    exchangesCount: 1,
    exchangesDifference: '50.00',
    revenue: '350.00',
    jewelryCost: '90.00',
    packagingCost: '23.00',
    realProfit: '237.00',
    missingCostCount: 1,
  },
  byPackaging: [
    {
      itemId: '01900000-0000-7000-8000-0000000000c1',
      name: 'Caja Pandora',
      quantity: 1,
      cost: '20.00',
    },
  ],
  bySeller: [
    {
      sellerId: SELLER_ID,
      sellerName: 'Ana Cajera',
      salesCount: 2,
      exchangesCount: 1,
      revenue: '350.00',
      jewelryCost: '90.00',
      packagingCost: '23.00',
      realProfit: '237.00',
    },
  ],
};

const ROW: ProfitReportRow = {
  kind: 'SALE',
  id: SALE_ID,
  number: 123,
  at: '2026-12-02T15:00:00.000Z',
  sellerName: 'Ana Cajera',
  saleId: SALE_ID,
  saleNumber: 123,
  revenue: '150.00',
  jewelryCost: '60.00',
  packagingCost: '23.00',
  realProfit: '67.00',
  packaging: [{ name: 'Caja Pandora', quantity: 1 }],
  missingCost: false,
};

describe('reporte de empaques y ganancia', () => {
  it('muestra totales, empaques, vendedores y detalle del mes en curso', async () => {
    const calls = mockApi(
      {
        'GET /reports/profit': () => [200, { data: REPORT }],
        'GET /reports/profit/rows': () => [
          200,
          { data: [ROW], meta: { page: 1, pageSize: 25, total: 1 } },
        ],
      },
      { permissions: ['sales-reports:read', 'costs:read'] },
    );
    renderWithProviders(<ProfitReportPage />);
    const figures = await screen.findByLabelText('Totales del periodo');
    expect(within(figures).getByText('Ganancia real').parentElement).toHaveTextContent(/237,00/);
    expect(within(figures).getByText('Gasto en empaques').parentElement).toHaveTextContent(/23,00/);
    expect(screen.getByText(/1 venta o cambio tiene piezas sin costo registrado/)).toBeVisible();
    expect(
      screen.getByRole('table', { name: 'Empaques entregados en el periodo' }),
    ).toHaveTextContent('Caja Pandora');
    const detail = await screen.findByRole('table', { name: 'Detalle de la ganancia real' });
    expect(within(detail).getByRole('link', { name: 'Venta VTA-000123' })).toHaveAttribute(
      'href',
      `/ventas/${SALE_ID}`,
    );
    expect(detail).toHaveTextContent('1 × Caja Pandora');

    const today = todayInLaPaz();
    expect(calls[0]?.path).toBe(`/reports/profit?from=${today.slice(0, 8)}01&to=${today}`);
  });

  it('valida el rango y vuelve a pedir el reporte con las fechas elegidas', async () => {
    const calls = mockApi(
      {
        'GET /reports/profit': () => [200, { data: REPORT }],
        'GET /reports/profit/rows': () => [
          200,
          { data: [], meta: { page: 1, pageSize: 25, total: 0 } },
        ],
      },
      { permissions: ['sales-reports:read', 'costs:read'] },
    );
    renderWithProviders(<ProfitReportPage />);
    const user = userEvent.setup();
    await screen.findByLabelText('Totales del periodo');
    const from = screen.getByLabelText('Desde');
    const to = screen.getByLabelText('Hasta');
    await user.clear(from);
    await user.type(from, '2026-12-10');
    await user.clear(to);
    await user.type(to, '2026-12-01');
    await user.click(screen.getByRole('button', { name: 'Ver reporte' }));
    expect(screen.getByRole('alert')).toHaveTextContent('La fecha inicial no puede ser posterior');

    await user.clear(from);
    await user.type(from, '2026-11-01');
    await user.click(screen.getByRole('button', { name: 'Ver reporte' }));
    expect(
      calls.some((call) => call.path === '/reports/profit?from=2026-11-01&to=2026-12-01'),
    ).toBe(true);
    expect(await screen.findByText('Sin ventas ni cambios en el periodo.')).toBeVisible();
  });
});
