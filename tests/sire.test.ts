/**
 * Pruebas del cliente SIRE y del parseo de la propuesta del RVIE.
 *
 * No tocan SUNAT: levantan un servidor HTTP local que imita las respuestas
 * documentadas en el *Manual de servicios Web Api Ventas v22* y apuntan el
 * cliente a él. El SIRE no tiene ambiente de pruebas, así que ésta es la única
 * verificación posible hasta contar con un RUC productivo.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import JSZip from 'jszip';

import { clearTokenCache, getSunatToken } from '../src/sunat/oauth.ts';
import { SireRestClient } from '../src/sunat/sire.ts';
import { SunatError } from '../src/sunat/errors.ts';
import {
  CAMPOS_PROPUESTA, claveComprobante, normalizarNumero, parseFecha,
  parseImporte, parsePropuesta,
} from '../src/sire/propuesta.ts';

const AQUI = dirname(fileURLToPath(import.meta.url));

const CREDS = {
  ruc: '20000000001',
  solUser: 'MODDATOS',
  solPass: 'clave-sol',
  clientId: 'client-abc',
  clientSecret: 'secret-xyz',
};

interface Peticion {
  method: string;
  path: string;
  query: URLSearchParams;
  body: string;
  authorization?: string;
}

/** Respuesta que el servidor devolverá para la siguiente petición a una ruta. */
type Handler = (req: Peticion) => { status?: number; body?: string; buffer?: Buffer; type?: string };

let server: Server;
let baseUrl = '';
let peticiones: Peticion[] = [];
let handlers: Record<string, Handler> = {};
let tokenSeq = 0;

/** Ruta lógica de una petición, para indexar los handlers. */
function rutaDe(path: string): string {
  if (path.includes('/oauth2/token')) return 'token';
  if (path.includes('exportapropuesta')) return 'exportapropuesta';
  if (path.includes('consultaestadotickets')) return 'consultaestadotickets';
  if (path.includes('archivoreporte')) return 'archivoreporte';
  return 'desconocida';
}

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const peticion: Peticion = {
        method: req.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        body: Buffer.concat(chunks).toString('utf8'),
        authorization: req.headers.authorization,
      };
      peticiones.push(peticion);

      const handler = handlers[rutaDe(url.pathname)];
      if (!handler) {
        res.writeHead(404).end('sin handler');
        return;
      }
      const out = handler(peticion);
      res.writeHead(out.status ?? 200, { 'content-type': out.type ?? 'application/json' });
      res.end(out.buffer ?? out.body ?? '');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${dir.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  peticiones = [];
  tokenSeq = 0;
  clearTokenCache();
  handlers = {
    token: () => ({ body: JSON.stringify({ access_token: `tok-${++tokenSeq}`, expires_in: 3600 }) }),
  };
});

function clienteSire(): SireRestClient {
  return new SireRestClient('produccion', CREDS, {
    baseUrl: `${baseUrl}/v1/contribuyente/migeigv/libros`,
    tokenBaseUrl: `${baseUrl}/v1/clientessol`,
  });
}

// ---------------------------------------------------------------------------

