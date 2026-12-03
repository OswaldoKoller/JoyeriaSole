// Núcleo de la CARGA ÚNICA del catálogo extraído de los PDF (P-45 revisada el 2026-12-02).
// - `buildPlan`: convierte los registros del JSON en un plan (categorías, valores de lista,
//   productos y variantes) sin tocar la red. Es puro y lo prueban las pruebas unitarias.
// - `runLoad`: ejecuta el plan contra la API usando un `client` inyectado (fetch en
//   `scripts/catalog-load.mjs`, `app.inject` en las pruebas de integración). Todo pasa por los
//   endpoints normales: SKU correlativo, precio inicial en el historial y auditoría.
// No crea stock ni costos: las piezas entran con stock 0; el stock llega por ingresos o stock inicial.

/** Categoría del sistema para cada categoría del JSON. */
export const CATEGORY_NAMES = {
  anillos: 'Anillos',
  aretes: 'Aretes',
  charms: 'Charms',
  collares: 'Collares',
  dijes: 'Dijes',
  pulseras: 'Pulseras',
  'joyeros/estuches': 'Joyeros',
};

/** Clave de variante del JSON → código de atributo del sistema (eje de variante). */
export const AXIS_CODES = {
  largo: 'longitud',
  talla: 'tamano',
  color: 'color',
  inicial: 'inicial',
  modelo: 'diseno',
};

/** Atributos que la carga crea si no existen (no están en el seed base). */
export const EXTRA_ATTRIBUTES = [
  { code: 'inicial', name: 'Inicial', dataType: 'OPTION', suggestedUse: 'VARIANT_AXIS' },
  { code: 'diseno', name: 'Diseño', dataType: 'OPTION', suggestedUse: 'VARIANT_AXIS' },
];

/** Atributos del seed base que la carga necesita. */
export const REQUIRED_ATTRIBUTES = [
  'material',
  'acabado',
  'coleccion',
  'color',
  'longitud',
  'tamano',
  'dimensiones',
];

const MATERIAL_VALUE = 'Plata S925';
const FINISH_VALUES = {
  'baño de oro rosa': 'Baño de oro rosa',
  'baño de oro': 'Baño de oro',
  'dos tonos (plata y baño de oro)': 'Dos tonos (plata y baño de oro)',
};
const COLLECTION_VALUES = {
  'PANDORA ME': 'Pandora ME',
  'PANDORA MOMENTS': 'Pandora Moments',
  MOMENTS: 'Moments',
  SIGNATURE: 'Signature',
  TIMELESS: 'Timeless',
  ESSENCE: 'Essence',
  REFLEXIÓN: 'Reflexión',
};
const DESCRIPTION_MAX = 2000;
const NAME_MAX = 200;

