# ADR-027: Empaques entregados con la venta y ganancia real

- **Estado:** Aceptado (2026-12-02, pedido del cliente y respuestas del responsable)
- **Fecha:** 2026-12-02
- **Relacionados:** [ADR-022](ADR-022-venta-de-mostrador-inmutable.md) (venta inmutable, DEC-V07),
  [ADR-023](ADR-023-caja-unica-arqueo-y-correcciones.md) (caja),
  [ADR-024](ADR-024-comprobante-interno.md) (comprobante),
  [ADR-026](ADR-026-cambio-de-pieza-en-ventas.md) (cambio de pieza),
  [RESOLUCIONES-2026-12-02](../business/RESOLUCIONES-2026-12-02.md)

## Contexto

La tienda regala con cada compra bolsas o cajas (Caja Pandora, Caja Solé, Bolsa Pandora, Bolsa café
o de regalo, Caja de envío). El cliente pidió (2026-12-02) marcarlas en la venta con su cantidad, que
**no se cobren** ni aparezcan en el comprobante, que se **descuenten de su stock** y que un reporte
muestre el **gasto en empaques** y la **ganancia real** de la tienda.

Restricciones vigentes: una venta confirmada no se modifica ni se anula (DEC-V07); el stock de joyas
solo cambia con el libro de inventario (ADR-007); el Vendedor no ve costos (P-02).

## Decisión

**Empaques en una lista aparte, con su propio libro** (`packaging_items`, `packaging_movements`). No
son productos del catálogo: no aparecen en la búsqueda de la venta, ni en ingresos, ni en conteos.
Cada empaque tiene nombre, **costo fijo de referencia** (lo cambia solo el Administrador), stock y
stock mínimo. El stock cambia únicamente con un movimiento del libro, en la misma transacción
(triggers diferidos: stock = último saldo del libro; libro de solo inserción; stock ≥ 0):

| Movimiento   | Signo | Quién                                                                 |
| ------------ | ----- | --------------------------------------------------------------------- |
| `ENTRY`      | +     | Administrador o Responsable (`packaging:manage`): compra o reposición |
| `CORRECTION` | ±     | Administrador o Responsable, con motivo: se indica la cantidad real   |
| `SALE`       | −     | Quien vende, al confirmar la venta (una fila por empaque y venta)     |
| `SALE_ADDED` | −     | Empaque olvidado agregado después a una venta (ver abajo)             |

**En la venta.** `POST /sales` acepta `packaging: [{ itemId, quantity }]` (opcional). Los empaques
se registran DESPUÉS de la venta y de los movimientos de joyas, con los empaques bloqueados al final
del orden global (caja → variantes → saldos → empaques). **No cambian el total, los pagos, la caja ni
el comprobante.** Cada movimiento guarda el costo de referencia del momento, así un cambio de costo
posterior no altera los reportes. Si un empaque no tiene stock o está desactivado, la venta responde
`422 PACKAGING_UNAVAILABLE` y no registra nada; la pantalla lo desmarca y el vendedor confirma sin él
(«avisar y seguir sin ese empaque»). La pantalla ya muestra «Sin stock» y no deja marcarlo.

**Empaque olvidado.** `POST /sales/:id/packaging` registra movimientos `SALE_ADDED` ligados a la
venta, con auditoría (`sale.packaging_added`). No toca la venta: no es una edición ni una reversión
(DEC-V07 sigue intacta). Lo puede hacer el **vendedor de la venta mientras su caja siga abierta**;
después, solo quien tiene `packaging:manage` (Administrador y Responsable), en cualquier venta.

**Cambio de pieza.** No registra empaques (decisión del 2026-12-02); si se entrega uno, se corrige el
stock con «Corregir stock».

**Reporte de ganancia real** (`GET /reports/profit`, `/rows` y `/export.csv`; exige
`sales-reports:read` **y** `costs:read`: Administrador y Responsable). Por rango de días de La Paz:

- **Venta** (en su fecha): ingreso = total; costo de joyas = Σ cantidad × costo al vender
  (`unit_cost_snapshot`); empaques = Σ unidades × costo guardado (incluye los agregados después).
- **Cambio de pieza** (en la fecha del cambio, fila aparte): ingreso = diferencia cobrada; costo =
  cantidad × (costo de la entregada − costo de la devuelta), con los costos de sus movimientos.
- **Ganancia real = ingreso − costo de joyas − empaques.** Una fila con alguna pieza de costo 0 se
  marca «costo no registrado» y se cuenta en el total, para que se completen los costos.
- Totales del periodo, totales por empaque, por vendedor, detalle paginado y CSV (mismo formato y
  auditoría que los reportes mínimos de P-44).

La ganancia solo se ve en el reporte; el detalle de la venta muestra los empaques sin montos.

## Consecuencias

- Dos permisos nuevos (`packaging:manage`, `sales-reports:read`) para el Administrador y el
  Responsable. La migración los crea y los asigna a los roles de sistema existentes (como el seed),
  para que una base sin consola (la prueba en Render) los reciba al desplegar.
- La migración crea los cinco empaques acordados con su costo y **stock 0**: antes de usarlos hay que
  registrar con una entrada lo que la tienda tiene.
- Las ventas anteriores a este cambio aparecen en el reporte sin empaques.
- El stock de empaques no forma parte del valor del inventario ni de los conteos físicos.

## Alternativas descartadas

- **Empaques como productos del catálogo** (categoría «Empaques», no vendibles): reutilizaba ingresos,
  conteos y alertas, pero el responsable prefirió una lista aparte, más simple de operar.
- **Costo tomado de las compras**: el responsable prefirió un costo fijo que fija el Administrador.
- **Permitir stock negativo solo en empaques**: rompía la regla «sin stock negativo» (P-08).
- **Bloquear la venta** si falta un empaque: el responsable prefirió que la venta siga sin él.
