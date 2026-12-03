import type { PackagingItem } from '@joyeria/shared';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { apiError, mockApi } from '../../test/api-mock.ts';
import { renderWithProviders } from '../../test/render.tsx';
import { PackagingPage } from './packaging-page.tsx';

const CAJA: PackagingItem = {
  id: '01900000-0000-7000-8000-0000000000c1',
  name: 'Caja Pandora',
  unitCost: '20.00',
  stock: 2,
  minStock: 5,
  lowStock: true,
  isActive: true,
};
const BOLSA: PackagingItem = {
  id: '01900000-0000-7000-8000-0000000000c2',
  name: 'Bolsa café / de regalo',
  unitCost: '1.00',
  stock: 40,
  minStock: 0,
  lowStock: false,
  isActive: true,
};
const MANAGER = ['packaging:manage', 'costs:read', 'sales:create'];
const ADMIN = [...MANAGER, 'settings:manage'];

describe('pantalla de empaques', () => {
  it('lista stock, mínimo y costo, y avisa lo que está bajo el mínimo', async () => {
    mockApi({ 'GET /packaging': () => [200, { data: [CAJA, BOLSA] }] }, { permissions: MANAGER });
    renderWithProviders(<PackagingPage />);
    expect(await screen.findByText('Caja Pandora')).toBeVisible();
    expect(screen.getByText(/En o bajo el stock mínimo: Caja Pandora \(2\)/)).toBeVisible();
    expect(screen.getByText('Bajo mínimo')).toBeVisible();
    expect(screen.getAllByText(/costo Bs/)).toHaveLength(2);
    // El Responsable repone y corrige, pero no cambia la lista ni el costo.
    expect(screen.getByRole('button', { name: 'Registrar entrada de Caja Pandora' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Nuevo empaque' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Editar Caja Pandora' })).not.toBeInTheDocument();
  });

  it('registra una entrada con Idempotency-Key y anuncia el nuevo stock', async () => {
    const calls = mockApi(
      {
        'GET /packaging': () => [200, { data: [CAJA, BOLSA] }],
        [`POST /packaging/${CAJA.id}/entries`]: () => [201, { data: { ...CAJA, stock: 32 } }],
      },
      { permissions: MANAGER },
    );
    renderWithProviders(<PackagingPage />);
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: 'Registrar entrada de Caja Pandora' }),
    );
    const form = screen.getByRole('heading', { name: 'Entrada de Caja Pandora' }).closest('form');
    if (!form) throw new Error('Falta el formulario');
    await user.click(within(form).getByRole('button', { name: 'Guardar entrada' }));
    expect(within(form).getByRole('alert')).toHaveTextContent('Indique la cantidad');
    await user.type(within(form).getByLabelText('Cantidad que entra'), '30');
    await user.type(within(form).getByLabelText('Observación (opcional)'), 'Compra de diciembre');
    await user.click(within(form).getByRole('button', { name: 'Guardar entrada' }));
    expect(await screen.findByText('Entrada registrada: Caja Pandora queda con 32.')).toBeVisible();
    const post = calls.find((call) => call.method === 'POST');
    expect(post?.body).toEqual({ quantity: 30, note: 'Compra de diciembre' });
    expect(post?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('la corrección exige motivo y muestra el error de la API', async () => {
    mockApi(
      {
        'GET /packaging': () => [200, { data: [CAJA] }],
        [`POST /packaging/${CAJA.id}/corrections`]: () => [
          422,
          apiError(
            'BUSINESS_RULE_VIOLATION',
            'El stock de Caja Pandora ya es 2: no hay nada que corregir.',
          ),
        ],
      },
      { permissions: MANAGER },
    );
    renderWithProviders(<PackagingPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Corregir stock de Caja Pandora' }));
    await user.type(screen.getByLabelText('Cantidad real'), '2');
    await user.click(screen.getByRole('button', { name: 'Guardar corrección' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Indique el motivo');
    await user.type(screen.getByLabelText('Motivo'), 'Conteo del sábado');
    await user.click(screen.getByRole('button', { name: 'Guardar corrección' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no hay nada que corregir');
  });

  it('el Administrador crea empaques y desactiva', async () => {
    const calls = mockApi(
      {
        'GET /packaging': () => [200, { data: [CAJA] }],
        'POST /packaging': () => [
          201,
          {
            data: { ...BOLSA, id: '01900000-0000-7000-8000-0000000000c9', name: 'Bolsa navideña' },
          },
        ],
        [`PATCH /packaging/${CAJA.id}`]: () => [200, { data: { ...CAJA, isActive: false } }],
      },
      { permissions: ADMIN },
    );
    renderWithProviders(<PackagingPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Nuevo empaque' }));
    await user.type(screen.getByLabelText('Nombre del empaque'), 'Bolsa navideña');
    await user.type(screen.getByLabelText('Costo de referencia (Bs)'), '3.50');
    await user.click(screen.getByRole('button', { name: 'Crear empaque' }));
    expect(await screen.findByText('Empaque «Bolsa navideña» creado.')).toBeVisible();
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      name: 'Bolsa navideña',
      unitCost: '3.50',
      minStock: 0,
    });

    await user.click(screen.getByRole('button', { name: 'Desactivar Caja Pandora' }));
    expect(await screen.findByText('Caja Pandora desactivado.')).toBeVisible();
    expect(calls.find((call) => call.method === 'PATCH')?.body).toEqual({ isActive: false });
  });
});
