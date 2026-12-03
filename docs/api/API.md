# API REST

Base: `/api/v1` · JSON · Autenticación por cookie de sesión (httpOnly, SameSite=Strict).

## Convenciones

- Recursos en plural y kebab-case: `/stock-entries`, `/inventory/counts`.
- `GET` lista/detalle · `POST` crear · `PATCH` modificar parcialmente · acciones de estado como
  sub-recurso: `POST /stock-entries/:id/confirm`, `POST /inventory/counts/:id/approve`.
- **Sin `DELETE` para entidades con historial**: se desactivan (`PATCH { isActive: false }`). La única
  eliminación física es la de fichas de producto sin movimientos (`DELETE /products/:id`, solo
  Administrador) y la de fotos.
- Paginación: `?page=1&pageSize=25` (máx. 100) → `meta: { page, pageSize, total }`.
- Fechas ISO 8601 en UTC. Montos como string decimal (`"125.50"`) para no perder precisión; el
  precio de venta (`salePrice`) siempre con 2 decimales (`"150.50"`, `"0.00"`), también en el catálogo.
- Las respuestas bajo `/api/*` llevan `Cache-Control: no-store`, salvo las imágenes (portada y fotos),
  que definen su propia caché con `ETag`.
- Límites: 300 peticiones por minuto por IP; login y cambio de clave 10 por 15 minutos; `/health` 60
  por minuto; imágenes 3000 por minuto por usuario. Al superarlos: `429 RATE_LIMITED`.
- Cada respuesta incluye la cabecera `x-request-id` (también presente en los errores) para
  rastrear en los logs.
- Versionado: cambios incompatibles → `/api/v2`, conviviendo un tiempo con v1.

## Formato de respuesta

Éxito:

```json
{ "data": { "...": "..." }, "meta": { "page": 1, "pageSize": 25, "total": 130 } }
```

Error:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Los datos enviados no son válidos",
    "details": [{ "field": "body.email", "message": "Correo inválido" }],
    "requestId": "2f0c..."
  }
}
```

| HTTP | `code`                      | Cuándo                                                                                                            |
| ---- | --------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 400  | `VALIDATION_ERROR`          | Datos de entrada inválidos (Zod) o JSON mal formado                                                               |
| 401  | `UNAUTHENTICATED`           | Sin sesión, sesión expirada/revocada, credenciales inválidas                                                      |
| 403  | `FORBIDDEN`                 | Sesión válida sin el permiso requerido; origen no permitido                                                       |
| 403  | `PASSWORD_CHANGE_REQUIRED`  | Clave temporal asignada por el Administrador: solo se puede cambiarla (`/auth/change-password`) o cerrar sesión   |
| 404  | `NOT_FOUND`                 | Recurso o ruta inexistente                                                                                        |
| 409  | `CONFLICT`                  | Duplicado (SKU, código de barras, NIT...)                                                                         |
| 409  | `IDEMPOTENCY_KEY_REUSED`    | La `Idempotency-Key` ya se usó con otro cuerpo, otra ruta u otro usuario; no se ejecutó nada (ver «Idempotencia») |
| 400  | `IDEMPOTENCY_KEY_REQUIRED`  | La operación exige `Idempotency-Key` y no llegó (ventas, caja e incidencias; ver «Ventas y caja»)                 |
| 422  | `BUSINESS_RULE_VIOLATION`   | Regla de negocio (p. ej. confirmar un ingreso ya confirmado)                                                      |
| 422  | `STOCK_BLOCKS_DEACTIVATION` | No se desactiva un producto o variante con stock > 0 (P-22); `details.variants` lista SKU y cantidad              |
| 413  | `PAYLOAD_TOO_LARGE`         | Archivo subido de más de 5 MB (fotos) o demasiadas partes en la petición multipart                                |
| 429  | `RATE_LIMITED`              | Demasiadas solicitudes                                                                                            |
| 4xx  | Códigos de ventas y caja    | `CASH_SESSION_REQUIRED`, `PRICE_CHANGED`, `PAYMENT_MISMATCH`… ver [Ventas y caja](#ventas-y-caja-fase-2)          |
| 503  | `SERVICE_UNAVAILABLE`       | Conflicto transitorio de la base (deadlock, tiempo agotado): cabecera `Retry-After`; reintentar en unos segundos  |
| 500  | `INTERNAL_ERROR`            | Error técnico. Nunca incluye detalles internos; ver logs con el `requestId`                                       |

## Idempotencia (`Idempotency-Key`)

Autorizada por el responsable el 2026-11-10 (etapa E0, «validar idempotencia»). Evita que un doble
clic, un reintento tras un corte de red o un `503` repitan una operación crítica.

**Contrato HTTP**

- El cliente envía `Idempotency-Key: <UUID>` (cualquier versión; no distingue mayúsculas). Una clave
  por **intento de operación del usuario**, reutilizada en todos sus reintentos.
- Clave nueva: la operación se ejecuta y su respuesta se guarda en `idempotency_keys` **en la misma
  transacción** (usuario + método y ruta + SHA-256 del JSON canónico de `{ params, body }` + respuesta).
- Misma clave, mismo usuario, misma ruta y mismo cuerpo: se devuelve **la respuesta original** (mismo
  código HTTP y mismo `data`) con la cabecera `Idempotent-Replay: true`. No se repite ningún efecto: ni
  movimientos, ni saldos, ni auditoría.
- Misma clave con otro cuerpo, otros parámetros de ruta, otra ruta u otro usuario: `409
IDEMPOTENCY_KEY_REUSED`; no se ejecuta nada ni se devuelve la respuesta guardada.
- Dos peticiones simultáneas con la misma clave: solo una ejecuta; la otra espera a que termine (en el
  `INSERT … ON CONFLICT` de la clave, primer paso de la transacción) y recibe la respuesta repetida.
- Si la operación falla (4xx/5xx), la transacción revierte también la clave: un reintento con la misma
  clave vuelve a ejecutar. Solo se guardan respuestas exitosas.
- Clave con formato inválido: `400 VALIDATION_ERROR` (`headers.idempotency-key`). 401/403 se evalúan
  antes y la clave no se reclama sin permiso.
- **Sin clave** las rutas funcionan como antes (compatibilidad con clientes y pruebas existentes): las
  confirmaciones siguen protegidas por estado (`422` al repetir) y un cambio de pieza sin clave crea un
  documento nuevo en cada `POST`.
- **Vigencia:** 24 horas por defecto (`DEFAULT_IDEMPOTENCY_TTL_HOURS`). Una clave vencida puede
  reutilizarse (se trata como nueva) y el plugin `idempotency` elimina cada hora las vencidas. Los
  documentos de diseño no fijan una política; esta es la simple adoptada, ajustable por operación con
  `ttlHours`.

**Rutas que la EXIGEN** (sin clave: `400 IDEMPOTENCY_KEY_REQUIRED`): `POST /sales`, `POST /sale-incidents`, `POST /cash/sessions`,
`POST /cash/sessions/:id/close` y `POST /cash/sessions/:id/corrections` (ver
[Ventas y caja](#ventas-y-caja-fase-2)). En ellas la primera ejecución responde `201` (el cierre, `200`)
y una repetición responde **`200`** con `Idempotent-Replay: true` (plan 11 §4.4–4.6). Además de
`idempotency_keys`, la clave queda en una columna única de la tabla de dominio, de modo que la
repetición funciona aunque la clave genérica haya vencido.

**Rutas que la aceptan como opcional:** `POST /stock-entries/:id/confirm`,
`POST /inventory/:variantId/initial`, `POST /inventory/adjustments/:id/approve`,
`POST /inventory/exchanges`, `POST /inventory/counts/:id/close`, `POST /inventory/counts/:id/approve` y
`POST /sales/:id/receipt/print-events` (la web la envía siempre).

Desde el 2026-11-13 (autorizado por el responsable) también aceptan la clave como opcional las tres
**creaciones** que podían duplicar un registro ante un reintento: `POST /inventory/adjustments`
(solicitud de ajuste), `POST /stock-entries` (borrador de ingreso) y `POST /inventory/counts/:id/scan`
(lectura de un conteo físico). La web la envía siempre en ellas. En las dos primeras la primera
ejecución responde `201` y la repetición `200` con `Idempotent-Replay: true` y el mismo `data` (un solo
documento, un solo número, una sola fila de auditoría); en el escaneo ambas responden `200`.

- **Escaneo:** cada lectura física del lector es una operación distinta y lleva su propia clave; dos
  piezas iguales son dos lecturas con dos claves y suman dos piezas. Repetir ESA lectura con la misma
  clave (respuesta perdida, doble envío) devuelve el resultado guardado sin sumar otra pieza ni crear otro
  hallazgo. La misma clave con otro código o en otro conteo es `409 IDEMPOTENCY_KEY_REUSED`. El resultado
  guardado es la vista a ciegas de la ronda en que se hizo la lectura (sin stock del sistema ni
  diferencias), y repetirlo después de pasar al segundo recuento no toca la ronda 2: cada lectura del
  recuento necesita su propia clave. El cliente web reutiliza la clave solo al repetir la lectura que
  falló (`useRetryKeys`), no entre lecturas simultáneas.
- Sin la cabecera nada cambia (compatibilidad): cada `POST` crea un documento o suma una pieza.
- Siguen sin cobertura, por no estar autorizadas: `POST /inventory/counts/:id/undo` (cada repetición
  deshace otra lectura), `POST /stock-entries/:id/items/quick`, las solicitudes de precio y los
  cambios de pieza sin clave. `POST /inventory/counts` queda protegido por la regla de no solapamiento
  (un duplicado responde `409`).

**Uso desde un servicio (p. ej. el futuro módulo de Ventas)**

```ts
// Ruta: declarar la cabecera (esquema «loose»: no borra cookie ni user-agent).
schema: { headers: idempotencyHeadersSchema, body: createSaleSchema, response: { 201: detail } },

