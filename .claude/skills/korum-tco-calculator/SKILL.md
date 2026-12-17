---
name: korum-tco-calculator
description: Motor matemático TCO en céntimos enteros de KORUM. Cargar siempre que se programen o modifiquen presupuestos de iniciativas, exenciones base, becas por medallas (Bronce/Plata/Oro), cálculo real de pasarela Paycomet, desglose público de 4 líneas, analítica BI (Real vs. Proyectada) o alertas de Auto-Impulso Rentable y Retorno Negativo.
---

<!-- GENERADO AUTOMÁTICAMENTE desde .agents/skills/korum-tco-calculator/SKILL.md por scripts/sync-ai-context.mjs. No editar aquí: edita la fuente y vuelve a ejecutar el script. -->

# Skill · Motor Matemático TCO en Céntimos, Exenciones y Analítica BI

> **Decisiones del promotor desde el 2026-11-17, pendientes de construir salvo las que ya dicen que están construidas.** **Las rifas se retiraron** (papeletas, sorteo, acta y ronda extra) en los Sprints 5.12a y 5.12b, y los **vales** llegaron en los Sprints 5.14a a 5.14c. **IVA incluido (5.20a, construido; decisiones 21 y 161 a 164):** la comisión por tramos, el mantenimiento, la línea de la pasarela retenida al liquidar, los Gastos de gestión digital y la gestión de Mi Hucha llevan el 21 % dentro (`vatCents = Math.round(grossCents * 21 / 121)`, `src/core/finance/vat.ts`); metas y pizarra no cambian (salvo la línea de la pasarela de las campañas con presupuesto publicadas desde el Sprint 5.20a2, decisión 173), y el BI, las seis fuentes, la proyección, las alertas 🚨 y 💎, la salud de precios y el margen que deja publicar cuentan el ingreso **sin IVA** (ver [korum-fiscal-invoicing](../korum-fiscal-invoicing/SKILL.md)). **💎 (5.21, construido; decisión 81):** solo en campañas con presupuesto y cuando lo que falta cabe en el tope del Auto-Impulso; retorno = lo cobrado sin IVA con la comisión rebajada en lo que falta (ver §5). **Tarifas (5.18):** todo cambio vale al momento para lo que se publique y lo publicado guarda lo aceptado. **Vales (5.14):** pizarra propia, sin aforo obligatorio. **Campañas al 0 % y pasarela (5.20a2, construido; decisiones 165 a 174):** tope de campañas al 0 % por curso, la línea de la pasarela con el IVA de PAYCOMET encima en toda campaña con presupuesto nueva, coste de PAYCOMET propio de cada entidad y «KORUM cubre la pasarela» (ver la nota tras las fórmulas de §2 y §5). **Comercios (5.16a, construido):** «gestión» con dos porcentajes, donación (`sponsorDonationFeeBps`) y publicidad (`sponsorFeeBps`); la salud de precios avisa con el peor caso de los dos, con la pasarela sobre todo lo cobrado. Hasta el sprint indicado, lo que sigue describe lo que el código hace hoy y **no se adelanta la regla nueva**. Lista completa en [CUMPLIMIENTO §8](../../../docs/CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) (todas, desde la 21: la lista crece con cada validación del promotor y manda sobre este resumen); orden y fichas en el [plan](../../../docs/PLAN_IMPLEMENTACION_ATOMICO.md).

