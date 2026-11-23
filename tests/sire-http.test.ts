/**
 * Tests de integración del módulo SIRE: conciliación y rutas HTTP.
 *
 * Ninguno llega a SUNAT. La conciliación es pura base de datos, así que se
 * siembran a mano la propuesta y los comprobantes emitidos; las rutas que sí
 * saldrían a la red se ejercitan sólo hasta sus guardas.
 *
 * Requiere Postgres en localhost:5434. Sin él la suite se salta limpiamente.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  setupIntegrationSuite, createOperatorWithKey, cleanTablesBeforeEach, type IntegrationCtx,
} from './helpers.ts';

const ctx: IntegrationCtx = { app: null, masterKey: '', disponible: false };

const RUC = '20000000001';
const PERIODO = '202606';

setupIntegrationSuite(ctx, 'sire');
cleanTablesBeforeEach(ctx);

/** Da de alta una empresa y devuelve su tenant_id y su JWT de emisión. */
async function crearEmpresa(
  tenantId: string,
  environment: 'beta' | 'produccion',
): Promise<{ tenantId: string; token: string }> {
  const { key } = await createOperatorWithKey(ctx.app!, ctx.masterKey, `op-${tenantId}`);
  const { generateSelfSignedPfx } = await import('../src/security/certificate.ts');
  const pass = 'test-pass-123';
  const { pfx } = generateSelfSignedPfx(RUC, 'EMPRESA TEST', pass);
  const res = await ctx.app!.inject({
    method: 'POST',
    url: '/api/v1/companies',
    headers: { 'x-operator-key': key },
    payload: {
      tenant_id: tenantId,
      ruc: RUC,
      razon_social: 'EMPRESA TEST S.A.C.',
      domicilio_fiscal: {
        ubigueo: '150101', direccion: 'AV LIMA 100',
        departamento: 'LIMA', provincia: 'LIMA', distrito: 'LIMA',
      },
      sol_user: 'MODDATOS',
      sol_pass: 'MODDATOS',
      certificado: pfx.toString('base64'),
      cert_password: pass,
      environment,
    },
  });
  assert.equal(res.statusCode, 200, `alta de empresa falló: ${res.body}`);
  return { tenantId, token: (res.json() as { token: string }).token };
}

interface FilaPropuesta {
  tipo: string;
  serie: string;
  numero: string;
  final?: string;
  total: number;
  moneda?: string;
}

async function sembrarPropuesta(tenantId: string, filas: FilaPropuesta[]): Promise<void> {
  const { query } = await import('../src/db/pool.ts');
  for (const f of filas) {
    await query(
      `INSERT INTO sire_propuesta_items (
         id, tenant_id, periodo, car_sunat, tipo_comprobante, serie, correlativo,
         correlativo_final, fecha_emision, moneda, monto_total, raw
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        randomUUID(), tenantId, PERIODO, `CAR-${f.serie}-${f.numero}`, f.tipo, f.serie,
        f.numero, f.final ?? null, '2026-06-15', f.moneda ?? 'PEN', f.total, JSON.stringify([]),
      ],
    );
  }
}

interface FilaEmitida extends FilaPropuesta {
  estado?: string;
}

async function sembrarEmitidos(tenantId: string, filas: FilaEmitida[]): Promise<void> {
  const { query } = await import('../src/db/pool.ts');
  for (const f of filas) {
    await query(
      `INSERT INTO electronic_documents (
         id, tenant_id, tipo_comprobante, serie, correlativo, nombre_archivo,
         fecha_emision, moneda, monto_total, sunat_state, payload
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        randomUUID(), tenantId, f.tipo, f.serie, f.numero,
        `${RUC}-${f.tipo}-${f.serie}-${f.numero}`, '2026-06-15',
        f.moneda ?? 'PEN', f.total, f.estado ?? 'ACEPTADO', JSON.stringify({}),
      ],
    );
  }
}

