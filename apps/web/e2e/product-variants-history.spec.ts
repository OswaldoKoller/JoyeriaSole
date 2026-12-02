import { expect, test } from '@playwright/test';
import { openProduct } from './product-pages.ts';
import { PASSWORD, SUFFIX, USERS, apiLogin, createPiece, login, stockOf } from './sales-helpers.ts';

test.skip(!PASSWORD, 'Definir DEMO_USER_PASSWORD (npm run qa lo genera)');

/**
 * Caso reportado por la tienda (2026-12-01): un producto que ya tuvo stock no permitía crear
 * variantes («No se pueden cambiar ejes con historial de stock»). Ahora la pieza registrada toma
 * la combinación elegida y conserva su SKU, su stock y su historial.
 */
test('se crean variantes en un producto que ya tiene historial de stock', async ({
  page,
  request,
}) => {
  await apiLogin(request, USERS.admin);
  const attributes = (await (await request.get('/api/v1/attributes')).json()) as {
    data: { id: string; name: string }[];
  };
  const talla = attributes.data.find((item) => item.name === 'Talla');
  if (!talla) throw new Error('Falta el atributo Talla del seed');
  const [first, second] = [`E2E ${SUFFIX}-16`, `E2E ${SUFFIX}-18`];
  for (const value of [first, second]) {
    const created = await request.post(`/api/v1/attributes/${talla.id}/options`, {
      data: { value },
    });
    expect(created.status()).toBe(201);
  }
  // Pieza con historial: carga inicial de 3 piezas.
  const name = `E2E Anillo con historial ${SUFFIX}`;
  const piece = await createPiece(request, name, '120.00', 3);

  await login(page, USERS.admin);
  await page.goto('/productos');
  await page.getByLabel('Buscar por nombre, SKU o código de barras').fill(name);
  await page.getByRole('button', { name: 'Buscar' }).click();
  await openProduct(page, name);

  await page.getByRole('button', { name: `Configurar variantes de ${name}` }).click();
  await expect(page.getByText(/conserva su SKU, su stock y su historial/)).toBeVisible();
  await page.getByLabel('Atributo 1').selectOption({ label: 'Talla' });
  await page.getByLabel('Valor de la variante base').selectOption({ label: first });
  await page.getByRole('button', { name: 'Guardar ejes' }).click();
  await expect(page.getByText('No se pueden cambiar ejes con historial de stock')).toHaveCount(0);

  await page.getByRole('button', { name: `Nueva variante de ${name}` }).click();
  await page.getByLabel('Talla', { exact: true }).selectOption({ label: second });
  await page.getByRole('button', { name: 'Guardar variante' }).click();

  const card = page.getByRole('article', { name: `Ficha de ${name}` });
  await expect(card.getByText(/^SKU:/)).toHaveCount(2);
  await expect(card).toContainText(piece.sku);
  await expect(card).toContainText(first);
  await expect(card).toContainText(second);
  // La pieza registrada conserva su stock.
  expect(await stockOf(request, piece.sku)).toBe(3);
});
