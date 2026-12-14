import type { Prisma } from '@/generated/prisma/client';

/**
 * La lectura de la conversación de una consulta de soporte (Sprint 5.24a), que comparten la bandeja del centro, la de KORUM y *Mi cuenta*. Quién puede pedirla lo
 * decide cada una; aquí solo se elige qué campos salen (nunca quién escribió cada mensaje).
 */

export const threadSelect = {
  orderBy: { id: 'asc' },
  select: { id: true, author: true, body: true, createdAt: true, hiddenAt: true, reportedAt: true, reportResolvedAt: true }
} as const satisfies Prisma.SupportMessageFindManyArgs;

export interface ThreadMessage {
  id: number;
  author: 'SENDER' | 'ANSWERER';
  body: string;
  createdAt: string;
  /** KORUM la ocultó (`L-121`): quien la denunció no la vuelve a leer. */
  hidden: boolean;
  /** Solo para quien denunció: ni el centro ni la consola reciben que hubo una denuncia en los datos de la conversación. */
  reported?: boolean;
  /** KORUM ya decidió sobre esa denuncia. */
  reportReviewed?: boolean;
}

type ThreadRow = { id: number; author: 'SENDER' | 'ANSWERER'; body: string; createdAt: Date; hiddenAt: Date | null; reportedAt: Date | null; reportResolvedAt: Date | null };

/** `forSender`: lo lee la familia que escribió la consulta, que no vuelve a leer una respuesta oculta y sí ve el estado de su denuncia; quien contestó la sigue leyendo, marcada como oculta. */
export function toThread(rows: readonly ThreadRow[], options: { forSender: boolean }): ThreadMessage[] {
  return rows.map((row) => ({
    id: row.id,
    author: row.author,
    body: options.forSender && row.hiddenAt ? '' : row.body,
    createdAt: row.createdAt.toISOString(),
    hidden: row.hiddenAt !== null,
    ...(options.forSender ? { reported: row.reportedAt !== null, reportReviewed: row.reportResolvedAt !== null } : {})
  }));
}
