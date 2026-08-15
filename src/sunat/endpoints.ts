export type Ambiente = 'beta' | 'produccion';

/**
 * Servicios de SUNAT según ambiente y familia de comprobante.
 *
 * Ojo con las APIs REST: ni la GRE ni el SIRE tienen ambiente de pruebas —SUNAT
 * expone una sola URL productiva—, por eso `beta` y `produccion` repiten los
 * mismos valores. En el SIRE eso es determinante: una empresa registrada en
 * `beta` (certificado autofirmado, usuario MODDATOS) no puede usarlo en
 * absoluto, y el servicio lo rechaza antes de salir a la red en vez de dejar
 * que SUNAT devuelva un 401 opaco.
 */
export const ENDPOINTS = {
  beta: {
    /** Facturas, boletas, notas, resúmenes y bajas. */
    cpe: 'https://e-beta.sunat.gob.pe/ol-ti-itcpfegem-beta/billService',
    /** Retenciones, percepciones y guías (formato antiguo). */
    otros: 'https://e-beta.sunat.gob.pe/ol-ti-itemision-otroscpe-gem-beta/billService',
    /** Consulta de CDR. */
    consulta: 'https://e-beta.sunat.gob.pe/ol-it-wsconscpegem-beta/billConsultService',
    /** API REST de la nueva Guía de Remisión Electrónica (GRE). */
    gre: 'https://api-cpe.sunat.gob.pe/v1/contribuyente/gem',
    greToken: 'https://api-seguridad.sunat.gob.pe/v1/clientessol',
    /** API REST del SIRE (libros RVIE/RCE). Ver nota sobre BETA más abajo. */
    sire: 'https://api-sire.sunat.gob.pe/v1/contribuyente/migeigv/libros',
    sireScope: 'https://api-sire.sunat.gob.pe',
  },
  produccion: {
    cpe: 'https://e-factura.sunat.gob.pe/ol-ti-itcpfegem/billService',
    otros: 'https://e-factura.sunat.gob.pe/ol-ti-itemision-otroscpe-gem/billService',
    consulta: 'https://e-factura.sunat.gob.pe/ol-it-wsconscpegem/billConsultService',
    gre: 'https://api-cpe.sunat.gob.pe/v1/contribuyente/gem',
    greToken: 'https://api-seguridad.sunat.gob.pe/v1/clientessol',
    sire: 'https://api-sire.sunat.gob.pe/v1/contribuyente/migeigv/libros',
    sireScope: 'https://api-sire.sunat.gob.pe',
  },
} as const;

export function endpointFor(ambiente: Ambiente, servicio: 'cpe' | 'otros' | 'consulta'): string {
  return ENDPOINTS[ambiente][servicio];
}
