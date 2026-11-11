/**
 * Qué hacer cuando `/send` recibe una `Idempotency-Key` que ya tiene documento.
 *
 * - `conflicto`: la emisión anterior sigue en curso; no hay resultado que
 *   devolver todavía (409, el llamante reconcilia con `GET /status`).
 * - `replay`: la emisión anterior terminó bien (o se anuló); se devuelve el
 *   mismo resultado sin volver a emitir ni consumir correlativo.
 * - `reemitir`: la emisión anterior terminó MAL (EXCEPCION/RECHAZADO). Repetir
 *   ese resultado dejaría la venta bloqueada para siempre: cada reintento
 *   devolvería el mismo error sin volver a SUNAT, aunque el emisor ya haya
 *   corregido la causa (p. ej. el 0111 por perfil SOL o afiliación). Se libera
 *   la clave del documento fallido y se emite de nuevo con otro correlativo.
 */
export type DecisionReintento = 'conflicto' | 'replay' | 'reemitir';

const EN_VUELO = new Set(['PENDIENTE', 'EN_COLA_SUNAT']);
const FALLIDOS = new Set(['EXCEPCION', 'RECHAZADO']);

export function decidirReintento(sunatState: string): DecisionReintento {
  if (EN_VUELO.has(sunatState)) return 'conflicto';
  if (FALLIDOS.has(sunatState)) return 'reemitir';
  return 'replay';
}
