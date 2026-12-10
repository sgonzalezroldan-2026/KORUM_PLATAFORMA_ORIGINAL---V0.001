# Business Case, Unit Economics (Paycomet) y Hoja de Ruta Lean · KORUM

> **Decisiones del promotor del 2026-11-17 al 2026-11-19, pendientes de construir salvo las que ya dicen que están construidas.** **Las rifas se retiraron** (papeletas, sorteo, acta y ronda extra) en los Sprints 5.12a y 5.12b, y llegan los **vales** en el 5.14. **Las tablas del §2 y del §3 son el caso inicial, con el ingreso contado con IVA:** desde el Sprint 5.20a el ingreso de KORUM se mide **sin IVA** (el 21 % va dentro de la comisión por tramos, el mantenimiento, la línea de la pasarela, los Gastos de gestión digital y la gestión de Mi Hucha; la aportación voluntaria no lleva IVA), y la recalibración está en el §2.1 y en la nota del §3. Además: los ingresos por rifas desaparecieron con su retirada (5.12) y entran los de vales (5.14); los de Mi Hucha no existen en el lanzamiento (sale apagada, 5.15); los comercios pasan a dos modos con «gestión» al 15 % (5.16); el Auto-Impulso es una bonificación comercial sobre la comisión de KORUM, que la rebaja como mucho hasta cubrir la pasarela que KORUM asume, y no un gasto (5.21, decisión 81 cambiada el 2026-12-10); y hay que sumar el coste de Veri\*factu por factura si se elige un proveedor (5.23). Hasta el sprint indicado, lo que sigue describe lo que el código hace hoy y **no se adelanta la regla nueva**. Lista completa en [CUMPLIMIENTO §8](CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) (decisiones 21 a 67); orden y fichas en el [plan](PLAN_IMPLEMENTACION_ATOMICO.md).

## 1. Filosofía Financiera: Automatización 100% Autónoma, Coste Mínimo e Independencia Total

KORUM está concebido como una **plataforma SaaS/Fintech pura de alta eficiencia operativa ("Zero-Touch Operations")**:
- **Cero Intermediación de Proveedores:** KORUM no gasta recursos humanos buscando, homologando ni gestionando instaladores, manteniendo una estructura fija ultrarrápida y una imagen inmaculada de **100% independencia y transparencia** ante claustros docentes y familias.
- **Cero Coste Hundido de Pasarela (Paycomet en Céntimos Enteros):**
  - **Tarifa Media Negociada Paycomet (Entidad de Pago Banco de España):** `1,00%` variable (`100 bps`) + `0,09 €` fijo (`9 cts`) por transacción.
  - **Cobertura Matemática Exacta:**
    1. **En Iniciativas de Presupuesto (`BUDGET`):** La calculadora TCO incorpora el coste de pasarela en la Línea 5 (incluyendo los céntimos de redondeo al euro superior) dentro de la meta pública.
    2. **En Taquilla QR (`TICKETING`):** Los **"Gastos de gestión digital"** (`0,45 € fijo + 2,0%` por defecto = `0,55 €` en una entrada de `5,00 €`) cubren el coste real de Paycomet sobre el cobro bruto (`5,55 € × 1% + 0,09 € = 0,15 €`) y dejan **`+0,30 €` de margen neto sin IVA por cada entrada vendida** (los `0,55 €` llevan el IVA dentro: `0,45 €` de ingreso; antes de contar el IVA, `+0,40 €`).
    3. **En cargos de Mi Hucha:** el fee por defecto de `0,25 €` (`0,21 €` sin IVA) solo cubre el coste de Paycomet en cargos de **hasta 12 €** (`0,21 ≥ 1 % × lo cobrado + 0,09`). En un cargo de 50 € se pierden 0,38 €. El fee (fijo + porcentaje) es configurable por el Super-Admin y la consola avisa cuando pierde dinero. Ver §5.

---

## 2. Unit Economics por Centro Activo (Colegio de 2 Líneas o Club Deportivo)

