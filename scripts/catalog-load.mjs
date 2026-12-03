// Carga única del catálogo extraído de los PDF a través de la API (ver docs/deployment/CARGA-CATALOGO.md).
//
//   npm run catalog:load -- --url http://localhost:8080                 (simulación: no crea nada)
//   npm run catalog:load -- --url http://localhost:8080 --apply         (crea lo que falte)
//
// Credenciales de un Administrador en variables de entorno (nunca en la línea de comandos):
//   CATALOG_LOAD_EMAIL y CATALOG_LOAD_PASSWORD
// Opciones: --file <json> (por defecto el de docs/business/catalogo-2026) · --report <archivo> ·
//   --images <carpeta> con <id de registro>.jpg (recortes de los PDF): se suben como portada.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildPlan, runLoad } from './catalog-load-core.mjs';

const root = path.resolve(import.meta.dirname, '..');

function parseArgs(argv) {
  const args = {
    file: path.join(root, 'docs/business/catalogo-2026/productos_catalogo.json'),
    url: 'http://localhost:8080',
    apply: false,
    report: null,
    images: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apply') args.apply = true;
    else if (arg === '--file') args.file = path.resolve(argv[++index] ?? '');
    else if (arg === '--url') args.url = (argv[++index] ?? '').replace(/\/+$/, '');
    else if (arg === '--report') args.report = path.resolve(argv[++index] ?? '');
    else if (arg === '--images') args.images = path.resolve(argv[++index] ?? '');
    else throw new Error(`Opción desconocida: ${arg}`);
  }
  return args;
}

const print = (line) =>
  process.stdout.write(`${line}
`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Cliente HTTP con la cookie de sesión, ritmo pausado y reintento ante el límite de peticiones (429). */
function httpClient(baseUrl) {
  let cookie = '';
  let last = 0;
  let lastUpload = 0;
  const MIN_INTERVAL_MS = 220; // ~270 peticiones por minuto: por debajo del límite por defecto (300).
  const MIN_UPLOAD_INTERVAL_MS = 1600; // ~37 fotos por minuto: la API admite 40 por minuto.

  async function send(method, urlPath, init, isUpload) {
    for (let attempt = 1; ; attempt += 1) {
      const wait = Math.max(
        last + MIN_INTERVAL_MS - Date.now(),
        isUpload ? lastUpload + MIN_UPLOAD_INTERVAL_MS - Date.now() : 0,
      );
      if (wait > 0) await sleep(wait);
      last = Date.now();
      if (isUpload) lastUpload = last;
      const { headers, body } = init(); // el cuerpo se arma en cada intento (FormData no se reusa)
      const response = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: { ...(cookie && { cookie }), ...headers },
        ...(body !== undefined && { body }),
      });
      const setCookies = response.headers.getSetCookie();
      if (setCookies.length > 0) cookie = setCookies.map((value) => value.split(';')[0]).join('; ');
      if (response.status === 429 && attempt < 8) {
        const retryAfter = Number(response.headers.get('retry-after')) || 10;
        await sleep(retryAfter * 1000);
        continue;
      }
      const text = await response.text();
      let parsed;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = { error: { message: text.slice(0, 200) } };
      }
      return { status: response.status, body: parsed };
    }
  }

  return {
    request(method, urlPath, body) {
      return send(
        method,
        urlPath,
        () =>
          body === undefined
            ? { headers: {} }
            : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
        false,
      );
    },
    upload(urlPath, file) {
      return send(
        'POST',
        urlPath,
        () => {
          const form = new FormData();
          form.append('file', new Blob([file.bytes], { type: file.type }), file.name);
          return { headers: {}, body: form };
        },
        true,
      );
    },
  };
}

/** Foto de portada de un producto: el recorte del primer registro del PDF que tenga imagen. */
function photoFinder(dir) {
  return (product) => {
    for (const recordId of product.recordIds) {
      const file = path.join(dir, `${recordId}.jpg`);
      if (existsSync(file)) {
        return { name: `${recordId}.jpg`, type: 'image/jpeg', bytes: readFileSync(file) };
      }
    }
    return null;
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const email = process.env.CATALOG_LOAD_EMAIL;
  const password = process.env.CATALOG_LOAD_PASSWORD;
  if (!email || !password) {
    throw new Error('Defina CATALOG_LOAD_EMAIL y CATALOG_LOAD_PASSWORD (un usuario Administrador)');
  }
  const data = JSON.parse(readFileSync(args.file, 'utf8'));
  const plan = buildPlan(data.items);
  print(
    `Plan: ${plan.products.length} productos, ` +
      `${plan.products.reduce((sum, product) => sum + product.variants.length, 0)} variantes, ` +
      `${plan.skipped.length} registros repetidos omitidos, ` +
      `${plan.products.filter((product) => product.profileIncomplete).length} fichas para revisar.`,
  );

  const client = httpClient(args.url);
  const login = await client.request('POST', '/api/v1/auth/login', { email, password });
  if (login.status !== 200) {
    throw new Error(
      `No se pudo iniciar sesión (${login.status}): ${login.body?.error?.message ?? ''}`,
    );
  }
  print(
    args.apply ? `CARGANDO en ${args.url} …` : `SIMULACIÓN contra ${args.url} (no se crea nada)`,
  );
  if (args.images && !existsSync(args.images))
    throw new Error(`No existe la carpeta de fotos: ${args.images}`);
  const report = await runLoad(plan, client, {
    apply: args.apply,
    log: print,
    photoFor: args.images ? photoFinder(args.images) : null,
  });
  await client.request('POST', '/api/v1/auth/logout');

  const verb = args.apply ? 'Creado' : 'Se crearía';
  print(
    `${verb}: ${report.created.categories} categorías, ${report.created.attributes} atributos, ` +
      `${report.created.options} valores de lista, ${report.created.products} productos, ` +
      `${report.created.variants} variantes.`,
  );
  print(
    `Ya existían: ${report.existing.products} productos (${report.existing.variants} variantes). ` +
      `Errores: ${report.errors.length}.`,
  );
  if (args.images) {
    print(
      `Fotos: ${report.created.photos} ${args.apply ? 'subidas' : 'por subir'}, ` +
        `${report.existing.photos} productos ya tenían foto, ${report.withoutPhoto.length} sin recorte.`,
    );
  }
  const reportPath =
    args.report ??
    path.join(process.cwd(), `carga-catalogo-${args.apply ? 'resultado' : 'simulacion'}.json`);
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  print(`Detalle por producto (SKU asignados y errores): ${reportPath}`);
  if (report.errors.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
