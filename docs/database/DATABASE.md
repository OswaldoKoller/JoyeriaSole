# Base de datos

PostgreSQL 18 · Prisma 7 · Esquema: [`apps/api/prisma/schema.prisma`](../../apps/api/prisma/schema.prisma)

## Convenciones

- Tablas en `snake_case` plural; columnas en `snake_case` (Prisma usa camelCase en código vía `@map`).
- IDs **UUID v7** (ordenables por tiempo, no adivinables). Tablas append-only de alto volumen
  (`inventory_movements`, `audit_logs`) usan `BIGINT` autoincremental.
- Fechas `timestamptz(3)` en UTC. La zona horaria de presentación (America/La_Paz) se aplica en la UI.
- Dinero `numeric`: precios `(12,2)`, costos unitarios `(12,4)` para no perder precisión al prorratear.
  Nunca `float`.
- Cantidades de stock: `integer` (piezas enteras; P-09 aprobado).
- Borrado: **no se borra** información con historial; se desactiva (`is_active` / `status`).
  Las FK usan `RESTRICT` para impedir borrados que romperían la trazabilidad.

## Diagrama de entidades

```
users ─┬─< user_roles >── roles ──< role_permissions >── permissions
       ├─< sessions
       ├─< audit_logs
       └─< (created_by / confirmed_by / approved_by / user_id en documentos y movimientos)

categories ─┐ (parent_id → árbol: categoría / subcategoría)
            ├─< category_attributes >── attributes ──< attribute_options
            └─< products ─┬─< product_variant_axes >── attributes
                          ├─< product_attribute_values ── (attribute, option?)
                          ├─< product_photos ─┬── product_photo_blobs (1:1)
                          │                   └─< product_photo_thumbnails
                          └─< product_variants ─┬─< variant_attribute_values ── (attribute, option)
                                                ├── inventory_balances (1:1)
                                                ├─< inventory_movements
                                                ├─< supplier_products >── suppliers
                                                ├─< stock_entry_items >── stock_entries ── suppliers
                                                ├─< inventory_adjustment_items >── inventory_adjustments >── adjustment_reasons
                                                ├─< price_changes >── users (solicitante, decisor)
                                                └─< inventory_count_items >── inventory_counts
```

## Tablas

### Usuarios y seguridad

