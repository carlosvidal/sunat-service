import type { FastifyInstance } from 'fastify';
import { periodoParamsSchema, ticketParamsSchema } from '../../domain/sire.ts';
import { listarItems, ultimaSolicitud } from '../../repositories/sire.ts';
import { conciliar, consultarSolicitud, solicitarPropuesta } from '../../services/rvie.ts';
import { getQueue, redisEnabled } from '../../queue/index.ts';
import { getStorage } from '../../storage/index.ts';
import { tenantCtx } from '../auth.ts';
import { sendError } from '../errors.ts';
import { respuesta } from '../openapi.ts';

const seguridad = [{ bearerAuth: [] }];

const PERIODO_PARAM = {
  type: 'object',
  properties: {
    periodo: { type: 'string', description: 'Periodo tributario en formato YYYYMM (ej. 202608).' },
  },
} as const;

/**
 * SIRE — Registro de Ventas e Ingresos Electrónico (RVIE), en modo lectura.
 *
 * Descarga la propuesta que SUNAT construye con todos los CPE que recibió del
 * contribuyente y la contrasta con lo emitido por este servicio. No acepta,
 * reemplaza ni registra preliminares: esas operaciones tienen efecto legal
 * sobre el registro del contribuyente.
 */
export async function sireRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', app.requireTenant);

  app.post('/rvie/:periodo/propuesta', {
    schema: {
      tags: ['sire'],
      summary: 'Solicitar la propuesta del RVIE',
      description:
        'Pide a SUNAT que genere la propuesta del periodo. Es asíncrono: devuelve un ticket. '
        + 'Si ya hay una solicitud en curso para el mismo periodo se devuelve esa, para no gastar cuota del API. '
        + 'Con Redis configurado, el seguimiento del ticket se encola automáticamente.',
      security: seguridad,
      params: PERIODO_PARAM,
      response: {
        200: respuesta('Ticket de la solicitud.'),
        400: respuesta('Periodo inválido, empresa en beta o sin credenciales de API SUNAT.'),
      },
    },
  }, async (req, reply) => {
    try {
      const { tenant, secrets } = tenantCtx(req);
      const { periodo } = periodoParamsSchema.parse(req.params);
      const result = await solicitarPropuesta(tenant, await secrets(), periodo);

      if (redisEnabled() && !result.reutilizada) {
        await getQueue().add(
          'sire-ticket',
          { type: 'sire-ticket', tenantId: tenant.tenant_id, periodo, ticket: result.numTicket },
          { delay: 60_000 },
        );
      }
      return reply.send({
        periodo: result.periodo,
        ticket: result.numTicket,
        reutilizada: result.reutilizada,
        seguimiento: redisEnabled() ? 'automatico' : 'manual',
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/rvie/tickets/:ticket', {
    schema: {
      tags: ['sire'],
      summary: 'Consultar el ticket de una solicitud',
      description:
        'Consulta el estado en SUNAT y, cuando ha terminado, descarga el archivo y persiste sus registros. '
        + 'Es idempotente: una solicitud ya resuelta no vuelve a llamar a SUNAT.',
      security: seguridad,
      params: {
        type: 'object',
        properties: { ticket: { type: 'string', description: 'Número de ticket devuelto por SUNAT.' } },
      },
      response: {
        200: respuesta('Estado de la solicitud.'),
        400: respuesta('El ticket no corresponde a ninguna solicitud de la empresa.'),
      },
    },
  }, async (req, reply) => {
    try {
      const { tenant, secrets } = tenantCtx(req);
      const { ticket } = ticketParamsSchema.parse(req.params);
      return reply.send(await consultarSolicitud(tenant, await secrets(), ticket));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/rvie/:periodo/propuesta', {
    schema: {
      tags: ['sire'],
      summary: 'Registros de la propuesta descargada',
      description: 'Comprobantes de la propuesta ya descargada para el periodo, con el estado de la última solicitud.',
      security: seguridad,
      params: PERIODO_PARAM,
      response: { 200: respuesta('Registros de la propuesta.') },
    },
  }, async (req, reply) => {
    try {
      const { tenant } = tenantCtx(req);
      const { periodo } = periodoParamsSchema.parse(req.params);
      const [solicitud, items] = await Promise.all([
        ultimaSolicitud(tenant.tenant_id, periodo),
        listarItems(tenant.tenant_id, periodo),
      ]);
      return reply.send({
        periodo,
        solicitud: solicitud
          ? {
            ticket: solicitud.num_ticket,
            estado: solicitud.estado,
            archivo: solicitud.nom_archivo_reporte,
            actualizado: solicitud.updated_at,
            error: solicitud.last_error,
          }
          : null,
        total: items.length,
        registros: items.map((i) => ({
          car_sunat: i.car_sunat,
          tipo_comprobante: i.tipo_comprobante,
          serie: i.serie,
          correlativo: i.correlativo,
          correlativo_final: i.correlativo_final,
          fecha_emision: i.fecha_emision,
          cliente: {
            tipo_doc: i.cliente_tipo_doc,
            num_doc: i.cliente_num_doc,
            razon_social: i.cliente_razon_social,
          },
          moneda: i.moneda,
          monto_total: Number(i.monto_total),
        })),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/rvie/:periodo/conciliacion', {
    schema: {
      tags: ['sire'],
      summary: 'Conciliar la propuesta con lo emitido',
      description:
        'Compara la propuesta de SUNAT con los comprobantes aceptados que este servicio emitió en el periodo. '
        + '`solo_en_sunat` es informativo (la empresa puede emitir por otros canales); `solo_en_sistema` señala '
        + 'comprobantes que SUNAT no tiene registrados y hay que revisar.',
      security: seguridad,
      params: PERIODO_PARAM,
      response: { 200: respuesta('Resultado de la conciliación.') },
    },
  }, async (req, reply) => {
    try {
      const { tenant } = tenantCtx(req);
      const { periodo } = periodoParamsSchema.parse(req.params);
      return reply.send(await conciliar(tenant, periodo));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/rvie/:periodo/archivo', {
    schema: {
      tags: ['sire'],
      summary: 'Descargar el archivo original de SUNAT',
      description: 'Devuelve el ZIP tal como lo entregó SUNAT, sin procesar.',
      security: seguridad,
      params: PERIODO_PARAM,
      response: {
        200: respuesta('ZIP con el archivo plano de la propuesta.'),
        404: respuesta('Todavía no se ha descargado ninguna propuesta para el periodo.'),
      },
    },
  }, async (req, reply) => {
    try {
      const { tenant } = tenantCtx(req);
      const { periodo } = periodoParamsSchema.parse(req.params);
      const solicitud = await ultimaSolicitud(tenant.tenant_id, periodo);
      if (!solicitud?.archivo_path) {
        return reply.code(404).send({ code: 404, message: 'No hay propuesta descargada para el periodo' });
      }
      const contenido = await getStorage().get(solicitud.archivo_path);
      return reply
        .header('content-type', 'application/zip')
        .header('content-disposition', `attachment; filename="RVIE-${tenant.ruc}-${periodo}.zip"`)
        .send(contenido);
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
