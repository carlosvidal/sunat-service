import { SunatSoapClient } from '../sunat/soap.ts';
import { SunatError, SunatTransportError } from '../sunat/errors.ts';
import type { Ambiente } from '../sunat/endpoints.ts';
import {
  interpretarVerificacionSol, TICKET_INEXISTENTE, type ResultadoSol, type VerificacionSol,
} from '../domain/sol-check.ts';

/** Consulta un ticket inexistente para probar la clave SOL. Ver domain/sol-check.ts. */
export async function verificarSol(
  ambiente: Ambiente,
  creds: { ruc: string; solUser: string; solPass: string },
): Promise<VerificacionSol> {
  let r: ResultadoSol;
  try {
    const res = await new SunatSoapClient(ambiente, creds).getStatus(TICKET_INEXISTENTE);
    r = { kind: 'respuesta', statusCode: res.statusCode };
  } catch (err) {
    if (err instanceof SunatError) {
      r = { kind: 'sunat', code: err.code, message: err.message };
    } else if (err instanceof SunatTransportError) {
      r = { kind: 'transporte', message: err.message };
    } else {
      throw err;
    }
  }
  return interpretarVerificacionSol(r);
}
