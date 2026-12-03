# Carga única del catálogo de los PDF

El 2026-12-02 el responsable pidió cargar los productos de los catálogos PDF (ANILLOS, ARETES, CHARMS,
COLLARES, DIJES y PULSERAS). Para eso se revisó la decisión P-45: la carga ya no es solo manual.
Se hace **una vez** con un script que usa la API normal.

- No es un importador de la aplicación y no agrega pantallas.
- Los datos están en [docs/business/catalogo-2026](../business/catalogo-2026/RESUMEN.md). Ahí también
  están el resumen, los conteos y las ambigüedades encontradas.

## Qué hace y qué no

- **Crea categorías** (Anillos, Aretes, Charms, Collares, Dijes, Pulseras y Joyeros) si no existen.
- **Crea los valores de lista** que falten (material, acabado, colección, color, longitud, tamaño) y
  dos atributos nuevos, **Inicial** y **Diseño**, que se usan como ejes de variante.
- **Crea 1.293 productos con 1.331 variantes** por los mismos endpoints que usa la pantalla:
  - el SKU es el correlativo `SKU-000001`;
  - el precio de venta del catálogo queda como **precio inicial** en el historial de precios;
  - cada alta queda en la **auditoría** a nombre del usuario que ejecuta la carga.
- **No crea stock ni costos:** todas las piezas quedan con stock 0 y costo 0. El stock entra después
  por ingresos o por stock inicial, como siempre.
- **No crea códigos de barras:** los PDF no traen ninguno. Se asignan o se generan desde la ficha.
- **Omite los 34 registros repetidos** del catálogo, por ejemplo el joyero que aparece al final de
  cinco PDF.
- **Las 75 fichas con avisos quedan como «ficha incompleta»** (filtro «Incompletas» en Productos). El
  aviso está en la descripción, en la línea «Revisar: …». Ejemplos:
  - precio ilegible;
  - collar rotulado como pulsera;
  - mismo nombre con otro precio;
  - posible pieza repetida.
- **Nombres tal como el catálogo, con la palabra «Pandora».** Cuando dos piezas de la misma categoría
  tienen el mismo nombre, se agrega su frase, por ejemplo `Corazón «AMIGAS POR SIEMPRE»`. Si con eso no
  alcanza, se agrega la página.
- **Sube la foto de portada de cada producto** si se indica `--images <carpeta>`. La carpeta tiene un
  recorte por pieza, sacado de las fotos de los PDF y llamado con el id del registro
  (`SOLE-0001.jpg` … `SOLE-1365.jpg`). Cada foto muestra la pieza entera, centrada y con margen. Solo se
  sube a los productos que todavía no tienen fotos, así que al repetir la carga no se duplican.
- **Se puede repetir sin duplicar.** Un producto que ya existe con el mismo nombre en la misma
  categoría no se vuelve a crear, y solo se agregan las variantes que le falten. Si la carga se corta a
  la mitad, se vuelve a ejecutar.

## Cómo se ejecuta

Requisitos:

- La aplicación debe estar funcionando: la PC de la tienda en `http://localhost:8080` o la URL del
  hosting.
- Se necesita un usuario **Administrador**. Las credenciales se pasan como variables de entorno de la
  sesión de PowerShell, nunca en la línea de comandos. Al terminar se borran.

1. **Respaldo antes de cargar** (en la PC de la tienda):

   ```powershell
   npm run backup
   ```

2. **Credenciales** solo para esta ventana de PowerShell:

   ```powershell
   $env:CATALOG_LOAD_EMAIL = 'correo-del-administrador'
   ```

   ```powershell
   $env:CATALOG_LOAD_PASSWORD = [System.Net.NetworkCredential]::new('', (Read-Host 'Clave' -AsSecureString)).Password
   ```

3. **Simulación** (no crea nada; informa qué crearía y qué ya existe):

   ```powershell
   npm run catalog:load -- --url http://localhost:8080
   ```

