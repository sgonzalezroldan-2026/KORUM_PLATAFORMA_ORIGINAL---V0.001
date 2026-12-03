#!/usr/bin/env node
/**
 * KORUM · Mide lo que ha consumido una sesión de Claude Code (decisión del promotor, 2026-12-03; Regla 04 §5.1).
 *
 *   node scripts/medir-consumo-sesion.mjs                 → la sesión más reciente de este proyecto (la que lo ejecuta)
 *   node scripts/medir-consumo-sesion.mjs <id-de-sesión>   → una sesión concreta (el nombre del .jsonl, sin la extensión)
 *   node scripts/medir-consumo-sesion.mjs --desde 2026-12-02T16:00 [--hasta 2026-12-03T09:00]
 *
 * Lee las transcripciones locales de Claude Code (~/.claude/projects/<proyecto>/), cuenta cada respuesta una sola vez
 * (la transcripción repite el mismo mensaje en una línea por bloque) y separa la sesión principal, el asesor y cada
 * tipo de subagente. Es una ESTIMACIÓN a precio de la API, no la factura de la suscripción: sirve para comparar
 * sprints entre sí y ver qué parte se lleva cada pieza. No envía nada fuera del equipo.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Precio por millón de tokens: entrada, salida y lectura de caché (tarifa de la API, 2026-11). */
const PRICES = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 }
};
const FALLBACK_MODEL = 'claude-opus-5-5';
/** Escribir en la caché cuesta 1,25 veces la entrada si dura 5 minutos y 2 veces si dura 1 hora. */
const CACHE_WRITE_5M = 1.25;
const CACHE_WRITE_1H = 2;

function projectDir() {
  const base = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
  const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, '-');
  const projects = path.join(base, 'projects');
  const match = fs.existsSync(projects) ? fs.readdirSync(projects).find((name) => name.toLowerCase() === slug.toLowerCase()) : undefined;
  if (!match) throw new Error(`No encuentro las transcripciones de este proyecto en ${projects}`);
  return path.join(projects, match);
}

function parseArgs(argv) {
  const args = { session: undefined, from: undefined, to: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--desde') args.from = new Date(argv[++i] ?? '');
    else if (arg === '--hasta') args.to = new Date(argv[++i] ?? '');
    else args.session = arg;
  }
  for (const key of ['from', 'to']) {
    if (args[key] && Number.isNaN(args[key].getTime())) throw new Error(`Fecha no válida en --${key === 'from' ? 'desde' : 'hasta'}`);
  }
  return args;
}

function costOf(usage, model) {
  const price = PRICES[model] ?? PRICES[FALLBACK_MODEL];
  const write = usage.cache_creation ?? {};
  const write1h = write.ephemeral_1h_input_tokens ?? 0;
  const write5m = write.ephemeral_5m_input_tokens ?? Math.max(0, (usage.cache_creation_input_tokens ?? 0) - write1h);
  const dollars =
    (usage.input_tokens ?? 0) * price.input +
    (usage.output_tokens ?? 0) * price.output +
    (usage.cache_read_input_tokens ?? 0) * price.cacheRead +
    write5m * price.input * CACHE_WRITE_5M +
    write1h * price.input * CACHE_WRITE_1H;
  return dollars / 1e6;
}

/** Suma una transcripción: { main, advisor, first, last, compactions }. Cada mensaje se cuenta una sola vez. */
function readTranscript(file, window) {
  const seen = new Set();
  const totals = { main: 0, advisor: 0, first: undefined, last: undefined, compactions: 0 };
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const at = entry.timestamp ? new Date(entry.timestamp) : undefined;
    if (at && ((window.from && at < window.from) || (window.to && at > window.to))) continue;
    if (entry.type === 'user' && typeof entry.message?.content === 'string' && entry.message.content.startsWith('This session is being continued')) {
      totals.compactions += 1;
    }
    const message = entry.message;
    if (entry.type !== 'assistant' || !message?.usage || !message.id || seen.has(message.id)) continue;
    seen.add(message.id);
    if (at) {
      totals.first = totals.first && totals.first < at ? totals.first : at;
      totals.last = totals.last && totals.last > at ? totals.last : at;
    }
    const iterations = Array.isArray(message.usage.iterations) ? message.usage.iterations : [];
    if (iterations.length === 0) {
      totals.main += costOf(message.usage, message.model);
      continue;
    }
    for (const step of iterations) {
      const cost = costOf(step, step.model ?? message.model);
      if (step.type === 'advisor_message') totals.advisor += cost;
      else totals.main += cost;
    }
  }
  return totals;
}

function dollars(value) {
  return `${value.toFixed(2)} $`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const dir = projectDir();
  const sessions = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => ({ id: name.slice(0, -'.jsonl'.length), mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  const id = args.session ?? sessions[0]?.id;
  if (!id || !fs.existsSync(path.join(dir, `${id}.jsonl`))) throw new Error(`No existe la sesión ${id ?? '(ninguna)'}`);

  const window = { from: args.from, to: args.to };
  const session = readTranscript(path.join(dir, `${id}.jsonl`), window);
  const byAgent = new Map();
  const subDir = path.join(dir, id, 'subagents');
  if (fs.existsSync(subDir)) {
    for (const name of fs.readdirSync(subDir).filter((file) => file.endsWith('.jsonl'))) {
      const metaFile = path.join(subDir, name.replace(/\.jsonl$/, '.meta.json'));
      const type = fs.existsSync(metaFile) ? (JSON.parse(fs.readFileSync(metaFile, 'utf8')).agentType ?? 'desconocido') : 'desconocido';
      const sub = readTranscript(path.join(subDir, name), window);
      if (sub.main + sub.advisor === 0) continue;
      const current = byAgent.get(type) ?? { runs: 0, cost: 0 };
      byAgent.set(type, { runs: current.runs + 1, cost: current.cost + sub.main + sub.advisor });
    }
  }

  const agentsTotal = [...byAgent.values()].reduce((sum, item) => sum + item.cost, 0);
  const total = session.main + session.advisor + agentsTotal;
  const share = (value) => (total > 0 ? `${Math.round((value / total) * 100)} %` : '0 %');
  const hours = session.first && session.last ? ((session.last - session.first) / 36e5).toFixed(1) : '0';

  console.log(`Consumo de la sesión ${id} (estimación a precio de la API, no es la factura de la suscripción)`);
  console.log(`  Duración de reloj: ${hours} h · resúmenes automáticos de la conversación: ${session.compactions}`);
  console.log(`  Sesión principal: ${dollars(session.main)} (${share(session.main)})`);
  console.log(`  Asesor: ${dollars(session.advisor)} (${share(session.advisor)})`);
  for (const [type, item] of [...byAgent.entries()].sort((a, b) => b[1].cost - a[1].cost)) {
    console.log(`  ${type}: ${dollars(item.cost)} en ${item.runs} lanzamiento(s) (${share(item.cost)})`);
  }
  console.log(`  TOTAL: ${dollars(total)}`);
}

try {
  main();
} catch (error) {
  console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