Para un centro o club tipo de **450 familias** que ejecuta de forma autónoma **2 campañas de mejora** (`12.000 €` recaudados) + **1 evento de taquilla QR** (`300 entradas a 5 € = 1.500 €`) + **3 comercios patrocinadores** (`1 Oro de 500 €` + `2 Plata de 250 € = 1.000 €`):

| Fuente de Ingreso KORUM (6 Vías Transparentes) | Cálculo Anual por Centro | Ingreso Neto KORUM / Centro |
| :--- | :--- | :---: |
| **1. 🛡️ Aportaciones Voluntarias a KORUM** | ~320 aportaciones × `1,80 €` × 75% de activación (**supuesto a validar**: con el check desmarcado puede ser bastante menor; al 30% serían 172,80 €) | **432,00 €** |
| **2. 🏗️ Comisión por Tramos (Obras/Equipamiento)** | `12.000 €` menos `2.000 €` exentos (Base + Medalla) al `4%` | **400,00 €** |
| **3. 🏪 Fee de Comercios Patrocinadores (+15%)** | `15%` añadido sobre `1.000 €` de patrocinios íntegros (Veri\*factu) | **150,00 €** |
| **4. 🎟️ Margen Neto en "Gastos de gestión digital" (QR)** | 300 entradas × (`0,55 €` cobrados - `0,15 €` Paycomet bruto) | **120,00 €** |
| **5. ⚙️ Cuota de Mantenimiento con Tope Anual ("La Baza")** | `0,00 €` en captación o hasta `147,00 €/año` en madurez | **0,00 € – 147,00 €** |
| **6. 🐷 Gestión de Mi Hucha** | ~120 cargos × `0,10 €` de margen neto (solo se cumple con cargos de unos 6 €; ver §5) | **12,00 €** |
| **TOTAL INGRESO NETO ANUAL POR CENTRO ACTIVO** | **Sin activar cuota fija / Con cuota fija activa** | **1.114,00 € – 1.261,00 € / año** |

> **Objetivos (no datos medidos):** las tarjetas dinámicas para WhatsApp, el modo portería y la automatización del Modelo 182 buscan una tasa de éxito de campañas superior al `90%` y una retención anual de entidades superior al `95%`. Se medirán en el piloto con las métricas de [EXPERIENCIA_DE_PRODUCTO.md](EXPERIENCIA_DE_PRODUCTO.md) §9.

### 2.1 Recalibración con el IVA dentro (Sprint 5.20a, 2026-12-01)

La tabla anterior es el caso inicial: contaba las comisiones enteras como ingreso y una activación del 75 % de la aportación voluntaria, que suponía la casilla premarcada. Desde el Sprint 5.20a el libro mayor y el BI cuentan el ingreso de KORUM **sin IVA** (decisión 21): la comisión por tramos, el mantenimiento, los Gastos de gestión digital y la gestión de Mi Hucha llevan el 21 % dentro y nadie paga más, así que quien ingresa menos es KORUM. En lo publicado antes del Sprint 5.20a2, KORUM asume además el IVA de la línea de la pasarela que retiene al liquidar (decisión 161); desde ese sprint esa cuota la paga cada campaña nueva (decisión 173) y, como los cobros reales empiezan en el Sprint 6.1, en producción esa pérdida no se dará. Con el mismo centro tipo, la casilla desmarcada (activación del 30 %, **supuesto a medir en el piloto**) y Mi Hucha apagada:

| Fuente | Caso inicial | Sin IVA, con activación del 30 % y desde el Sprint 5.20a2 |
| :--- | :-: | :-: |
| Aportación voluntaria (320 aportaciones × 1,80 €; no lleva IVA) | 432,00 € (al 75 %) | 172,80 € |
| Comisión por tramos (400,00 € con el IVA dentro) | 400,00 € | 330,58 € |
| Gestión de comercios (su IVA va encima) | 150,00 € | 150,00 € |
| Gastos de gestión digital menos PAYCOMET (300 entradas × (0,45 € − 0,15 €)) | 120,00 € | 90,00 € |
| Mi Hucha (apagada en el lanzamiento) | 12,00 € | 0,00 € |
| IVA de la línea de la pasarela que asume KORUM (en lo publicado antes del Sprint 5.20a2 era un 0,24 % de los 12.000 € de las campañas: −29,00 €) | — | 0,00 € |
| **Total por entidad y año, sin cuota de mantenimiento** | **1.114,00 €** | **unos 743 €** |