## 1. Regla de Oro: Céntimos Enteros (`Int`) y Puntos Básicos (`Bps`)
- **Prohibido usar `Float` para dinero:** Todos los importes se expresan en **céntimos enteros (`1 € = 100 cts`)** y los porcentajes en **puntos básicos (`1,00% = 100 bps`, `5,00% = 500 bps`)**, coincidiendo con el formato nativo de Paycomet REST API y eliminando errores de coma flotante IEEE-754.
- **Independencia 100% de Proveedores:** KORUM nunca suma márgenes ni comisiones sobre presupuestos de proveedores; opera exclusivamente con las reglas transparentes del centro (`customRules: true`) o globales (`globalRules`).
- **Reserva Reversible de Cupos:** El cupo exento anual (`exemptLimitCents`), la beca de medalla y el tope anual de mantenimiento (`maintAnnualCapCents`) se reservan al pasar a `FUNDRAISING` y **se restituyen íntegramente si la iniciativa se cancela o reembolsa sin éxito**.
- **Medallas que suben solas (Sprint 5.18a):** una campaña con presupuesto cuenta al terminar de liquidarse (`countCampaignForMedal`, en `src/core/medals/`); al subir de nivel, `medalGrantAvailableCents` suma la diferencia entre la beca del nivel nuevo y la del anterior (`levelUpGrantCents`). El nivel nunca baja. Desde el Sprint 5.18a2 la diferencia de beca es una parte propia, con su plazo.
- **Exenciones con plazo y tope por campaña (Sprint 5.18a2, decisiones 135 a 137):** reglas puras en `src/core/finance/exemption-rules.ts` (fechas de fecha a fecha en la hora de España, orden de uso, `exemptCapCents`) y partes en la base en `exemption-lots.ts`. `calculateStudioBudgetTCO` acepta `exemptCap` (manda el menor entre importe y porcentaje del neto; nunca en una categoría exenta; también en la calculadora pública) y `exemptionOrder` (las partes en su orden de uso: se toman parte a parte) y devuelve `exemptCapAppliedCents` cuando el tope deja exento sin usar. La salud de precios prueba campañas de 500 € a 10.000 € con la exención más alta (`EXEMPT_CAP_NO_REVENUE`, `EXEMPT_CAP_NEGATIVE`).
- **Exención por recomendación (Sprint 5.25e, decisiones 84 y 258 a 262):** tercera parte de las exenciones (`REFERRAL`). `calculateStudioBudgetTCO` recibe `referralExemptAvailableCents` y devuelve `referralExemptUsedCents` y `referralSavedCents` (el ahorro frente a pagar sin ella, con las demás partes puestas); sin `exemptionOrder` va detrás del exento y de la beca, y siempre dentro del tope por campaña (N29); en una categoría al 0 % no se usa. Reglas puras de cuándo se concede y hasta cuándo vale en `src/core/entity/referral-reward-rules.ts`.

---

## 2. Fórmulas Exactas del Estudio de Edición (Modo `BUDGET`)

