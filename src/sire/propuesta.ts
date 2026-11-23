import { unzipFirstEntry } from '../sunat/zip.ts';

/**
 * Posición de cada dato dentro del archivo plano de la propuesta del RVIE.
 *
 * Los números son los del **Anexo N.º 2** de la RS 112-2021/SUNAT y sus
 * modificatorias (RS 138-2023 entre otras), y van desde 1, igual que en la
 * resolución, para poder contrastarlos con el texto legal sin recalcular
 * offsets. `campo()` hace la traducción al índice del array.
 *
 * Todo el conocimiento del formato vive en esta constante: si SUNAT reordena o
 * inserta columnas, sólo hay que corregir estos números y el fixture de la
 * prueba, sin tocar la lógica de parseo ni la de conciliación.
 *
 * OJO: los campos 1-4, 7-13 y 26-32 están confirmados contra el texto de la
 * resolución. Los campos 5, 6 y 14-28 provienen de la estructura consolidada
 * del registro 14.1 y deben verificarse contra una descarga real antes de
 * confiar en los importes distintos del total.
 */
export const CAMPOS_PROPUESTA = {
  rucGenerador: 1,
  razonSocialGenerador: 2,
  periodo: 3,
  carSunat: 4,
  fechaEmision: 5,
  fechaVencimiento: 6,
  tipoComprobante: 7,
  serie: 8,
  /** Número del comprobante, o el inicial cuando la fila consolida un rango. */
  numero: 9,
  /** Sólo en consolidados diarios (boletas, tickets): número final del rango. */
  numeroFinal: 10,
  clienteTipoDoc: 11,
  clienteNumDoc: 12,
  clienteRazonSocial: 13,
  montoTotal: 26,
  moneda: 27,
  tipoCambio: 28,
} as const;

/** Separador de campos del archivo plano de SUNAT. */
const SEPARADOR = '|';

export interface PropuestaItem {
  periodo: string;
  carSunat: string | null;
  tipoComprobante: string;
  serie: string;
  numero: string;
  numeroFinal: string | null;
  /** YYYY-MM-DD. */
  fechaEmision: string | null;
  clienteTipoDoc: string | null;
  clienteNumDoc: string | null;
  clienteRazonSocial: string | null;
  moneda: string;
  montoTotal: number;
  /** La línea completa, para poder rehacer el parseo si el mapa cambia. */
  raw: string[];
}

export interface PropuestaParseResult {
  items: PropuestaItem[];
  /** Líneas descartadas por no tener columnas suficientes, con su número. */
  descartadas: { linea: number; contenido: string }[];
}

/** Extrae el TXT de la propuesta desde el ZIP que devuelve SUNAT. */
export async function extraerTxt(zip: Buffer): Promise<string> {
  const entrada = await unzipFirstEntry(zip, 'txt');
  if (!entrada) {
    throw new Error('El ZIP de la propuesta del RVIE no contiene ningún archivo .txt');
  }
  return entrada.content;
}

/**
 * Parsea el archivo plano de la propuesta.
 *
 * Es deliberadamente tolerante: ignora columnas de más (SUNAT añade indicadores
 * al final según el tipo de descarga), salta la cabecera si la hay y no falla
 * por una línea mal formada —la aparta en `descartadas` para poder revisarla—
 * porque perder la propuesta entera por un registro raro sería peor que
 * conciliar con el resto.
 */
export function parsePropuesta(txt: string): PropuestaParseResult {
  const items: PropuestaItem[] = [];
  const descartadas: { linea: number; contenido: string }[] = [];
  const minimoColumnas = CAMPOS_PROPUESTA.clienteRazonSocial;

  const lineas = txt.split(/\r?\n/);
  for (let i = 0; i < lineas.length; i++) {
    const linea = lineas[i]!;
    if (linea.trim() === '') continue;

    const cols = linea.split(SEPARADOR).map((c) => c.trim());
    // Cabecera: la primera columna del detalle es siempre el RUC del generador.
    if (i === 0 && !/^\d{11}$/.test(cols[0] ?? '')) continue;
    if (cols.length < minimoColumnas) {
      descartadas.push({ linea: i + 1, contenido: linea });
      continue;
    }

    const tipoComprobante = campo(cols, CAMPOS_PROPUESTA.tipoComprobante);
    const numero = campo(cols, CAMPOS_PROPUESTA.numero);
    if (!tipoComprobante || !numero) {
      descartadas.push({ linea: i + 1, contenido: linea });
      continue;
    }

    items.push({
      periodo: campo(cols, CAMPOS_PROPUESTA.periodo) ?? '',
      carSunat: campo(cols, CAMPOS_PROPUESTA.carSunat),
      tipoComprobante,
      serie: campo(cols, CAMPOS_PROPUESTA.serie) ?? '',
      numero,
      numeroFinal: campo(cols, CAMPOS_PROPUESTA.numeroFinal),
      fechaEmision: parseFecha(campo(cols, CAMPOS_PROPUESTA.fechaEmision)),
      clienteTipoDoc: campo(cols, CAMPOS_PROPUESTA.clienteTipoDoc),
      clienteNumDoc: campo(cols, CAMPOS_PROPUESTA.clienteNumDoc),
      clienteRazonSocial: campo(cols, CAMPOS_PROPUESTA.clienteRazonSocial),
      moneda: campo(cols, CAMPOS_PROPUESTA.moneda) ?? 'PEN',
      montoTotal: parseImporte(campo(cols, CAMPOS_PROPUESTA.montoTotal)),
      raw: cols,
    });
  }

  return { items, descartadas };
}

/** Lee el campo N del Anexo 2 (numerado desde 1). */
function campo(cols: string[], numero: number): string | null {
  const valor = cols[numero - 1];
  return valor === undefined || valor === '' ? null : valor;
}

/** DD/MM/AAAA → YYYY-MM-DD. Devuelve null si no encaja. */
export function parseFecha(valor: string | null): string | null {
  if (!valor) return null;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(valor);
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

/** Importe del archivo plano a número. Vacío o ilegible → 0. */
export function parseImporte(valor: string | null): number {
  if (!valor) return 0;
  const n = Number(valor.replace(/\s/g, ''));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Normaliza el número de comprobante para comparar contra `electronic_documents`.
 * SUNAT rellena con ceros de forma inconsistente entre la propuesta y el CPE
 * ("00000123" vs "123"), así que se compara el valor numérico cuando lo es.
 */
export function normalizarNumero(numero: string): string {
  return /^\d+$/.test(numero) ? String(Number(numero)) : numero.toUpperCase();
}

/** Clave de emparejamiento entre la propuesta y los documentos emitidos. */
export function claveComprobante(tipo: string, serie: string, numero: string): string {
  return `${tipo.padStart(2, '0')}-${serie.toUpperCase()}-${normalizarNumero(numero)}`;
}