| Tabla                            | Propósito                                                                                                                                     |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`                          | Usuarios. `password_hash` Argon2id. `is_active` para desactivar sin borrar. `must_change_password` = clave temporal pendiente de cambio (F2). |
| `roles`                          | Agrupaciones de permisos. `is_system` = creados por seed (ADMIN, INVENTORY_MANAGER, SELLER).                                                  |
| `permissions`                    | Catálogo `<recurso>:<acción>` (fuente: `packages/shared/src/permissions.ts`).                                                                 |
| `user_roles`, `role_permissions` | Relaciones N:M.                                                                                                                               |
| `sessions`                       | Sesiones de servidor. Solo el **hash SHA-256** del token. Revocación con `revoked_at`.                                                        |

### Catálogo

| Tabla                      | Propósito                                                                                                                                                                                                                                                                                                            |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `categories`               | Árbol (subcategoría = categoría con `parent_id`). `slug` único. Profundidad: P-04 (dos niveles, validado por la API).                                                                                                                                                                                                |
| `attributes`               | Definición: código, nombre, tipo (`OPTION`/`TEXT`/`NUMBER`/`BOOLEAN`), unidad, `suggested_use` (`VARIANT_AXIS`/`DESCRIPTIVE`, enum `attribute_usage`, B2) e `is_system` (las 12 base: no se desactivan).                                                                                                             |
| `attribute_options`        | Valores de atributos `OPTION` ("Plata 925", "Talla 16"). `code` opcional para componer SKU.                                                                                                                                                                                                                          |
| `category_attributes`      | Plantilla: qué atributos usa una categoría, cuáles son obligatorios y cuáles se sugieren como ejes. Gestionada con `PUT /categories/:id/attributes`.                                                                                                                                                                 |
| `products`                 | Ficha comercial. Estado `DRAFT`/`ACTIVE`/`INACTIVE`. `profile_incomplete` = marca manual de ficha por completar (C1).                                                                                                                                                                                                |
| `product_variant_axes`     | Qué atributos generan variantes en **este** producto.                                                                                                                                                                                                                                                                |
| `product_attribute_values` | Atributos descriptivos comunes (CHECK: exactamente un valor).                                                                                                                                                                                                                                                        |
| `product_variants`         | **Unidad de inventario**: `sku` único, `barcode` único opcional, costo, precio, stock mínimo, estado.                                                                                                                                                                                                                |
| `product_photos`           | Fotos del producto (hasta 5, S3/Q-09): solo **metadatos** (tipo, medidas, tamaño, `sha256` = ETag, `position`, `is_cover`, quién la subió). CHECK de tipo (`image/webp`, `image/jpeg`, `image/png`), medidas > 0 y posición ≥ 0; índice único parcial: una portada por producto. Borrado en cascada con el producto. |
| `product_photo_blobs`      | Bytes (`bytea`) de cada foto, 1:1 con `product_photos` (cascada). Implementación PostgreSQL de `PhotoStorage` (ADR-020); solo se lee al servir la imagen.                                                                                                                                                            |
| `product_photo_thumbnails` | Miniaturas WebP (DT-DAT-18): PK `(photo_id, width)`, `width` de 160, 320 o 640 (CHECK), solo menores que la foto; bytes no vacíos. Cascada con la foto. Se generan al subir (las fotos anteriores, al pedirlas). Solo se leen al servir la imagen.                                                                   |
| `variant_attribute_values` | Valor de cada eje para la variante (solo opciones).                                                                                                                                                                                                                                                                  |

`products.profile_incomplete` (migración `20261106020200_product_profile_incomplete`) marca las piezas creadas desde un ingreso con datos mínimos cuya ficha falta completar (C1); no bloquea la pieza y se limpia a mano (`PATCH /products/:id` con `profileIncomplete: false`). La API expone además `isIncomplete`, **calculado**: una ficha está incompleta si `profile_incomplete` es verdadero **o** si no tiene descripción ni características descriptivas. Filtros, insignias y el contador del Inicio usan esa combinación (P-41).

La migración `20261010000000_product_variant_sku_sequence` agrega la secuencia PostgreSQL para el SKU correlativo `SKU-000001`. Las secuencias no reutilizan números de transacciones canceladas; por eso puede haber huecos sin duplicados. La variante base se crea en la misma transacción que el producto.

### Proveedores e ingresos

| Tabla                    | Propósito                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `suppliers`              | Proveedores. `tax_id` (NIT) único opcional; `type` (`NATIONAL`/`FOREIGN`, defecto `NATIONAL`), `country`, `whatsapp`, `default_currency` (`BOB`/`USD`, defecto `BOB`) y `payment_terms` (migración `20261106020000_supplier_profile_v2`, compatible con filas existentes).                                                                                                                                                                             |
| `supplier_products`      | Código del proveedor para cada variante (identifica piezas al recibir y alimenta la búsqueda unificada; índice por `supplier_code`).                                                                                                                                                                                                                                                                                                                   |
| `stock_entries`          | Ingreso: proveedor, documento (el comprobante puede repetirse: entregas parciales), estado `DRAFT`/`CONFIRMED`/`CANCELLED`, `currency` (`BOB`/`USD`) y `exchange_rate` (`Decimal(8,4)`, Bs por USD; `CHECK`: BOB sin tipo de cambio, USD con tipo de cambio > 0), quién creó/confirmó. Migración `20261106020100_stock_entry_import_costs`: reemplaza `freight_cost`, `packaging_cost` y `other_costs` por `stock_entry_costs` sin perder información. |
| `stock_entry_items`      | Ítems: cantidad esperada vs. recibida y `difference_reason`; `unit_price` (precio original en la moneda del ingreso), `unit_cost` (equivalente en Bs), `unit_extra_cost`, `extra_cost_allocated` (Bs) y `total_cost` (Bs) — los tres últimos se fijan al confirmar (ADR-016).                                                                                                                                                                          |
| `stock_entry_cost_types` | Catálogo de tipos de costo adicional (`code`, `name` únicos, `is_active`, `is_system`, `sort_order`). El seed (y la migración) crean Transporte, Embolsado, Aduanización, Comisiones y Otro; el Administrador agrega más.                                                                                                                                                                                                                              |
| `stock_entry_costs`      | Lista abierta de costos adicionales de un ingreso: tipo, `amount` en Bs (`CHECK` > 0) y nota opcional. Se reparten por valor de compra (ADR-015).                                                                                                                                                                                                                                                                                                      |

### Precios de venta

| Tabla           | Propósito                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `price_changes` | **Historial inmutable** de precios de venta por variante (ADR-018): `previous_price`/`new_price` (`Decimal(12,2)`), `status` (`PENDING`/`APPROVED`/`REJECTED`/`CANCELLED`), `origin` (`REQUEST`/`ADMIN_DIRECT`/`INITIAL`), `requested_by_id`, `decided_by_id`, fechas, `reason`, `decision_comment`, `cost_snapshot` (`Decimal(12,4)`, costo total del momento) y `batch_id` (lote de la decisión). |

Migración `20261106020300_price_changes`. Reglas en la base: `CHECK` de precios >= 0 y distintos; estado coherente con la decisión (PENDING sin decidir, el resto con quién y cuándo); `ADMIN_DIRECT` e `INITIAL` nacen `APPROVED` por el mismo usuario; solo el solicitante cancela; `REJECTED` exige comentario; índice único parcial **una `PENDING` por variante**; y un trigger que impide `DELETE` y cualquier `UPDATE` de un cambio resuelto (de una pendiente solo permite resolverla: estado, decisor, fecha, comentario y lote). `product_variants.sale_price` solo cambia dentro de la transacción que registra el cambio en `price_changes` y su auditoría. El valor de enum `ADMIN_DIRECT` no cambia, pero desde la regla de autorización compartida (2026-11-05) lo registra también el Responsable de inventario (quien tenga `prices:approve`); su etiqueta visible es «Cambio directo (con autorización)». Sin cambios de esquema ni migración.

### Inventario

| Tabla                        | Propósito                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inventory_movements`        | **Libro mayor inmutable**. Cantidad con signo, saldo antes/después, costo, referencia al documento, motivo, usuario, fecha. Tipos: `INITIAL_STOCK`, `STOCK_ENTRY`, `ADJUSTMENT`, `COUNT_ADJUSTMENT`, `LOSS`, `EXCHANGE_IN`, `EXCHANGE_OUT`, `SALE` (venta de mostrador, siempre negativo) (y `CUSTOMER_RETURN`, `EXCHANGE` reservados sin uso).                                                                                                |
| `inventory_balances`         | Saldo actual por variante (lectura rápida). Se actualiza en la misma transacción que el movimiento y la base exige que coincida con el libro (I-01).                                                                                                                                                                                                                                                                                           |
| `inventory_counts`           | Conteo físico (ADR-021): número `CNT-000001`, estado `DRAFT → IN_PROGRESS → RECOUNT → IN_REVIEW → APPROVED` / `CANCELLED`, `category_id` (alcance, incluye subcategorías), `operator_id` (único operador), fechas de cada paso, quién aprobó y motivo de cancelación. No se borra; terminado = inmutable (trigger).                                                                                                                            |
| `inventory_count_items`      | Una línea por variante del alcance: foto del sistema (`system_qty`, `snapshot_cursor`), primer conteo (`counted_qty`, `counted_cursor`), `needs_recount`, recuento (`recount_qty`, `recount_cursor`) y, al aprobar, el resultado congelado (`expected_qty`, `final_qty`, `reconciled_movements`, `difference`, saldos, `unit_cost`, `movement_id`). El cursor es el id del último movimiento de la variante al contar (conciliación, ADR-014). |
| `inventory_count_scans`      | Registro de cada lectura o cantidad fijada: ronda (1 o 2), variante **o** hallazgo, código, origen `SCAN`/`MANUAL`, `delta`, `quantity_after`, `movement_cursor`, usuario, hora y `undone_at`. Solo se agrega; lo único que cambia es `undone_at` (una vez); no se borra.                                                                                                                                                                      |
| `inventory_count_findings`   | Hallazgos: código leído que no existe (`NOT_FOUND`) o es de otra categoría (`OUT_OF_SCOPE`, con `variant_id`), ronda, cantidad, nota del operador y regularización (quién, cuándo, nota). Único por (conteo, ronda, código). No afectan el stock.                                                                                                                                                                                              |
| `adjustment_reasons`         | Catálogo de motivos de ajuste (P-20): `code`, `name`, `requires_notes` (el motivo «Otro» exige observación), `is_active`. Lo siembra el seed.                                                                                                                                                                                                                                                                                                  |
| `inventory_adjustments`      | Ajuste manual (ADR-017): número `AJ-000001`, estado `PENDING`, `APPROVED`, `REJECTED` o `CANCELLED`, motivo, observación, quién solicitó, quién resolvió y cuándo, comentario de resolución.                                                                                                                                                                                                                                                   |
| `inventory_adjustment_items` | Líneas: variante, `quantity_delta` con signo (distinto de 0), saldo visto al solicitar y, al aprobar, `balance_before`/`balance_after`, `unit_cost` y `movement_id` del movimiento `ADJUSTMENT`. Una variante por ajuste.                                                                                                                                                                                                                      |