```typescript
export interface BudgetTcoInputCents {
  costMatCents: number;               // Presupuesto proveedor en céntimos
  costInstCents: number;              // Instalación / obra en céntimos
  contingencyBps: number;             // % Reserva (ej. 10% = 1000 bps)
  isCategoryExempt: boolean;          // true si la categoría es 0% y supera el candado semántico \b
  baseExemptRemainingCents: number;   // Cupo exento anual disponible (ej. 100000 = 1.000,00 €)
  medalGrantAvailableCents: number;   // Beca exenta por medalla disponible (50000, 100000 o 200000)
  bracketConfig: BracketConfig;       // modo, umbrales y tarifas; editable desde el motor de reglas
  maintConfig: {
    active: boolean;
    perInitCents: number;
    annualCapCents: number;
    alreadyChargedOrReservedCents: number;
  };
  gatewayConfig: {
    pctBps: number;                   // ej. 1,00% = 100 bps
    fixedCents: number;               // ej. 0,09 € = 9 cts
    defaultDonationTicketCents: number; // ej. 25,00 € = 2500 cts
  };
}

export type BracketMode = 'FLAT' | 'MARGINAL';

export interface BracketConfig {
  mode: BracketMode;                  // FLAT reproduce el prototipo; MARGINAL elimina el efecto escalón
  t1MaxCents: number;                 // límite superior del tramo 1 (500_000 = 5.000,00 €)
  t2MaxCents: number;                 // límite superior del tramo 2 (1_500_000 = 15.000,00 €)
  ratesBps: { t1: number; t2: number; t3: number }; // ej. 500, 400, 300 bps
}

/**
 * Comisión por tramos sobre la parte del neto que queda por encima de lo exento.
 * `exemptCents` ocupa siempre los primeros céntimos del neto (cupo base + beca de medalla).
 * - FLAT: el tramo se elige por el neto total y se aplica a todo lo sujeto.
 * - MARGINAL: cada tramo grava solo su porción; la comisión crece de forma continua con el presupuesto.
 * `rateBps` devuelve la tarifa efectiva (en MARGINAL, la media ponderada) para mostrarla en la pizarra.
 */
export function calculateBracketFeeCents(
  netCents: number,
  exemptCents: number,
  cfg: BracketConfig
): { rateBps: number; feeCents: number } {
  const taxableFromCents = Math.min(netCents, Math.max(0, exemptCents));
  const taxableCents = netCents - taxableFromCents;
  const { t1, t2, t3 } = cfg.ratesBps;

  if (cfg.mode === 'FLAT') {
    const rateBps = netCents <= cfg.t1MaxCents ? t1 : netCents <= cfg.t2MaxCents ? t2 : t3;
    return { rateBps, feeCents: Math.round((taxableCents * rateBps) / 10000) };
  }

  const slices: Array<[fromCents: number, toCents: number, rateBps: number]> = [
    [0, cfg.t1MaxCents, t1],
    [cfg.t1MaxCents, cfg.t2MaxCents, t2],
    [cfg.t2MaxCents, Number.MAX_SAFE_INTEGER, t3]
  ];
  let weightedCents = 0; // Σ (céntimos sujetos en el tramo × bps); se divide una sola vez para redondear una sola vez
  for (const [fromCents, toCents, rateBps] of slices) {
    const overlapCents = Math.max(0, Math.min(netCents, toCents) - Math.max(taxableFromCents, fromCents));
    weightedCents += overlapCents * rateBps;
  }
  const feeCents = Math.round(weightedCents / 10000);
  const rateBps = taxableCents > 0 ? Math.round((feeCents * 10000) / taxableCents) : t1;
  return { rateBps, feeCents };
}

export function calculateStudioBudgetTCO(input: BudgetTcoInputCents) {
  const baseExecutionCents = input.costMatCents + input.costInstCents;
  const contingencyCents = Math.round((baseExecutionCents * input.contingencyBps) / 10000);
  const netGuaranteedForSchoolCents = baseExecutionCents + contingencyCents;

  let bracketRateBps = 0;
  let defaultExemptUsedCents = 0;
  let medalExemptUsedCents = 0;
  let medalSavedCents = 0;
  let bracketFeeCents = 0;

  if (!input.isCategoryExempt && netGuaranteedForSchoolCents > 0) {
    // Línea 1: Importe Exento por Defecto
    defaultExemptUsedCents = Math.min(netGuaranteedForSchoolCents, input.baseExemptRemainingCents);
    const afterDefaultCents = Math.max(0, netGuaranteedForSchoolCents - defaultExemptUsedCents);

    // Línea 2: Beca Exenta por Medalla Ganada
    medalExemptUsedCents = Math.min(afterDefaultCents, input.medalGrantAvailableCents);

    // Línea 3: Resto sujeto a tramo. El ahorro de la beca es la diferencia entre pagar con y sin ella.
    const withMedal = calculateBracketFeeCents(
      netGuaranteedForSchoolCents,
      defaultExemptUsedCents + medalExemptUsedCents,
      input.bracketConfig
    );
    const withoutMedal = calculateBracketFeeCents(
      netGuaranteedForSchoolCents,
      defaultExemptUsedCents,
      input.bracketConfig
    );
    bracketRateBps = withMedal.rateBps;
    bracketFeeCents = withMedal.feeCents;
    medalSavedCents = withoutMedal.feeCents - withMedal.feeCents;
  }

  // Línea 4: Cuota de Mantenimiento con Tope Anual Auto-Desactivable ("La Baza")
  // Si es 0 cts, la UI muestra únicamente "0,00 €" (prohibido mostrar "(Desactivado)").
  let maintFeeCents = 0;
  if (input.maintConfig.active && netGuaranteedForSchoolCents > 0) {
    const remainingToCapCents = Math.max(
      0,
      input.maintConfig.annualCapCents - input.maintConfig.alreadyChargedOrReservedCents
    );
    maintFeeCents = Math.min(input.maintConfig.perInitCents, remainingToCapCents);
  }

  // Línea 5: Coste de Pasarela Escrow (Paycomet) + Cuadre Exacto al Euro Superior
  const subtotalBeforeGatewayCents = netGuaranteedForSchoolCents + bracketFeeCents + maintFeeCents;
  const ticketRefCents = Math.max(500, input.gatewayConfig.defaultDonationTicketCents || 2500);
  const estTransactions = subtotalBeforeGatewayCents > 0
    ? Math.max(1, Math.ceil(subtotalBeforeGatewayCents / ticketRefCents))
    : 0;

  const rawVariableGwCents = Math.round((subtotalBeforeGatewayCents * input.gatewayConfig.pctBps) / 10000);
  const rawFixedGwCents = estTransactions * input.gatewayConfig.fixedCents;
  const rawGatewayFeeCents = rawVariableGwCents + rawFixedGwCents;

  // Redondeo al euro entero superior (múltiplo de 100 cts) absorbiendo los céntimos en el colchón de pasarela
  // Garantiza 0,00 € de descuadre: netGuaranteed + bracketFee + maintFee + gatewayFee === finalGoalCents
  const unroundedGoalCents = subtotalBeforeGatewayCents + rawGatewayFeeCents;
  const finalGoalCents = unroundedGoalCents > 0 ? Math.ceil(unroundedGoalCents / 100) * 100 : 0;
  const roundingBufferCents = finalGoalCents - unroundedGoalCents;
  const gatewayFeeCents = rawGatewayFeeCents + roundingBufferCents;

  return {
    baseExecutionCents,
    contingencyCents,
    netGuaranteedForSchoolCents,
    defaultExemptUsedCents,
    medalExemptUsedCents,
    medalSavedCents,
    bracketRateBps,
    bracketFeeCents,
    maintFeeCents,
    estTransactions,
    rawGatewayFeeCents,
    roundingBufferCents,
    gatewayFeeCents,
    finalGoalCents
  };
}
```

