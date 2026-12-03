/** Tipos del núcleo de la carga única del catálogo (`scripts/catalog-load-core.mjs`), para sus pruebas. */
export interface CatalogRecord {
  record_id: string;
  source_file: string;
  page_number: number;
  name: string;
  name_as_printed: string;
  category: string;
  product_group: string;
  variant: string | null;
  attributes: Record<string, unknown> & { frase?: string | null };
  price_bs: number | null;
  price_note: string | null;
  notes: string | null;
  printed_text: string | null;
  repeat_of: string | null;
  review_flags: string[];
}

export interface PlannedAttribute {
  code: string;
  value?: string;
  text?: string;
}

export interface PlannedVariant {
  recordId: string;
  values: Record<string, string>;
  salePrice: string | undefined;
}

export interface PlannedProduct {
  key: string;
  category: string;
  name: string;
  description: string;
  profileIncomplete: boolean;
  attributes: PlannedAttribute[];
  axes: string[];
  variants: PlannedVariant[];
  recordIds: string[];
}

export interface LoadPlan {
  categories: string[];
  options: Record<string, string[]>;
  products: PlannedProduct[];
  skipped: { recordId: string; reason: string }[];
}

export interface LoadClient {
  request(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
  /** Sube un archivo como multipart/form-data en el campo «file». */
  upload(path: string, file: PhotoFile): Promise<{ status: number; body: unknown }>;
}

export interface PhotoFile {
  name: string;
  type: string;
  bytes: Uint8Array;
}

export interface LoadReport {
  apply: boolean;
  created: {
    attributes: number;
    options: number;
    categories: number;
    products: number;
    variants: number;
    photos: number;
  };
  existing: { products: number; variants: number; photos: number };
  /** Productos (clave) sin foto disponible en la carpeta de imágenes. */
  withoutPhoto: string[];
  items: {
    key: string;
    name: string;
    recordIds: string[];
    productId: string | null;
    skus: { sku: string; label: string | null }[];
    error?: string;
  }[];
  skipped: { recordId: string; reason: string }[];
  errors: { key: string; name: string; error: string }[];
}

export const CATEGORY_NAMES: Record<string, string>;
export const AXIS_CODES: Record<string, string>;
export const EXTRA_ATTRIBUTES: {
  code: string;
  name: string;
  dataType: string;
  suggestedUse: string;
}[];
export const REQUIRED_ATTRIBUTES: string[];
export function capitalize(value: string): string;
export function nameKey(value: string): string;
export function parseVariant(variant: string | null): [string, string][];
export function buildPlan(records: CatalogRecord[]): LoadPlan;
export class LoadError extends Error {
  status: number;
  body: unknown;
}
export function runLoad(
  plan: LoadPlan,
  client: LoadClient,
  options?: {
    apply?: boolean;
    log?: (line: string) => void;
    /** Foto de portada de un producto (o null si no hay). Sin esta opción no se suben fotos. */
    photoFor?: ((product: PlannedProduct) => PhotoFile | null) | null;
  },
): Promise<LoadReport>;