### Auditoría

| Tabla        | Propósito                                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `audit_logs` | Acciones de negocio y seguridad: quién, qué (`entidad.acción`), sobre qué entidad, antes/después (JSONB), IP, user-agent, request id. |

### Idempotencia

| Tabla              | Propósito                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `idempotency_keys` | Claves `Idempotency-Key` de las operaciones críticas (migración `20261110010000_idempotency_keys`): `key` (UUID generado por el cliente, clave primaria; por eso no es UUID v7), `user_id`, `scope` (método y ruta), `request_hash` (SHA-256 de `{ params, body }`), `response` (JSONB con la respuesta `data` original; NULL solo dentro de la transacción que la reclama), `created_at`, `expires_at` (24 h por defecto). Se inserta con `INSERT … ON CONFLICT` como primer paso de la misma transacción que la operación; una clave vencida se sobrescribe. No es historial de negocio: el plugin `idempotency` purga las vencidas cada hora. Ver `docs/api/API.md` «Idempotencia». |

### Ventas y caja (plan 11 de fase-2-ventas; ADR-022, ADR-023 y ADR-024)

Migración `20261111000000_sales_and_cash`. Autorizado el 2026-11-10
([RESOLUCIONES-2026-11-10](../business/RESOLUCIONES-2026-11-10.md)). **Una venta confirmada no se
anula, no se borra y no se modifica (DEC-V07)**: `sales` no tiene columna de estado ni campos de
anulación, y una guarda estática (`apps/api/test/unit/no-sale-void-guard.test.ts`) falla si aparecen.

| Tabla                      | Propósito                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `payment_methods`          | Catálogo fijo sembrado por la migración y el seed (D-09): `CASH` («Efectivo», `is_cash`), `QR`, `BANK_TRANSFER` («Transferencia»). `UNIQUE (id, is_cash)` es el destino de la FK compuesta de los pagos. Sin CRUD (SD-G07).                                                                                                                                                                                                                                         |
| `cash_sessions`            | Sesión de la caja única: número `CAJ-000001` (secuencia con saltos), `status` `OPEN`/`CLOSED`, quién y cuándo abrió, fondo inicial; al cerrar: quién y cuándo, cobros en efectivo **congelados**, `cash_movements_net` (siempre 0, B6), esperado, contado, diferencia con signo y observación. `open_request_id`, `close_request_id` y `close_request_hash`: idempotencia.                                                                                          |
| `sales`                    | Venta confirmada e **inmutable**: número `VTA-000001` (secuencia con saltos, R-20), sesión de caja, vendedor y su nombre (snapshot), `sold_at` (lo fija la base con `clock_timestamp()`), `total`, `client_request_id` (UNIQUE, `Idempotency-Key`) y `request_hash`. Sin estado, descuentos, cliente, impuestos ni factura.                                                                                                                                         |
| `sale_items`               | Líneas inmutables: variante (una por venta), cantidad, precio unitario y total de línea, **costo al vender** (`unit_cost_snapshot`, nunca sale por la API de ventas), SKU, producto y etiqueta (snapshots) y `movement_id` (FK UNIQUE al movimiento `SALE` del libro).                                                                                                                                                                                              |
| `sale_payments`            | Pagos inmutables (uno por medio): medio y su `is_cash` copiado por FK compuesta, nombre del medio (snapshot), importe aplicado, efectivo recibido y vuelto (solo efectivo) y referencia (solo QR o transferencia).                                                                                                                                                                                                                                                  |
| `sale_receipt_prints`      | Append-only: cada solicitud de impresión del comprobante (`copy_number` 1 = original, ≥ 2 = «COPIA»), formato (`58mm`, `80mm`, `A5`, `A4`), quién y cuándo.                                                                                                                                                                                                                                                                                                         |
| `cash_session_corrections` | Append-only: corrección de un cierre (solo Administrador): `sequence` por sesión, `kind` (`COUNTED_CASH`, `OPENING_AMOUNT`, `NOTE`), valor anterior y nuevo, cifras vigentes resultantes, motivo, quién, cuándo e idempotencia. Sin columnas ni FK hacia ventas, pagos o medios (AE-2). La sesión original no cambia.                                                                                                                                               |
| `sale_incidents`           | Incidencia de venta, **solo trazabilidad** (D-10, X-1): número `INC-000001`, venta opcional, tipo, descripción, estado `OPEN`/`CLOSED`, quién reporta y quién resuelve (texto de lo resuelto fuera del sistema). Sin importes, cantidades, variantes, movimientos ni pagos: ningún módulo la consume para actuar.                                                                                                                                                   |
| `business_settings`        | **Registro único** (`id = 1`, excepción justificada a UUID v7, ADR-024): nombre comercial, dirección, teléfono, NIT opcional, `receipt_show_seller` (D-04), quién y cuándo lo editó. La migración inserta los valores provisionales (D-07); el seed no los sobrescribe.                                                                                                                                                                                             |
| `business_logo`            | **Registro único** (`id = 1`): logo del negocio re-codificado como WebP (`content_type`, `width`, `height`, `size_bytes`, `sha256`, `bytes`), quién y cuándo lo subió. CHECK: tipo `image/webp`, tamaño coherente con los bytes, huella hexadecimal.                                                                                                                                                                                                                |
| `sale_exchanges`           | **Cambio de pieza de una venta** (ADR-026), inmutable: número `CMB-000001`, venta, sesión de caja abierta, vendedor, origen de la pieza devuelta (`source_item_id` **o** `source_exchange_id`), piezas devuelta y entregada (variante y snapshots), `quantity`, `credit_unit_price` (lo que pagó el cliente), `delivered_unit_price`, `difference`, `note`, los dos movimientos del libro (`returned_movement_id`, `delivered_movement_id`, UNIQUE) e idempotencia. |
| `sale_exchange_payments`   | Cobro de la diferencia de un cambio (inmutable): mismo esquema que `sale_payments` (FK compuesta con `is_cash`, recibido y vuelto solo en efectivo, referencia solo en QR o transferencia).                                                                                                                                                                                                                                                                         |