---

> **Código vigente:** [src/core/finance/tco.service.ts](../../../src/core/finance/tco.service.ts); el bloque anterior explica las fórmulas. Si `t2MaxCents` no supera a `t1MaxCents` el tramo 2 queda vacío en los dos modos: nada se cobra dos veces ni se bloquea, y si están cruzados la consola avisa con `BRACKET_THRESHOLDS_INVALID`.

> **IVA de PAYCOMET encima (Sprint 5.20a2, decisión 173).** `calculateStudioBudgetTCO` recibe `gatewayVatOnTop` (obligatorio). Con `true` (toda campaña con presupuesto que se publica desde ese sprint, guardado en `Initiative.gatewayVatOnTop`), la pasarela estimada (`rawVariable + rawFixed`) lleva encima su IVA, `vatOnTopOf(coste) = bpsOf(coste, 2100)` (`src/core/finance/vat.ts`, devuelto como `gatewayVatOnTopCents`), **antes** del redondeo al euro; así `withoutVat(gatewayFeeCents)` vuelve a cubrir el coste y KORUM no asume ninguna cuota. Ejemplos: excursión de 690 € al 0 % (sin reserva): 6,90 € de variable + 28 cobros × 0,09 € = 9,42 € de PAYCOMET + 1,98 € de IVA → meta **702 €** (antes 700 €); 3.000 € netos con comisión → **3.152 €** (antes 3.143 €). Con `false` se reproduce lo publicado antes (cuota que asume KORUM, decisión 161). La reserva adicional paga también su pasarela con el IVA encima (`surplusFigures` con `surplusGatewayWithVatOnTop`: el importe mínimo con el que la base de la línea entera sube exactamente el coste de PAYCOMET de la reserva). La calculadora pública (`simulateImpact`) y la salud de precios (`EXEMPT_CAP_NEGATIVE`) calculan como una campaña nueva.
>
> **Coste de PAYCOMET propio de la entidad (decisiones 167 y 172).** `effectiveGatewayRates(global, organización)` y `ownGatewayRates` (`src/core/finance/gateway-rates.ts`): el porcentaje y el fijo de la entidad si los tiene (los dos o ninguno), si no los globales. Los usan la pizarra del Estudio, la taquilla y los vales, el BI y, por `loadGatewayRates` (`src/repositories/gateway-rates.repository.ts`), el coste que se asienta en cada cobro.
>
> **Campañas al 0 % del curso (decisiones 166 y 169 a 171).** `src/core/studio/exempt-slots.ts` (`exemptSlotAvailable`, `exemptSlotsLeft`, tope `effectiveExemptCampaignsPerYear`) y `src/repositories/exempt-slots.repository.ts` (`loadExemptSlots`: plazas usadas en el curso desde las revisiones vivas, sin las campañas devueltas o canceladas, y las que ya tienen la suya). Sin plaza, el candado semántico devuelve `slotsExhausted` y la pizarra calcula la campaña **con la comisión de su tramo** (`categoryExempt = false`).

