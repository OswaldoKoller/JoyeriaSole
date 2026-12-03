import { expect, test, type APIRequestContext } from '@playwright/test';
import {
  PASSWORD,
  SUFFIX,
  USERS,
  apiLogin,
  createPiece,
  ensureCashClosed,
  login,
  menu,
  openCash,
  scan,
} from './sales-helpers.ts';

/**
 * Empaques entregados con la venta (ADR-027, pedido del cliente del 2026-12-02): el Responsable
 * registra la entrada de cajas → el Vendedor las marca al vender (no se cobran) → agrega una que se
 * olvidó mientras la caja sigue abierta → el reporte de ganancia muestra el gasto en empaques.
 */
test.skip(!PASSWORD, 'Definir DEMO_USER_PASSWORD (npm run qa lo genera)');

async function packagingStock(api: APIRequestContext, name: string): Promise<number> {
  const response = await api.get('/api/v1/packaging');
  expect(response.ok()).toBe(true);
  const items = ((await response.json()) as { data: { name: string; stock: number }[] }).data;
  const item = items.find((entry) => entry.name === name);
  if (!item) throw new Error(`Falta el empaque ${name}`);
  return item.stock;
}

test('empaques: entrada, venta con casillas, empaque olvidado y reporte de ganancia', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  await apiLogin(request, USERS.admin);
  await ensureCashClosed(request);
  const piece = await createPiece(request, `E2E Anillo con caja ${SUFFIX}`, '150.00', 2);
  const before = await packagingStock(request, 'Caja Pandora');

  // 1. El Responsable registra la entrada de 3 Cajas Pandora.
  await login(page, USERS.inventario);
  await menu(page).getByRole('link', { name: 'Empaques' }).click();
  await expect(page.getByRole('heading', { name: 'Empaques', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Registrar entrada de Caja Pandora' }).click();
  await page.getByLabel('Cantidad que entra').fill('3');
  await page.getByLabel('Observación (opcional)').fill(`Compra E2E ${SUFFIX}`);
  await page.getByRole('button', { name: 'Guardar entrada' }).click();
  await expect(
    page.getByText(`Entrada registrada: Caja Pandora queda con ${String(before + 3)}.`),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Salir' }).click();
  await expect(page).toHaveURL(/\/login$/);

  // 2. El Vendedor vende con 2 Cajas Pandora: el total no cambia.
  await openCash(request, '0');
  await login(page, USERS.vendedor);
  await menu(page).getByRole('link', { name: 'Punto de venta' }).click();
  await scan(page, piece.sku);
  await expect(page.getByText(`Agregada: ${piece.name} (${piece.sku}).`)).toBeVisible();
  const packaging = page.getByRole('group', { name: 'Empaques entregados' });
  await packaging.getByRole('checkbox', { name: 'Caja Pandora' }).check();
  await packaging.getByRole('spinbutton', { name: 'Cantidad de Caja Pandora' }).fill('2');
  await page.getByLabel('Efectivo recibido (Bs)').fill('150');
  await page.getByRole('button', { name: 'Revisar venta' }).click();
  const review = page.getByRole('region', { name: 'Revise la venta antes de confirmar' });
  await expect(review).toContainText('Empaques entregados (no se cobran)');
  await expect(review).toContainText('2 × Caja Pandora');
  // El total sigue siendo el de la pieza: los empaques no se cobran.
  await expect(review.getByText('Total', { exact: true }).locator('..')).toContainText('150,00');
  await review.getByRole('button', { name: 'Confirmar venta' }).click();
  const done = page.getByRole('heading', { name: /^Venta VTA-\d{6} registrada$/ });
  await expect(done).toBeVisible();
  const saleLabel = /VTA-\d{6}/.exec(await done.innerText())?.[0] ?? '';
  expect(await packagingStock(request, 'Caja Pandora')).toBe(before + 1);

  // 3. Se olvidó una caja: el mismo vendedor la agrega mientras la caja sigue abierta.
  const receiptHref = await page
    .getByRole('link', { name: 'Ver comprobante' })
    .getAttribute('href');
  const saleId = /\/ventas\/([0-9a-f-]{36})\//.exec(receiptHref ?? '')?.[1] ?? '';
  await page.goto(`/ventas/${saleId}`);
  await page.getByRole('button', { name: 'Agregar empaque olvidado' }).click();
  const dialog = page.getByRole('dialog', { name: `Agregar empaque a la venta ${saleLabel}` });
  await dialog.getByRole('checkbox', { name: 'Caja Pandora' }).check();
  await dialog.getByRole('button', { name: 'Guardar empaques' }).click();
  await expect(page.getByText('Empaques registrados. La venta no cambió.')).toBeVisible();
  await expect(page.getByText('agregado después de la venta')).toBeVisible();
  expect(await packagingStock(request, 'Caja Pandora')).toBe(before);
  await ensureCashClosed(request);
  await page.getByRole('button', { name: 'Salir' }).click();

  // 4. El Responsable ve el gasto en empaques y la ganancia de esa venta en el reporte.
  await login(page, USERS.inventario);
  await menu(page).getByRole('link', { name: 'Reporte de ganancia' }).click();
  await expect(page.getByRole('heading', { name: 'Reporte de empaques y ganancia' })).toBeVisible();
  await expect(
    page.getByRole('table', { name: 'Empaques entregados en el periodo' }),
  ).toContainText('Caja Pandora');
  const detail = page.getByRole('table', { name: 'Detalle de la ganancia real' });
  const row = detail.getByRole('row', { name: new RegExp(saleLabel) });
  await expect(row).toContainText('3 × Caja Pandora');
  await expect(row).toContainText(/60,00/);
});
