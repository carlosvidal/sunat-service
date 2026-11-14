/**
 * Qué hacer cuando `/send` recibe una `Idempotency-Key` que ya tiene documento.
 *
 * - `conflicto`: la emisión anterior sigue en curso; no hay resultado que
 *   devolver todavía (409, el llamante reconcilia con `GET /status`).
 * - `replay`: la emisión anterior terminó bien (o se anuló); se devuelve el
 *   mismo resultado sin volver a emitir ni consumir correlativo.
 * - `reemitir`: SUNAT respondió y el comprobante NO quedó registrado:
 *   RECHAZADO, o EXCEPCION con código (0100-1999, p. ej. el 0111 por perfil SOL
 *   o afiliación). Repetir ese resultado dejaría la venta bloqueada para
 *   siempre aunque el emisor ya haya corregido la causa. Se libera la clave del
 *   documento fallido y se emite de nuevo con otro correlativo.
 * - `reenviar`: EXCEPCION sin código de SUNAT (timeout, caída de red). No se
 *   sabe si SUNAT lo recibió, así que emitir otro correlativo podría duplicar
 *   la venta. Se reenvía el MISMO documento con el MISMO correlativo: si SUNAT
 *   ya lo tenía, responde 1033 en vez de registrar un segundo comprobante.
 * - `consultar`: SUNAT dijo que ya lo tiene registrado (1033/1032). Se pide su
 *   CDR con `getStatusCdr`; jamás se emite otro.
 */
export type DecisionReintento = 'conflicto' | 'replay' | 'reemitir' | 'reenviar' | 'consultar';

const EN_VUELO = new Set(['PENDIENTE', 'EN_COLA_SUNAT']);

/** SUNAT ya tiene ese serie-correlativo: registrado (1033) o informado/anulado/rechazado (1032). */
export const YA_REGISTRADO = new Set(['1032', '1033']);

export function decidirReintento(sunatState: string, sunatCode: string | null = null): DecisionReintento {
  if (EN_VUELO.has(sunatState)) return 'conflicto';
  if (sunatState === 'RECHAZADO') return 'reemitir';
  if (sunatState === 'EXCEPCION') {
    if (!sunatCode) return 'reenviar';
    if (YA_REGISTRADO.has(sunatCode)) return 'consultar';
    return 'reemitir';
  }
  return 'replay';
}