> **Efecto escalón de los tramos (decisión del promotor: configurable).** En modo `FLAT` (por defecto, el del prototipo y el de la semilla) el tramo se elige por el importe total y se aplica a todo lo sujeto: un neto de `5.000,00 €` paga el 5 % y uno de `5.000,01 €` paga el 4 % sobre todo, así que cobra **menos comisión** al subir el presupuesto. En modo `MARGINAL` cada tramo grava solo su porción y ese salto desaparece. El modo y los umbrales (`bracketMode`, `t1MaxCents`, `t2MaxCents`) los cambia el Super-Admin en el motor de reglas; mientras esté en `FLAT`, la consola muestra el aviso `BRACKET_CLIFF` de la sección 2.1 para que decida con la cifra delante. El fuzzing del Sprint 1.4 recorre **los dos modos** y comprueba que `MARGINAL` es continuo y monótono creciente en los umbrales.

---

## 2.1 Salud de precios: avisos al Super-Admin cuando una regla hace perder dinero o es incoherente

Decisión del promotor: **ni los tramos, ni la comisión, ni el fee de Mi Hucha, ni los gastos de gestión digital se bloquean.** Son configurables y, si la combinación elegida pierde dinero o es incoherente, la consola **avisa con una exclamación y una explicación en lenguaje llano** para que decida el Super-Admin. Nunca impide guardar.

Función pura `evaluatePricingHealth(rules: KorumGlobalRulesCents, realSourceMarginsCents?): PricingAlert[]` en `src/core/finance/pricing-health.ts`, que **nunca lanza** sea cual sea el valor editado (con el mismo redondeo y la misma aritmética entera que el resto del motor; el coste de pasarela de un cobro de `A` céntimos es `round(A × gatewayPctBps / 10000) + gatewayFixedCents`):

| Código | Gravedad | Cuándo salta | Ejemplo con los valores por defecto |
| :--- | :--- | :--- | :--- |
| `HUCHA_FEE_BELOW_GATEWAY_COST` | `CRITICAL` | El fee de Mi Hucha (`topupFeeCents + importe × topupFeeBps / 10000`), **sin su IVA**, es menor que el coste de pasarela para alguno de los importes de prueba (5, 10, 25, 50 y 100 €). | `❗ Un cargo de 50,00 € cuesta 0,59 € de pasarela y cobras 0,25 € (0,21 € sin IVA): pierdes 0,38 € por cargo. Es rentable hasta 12,00 €.` |
| `TICKET_FEE_BELOW_GATEWAY_COST` | `CRITICAL` | En taquilla, los *Gastos de gestión digital*, sin su IVA, no cubren la pasarela sobre `precio + gestión` para algún precio de prueba (2, 5, 10, 20 y 50 €). También salta con margen `0`, porque la Regla 02 §6 exige margen positivo (ese caso no «pierde»: el texto no debe decirlo). Sustituye al validador suelto `validateTicketFeeCoverageLive`: el validador en vivo del formulario llama a esta misma función. | — |
| `SPONSOR_FEE_BELOW_GATEWAY_COST` | `CRITICAL` | El fee de gestión publicitaria no cubre la pasarela sobre `nivel + fee` en alguno de los 3 niveles. | Con `sponsorFeeBps = 0` pierdes la pasarela de cada patrocinio. |
| `RULE_VALUE_INVALID` | `CRITICAL` | Un valor de los que entran en los cálculos está vacío, es negativo, tiene decimales o supera `1.000.000.000`. Sustituye a todos los demás avisos: con ese valor, sus cifras no significarían nada. | — |
| `BRACKET_THRESHOLDS_INVALID` | `CRITICAL` | `t1MaxCents > t2MaxCents`. El motor deja vacío el tramo 2 y sigue funcionando. Unos umbrales iguales no avisan: son un tramo 2 vacío a propósito. | — |
| `BRACKET_CLIFF` | `WARNING` | Solo en `bracketMode = FLAT`: en un umbral (`t1MaxCents` o `t2MaxCents`) un presupuesto 1 céntimo mayor paga **menos** comisión que uno justo en el umbral, descontando el cupo exento global. Un solo aviso por código: el primer salto, el mayor (`worstDropCents`) y cuántos hay (`cliffCount`). | `⚠️ Con 1.000,00 € exentos, un neto de 5.000,00 € paga 200,00 € de comisión y uno de 5.000,01 € paga 160,00 €. Considera el modo marginal.` |
| `BRACKET_RATES_NOT_DECREASING` | `WARNING` | Las tarifas no bajan al subir de tramo (`t1Bps < t2Bps` o `t2Bps < t3Bps`), contra la lógica de descuento por volumen. | — |
| `SOURCE_NEGATIVE_MARGIN` | `CRITICAL` | Con datos **reales** del libro mayor (Sprint 5.1): una de las fuentes con cobro propio (entradas, patrocinios y Mi Hucha) acumula margen neto negativo: ingreso de KORUM menos coste de pasarela **de los cobros completados** (un cobro devuelto o contracargado no cuenta en ningún lado: su pérdida es el coste de la garantía de devolución, no un precio mal puesto). Acumulado de todo el libro, sin periodo. Llegan por el parámetro `realSourceMarginsCents`; la huella no incluye el margen, que cambia con cada cobro. | `❗ Mi Hucha acumula un margen de −8,16 €.` (cifra de ejemplo) |

