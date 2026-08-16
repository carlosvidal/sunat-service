/**
 * Verifica el mapa de columnas de la propuesta del RVIE contra un archivo real.
 *
 * El SIRE no tiene ambiente de pruebas, así que `CAMPOS_PROPUESTA` está armado
 * con el Anexo N.º 2 de la RS 112-2021/SUNAT y no contra una descarga real. Este
 * script cierra esa brecha: vuelca cada columna numerada como en la resolución,
 * junto a lo que el parser interpretó, y diagnostica si el mapa está corrido.
 *
 * Dos modos:
 *
 *   # 1. Sobre un archivo ya descargado. No necesita credenciales: sirve el TXT
 *   #    que bajas a mano desde el portal SOL.
 *   pnpm verificar:rvie --archivo ~/Descargas/propuesta.zip
 *
 *   # 2. Ciclo completo contra la API (empresa en producción con credenciales
 *   #    de API SUNAT).
 *   pnpm verificar:rvie --token "$TOKEN" --periodo 202607
 *
 * No escribe nada: sólo lee y reporta.
 */
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { request } from 'undici';
import { CAMPOS_PROPUESTA, extraerTxt, parsePropuesta } from '../src/sire/propuesta.ts';

const { values } = parseArgs({
  options: {
    archivo: { type: 'string' },
    token: { type: 'string' },
    periodo: { type: 'string' },
    api: { type: 'string', default: 'http://localhost:3000/api/v1' },
    filas: { type: 'string', default: '1' },
    ayuda: { type: 'boolean', default: false },
  },
});

const AYUDA = `
Verifica el mapa de columnas de la propuesta del RVIE.

  --archivo <ruta>    TXT o ZIP ya descargado (portal SOL o API). Sin credenciales.
  --token <jwt>       Token de la empresa, para el ciclo completo contra la API.
  --periodo <YYYYMM>  Periodo a solicitar (con --token).
  --api <url>         Base de la API (por defecto http://localhost:3000/api/v1).
  --filas <n>         Filas de muestra a volcar (por defecto 1).
`.trim();

/** Nombre del campo del mapa que ocupa cada columna, indexado desde 1. */
const NOMBRE_POR_COLUMNA = new Map<number, string>(
  Object.entries(CAMPOS_PROPUESTA).map(([nombre, col]) => [col as number, nombre]),
);

/**
 * Patrones que identifican semánticamente una columna. Si el mapa está corrido,
 * lo que delata es que la columna de "moneda" traiga un importe y la de
 * "periodo" una fecha: comparar candidatos contra el mapa localiza el desfase
 * sin tener que leer las 28 columnas a ojo.
 */
const PATRONES: { campo: string; test: (v: string) => boolean }[] = [
  { campo: 'rucGenerador', test: (v) => /^\d{11}$/.test(v) },
  { campo: 'periodo', test: (v) => /^\d{6}$/.test(v) && Number(v.slice(4)) >= 1 && Number(v.slice(4)) <= 12 },
  { campo: 'carSunat', test: (v) => /^[A-Za-z0-9]{20,30}$/.test(v) },
  { campo: 'fechaEmision', test: (v) => /^\d{2}\/\d{2}\/\d{4}$/.test(v) },
  { campo: 'tipoComprobante', test: (v) => /^\d{2}$/.test(v) },
  { campo: 'moneda', test: (v) => /^[A-Z]{3}$/.test(v) },
  { campo: 'montoTotal', test: (v) => /^-?\d+\.\d{2}$/.test(v) },
];

function separador(titulo: string): string {
  return `\n── ${titulo} ${'─'.repeat(Math.max(0, 62 - titulo.length))}`;
}

/** Obtiene el TXT desde un archivo local (ZIP o TXT). */
async function txtDesdeArchivo(ruta: string): Promise<string> {
  const buffer = await readFile(ruta);
  if (ruta.toLowerCase().endsWith('.zip')) return extraerTxt(buffer);
  return buffer.toString('utf8');
}

