import type { FastifyReply } from 'fastify';
import { ZodError } from 'zod';
import { ValidationError } from '../services/emitter.ts';
import { SunatError, SunatTransportError } from '../sunat/errors.ts';

export interface ApiError {
  code: number | string;
  message: string;
  errors?: unknown;
}

/**
 * Error de validación de los datos/certificado de una empresa emisora (alta o
 * actualización). Se traduce a HTTP 400 para que el integrador distinga "los
 * datos que enviaste están mal" de un error interno del servidor (500).
 *
 * `code` es un string identificable que el integrador puede inspeccionar:
 *   - 'invalid_certificate': el .pfx/PEM no abre, está corrupto o sin llave.
 *   - 'ruc_mismatch': el RUC del subject del certificado ≠ RUC declarado.
 */
export class InvalidTenantInputError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'InvalidTenantInputError';
    this.code = code;
  }
}

/** Traduce las excepciones del dominio a respuestas HTTP consistentes. */
export function sendError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof ZodError) {
    return reply.code(400).send({
      code: 400,
      message: 'Payload inválido',
      errors: err.issues.map((i) => ({ campo: i.path.join('.'), mensaje: i.message })),
    });
  }
  if (err instanceof ValidationError) {
    return reply.code(400).send({ code: 400, message: 'Comprobante inválido', errors: err.errors });
  }
  if (err instanceof SunatError) {
    return reply.code(422).send({ code: err.code, message: err.message, retryable: err.retryable });
  }
  if (err instanceof SunatTransportError) {
    return reply.code(503).send({ code: 503, message: err.message, retryable: true });
  }
  const message = (err as Error)?.message ?? 'Error interno';
  if ((err as { code?: string }).code === '23505') {
    // Hay varios índices únicos que pueden saltar aquí y significan cosas
    // distintas: el de idempotencia, el de serie+correlativo, el de RUC de
    // empresa y el de nombre de resumen. Asumir que cualquier 23505 es un
    // choque de correlativo es falso y despista al integrador —un RUC duplicado
    // se reportaría como "serie y correlativo ya registrados".
    if ((err as { constraint?: string }).constraint === 'uq_documents_idempotency') {
      return reply.code(409).send({
        code: 409,
        message: 'Hay una emisión en curso con esa clave de idempotencia',
        retryable: true,
      });
    }
    // Mensaje genérico para el resto: el cliente sabe que hubo colisión de
    // unicidad, pero no se le afirma una causa que quizás no sea la real.
    return reply.code(409).send({ code: 409, message: 'El registro ya existe' });
  }
  if (err instanceof InvalidTenantInputError) {
    // Datos/certificado de empresa inválidos: falla del cliente (400), no del
    // servidor. Se loguea a warn para mantener observabilidad sin ruido.
    reply.log.warn({ code: err.code }, 'datos de empresa inválidos');
    return reply.code(400).send({ code: err.code, message: err.message });
  }
  reply.log.error({ err }, 'error no manejado');
  return reply.code(500).send({ code: 500, message });
}
