import { randomUUID } from 'node:crypto';
import { query, withTransaction } from '../db/pool.ts';
import type { PropuestaItem } from '../sire/propuesta.ts';

export type SireEstado = 'SOLICITADO' | 'PROCESANDO' | 'LISTO' | 'ERROR';

export interface SolicitudRow {
  id: string;
  tenant_id: string;
  periodo: string;
  num_ticket: string;
  estado: SireEstado;
  cod_estado_proceso: string | null;
  des_estado_proceso: string | null;
  nom_archivo_reporte: string | null;
  cod_tipo_archivo_reporte: string | null;
  archivo_path: string | null;
  cnt_registros: number | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface PropuestaItemRow {
  id: string;
  tenant_id: string;
  periodo: string;
  car_sunat: string | null;
  tipo_comprobante: string;
  serie: string;
  correlativo: string;
  correlativo_final: string | null;
  fecha_emision: Date | null;
  cliente_tipo_doc: string | null;
  cliente_num_doc: string | null;
  cliente_razon_social: string | null;
  moneda: string;
  monto_total: string;
}

export async function crearSolicitud(
  tenantId: string,
  periodo: string,
  numTicket: string,
): Promise<SolicitudRow> {
  const { rows } = await query<SolicitudRow>(
    `INSERT INTO sire_solicitudes (id, tenant_id, periodo, num_ticket, estado)
     VALUES ($1, $2, $3, $4, 'SOLICITADO')
     ON CONFLICT (tenant_id, num_ticket) DO UPDATE SET updated_at = NOW()
     RETURNING *`,
    [randomUUID(), tenantId, periodo, numTicket],
  );
  return rows[0]!;
}

export interface SolicitudUpdate {
  estado?: SireEstado;
  codEstadoProceso?: string | null;
  desEstadoProceso?: string | null;
  nomArchivoReporte?: string | null;
  codTipoArchivoReporte?: string | null;
  archivoPath?: string | null;
  cntRegistros?: number | null;
  lastError?: string | null;
}

export async function actualizarSolicitud(id: string, u: SolicitudUpdate): Promise<void> {
  const sets: string[] = ['updated_at = NOW()'];
  const params: unknown[] = [];
  const push = (columna: string, value: unknown) => {
    params.push(value);
    sets.push(`${columna} = $${params.length}`);
  };

  if (u.estado !== undefined) push('estado', u.estado);
  if (u.codEstadoProceso !== undefined) push('cod_estado_proceso', u.codEstadoProceso);
  if (u.desEstadoProceso !== undefined) push('des_estado_proceso', u.desEstadoProceso);
  if (u.nomArchivoReporte !== undefined) push('nom_archivo_reporte', u.nomArchivoReporte);
  if (u.codTipoArchivoReporte !== undefined) push('cod_tipo_archivo_reporte', u.codTipoArchivoReporte);
  if (u.archivoPath !== undefined) push('archivo_path', u.archivoPath);
  if (u.cntRegistros !== undefined) push('cnt_registros', u.cntRegistros);
  if (u.lastError !== undefined) push('last_error', u.lastError);

  params.push(id);
  await query(`UPDATE sire_solicitudes SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
}

export async function buscarSolicitudPorTicket(
  tenantId: string,
  numTicket: string,
): Promise<SolicitudRow | null> {
  const { rows } = await query<SolicitudRow>(
    'SELECT * FROM sire_solicitudes WHERE tenant_id = $1 AND num_ticket = $2',
    [tenantId, numTicket],
  );
  return rows[0] ?? null;
}

/** Última solicitud del periodo, sea cual sea su estado. */
export async function ultimaSolicitud(tenantId: string, periodo: string): Promise<SolicitudRow | null> {
  const { rows } = await query<SolicitudRow>(
    `SELECT * FROM sire_solicitudes
     WHERE tenant_id = $1 AND periodo = $2
     ORDER BY created_at DESC LIMIT 1`,
    [tenantId, periodo],
  );
  return rows[0] ?? null;
}

/**
 * Solicitud del periodo todavía en vuelo y reciente. Sirve para no quemar cuota
 * del API pidiendo un ticket nuevo cuando ya hay uno en curso.
 */
export async function solicitudEnVuelo(
  tenantId: string,
  periodo: string,
  ventanaMinutos: number,
): Promise<SolicitudRow | null> {
  const { rows } = await query<SolicitudRow>(
    `SELECT * FROM sire_solicitudes
     WHERE tenant_id = $1 AND periodo = $2
       AND estado IN ('SOLICITADO','PROCESANDO')
       AND created_at > NOW() - ($3 || ' minutes')::interval
     ORDER BY created_at DESC LIMIT 1`,
    [tenantId, periodo, String(ventanaMinutos)],
  );
  return rows[0] ?? null;
}

/**
 * Reemplaza por completo los registros del periodo.
 *
 * Borrado + inserción en la misma transacción: una propuesta redescargada es la
 * verdad más reciente de SUNAT, y mezclarla con la anterior dejaría registros
 * fantasma de comprobantes que el contribuyente dio de baja.
 */
export async function reemplazarItems(
  tenantId: string,
  periodo: string,
  items: PropuestaItem[],
): Promise<number> {
  return withTransaction(async (client) => {
    await client.query(
      'DELETE FROM sire_propuesta_items WHERE tenant_id = $1 AND periodo = $2',
      [tenantId, periodo],
    );
    if (items.length === 0) return 0;

    let insertados = 0;
    // Se inserta por lotes para no rebasar el límite de parámetros de Postgres
    // (65535): 15 columnas × 1000 filas queda holgadamente por debajo.
    const COLUMNAS = 15;
    const TAMANO_LOTE = 1000;
    for (let inicio = 0; inicio < items.length; inicio += TAMANO_LOTE) {
      const lote = items.slice(inicio, inicio + TAMANO_LOTE);
      const valores: unknown[] = [];
      const filas = lote.map((item, i) => {
        const base = i * COLUMNAS;
        valores.push(
          randomUUID(), tenantId, periodo, item.carSunat, item.tipoComprobante,
          item.serie, item.numero, item.numeroFinal, item.fechaEmision,
          item.clienteTipoDoc, item.clienteNumDoc, item.clienteRazonSocial,
          item.moneda, item.montoTotal, JSON.stringify(item.raw),
        );
        const ph = Array.from({ length: COLUMNAS }, (_, k) => `$${base + k + 1}`);
        return `(${ph.join(', ')})`;
      });

      // La propuesta puede repetir una misma clave (por ejemplo un consolidado
      // reemitido); nos quedamos con la primera y no rompemos la carga entera.
      const { rowCount } = await client.query(
        `INSERT INTO sire_propuesta_items (
           id, tenant_id, periodo, car_sunat, tipo_comprobante,
           serie, correlativo, correlativo_final, fecha_emision,
           cliente_tipo_doc, cliente_num_doc, cliente_razon_social,
           moneda, monto_total, raw
         ) VALUES ${filas.join(', ')}
         ON CONFLICT (tenant_id, periodo, tipo_comprobante, serie, correlativo) DO NOTHING`,
        valores,
      );
      insertados += rowCount ?? 0;
    }
    return insertados;
  });
}

export async function listarItems(tenantId: string, periodo: string): Promise<PropuestaItemRow[]> {
  const { rows } = await query<PropuestaItemRow>(
    `SELECT id, tenant_id, periodo, car_sunat, tipo_comprobante, serie, correlativo,
            correlativo_final, fecha_emision, cliente_tipo_doc, cliente_num_doc,
            cliente_razon_social, moneda, monto_total
     FROM sire_propuesta_items
     WHERE tenant_id = $1 AND periodo = $2
     ORDER BY fecha_emision NULLS LAST, tipo_comprobante, serie, correlativo`,
    [tenantId, periodo],
  );
  return rows;
}