- Es una estimación para orientar, no un dato medido. Con la cuota de mantenimiento activa se suman hasta 121,50 € (tres cuotas de 49,00 € con el IVA dentro, 40,50 € de ingreso cada una, hasta el tope de 147,00 €).
- **Qué mueve la cifra:** cada 10 puntos de activación de la aportación voluntaria son unos 58 € por entidad y año; una campaña que no llega a la meta no deja ingreso y cuesta devoluciones (lo medirá la consola desde el Sprint 5.20a3).
- **Si PAYCOMET factura sus comisiones con IVA** (pregunta 23 de las [consultas](CONSULTAS_ABOGADO_ASESORIA_PAYCOMET.md)), KORUM lo deduce y la cuota que asumía en lo publicado antes del Sprint 5.20a2 deja de ser un coste.
- **Desde el Sprint 5.20a2 (decisión 173)** toda campaña con presupuesto nueva paga esa cuota: su línea de la pasarela lleva el IVA de PAYCOMET encima (una meta de 700 € pasa a 702 €). Por eso esa línea queda a 0,00 € (en el Sprint 5.20a eran −29 € y el total, unos 715 €); los −29 € solo se dan en lo publicado antes. Si el Super-Admin decide que KORUM cubra la pasarela de una campaña (decisión 174), ese coste lo asume KORUM a propósito.
- La consola enseña ya estas cifras reales, sin IVA, en «Ingresos reales» y en las seis fuentes; la medición del negocio completa llega en el Sprint 5.26.

---

## 3. Proyección Financiera Lean a 3 Años (Colegios + Clubes Deportivos)

| Métrica | Año 1 (Lanzamiento) | Año 2 (Tracción Viral) | Año 3 (Consolidación) |
| :--- | :---: | :---: | :---: |
| **Centros y Clubes Activos en Red** | 45 centros | 160 centros | 420 centros |
| **Volumen Transaccionado (GMV Escrow)** | 650.000 € | 2.320.000 € | 6.090.000 € |
| **Ingresos Netos KORUM (Net Revenue)** | **52.400 €** | **188.800 €** | **512.000 €** |
| **Infraestructura Cloud, Paycomet Compliance y Veri\*factu** | -6.200 € | -14.500 € | -28.000 € |
| **Estructura Lean (Automatización Self-Service)** | -36.000 € | -92.000 € | -185.000 € |
| **EBITDA (Beneficio Operativo Antes de Impuestos)** | **+10.200 €** | **+82.300 €** | **+299.000 €** |

> **Recalibración (Sprint 5.20a, 2026-12-01; puesta al día en el Sprint 5.20a2, 2026-12-02).** La tabla anterior usa el caso inicial (unos 1.164 € por centro). Con los unos 743 € por entidad y año del §2.1 (sin IVA, activación del 30 % y sin cuota de mantenimiento) y los mismos costes:
>
> | Métrica | Año 1 | Año 2 | Año 3 |
> | :--- | :---: | :---: | :---: |
> | Centros y clubes activos | 45 | 160 | 420 |
> | Ingresos netos de KORUM, sin IVA | unos 33.500 € | unos 118.900 € | unos 312.200 € |
> | Costes previstos (los de la tabla anterior) | −42.200 € | −106.500 € | −213.000 € |
> | **Resultado operativo** | **unos −8.700 €** | **unos +12.400 €** | **unos +99.200 €** |
>
> El primer año no sale en positivo con 45 entidades: harían falta unas 57 activas para cubrir sus costes. Son estimaciones; las palancas son la tasa de campañas conseguidas, la activación de la aportación voluntaria, la cuota de mantenimiento y que cada entidad repita y traiga a otra (Sprints 5.25 y 5.26).

---

## 4. Hoja de Ruta de Paso a Producción

