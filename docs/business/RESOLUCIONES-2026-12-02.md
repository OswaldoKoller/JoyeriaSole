# Resoluciones del 2026-12-02 — Empaques en la venta y ganancia real

Pedido del cliente transmitido por el responsable el 2026-12-02 y respuestas al cuestionario de
aclaración del mismo día. Implementado según [ADR-027](../decisions/ADR-027-empaques-y-ganancia-real.md).

## Pedido del cliente

1. En la venta, **casillas** para marcar las bolsas o cajas entregadas con cada compra, con la
   **cantidad** exacta.
2. El empaque **no se cobra** y **no aparece en el comprobante**: es un costo interno o regalo.
3. Empaques y costos de referencia: **Caja Pandora 20 Bs**, **Caja Solé 5.50 Bs**, **Bolsa Pandora
   10 Bs**, **Bolsa café / de regalo 1 Bs** y **Caja de envío 5.50 Bs** (ventas enviadas a otras
   ciudades).
4. El sistema **descuenta del inventario** los empaques entregados.
5. Un **reporte de gastos por embolsado** y el cálculo de la **ganancia real**.

## Respuestas del responsable (cuestionario del 2026-12-02)

| #    | Pregunta                                          | Respuesta                                                                                        |
| ---- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| E-01 | ¿Dónde se maneja el stock de empaques?            | **Lista aparte**, solo para ventas (no son productos del catálogo).                              |
| E-02 | ¿Qué costo se usa?                                | **Costo fijo** que cambia el Administrador; cada venta guarda el del momento.                    |
| E-03 | ¿Y si no hay stock de un empaque al vender?       | **Avisar y seguir sin ese empaque**: la casilla dice «Sin stock».                                |
| E-04 | ¿Cómo se corrige un empaque olvidado?             | **Agregarlo después a la venta** (solo agrega; no cambia montos ni comprobante).                 |
| E-05 | ¿Quién repone y corrige el stock de empaques?     | **Administrador y Responsable**, con historial y aviso de stock mínimo.                          |
| E-06 | ¿El comprobante menciona los empaques?            | **No.**                                                                                          |
| E-07 | ¿El cambio de pieza registra empaques?            | **No.**                                                                                          |
| E-08 | ¿Qué registra la «Caja de envío»?                 | **Solo un empaque más** (sin destino ni cobro de envío).                                         |
| E-09 | ¿Cómo se calcula la ganancia real?                | **Venta − costo de las joyas − empaques.**                                                       |
| E-10 | ¿Quién ve el reporte?                             | **Administrador y Responsable** (el Vendedor no ve costos).                                      |
| E-11 | ¿Qué muestra el reporte?                          | **Totales por empaque**, **detalle por venta**, **totales por vendedor** y **descarga CSV**.     |
| E-12 | ¿Quién agrega un empaque olvidado y hasta cuándo? | **El vendedor de la venta mientras su caja esté abierta**; después, Administrador o Responsable. |
| E-13 | ¿Cómo entran los cambios de pieza al reporte?     | **Filas aparte en la fecha del cambio** (diferencia cobrada − diferencia de costo).              |
| E-14 | ¿Joyas sin costo registrado?                      | **Se marcan «costo no registrado»** con un contador en el total.                                 |
| E-15 | ¿La lista de empaques puede cambiar?              | **El Administrador agrega, renombra, cambia el costo y desactiva** (no se borran).               |
| E-16 | ¿Dónde se ve la ganancia?                         | **Solo en el reporte**; el detalle de la venta muestra los empaques sin montos.                  |

## Avisos para la puesta en marcha

- Los cinco empaques se crean con **stock 0**: registrar con «Registrar entrada» cuántas cajas y
  bolsas hay antes de usarlos en la tienda.
- Las ventas anteriores a este cambio aparecen en el reporte sin empaques.