/** Corre el ciclo completo contra la API y devuelve el TXT de la propuesta. */
async function txtDesdeApi(api: string, token: string, periodo: string): Promise<string> {
  const auth = { authorization: `Bearer ${token}` };
  const base = api.replace(/\/$/, '');

  const solicitud = await request(`${base}/sire/rvie/${periodo}/propuesta`, {
    method: 'POST',
    headers: auth,
  });
  const cuerpo = await solicitud.body.json() as { ticket?: string; message?: string };
  if (solicitud.statusCode >= 300 || !cuerpo.ticket) {
    throw new Error(`No se pudo solicitar la propuesta (HTTP ${solicitud.statusCode}): ${JSON.stringify(cuerpo)}`);
  }
  console.log(`ticket ${cuerpo.ticket} solicitado; SUNAT tarda varios minutos…`);

  for (let intento = 1; intento <= 40; intento++) {
    await new Promise((r) => setTimeout(r, 30_000));
    const res = await request(`${base}/sire/rvie/tickets/${cuerpo.ticket}`, { headers: auth });
    const estado = await res.body.json() as { estado?: string; procesando?: boolean; error?: string };
    console.log(`  [${intento}] ${estado.estado ?? `HTTP ${res.statusCode}`}`);
    if (estado.estado === 'ERROR') throw new Error(estado.error ?? 'SUNAT devolvió error');
    if (estado.procesando === false) break;
  }

  const archivo = await request(`${base}/sire/rvie/${periodo}/archivo`, { headers: auth });
  if (archivo.statusCode >= 300) {
    throw new Error(`No se pudo descargar el archivo (HTTP ${archivo.statusCode})`);
  }
  return extraerTxt(Buffer.from(await archivo.body.arrayBuffer()));
}

function volcarFila(cols: string[], indice: number): void {
  console.log(separador(`Fila ${indice} · ${cols.length} columnas`));
  console.log('col │ campo (Anexo N.º 2)   │ valor');
  console.log(`────┼───────────────────────┼${'─'.repeat(40)}`);
  for (let c = 1; c <= cols.length; c++) {
    const nombre = NOMBRE_POR_COLUMNA.get(c) ?? '· sin mapear';
    const valor = (cols[c - 1] ?? '').slice(0, 38);
    console.log(`${String(c).padStart(3)} │ ${nombre.padEnd(21)} │ ${valor}`);
  }
}

/** Columnas cuyos valores encajan con cada patrón en TODAS las filas. */
function candidatos(filas: string[][], test: (v: string) => boolean): number[] {
  const total = Math.max(...filas.map((f) => f.length));
  const out: number[] = [];
  for (let c = 1; c <= total; c++) {
    const valores = filas.map((f) => (f[c - 1] ?? '').trim()).filter((v) => v !== '');
    if (valores.length > 0 && valores.every(test)) out.push(c);
  }
  return out;
}

function diagnosticar(filas: string[][]): number {
  console.log(separador('Diagnóstico del mapa'));
  let problemas = 0;

  /** Desplazamientos posibles de cada campo que falló, para deducir un corrimiento común. */
  const desfases: number[][] = [];

  for (const { campo, test } of PATRONES) {
    const esperada = (CAMPOS_PROPUESTA as Record<string, number>)[campo];
    const encontradas = candidatos(filas, test);
    if (encontradas.includes(esperada)) {
      console.log(`✓ ${campo.padEnd(17)} col ${esperada} — coincide`);
    } else {
      problemas++;
      desfases.push(encontradas.map((c) => c - esperada));
      const sugerencia = encontradas.length > 0
        ? `columnas que sí encajan: ${encontradas.join(', ')}`
        : 'ninguna columna encaja con el patrón';
      console.log(`✗ ${campo.padEnd(17)} col ${esperada} NO encaja — ${sugerencia}`);
    }
  }

  // Lo más probable cuando SUNAT toca el formato es que inserte o quite una
  // columna y todo lo posterior se corra en bloque. Si un mismo desplazamiento
  // explica todos los fallos, decirlo ahorra revisar campo por campo.
  if (desfases.length > 1) {
    const comunes = desfases.reduce((acc, ds) => acc.filter((d) => ds.includes(d)));
    const desfase = comunes.find((d) => d !== 0);
    if (desfase !== undefined) {
      const signo = desfase > 0 ? `+${desfase}` : String(desfase);
      console.log(`\n→ Todas las discrepancias encajan con un corrimiento de ${signo} columna(s).`);
      console.log('  Probablemente SUNAT insertó o quitó una columna: ajusta el mapa en bloque.');
    }
  }

  const anchos = new Set(filas.map((f) => f.length));
  if (anchos.size > 1) {
    problemas++;
    console.log(`✗ las filas no tienen el mismo número de columnas: ${[...anchos].join(', ')}`);
  } else {
    console.log(`✓ ancho constante        ${[...anchos][0]} columnas`);
  }

  const mapeadas = new Set(NOMBRE_POR_COLUMNA.keys());
  const sinMapear = Array.from({ length: [...anchos][0] ?? 0 }, (_, i) => i + 1)
    .filter((c) => !mapeadas.has(c));
  if (sinMapear.length > 0) {
    console.log(`· sin mapear             columnas ${sinMapear.join(', ')} (importes parciales; no se usan hoy)`);
  }

  return problemas;
}

