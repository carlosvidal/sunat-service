import { request } from 'undici';
import { config } from '../config.ts';
import { ENDPOINTS, type Ambiente } from './endpoints.ts';
import { SunatError, SunatTransportError } from './errors.ts';
import { getSunatToken } from './oauth.ts';

/** Código de libro del Registro de Ventas e Ingresos Electrónico. */
export const COD_LIBRO_RVIE = '140000';

/** Anexo IV del manual: extensión del archivo a descargar. */
export const COD_TIPO_ARCHIVO_TXT = '0';

/**
 * Anexo III del manual: código de estado de envío del ticket.
 * `04` y `06` son terminales con éxito; `03` es terminal con errores.
 */
export const ESTADO_PROCESADO_SIN_ERRORES = '04';
export const ESTADO_PROCESADO_CON_ERRORES = '03';
export const ESTADO_TERMINADO = '06';

export function esEstadoTerminal(codEstado: string | undefined): boolean {
  return codEstado === ESTADO_PROCESADO_SIN_ERRORES
    || codEstado === ESTADO_PROCESADO_CON_ERRORES
    || codEstado === ESTADO_TERMINADO;
}

export interface SireCredentials {
  ruc: string;
  solUser: string;
  solPass: string;
  clientId: string;
  clientSecret: string;
}

export interface PropuestaFiltros {
  /** dd/mm/aaaa */
  fecDocumentoDesde?: string;
  /** dd/mm/aaaa */
  fecDocumentoHasta?: string;
  mtoTotalDesde?: string;
  mtoTotalHasta?: string;
  numRucAdquiriente?: string;
  codTipoCDP?: string;
  numCarSunat?: string;
  codTipoInconsistencia?: string;
}

/** Un archivo listo para descargar, anunciado por la consulta de ticket. */
export interface ArchivoReporte {
  nomArchivoReporte: string;
  /** SUNAT puede devolverlo `null`; en ese caso hay que reenviarlo tal cual. */
  codTipoArchivoReporte: string | null;
  nomArchivoContenido?: string;
}

export interface SireTicketResult {
  numTicket: string;
  codEstadoProceso?: string;
  desEstadoProceso?: string;
  /** true mientras SUNAT no haya alcanzado un estado terminal. */
  procesando: boolean;
  archivos: ArchivoReporte[];
  cntFilasValidadas?: number;
  cntCPInformados?: number;
  cntCPError?: number;
}

export interface SireClientOptions {
  /** Sobrescribe la base del API SIRE. Sólo para pruebas. */
  baseUrl?: string;
  /** Sobrescribe la base del servicio de seguridad. Sólo para pruebas. */
  tokenBaseUrl?: string;
}

/**
 * Cliente de sólo lectura del API SIRE (RVIE).
 *
 * El flujo de SUNAT es siempre asíncrono y en tres pasos:
 *
 *   1. `exportarPropuesta` → devuelve un `numTicket`
 *   2. `consultarTicket`   → hasta que el estado sea terminal, anuncia el archivo
 *   3. `descargarArchivo`  → devuelve un ZIP con un TXT dentro
 *
 * No implementa ninguna operación de escritura. Los servicios de carga del SIRE
 * (reemplazar propuesta, registrar preliminar, ajustes) exigen un cliente TUS en
 * Java según el manual de SUNAT, y además tienen efecto legal sobre el registro
 * del contribuyente.
 */
export class SireRestClient {
  private readonly creds: SireCredentials;
  private readonly baseUrl: string;
  private readonly tokenBaseUrl: string;
  private readonly scope: string;

  constructor(ambiente: Ambiente, creds: SireCredentials, options: SireClientOptions = {}) {
    this.creds = creds;
    this.baseUrl = options.baseUrl ?? ENDPOINTS[ambiente].sire;
    this.tokenBaseUrl = options.tokenBaseUrl ?? ENDPOINTS[ambiente].greToken;
    this.scope = ENDPOINTS[ambiente].sireScope;
  }

  /**
   * Token OAuth2 del SIRE. A diferencia de la GRE usa el grant `password`: las
   * operaciones se ejecutan en nombre del contribuyente, así que además del par
   * client_id/client_secret hay que mandar el usuario SOL (RUC concatenado con
   * el usuario) y su clave.
   */
  async token(): Promise<string> {
    return getSunatToken({
      tokenBaseUrl: this.tokenBaseUrl,
      clientId: this.creds.clientId,
      clientSecret: this.creds.clientSecret,
      scope: this.scope,
      grantType: 'password',
      username: `${this.creds.ruc}${this.creds.solUser}`,
      password: this.creds.solPass,
    });
  }

  /**
   * Solicita la generación de la propuesta de RVIE del periodo (§5.18 del
   * manual). No devuelve datos: devuelve el ticket con el que seguirla.
   */
  async exportarPropuesta(periodo: string, filtros: PropuestaFiltros = {}): Promise<{ numTicket: string }> {
    const qs = new URLSearchParams({ codTipoArchivo: COD_TIPO_ARCHIVO_TXT });
    for (const [campo, valor] of Object.entries(filtros)) {
      if (valor !== undefined && valor !== '') qs.set(campo, valor);
    }
    const url = `${this.baseUrl}/rvie/propuesta/web/propuesta/${periodo}/exportapropuesta?${qs.toString()}`;
    const json = await this.get(url, 'solicitar la propuesta del RVIE');
    const ticket = json?.numTicket ?? json?.numticket;
    if (!ticket) throw new SunatTransportError('SUNAT no devolvió numTicket para la propuesta del RVIE');
    return { numTicket: String(ticket) };
  }