describe('token OAuth2 del SIRE', () => {
  test('usa el grant password con el usuario SOL concatenado al RUC', async () => {
    await clienteSire().token();

    const token = peticiones.find((p) => rutaDe(p.path) === 'token');
    assert.ok(token, 'no se pidió el token');
    assert.equal(token.method, 'POST');
    assert.equal(token.path, '/v1/clientessol/client-abc/oauth2/token/');

    const body = new URLSearchParams(token.body);
    assert.equal(body.get('grant_type'), 'password');
    assert.equal(body.get('scope'), 'https://api-sire.sunat.gob.pe');
    assert.equal(body.get('client_id'), 'client-abc');
    assert.equal(body.get('client_secret'), 'secret-xyz');
    // Es la regla del manual: RUC (11) + usuario SOL, sin separador.
    assert.equal(body.get('username'), '20000000001MODDATOS');
    assert.equal(body.get('password'), 'clave-sol');
  });

  test('el caché distingue por scope, no sólo por client_id', async () => {
    // Regresión: un mismo client_id sirve para varias APIs de SUNAT. Si el
    // caché ignorase el scope, la segunda llamada recibiría el token de la
    // primera y SUNAT respondería 401 en la API equivocada.
    const comun = {
      tokenBaseUrl: `${baseUrl}/v1/clientessol`,
      clientId: CREDS.clientId,
      clientSecret: CREDS.clientSecret,
    };
    const cpe = await getSunatToken({
      ...comun,
      scope: 'https://api-cpe.sunat.gob.pe',
      grantType: 'client_credentials',
    });
    const sire = await getSunatToken({
      ...comun,
      scope: 'https://api-sire.sunat.gob.pe',
      grantType: 'password',
      username: '20000000001MODDATOS',
      password: 'clave-sol',
    });

    assert.notEqual(cpe, sire);
    assert.equal(peticiones.filter((p) => rutaDe(p.path) === 'token').length, 2);
  });

  test('reutiliza el token dentro del mismo scope', async () => {
    const cliente = clienteSire();
    await cliente.token();
    await cliente.token();
    assert.equal(peticiones.filter((p) => rutaDe(p.path) === 'token').length, 1);
  });
});

describe('ciclo de descarga de la propuesta', () => {
  test('exportapropuesta pide TXT y devuelve el ticket', async () => {
    handlers.exportapropuesta = () => ({ body: JSON.stringify({ numTicket: '20260000001234' }) });

    const { numTicket } = await clienteSire().exportarPropuesta('202606');
    assert.equal(numTicket, '20260000001234');

    const p = peticiones.find((x) => rutaDe(x.path) === 'exportapropuesta')!;
    assert.equal(p.path, '/v1/contribuyente/migeigv/libros/rvie/propuesta/web/propuesta/202606/exportapropuesta');
    assert.equal(p.query.get('codTipoArchivo'), '0');
    assert.equal(p.authorization, 'Bearer tok-1');
  });

  test('consultaestadotickets: 05 sigue procesando, 04 es terminal', async () => {
    handlers.consultaestadotickets = (req) => ({
      body: JSON.stringify({
        registros: [{
          numTicket: req.query.get('numTicket'),
          codEstadoProceso: '05',
          desEstadoProceso: 'En proceso',
          archivoReporte: [],
        }],
      }),
    });
    const enProceso = await clienteSire().consultarTicket('202606', '20260000001234');
    assert.equal(enProceso.procesando, true);
    assert.equal(enProceso.archivos.length, 0);

    handlers.consultaestadotickets = (req) => ({
      body: JSON.stringify({
        registros: [{
          numTicket: req.query.get('numTicket'),
          codEstadoProceso: '04',
          desEstadoProceso: 'Procesado sin errores',
          detalleTicket: { cntFilasvalidada: 4, cntCPInformados: 4, cntCPError: 0 },
          // SUNAT escribe el campo sin la "r" de "Archivo".
          archivoReporte: [{
            codTipoAchivoReporte: '01',
            nomArchivoReporte: '20000000001-CPF-202606-01.zip',
          }],
        }],
      }),
    });
    const listo = await clienteSire().consultarTicket('202606', '20260000001234');
    assert.equal(listo.procesando, false);
    assert.equal(listo.cntFilasValidadas, 4);
    assert.equal(listo.archivos[0]?.nomArchivoReporte, '20000000001-CPF-202606-01.zip');
    // La errata queda normalizada en un único punto.
    assert.equal(listo.archivos[0]?.codTipoArchivoReporte, '01');

    const p = peticiones.filter((x) => rutaDe(x.path) === 'consultaestadotickets').at(-1)!;
    assert.equal(p.query.get('perIni'), '202606');
    assert.equal(p.query.get('perFin'), '202606');
  });

  test('acota el rango al periodo consultado y filtra el ticket pedido', async () => {
    handlers.consultaestadotickets = () => ({
      body: JSON.stringify({
        registros: [
          { numTicket: '20260000009999', codEstadoProceso: '04', archivoReporte: [] },
          { numTicket: '20260000001234', codEstadoProceso: '06', archivoReporte: [] },
        ],
      }),
    });
    const r = await clienteSire().consultarTicket('202606', '20260000001234');
    assert.equal(r.numTicket, '20260000001234');
    assert.equal(r.codEstadoProceso, '06');
  });

  test('archivoreporte manda "null" literal cuando SUNAT no da el tipo', async () => {
    handlers.archivoreporte = () => ({ buffer: Buffer.from('zip-falso'), type: 'application/zip' });

    await clienteSire().descargarArchivo({
      nomArchivoReporte: '20000000001-CPF-202606-01.zip',
      codTipoArchivoReporte: null,
    });

    const p = peticiones.find((x) => rutaDe(x.path) === 'archivoreporte')!;
    assert.equal(p.query.get('nomArchivoReporte'), '20000000001-CPF-202606-01.zip');
    // El manual lo exige explícitamente: reenviar el mismo valor (null).
    assert.equal(p.query.get('codTipoArchivoReporte'), 'null');
    assert.equal(p.query.get('codLibro'), '140000');
  });

  test('descargarArchivo devuelve el ZIP sin tocarlo', async () => {
    handlers.archivoreporte = () => ({ buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04]), type: 'application/zip' });
    const zip = await clienteSire().descargarArchivo({
      nomArchivoReporte: 'x.zip',
      codTipoArchivoReporte: '01',
    });
    assert.deepEqual([...zip], [0x50, 0x4b, 0x03, 0x04]);
  });
});