async function main(): Promise<void> {
  if (values.ayuda || (!values.archivo && !values.token)) {
    console.log(AYUDA);
    process.exit(values.ayuda ? 0 : 1);
  }

  const txt = values.archivo
    ? await txtDesdeArchivo(values.archivo)
    : await txtDesdeApi(values.api!, values.token!, requerido(values.periodo, '--periodo'));

  const lineas = txt.split(/\r?\n/).filter((l) => l.trim() !== '');
  const filas = lineas.map((l) => l.split('|').map((c) => c.trim()))
    .filter((f) => /^\d{11}$/.test(f[0] ?? ''));

  console.log(separador('Archivo'));
  console.log(`líneas no vacías : ${lineas.length}`);
  console.log(`filas de detalle : ${filas.length}${lineas.length > filas.length ? ` (${lineas.length - filas.length} descartada(s): cabecera u otras)` : ''}`);

  if (filas.length === 0) {
    console.error('\nNo se reconoció ninguna fila de detalle (se espera el RUC de 11 dígitos en la columna 1).');
    console.error('Si el archivo es válido, el mapa de columnas está mal desde la primera posición.');
    process.exit(1);
  }

  const muestra = Math.min(Number(values.filas) || 1, filas.length);
  for (let i = 0; i < muestra; i++) volcarFila(filas[i]!, i + 1);

  console.log(separador('Interpretado por el parser'));
  const { items, descartadas } = parsePropuesta(txt);
  for (const item of items.slice(0, muestra)) {
    console.log(
      `  ${item.periodo} · ${item.tipoComprobante}-${item.serie}-${item.numero}`
      + `${item.numeroFinal ? `..${item.numeroFinal}` : ''} · ${item.fechaEmision ?? 'sin fecha'}`
      + ` · ${item.moneda} ${item.montoTotal} · CAR ${item.carSunat ?? '—'}`,
    );
  }
  console.log(`\n  ${items.length} registros parseados, ${descartadas.length} descartados`);
  const suma = items.reduce((acc, i) => acc + i.montoTotal, 0);
  console.log(`  suma de montoTotal: ${suma.toFixed(2)}`);

  const problemas = diagnosticar(filas);
  console.log(separador('Resultado'));
  if (problemas === 0 && descartadas.length === 0 && items.length === filas.length) {
    console.log('El mapa de columnas coincide con el archivo real. Nada que corregir.');
    process.exit(0);
  }
  console.log(`${problemas} discrepancia(s). Corrige CAMPOS_PROPUESTA en src/sire/propuesta.ts`);
  console.log('y actualiza tests/fixtures/propuesta-rvie.txt con una fila real anonimizada.');
  process.exit(1);
}

function requerido(valor: string | undefined, nombre: string): string {
  if (!valor) {
    console.error(`Falta ${nombre}.`);
    process.exit(1);
  }
  return valor;
}

main().catch((err) => {
  console.error(`\nFalló: ${(err as Error).message}`);
  process.exit(1);
});
