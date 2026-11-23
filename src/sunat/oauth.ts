import { request } from 'undici';
import { config } from '../config.ts';
import { SunatError, SunatTransportError } from './errors.ts';

/**
 * Cliente OAuth2 de `api-seguridad.sunat.gob.pe`, compartido por todas las APIs
 * REST de SUNAT.
 *
 * SUNAT usa **dos grants distintos** sobre el mismo endpoint:
 *
 * - `client_credentials` para la GRE (scope `https://api-cpe.sunat.gob.pe`): basta
 *   con el par client_id/client_secret registrado en el portal SOL.
 * - `password` para el SIRE (scope `https://api-sire.sunat.gob.pe`): además del par
 *   de la aplicación exige las credenciales del usuario SOL, porque las operaciones
 *   se ejecutan en nombre del contribuyente. `username` es la concatenación del RUC
 *   con el usuario SOL (20 caracteres).
 */
export type SunatGrantType = 'client_credentials' | 'password';

export interface TokenRequest {
  /** Base del servicio de seguridad, sin el client_id: `.../v1/clientessol`. */
  tokenBaseUrl: string;
  clientId: string;
  clientSecret: string;
  /** URI del API a consumir: `https://api-cpe.sunat.gob.pe`, `https://api-sire.sunat.gob.pe`… */
  scope: string;
  grantType: SunatGrantType;
  /** Sólo para `password`: `${ruc}${solUser}`. */
  username?: string;
  /** Sólo para `password`: la clave SOL. */
  password?: string;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();

/**
 * La clave incluye el **scope** y el usuario, no sólo el client_id: un mismo
 * client_id sirve para varias APIs de SUNAT con scopes distintos, y devolver un
 * token de `api-cpe` para una llamada a `api-sire` produce un 401 difícil de
 * diagnosticar.
 */
function cacheKey(req: TokenRequest): string {
  return [req.tokenBaseUrl, req.clientId, req.scope, req.username ?? ''].join('|');
}

/** Obtiene (y cachea hasta 60 s antes de expirar) un token de acceso de SUNAT. */
export async function getSunatToken(req: TokenRequest): Promise<string> {
  const key = cacheKey(req);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.token;

  const params: Record<string, string> = {
    grant_type: req.grantType,
    scope: req.scope,
    client_id: req.clientId,
    client_secret: req.clientSecret,
  };
  if (req.grantType === 'password') {
    if (!req.username || !req.password) {
      throw new SunatTransportError('El grant "password" de SUNAT exige usuario y clave SOL');
    }
    params.username = req.username;
    params.password = req.password;
  }

  const url = `${req.tokenBaseUrl}/${req.clientId}/oauth2/token/`;
  const res = await request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    headersTimeout: config.sunat.timeoutMs,
    bodyTimeout: config.sunat.timeoutMs,
  }).catch((err) => {
    throw new SunatTransportError(`No se pudo obtener el token de SUNAT: ${(err as Error).message}`, err);
  });

  const text = await res.body.text();
  if (res.statusCode >= 300) {
    throw new SunatError(
      '0100',
      `SUNAT rechazó las credenciales de API para ${req.scope} (HTTP ${res.statusCode}): ${text.slice(0, 300)}`,
    );
  }
  const json = JSON.parse(text) as { access_token?: string; expires_in?: number };
  if (!json.access_token) throw new SunatTransportError('SUNAT no devolvió access_token');

  tokenCache.set(key, {
    token: json.access_token,
    expiresAt: Date.now() + Math.max(30, (json.expires_in ?? 3600) - 60) * 1000,
  });
  return json.access_token;
}

/** Vacía el caché de tokens. Pensado para las pruebas. */
export function clearTokenCache(): void {
  tokenCache.clear();
}