El detalle de cada sprint está en [PLAN_IMPLEMENTACION_ATOMICO.md](PLAN_IMPLEMENTACION_ATOMICO.md). El calendario real se fija después del Sprint 1.1, midiendo la velocidad efectiva. **Por decisión del promotor (29-10-2026), las respuestas escritas de Paycomet y la revisión del abogado y de la asesoría fiscal se aplazan hasta ver cómo evoluciona el proyecto** (ver «Tareas externas aplazadas» en el [plan](PLAN_IMPLEMENTACION_ATOMICO.md)). Mientras tanto se construye contra el simulador. **Son requisito antes de cobrar dinero real**: sin ellas no hay preproducción con cobros reales (Sprint 6.1) ni piloto (Sprint 6.2), y el KYB de las primeras entidades tampoco se puede cerrar.

1. **Etapa 1 · Cimientos (Fase 1, 4 sprints):** proyecto, idiomas, arnés QA, libro mayor de doble partida, semilla y motor TCO/BI.
2. **Etapa 2 · Motores de backend (Fase 2, 6 sprints):** Paycomet (sandbox), antifraude y doble firma, taquilla y fiscalidad, operación, privacidad y notificaciones. **Aplazado:** contrato con Paycomet, abogado y asesoría fiscal (se retoman antes de la Etapa 4).
3. **Etapa 3 · Interfaces (Fases 3 a 5, 18 sprints):** landing y SEO, acceso, portal de familias, panel de la entidad, portería, consola del Super-Admin, ajustes, pulido y certificación.
4. **Etapa 4 · Preproducción y piloto (Fase 6):** infraestructura en la UE, pruebas en el sandbox real, visto bueno legal y piloto con las primeras 3 entidades.

---

## 5. Supuestos a recalibrar y decisiones de negocio pendientes

1. **Activación de la aportación voluntaria:** el 75% suponía un check premarcado. Con el check desmarcado hay que medir la tasa real en el piloto; el §2.1 y la nota del §3 ya están recalculados con un 30 % y con el ingreso sin IVA (Sprint 5.20a).
2. **Margen de Mi Hucha (resuelto: configurable + aviso):** con `0,25 €` fijos (0,21 € sin IVA), cualquier cargo de más de 12 € pierde dinero (antes de contar el IVA, 16 €). El fee es **fijo + porcentaje** y lo edita el Super-Admin; mientras la combinación pierda dinero, la consola muestra el aviso `HUCHA_FEE_BELOW_GATEWAY_COST` con la cifra y decide el Super-Admin si ajusta (p. ej. `1,25 % + 0,13 €`, que cubre la pasarela también sin IVA) o lo acepta como coste de captación. El valor inicial sigue siendo `0,25 €` + `0 %`; hay que **medir el importe medio real de los cargos en el piloto** antes de fijarlo.
3. **Efecto escalón de los tramos (resuelto: configurable + aviso):** un neto de 5.000,00 € paga más comisión que uno de 5.000,01 € en modo `FLAT` (ver la skill TCO). El Super-Admin puede cambiar a modo `MARGINAL` y editar umbrales y tarifas; mientras esté en `FLAT`, la consola muestra el aviso `BRACKET_CLIFF`. El valor inicial es `FLAT` porque reproduce el prototipo y la semilla.
4. **Campañas fallidas:** se devuelve el 100% de lo cobrado, incluida la aportación voluntaria, así que esas campañas no generan ingresos. Falta conocer el coste de las devoluciones (según el promotor, Paycomet no cobra por ellas; pendiente de confirmar por escrito).
5. **Contracargos:** no estaban modelados. Si llegan tras liquidar, los asume KORUM.
6. **Coste de captación:** el modelo es autónomo, pero las primeras entidades necesitarán acompañamiento comercial; conviene presupuestarlo en el año 1.
7. **Auto-Impulso:** fijar un presupuesto anual máximo para que las alertas 💎 no se conviertan en un coste descontrolado. Desde el Sprint 5.21 (decisión 81) cada bonificación tiene su tope (la comisión de la campaña menos la pasarela que KORUM asume, con su IVA), así que nunca pone dinero propio; lo que falta decidir es cuánta comisión se deja de cobrar al año.

