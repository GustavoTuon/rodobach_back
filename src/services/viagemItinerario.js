import { z } from 'zod';

const stop = z.object({
  id: z.string().min(1).max(200),
  signature: z.string().max(20000),
  reviewed: z.boolean(),
  extras: z.array(z.object({
    id: z.union([z.string().min(1).max(200), z.number().int().safe()]),
    catalogId: z.string().min(1).max(200),
    description: z.string().trim().min(1).max(200),
    quantity: z.number().int().positive().safe(),
  })).max(200),
});
export function parseItinerario(value) {
  const result = z.array(stop).max(2000).safeParse(value);
  if (!result.success || new Set(result.data.map(item => item.id)).size !== result.data.length) {
    throw Object.assign(new Error('Itinerário inválido.'), { status: 400 });
  }
  return result.data;
}