4. **Carga real.** Sin fotos tarda entre 6 y 10 minutos, porque respeta el límite de 300 peticiones
   por minuto:

   ```powershell
   npm run catalog:load -- --url http://localhost:8080 --apply
   ```

   Con fotos se agregan unos 35 minutos, porque la API admite 40 fotos por minuto. Se indica la carpeta
   de los recortes (está en la PC donde se hizo la extracción y no se versiona):

   ```powershell
   npm run catalog:load -- --url http://localhost:8080 --apply --images C:\ruta\a\imagenes
   ```

   Conviene pasar `--images` también en la simulación: así informa cuántas fotos subiría y qué
   productos no tienen recorte.

5. **Borrar las credenciales** de la sesión:

   ```powershell
   Remove-Item Env:CATALOG_LOAD_EMAIL, Env:CATALOG_LOAD_PASSWORD
   ```

Cada ejecución deja un informe en la carpeta actual:

- `carga-catalogo-simulacion.json` después de la simulación;
- `carga-catalogo-resultado.json` después de la carga real.

El informe incluye, por producto, los registros del PDF de los que viene, el id del producto, los SKU
asignados y los errores. La consola muestra el total de lo creado.

Si algún producto falla porque la API lo rechaza, el script sigue con los demás, lo anota en
`errors` del informe y termina con código 1. Corrija el dato y vuelva a ejecutar.

## Después de cargar

1. En **Productos**, filtre por **Incompletas** y revise las 75 fichas marcadas. La lista con el
   motivo de cada una está en [REVISION-FICHAS.md](../business/catalogo-2026/REVISION-FICHAS.md).
   Cuando cada una esté bien, quite la marca de ficha incompleta.
2. La pieza **Libra** (Dijes) quedó sin precio porque el PDF no se lee. Aparece con el filtro «Sin
   precio».
3. Cargue el stock real con ingresos o stock inicial. Si la carga fue sin `--images`, suba las fotos
   desde cada ficha o vuelva a ejecutar la carga con `--images`.
4. Siguen pendientes de decisión (ver [PENDIENTES.md](../business/PENDIENTES.md), P-48 y P-49):
   - el recargo de Bs.30 por talla en pulseras;
   - las ambigüedades del catálogo.

## Ejecución en Render (2026-12-03)

Se ejecutó una vez contra la prueba en la nube (Render + Neon), por pedido del usuario:

1. Respaldo de la base con `pg_dump` (fuera del repositorio) antes de tocar nada.
2. Se vació la base salvo el usuario Administrador, los roles y permisos, los datos del negocio y el
   logo. Después se corrió el seed estructural sin `SEED_ADMIN_*`.
3. Simulación con `--images`: 1.293 productos, 1.331 variantes y 1.293 fotos por subir, sin errores.
4. `--apply --images`: Render devolvió un 520 en un producto, que no llegó a crearse. Una segunda
   ejecución lo creó con su foto y no duplicó nada.

Resultado comprobado en la base: 1.293 productos, 1.331 variantes, 75 fichas incompletas, 1.293
portadas, 7 categorías, 1.330 precios iniciales (Libra sin precio) y ningún movimiento de stock. La
base pasó a ocupar 59 MB.

## Código y pruebas

- `scripts/catalog-load.mjs` lee los argumentos, inicia sesión y hace las llamadas HTTP con pausa y
  reintento ante el código 429.
- `scripts/catalog-load-core.mjs` tiene dos partes:
  - el **plan**, que es puro y está en las pruebas unitarias `catalog-load-core.test.ts`;
  - la **ejecución** contra la API, que está en las pruebas de integración `catalog-load.test.ts`.
- Las pruebas de integración cubren la simulación, la carga, la re-ejecución sin duplicar, los casos
  401, 403 y 400, verifican que no se crea stock y que la foto de portada se sube una sola vez.