```typescript
export type PricingAlertSeverity = 'CRITICAL' | 'WARNING';

export interface PricingAlert {
  code: PricingAlertCode;
  severity: PricingAlertSeverity;
  /** Cifras para el mensaje (importes en céntimos); el texto sale de messages/{es,ca,en}.json, clave `admin.pricingHealth.<code>`. */
  params: Record<string, number>;
  /** Huella de los valores de configuración implicados: si cambian, una aceptación anterior deja de valer. */
  fingerprint: string;
  /** Ajuste que habría que tocar (para el botón «Ajustar»). */
  settingKeys: string[];
}
```

**Qué hace el Super-Admin con un aviso** (todo en `/admin` y en el motor de reglas del Sprint 5.3):

1. **Ajustar**: salta al campo implicado; mientras escribe, el aviso se recalcula en vivo con la nueva cifra.
2. **Aceptar y registrar**: asume la pérdida o la incoherencia a propósito (por ejemplo, la Hucha como coste de captación). Pide una nota obligatoria y guarda `{ code, fingerprint, acknowledgedAt, note }` en `PlatformSetting` (`pricing.acknowledgements`) y una fila en `AuditLog` (`PRICING_ALERT_ACKNOWLEDGED`).
3. El aviso aceptado **no desaparece**: se muestra atenuado con «Aceptado por … el …». Si cambia la configuración implicada (huella distinta), vuelve a saltar como nuevo.
4. Insignia con el número de avisos abiertos (`CRITICAL` primero) en la cabecera de `/admin`; banner completo en la portada de la consola si hay alguno `CRITICAL` sin aceptar.

Tests del Sprint 1.4 (`tests/unit/pricing-health.spec.ts`): cada código con un caso que salta y otro que no; los valores por defecto producen exactamente `HUCHA_FEE_BELOW_GATEWAY_COST` y `BRACKET_CLIFF`; en `MARGINAL` no sale `BRACKET_CLIFF`; cambiar un valor implicado cambia la huella; umbrales cruzados y valores imposibles avisan sin lanzar.

---

## 3. Fórmulas Exactas en Modo Taquilla (`TICKETING`) y Validador Paycomet

Código vigente: `calculateStudioTicketingTCO` en [src/core/finance/tco.service.ts](../../../src/core/finance/tco.service.ts).

- **Gasto unitario:** `gestión = fijo + round(precio × pct / 10000)`. En `INC` va dentro del precio, así que nunca se retiene más que el precio: `min(gestión, precio)`.
- **Cobro al comprador:** `precio + gestión` en `ADD`; `precio` en `INC`.
- **Pasarela por entrada:** `round(cobro × pct / 10000) + fijo`, sobre el **cobro bruto total**. Un cobro de `0` no pasa por Paycomet: coste `0`.
- **Margen de KORUM, sin IVA (Sprint 5.20a, decisión 164):** `withoutVat(gestión) − pasarela`, por entrada (`netKorumMarginPerTicketCents`; la base es `digitalFeeUnitBaseCents`) y con el aforo completo (`netKorumMarginAt100Cents`). En los vales, `voucherFeeMarginCents` y `worstVoucherMarginCents` hacen lo mismo por compra. `isGatewayCovered` exige margen estrictamente positivo (Regla 02 §6). **Desde el Sprint 5.18b (decisiones 74 y 147), sin él no se publica** (`GATEWAY_NOT_COVERED` en `publishBlockers`; en los vales, `worstVoucherMarginCents` con el modo real). No se ofrece pasar a `ADD`: si la gestión no se come el precio (eso ya lo bloquea `TICKET_FEE_EXCEEDS_PRICE`), en `ADD` la pasarela va sobre un importe mayor y el margen es igual o peor. La ficha 360º avisa con `digitalFeeShortfall` (los mismos importes de prueba que la salud de precios) si la tarifa propia de una entidad no cubre el cobro.
- **Meta máxima (Sprint 5.18b, decisiones 77 y 146):** `src/core/studio/goal-cap.ts`. Manda la de la entidad (`Organization.maxGoalCents`) si la tiene; si no, la global (`GlobalConfig.maxGoalCents`); vacías, sin límite. `GOAL_ABOVE_CAP` en `publishBlockers` para toda meta (presupuesto, taquilla y vales); no es una tarifa y no entra en las condiciones aceptadas ni en la salud de precios.
- **Neto de la entidad:** `max(0, bruto − gestión retenida del precio − mantenimiento)`. `maintShortfallCents` recoge el mantenimiento que la recaudación no cubre, para que el neto a `0` no lo esconda.
- **Meta de la campaña de taquilla (Sprint 4.3):** lo que entra en la hucha con el aforo completo: en `ADD`, `precio × aforo`; en `INC`, `precio × aforo − gastos de gestión retenidos` (con el precio entero como meta una campaña `INC` vendida por completo nunca llegaría al 100 %). En taquilla `Initiative.gatewayFeeCents` se guarda a `0`: la pasarela ya la pagan los gastos de gestión digital y la liquidación no debe restarla otra vez.
- **Ejemplo (QA-FIN03):** `ADD`, entrada de `500` cts y gestión de `55` cts (`45` de base y `10` de IVA), con Paycomet `1 % + 9` cts: cobro `555`, pasarela `6 + 9 = 15` y margen `45 − 15 = +30` cts.