  /**
   * Consulta el estado de un ticket (§5.16). SUNAT sólo permite consultar por
   * rango de periodos, así que se acota al periodo del ticket y se filtra el
   * registro que corresponde.
   */
  async consultarTicket(periodo: string, numTicket: string): Promise<SireTicketResult> {
    const qs = new URLSearchParams({
      perIni: periodo,
      perFin: periodo,
      page: '1',
      perPage: '20',
      numTicket,
    });
    const url = `${this.baseUrl}/rvierce/gestionprocesosmasivos/web/masivo/consultaestadotickets?${qs.toString()}`;
    const json = await this.get(url, 'consultar el ticket del SIRE');

    const registros = Array.isArray(json?.registros) ? (json.registros as Record<string, unknown>[]) : [];
    const registro = registros.find((r) => String(r.numTicket) === numTicket) ?? registros[0];
    if (!registro) {
      throw new SunatTransportError(`SUNAT no devolvió información del ticket ${numTicket}`);
    }

    const detalle = (registro.detalleTicket ?? {}) as Record<string, unknown>;
    const codEstadoProceso = optionalString(registro.codEstadoProceso);
    return {
      numTicket,
      codEstadoProceso,
      desEstadoProceso: optionalString(registro.desEstadoProceso),
      procesando: !esEstadoTerminal(codEstadoProceso),
      archivos: normalizarArchivos(registro.archivoReporte),
      cntFilasValidadas: optionalNumber(detalle.cntFilasvalidada),
      cntCPInformados: optionalNumber(detalle.cntCPInformados),
      cntCPError: optionalNumber(detalle.cntCPError),
    };
  }

  /**
   * Descarga un archivo anunciado por la consulta de ticket (§5.17). Devuelve el
   * ZIP crudo tal como lo entrega SUNAT; el parseo va aparte.
   */
  async descargarArchivo(archivo: ArchivoReporte, codLibro = COD_LIBRO_RVIE): Promise<Buffer> {
    // El manual es explícito: si `codTipoAchivoReporte` vino null, hay que
    // reenviar literalmente `null`, no omitir el parámetro ni mandar vacío.
    const qs = new URLSearchParams({
      nomArchivoReporte: archivo.nomArchivoReporte,
      codTipoArchivoReporte: archivo.codTipoArchivoReporte ?? 'null',
      codLibro,
    });
    const url = `${this.baseUrl}/rvierce/gestionprocesosmasivos/web/masivo/archivoreporte?${qs.toString()}`;

    const res = await request(url, {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${await this.token()}` },
      headersTimeout: config.sunat.timeoutMs,
      bodyTimeout: config.sunat.timeoutMs,
    }).catch((err) => {
      throw new SunatTransportError(`No se pudo descargar el archivo del SIRE: ${(err as Error).message}`, err);
    });

    if (res.statusCode >= 300) {
      throw sunatErrorFrom(await res.body.text(), res.statusCode);
    }
    return Buffer.from(await res.body.arrayBuffer());
  }

  private async get(url: string, accion: string): Promise<Record<string, unknown> | undefined> {
    const res = await request(url, {
      method: 'GET',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${await this.token()}`,
      },
      headersTimeout: config.sunat.timeoutMs,
      bodyTimeout: config.sunat.timeoutMs,
    }).catch((err) => {
      throw new SunatTransportError(`No se pudo ${accion}: ${(err as Error).message}`, err);
    });

    const text = await res.body.text();
    if (res.statusCode >= 300) throw sunatErrorFrom(text, res.statusCode);
    return safeJson(text);
  }
}

/**
 * Los errores del SIRE llegan como `{cod, msg, errors:[{cod,msg}]}`. Se propaga
 * el código **interno** de SUNAT, no el HTTP: es el que identifica la causa
 * (1006 formato de periodo, 1007 periodo futuro, 1134 archivo no enviado…) y el
 * que el integrador necesita ver.
 */
function sunatErrorFrom(text: string, statusCode: number): SunatError {
  const parsed = safeJson(text);
  const detalle = Array.isArray(parsed?.errors) ? (parsed.errors as Record<string, unknown>[]) : [];
  const primero = detalle[0];
  const cod = optionalString(primero?.cod) ?? optionalString(parsed?.cod) ?? String(statusCode);
  const msgs = detalle.map((e) => optionalString(e.msg)).filter((m): m is string => Boolean(m));
  const msg = msgs.length > 0
    ? msgs.join('; ')
    : optionalString(parsed?.msg) ?? text.slice(0, 300);
  return new SunatError(cod, msg);
}

/**
 * SUNAT escribe el campo como `codTipoAchivoReporte` (sin la `r` de "Archivo")
 * en la respuesta del ticket, pero lo espera como `codTipoArchivoReporte` en la
 * descarga. La errata se normaliza aquí, en un único punto.
 */
function normalizarArchivos(valor: unknown): ArchivoReporte[] {
  if (!Array.isArray(valor)) return [];
  const archivos: ArchivoReporte[] = [];
  for (const item of valor as Record<string, unknown>[]) {
    const nombre = optionalString(item.nomArchivoReporte);
    if (!nombre) continue;
    archivos.push({
      nomArchivoReporte: nombre,
      codTipoArchivoReporte: optionalString(item.codTipoAchivoReporte)
        ?? optionalString(item.codTipoArchivoReporte)
        ?? null,
      nomArchivoContenido: optionalString(item.nomArchivoContenido),
    });
  }
  return archivos;
}

function optionalString(valor: unknown): string | undefined {
  if (valor === undefined || valor === null || valor === '') return undefined;
  return String(valor);
}

function optionalNumber(valor: unknown): number | undefined {
  if (valor === undefined || valor === null || valor === '') return undefined;
  const n = Number(valor);
  return Number.isFinite(n) ? n : undefined;
}

function safeJson(text: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
