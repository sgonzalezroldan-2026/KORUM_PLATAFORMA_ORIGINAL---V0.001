---
name: korum-qa-harness-gatekeeper
description: >-
  Arnés de calidad de KORUM (definición de terminado en 5 puertas + bucle de corrección): escáner
  verify-invariants.mjs (código, esquema, semilla y coherencia de la documentación), suites Vitest de
  fuzzing y concurrencia, suites Playwright E2E con accesibilidad (axe) y prueba de usuario real en
  navegador mediante el servidor MCP de Playwright, en escritorio (1440px) y móvil (430px), iterando
  hasta 0 errores antes de entregar.
---

<!-- GENERADO AUTOMÁTICAMENTE desde .agents/skills/korum-qa-harness-gatekeeper/SKILL.md por scripts/sync-ai-context.mjs. No editar aquí: edita la fuente y vuelve a ejecutar el script. -->

# Skill · Arnés de calidad, prueba de usuario en navegador y bucle `0 fallos`

Ningún sprint de [docs/PLAN_IMPLEMENTACION_ATOMICO.md](../../../docs/PLAN_IMPLEMENTACION_ATOMICO.md) se presenta como terminado sin superar al **100 % (`0` fallos)** las 5 puertas y todos sus criterios de [docs/QA_ACCEPTANCE_CRITERIA.md](../../../docs/QA_ACCEPTANCE_CRITERIA.md).

## 1. Puerta 1 · Escáner determinista de invariantes

Se ejecuta antes y después de los tests:

```bash
node .agents/skills/korum-qa-harness-gatekeeper/scripts/verify-invariants.mjs
```

Falla con código `1` si detecta:

- **Código y esquema:** `Float` en Prisma; placeholders (`TODO`, `FIXME`, `// ...`); textos prohibidos (`"propina"`, `"(Desactivado)"`); secretos expuestos con `NEXT_PUBLIC_`; descuadres de `>= 1` céntimo en `seed_data.json`; archivos con doble extensión; archivos de `src/` de más de 500 líneas (Regla 04 §3.2, con su lista de excepciones).
- **Libro mayor:** que las migraciones de `prisma/migrations/` siguen creando los triggers de inmutabilidad y de cuadre y el `CHECK (amountCents > 0)`, y que ninguna los borra ni los desactiva.
- **Coherencia de la documentación:** restos de la marca descartada; activos de `docs/brand/` citados que no existen; el nombre antiguo del rol de cofirmante (hoy `COSIGNER`); anclas de [korum-v8-anatomy.md](../korum-nextjs-multitenant-ui/references/korum-v8-anatomy.md) que ya no coinciden con su línea del prototipo; y `.claude/` desincronizado respecto a `.agents/` (se corrige con `node scripts/sync-ai-context.mjs`).

## 2. Puerta 2 · Tests unitarios, fuzzing y concurrencia (Vitest)

Dos suites: `npm run test:unit` (`tests/unit/`, jsdom, sin base de datos) y `npm run test:integration` (`tests/integration/`, Node, **PostgreSQL real**). La de integración recrea el esquema `korum_test` y aplica las migraciones en cada ejecución; nunca toca `public` y, fuera de la CI, solo acepta bases en `localhost`. En local la base la da `npm run db:dev` (Prisma Postgres local, sin Docker); en CI, el servicio `postgres:16`. Todo lo que dependa de triggers, restricciones o concurrencia real (libro mayor, cupos, aforo, webhooks) se prueba en integración.

1. **Fuzzing TCO (`1.000` iteraciones deterministas con semilla fija):** `finalGoalCents % 100 === 0` y `netGuaranteedCents + bracketFeeCents + maintFeeCents + gatewayFeeCents === finalGoalCents` en `1.000/1.000` casos.
2. **Libro mayor:** cada asiento cumple `Σ DEBIT === Σ CREDIT`; repetir la misma `idempotencyKey` devuelve el asiento existente; `update`/`delete` sobre asientos falla.
3. **Concurrencia (`Promise.all`):** sin sobreventa en las últimas entradas y sin doble abono ante webhooks duplicados.
4. **Regresión semántica y fiscal:** `0` falsos positivos en `"sin cobrar"`, `"obra de teatro"`, `"sobras"` (y sus equivalentes en catalán e inglés) y exclusión total de `TOPUP` y `TICKET` en certificados y en el Modelo 182.

## 3. Puerta 4 · Doble verificación en navegador real

En todo sprint con interfaz:

1. **Tests E2E persistentes** (`tests/e2e/*.spec.ts`, `npm run test:e2e`):
   - Proyectos `desktop` (`1440×900`) y `mobile` (`430×932`).
   - `0` errores `pageerror` / `console.error`, `document.documentElement.scrollWidth <= 430` y apilado vertical real en `.mobile-stack`.
   - **Accesibilidad:** `@axe-core/playwright` sin incidencias `serious` ni `critical` en cada página visitada.
   - **Idiomas:** las páginas tocadas se recorren al menos en `es` y en otro idioma (`ca` o `en`), sin claves de traducción sin resolver.
   - **Certificación (Sprint 5.6):** `full-lifecycle-journey.spec.ts` (`QA-X03`) hace el ciclo entero de una entidad en castellano y catalán con los textos del catálogo, y `tenant-intrusion.spec.ts` (`QA-SEC10`) ataca a otra entidad con todas las acciones de servidor del manifiesto de la compilación. Una pantalla o una acción nueva del ciclo se añade a estas dos pruebas; el censo de acciones solo corre contra la compilación de producción (`CI=1`). Los encabezados no se saltan niveles (`expectHeadingsInOrder`).
2. **Prueba exploratoria de `qa-e2e-verifier` con el servidor MCP de Playwright** (en Claude Code, servidor `playwright` de `.mcp.json`; en Antigravity, el de `.agents/mcp_config.json`):
   - Navega como una persona real (madre o padre invitado, familia registrada, comercio, gestor/a de la entidad, voluntario/a de portería, Super-Admin), redimensiona a `1440×900` y `430×932`, pulsa, rellena formularios y abre modales.
   - Revisa los mensajes de consola, mide `scrollWidth` con una evaluación en página y toma capturas para inspeccionarlas visualmente.
   - **Recorrido por script en lo conocido (decisión del promotor, 2026-12-06; [Regla 04](../../rules/04-ejecucion-sin-recortes.md) §3.4 y Puerta 4):** lo que ya existía y solo hay que volver a pasar se recorre con un único script (`browser_run_code_unsafe`) que hace los pasos, comprueba lo esperado (textos por su clave del catálogo, estado final, `scrollWidth`) y devuelve solo `{ paso, ok, detalle }` por paso, los `console.error` / `pageerror` y la captura de lo que falla. **Las pantallas nuevas o cambiadas se miran con capturas**, sin script, para juzgar lo visual.
   - **Accesibilidad ampliada en las pantallas nuevas ([Regla 03](../../rules/03-ux-mobile-y-copywriting.md) §8):** recorrido solo con teclado (`Tab` / `Shift+Tab`, `Enter`, `Escape`; orden lógico, foco visible y sin trampas), zoom al 200 % y ancho de 320 px sin desplazamiento horizontal, `emulateMedia({ reducedMotion: 'reduce', forcedColors: 'active' })` y lectura del árbol de accesibilidad (`locator.ariaSnapshot()`) para ver que los nombres y el orden tienen sentido. Devuelve solo lo que falla. **Medición de toda la aplicación (desde la SESIÓN Q1):** `tests/e2e/a11y-ampliada.spec.ts`, apagada salvo con `E2E_A11Y=1` (`CI=1 E2E_A11Y=1 npx playwright test tests/e2e/a11y-ampliada.spec.ts --project=desktop --workers=1 --retries=0`), hace esas comprobaciones en cada ruta de sus listas y da una línea por pantalla, sin fallar; un sprint con pantallas nuevas añade sus rutas y lee lo que dice. El rendimiento (QA-X01) se mide igual con `npm run test:e2e:perf` (`CI=1 E2E_PERF=1`).
3. **Salidas cortas:** las suites se leen por su resumen y sus fallos (Vitest con `--reporter=dot` y Playwright con `--reporter=line`, que en local usa `list`, una línea por prueba; nunca el registro entero en la conversación), y las consultas de comprobación a la base devuelven totales y cuadres, no filas.

## 4. Puerta 5 · Bucle de corrección (`corregir ➔ repetir ➔ 0 fallos`)

```text
[Construcción] ──► [P1 invariantes + tipos + lint] ──► [P2 Vitest] ──► [P3 War Room] ──► [P4 Playwright + MCP]
       ▲                                                                                          │
       └─ SI HAY ≥ 1 FALLO: corregir la causa raíz ─► repetir P1+unitarias (siempre) + área afectada ◄──┘

[Sin correcciones pendientes] ──► PASADA FINAL COMPLETA (todas las puertas desde la 1, auditores nuevos) ──► 0 fallos
        │  solo LEVE ──► corregir + niveles 1 y 2 + confirma el MISMO auditor ──► cerrar
        │  algún GRAVE ──► corregir + otra pasada final SOLO de su especialidad (auditor nuevo + integración y E2E completas)
        └─ tope: 3 pasadas finales o el doble del ⏱️ ──► parar e informar al promotor, que decide
```