---

## 4. Cuadre Público de 4 Líneas en la Ficha de Familias (100% Meta)

Código vigente: `calculatePublicBreakdown4Lines` en [src/core/finance/tco.service.ts](../../../src/core/finance/tco.service.ts).

- Línea 1 `costMatCents`; línea 2 `costInstCents`; línea 3 `round((línea 1 + línea 2) × contingencyBps / 10000)`; línea 4 `goalCents − (línea 1 + línea 2 + línea 3)`.
- Si el coste real supera la meta, las líneas no pueden cuadrar: lanza `PublicBreakdownMismatchError` en vez de publicar un desglose falso. Quien llama oculta el desglose y lo registra.

---

## 5. Analítica BI Real vs. Proyectada y Alertas Algorítmicas (Cero Ingresos Ficticios)

Código vigente: [src/core/finance/bi-analytics.service.ts](../../../src/core/finance/bi-analytics.service.ts).

- **Prohibido inventar constantes mágicas** (`8,00 €` fijos de Hucha o `1%` de comercios cuando hay `0` comercios). Sin datos, la proyección es `0`.
- **Las 6 fuentes** (`RevenueSources`): `bracketFeeCents`, `supportGuaranteeCents`, `sponsorFeeCents`, `digitalTicketFeeCents`, `maintFeeCents` y `huchaTopupFeeCents`. El gráfico y la tabla suman exactamente lo mismo.
- **Sin IVA (Sprint 5.20a):** `calculateRevenueBreakdown6Sources` recibe la comisión por tramos y el mantenimiento como se publicaron (con el IVA dentro) y los cuenta por su base; el margen de taquilla y el de Mi Hucha ya llegan sin IVA; lo real sale del libro mayor, donde cada cuenta de ingreso guarda su base.
- **Cuadre:** `Σ 6 fuentes − costes === netRevenueCents`, al céntimo, más las penalizaciones por incumplimiento (`penaltiesCents`, Sprint 5.20c3), ingreso sin IVA que no es ninguna de las seis: en lo real, todas; en cada fila de `bi-aggregate.ts` y en la proyección, las ya asentadas en la iniciativa (`Σ 6 fuentes − gatewayLossCents − sunkCostsCents + penaltiesCents = netRevenueCents`). Los costes van aparte de las fuentes: una iniciativa puede tener `0` de fuentes y neto negativo (la `#8`, cuya pasarela cubre KORUM: neto negativo sin 🚨).
- **Proyección al 100 %** (`calculateRevenueBreakdown6Sources`):
  - `supportGuaranteeCents = max(cobrado, proyectado)`; proyectan todas las campañas `BUDGET`, también las que cubre KORUM (el pago sigue ofreciendo la aportación voluntaria, decisión 174). Lo ya cobrado nunca se pierde.
  - `gatewayLossCents`: el margen negativo de taquilla; en las campañas `BUDGET`, el coste de la pasarela que KORUM cubre (`coveredGatewayCents`, decisión 174: la línea sin su IVA encima, o entera si se publicó con el IVA dentro) o, si la retiene al liquidar con el IVA dentro (lo publicado antes del Sprint 5.20a2), la cuota de esa línea (`gatewayVatCents`, decisión 161: PAYCOMET cuesta lo mismo y KORUM solo recupera la base). Con el IVA encima (`gatewayVatOnTop`, decisión 173) no hay cuota que asumir: 0. En taquilla no se resta otra vez, porque el margen ya la descuenta.