Todas las FK nuevas son `ON DELETE RESTRICT`.

**Cambio de pieza, logo y leyenda** (migración `20261114000000_sale_exchanges_and_logo`, ADR-026).
`business_settings` gana `receipt_footer_note` (≤ 300; la migración la inicializa con la política de la
tienda: sin devoluciones, solo cambio de pieza). Garantías de `sale_exchanges`:

- CHECK: exactamente un origen; `quantity > 0`; variantes distintas; `credit_unit_price > 0`;
  **`delivered_unit_price >= credit_unit_price`** (nunca por una pieza más económica);
  `difference = quantity × (delivered − credit)`.
- Triggers `sale_exchanges_immutable` y `sale_exchange_payments_immutable`: `UPDATE`/`DELETE` fallan.
- `sale_exchanges_require_open_session`: un cambio solo nace en una caja `OPEN` (`FOR SHARE`).
- `sale_exchanges_integrity_check` (diferido al `COMMIT`): Σ pagos = diferencia; la pieza devuelta
  pertenece a la misma venta, es esa variante y se pagó a ese precio; unidades cambiadas ≤ unidades
  disponibles del origen; cada lado apunta a su movimiento del libro (`EXCHANGE_IN` con cantidad
  positiva y `EXCHANGE_OUT` con cantidad negativa, `reference_type = EXCHANGE`, `reference_id` = el cambio).
- `cash_sessions_guard` (reemplazado con `CREATE OR REPLACE`): al cerrar, `cash_sales_total` debe ser
  Σ efectivo de `sale_payments` + Σ efectivo de `sale_exchange_payments` de la sesión.

### Empaques entregados con la venta (ADR-027)

Migración `20261202000000_packaging` (pedido del cliente del 2026-12-02).

