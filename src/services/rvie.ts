import { query } from '../db/pool.ts';
import * as repo from '../repositories/sire.ts';
import type { TenantRow, TenantSecrets } from '../repositories/tenants.ts';
import { claveComprobante, extraerTxt, normalizarNumero, parsePropuesta } from '../sire/propuesta.ts';
import {
  ESTADO_PROCESADO_CON_ERRORES, SireRestClient, type SireClientOptions,
} from '../sunat/sire.ts';
import { artifactKey, getStorage } from '../storage/index.ts';
import { ValidationError } from './emitter.ts';

/**
 * Ventana durante la cual se reutiliza un ticket ya pedido para el mismo
 * periodo. El SIRE tiene cuota y generar la propuesta le cuesta minutos a
 * SUNAT: pedir otra mientras la anterior sigue en vuelo no la acelera.
 */
const VENTANA_SOLICITUD_MINUTOS = 10;

/** Diferencia de importe a partir de la cual se reporta (medio céntimo). */
const TOLERANCIA_IMPORTE = 0.005;

/** Estados en los que un comprobante nuestro debería figurar en la propuesta. */
const ESTADOS_VIGENTES = ['ACEPTADO', 'ACEPTADO_CON_OBSERVACIONES'];

function sireClient(
  tenant: TenantRow,
  secrets: TenantSecrets,
  options?: SireClientOptions,
): SireRestClient {
  // El SIRE no tiene ambiente de pruebas: una empresa en `beta` recibiría un
  // 401 opaco de SUNAT. Mejor decirlo antes de salir a la red.
  if (tenant.ambiente !== 'produccion') {
    throw new ValidationError([
      'El SIRE no tiene ambiente de pruebas: la empresa debe estar registrada en producción',
    ]);
  }
  if (!secrets.clientId || !secrets.clientSecret) {
    throw new ValidationError([
      'La empresa no tiene client_id/client_secret de la API SUNAT: son obligatorios para el SIRE. '
      + 'Deben registrarse en el portal SOL con acceso a https://api-sire.sunat.gob.pe',
    ]);
  }
  return new SireRestClient(tenant.ambiente, {
    ruc: tenant.ruc,
    solUser: tenant.sol_user,
    solPass: secrets.solPass,
    clientId: secrets.clientId,
    clientSecret: secrets.clientSecret,
  }, options);
}

export interface SolicitudResult {
  solicitudId: string;
  numTicket: string;
  periodo: string;
  /** true si se devolvió una solicitud previa en lugar de pedir otro ticket. */
  reutilizada: boolean;
}

/** Pide a SUNAT que genere la propuesta del periodo. Devuelve el ticket. */
export async function solicitarPropuesta(
  tenant: TenantRow,
  secrets: TenantSecrets,
  periodo: string,
  options?: SireClientOptions,
): Promise<SolicitudResult> {
  const enVuelo = await repo.solicitudEnVuelo(tenant.tenant_id, periodo, VENTANA_SOLICITUD_MINUTOS);
  if (enVuelo) {
    return { solicitudId: enVuelo.id, numTicket: enVuelo.num_ticket, periodo, reutilizada: true };
  }

  const client = sireClient(tenant, secrets, options);
  const { numTicket } = await client.exportarPropuesta(periodo);
  const solicitud = await repo.crearSolicitud(tenant.tenant_id, periodo, numTicket);
  return { solicitudId: solicitud.id, numTicket, periodo, reutilizada: false };
}

export interface ConsultaResult {
  solicitudId: string;
  numTicket: string;
  periodo: string;
  estado: repo.SireEstado;
  procesando: boolean;
  codEstadoProceso?: string;
  desEstadoProceso?: string;
  cntRegistros?: number;
  /** Líneas del TXT que no se pudieron interpretar. */
  descartadas?: number;
  error?: string;
}

/**
 * Consulta el ticket y, cuando SUNAT terminó, descarga el archivo, lo guarda y
 * persiste sus registros. Es idempotente: si la solicitud ya está `LISTO` no
 * vuelve a llamar a SUNAT.
 */