// Servicio: la clave se reclama como PRIMER paso de la transacción (antes de cualquier bloqueo).
async create(input: CreateSaleInput, request: FastifyRequest) {
  const idempotency = {
    context: idempotencyOf(request, { required: true }), // sin cabecera: 400
    responseSchema: saleDetailSchema, // valida la respuesta guardada al repetirla
  };
  return idempotentTransaction(this.prisma, idempotency, async (tx) => {
    // ...lockVariants, applyStockChanges, recordAudit(tx, ...)...
    return this.detail(tx, saleId); // esto es lo que se guarda y se repite
  });
}
```

- `idempotencyOf(request, { required?, ttlHours? })` (`src/plugins/idempotency.ts`): arma el contexto
  (clave, usuario, ruta, hash) o devuelve `null` si no hay cabecera.
- `idempotentTransaction(prisma, { context, responseSchema, transaction? }, fn)` y
  `runIdempotent(tx, contexto, esquema, fn)` (`src/lib/idempotency.ts`): con una transacción ya
  abierta, `runIdempotent` debe llamarse antes de cualquier bloqueo o escritura. La respuesta repetida
  se valida con el esquema, así que el llamador recibe el mismo tipo.
- La respuesta guardada debe ser JSON puro (montos como string, fechas ISO), que es lo que ya devuelven
  los servicios.
- Cubre el **mismo envío repetido**; no impide que una persona registre dos veces la misma operación
  con dos intentos distintos (RV-04.7).

**Uso desde el cliente web**

```ts
const attempt = useAttemptKeys(); // apps/web/src/lib/idempotency.ts
return useMutation({
  mutationFn: (input) => api.post(path, input, { idempotencyKey: attempt.keyFor(input) }),
  onSettled: (_data, error) => attempt.settle(error), // éxito o 409 REUSED: la próxima, clave nueva
});
```

`keyFor` devuelve la misma clave mientras los datos no cambien (reintentos) y una nueva si cambian.
`newIdempotencyKey()` usa `crypto.randomUUID` o, fuera de un contexto seguro (HTTP en la red local),
`crypto.getRandomValues`. Para Ventas, la clave del cobro debería además persistirse en
`sessionStorage` hasta la respuesta definitiva (RV-04.1); eso corresponde al módulo de Ventas.

## Endpoints implementados

Los endpoints del conteo físico (`/inventory/counts`) están en su propia sección más abajo.

Usuarios: solo un Administrador puede crear un usuario con el rol `ADMIN`, asignar o quitar ese rol
(`PUT /users/:id/roles`) o modificar a otro Administrador; un rol personalizado con `users:manage` +
`roles:manage` recibe `403` con un mensaje claro. Además, **nadie concede lo que no tiene** (P-46): al
crear un usuario o reasignarle roles, los roles NUEVOS no pueden tener permisos que no tenga quien los
asigna (`403`).

Roles (P-46, pantalla «Roles»): `GET /roles`, `GET /roles/permissions`, `POST /roles`,
`PATCH /roles/:id` y `DELETE /roles/:id`; ver [Roles y permisos](#roles-y-permisos-p-46).

| Método | Ruta                                      | Auth                                                                                                                                                                          | Descripción                                                                                                                                                                                                                                                                                       |
| ------ | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/health`                                 | —                                                                                                                                                                             | Estado del servicio y de la BD (`200` ok / `503` degradado). Límite propio: 60 peticiones por minuto por IP (`429`)                                                                                                                                                                               |
| POST   | `/auth/login`                             | —                                                                                                                                                                             | `{ email, password }` → `200 { data: { mustChangePassword } }` + cookie (sesión fija de 8 h). Límite: 10 intentos / 15 min por IP                                                                                                                                                                 |
| POST   | `/auth/change-password`                   | sesión                                                                                                                                                                        | Valida contraseña actual; revoca todas las sesiones y exige nuevo login                                                                                                                                                                                                                           |
| POST   | `/auth/logout`                            | sesión                                                                                                                                                                        | Revoca la sesión → `204`                                                                                                                                                                                                                                                                          |
| GET    | `/auth/me`                                | sesión                                                                                                                                                                        | Usuario actual con roles, permisos y `mustChangePassword`                                                                                                                                                                                                                                         |
| GET    | `/approvals/pending`                      | uno de `inventory:adjust-approve`, `prices:approve`, `inventory-counts:approve`                                                                                               | Bandeja «Pendientes de aprobación» (Q-14): `{ data: { adjustments, prices, counts, total } }`. Cada total es `null` si la persona no tiene el permiso para resolver ese tipo; `403` si no tiene ninguno. Ver [Pendientes de aprobación](#pendientes-de-aprobación-q-14)                           |
| GET    | `/suppliers`                              | `suppliers:read`                                                                                                                                                              | Lista paginada; filtros `q` (nombre, NIT, país o contacto), `status`, `type` y página                                                                                                                                                                                                             |
| GET    | `/suppliers/:id`                          | `suppliers:read`                                                                                                                                                              | Detalle de un proveedor; 404 si no existe                                                                                                                                                                                                                                                         |
| POST   | `/suppliers`                              | `suppliers:manage`                                                                                                                                                            | Crea un proveedor (solo `name` obligatorio; `type`=NATIONAL y `defaultCurrency`=BOB por defecto); auditoría; 201                                                                                                                                                                                  |
| PATCH  | `/suppliers/:id`                          | `suppliers:manage`                                                                                                                                                            | Edita campos o `isActive`; auditoría con antes/después                                                                                                                                                                                                                                            |
| GET    | `/users`                                  | `users:read`                                                                                                                                                                  | Lista paginada; filtros por nombre/correo y estado                                                                                                                                                                                                                                                |
| GET    | `/users/:id`                              | `users:read`                                                                                                                                                                  | Consulta usuario y roles; no expone contraseña ni sesiones                                                                                                                                                                                                                                        |
| POST   | `/users`                                  | `users:manage` + `roles:manage`                                                                                                                                               | Crea usuario con roles y contraseña inicial; audita sin exponer hash                                                                                                                                                                                                                              |
| GET    | `/users/roles`                            | `users:read` + `roles:manage`                                                                                                                                                 | Roles disponibles para asignación múltiple                                                                                                                                                                                                                                                        |
| PATCH  | `/users/:id`                              | `users:manage`                                                                                                                                                                | Edita nombre/estado; revoca sesiones al desactivar; audita el cambio                                                                                                                                                                                                                              |
| PUT    | `/users/:id/roles`                        | `users:manage` + `roles:manage`                                                                                                                                               | Reemplaza la asignación de roles; protege al último administrador                                                                                                                                                                                                                                 |
| POST   | `/users/:id/reset-password`               | `users:manage`                                                                                                                                                                | `{ temporaryPassword }` (≥ 10): marca cambio obligatorio, revoca sesiones, audita sin la clave; no sobre uno mismo                                                                                                                                                                                |
| GET    | `/categories`                             | `catalog:read`                                                                                                                                                                | Lista categorías y subcategorías                                                                                                                                                                                                                                                                  |
| GET    | `/categories/:id`                         | `catalog:read`                                                                                                                                                                | Consulta una categoría                                                                                                                                                                                                                                                                            |
| POST   | `/categories`                             | `catalog:manage`                                                                                                                                                              | Crea categoría principal o subcategoría; máximo dos niveles                                                                                                                                                                                                                                       |
| PATCH  | `/categories/:id`                         | `catalog:manage`                                                                                                                                                              | Edita nombre, descripción, orden o `isActive` (no se desactiva con subcategorías activas; no hay tercer nivel → 422)                                                                                                                                                                              |
| PUT    | `/categories/:id/attributes`              | `catalog:manage`                                                                                                                                                              | Reemplaza los atributos asignados a la categoría `{ attributes: [{ attributeId, isRequired, isVariantAxisDefault }] }`; la lista de categorías los incluye                                                                                                                                        |
| GET    | `/attributes?includeInactive=`            | `catalog:read`                                                                                                                                                                | Definiciones y valores; `suggestedUse` (`VARIANT_AXIS`/`DESCRIPTIVE`) e `isSystem`                                                                                                                                                                                                                |
| POST   | `/attributes`                             | `catalog:manage`                                                                                                                                                              | Crea una definición `{ name, dataType, unit?, suggestedUse?, code? }` (el código se deriva del nombre); 409 si ya existe                                                                                                                                                                          |
| PATCH  | `/attributes/:id`                         | `catalog:manage`                                                                                                                                                              | Nombre, unidad, `suggestedUse`, `isActive`; las del sistema no se desactivan y las usadas tampoco (422)                                                                                                                                                                                           |
| POST   | `/attributes/:id/options`                 | `catalog:manage`                                                                                                                                                              | Agrega valor a atributo de tipo lista (código corto opcional)                                                                                                                                                                                                                                     |
| PATCH  | `/attributes/:id/options/:optionId`       | `catalog:manage`                                                                                                                                                              | Edita valor/código/orden o activa/desactiva; renombrar recalcula la etiqueta de las variantes que lo usan                                                                                                                                                                                         |
| GET    | `/products`                               | `catalog:read`                                                                                                                                                                | Lista y busca por nombre, SKU, código de barras o código del proveedor; filtros `categoryId`, `incomplete` y `withoutPrice` (ignoran inactivos); trae `photos` (solo metadatos)                                                                                                                   |
| GET    | `/products/health`                        | `catalog:read`                                                                                                                                                                | Contadores para el Inicio, sin costos: `{ activeProducts, incompleteProducts, productsWithoutPrice }`                                                                                                                                                                                             |
| GET    | `/products/:id`                           | `catalog:read`                                                                                                                                                                | Consulta producto, variantes y `photos`. `isIncomplete` es verdadero si `profileIncomplete` (marca manual) o si no tiene descripción ni características                                                                                                                                           |
| GET    | `/products/lookup?code=`                  | `catalog:read`                                                                                                                                                                | Devuelve el producto de un SKU, código de barras o código del proveedor                                                                                                                                                                                                                           |
| GET    | `/catalog/variants/lookup?code=`          | `catalog:read`                                                                                                                                                                | Búsqueda unificada (lector = teclado): devuelve la variante (`matchedBy`: `SKU`/`BARCODE`/`SUPPLIER_CODE`) o 404; 409 si un código de proveedor corresponde a varias piezas                                                                                                                       |
| POST   | `/products`                               | `catalog:manage`                                                                                                                                                              | Crea ficha y variante base con SKU correlativo; admite `attributes` (características), `axes` (ejes con valores de la variante base) y `supplierId`. Responde `meta.warnings` (p. ej. código del proveedor repetido: no se guarda, Q-10). Con `salePrice` exige además `prices:approve`           |
| DELETE | `/products/:id`                           | `catalog:delete` (solo Admin)                                                                                                                                                 | Eliminación física (B11) solo sin movimientos, saldo ≠ 0, ítems de ingresos ni conteos; si no → 422 con el motivo; audita `product.deleted`                                                                                                                                                       |
| PATCH  | `/products/:id`                           | `catalog:manage`                                                                                                                                                              | Edita nombre, modelo, descripción, `attributes` (reemplaza el conjunto), `status` (`ACTIVE`/`INACTIVE`) o `profileIncomplete: false` (marca la ficha como completa); desactivar con stock > 0 → 422 `STOCK_BLOCKS_DEACTIVATION`; rechaza `salePrice` (400)                                        |
| PATCH  | `/products/variants/:id`                  | `catalog:manage`                                                                                                                                                              | `{ minStock }` (B10; 0 = sin alerta); audita antes/después                                                                                                                                                                                                                                        |
| PATCH  | `/products/variants/:id/status`           | `catalog:manage`                                                                                                                                                              | `{ status }`; desactivar una variante con stock > 0 → 422 `STOCK_BLOCKS_DEACTIVATION`                                                                                                                                                                                                             |
| PATCH  | `/products/variants/:id/barcode`          | `catalog:manage`                                                                                                                                                              | Registra el código del proveedor. Repetido: 409 sin `supplierId`; con proveedor se conserva en `supplier_products` y responde `meta.warnings`                                                                                                                                                     |
| POST   | `/products/variants/:id/barcode/generate` | `catalog:manage`                                                                                                                                                              | Genera código propio tras guardar producto activo                                                                                                                                                                                                                                                 |
| POST   | `/products/:id/axes`                      | `catalog:manage`                                                                                                                                                              | Define los ejes y valores de la variante base, también si ya tiene stock o historial (conserva SKU, saldo y movimientos; la auditoría guarda la etiqueta anterior). Solo mientras el producto tenga una variante                                                                                  |
| POST   | `/products/:id/variants`                  | `catalog:manage`                                                                                                                                                              | Agrega combinación única con SKU correlativo (código repetido → aviso en `meta.warnings`); `salePrice` exige `prices:approve`                                                                                                                                                                     |
| GET    | `/products/:id/photos`                    | `catalog:read`                                                                                                                                                                | Fotos del producto (solo metadatos: `id`, `url`, medidas, `position`, `isCover`), en orden de galería. **Nunca bytes**                                                                                                                                                                            |
| GET    | `/products/:id/photos/:photoId`           | cualquiera de: `catalog:read`, `inventory:read`, `stock-entries:read`, `inventory-counts:read`, `inventory:adjust`, `inventory:exchange`, `prices:propose` o `prices:approve` | Bytes de la imagen (WebP); `?w=160                                                                                                                                                                                                                                                                | 320 | 640`da una miniatura (otro valor → 400).`ETag`, `304`con`If-None-Match`, `Cache-Control: private, immutable`, `Content-Type`de lista blanca,`nosniff`. El Vendedor puede verla |
| GET    | `/products/variants/covers?ids=a,b,…`     | cualquiera de: `catalog:read`, `inventory:read`, `stock-entries:read`, `inventory-counts:read`, `inventory:adjust`, `inventory:exchange`, `prices:propose` o `prices:approve` | Portadas de varias piezas en una petición: `[{ variantId, photo }]` en el orden pedido; `photo` = metadatos o `null`. Hasta 100 ids (si no, 400). Nunca bytes. Ver «Miniaturas y caché»                                                                                                           |
| GET    | `/products/variants/:variantId/cover`     | cualquiera de: `catalog:read`, `inventory:read`, `stock-entries:read`, `inventory-counts:read`, `inventory:adjust`, `inventory:exchange`, `prices:propose` o `prices:approve` | Portada de la pieza a partir de su variante (la usan todas las pantallas que muestran piezas). `ETag`/`304`, `Cache-Control: private, no-cache` (la portada puede cambiar). Sin fotos o variante desconocida: imagen SVG «Sin foto» (200), nunca 404                                              |
| POST   | `/products/:id/photos`                    | `catalog:manage`                                                                                                                                                              | Sube **una** foto: `multipart/form-data`, campo `file`, JPG/PNG/WebP validado por contenido (≤ 5 MB → 413; otro formato o archivo dañado → 400; 6.ª foto → 422). Se re-codifica a WebP ≤ 1200 px sin metadatos. La primera foto queda como portada. 201 con la foto. Audita `product.photo_added` |
| PUT    | `/products/:id/photos/order`              | `catalog:manage`                                                                                                                                                              | `{ photoIds }` con exactamente las fotos del producto en el nuevo orden; responde la lista. Audita `product.photos_reordered`                                                                                                                                                                     |
| PUT    | `/products/:id/photos/:photoId/cover`     | `catalog:manage`                                                                                                                                                              | Marca la portada (una sola por producto); responde la lista. Audita `product.photo_cover_changed`                                                                                                                                                                                                 |
| DELETE | `/products/:id/photos/:photoId`           | `catalog:manage`                                                                                                                                                              | Elimina la foto y sus bytes; si era la portada, la primera restante lo pasa a ser; compacta posiciones. Audita `product.photo_removed`                                                                                                                                                            |
| GET    | `/products/variants/:id/cost-history`     | `costs:read`                                                                                                                                                                  | Historial de costos de la variante (compras confirmadas); paginado con `page` y `pageSize`                                                                                                                                                                                                        |
| GET    | `/inventory`                              | `inventory:read`                                                                                                                                                              | Saldos por variante, búsqueda y filtros `level` e `initialOnly`                                                                                                                                                                                                                                   |
| GET    | `/inventory/movements`                    | `inventory:read`                                                                                                                                                              | Historial global paginado con producto, variante y SKU, del más reciente al más antiguo (orden por `id`); filtros opcionales `from`/`to` (día de La Paz, inclusivos), `type`, `variantId` y `productId`. `notes` solo con `inventory:adjust`, `stock-entries:read` o `audit:read`; si no, `null`  |
| GET    | `/inventory/export.csv`                   | `inventory:read` (+ `costs:read` para las columnas de costo)                                                                                                                  | **Reporte CSV de saldos** (P-44, D1): descarga `inventario-AAAA-MM-DD.csv`. Filtros `q` y `level` (los de la pantalla de saldos). Ver [Exportaciones CSV](#exportaciones-csv-reportes-mínimos-p-44)                                                                                               |
| GET    | `/inventory/movements/export.csv`         | `inventory:read`                                                                                                                                                              | **Reporte CSV de movimientos** (P-44, D1): descarga `movimientos-AAAA-MM-DD.csv` con los filtros `from`, `to`, `type`, `variantId` y `productId` (los mismos que acepta `/inventory/movements`)                                                                                                   |
| GET    | `/inventory/:variantId/movements`         | `inventory:read`                                                                                                                                                              | Kardex paginado de movimientos (más reciente primero, orden por `id`). `notes` solo con `inventory:adjust`, `stock-entries:read` o `audit:read`; si no, `null`                                                                                                                                    |
| POST   | `/inventory/:variantId/initial`           | `inventory:initial-stock` (Admin, Responsable)                                                                                                                                | Entrada inicial única; actualiza saldo y audita en transacción. Permiso propio porque cambia el stock **sin aprobación previa**: `inventory:adjust` (solicitar ajustes) ya no la habilita (P-40)                                                                                                  |
| GET    | `/inventory/adjustments`                  | `inventory:adjust`                                                                                                                                                            | Lista paginada; filtros `status`, `variantId`, `from`, `to` (valores con `costs:read`)                                                                                                                                                                                                            |
| GET    | `/inventory/adjustments/reasons`          | `inventory:adjust`                                                                                                                                                            | Catálogo de motivos activos (`requiresNotes` indica si exigen observación)                                                                                                                                                                                                                        |
| GET    | `/inventory/adjustments/pending-count`    | `inventory:adjust-approve`                                                                                                                                                    | `{ data: { count } }` de ajustes pendientes                                                                                                                                                                                                                                                       |
| GET    | `/inventory/adjustments/:id`              | `inventory:adjust`                                                                                                                                                            | Detalle con líneas, saldo actual, cantidad anterior/nueva y `blockers`                                                                                                                                                                                                                            |
| POST   | `/inventory/adjustments`                  | `inventory:adjust`                                                                                                                                                            | Solicita un ajuste (varias líneas con diferencia con signo); NO toca el stock; 201                                                                                                                                                                                                                |
| POST   | `/inventory/adjustments/:id/cancel`       | `inventory:adjust`                                                                                                                                                            | Cancela un pendiente; solo quien lo solicitó                                                                                                                                                                                                                                                      |
| POST   | `/inventory/adjustments/:id/approve`      | `inventory:adjust-approve`                                                                                                                                                    | Aprueba: movimientos `ADJUSTMENT`, saldos y auditoría atómicos                                                                                                                                                                                                                                    |
| POST   | `/inventory/adjustments/:id/reject`       | `inventory:adjust-approve`                                                                                                                                                    | Rechaza con `notes` obligatorias; no toca el stock                                                                                                                                                                                                                                                |
| POST   | `/inventory/exchanges`                    | `inventory:exchange`                                                                                                                                                          | Cambio de pieza: entra la devuelta y sale la entregada, en una transacción; 201                                                                                                                                                                                                                   |
| GET    | `/inventory/exchanges/:referenceId`       | `inventory:read`                                                                                                                                                              | Ambos movimientos y su auditoría (costos solo con `costs:read`)                                                                                                                                                                                                                                   |
| GET    | `/stock-entries`                          | `stock-entries:read`                                                                                                                                                          | Lista paginada; filtros `status`, `supplierId` y `q` (número o documento)                                                                                                                                                                                                                         |
| GET    | `/stock-entries/:id`                      | `stock-entries:read`                                                                                                                                                          | Detalle: ítems, panel de costos, lista de costos adicionales, otros ingresos del mismo comprobante y `blockers`                                                                                                                                                                                   |
| POST   | `/stock-entries`                          | `stock-entries:manage`                                                                                                                                                        | Crea un borrador (proveedor activo, documento, moneda BOB/USD y tipo de cambio; USD exige `costs:read`)                                                                                                                                                                                           |
| PATCH  | `/stock-entries/:id`                      | `stock-entries:manage`                                                                                                                                                        | Edita la cabecera; solo en borrador (cambiar moneda o tipo de cambio recalcula el costo en Bs de los ítems)                                                                                                                                                                                       |
| PUT    | `/stock-entries/:id/items`                | `stock-entries:manage` + `costs:read`                                                                                                                                         | Reemplaza todos los ítems del borrador de forma atómica (precio de compra en la moneda del ingreso)                                                                                                                                                                                               |
| PUT    | `/stock-entries/:id/costs`                | `stock-entries:manage` + `costs:read`                                                                                                                                         | Reemplaza la lista abierta de costos adicionales (tipo + monto en Bs + nota)                                                                                                                                                                                                                      |
| POST   | `/stock-entries/:id/items/quick`          | `stock-entries:manage` + `catalog:manage` + `costs:read`                                                                                                                      | Alta rápida de pieza nueva: producto + variante + ítem, atómico y auditado; el producto nace con `profileIncomplete`                                                                                                                                                                              |
| POST   | `/stock-entries/:id/confirm`              | `stock-entries:confirm` + `costs:read`                                                                                                                                        | Confirmación única: movimientos, saldos, último costo y auditoría atómicos                                                                                                                                                                                                                        |
| POST   | `/stock-entries/:id/cancel`               | `stock-entries:manage`                                                                                                                                                        | Cancela un borrador sin tocar el stock                                                                                                                                                                                                                                                            |
| GET    | `/stock-entry-cost-types`                 | `stock-entries:read`                                                                                                                                                          | Catálogo de tipos de costo adicional (activos e inactivos)                                                                                                                                                                                                                                        |
| POST   | `/stock-entry-cost-types`                 | `settings:manage`                                                                                                                                                             | Agrega un tipo de costo (solo Administrador)                                                                                                                                                                                                                                                      |
| PATCH  | `/stock-entry-cost-types/:id`             | `settings:manage`                                                                                                                                                             | Renombra o (des)activa un tipo agregado; los del sistema no se pueden cambiar                                                                                                                                                                                                                     |
| GET    | `/pricing/variants`                       | `prices:propose` o `prices:approve`                                                                                                                                           | Variantes activas con precio vigente, stock, panel de costos (solo `costs:read`) y solicitud pendiente; filtros `q`, `categoryId`, `noPrice`, `withPending`                                                                                                                                       |
| GET    | `/pricing/changes`                        | `prices:propose` o `prices:approve`                                                                                                                                           | Historial global de cambios de precio; filtros `status`, `q`, `variantId`; paginado                                                                                                                                                                                                               |
| GET    | `/pricing/variants/:id/history`           | `prices:propose` o `prices:approve`                                                                                                                                           | Historial de precios de una variante                                                                                                                                                                                                                                                              |
| GET    | `/pricing/pending-count`                  | `prices:approve`                                                                                                                                                              | `{ count }` de solicitudes pendientes                                                                                                                                                                                                                                                             |
| POST   | `/pricing/requests`                       | `prices:propose`                                                                                                                                                              | Solicita cambios de precio en lote (atómico) → solicitudes `PENDING`; `201`                                                                                                                                                                                                                       |
| POST   | `/pricing/apply`                          | `prices:approve`                                                                                                                                                              | Cambia precios directamente (lote atómico, origen `ADMIN_DIRECT`, etiqueta «Cambio directo (con autorización)»); `201`                                                                                                                                                                            |
| POST   | `/pricing/changes/approve`                | `prices:approve`                                                                                                                                                              | Aprueba solicitudes en masa (atómico; revalida el precio anterior); `meta.batchId`                                                                                                                                                                                                                |
| POST   | `/pricing/changes/reject`                 | `prices:approve`                                                                                                                                                              | Rechaza solicitudes en masa con `comment` obligatorio (atómico)                                                                                                                                                                                                                                   |
| POST   | `/pricing/changes/:id/cancel`             | `prices:propose` (solo el solicitante)                                                                                                                                        | Cancela una solicitud propia mientras esté `PENDING`                                                                                                                                                                                                                                              |

Ejemplos ejecutables: [`requests.http`](../../requests.http) (extensión REST Client).

## Endpoints previstos (pendientes de implementar)

| Módulo                   | Rutas tentativas                                   | Permisos    |
| ------------------------ | -------------------------------------------------- | ----------- |
| Reportes y exportaciones | Por definir según las respuestas G1–G6 del cliente | Por definir |

### Pendientes de aprobación (Q-14)

`GET /approvals/pending` alimenta la bandeja del Inicio. Solo cuenta: no modifica nada. Cada total se
calcula únicamente si la persona tiene el permiso para resolver ese tipo de pendiente; si no, vale `null`.

```json
{ "data": { "adjustments": 2, "prices": 1, "counts": null, "total": 3 } }
```

| Campo         | Qué cuenta                                  | Permiso que habilita el total |
| ------------- | ------------------------------------------- | ----------------------------- |
| `adjustments` | Ajustes en estado `PENDING`                 | `inventory:adjust-approve`    |
| `prices`      | Cambios de precio en estado `PENDING`       | `prices:approve`              |
| `counts`      | Conteos en estado `IN_REVIEW` (en revisión) | `inventory-counts:approve`    |
| `total`       | Suma de los totales no nulos                | —                             |

| Situación                                                           | Respuesta                                    |
| ------------------------------------------------------------------- | -------------------------------------------- |
| Sin sesión                                                          | `401`                                        |
| Sin ninguno de los tres permisos de aprobación (p. ej. el Vendedor) | `403`                                        |
| Con clave temporal pendiente de cambio                              | `403`                                        |
| Sin pendientes                                                      | `200` con ceros (en los tipos que puede ver) |

Administrador y Responsable de inventario (regla de autorización compartida, 2026-11-05): ven los tres
totales. Un rol que solo tenga alguno de los permisos ve únicamente ese total (los demás vienen `null`).

### Ingresos de mercadería

Un ingreso nace como **borrador** y no cambia el stock. Solo `POST /stock-entries/:id/confirm` lo hace, **una única vez**, en una transacción:

1. Convierte el precio de cada ítem a bolivianos con el tipo de cambio del ingreso (si es USD) y reparte la **lista de costos adicionales** entre los ítems **por valor de compra en Bs** (`cantidad recibida × costo unitario en Bs`); los centavos sobrantes se asignan por **mayor resto** y la suma iguala exactamente el total ([ADR-013](../decisions/ADR-013-costeo-ingresos.md), [ADR-015](../decisions/ADR-015-reparto-centavos-y-valor-cero.md), [ADR-016](../decisions/ADR-016-compras-en-dolares-y-costos-de-importacion.md)).
2. Registra un movimiento `STOCK_ENTRY` por ítem con el costo unitario total, aumenta el saldo y fija ese costo como **último costo** de la variante.
3. **No modifica el precio de venta**: este cambia solo por el módulo de precios ([ADR-018](../decisions/ADR-018-aprobacion-e-historial-de-precios.md)).

| Situación                                                           | Respuesta                                           |
| ------------------------------------------------------------------- | --------------------------------------------------- |
| Confirmar un ingreso ya confirmado o cancelado                      | `422` (`BUSINESS_RULE_VIOLATION`); no duplica stock |
| Costos adicionales con valor de compra cero                         | `422` con `details.blockers`; no se confirma        |
| Cantidad esperada distinta de la recibida sin justificación         | `422` con `details.blockers` (C2)                   |
| Moneda USD sin tipo de cambio, o tipo de cambio ≤ 0 / > 4 decimales | `400`                                               |
| Fecha del documento futura o de más de 30 días atrás                | `400` (zona `America/La_Paz`, C6)                   |
| Precio que convertido a Bs no cabe en la columna                    | `400`                                               |
| Ingreso vacío, sin piezas recibidas o con variantes inactivas       | `422` con `details.blockers`                        |
| Editar o cancelar un ingreso confirmado                             | `422`                                               |
| Dos confirmaciones simultáneas                                      | Una responde `200` y la otra `422`                  |

Confirmar exige `stock-entries:confirm`, separado de `stock-entries:manage` (crear y editar borradores).

**Moneda y tipo de cambio.** `currency` es `BOB` (por defecto) o `USD`; en `USD`, `exchangeRate` (Bs por USD, texto con hasta 4 decimales, > 0) es obligatorio y queda fijo al confirmar. Los precios `unitPrice` de los ítems van en la moneda del ingreso. La API devuelve por ítem el desglose `cost`: `unitPrice` (original), `unitCostBob`, `subtotalOriginal`, `subtotalBob`, `extraAllocated`, `totalCost`, `unitExtraCost` y `unitTotalCost`; y `totals` (`purchaseOriginal`, `purchaseBob`, `extras`, `grand`). Para borradores son una vista previa con el mismo cálculo de la confirmación; para confirmados, lo guardado.

**Visibilidad de costos.** Todo campo de costo (`purchaseTotal`, `extrasTotal`, `exchangeRate`, `costs`, `totals` y `cost` de cada ítem) llega `null` a quien no tiene `costs:read`. Crear con moneda USD, cargar ítems o costos, el alta rápida y confirmar exigen además `costs:read` (`403` sin él). El Vendedor no recibe costos en ninguna respuesta.

**Alta rápida (`POST /stock-entries/:id/items/quick`).** Cuerpo: `categoryId`, `name`, `receivedQty` (≥ 1), `unitPrice` y `supplierCode` opcional. Respuesta `201` con `data` (ingreso actualizado) y `meta` (`variantId`, `warnings`). El producto queda activo, con precio de venta 0 y `profileIncomplete: true`. Si el código del proveedor ya existe como código de barras o SKU de otra pieza, no se guarda como código de barras y se informa en `warnings`; el código solo se guarda en la relación proveedor-pieza si ese proveedor no lo usa ya en otra. La foto se sube después con `POST /products/:id/photos` (ver [Fotos de producto](#fotos-de-producto-s3-adr-020)).

**Entregas parciales.** El `documentNumber` puede repetirse entre ingresos; el detalle incluye `relatedEntries` (mismo proveedor y comprobante).

**Historial de costos.** `GET /products/variants/:id/cost-history` devuelve, de la más reciente a la más antigua, cada compra confirmada: `entryId`, `entryNumber`, `confirmedAt`, `supplierName`, `currency`, `exchangeRate`, `quantity`, `unitPrice`, `unitCostBob`, `unitExtraCost` y `unitTotalCost`.

### Ajustes de inventario

Un ajuste es un **documento** (`AJ-000001`) que quien tiene `inventory:adjust` **solicita** y quien tiene
`inventory:adjust-approve` (Administrador y Responsable de inventario, regla del 2026-11-05) **aprueba o
rechaza**, incluidos los suyos ([ADR-017](../decisions/ADR-017-ajustes-solicitud-aprobacion.md)). El stock cambia
**únicamente** en `POST /inventory/adjustments/:id/approve`, que en una sola transacción bloquea el
documento, **revalida cada línea con el saldo vigente**, registra un movimiento `ADJUSTMENT` por línea
(`referenceType = INVENTORY_ADJUSTMENT`, `referenceId` = id del documento), guarda cantidad anterior y
nueva, cierra el documento y audita.

Cuerpo de `POST /inventory/adjustments`:

```json
{
  "reasonId": "<uuid del motivo>",
  "notes": "texto libre (obligatorio si el motivo es «Otro»)",
  "items": [{ "variantId": "<uuid>", "quantityDelta": -2 }]
}
```

`quantityDelta` es entero con signo y distinto de cero (negativo = salida). No se repite una variante.

| Situación                                                                | Respuesta                                                      |
| ------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Sin sesión / sin permiso (el Vendedor no tiene ninguno)                  | `401` / `403`                                                  |
| Quien solo solicita intenta aprobar, rechazar o ver el contador          | `403`                                                          |
| `quantityDelta` 0 o no entero, líneas vacías o repetidas, sin motivo     | `400`                                                          |
| Motivo «Otro» sin observación, variante inactiva, saldo que quedaría < 0 | `422` (al solicitar **y** al aprobar con el saldo vigente)     |
| Motivo o variante inexistente                                            | `404`                                                          |
| Aprobar/rechazar/cancelar un ajuste ya resuelto                          | `422`; no duplica movimientos                                  |
| Cancelar un ajuste ajeno                                                 | `403`                                                          |
| Dos aprobaciones simultáneas contra el mismo saldo                       | Una responde `200` y la otra `422`; nunca queda stock negativo |

Si una línea falla al aprobar, **no se aplica ninguna** y el ajuste sigue pendiente. Los campos
`unitCost` y `valueImpact` (costo y valor en Bs, con signo) solo se envían con `costs:read`; para el resto
son `null`. `meta` y los filtros siguen la convención de paginación (`page`, `pageSize` ≤ 100).

### Precios de venta (`/pricing`, ADR-018)

El precio lo fija el cliente a mano; no hay fórmula, redondeo ni sugerencia. Todos los endpoints exigen `prices:propose` o `prices:approve` (el **Vendedor recibe `403`** en todos). `sale_price` solo cambia aquí: `PATCH /products/:id` rechaza `salePrice` (`400`), y el precio **inicial** al crear una pieza o variante (`salePrice` en `POST /products` y `POST /products/:id/variants`) exige `prices:approve` (`403` sin él) y queda en el historial con origen `INITIAL`.

| Operación                          | Cuerpo                                                                                                                                      | Resultado                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `POST /pricing/requests`           | `{ items: [{ variantId, newPrice }], reason? }` (1 a 200, sin repetir variante; `newPrice` texto con hasta 2 decimales, `"0"` = sin precio) | `PENDING`, origen `REQUEST`; el precio vigente no cambia                                          |
| `POST /pricing/apply`              | igual                                                                                                                                       | `APPROVED`, origen `ADMIN_DIRECT`, rige de inmediato                                              |
| `POST /pricing/changes/approve`    | `{ ids }`                                                                                                                                   | `APPROVED` por quien lo aprueba; actualiza `sale_price`, historial y auditoría en una transacción |
| `POST /pricing/changes/reject`     | `{ ids, comment }` (comentario de 3 a 500 caracteres)                                                                                       | `REJECTED`; el precio no cambia                                                                   |
| `POST /pricing/changes/:id/cancel` | —                                                                                                                                           | `CANCELLED`; solo el solicitante, solo si sigue `PENDING`                                         |

| Situación                                                                                          | Respuesta                                         |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Lote con un elemento inválido (precio igual al vigente, variante inactiva, solicitud ya resuelta…) | La operación completa falla; no se aplica ninguno |
| Variante inexistente / solicitud inexistente                                                       | `404`                                             |
| Precio nuevo igual al vigente, variante inactiva, solicitud ya resuelta                            | `422` con `details`                               |
| Variante con solicitud pendiente (al solicitar o aplicar)                                          | `409` con `details.variantIds`                    |
| Aprobar cuando el precio vigente ya no es el «anterior» de la solicitud                            | `409` con `details.ids` (solicitudes obsoletas)   |
| Cancelar una solicitud ajena                                                                       | `403`                                             |

`GET /pricing/variants` devuelve por variante `salePrice` (2 decimales), `stockQuantity` (solo con `inventory:read`), `pending` y `costs` (solo con `costs:read`, si no `null`): `purchaseUnitCost` y `purchaseQty`/`purchaseSubtotal` del último ingreso confirmado, `extraUnitCost`, `totalUnitCost` (= `cost_price`) y el ingreso de origen. Los cambios (`/pricing/changes`, `/pricing/variants/:id/history`) incluyen estado, origen, solicitante, decisor, fechas, `reason`, `decisionComment`, `batchId` y `costSnapshot` (costo total del momento; `null` sin `costs:read`). Auditoría: `price.requested`, `price.approved`, `price.rejected`, `price.cancelled` y `variant.price_changed` (precio anterior y nuevo).

### Cambios de pieza

Un cambio ([ADR-019](../decisions/ADR-019-cambios-de-pieza.md), C9/Q-12) registra **dos movimientos en una sola
transacción**: `EXCHANGE_IN` (entra la pieza devuelta, cantidad positiva) y `EXCHANGE_OUT` (sale la
entregada, cantidad negativa), ambos con `referenceType = EXCHANGE` y el mismo `referenceId`. No existen
devoluciones. No hay pantalla de registro en la Fase 1.

Cuerpo de `POST /inventory/exchanges`:

```json
{
  "returned": { "variantId": "<uuid>", "quantity": 1 },
  "delivered": { "variantId": "<uuid>", "quantity": 1 },
  "reason": "Talla equivocada",
  "notes": "texto libre opcional"
}
```

La respuesta (`{ data }`) trae `referenceId`, `reason`, `notes`, `userId`, `createdAt` y, por cada lado
(`returned`, `delivered`), `movementId`, `movementType`, variante, SKU, `quantity` con signo,
`balanceBefore`, `balanceAfter` y `unitCost` (costo vigente de la variante; solo con `costs:read`, si no
`null`), más `audit` (`inventory.exchange`; `null` sin `inventory:exchange` ni `audit:read`).

| Situación                                                           | Respuesta                                                      |
| ------------------------------------------------------------------- | -------------------------------------------------------------- |
| Sin sesión / sin `inventory:exchange` (el Vendedor no lo tiene)     | `401` / `403`                                                  |
| Motivo vacío, cantidad 0, negativa o no entera, `variantId` no UUID | `400`                                                          |
| Misma variante en ambos lados, variante inactiva                    | `422`                                                          |
| Salida que dejaría el saldo negativo                                | `422`; **tampoco** se aplica la entrada                        |
| Variante inexistente / cambio inexistente en el GET                 | `404`                                                          |
| Dos cambios simultáneos sobre la última unidad                      | Uno responde `201` y el otro `422`; nunca queda saldo negativo |

Los movimientos se ven en `GET /inventory/:variantId/movements` y `GET /inventory/movements` con
`type` `EXCHANGE_IN` / `EXCHANGE_OUT`. Auditoría: `inventory.exchange`.

### Conteo físico a ciegas

Conteo por categoría con lector de códigos y segundo recuento obligatorio si hay diferencias
([ADR-021](../decisions/ADR-021-conteo-a-ciegas-segundo-recuento.md)). Todo cuelga de `/inventory/counts`.

| Método | Ruta                                  | Permiso                    | Descripción                                                                                           |
| ------ | ------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------- |
| GET    | `/`                                   | `inventory-counts:read`    | Lista paginada (`status`: `all`, `open` o un estado); progreso, sin stock del sistema                 |
| POST   | `/`                                   | `inventory-counts:manage`  | Crea un borrador `{ categoryId, notes? }` (CNT-000001); 409 si comparte variantes con otro conteo     |
| GET    | `/:id`                                | `inventory-counts:read`    | Detalle: `view: "BLIND"` (captura/recuento) o `view: "REVIEW"` (revisión/aprobado)                    |
| GET    | `/:id/scans`                          | `inventory-counts:read`    | Historial de lecturas (variante/hallazgo, delta, usuario, hora, si se deshizo)                        |
| POST   | `/:id/start`                          | `inventory-counts:manage`  | Toma la foto del sistema y el cursor de movimientos; quien inicia queda como operador                 |
| POST   | `/:id/take`                           | `inventory-counts:manage`  | Pasa a ser el operador (queda auditado)                                                               |
| POST   | `/:id/scan`                           | `inventory-counts:manage`  | `{ code }` por SKU, código de barras o de proveedor: suma 1 pieza o registra un hallazgo              |
| PUT    | `/:id/items/:variantId`               | `inventory-counts:manage`  | `{ quantity }` fija la cantidad contada de la ronda en curso                                          |
| POST   | `/:id/undo`                           | `inventory-counts:manage`  | Deshace la última lectura vigente de la ronda                                                         |
| PATCH  | `/:id/findings/:findingId`            | `inventory-counts:manage`  | `{ note }` nota del operador sobre un hallazgo                                                        |
| POST   | `/:id/close`                          | `inventory-counts:manage`  | Cierra la ronda: primer conteo → `RECOUNT` (si hay diferencias) o `IN_REVIEW`; recuento → `IN_REVIEW` |
| POST   | `/:id/approve`                        | `inventory-counts:approve` | Aprueba: concilia y genera los `COUNT_ADJUSTMENT`, saldos y auditoría atómicos                        |
| POST   | `/:id/cancel`                         | `inventory-counts:manage`  | `{ reason? }` cancela un conteo no terminado; no mueve stock                                          |
| POST   | `/:id/findings/:findingId/regularize` | `inventory-counts:approve` | `{ note }` marca un hallazgo como regularizado (en revisión o ya aprobado)                            |

**A ciegas.** En `DRAFT`, `IN_PROGRESS`, `RECOUNT` y `CANCELLED` el detalle es `view: "BLIND"`: cada
pieza trae solo identificación (`sku`, `barcode`, `productName`, `variantLabel`) y `quantity` (lo contado
en la ronda); **no existen** campos de stock del sistema, esperado ni diferencias, para ningún rol. Solo
`IN_REVIEW` y `APPROVED` devuelven `view: "REVIEW"` con `systemQty` (foto), `expectedQty` (lo que había al
contar), `countedQty`, `recountQty`, `finalQty`, `reconciledMovements`, `difference`, `currentQty`,
`resultingQty` y los hallazgos; `unitCost`/`valueImpact` solo con `costs:read`.

| Situación                                                                      | Respuesta                                                       |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| Sin sesión / sin permiso (el Vendedor no tiene ninguno)                        | `401` / `403`                                                   |
| Quien solo captura intenta aprobar o regularizar                               | `403`                                                           |
| Capturar, deshacer o cerrar sin ser el operador                                | `403` (indica quién captura); `POST /:id/take` lo toma          |
| Código vacío, cantidad negativa o ids inválidos                                | `400`                                                           |
| Categoría o conteo inexistente                                                 | `404`                                                           |
| Variantes ya incluidas en otro conteo no terminado                             | `409` (nombra el conteo en conflicto)                           |
| Categoría sin variantes; estado que no admite la acción; aprobar sin recuento  | `422`                                                           |
| Pieza fuera de la lista de recuento; código de proveedor que identifica varias | `422`                                                           |
| Doble aprobación / dos aprobaciones simultáneas                                | Una responde `200` y la otra `422`; no duplica movimientos      |
| Saldo que quedaría negativo al conciliar                                       | `422`; no se aplica ninguna línea y el conteo sigue en revisión |

El escaneo `POST /:id/scan` responde `{ scan, item, finding, piecesCounted, scannedVariants }`:
`item` es la pieza contada (o `null` si fue un hallazgo) y `finding` el hallazgo (o `null`).

### Fotos de producto (S3, ADR-020)

Las fotos pertenecen al **producto** (no a la variante): hasta 5, una de ellas portada. Los bytes se guardan
en PostgreSQL detrás de la interfaz `PhotoStorage` y se piden aparte, por `url`; los listados nunca los traen.

Subida con `curl` (la sesión viaja en la cookie):

```bash
curl -X POST -b cookies.txt -F "file=@anillo.jpg;type=image/jpeg" \
  http://localhost:3000/api/v1/products/<productId>/photos
```

**Alta rápida de una pieza dentro de un ingreso (Q-09 9.1).** El producto debe existir antes de adjuntar la
foto: `POST /products` devuelve el `id` y con él se llama a `POST /products/:id/photos` (el producto nuevo no
tiene fotos, así que la primera queda como portada). En la web, el componente
`apps/web/src/features/catalog/photos/photo-uploader.tsx` (`<PhotoUploader productId productName photoCount onUploaded />`)
o el hook `useUploadProductPhoto()` hacen exactamente esto y son independientes de la ficha del producto.
El componente ya está conectado al alta rápida de la pantalla de ingresos
(`apps/web/src/features/stock-entries/quick-create-piece.tsx`): una vez creada la pieza se ofrece «Fotos de la
pieza (opcional)» a quien tiene `catalog:manage`.

Errores: `400 VALIDATION_ERROR` (no es JPG/PNG/WebP real, archivo dañado, falta el campo `file`, orden inválido),
`413 PAYLOAD_TOO_LARGE`, `422 BUSINESS_RULE_VIOLATION` (ya tiene 5 fotos), `404`, `403`, `401`.

**Miniaturas y caché (DT-DAT-17/18, nota de ADR-020).** Cada foto se sirve también en anchos fijos de
**160, 320 y 640 px** con `?w=` (`PHOTO_THUMB_WIDTHS` en `@joyeria/shared`). Cualquier otro valor → 400: nadie
puede hacer procesar tamaños arbitrarios. Si la foto ya es igual o más angosta se sirve completa. Se generan
con `sharp` al subir y se guardan en `product_photo_thumbnails`; las fotos subidas antes las generan la primera
vez que se piden. Como el id de la foto cambia con cada subida, foto y miniaturas se cachean un año
(`Cache-Control: private, max-age=31536000, immutable`); el `ETag` de una miniatura es `"<sha256>-w<ancho>"`.
`/variants/:variantId/cover` también acepta `?w=`, pero sigue revalidándose (`no-cache`).

`GET /products/variants/covers?ids=a,b,…` (mismos permisos que ver una foto) devuelve
`{ data: [{ variantId, photo }] }` en el orden pedido y sin repetidos; `photo` son los metadatos de la portada o
`null` (sin fotos o variante desconocida). Ids UUID separados por coma, de 1 a 100; si no, 400. La web:

- pide las portadas de una pantalla en **una** consulta (agrupada por `useVariantCover`, reutilizada 5 minutos e
  invalidada al cambiar fotos) y luego la imagen por su URL inmutable: no revalida cada miniatura en cada
  pantalla. `/cover` queda solo como respaldo si esa consulta falla;
- usa `srcset` con las miniaturas más angostas que la foto más la foto completa (`photoSrcSet`), `sizes`,
  `width`/`height` y `loading="lazy"`. Una pieza sin foto muestra un marcador local, sin petición.

### Auditoría (solo Administrador, Q-15.3)

Consulta de `audit_logs`. **Solo lectura** (no existe ningún `POST/PUT/PATCH/DELETE`: la auditoría es append-only) y
todos los endpoints exigen `audit:read`, que solo tiene el Administrador (401 sin sesión, 403 para el
Responsable de inventario y el Vendedor, 403 `PASSWORD_CHANGE_REQUIRED` con clave temporal).

| Método y ruta        | Descripción                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| `GET /audit`         | Lista paginada, del más reciente al más antiguo (`createdAt desc, id desc`).                              |
| `GET /audit/actions` | Acciones, tipos de entidad y usuarios que existen en la auditoría (para poblar los filtros).              |
| `GET /audit/:id`     | Un registro completo, con `userAgent`. `:id` es numérico (como texto): 400 si no lo es, 404 si no existe. |

Filtros de `GET /audit` (todos opcionales; 400 `VALIDATION_ERROR` si son inválidos):

| Parámetro          | Significado                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `userId`           | UUID de quien hizo la acción.                                                                                                  |
| `action`           | Coincidencia exacta (`price.approved`) o por **prefijo** si termina en `.` o `*` (`price.` → todas las de precios).            |
| `entityType`       | Tipo de entidad exacto (`Product`, `ProductVariant`, `Supplier`…).                                                             |
| `entityId`         | ID de la entidad exacto.                                                                                                       |
| `from`, `to`       | Intervalo **cerrado** de fecha-hora ISO con zona (`2026-11-05T00:00:00-04:00`); `from` ≤ `to`.                                 |
| `q`                | Texto libre (sin distinguir mayúsculas) en acción, tipo, ID de entidad y nombre o correo del usuario; `%` y `_` son literales. |
| `page`, `pageSize` | Paginación (`pageSize` 1–100, por defecto 25).                                                                                 |

```json
{
  "data": [
    {
      "id": "1042",
      "createdAt": "2026-11-05T14:30:00.000Z",
      "action": "variant.price_changed",
      "entityType": "ProductVariant",
      "entityId": "0192…",
      "user": { "id": "0192…", "name": "Administrador", "email": "admin@…" },
      "ip": "10.0.0.1",
      "requestId": "5f2c…",
      "before": { "salePrice": "10.00" },
      "after": { "salePrice": "12.00" },
      "metadata": { "origin": "REQUEST" }
    }
  ],
  "meta": { "page": 1, "pageSize": 25, "total": 1 }
}
```

- `user` es `null` en acciones del sistema o intentos de login de un usuario inexistente. `before`, `after` y `metadata` son
  `null` si el registro no los guardó.
- **Redacción**: al responder, toda clave de `before`/`after`/`metadata` (a cualquier profundidad) que coincida con
  `/password|passwordHash|tokenHash|token|secret|cookie|authorization/i` se devuelve como `"[oculto]"`
  (los valores `null` y booleanos se conservan). Es una defensa en profundidad: ningún módulo debe guardar secretos.
- `GET /audit/actions` → `{ "data": { "actions": ["auth.login", …], "entityTypes": ["Product", …], "users": [{ "id", "name", "email" }] } }`
  (hasta 300 valores por lista, ordenados).
- Web: pantalla `/auditoria` (los filtros también van por URL: `/auditoria?entityType=Product&entityId=…&from=2026-11-01`).

## Ventas y caja (Fase 2)

Autorizado el 2026-11-10 ([RESOLUCIONES-2026-11-10](../business/RESOLUCIONES-2026-11-10.md); plan
[11](../propuestas/fase-2-ventas/11-plan-de-implementacion.md); ADR-022, ADR-023 y ADR-024).
**Una venta confirmada no se anula, no se borra y no se modifica (DEC-V07):** no existen rutas
`PATCH`, `PUT` ni `DELETE` bajo `/sales`, `/cash` ni `/sale-incidents`, ni rutas de anulación,
devolución, reapertura o movimientos de caja.

Contrato para la web (todos los esquemas se exportan desde `@joyeria/shared`):

- Esquemas **estrictos**: una clave no prevista en el cuerpo, la consulta o los parámetros es `400`.
- Dinero como `string` con 2 decimales (`"150.00"`; diferencias con signo: `"-0.50"`). En la entrada,
  `"0"`, `"12.5"` o `"150.50"` (punto decimal, hasta 2 decimales; vacío **no** es cero). **Límite
  técnico** de todo importe de entrada: `MONEY_INPUT_MAX` = Bs 99 999 999,99 (`400` si se supera). No es
  una regla de negocio (D-05 «sin tope» sigue vigente): evita que fondo + cobros desborden la columna
  `numeric(12,2)` y dejen una caja sin poder cerrarse. Si aun así un importe no cabe en la base, la API
  responde `422 BUSINESS_RULE_VIOLATION` («supera el máximo que el sistema puede registrar»), nunca 500.
- Enteros de consulta y cuerpo (`number`, `saleNumber`) hasta 2 147 483 647 y `page` hasta 10 000
  (`400` si se superan).
- Fechas ISO en UTC. Filtros `from`/`to` = días calendario de La Paz (`AAAA-MM-DD`), inclusivos.
- Números para mostrar: `formatSaleNumber(n)` → `VTA-000001`, `formatCashSessionNumber(n)` →
  `CAJ-000001`, `formatIncidentNumber(n)` → `INC-000001` (valores por defecto D-03 y D-17).
- `Idempotency-Key` (UUID) **obligatoria** donde se indica: misma clave y cuerpo → la misma respuesta
  con `200` e `Idempotent-Replay: true`; misma clave con otro cuerpo u otro usuario → `409
IDEMPOTENCY_KEY_REUSED`; sin clave → `400 IDEMPOTENCY_KEY_REQUIRED`.
- Autorización en `preValidation`: `401`/`403` antes que `400`. Con clave temporal: `403
PASSWORD_CHANGE_REQUIRED`.

### Códigos de error de ventas y caja

| HTTP | `code`                          | Cuándo                                                                                                                                                    |
| ---- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 422  | `CASH_SESSION_REQUIRED`         | Venta sin caja abierta, incluida la que llega durante o después del cierre. No se registra nada                                                           |
| 409  | `CASH_SESSION_ALREADY_OPEN`     | Apertura con otra sesión abierta. `details: { sessionId, number }`                                                                                        |
| 409  | `CASH_SESSION_CLOSED`           | Cierre de una sesión ya cerrada con otra clave. `details: { sessionId, number }`                                                                          |
| 409  | `CASH_SESSION_NOT_CLOSED`       | Corrección sobre una sesión abierta                                                                                                                       |
| 422  | `CASH_DIFFERENCE_NOTE_REQUIRED` | Cierre con diferencia ≠ 0 y observación de menos de 3 caracteres. `details: { expectedCash, countedCash, difference }`. **No se guarda nada**             |
| 409  | `CASH_CORRECTION_CONFLICT`      | `expectedPreviousValue` ya no es el valor vigente (otra persona corrigió). `details: { currentValue }`                                                    |
| 409  | `PRICE_CHANGED`                 | Precio o total distinto del vigente. `details: { items: [{ variantId, expectedUnitPrice, currentUnitPrice }], expectedTotal, currentTotal }`              |
| 422  | `INSUFFICIENT_STOCK`            | Stock insuficiente. `details: { items: [{ variantId, sku, available, requested }] }`                                                                      |
| 422  | `VARIANT_NOT_SELLABLE`          | Variante inexistente o inactiva, producto inactivo o sin precio. `details: { items: [{ variantId, sku, reason }] }` (`NOT_FOUND`, `INACTIVE`, `NO_PRICE`) |
| 422  | `PAYMENT_MISMATCH`              | Σ pagos ≠ total, efectivo recibido < aplicado o medio inactivo. `details: { total, paid, reason }`                                                        |
| 422  | `EXCHANGE_CHEAPER_NOT_ALLOWED`  | Cambio de pieza por una pieza de **menor** precio que la que pagó el cliente. `details: { creditUnitPrice, deliveredUnitPrice }`                          |
| 422  | `EXCHANGE_QUANTITY_EXCEEDED`    | Se piden más unidades de las que quedan por cambiar. `details: { remaining, requested }`                                                                  |
| 422  | `EXCHANGE_SAME_PIECE`           | La pieza que se entrega es la misma variante que la devuelta                                                                                              |
| 422  | `PACKAGING_UNAVAILABLE`         | Empaque inactivo o sin stock suficiente (ADR-027). `details: { items: [{ itemId, name, available, requested }] }`. No se registra nada                    |
| 503  | `SERVICE_UNAVAILABLE`           | El cierre esperó más de 5 s a ventas en curso (`lock_timeout`): reintentar con la **misma** clave tras `Retry-After`                                      |

### Caja (`/cash`)

| #   | Método y ruta                         | Permiso                             | Clave       | Cuerpo o consulta                                                                                                        | Respuesta                                                         | Errores propios                                                                                                                 |
| --- | ------------------------------------- | ----------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| C1  | `GET /cash/status`                    | uno de `sales:create`, `cash:read`  | no          | —                                                                                                                        | `200 { data: cashStatus }` (sin cifras)                           | —                                                                                                                               |
| C2  | `POST /cash/sessions`                 | `cash:open`                         | **exigida** | `openCashSessionSchema`: `{ openingAmount }`                                                                             | `201 { data: cashSessionDetail }` (`200` si es repetición)        | `409 CASH_SESSION_ALREADY_OPEN`                                                                                                 |
| C3  | `GET /cash/sessions/current`          | `cash:read`                         | no          | —                                                                                                                        | `200 { data: cashSessionDetail }` con cifras en vivo              | `404` sin caja abierta                                                                                                          |
| C4  | `GET /cash/sessions`                  | `cash:read`                         | no          | `cashSessionListQuerySchema`: `page`, `pageSize` ≤ 100, `status` (`all`/`OPEN`/`CLOSED`), `from`, `to` (día de apertura) | `200 { data: [cashSessionSummary], meta }`, más recientes primero | —                                                                                                                               |
| C5  | `GET /cash/sessions/:id`              | `cash:read`                         | no          | —                                                                                                                        | `200 { data: cashSessionDetail }`                                 | `404`                                                                                                                           |
| C6  | `POST /cash/sessions/:id/close`       | `cash:close`                        | **exigida** | `closeCashSessionSchema`: `{ countedCash, notes? }` (`notes` ≤ 500; **no** admite `expectedCash`)                        | `200 { data: cashSessionDetail }`                                 | `404`; `409 CASH_SESSION_CLOSED`; `422 CASH_DIFFERENCE_NOTE_REQUIRED`; `503`                                                    |
| C7  | `POST /cash/sessions/:id/corrections` | `cash:correct` (solo Administrador) | **exigida** | `createCashCorrectionSchema` (abajo)                                                                                     | `201 { data: { correction, session } }` (`200` repetición)        | `400` (valor igual al vigente, tipos o claves prohibidos); `404`; `409 CASH_SESSION_NOT_CLOSED`; `409 CASH_CORRECTION_CONFLICT` |
| C8  | `GET /cash/sessions/:id/corrections`  | `cash:read`                         | no          | —                                                                                                                        | `200 { data: [cashCorrection] }` por `sequence`                   | `404`                                                                                                                           |

- `cashStatus`: `{ open, session: { id, number, openedAt, openedByName } | null }`. Lo usa el punto de
  venta para saber si puede vender; el Vendedor no ve cifras de caja.
- `cashSessionDetail` (`cashSessionDetailSchema`): `id`, `number`, `status`, `openedAt`,
  `openedBy { id, name }`, `openingAmount`, `closedAt`, `closedBy`, `cashSalesTotal`, `expectedCash`,
  `countedCash`, `difference`, `notes` (cifras **originales** del cierre; `null` mientras está
  abierta), `liveExpectedCash` (solo abierta: fondo + efectivo cobrado), `totalsByMethod [{ methodCode,
methodName, isCash, amount, paymentsCount }]` (todos los medios activos, también en cero; QR y
  transferencia se informan aparte, no son efectivo), `salesCount`, `salesTotal`, `exchangesCount` y `exchangesTotal` (cambios de pieza de la sesión y la
  diferencia cobrada; su efectivo ya está en `liveExpectedCash` y `cashSalesTotal`), `mixedSales { count,
amount }` (ventas con más de un medio), `current { openingAmount, expectedCash, countedCash,
difference }` (cifras **vigentes** tras las correcciones; en una abierta, contado y diferencia
  `null`) y `corrections { count, lastAt }` (para la marca «Corregida (N)»).
- `cashSessionSummary`: `id`, `number`, `status`, `openedAt`, `openedByName`, `closedAt`,
  `closedByName`, `openingAmount`, `expectedCash`, `countedCash`, `difference` (originales),
  `salesCount`, `salesTotal`, `current` (vigentes) y `correctionsCount`.
- Esperado = fondo + Σ pagos en efectivo **aplicados** (netos de vuelto); sin gastos ni retiros (B6).
  Diferencia = contado − esperado (positivo sobrante, negativo faltante). Toda diferencia ≠ 0 exige
  observación (≥ 3 caracteres); no hay tolerancia. El esperado nunca lo envía el cliente.
- Cierre: espera a las ventas en curso (máximo 5 s) y las incluye; una venta posterior recibe `422
CASH_SESSION_REQUIRED`. Si responde `CASH_DIFFERENCE_NOTE_REQUIRED`, mostrar las cifras de
  `details` y pedir la observación; usar una clave **nueva** si cambia el contado o la observación.
- Corrección (`createCashCorrectionSchema`, unión por `kind`):
  `{ kind: 'NOTE', reason }` o `{ kind: 'COUNTED_CASH' | 'OPENING_AMOUNT', expectedPreviousValue,
newValue, reason }`; `reason` de 10 a 500 caracteres; `newValue` ≥ 0 y distinto del vigente. Claves
  como `saleId`, `paymentId`, `methodId`, `expectedCash` o `cashSalesTotal` → `400`. No modifica la
  sesión: agrega una fila y devuelve la sesión con sus cifras vigentes.
- `cashCorrection`: `id`, `sequence`, `kind`, `previousValue`, `newValue`, `expectedCashAfter`,
  `countedCashAfter`, `differenceAfter`, `reason`, `correctedBy { id, name }`, `correctedAt`.
- Auditoría: `cash_session.opened` (`after { number, openingAmount }`), `cash_session.closed`
  (`before`/`after` con las cifras del arqueo), `cash_session.corrected` (`before`/`after` con valor,
  esperado, contado y diferencia; `metadata { kind, reason, sequence }`).

### Ventas (`/sales`, `/payment-methods`)

| #   | Método y ruta               | Permiso                                   | Clave       | Cuerpo o consulta                                                                                                  | Respuesta                                                  | Errores propios                                                                                                                                  |
| --- | --------------------------- | ----------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| V1  | `GET /payment-methods`      | `sales:create`                            | no          | —                                                                                                                  | `200 { data: [{ code, name, isCash }] }` activos, en orden | —                                                                                                                                                |
| V2  | `POST /sales`               | `sales:create`                            | **exigida** | `createSaleSchema`: `{ items, payments, expectedTotal }`                                                           | `201 { data: saleDetail }` (`200` si es repetición)        | `409 PRICE_CHANGED`; `409 IDEMPOTENCY_KEY_REUSED`; `422 CASH_SESSION_REQUIRED`, `INSUFFICIENT_STOCK`, `VARIANT_NOT_SELLABLE`, `PAYMENT_MISMATCH` |
| V3  | `GET /sales`                | uno de `sales:read`, `sales:read-all`     | no          | `saleListQuerySchema`: `page`, `pageSize` ≤ 100, `from`, `to`, `number`, `sellerId`, `cashSessionId`, `methodCode` | `200 { data: [saleSummary], meta }`, más recientes primero | —                                                                                                                                                |
| V4  | `GET /sales/:id`            | uno de `sales:read`, `sales:read-all`     | no          | —                                                                                                                  | `200 { data: saleDetail }`                                 | `404` (inexistente **o** ajena sin `sales:read-all`)                                                                                             |
| V7  | `POST /sales/:id/packaging` | uno de `sales:create`, `packaging:manage` | opcional    | `addSalePackagingSchema`: `{ items: [{ itemId, quantity }] (≥ 1), note? }`                                         | `201 { data: saleDetail }` (`200` si es repetición)        | `404` (ajena sin `packaging:manage`); `422` caja de la venta cerrada (vendedor) o `PACKAGING_UNAVAILABLE`                                        |

Cuerpo de `POST /sales` (`createSaleSchema`):

- `items`: 1 a 50 líneas `{ variantId, quantity (1..999), expectedUnitPrice }`, sin repetir variante
  (para más piezas, aumentar `quantity`). `expectedUnitPrice` es el precio que vio el vendedor.
- `payments`: 1 a 3 pagos `{ methodCode: 'CASH' | 'QR' | 'BANK_TRANSFER', amount, tendered?,
reference? }`, un pago por medio. `amount` es lo **aplicado** a la venta (> 0). `tendered` (efectivo
  recibido) es **obligatorio en `CASH`** y prohibido en los demás; `reference` (≤ 100) solo en QR y
  transferencia y no se imprime. Vuelto = `tendered − amount` (solo efectivo).
- `expectedTotal`: total que vio el vendedor en la revisión previa.
- `packaging` (opcional, ADR-027): hasta 20 empaques `{ itemId, quantity (1..99) }` sin repetir. **No
  se cobran**: no cambian el total, los pagos, la caja ni el comprobante; solo descuentan el stock de
  empaques (movimientos `SALE` del libro de empaques, con el costo de referencia del momento). Un
  empaque inactivo o sin stock → `422 PACKAGING_UNAVAILABLE` y no se registra nada.
- Sin descuentos, cliente, fecha ni moneda: `soldAt` lo fija la base; todo es en Bs.

Reglas y orden de validación (todo en una transacción; nada queda si falla):

1. Repetición por clave (antes de exigir caja): misma clave y cuerpo → la venta ya registrada (`200`),
   aunque la caja ya se haya cerrado.
2. Caja abierta (`422 CASH_SESSION_REQUIRED`).
3. Variantes existentes, activas, con producto activo y precio > 0 (`422 VARIANT_NOT_SELLABLE`).
4. `expectedUnitPrice` = precio vigente y `expectedTotal` = Σ cantidad × precio (`409 PRICE_CHANGED`):
   volver al carrito con los precios nuevos y **clave nueva**.
5. Stock suficiente (`422 INSUFFICIENT_STOCK`). Stock nunca negativo.
6. Medios activos, Σ `amount` = total, en efectivo `tendered ≥ amount` (`422 PAYMENT_MISMATCH`).
7. Descuenta el stock con movimientos `SALE` (uno por línea, `reference_type = 'SALE'`).

Respuestas (**ninguna contiene costos, para ningún rol**):

- `saleSummary`: `id`, `number`, `soldAt`, `sellerId`, `sellerName`, `total`, `itemsCount`,
  `paymentMethods` (códigos), `cashSessionId`, `cashSessionNumber`.
- `saleDetail`: lo anterior más `items [{ variantId, sku, productName, variantLabel, quantity,
unitPrice, lineTotal }]`, `payments [{ methodCode, methodName, amount, tendered, changeGiven,
reference }]`, `changeGiven` (vuelto total), `receiptPrints` (impresiones registradas) y `packaging
[{ itemId, name, quantity, addedLater }]` (empaques entregados, **sin costos**).
- V7 · Empaque olvidado: agrega movimientos `SALE_ADDED` ligados a la venta; **no modifica la venta**
  (DEC-V07). El vendedor de la venta puede hacerlo mientras la caja de la venta siga abierta; quien
  tiene `packaging:manage`, en cualquier venta y momento. Auditoría `sale.packaging_added`.
- Sin `sales:read-all` el listado devuelve solo las ventas propias (filtrar por otro `sellerId` da una
  lista vacía) y el detalle de una venta ajena responde `404`.
- Auditoría: `sale.created` con número, sesión, total, líneas (con `movementId`), pagos y empaques
  (con su costo de referencia).

Guía para la web (plan 11 §5.4): generar la `Idempotency-Key` al entrar a la revisión y guardarla con
el carrito; reintentar con la **misma** clave ante error de red o `503`; usar una clave **nueva** tras
`PRICE_CHANGED`, `INSUFFICIENT_STOCK`, `VARIANT_NOT_SELLABLE`, `PAYMENT_MISMATCH`,
`PACKAGING_UNAVAILABLE` o si cambia el carrito; ante `CASH_SESSION_REQUIRED`, conservar carrito y clave.

### Comprobante interno (`/sales/:id/receipt`)

| #   | Método y ruta                          | Permiso                    | Clave                               | Cuerpo                                                               | Respuesta                                         | Errores              |
| --- | -------------------------------------- | -------------------------- | ----------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------- | -------------------- |
| V5  | `GET /sales/:id/receipt`               | igual que `GET /sales/:id` | no                                  | —                                                                    | `200 { data: saleReceipt }`                       | `404`                |
| V6  | `POST /sales/:id/receipt/print-events` | igual que `GET /sales/:id` | opcional (la web **debe** enviarla) | `receiptPrintInputSchema`: `{ format }` (`58mm`, `80mm`, `A5`, `A4`) | `201 { data: { copyNumber, isCopy, printedAt } }` | `404`; `400` formato |

- `saleReceipt` (`saleReceiptSchema`): `saleId`, `number`, `soldAt`, `currency: 'BOB'`,
  `items [{ sku, productName, variantLabel, quantity, unitPrice, lineTotal }]`, `total`,
  `payments [{ methodName, amount, tendered, changeGiven }]` (**sin** referencia), `seller { name }` o
  `null` (según `receiptShowSeller`, D-04), `business { tradeName, address, phone, taxId }` (datos
  **vigentes**, D-08) y `printCount`. Se arma desde las filas inmutables de la venta: cambiar después
  precios, nombres o medios no lo altera. Leerlo no escribe nada. Sin costos.
- Leyendas y formatos para la web (`@joyeria/shared`): `RECEIPT_TITLE` («Comprobante interno»),
  `RECEIPT_NOT_FISCAL_LEGEND` («No válido como factura fiscal»), `RECEIPT_COPY_LEGEND` («COPIA»),
  `RECEIPT_FORMATS`, `DEFAULT_RECEIPT_FORMAT` (`A4`).
- `print-events` acepta `Idempotency-Key` **opcional**, y el cliente web **debe enviarla siempre**
  (una por pulsación de «Imprimir», reutilizada en reintentos): con la misma clave, un doble clic o un
  reintento de red devuelve el mismo evento (`200` + `Idempotent-Replay: true`) en vez de registrar una
  «COPIA» falsa. Sin clave, cada llamada registra una impresión más.
- `print-events` registra la **solicitud** de impresión (append-only) y la audita
  (`sale.receipt_printed` con `{ format, copyNumber }`). La primera es el original (`isCopy: false`); desde
  la segunda, `isCopy: true` → imprimir «COPIA». Llamarlo **antes** de `window.print()`; si falla, no
  imprimir. Imprimir no crea ni modifica ventas.

### Cambio de pieza de una venta (`/sale-exchanges`, ADR-026)

Política de la tienda (2026-11-14): **no hay devoluciones; solo cambio de pieza** por otra de **igual o
mayor precio**, con el comprobante de la venta y sin plazo. La diferencia se cobra en la caja abierta.
La venta original **no se modifica** (DEC-V07). Ninguna respuesta contiene costos.

| #   | Método y ruta                     | Permiso                                              | Cuerpo / consulta                                                                                                                                            | Respuesta                                                              |
| --- | --------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| C1  | `GET /sale-exchanges/lookup`      | `sales:exchange`                                     | `?number=` (número de la venta, sin `VTA-`)                                                                                                                  | `200 { data: lookup }`; `404` si no existe                             |
| C2  | `POST /sale-exchanges`            | `sales:exchange` + cabecera `Idempotency-Key` (obl.) | `createSaleExchangeSchema`: `{ saleId, sourceItemId` **o** `sourceExchangeId, deliveredVariantId, quantity, expectedDeliveredUnitPrice, payments[], note? }` | `201 { data: exchange }`; repetición `200` + `Idempotent-Replay: true` |
| C3  | `GET /sale-exchanges`             | `sales:exchange`, `sales:read` o `sales:read-all`    | `?page&pageSize&from&to&number&saleId&cashSessionId`                                                                                                         | `200 { data: summary[], meta }`                                        |
| C4  | `GET /sale-exchanges/:id`         | ídem                                                 | —                                                                                                                                                            | `200 { data: exchange }`; ajeno/inexistente `404`                      |
| C5  | `GET /sale-exchanges/:id/receipt` | ídem                                                 | —                                                                                                                                                            | `200 { data: receipt }` (sin costos ni referencias)                    |

- `lookup`: `{ saleId, number, soldAt, holdings[] }`. Cada `holding` es lo que el cliente conserva y se
  puede cambiar: `origin` (`SALE` = línea de la venta, `EXCHANGE` = pieza entregada en un cambio
  anterior), `sourceItemId` o `sourceExchangeId`, `variantId`, `sku`, `productName`, `variantLabel`,
  `remaining` (unidades por cambiar) y `creditUnitPrice` (lo que pagó por cada una). Cualquiera con
  `sales:exchange` puede buscar por número (no se limita a sus ventas); no devuelve pagos ni costos.
- `POST`: el **crédito** es `creditUnitPrice` del `holding`; la diferencia es
  `quantity × (precio vigente de la pieza nueva − crédito)` y **nunca negativa**. `payments` debe sumar
  exactamente la diferencia (vacío si es 0). El efectivo exige `tendered` (vuelto = recibido − aplicado);
  QR y transferencia no. Se exige una **caja abierta** y el cobro entra a esa caja.
- Efecto atómico: dos movimientos del libro (`EXCHANGE_IN` la devuelta, `EXCHANGE_OUT` la entregada,
  `reference_type = EXCHANGE`), el cambio, sus pagos y la auditoría `sale_exchange.created`.
- `exchange`: `id`, `number` (`CMB-000001`), `saleId`, `saleNumber`, `createdAt`, `sellerId`,
  `sellerName`, `cashSessionId`, `cashSessionNumber`, `returned` y `delivered`
  (`{ variantId, sku, productName, variantLabel }`), `quantity`, `creditUnitPrice`,
  `deliveredUnitPrice`, `difference`, `payments[]`, `changeGiven`, `note`.
- Visibilidad (C3 a C5): `sales:read-all` ve todos; el resto, los que hizo o los de sus ventas.
- Errores nuevos: `EXCHANGE_CHEAPER_NOT_ALLOWED` (422, `details: { creditUnitPrice, deliveredUnitPrice }`),
  `EXCHANGE_QUANTITY_EXCEEDED` (422, `details: { remaining, requested }`), `EXCHANGE_SAME_PIECE` (422);
  además `PRICE_CHANGED`, `INSUFFICIENT_STOCK`, `VARIANT_NOT_SELLABLE`, `PAYMENT_MISMATCH` y
  `CASH_SESSION_REQUIRED`. Un cambio registrado **no se edita ni se borra** (sin PATCH, PUT ni DELETE).
- `POST /inventory/exchanges` (ADR-019) sigue existiendo solo para el Administrador y el Responsable
  como herramienta de **inventario** (sin venta, sin precio y sin caja); el cambio en el mostrador usa
  `/sale-exchanges`.

### Empaques (`/packaging`, ADR-027)

| Método y ruta                     | Permiso                                                      | Cuerpo o consulta                                                                    | Respuesta                                        |
| --------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------ |
| `GET /packaging`                  | uno de `sales:create`, `packaging:manage`, `settings:manage` | `includeInactive=true` para ver también los desactivados                             | `200 { data: [packagingItem] }`                  |
| `POST /packaging`                 | `settings:manage` (solo Administrador)                       | `{ name, unitCost, minStock? }`; nombre repetido (sin distinguir mayúsculas) → `409` | `201 { data: packagingItem }`                    |
| `PATCH /packaging/:id`            | `settings:manage`                                            | `{ name?, unitCost?, minStock?, isActive? }` (no se borra: se desactiva)             | `200 { data: packagingItem }`                    |
| `POST /packaging/:id/entries`     | `packaging:manage`                                           | `{ quantity (1..100000), note? }`; `Idempotency-Key` opcional                        | `201 { data: packagingItem }` (`200` repetición) |
| `POST /packaging/:id/corrections` | `packaging:manage`                                           | `{ countedStock (≥ 0), reason (≥ 3) }`; igual al stock actual → `422`                | `201 { data: packagingItem }` (`200` repetición) |
| `GET /packaging/:id/movements`    | uno de `packaging:manage`, `settings:manage`                 | `page`, `pageSize`                                                                   | `200 { data: [packagingMovement], meta }`        |

- `packagingItem`: `id`, `name`, `unitCost` (**`null` sin `costs:read`**), `stock`, `minStock`,
  `lowStock` (stock ≤ mínimo con mínimo > 0), `isActive`.
- `packagingMovement`: `id`, `type` (`ENTRY`, `CORRECTION`, `SALE`, `SALE_ADDED`), `quantity` (con
  signo), `balanceBefore`, `balanceAfter`, `unitCost` (`null` sin `costs:read`), `saleId`,
  `saleNumber`, `note`, `userName`, `createdAt`.
- Auditoría: `packaging_item.created|updated|activated|deactivated`, `packaging.entry`,
  `packaging.correction`.

### Reporte de empaques y ganancia real (`/reports/profit`, ADR-027)

Exigen `sales-reports:read` **y** `costs:read` (Administrador y Responsable). `from` y `to`
(obligatorios) son días de La Paz, ambos inclusive.

| Método y ruta                    | Consulta                         | Respuesta                                                                    |
| -------------------------------- | -------------------------------- | ---------------------------------------------------------------------------- |
| `GET /reports/profit`            | `from`, `to`                     | `200 { data: { from, to, totals, byPackaging, bySeller } }`                  |
| `GET /reports/profit/rows`       | `from`, `to`, `page`, `pageSize` | `200 { data: [profitReportRow], meta }`, más recientes primero               |
| `GET /reports/profit/export.csv` | `from`, `to`                     | CSV del detalle (mismo formato que P-44); auditoría `report.profit_exported` |

- **Ganancia real = ingreso − costo de joyas − empaques.** Venta: ingreso = total; costo = Σ cantidad
  × costo al vender; empaques = Σ unidades × costo guardado en cada entrega (también los agregados
  después). Cambio de pieza (fila aparte, en su fecha): ingreso = diferencia cobrada; costo =
  cantidad × (costo de la entregada − costo de la devuelta); sin empaques.
- `totals`: `salesCount`, `salesTotal`, `exchangesCount`, `exchangesDifference`, `revenue`,
  `jewelryCost`, `packagingCost`, `realProfit`, `missingCostCount` (filas con alguna pieza de costo 0).
- `byPackaging [{ itemId, name, quantity, cost }]`; `bySeller [{ sellerId, sellerName, salesCount,
exchangesCount, revenue, jewelryCost, packagingCost, realProfit }]`.
- `profitReportRow`: `kind` (`SALE`/`EXCHANGE`), `id`, `number`, `at`, `sellerName`, `saleId`,
  `saleNumber`, `revenue`, `jewelryCost`, `packagingCost`, `realProfit`, `packaging [{ name,
quantity }]`, `missingCost`.

### Incidencias de venta (`/sale-incidents`)

Solo trazabilidad (D-10, X-1): **no modifican la venta, el stock, los pagos ni la caja**. Lo resuelto
se hace fuera del sistema y se describe al cerrar.

| #   | Método y ruta                    | Permiso                  | Clave       | Cuerpo o consulta                                                                                 | Respuesta                                                   | Errores                                  |
| --- | -------------------------------- | ------------------------ | ----------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------- |
| N1  | `POST /sale-incidents`           | `sales-incidents:report` | **exigida** | `createSaleIncidentSchema`: `{ kind, description (10..1000), saleNumber? }`                       | `201 { data: saleIncident }` (`200` si es repetición)       | `404` si la venta no existe o es ajena   |
| N2  | `GET /sale-incidents`            | `sales-incidents:manage` | no          | `saleIncidentListQuerySchema`: `page`, `pageSize`, `status` (`all`/`OPEN`/`CLOSED`), `from`, `to` | `200 { data: [saleIncident], meta }`, más recientes primero | —                                        |
| N3  | `GET /sale-incidents/:id`        | `sales-incidents:manage` | no          | —                                                                                                 | `200 { data: saleIncident }`                                | `404`                                    |
| N4  | `POST /sale-incidents/:id/close` | `sales-incidents:manage` | no          | `closeSaleIncidentSchema`: `{ resolution (10..1000) }`                                            | `200 { data: saleIncident }`                                | `404`; `409 CONFLICT` si ya está cerrada |

- `kind`: `WRONG_SALE`, `WRONG_PAYMENT`, `DUPLICATE`, `OTHER` (D-11). `saleNumber` es el entero de
  `VTA-000123`; quien no tiene `sales:read-all` solo puede referir ventas propias (ajena → `404`).
- Claves como `amount`, `quantity`, `variantId` o `refund` → `400`.
- `saleIncident`: `id`, `number` (`INC-000001`), `kind`, `description`, `status`, `sale { id, number }`
  o `null`, `reportedBy { id, name }`, `reportedAt`, `resolution`, `resolvedBy`, `resolvedAt`.
- Quien reporta recibe el alta pero no lista incidencias; solo el Administrador las ve y las cierra.
- Auditoría: `sale_incident.reported`, `sale_incident.closed`.

### Datos del negocio (`/settings/business`)

| #   | Método y ruta            | Permiso                                | Cuerpo                                                                                                                      | Respuesta                        |
| --- | ------------------------ | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| S1  | `GET /settings/business` | `settings:manage` (solo Administrador) | —                                                                                                                           | `200 { data: businessSettings }` |
| S2  | `PUT /settings/business` | `settings:manage` (solo Administrador) | `updateBusinessSettingsSchema`: `{ tradeName (1..120), address? (≤ 200), phone? (≤ 40), taxId? (≤ 20), receiptShowSeller }` | `200 { data: businessSettings }` |

- `businessSettings`: `tradeName`, `address`, `phone`, `taxId`, `receiptShowSeller`, `updatedAt` y
  `updatedBy { id, name }` (`null` mientras nadie lo haya editado). `PUT` reemplaza todo: un campo
  opcional ausente, vacío o `null` queda en `null`. El logo se gestiona aparte (ver abajo).
- Valores provisionales (D-07): «Joyería Sole», sin dirección, teléfono ni NIT, sin vendedor impreso.
- Auditoría: `business_settings.updated` con antes/después.

**Logo y leyenda del comprobante (ADR-026).** `receiptFooterNote` (≤ 300; vacía = sin leyenda) viaja en
`PUT /settings/business`; por defecto es la política de la tienda: «No se aceptan devoluciones. Solo se
realizan cambios de pieza presentando este comprobante.» El logo tiene sus propias rutas:

| #   | Método y ruta                    | Permiso                                                              | Cuerpo                                       | Respuesta                                         |
| --- | -------------------------------- | -------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------- |
| S3  | `PUT /settings/business/logo`    | `settings:manage` (solo Administrador)                               | `multipart/form-data`, campo `file` (≤ 2 MB) | `200 { data: businessSettings }`                  |
| S4  | `GET /settings/business/logo`    | `settings:manage`, `sales:read`, `sales:read-all` o `sales:exchange` | —                                            | imagen `image/webp` (ETag; `304`); `404` sin logo |
| S5  | `DELETE /settings/business/logo` | `settings:manage` (solo Administrador)                               | —                                            | `200 { data: businessSettings }`; `404` sin logo  |

- `businessSettings.logo`: `{ sha256, width, height, sizeBytes, updatedAt }` o `null`. Los
  comprobantes (`business.logoSha256`, `business.footerNote`) usan la huella como versión de la URL.
- El archivo se valida por su **contenido** (JPEG, PNG o WebP; un SVG, un PDF o un ejecutable
  renombrado dan `400`), se reduce a 600 × 300 px como máximo (sin ampliar), se **re-codifica como
  WebP** (sin EXIF ni contenido incrustado) y se guarda en PostgreSQL. Más de 2 MB → `413`.
- Auditoría: `business_logo.updated` (sin los bytes) y `business_logo.removed`.

## Cómo agregar un endpoint

Ver la skill `.claude/skills/api-development/SKILL.md`. Resumen:

```ts
app.post(
  '/',
  {
    preValidation: app.requirePermission(PERMISSIONS.SUPPLIERS_MANAGE),
    schema: { body: createSupplierSchema, response: { 201: z.object({ data: supplierSchema }) } },
  },
  async (request, reply) => {
    const supplier = await service.create(request.body, request); // service escribe auditoría
    return reply.status(201).send({ data: supplier });
  },
);
```

La autorización se declara en `preValidation` y **no** en `preHandler`: Fastify valida el cuerpo antes del
`preHandler`, así que quien no tiene sesión o permiso recibiría un 400 con el detalle del esquema en lugar de
401/403. La prueba `security-hardening.test.ts` enumera todas las rutas y falla si alguna queda sin guarda.

## Roles y permisos (P-46)

Gestión de roles por pantalla, autorizada el 2026-11-10. Los permisos siguen definidos en código
(`packages/shared/src/permissions.ts`); por pantalla solo se agrupan en roles.

| Método | Ruta                 | Auth           | Descripción                                                                                                                                                                              |
| ------ | -------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/roles`             | `roles:read`   | `{ data: [{ id, code, name, description, isSystem, permissions, lockedPermissions, userCount }] }`: roles de sistema primero; `userCount` cuenta usuarios activos e inactivos            |
| GET    | `/roles/permissions` | `roles:read`   | Catálogo agrupado por área: `[{ code, label, permissions: [{ code, description }] }]` (textos en español; un recurso nuevo sin área cae en «Otros»)                                      |
| POST   | `/roles`             | `roles:manage` | `{ name, description?, permissions[] }` → `201`. Código generado `CUSTOM_<NOMBRE>` (sufijo `_2`… si se repite); nombre único sin distinguir mayúsculas (`409`); auditoría `role.created` |
| PATCH  | `/roles/:id`         | `roles:manage` | `{ name?, description?, permissions? }` (al menos uno). `permissions` reemplaza la lista completa. Auditoría `role.updated` con antes/después                                            |
| DELETE | `/roles/:id`         | `roles:manage` | `204`. Solo roles personalizados **sin usuarios** (activos o inactivos); auditoría `role.deleted` con el estado anterior completo                                                        |

Validación (`400`): permisos que no están en el catálogo, repetidos o lista vacía; nombre vacío o de más
de 100 caracteres; descripción de más de 500 (vacía = `null`); `id` que no es UUID.

Salvaguardas:

- **Administrador (`ADMIN`) inmutable:** no pierde permisos, no se renombra ni cambia su descripción y
  no se elimina (`422`). Como además `PUT /users/:id/roles` y `PATCH /users/:id` protegen al último
  administrador activo, el sistema nunca queda sin un administrador activo con todos los permisos.
- **Otros roles de sistema** (Responsable de inventario, Vendedor): no se renombran, no cambian su
  descripción, no se eliminan y **no pierden sus permisos base** del seed (`lockedPermissions`, `422`);
  sí admiten permisos adicionales. Así el seed idempotente no deshace nada hecho por pantalla.
- **Nadie concede lo que no tiene** (`403`): quien administra roles sin tener un permiso no puede
  agregarlo a ningún rol, ni al suyo.
- Un rol con usuarios no se elimina (`422`); `404` si no existe.
- Los permisos se leen en **cada petición** (sin caché): un cambio rige desde la siguiente petición de
  cada usuario del rol, sin cerrar su sesión.
- Las altas, ediciones y bajas se serializan con un bloqueo de aviso (advisory) de la transacción, y la
  fila del rol se bloquea (`FOR UPDATE`) para que una asignación simultánea no deje un rol eliminado con
  usuarios.

## Exportaciones CSV (reportes mínimos, P-44)

Dos reportes mínimos al cierre de la Fase 1 (respuesta D1 del 2026-11-09): **saldos** y **movimientos**.
Ambos exigen `inventory:read`, se descargan como adjunto y se **transmiten por lotes de 1000 filas**
(nunca se carga el resultado completo en memoria).

| Aspecto       | Valor                                                                                                                                                                                                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cabeceras     | `Content-Type: text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="inventario-AAAA-MM-DD.csv"` (o `movimientos-…`; fecha de La Paz), `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `X-Export-Rows: N` (filas de datos, sin contar la cabecera)       |
| Codificación  | UTF-8 **con BOM** (`EF BB BF`): Excel en Windows reconoce los acentos                                                                                                                                                                                                                  |
| Separador     | **`;`** (punto y coma): es el separador de listas de Excel con configuración regional en español (Bolivia, España…); con «,» Excel abriría todo en una sola columna. Fin de línea CRLF; las celdas con `;`, comillas o saltos de línea van entre comillas dobles (comillas duplicadas) |
| Números       | **Punto decimal estándar y sin separador de miles** (`12.5000`, `300.00`, `-3`): no depende del idioma del equipo. Si Excel en español no los reconoce como número, importar con _Datos → Desde texto/CSV_ eligiendo «Punto» como separador decimal                                    |
| Fechas        | `AAAA-MM-DD HH:MM:SS` en hora de La Paz (UTC-4)                                                                                                                                                                                                                                        |
| Tope          | **50.000 filas** (`CSV_EXPORT_MAX_ROWS`). Si los filtros devuelven más: `422 BUSINESS_RULE_VIOLATION` con un mensaje que pide acotarlos, sin auditoría ni archivo parcial                                                                                                              |
| Límite de uso | 20 exportaciones por minuto y por IP (rate limit propio de la ruta)                                                                                                                                                                                                                    |
| Fórmulas      | Todo texto que empiece por `=`, `+`, `-`, `@`, tabulación, retorno de carro o salto de línea (también tras espacios) se prefija con apóstrofe `'`; ver [SECURITY.md](../security/SECURITY.md#inyección-de-fórmulas-en-csv)                                                             |
| Auditoría     | Antes de transmitir, en **una transacción** con el conteo y el tope: `inventory.export_balances` / `inventory.export_movements` (`userId`, IP, `metadata`: `format`, `filters`, `rows` y, en saldos, `includesCosts`). Sin registro no hay descarga                                    |

### `GET /inventory/export.csv`

Query: `q` (búsqueda por producto, SKU o código de barras, ≤ 100) y `level` (`all` | `OUT` | `LOW` | `OK`,
por defecto `all`). Filas ordenadas por producto y SKU. Incluye las variantes activas **y** las
inactivas con saldo distinto de cero (para que el valor del inventario no deje piezas físicas fuera);
no incluye las inactivas sin saldo.

Columnas: `SKU`, `Código de barras`, `Producto`, `Variante / atributos` (la etiqueta de la variante),
`Categoría` (ruta «Joyas > Anillos»), `Saldo`, `Stock mínimo`, `Nivel de stock` (Sin stock / Bajo mínimo /
Disponible), `Estado de la variante` (Activa / Inactiva).

**Solo con `costs:read`** se agregan `Costo unitario vigente (Bs)` (`cost_price`, 4 decimales) y
`Valor a costo vigente (Bs)` (= costo vigente × saldo **a la fecha de exportación**, 2 decimales). Sin
ese permiso **las columnas no existen** y los costos ni siquiera se consultan en la base; ningún
parámetro los activa (`includeCosts` y similares se ignoran). Valoración a precio de venta y corte a
una fecha anterior: sin decidir, no implementados.

### `GET /inventory/movements/export.csv`

Query (todo opcional, igual que `GET /inventory/movements`): `from` y `to` (`AAAA-MM-DD`, día de La Paz,
ambos inclusivos; `from` ≤ `to`), `type` (tipo de movimiento), `variantId` y `productId` (UUID). Orden:
del más reciente al más antiguo. Se fija el último `id` visible al empezar (el libro es de solo anexar):
las filas auditadas son exactamente las transmitidas.

Columnas: `ID del movimiento`, `Fecha y hora (La Paz)`, `Tipo` (en español), `Código de tipo`, `SKU`,
`Producto`, `Variante / atributos`, `Cantidad (con signo)`, `Saldo anterior`, `Saldo posterior`, `Motivo`,
`Observaciones` (solo con `inventory:adjust`, `stock-entries:read` o `audit:read`, igual que `notes` del
listado; sin ellos la columna no existe) y `Usuario` (nombre). Regla D-02/M-1: en los movimientos `SALE`
de **otro** vendedor, `Usuario` va vacío salvo que se tenga `sales:read-all`. Este CSV no lleva costos.