| Tabla                 | Propósito                                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packaging_items`     | Bolsa o caja que se regala con la venta (lista aparte del catálogo): `name` (único sin distinguir mayúsculas), `unit_cost` (costo fijo de referencia, lo cambia el Administrador), `stock`, `min_stock`, `is_active` (no se borra: se desactiva) y `sort_order`. La migración crea los cinco acordados con stock 0.                                        |
| `packaging_movements` | Libro de empaques **de solo inserción**: `item_id`, `item_name` (snapshot), `type` (`ENTRY`, `CORRECTION`, `SALE`, `SALE_ADDED`), `quantity` con signo, `balance_before`, `balance_after`, `unit_cost` (snapshot del costo de referencia), `sale_id` (solo en `SALE`/`SALE_ADDED`), `note` (motivo obligatorio en `CORRECTION`), `user_id` y `created_at`. |

Garantías: CHECK de stock, mínimo y costo ≥ 0; `balance_after = balance_before + quantity` y ambos ≥ 0; signo según el tipo (`ENTRY` > 0, `SALE`/`SALE_ADDED` < 0); venta obligatoria solo en `SALE`/`SALE_ADDED`; un solo `SALE` por (venta, empaque) (índice único parcial); trigger `packaging_movements_append_only`; triggers diferidos `packaging_items_match_ledger` y `packaging_movements_match_stock` (el stock de cada empaque es el último saldo de su libro y la cadena de saldos es continua). FK `ON DELETE RESTRICT`: un empaque con movimientos no se borra. La migración también crea los permisos `packaging:manage` y `sales-reports:read` y los asigna a los roles de sistema existentes (Administrador y Responsable), como haría el seed.

## Restricciones en la base de datos (defensa en profundidad)

Definidas en la migración inicial (SQL) y en las migraciones posteriores, además de las de Prisma:

- `CHECK` de no negatividad en precios, costos, stock mínimo y cantidades de ingresos/conteos.
- `CHECK (quantity >= 0)` en `inventory_balances` (`inventory_balances_quantity_check`, migración `20261106010000`): no existe stock negativo (P-08). Si un bug lo intentara, PostgreSQL revierte la transacción completa y la API responde un 500 genérico; además lo impide el servicio (`stock-ledger.ts`).
- `inventory_movements`: `quantity <> 0` y `balance_after = balance_before + quantity`. No hay CHECK de signo por tipo: que `EXCHANGE_IN` sea positivo y `EXCHANGE_OUT` negativo lo garantiza el servicio de inventario (migración `20261106030300` solo agrega esos dos valores a `movement_type`).
- Conteo físico (migración `20261106030200`): operador obligatorio en captura/recuento; resultado de cada línea coherente (`difference = final_qty − expected_qty`, `balance_after = balance_before + difference`, movimiento ⇔ diferencia ≠ 0); lecturas con `delta <> 0` y variante XOR hallazgo; triggers que impiden borrar conteos, modificar conteos/líneas terminados y alterar o borrar lecturas.
- `product_attribute_values`: exactamente un valor no nulo.
- `categories`: una categoría no puede ser su propio padre.
- **Trigger de inmutabilidad** en `price_changes` (migración `20261106020300`): un cambio de precio resuelto no se modifica ni se borra.
- `product_photos`: tipo en lista blanca, medidas positivas y **una sola portada por producto** (índice único parcial `product_photos_one_cover_per_product`); `product_photo_blobs` y `product_photo_thumbnails`: bytes no vacíos; miniaturas solo de 160, 320 o 640 px. El máximo de 5 fotos lo garantiza el servicio bajo `SELECT ... FOR UPDATE` del producto.
- **Triggers append-only** en `inventory_movements` y `audit_logs`: impiden `UPDATE`/`DELETE`.
  (En `audit_logs` solo se permite que `user_id` pase a NULL si se elimina el usuario.) No cubren
  `TRUNCATE`: en producción el rol de la aplicación no tiene ese permiso (D3, ver más abajo).
- **Saldo == libro (I-01)** y **un movimiento por documento, variante y tipo (I-02)**, migración
  `20261110000000_ledger_integrity`: triggers de restricción diferidos en `inventory_balances` e
  `inventory_movements` e índice único parcial `inventory_movements_reference_variant_type_key`. Ver
  «Garantías de integridad del libro».
- `inventory_adjustment_items`: `quantity_delta <> 0`; cantidad anterior, nueva y movimiento van juntas y
  `balance_after = balance_before + quantity_delta >= 0`.
- `inventory_adjustments`: `resolved_by/at` solo en `APPROVED`/`REJECTED`, `cancelled_at` solo en
  `CANCELLED`, y un rechazo exige comentario. **Triggers**: un ajuste no se borra y, una vez resuelto
  (`status <> 'PENDING'`), ni él ni sus líneas se modifican (ADR-017).

- **Ventas y caja** (migración `20261111000000_sales_and_cash`):
  - `inventory_movements_sale_sign_check`: un movimiento `SALE` siempre resta (`quantity < 0`). Es la
    parte de I-05 que ya no depende de decisiones abiertas.
  - `sales`, `sale_items`, `sale_payments` y `sale_receipt_prints`: triggers `*_immutable` /
    `*_append_only` (`prevent_append_only_change`) que rechazan **todo** `UPDATE` y `DELETE`.
  - `sales_require_open_session` (`BEFORE INSERT`): la sesión existe y está `OPEN` (la lee con
    `FOR SHARE`) y `sold_at >= opened_at`.
  - `sales_integrity_check`, `sale_items_integrity_check`, `sale_payments_integrity_check`: triggers de
    restricción **diferidos** que al `COMMIT` exigen ≥ 1 línea, ≥ 1 pago y Σ líneas = total = Σ pagos;
    también impiden agregar líneas o pagos a una venta ya confirmada.
  - `sale_items_movement_check` (diferido): la línea apunta a SU movimiento `SALE` (misma variante,
    cantidad negada, documento `SALE` de la misma venta y mismo costo unitario).
  - CHECK: `total > 0`, `line_total = quantity × unit_price`, importes > 0, vuelto solo en efectivo y
    `tendered = amount + change_given`, referencia solo fuera del efectivo, hash `^[0-9a-f]{64}$`.
    `sale_payments_cash_fields_check` se reemplazó en `20261111010000_sales_security_hardening` (B-3):
    en efectivo, recibido y vuelto son ambos no nulos; fuera del efectivo, ambos nulos.
  - `cash_sessions_single_open_idx`: índice único parcial `(status) WHERE status = 'OPEN'` → **una sola
    sesión abierta**. CHECK de estado coherente (cerrada ⇔ todos los datos de cierre), fondo y contado
    ≥ 0, `cash_movements_net = 0`, `expected_cash = opening_amount + cash_sales_total + cash_movements_net`,
    `difference = counted_cash − expected_cash` y observación de ≥ 3 caracteres si la diferencia ≠ 0.
  - `cash_sessions_guard`: una sesión se inserta abierta y sin datos de cierre; abierta solo cambia
    para cerrarse, sin tocar los datos de apertura y con `cash_sales_total` igual a la suma
    **recalculada** de los pagos en efectivo de sus ventas; cerrada no cambia nunca (sin reapertura);
    ninguna se borra.
  - `cash_session_corrections_validate` (`BEFORE INSERT`): sesión `CLOSED`, `previous_value` = valor
    vigente, `sequence` = última + 1 y cifras «después» recalculadas con los cobros congelados (AE-4).
    CHECK: `NOTE` ⇔ sin valores, valor nuevo ≥ 0 y distinto del anterior, motivo ≥ 10 caracteres.
  - `sale_incidents_guard`: sin `DELETE`; `UPDATE` solo `OPEN → CLOSED` cambiando únicamente estado,
    resolución, quién y cuándo; desde `20261111010000` también `INSERT`: nace `OPEN` y sin datos de
    cierre (B-7). Índice `sale_incidents_reported_at_idx` para el listado sin filtro de estado (B-6).
  - Límite técnico de importes de entrada (Bs 99 999 999,99, `MONEY_INPUT_MAX`) en la API: no es regla
    de negocio; evita desbordar `numeric(12,2)` al sumar fondo y cobros. Un desbordamiento residual
    (SQLSTATE 22003) responde 422, no 500.
  - `business_settings`: `CHECK (id = 1)` y nombre comercial no vacío.

Estas garantías están cubiertas por `apps/api/test/integration/database-integrity.test.ts` y, las de
ventas y caja, por `apps/api/test/integration/sales-immutability.test.ts`.

## Índices de rendimiento

Migración `20261106040000_performance_indexes` (auditoría de BD del 2026-11-06). **Solo índices:** no
agrega restricciones ni cambia el comportamiento. Cobertura en
`apps/api/test/integration/performance-indexes.test.ts`.

| Índice                                                                                                                                                                                                                  | Tabla / columnas                              | Consulta que sirve                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------- |
| `products_name_trgm_idx`, `product_variants_sku_trgm_idx`, `product_variants_barcode_trgm_idx`, `product_variants_label_trgm_idx`, `supplier_products_supplier_code_trgm_idx`, `stock_entries_document_number_trgm_idx` | GIN `gin_trgm_ops` (extensión `pg_trgm`)      | `ILIKE '%q%'` de listados y búsquedas (Prisma `contains` + `mode: insensitive`)        |
| `inventory_movements_created_at_id_idx`                                                                                                                                                                                 | `(created_at DESC, id DESC)`                  | Kardex global paginado (`ORDER BY created_at DESC, id DESC`)                           |
| `inventory_movements_variant_id_id_idx`                                                                                                                                                                                 | `(variant_id, id DESC)`                       | Historial y conciliación por variante (cursor = id); cursor de conciliación del conteo |
| `audit_logs_created_at_id_idx`                                                                                                                                                                                          | `(created_at DESC, id DESC)`                  | Listado global de auditoría. **Reemplaza** a `audit_logs_created_at_idx` (eliminado)   |
| `price_changes_created_at_id_idx`                                                                                                                                                                                       | `(created_at DESC, id DESC)`                  | Historial global de precios                                                            |
| `inventory_count_scans_count_variant_round_id_idx`                                                                                                                                                                      | `(inventory_count_id, variant_id, round, id)` | Deshacer: última lectura vigente de una variante en la ronda                           |

Notas:

- **Trigramas:** un índice GIN solo ayuda con términos de **3 o más caracteres** (con menos, PostgreSQL
  recorre la tabla). `CREATE EXTENSION pg_trgm` requiere privilegios: ver
  [DEPLOYMENT.md](../deployment/DEPLOYMENT.md#extensiones-de-postgresql-pg_trgm). Los índices btree
  `products_name_idx` y `supplier_products_supplier_code_idx` se conservan (orden e igualdad).
- **Prisma y la deriva:** `schema.prisma` declara los GIN con `type: Gin` + `ops: raw("gin_trgm_ops")` y
  los índices descendentes con `sort: Desc`, por lo que `prisma migrate diff` no muestra diferencias.
  Se descartó `INCLUDE (quantity)` (índice de cobertura para sumar cantidades sin leer la tabla)
  porque Prisma no lo expresa y `migrate diff` lo marca como deriva: el siguiente `migrate dev`
  intentaría recrear el índice sin la cláusula. Si la medición lo justifica, se evalúa en una
  migración nueva (por ejemplo un índice adicional `(variant_id, id DESC) INCLUDE (quantity)`),
  verificando antes con `prisma migrate diff` cómo lo trata Prisma.
- **Creación:** Prisma aplica cada migración en una transacción, así que no se usa
  `CREATE INDEX CONCURRENTLY`; cada índice bloquea las escrituras de su tabla mientras se construye
  (milisegundos con el volumen actual). Todos llevan `IF NOT EXISTS` por si una tabla creciera y hubiera
  que crearlos antes a mano con `CONCURRENTLY`.
- **Costo de escritura:** los GIN encarecen los `INSERT`/`UPDATE` del texto indexado (se acumulan en la
  `pending list` y se funden en `VACUUM`/autovacuum). Para el volumen de esta pyme es irrelevante.
- **No eliminado, pendiente de medir:** `inventory_balances_quantity_idx` (`quantity`) parece no usarse;
  eliminarlo solo tras comprobar `idx_scan = 0` en producción (ver abajo).

### Cómo medir cuando haya volumen real

```sql
-- Uso real de cada índice (idx_scan = 0 tras semanas de operación => candidato a eliminar).
SELECT relname, indexrelname, idx_scan, pg_size_pretty(pg_relation_size(indexrelid)) AS size
FROM pg_stat_user_indexes WHERE schemaname = 'public' ORDER BY idx_scan, relname;