/** Primera letra en mayúscula, el resto como viene. */
export function capitalize(value) {
  const text = String(value).trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Comparación de nombres sin distinguir mayúsculas ni espacios repetidos. */
export function nameKey(value) {
  return String(value).trim().replace(/\s+/g, ' ').toLocaleLowerCase('es');
}

/** "largo: 60 cm, color: azul" → [['largo', '60 cm'], ['color', 'azul']]. */
export function parseVariant(variant) {
  if (!variant) return [];
  return variant.split(/, (?=[a-z_]+: )/).map((part) => {
    const index = part.indexOf(': ');
    return [part.slice(0, index), part.slice(index + 2)];
  });
}

function axisValue(key, value) {
  if (key === 'largo') return `${String(value).replace(/\.0$/, '').replace(/ ?cm$/, '')} cm`;
  if (key === 'inicial') return String(value).toUpperCase();
  return capitalize(value);
}

function cm(value) {
  return `${Number(value).toString()} cm`;
}

function same(values) {
  const distinct = [...new Set(values.map((value) => value ?? null))];
  return distinct.length === 1 ? distinct[0] : null;
}

function sourceLabel(record) {
  return `${record.source_file.replace(/\.pdf$/i, '')}, página ${record.page_number}`;
}

/** Características descriptivas comunes a todas las variantes (sin los ejes). */
function descriptiveAttributes(records, axes) {
  const attrs = [];
  const add = (code, value) => {
    if (value && !axes.includes(code)) attrs.push({ code, value });
  };
  const a = records.map((record) => record.attributes);
  if (a.every((item) => item.material)) add('material', MATERIAL_VALUE);
  add('acabado', FINISH_VALUES[same(a.map((item) => item.acabado))] ?? null);
  const lines = same(a.map((item) => item.linea));
  add('coleccion', lines && !lines.includes(',') ? (COLLECTION_VALUES[lines] ?? null) : null);
  const color = same(a.map((item) => item.color));
  add('color', color && !color.includes(',') ? capitalize(color) : null);
  const length = same(a.map((item) => item.largo_cm));
  add('longitud', length ? cm(length) : null);
  const height = same(a.map((item) => item.alto_cm));
  if (height) attrs.push({ code: 'dimensiones', text: `Alto ${cm(height)}` });
  return attrs;
}

function describe(records) {
  const first = records[0];
  const a = first.attributes;
  const lines = [];
  if (a.frase) lines.push(`«${a.frase}»`);
  const notes = [...new Set(records.map((record) => record.notes).filter(Boolean))];
  lines.push(...notes);
  const printed = [...new Set(records.map((record) => record.printed_text).filter(Boolean))];
  if (printed.length > 0) lines.push(`Texto del catálogo: ${printed.join(' / ')}`);
  if (records.some((record) => record.attributes.largo_regulable)) lines.push('Cadena regulable.');
  const tags = [...new Set(records.flatMap((record) => record.attributes.etiquetas ?? []))];
  if (tags.length > 0) lines.push(`Etiqueta del catálogo: ${tags.join(', ')}`);
  if (records.some((record) => record.price_note === 'c/u')) lines.push('Precio por unidad.');
  const sources = [...new Set(records.map(sourceLabel))];
  const ids = records.map((record) => record.record_id);
  lines.push(`Origen: catálogo ${sources.join('; ')} (registro ${ids.join(', ')}).`);
  const flags = [...new Set(records.flatMap((record) => record.review_flags))];
  if (flags.length > 0) lines.push(`Revisar: ${flags.join(' · ')}`);
  const text = lines.join('\n');
  return text.length > DESCRIPTION_MAX ? `${text.slice(0, DESCRIPTION_MAX - 1)}…` : text;
}

function price(record) {
  return record.price_bs === null || record.price_bs === undefined
    ? undefined
    : String(record.price_bs);
}

/**
 * Plan de carga a partir de los registros del JSON (`items`).
 * Los registros repetidos (`repeat_of`) no generan productos. Las variantes de un mismo
 * `product_group` se cargan como un producto con ejes; los registros sin variante, como piezas
 * simples. Los nombres repetidos dentro de una categoría se distinguen con la frase o la página.
 */
export function buildPlan(records) {
  const skipped = [];
  const groups = new Map();
  for (const record of records) {
    if (!CATEGORY_NAMES[record.category]) {
      throw new Error(`Categoría desconocida en ${record.record_id}: ${record.category}`);
    }
    if (record.repeat_of) {
      skipped.push({ recordId: record.record_id, reason: `Repetido de ${record.repeat_of}` });
      continue;
    }
    const list = groups.get(record.product_group) ?? [];
    list.push(record);
    groups.set(record.product_group, list);
  }

  const drafts = [];
  for (const list of groups.values()) {
    const withVariant = list.filter((record) => record.variant);
    const simple = list.filter((record) => !record.variant);
    if (withVariant.length > 0) drafts.push(withVariant);
    for (const record of simple) drafts.push([record]);
  }

  const products = drafts.map((list) => {
    const first = list[0];
    const axisKeys = [
      ...new Set(list.flatMap((record) => parseVariant(record.variant).map(([k]) => k))),
    ];
    for (const key of axisKeys) {
      if (!AXIS_CODES[key]) throw new Error(`Eje desconocido en ${first.record_id}: ${key}`);
    }
    const axes = axisKeys.map((key) => AXIS_CODES[key]);
    const variants = list.map((record) => {
      const values = Object.fromEntries(
        parseVariant(record.variant).map(([key, value]) => [
          AXIS_CODES[key],
          axisValue(key, value),
        ]),
      );
      return { recordId: record.record_id, values, salePrice: price(record) };
    });
    const combos = new Set(variants.map((variant) => JSON.stringify(variant.values)));
    if (combos.size !== variants.length) {
      throw new Error(`Variantes repetidas en el grupo ${first.product_group}`);
    }
    return {
      key: first.product_group,
      category: CATEGORY_NAMES[first.category],
      baseName: first.name,
      frase: first.attributes.frase,
      source: sourceLabel(first),
      name: first.name,
      description: describe(list),
      profileIncomplete: list.some((record) => record.review_flags.length > 0),
      attributes: descriptiveAttributes(list, axes),
      axes,
      variants,
      recordIds: list.map((record) => record.record_id),
    };
  });

  // Nombres únicos por categoría: primero la frase, después el origen.
  const byCategory = new Map();
  for (const product of products) {
    const key = `${product.category}|${nameKey(product.baseName)}`;
    byCategory.set(key, [...(byCategory.get(key) ?? []), product]);
  }
  for (const list of byCategory.values()) {
    if (list.length < 2) continue;
    for (const product of list) {
      if (product.frase) product.name = `${product.baseName} «${product.frase}»`;
    }
    const seen = new Map();
    for (const product of list) {
      const key = nameKey(product.name);
      seen.set(key, [...(seen.get(key) ?? []), product]);
    }
    for (const clash of seen.values()) {
      if (clash.length < 2) continue;
      for (const product of clash.slice(1)) product.name = `${product.name} (${product.source})`;
    }
  }
  for (const product of products) {
    if (product.name.length > NAME_MAX) product.name = `${product.name.slice(0, NAME_MAX - 1)}…`;
    delete product.baseName;
    delete product.frase;
    delete product.source;
  }

  const categories = [...new Set(products.map((product) => product.category))];
  const options = {};
  for (const product of products) {
    for (const attr of product.attributes) {
      if (attr.value) (options[attr.code] ??= new Set()).add(attr.value);
    }
    for (const variant of product.variants) {
      for (const [code, value] of Object.entries(variant.values)) {
        (options[code] ??= new Set()).add(value);
      }
    }
  }
  return {
    categories,
    options: Object.fromEntries(Object.entries(options).map(([code, set]) => [code, [...set]])),
    products,
    skipped,
  };
}

/** Error de la API con el mensaje que devolvió. */
export class LoadError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

async function call(client, method, path, body) {
  const response = await client.request(method, path, body);
  if (response.status >= 400) {
    const message = response.body?.error?.message ?? JSON.stringify(response.body);
    throw new LoadError(
      `${method} ${path} → ${response.status}: ${message}`,
      response.status,
      response.body,
    );
  }
  return response.body;
}

async function listAll(client, path) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const separator = path.includes('?') ? '&' : '?';
    const body = await call(client, 'GET', `${path}${separator}page=${page}&pageSize=100`);
    items.push(...body.data);
    if (items.length >= body.meta.total || body.data.length === 0) return items;
  }
}