describe('errores de SUNAT', () => {
  test('un 422 propaga el código interno, no el HTTP', async () => {
    handlers.exportapropuesta = () => ({
      status: 422,
      body: JSON.stringify({
        cod: '422',
        msg: 'Unprocessable Entity',
        errors: [{ cod: '1007', msg: 'El perTributario de búsqueda no debe ser mayor a la fecha actual' }],
      }),
    });

    await assert.rejects(
      () => clienteSire().exportarPropuesta('209912'),
      (err: unknown) => {
        assert.ok(err instanceof SunatError);
        // 1007 identifica la causa; 422 sólo dice "algo falló".
        assert.equal(err.code, '1007');
        assert.match(err.message, /no debe ser mayor a la fecha actual/);
        return true;
      },
    );
  });

  test('credenciales rechazadas en el token dan un error de configuración', async () => {
    handlers.token = () => ({ status: 401, body: '{"error":"invalid_client"}' });
    await assert.rejects(
      () => clienteSire().exportarPropuesta('202606'),
      (err: unknown) => {
        assert.ok(err instanceof SunatError);
        assert.equal(err.code, '0100');
        assert.equal(err.retryable, true);
        return true;
      },
    );
  });
});

describe('parseo del archivo plano', () => {
  let txt = '';
  before(async () => {
    txt = await readFile(join(AQUI, 'fixtures', 'propuesta-rvie.txt'), 'utf8');
  });

  test('el mapa de columnas coincide con el Anexo N.º 2', () => {
    // Los números son los del texto legal: si SUNAT los mueve, esta prueba lo
    // señala antes de que la conciliación empiece a mentir.
    assert.equal(CAMPOS_PROPUESTA.periodo, 3);
    assert.equal(CAMPOS_PROPUESTA.carSunat, 4);
    assert.equal(CAMPOS_PROPUESTA.tipoComprobante, 7);
    assert.equal(CAMPOS_PROPUESTA.serie, 8);
    assert.equal(CAMPOS_PROPUESTA.numero, 9);
    assert.equal(CAMPOS_PROPUESTA.clienteRazonSocial, 13);
    assert.equal(CAMPOS_PROPUESTA.montoTotal, 26);
  });

  test('salta la cabecera y lee cada campo en su sitio', () => {
    const { items, descartadas } = parsePropuesta(txt);
    assert.equal(descartadas.length, 0);
    assert.equal(items.length, 4);

    const factura = items[0]!;
    assert.equal(factura.periodo, '202606');
    assert.equal(factura.carSunat, '202606000000000000000000001');
    assert.equal(factura.carSunat!.length, 27, 'el CAR mide 27 caracteres según el Anexo N.º 2');
    assert.equal(factura.tipoComprobante, '01');
    assert.equal(factura.serie, 'F001');
    assert.equal(factura.numero, '123');
    assert.equal(factura.numeroFinal, null);
    assert.equal(factura.fechaEmision, '2026-06-15');
    assert.equal(factura.clienteTipoDoc, '6');
    assert.equal(factura.clienteNumDoc, '20123456789');
    assert.equal(factura.clienteRazonSocial, 'CLIENTE UNO S.A.C.');
    assert.equal(factura.moneda, 'PEN');
    assert.equal(factura.montoTotal, 118);
  });

  test('conserva el rango de un consolidado diario de boletas', () => {
    const boletas = parsePropuesta(txt).items.find((i) => i.tipoComprobante === '03')!;
    assert.equal(boletas.serie, 'B001');
    assert.equal(boletas.numero, '1');
    assert.equal(boletas.numeroFinal, '50');
    assert.equal(boletas.clienteRazonSocial, null);
    assert.equal(boletas.montoTotal, 500);
  });

  test('guarda la línea cruda para poder reparsear', () => {
    const [primero] = parsePropuesta(txt).items;
    assert.equal(primero!.raw.length, 28);
    assert.equal(primero!.raw[0], '20000000001');
  });

  test('aparta las líneas mal formadas en vez de tumbar la carga', () => {
    const { items, descartadas } = parsePropuesta(
      `20000000001|EMPRESA|202606|CAR1|15/06/2026|15/06/2026|01|F001|123||6|20123456789|CLI|0|0|0|0|0|0|0|0|0|0|0|0|118.00|PEN|1.000\n`
      + `20000000001|EMPRESA|202606|truncada\n`,
    );
    assert.equal(items.length, 1);
    assert.equal(descartadas.length, 1);
    assert.equal(descartadas[0]!.linea, 2);
  });

  test('recorta espacios alrededor de los campos', () => {
    const { items } = parsePropuesta(
      '20000000001| EMPRESA |202606| CAR1 |15/06/2026|15/06/2026| 01 | F001 | 123 ||6|20123456789|CLI|0|0|0|0|0|0|0|0|0|0|0|0| 118.00 | PEN |1.000',
    );
    assert.equal(items[0]!.tipoComprobante, '01');
    assert.equal(items[0]!.serie, 'F001');
    assert.equal(items[0]!.montoTotal, 118);
    assert.equal(items[0]!.moneda, 'PEN');
  });

  test('el ZIP de SUNAT se abre y se parsea de punta a punta', async () => {
    const zip = new JSZip();
    zip.file('20000000001-CPF-202606-01.txt', txt);
    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });

    const { extraerTxt } = await import('../src/sire/propuesta.ts');
    const { items } = parsePropuesta(await extraerTxt(buffer));
    assert.equal(items.length, 4);
  });
});

describe('normalización para conciliar', () => {
  test('el relleno de ceros no impide emparejar', () => {
    assert.equal(normalizarNumero('00000123'), '123');
    assert.equal(
      claveComprobante('1', 'f001', '00000123'),
      claveComprobante('01', 'F001', '123'),
    );
  });

  test('respeta los números no numéricos', () => {
    assert.equal(normalizarNumero('A-15'), 'A-15');
  });

  test('fechas e importes ilegibles no rompen el parseo', () => {
    assert.equal(parseFecha('31/12/2026'), '2026-12-31');
    assert.equal(parseFecha('2026-12-31'), null);
    assert.equal(parseFecha(null), null);
    assert.equal(parseImporte('1180.50'), 1180.5);
    assert.equal(parseImporte(''), 0);
    assert.equal(parseImporte('n/a'), 0);
  });
});
