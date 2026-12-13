// Simulador de pg@9 para la integración (Sprint 5.11b, P18 (9)). No se carga solo: se activa con
//
//   NODE_OPTIONS="--import ./tests/integration/pg9-strict.mjs" npx vitest run --config vitest.integration.config.ts
//
// pg@8 pone en cola una consulta que llega mientras la conexión aún atiende otra y avisa de que pg@9 dejará de hacerlo («Calling client.query() when the client
// is already executing a query is deprecated»). Aquí esa misma condición, la que usa pg@8 para avisar, lanza un error: así se ve qué fallaría con pg@9.
//
// Medido el 2026-12-13: falla 49 de 59 pruebas de payments.spec.ts, y en toda la integración las consultas a la vez sobre una misma conexión son todas lecturas
// de las relaciones de una misma consulta (por ejemplo, una aportación con su aportación mensual, su aceptación y su iniciativa), que el cliente de Prisma 7 pide
// en paralelo dentro de una transacción. No las lanza el código de KORUM. `@prisma/adapter-pg` 7.10.1 exige `pg` ^8, así que el paso a pg@9 espera a una
// versión de Prisma que lo admita (registro de deuda, P18 (9)); entonces se vuelve a pasar la integración con este simulador.
import pg from 'pg';

const { Client } = pg;

const original = Client.prototype.query;
Client.prototype.query = function strictQuery(...args) {
  if (this._queryQueue && this._queryQueue.length > 0 && !this.pipeline) throw new Error('PG9_CONCURRENT_QUERY: una consulta llegó mientras la conexión atendía otra');
  return original.apply(this, args);
};
