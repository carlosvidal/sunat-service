/**
 * Verificación de la clave SOL sin emitir nada.
 *
 * Se consulta a SUNAT un ticket inexistente con `getStatus`, que vive en el
 * mismo servicio (`billService`) y pasa por la misma autenticación y política
 * que `sendBill`, pero no emite ni consume correlativo. Lo que importa es en
 * qué capa responde SUNAT:
 *  - 0102-0106: el usuario o la clave no autentican.
 *  - 0111: autentica, pero el usuario/RUC no tiene permiso de envío (perfil
 *    del usuario secundario, afiliación al SEE o un OSE aún vigente).
 *  - cualquier respuesta sobre el ticket: pasó autenticación y política, así
 *    que la clave sirve para emitir.
 */
export type ResultadoSol =
  | { kind: 'respuesta'; statusCode: string }
  | { kind: 'sunat'; code: string; message: string }
  | { kind: 'transporte'; message: string };

export type EstadoSol = 'ok' | 'credenciales_invalidas' | 'sin_perfil' | 'sin_respuesta' | 'indeterminado';

export interface VerificacionSol {
  estado: EstadoSol;
  code?: string;
  mensaje: string;
}

const CREDENCIALES = new Set(['0102', '0103', '0104', '0105', '0106']);

export function interpretarVerificacionSol(r: ResultadoSol): VerificacionSol {
  if (r.kind === 'transporte') {
    return { estado: 'sin_respuesta', mensaje: `SUNAT no respondió: ${r.message}` };
  }
  if (r.kind === 'respuesta') {
    return { estado: 'ok', code: r.statusCode, mensaje: 'La clave SOL autentica y tiene permiso de envío' };
  }
  if (CREDENCIALES.has(r.code)) {
    return { estado: 'credenciales_invalidas', code: r.code, mensaje: r.message };
  }
  if (r.code === '0111') {
    return { estado: 'sin_perfil', code: r.code, mensaje: r.message };
  }
  // Un error sobre el ticket inventado significa que ya pasó autenticación y
  // política: es la respuesta esperada con una clave que sirve.
  if (/ticket/i.test(r.message)) {
    return { estado: 'ok', code: r.code, mensaje: 'La clave SOL autentica y tiene permiso de envío' };
  }
  return { estado: 'indeterminado', code: r.code, mensaje: r.message };
}

/** Ticket con formato válido que no corresponde a ningún envío. */
export const TICKET_INEXISTENTE = '0000000000000';