export async function consultarSolicitud(
  tenant: TenantRow,
  secrets: TenantSecrets,
  numTicket: string,
  options?: SireClientOptions,
): Promise<ConsultaResult> {
  const solicitud = await repo.buscarSolicitudPorTicket(tenant.tenant_id, numTicket);
  if (!solicitud) {
    throw new ValidationError([`No hay ninguna solicitud del SIRE con el ticket ${numTicket}`]);
  }

  const base = { solicitudId: solicitud.id, numTicket, periodo: solicitud.periodo };
  if (solicitud.estado === 'LISTO') {
    return {
      ...base,
      estado: 'LISTO',
      procesando: false,
      cntRegistros: solicitud.cnt_registros ?? undefined,
    };
  }

  const client = sireClient(tenant, secrets, options);
  const estado = await client.consultarTicket(solicitud.periodo, numTicket);

  if (estado.procesando) {
    await repo.actualizarSolicitud(solicitud.id, {
      estado: 'PROCESANDO',
      codEstadoProceso: estado.codEstadoProceso ?? null,
      desEstadoProceso: estado.desEstadoProceso ?? null,
    });
    return {
      ...base,
      estado: 'PROCESANDO',
      procesando: true,
      codEstadoProceso: estado.codEstadoProceso,
      desEstadoProceso: estado.desEstadoProceso,
    };
  }

  const fallar = async (mensaje: string): Promise<ConsultaResult> => {
    await repo.actualizarSolicitud(solicitud.id, {
      estado: 'ERROR',
      codEstadoProceso: estado.codEstadoProceso ?? null,
      desEstadoProceso: estado.desEstadoProceso ?? null,
      lastError: mensaje,
    });
    return {
      ...base,
      estado: 'ERROR',
      procesando: false,
      codEstadoProceso: estado.codEstadoProceso,
      desEstadoProceso: estado.desEstadoProceso,
      error: mensaje,
    };
  };

  if (estado.codEstadoProceso === ESTADO_PROCESADO_CON_ERRORES) {
    return fallar(estado.desEstadoProceso ?? 'SUNAT procesó la solicitud con errores');
  }
  const archivo = estado.archivos[0];
  if (!archivo) {
    return fallar('SUNAT dio el ticket por terminado pero no anunció ningún archivo de reporte');
  }

  const zip = await client.descargarArchivo(archivo);
  const key = artifactKey(
    tenant.ruc,
    `${solicitud.periodo.slice(0, 4)}-${solicitud.periodo.slice(4, 6)}-01`,
    `RVIE-${solicitud.periodo}-${numTicket}`,
    'zip',
  );
  await getStorage().put(key, zip, 'application/zip');

  const { items, descartadas } = parsePropuesta(await extraerTxt(zip));
  const insertados = await repo.reemplazarItems(tenant.tenant_id, solicitud.periodo, items);

  await repo.actualizarSolicitud(solicitud.id, {
    estado: 'LISTO',
    codEstadoProceso: estado.codEstadoProceso ?? null,
    desEstadoProceso: estado.desEstadoProceso ?? null,
    nomArchivoReporte: archivo.nomArchivoReporte,
    codTipoArchivoReporte: archivo.codTipoArchivoReporte,
    archivoPath: key,
    cntRegistros: insertados,
    lastError: null,
  });

  return {
    ...base,
    estado: 'LISTO',
    procesando: false,
    codEstadoProceso: estado.codEstadoProceso,
    desEstadoProceso: estado.desEstadoProceso,
    cntRegistros: insertados,
    descartadas: descartadas.length,
  };
}

export interface ComprobanteResumen {
  tipo_comprobante: string;
  serie: string;
  correlativo: string;
  fecha_emision: string | null;
  moneda: string;
  monto_total: number;
}

export interface DiferenciaImporte {
  tipo_comprobante: string;
  serie: string;
  correlativo: string;
  monto_sunat: number;
  monto_sistema: number;
  diferencia: number;
  moneda_sunat: string;
  moneda_sistema: string;
}

export interface ConciliacionResult {
  periodo: string;
  ruc: string;
  totales: {
    en_sunat: number;
    en_sistema: number;
    coincidentes: number;
    solo_en_sunat: number;
    solo_en_sistema: number;
    diferencias: number;
  };
  /** SUNAT lo tiene y el sistema no. Normal si la empresa emite por otro canal. */
  solo_en_sunat: ComprobanteResumen[];
  /** Emitido y aceptado aquí, pero ausente de la propuesta. Hay que revisarlo. */
  solo_en_sistema: ComprobanteResumen[];
  diferencias: DiferenciaImporte[];
}

interface DocumentoEmitido {
  tipo_comprobante: string;
  serie: string;
  correlativo: string;
  fecha_emision: Date;
  moneda: string;
  monto_total: string;
}

/**
 * Compara la propuesta de SUNAT contra los comprobantes emitidos por este
 * servicio en el mismo periodo.
 *
 * Se contrastan sólo los comprobantes vigentes (aceptados): los rechazados no
 * existen para SUNAT y los anulados fueron dados de baja, de modo que su
 * ausencia de la propuesta es lo correcto y contarlos como faltantes sería un
 * falso positivo.
 */