Repetición por niveles (decisiones del promotor, 2026-11-17 y 2026-12-03, detalle en la Regla 04 §4): P1 y unitarias **siempre completas**; integración, E2E, recorrido manual y el auditor que falló, **solo el área afectada y sus vecinas**; y una **pasada final completa** antes de cerrar, con auditores nuevos (dos financieros a la vez en la primera pasada de un sprint de dinero). Lo `LEVE` que encuentre se corrige y lo confirma el mismo auditor, sin otra pasada; lo `GRAVE` abre otra pasada solo de su especialidad. Como mucho **3 pasadas finales** y **el doble de la duración estimada**: al llegar, se para y se informa al promotor. El número de pasada y sus hallazgos se anotan en la entrada «en curso» de la bitácora, para que no se pierdan en un resumen de la conversación. Una prueba que falla a veces: 3 repeticiones solas, la suite completa una vez más y, si pasa, al registro de deuda.

Revisión extra en Claude Code (decisiones del promotor, 2026-11-30 y 2026-12-02, detalle en la Regla 04 §4 y §5.7):

| Comando | Cuándo | Nivel |
| :--- | :--- | :--- |
| `/code-review` | **Una vez por sprint**, en la P3, en paralelo con la primera revisión del War Room; se repite solo sobre la corrección de un hallazgo `GRAVE`, nunca en cada pasada final | `high`; `xhigh` si el sprint toca dinero o seguridad; nunca `max` ni `ultra` |
| `/security-review` | En la P3, solo si el sprint toca accesos, permisos o datos personales (5.11a, 5.11b, 5.22, 6.1…) | El de la sesión |
| `/simplify` | No en cada sprint: en la **pasada de pulido cada 5 sprints** (sesión aparte, tras el 5.21, el 5.24a, el 5.25d y el 5.28), sobre lo cambiado desde la anterior; después, P1 y P2 completas, la E2E completa y el auditor de cada área tocada | El de la sesión (o `/effort medium`) |

No sustituyen a los auditores, que siguen dando el `APROBADO`; cada hallazgo se comprueba y, si es real, entra en el bucle de corrección.

Prohibido entregar un sprint con fallos pendientes o pedir al usuario que depure un error reproducible.

## 5. Encargo fijo a los auditores (decisión del promotor, 2026-12-03)

Todo encargo a `fintech-escrow-auditor`, `antifraud-legal-guardian`, `ux-school-director-reviewer` o `qa-e2e-verifier` se escribe con esta plantilla, rellenando lo que va entre corchetes. No se añaden peticiones como «informa de todo lo que veas, aunque sea menor»: en el Sprint 5.20a2 ese añadido, junto con la pasada final sin topes, llevó a 19 pasadas.

```text
Auditoría [primera revisión | pasada final N.º X | vuelta intermedia N.º Y] del Sprint [X.Y] de KORUM, como [auditor].
Alcance: SOLO lo cambiado en el sprint ([git diff de main + archivos nuevos] | [lista de lo corregido y archivos tocados, en una vuelta intermedia]).
[Solo en el segundo financiero de la primera pasada final de un sprint de dinero: céntrate en los casos raros: cambios de estado, deshacer o volver atrás, concurrencia y cobros que llegan tarde.]
Qué hace el sprint: [resumen de 3 a 6 líneas y decisiones que construye].
Pruebas: [no ejecutes integración ni E2E, que ya corren en segundo plano | ejecuta solo: …].
Dictamen con tu formato: APROBADO o RECHAZADO; cada hallazgo con su gravedad, GRAVE o LEVE, según la Regla 04 §4 (Puerta 3), archivo:línea y corrección exacta. La gravedad la decides tú.
Lo que veas fuera del alcance o anterior al sprint va aparte, como OBSERVACIONES: no cuenta como hallazgo.
No busques detalles a propósito: informa de lo que esté mal o pueda causar un error, no de preferencias de estilo.
```

## 6. Medir el consumo de cada sprint (decisión del promotor, 2026-12-03)

Al cerrar el sprint (o la sesión de pulido), `node scripts/medir-consumo-sesion.mjs` da, de la sesión más reciente del proyecto, la duración, los resúmenes automáticos de la conversación y el coste estimado a precio de la API de la sesión principal, del asesor y de cada tipo de subagente (cada respuesta contada una sola vez). El total y las partes principales van a la entrada de la bitácora (Regla 04 §5.1). Si una sesión mezcla varios trabajos, se acota con `--desde` y `--hasta`. Es una estimación para comparar sprints entre sí y detectar desvíos, no la factura de la suscripción.
