import { toNextJsHandler } from 'better-auth/next-js';
import { getAuth } from '@/lib/auth/server';
import { rejectBurst, SESSION_BURST } from '@/lib/burst-limit';

/** Rutas de Better Auth (`/api/auth/*`): enlace mágico, código por email, contraseña, TOTP y sesión. La instancia se crea al primer uso. */
const handler = () => toNextJsHandler(getAuth());

/**
 * `/get-session` se pide en cada página pública y no tiene tope en la base (sería una escritura por visita): aquí lleva el tope de ráfagas por IP en memoria
 * (Sprint 5.11b, P18.6), con GET y con POST (Better Auth admite los dos). Las demás rutas siguen con los topes de Better Auth.
 */
const sessionBurst = (request: Request) => (new URL(request.url).pathname.endsWith('/get-session') ? rejectBurst(SESSION_BURST, request) : null);
export const GET = (request: Request) => sessionBurst(request) ?? handler().GET(request);
export const POST = (request: Request) => sessionBurst(request) ?? handler().POST(request);