export async function conciliar(tenant: TenantRow, periodo: string): Promise<ConciliacionResult> {
  const [propuesta, { rows: emitidos }] = await Promise.all([
    repo.listarItems(tenant.tenant_id, periodo),
    query<DocumentoEmitido>(
      `SELECT tipo_comprobante, serie, correlativo, fecha_emision, moneda, monto_total
       FROM electronic_documents
       WHERE tenant_id = $1
         AND to_char(fecha_emision, 'YYYYMM') = $2
         AND sunat_state = ANY($3)`,
      [tenant.tenant_id, periodo, ESTADOS_VIGENTES],
    ),
  ]);

  const porClave = new Map(
    propuesta.map((p) => [claveComprobante(p.tipo_comprobante, p.serie, p.correlativo), p]),
  );

  // Consolidados diarios: una sola fila de la propuesta representa un rango de
  // boletas o tickets. Sin esto, cada boleta del rango se reportaría como
  // "sólo en el sistema" y la conciliación sería inservible para retail.
  const rangos = propuesta
    .filter((p) => p.correlativo_final && p.correlativo_final !== p.correlativo)
    .map((p) => ({
      clave: claveComprobante(p.tipo_comprobante, p.serie, p.correlativo),
      tipo: p.tipo_comprobante.padStart(2, '0'),
      serie: p.serie.toUpperCase(),
      desde: Number(normalizarNumero(p.correlativo)),
      hasta: Number(normalizarNumero(p.correlativo_final!)),
    }))
    .filter((r) => Number.isFinite(r.desde) && Number.isFinite(r.hasta));

  /** Clave de la fila consolidada que cubre el comprobante, si la hay. */
  const rangoQueCubre = (tipo: string, serie: string, correlativo: string): string | undefined => {
    const n = Number(normalizarNumero(correlativo));
    if (!Number.isFinite(n)) return undefined;
    return rangos.find((r) =>
      r.tipo === tipo.padStart(2, '0') && r.serie === serie.toUpperCase()
      && n >= r.desde && n <= r.hasta)?.clave;
  };

  const solo_en_sistema: ComprobanteResumen[] = [];
  const diferencias: DiferenciaImporte[] = [];
  const emparejadas = new Set<string>();
  let coincidentes = 0;

  for (const doc of emitidos) {
    const clave = claveComprobante(doc.tipo_comprobante, doc.serie, doc.correlativo);
    const enSunat = porClave.get(clave);

    if (!enSunat) {
      // El consolidado que lo cubre queda emparejado: si no, la propia fila de
      // rango se reportaría después como "sólo en SUNAT".
      const rango = rangoQueCubre(doc.tipo_comprobante, doc.serie, doc.correlativo);
      if (rango) {
        emparejadas.add(rango);
        coincidentes++;
      } else {
        solo_en_sistema.push(resumenDeDocumento(doc));
      }
      continue;
    }

    emparejadas.add(clave);
    coincidentes++;

    const montoSunat = Number(enSunat.monto_total);
    const montoSistema = Number(doc.monto_total);
    const diferencia = montoSunat - montoSistema;
    if (Math.abs(diferencia) > TOLERANCIA_IMPORTE || enSunat.moneda !== doc.moneda) {
      diferencias.push({
        tipo_comprobante: doc.tipo_comprobante,
        serie: doc.serie,
        correlativo: doc.correlativo,
        monto_sunat: redondear(montoSunat),
        monto_sistema: redondear(montoSistema),
        diferencia: redondear(diferencia),
        moneda_sunat: enSunat.moneda,
        moneda_sistema: doc.moneda,
      });
    }
  }

  const solo_en_sunat = propuesta
    .filter((p) => !emparejadas.has(claveComprobante(p.tipo_comprobante, p.serie, p.correlativo)))
    .map((p) => ({
      tipo_comprobante: p.tipo_comprobante,
      serie: p.serie,
      correlativo: p.correlativo,
      fecha_emision: p.fecha_emision ? isoDay(p.fecha_emision) : null,
      moneda: p.moneda,
      monto_total: redondear(Number(p.monto_total)),
    }));

  return {
    periodo,
    ruc: tenant.ruc,
    totales: {
      en_sunat: propuesta.length,
      en_sistema: emitidos.length,
      coincidentes,
      solo_en_sunat: solo_en_sunat.length,
      solo_en_sistema: solo_en_sistema.length,
      diferencias: diferencias.length,
    },
    solo_en_sunat,
    solo_en_sistema,
    diferencias,
  };
}

function resumenDeDocumento(doc: DocumentoEmitido): ComprobanteResumen {
  return {
    tipo_comprobante: doc.tipo_comprobante,
    serie: doc.serie,
    correlativo: doc.correlativo,
    fecha_emision: isoDay(doc.fecha_emision),
    moneda: doc.moneda,
    monto_total: redondear(Number(doc.monto_total)),
  };
}

function isoDay(value: Date | string): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

function redondear(n: number): number {
  return Math.round(n * 100) / 100;
}
