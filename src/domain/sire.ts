import { z } from 'zod';
import { todayPeru } from '../util/dates.ts';

/** Periodo tributario actual (YYYYMM) en hora de Perú. */
export function periodoActual(): string {
  return todayPeru().slice(0, 7).replace('-', '');
}

/**
 * Periodo tributario en el formato que exige el SIRE: `YYYYMM`, mes 01-12 y no
 * posterior al mes en curso.
 *
 * SUNAT ya valida las tres cosas (errores 1006 y 1007), pero atajarlas aquí
 * evita gastar una llamada —y cuota del API— en una petición que se sabe
 * inválida, y devuelve un 400 en vez de un 422 confuso.
 */
export const periodoSchema = z
  .string()
  .regex(/^\d{6}$/, 'El periodo debe tener el formato YYYYMM')
  .refine((p) => {
    const mes = Number(p.slice(4, 6));
    return mes >= 1 && mes <= 12;
  }, 'El mes del periodo debe estar entre 01 y 12')
  .refine((p) => p <= periodoActual(), 'El periodo no puede ser posterior al mes en curso');

export const periodoParamsSchema = z.object({ periodo: periodoSchema });

export const ticketParamsSchema = z.object({
  ticket: z.string().regex(/^[A-Za-z0-9]{4,30}$/, 'Número de ticket inválido'),
});

export type PeriodoParams = z.infer<typeof periodoParamsSchema>;