describe('conciliación del RVIE', () => {
  test('clasifica coincidentes, faltantes y diferencias', async (t) => {
    if (!ctx.disponible) return t.skip();
    const { tenantId, token } = await crearEmpresa('sire-conc', 'beta');

    await sembrarPropuesta(tenantId, [
      { tipo: '01', serie: 'F001', numero: '123', total: 118.00 },              // coincide exacto
      { tipo: '01', serie: 'F001', numero: '124', total: 236.00 },              // difiere en 0.50
      { tipo: '01', serie: 'F001', numero: '125', total: 100.00 },              // difiere en 0.01
      { tipo: '03', serie: 'B001', numero: '1', final: '50', total: 500.00 },   // consolidado diario
      { tipo: '01', serie: 'F002', numero: '7', total: 1180.00, moneda: 'USD' }, // otro canal
    ]);
    await sembrarEmitidos(tenantId, [
      { tipo: '01', serie: 'F001', numero: '123', total: 118.00 },
      { tipo: '01', serie: 'F001', numero: '124', total: 236.50 },
      { tipo: '01', serie: 'F001', numero: '125', total: 100.01 },
      { tipo: '03', serie: 'B001', numero: '25', total: 10.00 },   // dentro del rango 1-50
      { tipo: '01', serie: 'F003', numero: '1', total: 50.00 },    // SUNAT no lo tiene
      { tipo: '01', serie: 'F004', numero: '1', total: 99.00, estado: 'ANULADO' },
      { tipo: '01', serie: 'F005', numero: '1', total: 77.00, estado: 'RECHAZADO' },
    ]);

    const res = await ctx.app!.inject({
      method: 'GET',
      url: `/api/v1/sire/rvie/${PERIODO}/conciliacion`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as {
      totales: Record<string, number>;
      solo_en_sunat: { serie: string; correlativo: string }[];
      solo_en_sistema: { serie: string; correlativo: string }[];
      diferencias: { serie: string; correlativo: string; diferencia: number }[];
    };

    // Los ANULADO y RECHAZADO no cuentan: su ausencia de la propuesta es correcta.
    assert.equal(body.totales.en_sistema, 5);
    assert.equal(body.totales.en_sunat, 5);
    // F001-123, F001-124, F001-125 exactos + B001-25 cubierto por el consolidado.
    assert.equal(body.totales.coincidentes, 4);

    assert.deepEqual(
      body.solo_en_sistema.map((d) => `${d.serie}-${d.correlativo}`),
      ['F003-1'],
    );
    // El consolidado B001 1-50 NO debe salir aquí: quedó emparejado por rango.
    assert.deepEqual(
      body.solo_en_sunat.map((d) => `${d.serie}-${d.correlativo}`),
      ['F002-7'],
    );

    const diffs = body.diferencias.map((d) => `${d.serie}-${d.correlativo}`).sort();
    assert.deepEqual(diffs, ['F001-124', 'F001-125']);
    // Una diferencia de un céntimo tiene que detectarse.
    const centimo = body.diferencias.find((d) => d.correlativo === '125')!;
    assert.equal(centimo.diferencia, -0.01);
  });

  test('empareja pese al relleno de ceros del correlativo', async (t) => {
    if (!ctx.disponible) return t.skip();
    const { tenantId, token } = await crearEmpresa('sire-ceros', 'beta');
    await sembrarPropuesta(tenantId, [{ tipo: '01', serie: 'F001', numero: '00000123', total: 118 }]);
    await sembrarEmitidos(tenantId, [{ tipo: '01', serie: 'F001', numero: '123', total: 118 }]);

    const res = await ctx.app!.inject({
      method: 'GET',
      url: `/api/v1/sire/rvie/${PERIODO}/conciliacion`,
      headers: { authorization: `Bearer ${token}` },
    });
    const body = res.json() as { totales: Record<string, number> };
    assert.equal(body.totales.coincidentes, 1);
    assert.equal(body.totales.solo_en_sunat, 0);
    assert.equal(body.totales.solo_en_sistema, 0);
  });

  test('un periodo sin propuesta descargada concilia en vacío, no falla', async (t) => {
    if (!ctx.disponible) return t.skip();
    const { token } = await crearEmpresa('sire-vacio', 'beta');
    const res = await ctx.app!.inject({
      method: 'GET',
      url: `/api/v1/sire/rvie/${PERIODO}/conciliacion`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 200);
    assert.equal((res.json() as { totales: { en_sunat: number } }).totales.en_sunat, 0);
  });
});

describe('guardas de las rutas SIRE', () => {
  test('sin token devuelve 401', async (t) => {
    if (!ctx.disponible) return t.skip();
    const res = await ctx.app!.inject({
      method: 'GET',
      url: `/api/v1/sire/rvie/${PERIODO}/conciliacion`,
    });
    assert.equal(res.statusCode, 401);
  });

  test('una empresa en beta no puede usar el SIRE', async (t) => {
    if (!ctx.disponible) return t.skip();
    const { token } = await crearEmpresa('sire-beta', 'beta');
    const res = await ctx.app!.inject({
      method: 'POST',
      url: `/api/v1/sire/rvie/${PERIODO}/propuesta`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(res.body, /no tiene ambiente de pruebas/);
  });

  test('en producción sin credenciales de API SUNAT también corta antes de la red', async (t) => {
    if (!ctx.disponible) return t.skip();
    const { token } = await crearEmpresa('sire-prod', 'produccion');
    const res = await ctx.app!.inject({
      method: 'POST',
      url: `/api/v1/sire/rvie/${PERIODO}/propuesta`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(res.body, /client_id/);
  });

  test('rechaza un periodo futuro y uno mal formado', async (t) => {
    if (!ctx.disponible) return t.skip();
    const { token } = await crearEmpresa('sire-periodo', 'produccion');
    for (const periodo of ['209912', '2026', '202613']) {
      const res = await ctx.app!.inject({
        method: 'POST',
        url: `/api/v1/sire/rvie/${periodo}/propuesta`,
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(res.statusCode, 400, `periodo ${periodo}: ${res.body}`);
    }
  });

  test('descargar el archivo sin propuesta previa devuelve 404', async (t) => {
    if (!ctx.disponible) return t.skip();
    const { token } = await crearEmpresa('sire-archivo', 'beta');
    const res = await ctx.app!.inject({
      method: 'GET',
      url: `/api/v1/sire/rvie/${PERIODO}/archivo`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 404);
  });

  test('consultar un ticket ajeno no filtra nada', async (t) => {
    if (!ctx.disponible) return t.skip();
    const { token } = await crearEmpresa('sire-ticket', 'produccion');
    const res = await ctx.app!.inject({
      method: 'GET',
      url: '/api/v1/sire/rvie/tickets/20260000009999',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(res.body, /No hay ninguna solicitud/);
  });
});

describe('persistencia de la propuesta', () => {
  test('reemplazar el periodo borra lo anterior y no duplica claves', async (t) => {
    if (!ctx.disponible) return t.skip();
    const { tenantId } = await crearEmpresa('sire-persist', 'beta');
    const { reemplazarItems, listarItems } = await import('../src/repositories/sire.ts');
    const { parsePropuesta } = await import('../src/sire/propuesta.ts');
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');

    const aqui = dirname(fileURLToPath(import.meta.url));
    const txt = await readFile(join(aqui, 'fixtures', 'propuesta-rvie.txt'), 'utf8');
    const { items } = parsePropuesta(txt);

    const primera = await reemplazarItems(tenantId, PERIODO, items);
    assert.equal(primera, 4);

    // Redescargar el mismo periodo no debe acumular ni chocar contra el índice.
    const segunda = await reemplazarItems(tenantId, PERIODO, items);
    assert.equal(segunda, 4);
    assert.equal((await listarItems(tenantId, PERIODO)).length, 4);

    // Una propuesta más corta (comprobantes dados de baja) deja sólo lo vigente.
    await reemplazarItems(tenantId, PERIODO, items.slice(0, 1));
    const finales = await listarItems(tenantId, PERIODO);
    assert.equal(finales.length, 1);
    assert.equal(finales[0]!.serie, 'F001');
    assert.equal(finales[0]!.car_sunat, '202606000000000000000000001');
    assert.equal(Number(finales[0]!.monto_total), 118);
  });

  test('inserta más de un lote sin perder registros', async (t) => {
    if (!ctx.disponible) return t.skip();
    const { tenantId } = await crearEmpresa('sire-lotes', 'beta');
    const { reemplazarItems, listarItems } = await import('../src/repositories/sire.ts');

    // El lote es de 1000: 1500 filas obligan a dos vueltas.
    const muchos = Array.from({ length: 1500 }, (_, i) => ({
      periodo: PERIODO,
      carSunat: `CAR-${i}`,
      tipoComprobante: '01',
      serie: 'F001',
      numero: String(i + 1),
      numeroFinal: null,
      fechaEmision: '2026-06-15',
      clienteTipoDoc: '6',
      clienteNumDoc: '20123456789',
      clienteRazonSocial: 'CLIENTE',
      moneda: 'PEN',
      montoTotal: 118,
      raw: ['20000000001'],
    }));

    assert.equal(await reemplazarItems(tenantId, PERIODO, muchos), 1500);
    assert.equal((await listarItems(tenantId, PERIODO)).length, 1500);
  });
});

describe('listado de la propuesta', () => {
  test('devuelve los registros persistidos con el estado de la solicitud', async (t) => {
    if (!ctx.disponible) return t.skip();
    const { tenantId, token } = await crearEmpresa('sire-listado', 'beta');
    await sembrarPropuesta(tenantId, [
      { tipo: '01', serie: 'F001', numero: '123', total: 118 },
      { tipo: '03', serie: 'B001', numero: '1', final: '50', total: 500 },
    ]);

    const res = await ctx.app!.inject({
      method: 'GET',
      url: `/api/v1/sire/rvie/${PERIODO}/propuesta`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as {
      total: number;
      solicitud: unknown;
      registros: { serie: string; correlativo_final: string | null; monto_total: number }[];
    };
    assert.equal(body.total, 2);
    assert.equal(body.solicitud, null);
    assert.equal(body.registros.find((r) => r.serie === 'B001')!.correlativo_final, '50');
    assert.equal(body.registros.find((r) => r.serie === 'F001')!.monto_total, 118);
  });
});