-- Búsqueda de productos/inventario: se espera "Bitmap Index Scan on products_name_trgm_idx" (y los de
-- SKU/código/etiqueta) combinados con BitmapOr, en lugar de "Seq Scan on products".
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id FROM products p JOIN product_variants v ON v.product_id = p.id
WHERE p.name ILIKE '%anillo%' OR v.sku ILIKE '%anillo%' OR v.barcode ILIKE '%anillo%';

-- Kardex global: se espera "Index Scan using inventory_movements_created_at_id_idx ... Limit"
-- (sin Sort) para ORDER BY created_at DESC, id DESC LIMIT 20 OFFSET n.
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM inventory_movements ORDER BY created_at DESC, id DESC LIMIT 20 OFFSET 0;

-- Historial/conciliación por variante: se espera "Index Scan (Backward) using
-- inventory_movements_variant_id_id_idx"; con INCLUDE (quantity) pasaría a "Index Only Scan".
EXPLAIN (ANALYZE, BUFFERS)
SELECT COALESCE(SUM(quantity), 0) FROM inventory_movements WHERE variant_id = '<uuid>';

-- Auditoría global: "Index Scan using audit_logs_created_at_id_idx" sin Sort.
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT 20;
```

Con tablas pequeñas (< unos miles de filas) el planificador preferirá un `Seq Scan` aunque el índice
exista: es correcto. Comparar con `SET enable_seqscan = off` solo para diagnosticar. Observaciones que
**no** resuelve un índice: el `count(*)` sin filtro de `allMovements`/auditoría sigue recorriendo el
índice completo (usar total aproximado o `hasMore` si crece) y `OFFSET` grande se degrada linealmente
(pasar a paginación por cursor `id`).

### Garantías de integridad del libro (D3: I-01, I-02 y TRUNCATE)

El responsable eligió el conjunto recomendado en D3
([RESOLUCIONES-2026-11-09](../business/RESOLUCIONES-2026-11-09.md)) y autorizó su implementación el
2026-11-10. Las demás propuestas (I-03…I-06) **siguen sin aplicar** (tabla de abajo).

**Migración `20261110000000_ledger_integrity`:**

1. **Verificación previa (aborta, no corrige).** Antes de crear nada comprueba con los datos
   existentes: (a) que el saldo de cada variante (0 si no hay fila) sea el `balance_after` de su último
   movimiento (0 si no hay movimientos), incluidas las variantes con movimientos y sin fila de saldo;
   (b) que la cadena de cada variante sea continua (el primer `balance_before` es 0 y cada uno es el
   `balance_after` del anterior); y (c) que no haya movimientos repetidos para I-02. Si algo falla, la
   migración aborta con `RAISE EXCEPTION` y hasta 20 ejemplos; como corre en una transacción, no deja
   nada a medias. Se corrige con movimientos de ajuste trazables (nunca editando el libro) y se vuelve a
   ejecutar `prisma migrate deploy`. Consulta de reconciliación para investigar (debe devolver 0 filas):

   ```sql
   SELECT v.variant_id, COALESCE(b.quantity, 0) AS saldo, COALESCE(l.balance_after, 0) AS libro
   FROM (SELECT variant_id FROM inventory_balances UNION SELECT variant_id FROM inventory_movements) v
   LEFT JOIN inventory_balances b ON b.variant_id = v.variant_id
   LEFT JOIN LATERAL (SELECT m.balance_after FROM inventory_movements m
                      WHERE m.variant_id = v.variant_id ORDER BY m.id DESC LIMIT 1) l ON true
   WHERE COALESCE(b.quantity, 0) <> COALESCE(l.balance_after, 0);
   ```

2. **I-01 · el saldo coincide con el libro.** Dos _constraint triggers_ `DEFERRABLE INITIALLY DEFERRED`
   (se evalúan al `COMMIT`, cuando el movimiento y el saldo ya están escritos en la misma transacción):
   - `inventory_balances_match_ledger` (`AFTER INSERT OR UPDATE OR DELETE` en `inventory_balances`): el
     saldo resultante debe ser el `balance_after` del último movimiento de la variante. Borrar una fila
     solo es válido si el libro también da 0 (lo que hace `products.remove` con fichas sin historial).
   - `inventory_movements_match_balance` (`AFTER INSERT` en `inventory_movements`): el `balance_before`
     del movimiento debe ser el `balance_after` del movimiento anterior de la variante (o 0) y, al
     confirmar, el saldo debe coincidir con el libro. Atrapa el «movimiento sin tocar el saldo» y las
     cadenas rotas.

   Junto con el `CHECK balance_after = balance_before + quantity` existente, esto implica **saldo = Σ
   movimientos**. Ambas usan `inventory_assert_balance_matches_ledger(uuid)` y lanzan `RAISE EXCEPTION`
   con el código por defecto (P0001) y un mensaje que empieza por `I-01:`; se revierte la transacción
   completa (movimiento, saldo y auditoría) y la API responde un 500 genérico. Costo: unas pocas
   lecturas por índice (`inventory_movements_variant_id_id_idx` y la PK de saldos) por fila tocada, sin
   viajes de red. Es correcto bajo concurrencia porque todos los escritores serializan por el
   `FOR UPDATE` de la variante (`applyStockChanges`, `stock-locks.ts`).

   **Consecuencia para quien escriba en el libro:** un saldo ya no puede insertarse ni cambiarse sin su
   movimiento en la misma transacción. Las pruebas usan `setStock` (`apps/api/test/helpers/stock.ts`,
   que pasa por `applyStockChanges`) en lugar de crear saldos sueltos. `seed-demo.ts` ya escribía
   movimiento y saldo juntos.

3. **I-02 · un movimiento por (documento, variante, tipo).** Índice único parcial
   `inventory_movements_reference_variant_type_key` sobre
   `(reference_type, reference_id, variant_id, type) WHERE reference_id IS NOT NULL`. Incluye `type`
   (corrección del informe técnico 04 §4.6 a la versión de tres columnas): una futura anulación de
   venta podrá usar el mismo documento que la venta original. Ningún flujo actual repite (documento,
   variante): ingresos y ajustes tienen `UNIQUE (documento, variante)` en sus líneas, los conteos
   generan un movimiento por ítem, los cambios de pieza exigen variantes distintas y el stock inicial no
   lleva documento. Una violación llega como `P2002` (409 genérico). Prisma no expresa índices
   parciales: vive solo en SQL, como `product_photos_one_cover_per_product`.

**Quitar `TRUNCATE` al usuario de la aplicación en producción (sin trigger).** Los triggers
append-only son por fila y `TRUNCATE` no los dispara. Un trigger `BEFORE TRUNCATE` rompería
`resetDatabase` y el `globalSetup` de las pruebas, y una migración también correría en la base de
pruebas; por eso va aparte:

- `apps/api/prisma/privileges/revoke-app-truncate.sql` (un bloque `DO`, idempotente, sin tocar datos)
  revoca `TRUNCATE` al rol conectado (`current_user`) en todas las tablas de `public` de las que es
  dueño y en sus privilegios por defecto, de modo que las tablas de migraciones futuras nacen sin él.
  Debe ejecutarlo el **dueño** de las tablas (`REVOKE` solo quita lo que concedió quien lo ejecuta); si
  encuentra tablas de otro dueño, lo avisa con un `WARNING`.
- El `CMD` del `Dockerfile` lo ejecuta en cada arranque, tras `prisma migrate deploy` y con el mismo
  `DATABASE_URL` (`npx prisma db execute --file prisma/privileges/revoke-app-truncate.sql`). Hoy la
  aplicación migra y opera con un único rol dueño, que es justo el que pierde `TRUNCATE`.
- No se aplica en desarrollo, en las pruebas ni en `npm run qa` (no usan la imagen).
- **Instalación local (PC de la tienda, 2026-11-17):** `npm run local:up` crea el usuario
  `APP_DB_USER` (por defecto `joyeria_app`) sin superusuario, le traspasa la base y le quita `TRUNCATE`
  (`scripts/db-app-role.mjs`); la aplicación, las migraciones y la siembra se conectan con él, así que la
  protección sí tiene efecto. Detalle y límites en
  [DEPLOYMENT.md](../deployment/DEPLOYMENT.md#rol-de-la-base-de-datos-sin-truncate).

Pruebas: `apps/api/test/integration/database-integrity.test.ts` intenta violar cada garantía con
escrituras directas (saldo sin movimiento, movimiento sin saldo, cadena rota, borrado de un saldo con
stock, reversión de la auditoría de la misma transacción, documento repetido) y ejecuta el script de
privilegios con un rol no superusuario dueño de las tablas, dentro de una transacción que se revierte:
el `TRUNCATE` queda rechazado y los demás privilegios intactos. `db-app-role.test.ts` hace lo mismo
con el SQL de la instalación local: traspasa una base completa a un usuario temporal sin superusuario
(dos veces, idempotente), comprueba que ese usuario puede operar y migrar pero no vaciar tablas, que
los objetos de `pg_trgm` no se tocan y que el verificador SCRAM coincide con el que calcula
PostgreSQL. Las pruebas de concurrencia (`ledger-*.test.ts`) siguen pasando con los triggers activos.

### Garantías propuestas pendientes (NO implementadas, requieren aprobación)

| Id   | Garantía                                                        | Riesgo principal                                                                                                                                                                                                                                               |
| ---- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I-03 | Ingreso `CONFIRMED` e ítems inmutables (triggers)               | El flujo de confirmación actualiza ítems (`unit_extra_cost`, `total_cost`) en la misma transacción que cambia el estado: el trigger debe permitir esa transición.                                                                                              |
| I-04 | FK `movement_id` de ajustes/conteos hacia `inventory_movements` | `inventory_adjustment_items.movement_id` e `inventory_count_items.movement_id` ya son `BIGINT` (mismo tipo que `inventory_movements.id`): la FK es directa, con `ON DELETE RESTRICT` (compatible con el append-only). Validar antes que no haya ids huérfanos. |
| I-05 | CHECK de signo por tipo de movimiento                           | Confirmar antes el signo de `LOSS` (¿siempre negativo?) y `ADJUSTMENT`/`COUNT_ADJUSTMENT` (ambos signos). `NOT VALID` + `VALIDATE` para no bloquear. **Parcial:** el signo de `SALE` ya está (`inventory_movements_sale_sign_check`, ventas).                  |
| I-06 | `products.remove` debe contar `price_changes` e ítems de ajuste | Es de servicio (mensaje claro en vez de error de FK 500), no de esquema.                                                                                                                                                                                       |

Revocar además `DELETE`/`UPDATE` sobre `inventory_movements` y `audit_logs`, o separar un rol de
migración (dueño) de otro de ejecución solo con DML (X-02 del informe técnico 04), **no** forma parte
de D3 y sigue sin aprobar.

```sql
-- I-05 · Signo por tipo (tras confirmar LOSS y los tipos con ambos signos):
ALTER TABLE inventory_movements ADD CONSTRAINT inventory_movements_sign_check CHECK (
  (type IN ('INITIAL_STOCK', 'STOCK_ENTRY', 'CUSTOMER_RETURN', 'EXCHANGE_IN') AND quantity > 0)
  OR (type IN ('SALE', 'EXCHANGE_OUT') AND quantity < 0)
  OR type IN ('ADJUSTMENT', 'COUNT_ADJUSTMENT', 'LOSS', 'EXCHANGE')   -- LOSS: confirmar signo
) NOT VALID;
ALTER TABLE inventory_movements VALIDATE CONSTRAINT inventory_movements_sign_check;
```

La propuesta I-03 (inmutabilidad del ingreso confirmado) y I-04 (FK `movement_id`) se redactan al
aprobarse, porque dependen de las columnas exactas que actualiza cada flujo.

## Migraciones

```bash
npm run db:migrate          # desarrollo: crea y aplica una migración a partir del schema
npm run db:deploy           # producción/CI: aplica migraciones pendientes (no destructivo)
npm run db:seed             # datos estructurales (idempotente)
npm run db:studio           # explorador visual
```

Reglas:

1. **Nunca editar una migración ya aplicada** en otro entorno. Crear una nueva.
2. Para SQL que Prisma no expresa (CHECK, triggers, índices parciales):
   `npx prisma migrate dev --create-only --name <nombre>` → editar el SQL → `npm run db:migrate`.
3. Cambios destructivos (borrar/renombrar columnas con datos) en dos pasos: agregar → migrar datos →
   eliminar en una versión posterior.
4. Revisar el SQL generado antes de commitear.

## Seed

`apps/api/prisma/seed.ts` carga solo **estructura**: permisos, roles preliminares, administrador
inicial (desde `SEED_ADMIN_*`) y las 12 definiciones de atributos citadas en el requerimiento, sin
valores. **No** carga productos, categorías ni proveedores: los define el cliente. También siembra,
de forma idempotente, el catálogo de motivos de ajuste (Robo, Pérdida, Muestra, Rotura, Error de
registro, Otro) y los tipos de costo de importación (Transporte, Embolsado, Aduanización, Comisiones,
Otro); solo agrega los que faltan y no pisa cambios hechos después. Para ventas y caja siembra los
tres medios de pago (`CASH`, `QR`, `BANK_TRANSFER`; restablece nombre y marca de sistema sin pisar
`is_active`) y crea la fila única de `business_settings` **solo si falta** (nunca sobrescribe lo que
editó el Administrador). La migración `20261111000000_sales_and_cash` siembra lo mismo.

Cuando se agregan o reasignan permisos (p. ej. `prices:propose`/`prices:approve`,
`inventory:adjust-approve` o `inventory:initial-stock`) hay que **volver a ejecutar el seed** en las
bases existentes. Desde la regla de autorización compartida (2026-11-05) el Responsable de inventario
también tiene `inventory:adjust-approve`, `prices:approve` e `inventory:initial-stock`; en bases ya
sembradas se le asignan al volver a ejecutar el seed o desde la pantalla «Roles».

Seed y pantalla «Roles» (P-46): el seed solo actualiza los tres roles de sistema (`ADMIN`,
`INVENTORY_MANAGER`, `SELLER`): restablece nombre, descripción e `is_system` y **agrega** los permisos
base que falten, sin quitar ninguno. Los roles creados por pantalla llevan código `CUSTOM_*` y el seed
no los toca. En los roles de sistema la pantalla no cambia nombre ni descripción ni quita permisos base,
de modo que volver a ejecutar el seed no deshace nada hecho por pantalla. Un rol solo se elimina
físicamente si no tiene usuarios (`user_roles`, `ON DELETE RESTRICT`); su rastro queda en `audit_logs`.
Sin cambios en el modelo.