- **Aportación voluntaria proyectada** (`projectGuaranteeContributionsAt100`): como el check va **desmarcado por defecto**, usa lo observado en la propia entidad o, si aún no hay datos, en la plataforma; nunca un porcentaje fijo. Las donaciones que faltan se estiman con la donación media de la iniciativa (sin patrocinios, bolsa Matching ni Auto-Impulso) o con el importe sugerido.
- **Lo real** (`calculateRealRevenueFromLedger`) sale de los saldos del libro mayor: fuentes (ya sin IVA) menos la pasarela neta de lo recuperado (que incluye la cuota asumida de la línea de la pasarela), el Auto-Impulso anterior al Sprint 5.21 (`AUTO_BOOST_EXPENSE`, que era un gasto; el de ahora ya es comisión de menos) y los contracargos asumidos. Por entidad cumple `ingresos − gastos === activo − pasivo`.
- **Alertas** (`analyzeInitiativeProfitabilityAndSelfBoost`): 🚨 si `netRevenueCents + gatewayVatCents + coveredGatewayCents < 0` (el neto es negativo sin contar la cuota de IVA de la línea de la pasarela que KORUM asume, decisión 165, Sprint 5.20a, ni la pasarela que el Super-Admin decide cubrir, decisión 174, Sprint 5.20a2; en las filas ya asentadas de `bi-aggregate.ts` la cobertura solo se descuenta en una campaña conseguida: en una vencida, en votación, devuelta o cancelada lo pagado a PAYCOMET es el coste de devolver y sí avisa; el botón de corregir tarifas y el bloqueo `NEGATIVE_RETURN` del Auto-Impulso siguen a esta misma alerta; en esas filas, una deuda por incumplimiento no cuenta para el 🚨 ni para el botón: `breachRevenueCents`, la comisión que correspondía y las penalizaciones, y `breachWriteOffsCents`, lo que de ellas se deja de reclamar, salen del neto que mira la alerta, Sprint 5.20c3); 💎 (Sprint 5.21, decisión 81) si `status === 'FUNDRAISING'`, `0 < missingTo100Cents <= selfBoostCapCents` (el tope, `selfBoostCapCents` de `self-boost.ts`: 0 fuera de una campaña con presupuesto) y `netProfitAfterBoostCents > 0`, donde `netProfitAfterBoostCents` es `collectedNetRevenueCents` con la comisión rebajada en lo que falta, sin IVA (es decir, `collectedNetRevenueCents − (withoutVat(C) − withoutVat(C − X))`, con `C` la comisión y `X` lo que falta); si no cabe, `netProfitAfterBoostCents` se queda en lo cobrado y la tabla dice «pasa del tope del Auto-Impulso». Ejemplo: comisión de 350,00 € y 300,00 € por completar, retorno +41,32 €. La bonificación del Auto-Impulso aplicada no enciende el 🚨 (`selfBoostForgone`, decisión de KORUM), ni lo rebajado de lo reclamado tras un contracargo con su tasa (N102), ni la venta que KORUM cancela por una suspensión (decisión 238) ni la campaña con presupuesto que KORUM devuelve por ella (decisión 241, `korumCancelledOf` en `bi-facts.ts`: solo ya en devolución, devuelta o cerrada; la que se devuelve sola al vencer sin decisión, aunque la entidad esté suspendida, sí avisa). Como el 💎 cuenta lo que KORUM dejaría de cobrar, `collectedNetRevenueCents` cuenta lo ya cobrado más la comisión de tramos y el mantenimiento, que se liquidan al completar la meta (aportación voluntaria real y margen de las entradas vendidas, nada proyectado y **sin el fee de patrocinio ya cobrado**, que KORUM conserva haya bonificación o no): lo que falta ya no llegaría si KORUM completa la meta.
- `InitiativeStatus` se importa de `src/types/korum.types.ts` (códigos internos; `FUNDRAISING` = «Recaudando»).