/**
 * Ejecuta el plan. Con `apply: false` solo consulta y cuenta lo que se crearía.
 * Es re-ejecutable: no duplica categorías, valores, productos (mismo nombre en la misma
 * categoría) ni variantes (misma combinación); completa lo que haya quedado a medias.
 */
export async function runLoad(
  plan,
  client,
  { apply = false, log = () => {}, photoFor = null } = {},
) {
  const report = {
    apply,
    created: { attributes: 0, options: 0, categories: 0, products: 0, variants: 0, photos: 0 },
    existing: { products: 0, variants: 0, photos: 0 },
    withoutPhoto: [],
    items: [],
    skipped: plan.skipped,
    errors: [],
  };

  // 1. Atributos y valores de lista.
  const attributes = (await call(client, 'GET', '/api/v1/attributes?includeInactive=true')).data;
  const byCode = new Map(attributes.map((attribute) => [attribute.code, attribute]));
  for (const code of REQUIRED_ATTRIBUTES) {
    if (!byCode.has(code))
      throw new Error(`Falta el atributo base «${code}» (¿se corrió el seed?)`);
  }
  for (const definition of EXTRA_ATTRIBUTES) {
    if (byCode.has(definition.code) || !plan.options[definition.code]) continue;
    report.created.attributes += 1;
    log(`Atributo nuevo: ${definition.name}`);
    if (apply) {
      const created = (await call(client, 'POST', '/api/v1/attributes', definition)).data;
      byCode.set(created.code, created);
    } else {
      byCode.set(definition.code, { ...definition, id: `nuevo-${definition.code}`, options: [] });
    }
  }
  const optionId = new Map();
  for (const [code, values] of Object.entries(plan.options)) {
    const attribute = byCode.get(code);
    for (const option of attribute.options)
      optionId.set(`${code}|${nameKey(option.value)}`, option.id);
    for (const value of values) {
      const key = `${code}|${nameKey(value)}`;
      if (optionId.has(key)) continue;
      report.created.options += 1;
      if (apply) {
        const created = (
          await call(client, 'POST', `/api/v1/attributes/${attribute.id}/options`, { value })
        ).data;
        optionId.set(key, created.id);
      } else {
        optionId.set(key, `nuevo-${key}`);
      }
    }
  }

  // 2. Categorías (de primer nivel, por nombre).
  const categories = (await call(client, 'GET', '/api/v1/categories')).data;
  const categoryId = new Map(
    categories
      .filter((category) => !category.parentId)
      .map((category) => [nameKey(category.name), category]),
  );
  for (const [index, name] of plan.categories.entries()) {
    const found = categoryId.get(nameKey(name));
    if (found) {
      if (!found.isActive)
        throw new Error(`La categoría «${name}» está inactiva: actívela antes de cargar`);
      continue;
    }
    report.created.categories += 1;
    log(`Categoría nueva: ${name}`);
    const created = apply
      ? (await call(client, 'POST', '/api/v1/categories', { name, sortOrder: index })).data
      : { id: `nueva-${name}`, name, isActive: true };
    categoryId.set(nameKey(name), created);
  }

  // 3. Productos ya existentes por categoría (para no duplicar).
  const existing = new Map();
  for (const name of plan.categories) {
    const category = categoryId.get(nameKey(name));
    const list = category.id.startsWith('nueva-')
      ? []
      : await listAll(client, `/api/v1/products?status=all&categoryId=${category.id}`);
    for (const product of list) existing.set(`${name}|${nameKey(product.name)}`, product);
  }

  const selection = (code, value) => ({
    attributeId: byCode.get(code).id,
    optionId: optionId.get(`${code}|${nameKey(value)}`),
  });
  const valuesOf = (variant, axes) => axes.map((code) => selection(code, variant.values[code]));
  const sameCombo = (productVariantValues, wanted) =>
    wanted.every((item) => productVariantValues.some((value) => value.optionId === item.optionId));

  // 4. Productos y variantes.
  for (const [index, product] of plan.products.entries()) {
    const category = categoryId.get(nameKey(product.category));
    const item = {
      key: product.key,
      name: product.name,
      recordIds: product.recordIds,
      productId: null,
      skus: [],
    };
    try {
      let current = existing.get(`${product.category}|${nameKey(product.name)}`);
      let pending = product.variants;
      if (current) {
        report.existing.products += 1;
        if (product.axes.length === 0) {
          report.existing.variants += 1;
          pending = [];
        } else if (apply) {
          const detail = (await call(client, 'GET', `/api/v1/products/${current.id}`)).data;
          current = detail;
          pending = product.variants.filter((variant) => {
            const wanted = valuesOf(variant, product.axes);
            return !detail.variants.some((existingVariant) =>
              sameCombo(variantOptionIds(detail, existingVariant), wanted),
            );
          });
          report.existing.variants += product.variants.length - pending.length;
        } else {
          report.existing.variants += product.variants.length;
          pending = [];
        }
        // Si una carga anterior se cortó entre el alta y la marca, se completa ahora.
        if (apply && product.profileIncomplete && current.profileIncomplete === false) {
          current = (
            await call(client, 'PATCH', `/api/v1/products/${current.id}`, {
              profileIncomplete: true,
            })
          ).data;
        }
      } else {
        const [base, ...rest] = product.variants;
        report.created.products += 1;
        report.created.variants += 1;
        if (apply) {
          const body = {
            categoryId: category.id,
            name: product.name,
            description: product.description,
            minStock: 0,
            attributes: product.attributes.map((attr) =>
              attr.text
                ? { attributeId: byCode.get(attr.code).id, valueText: attr.text }
                : selection(attr.code, attr.value),
            ),
            ...(product.axes.length > 0 && { axes: valuesOf(base, product.axes) }),
            ...(base.salePrice !== undefined && { salePrice: base.salePrice }),
          };
          current = (await call(client, 'POST', '/api/v1/products', body)).data;
          if (product.profileIncomplete) {
            current = (
              await call(client, 'PATCH', `/api/v1/products/${current.id}`, {
                profileIncomplete: true,
              })
            ).data;
          }
        }
        pending = rest;
      }
      for (const variant of pending) {
        report.created.variants += 1;
        if (!apply) continue;
        current = (
          await call(client, 'POST', `/api/v1/products/${current.id}/variants`, {
            values: valuesOf(variant, product.axes),
            minStock: 0,
            ...(variant.salePrice !== undefined && { salePrice: variant.salePrice }),
          })
        ).data;
      }
      if (photoFor) {
        const photo = photoFor(product);
        if (!photo) {
          report.withoutPhoto.push(product.key);
        } else if ((current?.photos ?? []).length > 0) {
          report.existing.photos += 1;
        } else {
          report.created.photos += 1;
          if (apply) {
            const response = await client.upload(`/api/v1/products/${current.id}/photos`, photo);
            if (response.status >= 400) {
              const message = response.body?.error?.message ?? JSON.stringify(response.body);
              throw new LoadError(
                `Foto de «${product.name}» → ${response.status}: ${message}`,
                response.status,
                response.body,
              );
            }
          }
        }
      }
      if (current) {
        item.productId = current.id;
        item.skus = (current.variants ?? []).map((variant) => ({
          sku: variant.sku,
          label: variant.label,
        }));
      }
    } catch (error) {
      if (!(error instanceof LoadError)) throw error;
      item.error = error.message;
      report.errors.push({ key: product.key, name: product.name, error: error.message });
      log(`ERROR en «${product.name}»: ${error.message}`);
    }
    report.items.push(item);
    if ((index + 1) % 50 === 0) log(`${index + 1} de ${plan.products.length} productos procesados`);
  }
  return report;
}

/** Ids de opción de una variante a partir de la ficha (la API expone los ejes por producto). */
function variantOptionIds(product, variant) {
  // La etiqueta de la variante es la combinación de valores en el orden de los ejes.
  const parts = (variant.label ?? '').split(' / ');
  return product.axes.flatMap((axis, index) => {
    const option = axis.options.find((candidate) => candidate.value === parts[index]);
    return option ? [{ attributeId: axis.attributeId, optionId: option.id }] : [];
  });
}
