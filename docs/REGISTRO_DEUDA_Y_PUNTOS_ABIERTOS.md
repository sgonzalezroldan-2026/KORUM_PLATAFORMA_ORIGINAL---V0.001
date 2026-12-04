resuelto (Sprint 5.10b) |resuelto (Sprint 5.10b) |resuelto (Sprint 5.10b) |resuelto (Sprint 5.10b) |resuelto (Sprint 5.10b) |# Registro maestro de deuda y puntos abiertos

> **Qué es:** la lista única, completa y ordenada de todo lo que queda por hacer, decidir o gestionar hasta cerrar el piloto. Reúne los puntos P1–P26 (barrido del 2026-11-17), los puntos N1–N22 que salieron de la revisión legal y fiscal del promotor (2026-11-17 y 2026-11-18) y de la escritura de los textos legales, la lista legal de [CUMPLIMIENTO §9](CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) y la lista de preproducción de [DECISIONES_TECNICAS §8](DECISIONES_TECNICAS.md).
> **Rehecho el 2026-11-18**, tras el traslado de las decisiones del promotor a los documentos que mandan. **Quién lo mantiene:** el asistente, al cerrar cada sprint; el promotor marca lo que decide o gestiona.
> **Fuente única:** el detalle técnico y legal de cada punto sigue en su documento de origen (se enlaza). Aquí está el **qué, quién, cuándo y dónde se resuelve**. El orden de ejecución y las fichas están en el [plan](PLAN_IMPLEMENTACION_ATOMICO.md) («Orden de trabajo vigente»).
> **Regla de este registro (Regla 04 §5):** ningún punto queda sin destino. Cada uno tiene un sprint, una sesión, un dueño fuera del código (el promotor o un tercero) o está cerrado. Un sprint no deja «heredados» sin sprint de destino.

---

## 1. Cómo leerlo

| Marca | Significado |
| :--- | :--- |
| **Criticidad** 🔴 | Bloquea cobrar dinero real o deja un riesgo de seguridad o de dinero abierto |
| 🟠 | Bloquea abrir el piloto a familias reales o la preproducción |
| 🟡 | Importante, pero no bloquea |
| 🟢 | Menor o cosmético |
| **Complejidad** S / M / L / XL | S = menos de media sesión · M = una sesión o sprint corto · L = un sprint completo · XL = varios sprints |
| **Dueño** | **Promotor** (decide o gestiona) · **Externo** (Paycomet, proveedor de Veri\*factu, empresa de pruebas, persona nativa) · **Claude** (código y documentos) · **Mixto** |

**Quién valida lo legal y lo fiscal:** el promotor ([CUMPLIMIENTO §8](CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md), decisión 45). Toda pregunta nueva para un tercero se le plantea primero a él; si no puede resolverla, se anota en [CONSULTAS_ABOGADO_ASESORIA_PAYCOMET.md](CONSULTAS_ABOGADO_ASESORIA_PAYCOMET.md).

---

## 2. Resumen en cifras (2026-11-18)

- **52 puntos:** P1–P26 (P10 está hecho, P25 decidido en la SESIÓN D1 y P16 no se usó: 23 vivos, con P2 partido en cuatro) y **N1–N26**, más los sprints 6.1 y 6.2.
- **144 puntos legales y fiscales** (`L-001`–`L-144`, [Anexo A](#anexo-a--los-144-puntos-legales-y-fiscales-uno-a-uno)): **97 resueltos o decididos** por el promotor y **47 abiertos**. De los abiertos, **43 son cambios pequeños en la aplicación**, cada uno con su sprint; **3 dependen de Paycomet** (`L-041`, `L-061`, `L-071`) y **1 de Veri\*factu** (`L-026`).
- **Consultas a terceros:** a Paycomet, **21 preguntas** (12 bloquean los primeros cobros reales); a los proveedores de Veri\*factu, **8** (no bloquean hasta su sprint); al abogado, **1**, y a la asesoría, **3**, que no bloquean nada (N20). Están redactadas en [CONSULTAS_ABOGADO_ASESORIA_PAYCOMET.md](CONSULTAS_ABOGADO_ASESORIA_PAYCOMET.md).
- **Trabajo de código hasta la preproducción:** 32 sesiones (sprints 5.10 a 5.24, con el 5.17b y el 5.20c añadidos el 2026-11-20, y las sesiones T1, D1 y R1), entre 172 y 218 horas estimadas. Después, el bloque de producto (5.25 a 5.29 y la revisión de nativo) y la fase 6.
- **Lo que el código todavía no aplica** (decidido, pendiente de construir): los vales (5.14), los comercios en dos modos (5.16), el IVA incluido (5.20), el Auto-Impulso siempre visible y compensado en el reparto (5.21) y Mi Hucha apagada (5.15). La liquidación solo a la entidad ya se construyó en el 5.19 y la entrega automática de lo que nadie liquida, en el 5.19a2.
- **Verificado en el código el 2026-11-17 y aún sin hacer:** no hay trámite para cambiar el email ni autoría de las consultas; no existen las páginas públicas de los textos legales; no se registra la aceptación del contrato de encargo en el alta; **no hay baja de la entidad** (verificado el 2026-11-18: nada escribe `Organization.archivedAt`; N22); la analítica no está conectada; no hay protección contra la indexación de la preproducción; `docs/MANUAL_OPERACION.md` no existe.

---

## 3. Trazabilidad: dónde se resuelve cada punto

### 3.1 Puntos P (barrido del 2026-11-17)

| Punto | Qué es | Crit. | Dueño | Dónde se resuelve |
| :--- | :--- | :-: | :--- | :--- |
| **P1** | Proveedor de pagos definitivo: Paycomet u otro | 🔴 | Promotor | Decisión del promotor, antes de enviar P2a |
| **P2a** | Paycomet: 21 preguntas (12 bloquean el 6.1), credenciales de pruebas y contrato | 🔴 | Promotor + Externo | El promotor las envía justo antes del 6.1; se comprueban en el 6.1b |
| **P2b** | Veri\*factu: 8 preguntas y precios de proveedores | 🔴 | Promotor + Externo | El promotor pide ya los precios; proveedor o envío directo se decide al abrir el 5.23 |
| **P2c** | Abogado | — | Promotor | **Cerrado:** decidido por el promotor; queda 1 consulta que no bloquea (N20) |
| **P2d** | Asesoría fiscal | — | Promotor | **Cerrado:** decidido por el promotor; quedan 3 consultas que no bloquean (N20) |
| **P3** | Presupuesto de producción, con seguros | 🟠 | Promotor | Gestión del promotor, antes del 6.1 |
| **P4** | Rendimiento y escalabilidad | 🟡 | Claude | Sprint 6.1d |
| **P5** | Rediseño visual profundo: decidir sí o no | 🟡 | Mixto | SESIÓN V1; si es que sí, Sprint 5.28 |
| **P6** | Revisión crítica externa | 🟠 | Externo | Tras el 6.1c; lo que se elija, en el Sprint 6.1e |
| **P7** | Prueba de intrusión y de carga | 🔴 | Externo | Tras el 6.1c; sus hallazgos, en el Sprint 6.1e |
| **P8** | Documentación sin Gemini | 🟢 | Claude | Sprint 5.24b (las fichas nuevas ya no lo citan) |
| **P9** | Acceso a la demo: experiencia y nota del README | 🟢 | Mixto | Sprint 5.24b |
| **P10** | Sprint 5.9 | — | — | **Hecho** (2026-11-17) |
| **P11** | Revisión de la landing, con el mensaje de valor | 🟡 | Promotor + Claude | Sprint 5.29 |
| **P12** | Revisión crítica de producto | 🟡 | Claude | SESIÓN R1: **informe hecho y decidido por el promotor (2026-11-21)**. Sprints 5.25a a 5.25f; los matices, en las fichas de sus sprints |
| **P13** | Gamificación | 🟡 | Claude + Promotor | Sprint 5.27 |
| **P14** | Dominio, datos de la empresa, cuentas de servicio y correo del dominio | 🔴 | Promotor | Gestión del promotor, antes del 6.1a |
| **P15** | Entidades piloto y su acuerdo | 🟠 | Promotor | Gestión del promotor, desde ya; se usa en el 6.2 |
| **P17** | Cumplimiento en el código | 🔴 | Claude | ✅ Sprints 5.10a, 5.10b, 5.10c y 5.10d (todos hechos, el último el 2026-11-27) |
| **P18** | Endurecimiento previo al despliegue | 🔴 | Claude | Sprints 5.11a y 5.11b (el Modelo 182, en el 5.22) |
| **P19** | Medición del negocio | 🟠 | Claude | Sprint 5.26 |
| **P20** | Revisión de nativo de catalán e inglés | 🟠 | Promotor + Externo | SESIÓN I1, con los textos congelados |
| **P21** | Accesibilidad real con lector de pantalla y teclado | 🟠 | Promotor | Prueba del promotor tras el 6.1c; correcciones en el 6.1e |
| **P22** | Higiene de claves: rotar la clave de Stitch | 🟠 | Promotor | Gestión del promotor, **hoy** |
| **P23** | Verificación de la deuda heredada | 🟡 | Claude | **Hecho** en el Sprint 5.10c (2026-11-21); las medallas que no suben solas, **hecho** en el Sprint 5.18a (2026-11-29) |
| **P24** | Monedero con saldo de Mi Hucha | — | — | **Descartado** (2026-11-18): KORUM no guardará saldo. El modo se retira del código en el Sprint 5.24b |
| **P25** | Decisiones pequeñas que quedan (5) | — | Promotor | **Decidido** en la SESIÓN D1 (2026-11-18): lo que trae de código va al 5.24a (soporte) y al 5.24b (guía sin Gemini); casilla de Mi Hucha en el 6.1b |
| **P26** | Deuda menor y cosmética | 🟢 | Claude | Sprint 5.24b (la tarifa guardada de la taquilla, hecha en el 5.18) |
| **6.1** | Preproducción, con las 11 casillas de DECISIONES §8 | 🔴 | Claude + Promotor | Sprints 6.1a, 6.1b y 6.1c |
| **6.2** | Piloto con 3 entidades | — | Mixto | Sprint 6.2 |

### 3.2 Puntos N (revisión legal y fiscal del promotor)

| Punto | Qué es | Crit. | Dueño | Dónde se resuelve |
| :--- | :--- | :-: | :--- | :--- |
| **N1** | Textos legales, contrato de encargo, evaluación de impacto y tabla de plazos; los valida el promotor | 🔴 | Claude + Promotor | SESIÓN T1; se publican en el 5.10a. **Primera entrega hecha (2026-11-18):** los nueve textos públicos, en [docs/legal/](legal/README.md), validados por el promotor el mismo día (doce decisiones contestadas, README §6). **Segunda entrega hecha (2026-11-18):** contrato de encargo, evaluación de impacto, tabla única de plazos y registro de actividades de tratamiento, revisados por los dos agentes y **validados por el promotor el mismo día** (README §8; decisiones 55 a 62). **Sesión cerrada** |
| **N2** | Retirada de las rifas | 🔴 | Claude | Sprints 5.12a y 5.12b. **Hecho (2026-11-18 y 2026-11-19): cerrado** |
| **N3** | Vales | ✅ | Claude | Sprints 5.14a, 5.14b y 5.14c (hecho, 2026-11-20) |
| **N4** | Comercios en dos modos | ✅ | Claude | Sprints 5.16a, 5.16b y 5.16c (hecho, 2026-11-28) |
| **N5** | IVA incluido y facturas | ✅ | Claude | Sprint 5.20a (hecho: libro mayor, BI y alertas) y Sprint 5.20b (hecho, 2026-12-03: facturas). La leyenda y el QR de Veri\*factu en el PDF, con el registro real (5.23) |
| **N6** | Veri\*factu | 🔴 | Claude + Promotor | Sprint 5.23 |
| **N7** | Campañas: devolución automática a los 14 días | ✅ | Claude | Sprint 5.17 (hecho, 2026-11-28) |
| **N8** | Entradas: liquidar por lo vendido, cancelación y cambio de fecha | 🔴 | Claude | Sprint 5.13. **Hecho (2026-11-19): cerrado** |
| **N9** | Tarifas: aceptadas en cada campaña y guardadas al publicar (decisión 87) | ✅ | Claude | Hecho en el Sprint 5.18 (decisiones 144 y 145) |
| **N10** | Auto-Impulso: siempre visible, compensado en el reparto y 💎 sin IVA | 🔴 | Claude | Sprint 5.21 |
| **N11** | Liquidación solo a la cuenta de la entidad y entrega automática | 🔴 | Claude | ✅ **Hecho.** Solo a la entidad: Sprint 5.19 (2026-11-30). Entrega automática: Sprint 5.19a2 (2026-11-30; decisiones 148 y 152) |
| **N12** | Firma única: frase, cláusula y aviso de cada liberación | ✅ | Claude | Hecho en el Sprint 5.19 (2026-11-30; el email general es opcional, decisión 151) |
| **N13** | Mi Hucha apagada al lanzar, condiciones propias y devolución de la gestión | 🟠 | Claude | ✅ Sprint 5.15 (hecho) |
| **N14** | Aportación voluntaria sin IVA ni factura (el enlace de devolución de 14 días se quita: decisión 80) | 🟠 | Claude | ✅ Sprint 5.15 (hecho; sin cuota de IVA en el libro mayor, comprobado en el 5.20a) |
| **N15** | Aceptación: casilla obligatoria y ventana de resumen en cada pago, versión guardada y resumen en el recibo | 🔴 | Claude | ✅ Sprint 5.15 (hecho; la casilla de comercios, en el 5.16b) |
| **N16** | Privacidad: copia de «mis datos» con rastros y desvinculación a los 12 meses | 🟠 | Claude | ✅ Sprint 5.10b (hecho) |
| **N17** | Colegios con ánimo de lucro: entradas, vales y patrocinio con publicidad | 🟠 | Claude | Sprint 5.22 |
| **N18** | Modelo 182 contra el diseño oficial y en el entorno de pruebas de la Agencia Tributaria | 🔴 | Claude + Promotor | Sprint 5.22 (hace falta el certificado digital del promotor) |
| **N19** | Los 53 cambios pequeños y los retoques de los puntos R | 🟠 | Claude | 48 repartidos por sprint (ver §3.3) y 5 sin objeto |
| **N20** | Cuatro consultas para más adelante, sin bloquear nada | 🟢 | Promotor | Cuando el promotor quiera; redactadas en las partes 1 y 2 de CONSULTAS |
| **N21** | Contracargo de una campaña ya liquidada: revisión y decisión del Super-Admin, sin asumirlo de forma automática | 🟠 | Claude | ✅ Sprint 5.19b (hecho) |
| **N22** | Baja de la entidad, suspensión por el Super-Admin y fin del encargo: la aplicación no tiene forma de dar de baja a una entidad, que las condiciones y el contrato de encargo prometen, ni de suspenderla | 🔴 | Claude | ✅ Hecho en el Sprint 5.10d (2026-11-27; decisiones 96 a 99) |
| **N23** | Cargo por cancelación: la entidad que cancela un evento o una venta de vales paga a KORUM la gestión devuelta y el coste de la pasarela y de las devoluciones; las familias siguen recuperando el 100 % (decisión 63); también en un cambio de fecha y en la devolución de vales en 14 días, descontado de la liquidación de esa venta (decisiones 69 y 70) | ✅ | Claude | Hecho en el Sprint 5.20b2 (2026-12-04; decisiones 179, 180 y 184 a 186). El aviso y el cobro de la deuda que la venta no cubre, hechos en el 5.20c (2026-12-04) |
| **N24** | Campaña que supera la meta: sigue abierta hasta su fecha, con aviso antes de pagar, comisión y pasarela sobre lo recaudado de más, cierre anticipado con una firma y *Matching 2x* que deja de duplicar (decisión 68); pagos cerrados 20 minutos antes del cierre en toda iniciativa, con la hora de cierre siempre visible (decisión 79) | ✅ | Claude + Promotor | Sprint 5.17b (hecho, 2026-11-28; fórmula validada: decisiones 128 a 131) |
| **N25** | Deudas de la entidad con KORUM: detección automática y módulo de la consola para avisar, cobrar de liquidaciones posteriores, impedir publicar y suspender, todo con la aprobación del Super-Admin (decisión 75) | ✅ | Claude | Hecho en el Sprint 5.20c (2026-12-04; decisiones 190 a 194): aviso y plazo de 30 días con sus recordatorios, descuento por etapas de cada liquidación (y cierre sin firmas si se la lleva entera), bloqueo de publicar con una deuda vencida, alerta del cobro entero y módulo «Deudas» de la consola. Lo que queda, en N57 (5.20c2) |
| **N26** | Repaso de las fugas de dinero del 2026-11-20: coste de devoluciones y contracargos en la consola, expediente para contracargos, donación mínima de 5 €, sin recuperación de la aportación voluntaria, margen negativo, validez de vales de 3 meses, tope de meta opcional, comercio sin moderar admitido y Auto-Impulso con tope (decisiones 72 a 74 y 76 a 81) | 🟠 | Claude | Sprints 5.15, 5.16c, 5.17b, 5.18b, 5.19b y 5.20a3 (hechos; el coste de devolver en la consola, con el coste por devolución de PAYCOMET, decisiones 72 y 175, en el 5.20a3) y 5.21 |
| **N27** | Devolución parcial de vales retenida (`ON_HOLD`) por un contracargo o una devolución por otro importe: herramienta de la consola para revisarla y liberarla o anularla, con auditoría | 🟡 | Claude | ✅ Sprint 5.19c (hecho, 2026-12-01) |
| **N28** | Caducidad de las exenciones sin comisión a los 3 meses naturales (decisión 135): el importe exento por defecto y la beca de medalla, cada parte con su plazo, con avisos, ajuste en la consola y los textos de precios, portada y condiciones para entidades corregidos | 🟠 | Claude | Sprint 5.18a2 (hecho, 2026-11-29; decisiones 135 y 137) |
| **N29** | Tope de descuento por campaña (petición del promotor del 2026-11-29): que las exenciones acumuladas (importe exento por defecto, beca de medalla, categoría exenta y, desde el 5.25e, la exención por recomendación) no dejen una campaña gratis ni en negativo para KORUM; el Super-Admin fija en el motor de reglas globales (y por entidad en la ficha 360º) el máximo exento por campaña en euros y en porcentaje de su importe; lo que pase del tope queda sin gastar para la siguiente campaña. Los descuentos siguen sirviendo para que se hagan campañas a lo largo del año | 🟠 | Claude | Sprint 5.18a2 (hecho, 2026-11-29; decisión 136: 50 % y 1.500 €, sin tope en las categorías al 0 %) |
| **N30** | Revisión de las campañas de categoría exenta por el Super-Admin (decisión 138): espera sin cobrar hasta 5 días, aprobación o rechazo con motivo justificado y aviso a quienes firman, publicación sola si no responde, vuelta al Estudio si se rechaza y texto en las condiciones para entidades | 🟠 | Claude + Promotor | Sprint 5.18a3 (hecho, 2026-11-29; decisiones 138 a 143) |
| **N32** | Al liquidar una campaña al 0 %, quien firma confirma que el dinero va al destino declarado (decisión 143, cambiada por la 149: el justificante es opcional), y la consola lo ve junto a lo declarado en la revisión | 🟠 | Claude | Casilla, con el destino a la vista de quien pide y de quien firma: hecho en el Sprint 5.19 (2026-11-30). **La vista en la consola: Sprint 5.20c3** (decisión 196), con N33 |
| **N33** | Si el dinero de una campaña al 0 % no va al destino declarado, KORUM cobra la comisión normal de su tramo como deuda de la entidad (decisión 143; cláusula de las condiciones para entidades §6.1), con la aprobación del Super-Admin y su auditoría. **Se replantea al abrir el sprint:** desde la decisión 149 el justificante es opcional, así que hay que decidir con el promotor cómo se sabe que no fue a lo declarado; va con la vista en la consola de la confirmación y del justificante de cada liquidación al 0 % (lo que quedaba de N32) | 🟠 | Claude | Replanteado por la decisión 196 (2026-12-04): la suspensión, en las condiciones para entidades §6.1 (versión 2026-12-04.2, Sprint 5.20c, hecho); la vista en la consola y la deuda manual, **Sprint 5.20c3** |
| **N31** | Nombres de las categorías globales («Infraestructura y Confort», «Solidaridad y Becas»…) en castellano en el Estudio en catalán e inglés: se guardan como dato (`GlobalCategory.name`, también en cada campaña) y no pasan por los catálogos. Visto por la revisión de experiencia del Sprint 5.18a2; es anterior a él | 🟡 | Claude | Sprint 5.24a |
| **N34** | Contracargo en revisión de un cobro que en parte seguía en la hucha (un comercio con dinero aún en su bolsa o en campañas abiertas): si se gana la disputa, PAYCOMET devuelve el cobro entero y el resto, que se deshizo al llegar el contracargo, no tiene todavía su asiento; hoy «ganado» solo se registra si lo que está en revisión es el cobro entero (decisión 154). Tampoco se restaura lo que el contracargo deshizo fuera del dinero: el pase o los vales que se anularon, el distintivo y la bolsa del comercio. Y desde el 5.19c (auditoría legal, decisión 160): si se gana el contracargo de un cobro de Mi Hucha cuya devolución de la gestión se anuló al asentarlo, KORUM debe devolver de nuevo esa gestión a la familia, que desistió en sus 14 días, y decírselo por email (el de la anulación le dijo que ya tenía el cobro entero) | 🟢 | Claude | Sprint 6.1b (cuando PAYCOMET diga cómo avisa de una disputa ganada) |
| **N35** | Lo que deja abierto el contracargo en revisión para el módulo de deudas: la baja de una entidad con una reclamación sin pagar o un caso abierto (hoy no la frena), y volver a revisar un caso ya cerrado a petición de la entidad (condiciones §7.4: hoy un caso cerrado no cambia; se cambiaría con un contra-asiento desde ese módulo) | 🟡 | Claude | Sprint 5.20c3 (decisión 197: baja con deuda o con contracargos abiertos) |
| **N36** | Un pago contracargado y después ganado en la disputa sigue marcado como contracargo: si una donación así debe volver a contar para el certificado fiscal y el Modelo 182 | 🟢 | Claude | Sprint 5.22 |
| **N37** | Dos ficheros por encima de 300 líneas desde antes del 5.19b que el sprint hizo crecer un poco (`src/core/audit/audit-catalog.ts`, 398; `src/services/admin/bi-facts.ts`, 334): partirlos en módulos de una sola responsabilidad (Regla 04 §3.2) | 🟢 | Claude | Sprint 5.24b |
| **N38** | Lo que la revisión de las devoluciones parciales retenidas (5.19c) no resuelve en la consola porque depende de cómo avisa PAYCOMET: el contracargo de un cobro con la devolución parcial ya hecha (el banco puede retirar el total o el resto), un aviso que no es por el cobro entero, un aviso pendiente que no corresponde (queda `FAILED`), la gestión de Mi Hucha que ya no cabe en lo que la liquidación dejó del cobro (habría que devolverla por otro camino) el resto de un cobro de Mi Hucha que sigue enviándose mientras su gestión está retenida por un contracargo (posible doble pago) y una devolución de vales que PAYCOMET rechaza hasta agotar los reintentos (deja de hacer esperar a la liquidación y queda su alerta, sin herramienta para cerrarla; si la venta se liquida y después llega un contracargo de ese cobro, la retenida queda sin salida). La consola los enseña con su motivo y sin acción, y no hacen esperar a la liquidación | 🟢 | Claude | Sprint 6.1b (cuando PAYCOMET diga cómo avisa de las devoluciones parciales y de los contracargos sobre ellas) |
| **N39** | Conciliación diaria de lo pendiente de devolver: el saldo de `REFUNDS_PAYABLE` por entidad frente a las devoluciones completas `REFUND_PENDING` y las parciales `PENDING`/`ON_HOLD` (cada anulada con su contra-asiento), y una alerta para los avisos de devolución o contracargo de PAYCOMET que se quedan en `FAILED` más de un día sin una devolución retenida que los explique (auditoría financiera del 5.19c) | 🟢 | Claude | ✅ Sprint 5.20a3 (hecho, 2026-12-03): dentro de `PSP_RECONCILIATION`, alertas `REFUNDS_PAYABLE_MISMATCH` y `PAYMENT_NOTICE_STUCK`, que se cierran solas |
| **N40** | IVA de las comisiones de PAYCOMET: el libro mayor apunta cada comisión entera como coste, sin IVA soportado (decisión 162). Si PAYCOMET responde que llevan IVA (pregunta 23), separar el IVA soportado en su cuenta para deducirlo; si están exentas, no hay nada que cambiar | 🟢 | Promotor (pregunta a PAYCOMET) y Claude | Sprint 6.1b |
| **N41** | IVA repercutido de una venta que se pierde con el dinero ya liquidado: en el contracargo de un cobro ya liquidado (en revisión, asumido por KORUM o reclamado a la entidad), la cuota de los Gastos de gestión digital o de la gestión de Mi Hucha sigue en `TAX_PAYABLE_VAT`; y tras la rectificativa de la gestión de un comercio (devolución o contracargo fuera del rechazo), el libro tampoco deshace su IVA (anterior al 5.20a). Decidir con el promotor, al abrir el 5.20b y junto a las rectificativas (decisión 27), cuándo se recupera esa cuota y asentarlo (auditoría financiera del 5.20a). El reembolso de un cobro ya liquidado sí la deshace desde el 5.20a | ✅ | Claude | Sprint 5.20b (hecho, 2026-12-03, decisión 181): la cuota se recupera con una rectificativa cuando el contracargo se cierra como perdido; la gestión de un comercio, solo si el banco indica fraude (decisión 182) |
| **N42** | Campañas al 0 % (decisiones 165 a 167 del promotor, 2026-12-02): máximo de 3 por entidad y año, ajustable para todas y para una; en ellas, el IVA de la línea de PAYCOMET lo paga la campaña (línea con el IVA encima), para que KORUM no lo pierda; y el coste de PAYCOMET explícito y ajustable también por entidad. Hasta entonces, KORUM asume esa cuota y el 🚨 no salta por ella | 🟠 | Claude | ✅ Sprint 5.20a2 (hecho, 2026-12-02: por curso escolar, IVA de PAYCOMET encima en toda campaña con presupuesto nueva y «KORUM cubre la pasarela» como decisión del Super-Admin) |
| **N43** | Cabeceras de plantilla anticuadas en las skills y agentes de `.agents/` (por ejemplo, la de korum-tco-calculator y la de fintech-escrow-auditor dicen «Decisiones del promotor del 2026-11-17 al 2026-11-19 … (decisiones 21 a 67)»): no contradicen el código, pero ya hay decisiones hasta la 174. Ponerlas al día con un texto común que remita a CUMPLIMIENTO §8, sin repetir la lista, y regenerar `.claude/` (observación de la auditoría financiera de la pasada final del 5.20a2; anterior a ese sprint) | 🟢 | Claude | Pasada de pulido tras el Sprint 5.21 |
| **N44** | Algunas acciones de la consola del Super-Admin no guardan en la auditoría desde dónde se hicieron (huella de la IP y navegador resumido), como sí hace el motor de reglas: la revisión de los documentos y la liberación del CIF (`kyb-review.service.ts`), la suspensión y el cierre (`entity-standing.service.ts`), la decisión sobre las campañas al 0 % (`exempt-review-admin.service.ts`), la revisión de liquidaciones (`payout-review.service.ts`) y el Auto-Impulso (`self-boost.service.ts`). Quién y cuándo sí quedan. Pasarles `currentRequestMeta()` y escribir con `auditWho`. En el 5.20a2 ya se corrigieron las de la ficha 360º que tocan tarifas y topes (tarifas, categorías, meta máxima, campañas al 0 % y coste de PAYCOMET) y «KORUM cubre la pasarela» (observación de la auditoría antifraude de la pasada final del 5.20a2; anterior a ese sprint) | 🟢 | Claude | Sprint 5.20c (deudas de la entidad desde la consola, que toca la suspensión) |
| **N45** | Columnas `*ById` que guardan quién hizo algo (`Initiative.gatewayCoveredById`, `Initiative.closedEarlyById`, `ChargebackCase.decidedById`, `kybReviewedById` y otras) no figuran en la [tabla de plazos](legal/tabla-de-plazos.md) ni las desvincula `retention-unlink.ts`, que solo trata la auditoría, los relevos, `ResizePoll.createdById` y las aportaciones. Inventariarlas, darles plazo (el de la auditoría, 6 años desde el cierre del ejercicio) y desvincularlas en la misma tarea, o quitar las que no se leen (`gatewayCoveredById`, cuyo autor ya queda en la auditoría). También: `gatewayCoveredAt`/`gatewayCoveredById` solo se pueden reescribir sin cambiar la marca con acceso directo a la base (la aplicación los escribe siempre con ella); valorar congelarlos en el trigger tras pedir la liquidación (observaciones de la auditoría antifraude de la pasada final del 5.20a2; hueco general anterior a ese sprint) | 🟢 | Claude | Sprint 5.11 (endurecimiento) |
| **N46** | El filtro de datos personales de las notas y explicaciones de la consola (`explanationIsUnsafe` en `chargeback-review-rules.ts`, con `noteHasPersonalData` y `hasLinkOrAddress`) deja pasar dos variantes escritas a propósito: un teléfono con dígitos de ancho completo («６１２３４５６７８») y un dominio con espacios («www . example . com»). Lo escribe un Super-Admin verificado y el filtro está para evitar descuidos, no ofuscaciones deliberadas. Normalizar con `normalize('NFKC')` en `normalizeExplanation` y `reviewNote` antes de comprobar y rechazar «www» seguido de espacios y punto, con sus pruebas (observación de la auditoría antifraude de la pasada final del 5.20a2; el validador es de los Sprints 5.16b y 5.19b) | 🟢 | Claude | Sprint 5.20c (que reutiliza esta explicación) |
| **N47** | La prueba de integración «QA-TKT10 · cancelar el evento devuelve el 100 % · con ventas» (`tests/integration/event-schedule.spec.ts`) falló una vez en la integración completa de la decimonovena pasada final del 5.20a2 y pasó en las demás (tres veces sola y la integración completa repetida, 1.404/1.404); el detalle del error no quedó guardado. Su ayudante `runMassRefund` recorre las devoluciones pendientes de toda la base compartida y se rinde en silencio si un lote no procesa nada o si falla a partir del segundo, así que depende de lo que dejen pendiente las pruebas que corren antes. Endurecerla (guardar el error, limitar la devolución a la iniciativa de la prueba o esperar a que no quede nada suyo pendiente) y comprobar que la tarea `MASS_REFUND` no deja atrás devoluciones de una iniciativa cuando hay muchas antiguas en espera, junto con la conciliación de las devoluciones pendientes (N39) | 🟢 | Claude | ✅ Sprint 5.20a3 (hecho, 2026-12-03): la ayudante espera a que no quede nada de su iniciativa y no se calla los fallos; `MASS_REFUND` aparta antes de leer las devoluciones que esperan su reintento, así que no dejan atrás a las de otras campañas |
| **N48** | Un aviso de PAYCOMET de devolución o de contracargo que no se podrá asentar nunca (por ejemplo, el reembolso de un pedido desconocido o una devolución parcial hecha desde el panel de PAYCOMET sobre un cobro sin devolución aprobada, que se revisa a mano) abre cada día la alerta crítica `PAYMENT_NOTICE_STUCK` (Sprint 5.20a3), y la consola no tiene una herramienta para darlo por revisado: cerrar la alerta a mano no basta, porque la conciliación siguiente la vuelve a abrir. Añadir en la consola, con el segundo factor y una explicación auditada, «revisado a mano» para un aviso concreto, que lo deje fuera de la conciliación (observación de la auditoría financiera de la primera pasada final del 5.20a3) | 🟢 | Claude | Sprint 5.20c3 (con las demás herramientas de la consola sobre lo que la entidad o PAYCOMET dejan pendiente; el 5.20c se partió el 2026-12-04) |
| **N49** | Los borrados «6 años desde el cierre del ejercicio» cortan el 1 de enero a las 00:00 en hora UTC (`fiscalCutoff` en `src/core/privacy/retention-policy.ts`), pero el ejercicio de una factura, como el de un donativo, es el de la hora de España (`invoiceYearOf`). Lo que ocurre entre las 00:00 y la 01:00 del 1 de enero, hora de España, se contaría en el ejercicio anterior y perdería sus datos personales un año antes de su plazo (en las facturas, desde el Sprint 5.20b; antes, en la auditoría, las votaciones y la facturación de los comercios). Cortar a las 00:00 de Madrid en la función común, con su prueba (observación de la auditoría de seguridad de la segunda pasada final del 5.20b) | 🟢 | Claude | Sprint 5.22 (con el ejercicio de los donativos y el Modelo 182) |
| **N50** | La cadena de facturas de KORUM es una sola, con un bloqueo de PostgreSQL para toda la plataforma (`lockInvoiceChain`), y se toma dentro de la misma transacción que cada cobro, devolución o contracargo con gestión (entradas, vales y Mi Hucha), también en los lotes de `MASS_REFUND`: esas operaciones van de una en una en toda la plataforma mientras dura su transacción. No mueve mal ningún dinero; puede frenar un acto grande con muchas compras a la vez. Medirlo con la prueba de carga y, si frena, acortar lo que se hace con el bloqueo tomado o emitir la simplificada justo después del asiento (observación de la auditoría financiera de la tercera pasada final del 5.20b) | 🟢 | Claude | Sprint 6.1d (rendimiento medido en la preproducción) |
| **N51** | Las facturas de demostración de la semilla (p. ej. `DEMO-2025-0014`) no llevan los datos del emisor ni el domicilio de la entidad, que se guardan en cada factura desde el Sprint 5.20b: su PDF sale con el emisor vacío. Solo afecta a la demostración (una factura real sin emisor queda pendiente, `INVOICE_PENDING`); se completa en la semilla con los datos de KORUM que se fijen para Veri\*factu (observación del recorrido en navegador de la tercera pasada final del 5.20b) | 🟢 | Claude | Sprint 5.23 (Veri\*factu) |
| **N52** | El cargo a la entidad por las devoluciones que provocó (Sprint 5.20b2) cuenta también una devolución ya aprobada y aún sin confirmar por PAYCOMET, con el coste de devolver de ese día. Si después PAYCOMET no la hace y el cobro acaba en un contracargo, el cargo ya nacido no se corrige: la entidad habrá pagado la gestión, la pasarela y el coste de devolver de una devolución que no se hizo (el contracargo lleva su propio caso). Es raro (la liquidación espera a que se cierren los plazos de devolución) y hoy el coste de devolver es 0 €. Corregirlo con un contra-asiento del cargo, su rectificativa y el ajuste de lo descontado o de la deuda, desde la consola o al cerrar el caso del contracargo (observación de la auditoría financiera de la primera pasada final del 5.20b2) | 🟢 | Claude | Sprint 5.20c2 (con el pago de las deudas desde el panel; el 5.20c se partió el 2026-12-04) |
| **N53** | Pruebas E2E inestables en móvil bajo carga: `mi-cuenta.spec.ts` (llave de acceso y cambio de email), `panel-entity-exit-suspension.spec.ts` (suspensión), `panel-sponsors-renewal.spec.ts` (renovación) y `panel-support-cover.spec.ts` (soporte del centro). Fallaron en la E2E completa de la primera pasada final del 5.20b2, con las unitarias corriendo a la vez. Pasaron 3 veces solas y en la E2E completa siguiente. Siempre falla la misma espera: `emailTo` (`tests/e2e/auth-support.ts`) consulta la fecha de **todas** las vistas previas de `.email-preview/` en cada intento (un `stat` por archivo). Había 22.568, porque la preparación solo borra las de más de un día, y con carga eso pasa de sus 20 s. Poner la hora al principio del nombre de cada vista previa (hoy es un identificador al azar) para elegir las recientes sin un `stat` de cada una, y borrar al empezar la E2E las de ejecuciones anteriores | 🟢 | Claude | Pasada de pulido tras el 5.21 (Regla 04 §5.7) |
| **N54** | El Super-Admin baja o anula una deuda de la entidad, por una negociación o un error (decisión 189, petición del promotor del 2026-12-04): un asiento nuevo da de baja lo perdonado y, si la deuda llevaba factura, su rectificativa; con segundo factor, motivo, explicación, auditoría y aviso a quienes firman; nada se edita | ✅ | Claude | Hecho en el Sprint 5.20c (2026-12-04; decisiones 189 y 193): solo a la baja, con asiento nuevo, rectificativa si la deuda llevaba factura y la impagada que se deja de reclamar como pérdida de KORUM sin tocar la factura |
| **N55** | La entidad paga lo que debe desde su panel (decisión 188, petición del promotor del 2026-12-04): antes de pagar se dice qué se paga, si lleva IVA y si con ese pago queda saldada; el pago confirmado baja la deuda solo, con su asiento, sin cuadrarlo a mano | 🟠 | Claude | Sprint 5.20c2 (preguntas de detalle al abrir el 5.20c) |
| **N56** | Coste por devolución de PAYCOMET propio de cada entidad en la ficha 360º, avisado como una tarifa (decisión 187: el promotor eligió la opción B de la pregunta abierta del 5.20b2) | 🟢 | Claude | Sprint 5.20c2 |
| **N57** | Lo que queda de las deudas de la entidad tras el 5.20c (decisiones 190 y 191): descontarlas también de la liquidación del Fondo de actividades; que pagar todo lo vencido levante sola una suspensión por esa deuda (`OVERDUE_DEBT`); y los umbrales propios de cada entidad (plazo, importe pequeño y porcentajes) en su ficha 360º | 🟠 | Claude | Sprint 5.20c2 (con el pago desde el panel, N55) |
| **N58** | Pagar a KORUM desde el panel algo que no es una deuda (decisión 198): una aportación voluntaria a KORUM y otros pagos que el Super-Admin pida a una entidad con su concepto e importe, con su IVA y su factura | 🟢 | Claude | Sprint 5.20c4 (preguntas de IVA y factura al abrirlo) |
| **N59** | Prueba de integración inestable: `console-rules.spec.ts`, «una factura que el reintento no puede emitir… se cierra con nota» (Sprint 5.20b). Falló una vez en la integración completa de la primera pasada final del 5.20c (`expected undefined to match object { kind: 'PENDING', … }`: no encontró su alerta en la lista). Pasó 3 veces sola y en las dos integraciones completas siguientes. Lo más probable: la lista de alertas que lee tiene un tope y, con la base compartida, las alertas de otros archivos dejan fuera la suya (como en la portada de la consola, 5.17). Darle una fecha propia posterior o buscarla por su `dedupeKey` | 🟢 | Claude | Pasada de pulido tras el 5.21 (Regla 04 §5.7) |
| **N60** | Tres detalles de las pantallas de deudas que vio `ux-school-director-reviewer` en la Puerta 4 del 5.20c, como observaciones (ninguno impide usarlas ni dice nada falso de dinero): (1) el formulario de ajuste de la consola (`debt-adjust-form.tsx`) anuncia sus errores, pero no lleva el foco al primer campo con error, como sí hace el del motor de reglas; (2) en el Estudio, el motivo «La veis en Liquidaciones» de una deuda vencida es texto y podría ser un enlace a `/liquidaciones#deudas`; (3) el error `DATE_NOT_LATER` dice «posterior al plazo actual y a hoy», pero el servidor admite hoy como plazo nuevo (hasta las 23:59): decir «a partir de hoy». Se tocan esas mismas pantallas en el 5.20c2 | 🟢 | Claude | Sprint 5.20c2 |
| **N61** | Pregunta para el promotor, vista al construir el 5.20c: el descuento de las deudas vale en toda liquidación de la entidad, también en la de una campaña al 0 % (decisión 191). Con una deuda en cobro entero, o grande frente a lo que recibe, esa liquidación puede irse entera o casi a la deuda y la campaña se cierra sin entregar nada a su destino declarado (la excursión, la causa solidaria). Hoy es lo decidido; plantear al abrir el 5.20c3, junto a N33, si las campañas al 0 % quedan fuera del descuento o con un tope propio | 🟡 | Promotor + Claude | Sprint 5.20c3 |
| **N62** | Decisión 199 del promotor (2026-12-04, al cerrar el 5.20c): el día del cobro entero de cada deuda se fija al nacer, como su plazo (`originalDueAt`). Hoy `fullCollectionAt` lo calcula con el valor vigente de «Días hasta el cobro entero», así que cambiarlo en el motor de reglas mueve también el de las deudas que ya existen (la ayuda de la consola lo dice). Guardarlo al nacer (columna con su migración y su guarda), que ampliar el plazo lo siga moviendo los mismos días y quitar esa frase de la ayuda | 🟡 | Claude | Sprint 5.20c2 |
| **N63** | Observación del `/code-review` del cierre del 5.20c sobre la fila del BI (LEVE): **rebajar** una deuda deshace el ingreso de su cargo, así que en la fila de la venta queda como pasarela no recuperada y el 🚨 ofrece «Ajustar precios» (comprobado con una venta cancelada cuyo cargo se rebaja entero: la fila pasa de +0,45 € a −0,45 €, con 🚨 y «Ajustar precios»); **dejar de reclamarla** va a lo ya gastado y no lo ofrece. Las dos son decisiones del Super-Admin, no un precio mal puesto. Propuesta: contar lo rebajado de cada iniciativa (asientos `ENTITY_DEBT_ADJUSTMENT`) como decisión y dejarlo fuera de la prueba de «Ajustar precios», como lo ya gastado; decidirlo con el promotor al abrirlo | 🟢 | Promotor + Claude | Sprint 5.20c2 |
| **N64** | Observación (anterior al sprint) del mismo `/code-review`: el BI de la consola deja fuera las entidades archivadas (`archivedAt`, al cerrarse), así que lo real de una entidad cerrada desaparece del neto, también lo que KORUM le dejó de reclamar (`ORG_DEBT_WRITE_OFFS`), que es justo el caso de una baja con deuda. Contar lo real de todas las entidades (o un apartado «Entidades cerradas») y dejar fuera a las archivadas solo de la proyección y de los filtros. **También** (observación del auditor que aprobó la corrección al cerrar): una venta cancelada sin cargo que deja coste de pasarela o de devolver en el libro (la que cancela KORUM por una suspensión, cuyas devoluciones no paga la entidad) no tiene fila, así que ese coste baja el neto de la entidad sin salir en ninguna; meter las canceladas con algún apunte en las cuentas del BI y no solo las que tienen cargo | 🟡 | Claude | Sprint 5.20c3 (con N35) |
| **N65** | Dos observaciones (anteriores al sprint) del mismo `/code-review` sobre `bi-facts.ts`: (1) cada carga del BI, también la de cada pop-up, lee todos los apuntes de las cuentas de ingreso de la plataforma (`loadLedgerPerInitiative`), incluidos los de entidades archivadas e iniciativas que luego se descartan: agregarlos en la base (por iniciativa y cuenta) solo para las iniciativas visibles; (2) sus lecturas en paralelo no ven la misma foto, y un ajuste de deuda entre dos de ellas puede dejar las filas y lo real sin cuadrar hasta recargar: leerlas en una transacción de solo lectura o sacar los totales de la entidad de los mismos apuntes | 🟢 | Claude | Pasada de pulido tras el 5.21 (Regla 04 §5.7) |

### 3.3 Los 27 puntos legales abiertos, por destino

| Destino | Puntos |
| :--- | :--- |
| Sprint 5.10a (hecho) | `L-057` (resuelto), `L-020` (la primera capa del alta y del acceso; lo demás, en el 5.15, también hecho) |
| Sprint 5.10b (hecho) | `L-010`, `L-011`, `L-015`, `L-053`, `L-064` |
| Sprint 5.10c (hecho) | `L-004`, `L-005`, `L-007`, `L-018`, `L-042`, `L-045`, `L-049`, `L-054`, `L-059` (todos resueltos) |
| Sprint 5.15 (hecho) | `L-016`, `L-020` (aceptación en el pago; los dos resueltos) |
| Sprint 5.16b (hecho) | `L-040`, `L-081`, `L-082`, `L-088` (todos resueltos) |
| Sprint 5.16c (hecho) | `L-037`, `L-038`, `L-039`, `L-078`, `L-079`, `L-087`, `L-089`, `L-090` (todos resueltos) |
| Sprint 5.17 (hecho) | `L-112`, `L-113` (los dos resueltos) |
| Sprint 5.18 | `L-056`, `L-096` (resueltos) |
| Sprint 5.21 | `L-022` |
| Sprint 5.22 | `L-028`, `L-030`, `L-032` |
| Sprint 5.23 | `L-026` (Veri\*factu), `L-141` |
| Sprint 5.24a | `L-008`, `L-035`, `L-097`, `L-102`, `L-115`, `L-121` |
| Paycomet (P2a) | `L-041`, `L-071`, `L-061` (se comprueba en el 6.1b) |

**Cinco cambios pequeños quedan sin objeto** y se cierran: `L-072`, `L-095`, `L-129` y `L-132` (rifas retiradas) y `L-100` (pago al proveedor aplazado). **Retoques de puntos R ya asignados:** `L-051` y `L-055` (5.10c, hechos), `L-067` (5.10b, hecho); `L-105` queda sin objeto mientras el pago al proveedor siga aplazado.

### 3.4 Lo que antes estaba «heredado» en la ficha del 6.1

| Qué | Dónde se resuelve ahora |
| :--- | :--- |
| Identificador por petición y cadena de huellas de la auditoría | Sprint 5.11a |
| Secretos de ejemplo; cifrado del `token` y el `otp` de la cola de emails | Sprint 5.11a |
| Subida directa con URL firmada; topes en el borde; IP de confianza (preparación) | Sprint 5.11b; su comprobación con infraestructura real, en el 6.1a |
| Doble reembolso (`clearRefundClaimInTx`) y conciliación de devoluciones y repartos | Sprint 5.11b; contra Paycomet real, en el 6.1b |
| `pg@9` y concurrencia con PostgreSQL real | Sprint 5.11b |
| Alta de una liquidación firmada ya aprobada por fuera de la aplicación, y orden de bloqueos entre el cierre de una campaña y la aprobación del Fondo (auditorías del 5.19a2) | Sprint 5.11b |
| Modelo 182: campañas sin resolver, diseño vigente, complementaria | Sprint 5.22 |
| Veri\*factu: proveedor, adaptador, NIF del destinatario, QR y remisión | Sprint 5.23; su entorno de pruebas, en el 6.1b |
| Tabla de plazos y cómo se ha construido la purga | **Escrita en la SESIÓN T1** ([docs/legal/tabla-de-plazos.md](legal/tabla-de-plazos.md), 2026-11-18); validada por el promotor (decisión 61). Lo que le falta al código, repartido por sprint en su §6 |
| Textos legales publicados en los tres idiomas | Sprint 5.10a (hecho: páginas, archivo y aceptación), SESIÓN I1 (traducción) y Sprint 6.1 (publicarlos en producción) |
| Entornos, copias, rol `korum_app`, cron, cubos, Sentry, cookie por HTTPS, rotación de claves | Sprint 6.1a |
| Entorno de pruebas de Paycomet, página de pago, Bizum, `AuthCode`, borrado de tarjetas, email real, SPF, DKIM y DMARC | Sprint 6.1b |
| Tiempos de la tarea diaria de liquidaciones (minuto y medio para reanudar envíos y tres minutos para las entregas automáticas, DECISIONES §2.53): calibrarlos con lo que tarde de verdad cada reparto en PAYCOMET, para que una campaña con cientos de aportaciones termine de enviarse dentro de su plazo (auditoría financiera del 5.19a2) | Sprint 6.1b |
| Search Console, Bing, IndexNow, tarjetas, cámara y audio en móviles reales, manual de operación y simulacro | Sprint 6.1c |

**Mejoras posteriores, fuera del alcance hasta el piloto** (no son deuda: no se construyen salvo decisión expresa): el pago directo al proveedor (`PROVIDER`, con `L-100`, `L-104` y `L-105`), si Paycomet lo ofrece con verificación del titular; un adaptador SMTP además de Brevo; fotografías reales de ambiente (la SESIÓN D1 decidió que bastan las ilustraciones; se vuelve a mirar al cerrar el piloto).

---

## 4. Detalle de cada punto

### P1 · Proveedor de pagos definitivo · 🔴 · decidir S / cambiar L · Promotor
- **Decidir entre Paycomet y otro** (p. ej. Mangopay). Cambiar de proveedor no es meter credenciales: hay que escribir un adaptador de `PaymentProvider` (≈ un sprint medio con pruebas y revisión legal) y revisar lo ligado a Paycomet: ventana de 90 días, duración máxima de campaña (60), devoluciones, reparto por cobro (*split*), `REGULATED_WALLET`, notificaciones y conciliación.
- **Por qué va primero:** P2a, P3 y buena parte del 6.1 dependen de esta decisión. Si se queda Paycomet, P1 se cierra en una conversación; si se cambia, hay que hacerlo antes de gastar tiempo en las preguntas a Paycomet.
- **Origen:** plan P1; CUMPLIMIENTO §2 y §3.
- **Destino:** decisión del promotor, antes de enviar las preguntas a Paycomet (P2a).

### P2 · Gestiones externas · 🔴 · Promotor + Externo
Estado tras la revisión del promotor (2026-11-17 y 2026-11-18). El borrador final, con su visto bueno, está en [CONSULTAS_ABOGADO_ASESORIA_PAYCOMET.md](CONSULTAS_ABOGADO_ASESORIA_PAYCOMET.md).

- **P2a · Paycomet.** **21 preguntas** (parte 3 de CONSULTAS): 12 bloquean los primeros cobros reales y 9 no. El promotor las envía **justo antes del 6.1**, junto con la petición de credenciales de pruebas y el contrato. Lo que se supone mientras tanto: retención hasta 90 días y reparto solo si se llega a la meta; un reparto por cobro; reparto desde otra campaña de la misma entidad; devoluciones hasta 81 días tras el cobro (de aquí dependen los 14 días de espera); devoluciones parciales; alta y verificación de las entidades; contracargos y sus pruebas; y la venta de vales. Las siete de la aportación mensual siguen en la lista, pero no bloquean los primeros cobros porque Mi Hucha sale apagada. **Ya no se pregunta:** el pago al IBAN de un tercero (aplazado), los monederos con saldo (descartados), la redacción y el logotipo (se le menciona solo por su nombre) ni cómo financiar el Auto-Impulso (se compensa en el reparto).
- **P2b · Veri\*factu.** **8 preguntas** a los candidatos a proveedor (parte 4 de CONSULTAS). El promotor pide ya los precios; al abrir el Sprint 5.23 se comparan las dos vías (un proveedor, con coste por factura, o el envío directo a la Agencia Tributaria con el certificado digital de KORUM) y elige. Se cuenta con la obligación desde la primera factura real (antes del 1-1-2027 para sociedades).
- **P2c · Abogado: cerrado.** Todas sus preguntas quedan decididas por el promotor. Guarda **una** para consultarla más adelante sin que bloquee nada: el riesgo que le queda a KORUM con la firma única (N20).
- **P2d · Asesoría fiscal: cerrado.** Todas sus preguntas quedan decididas por el promotor. Guarda **tres** que no bloquean (N20): la aportación voluntaria sin IVA, el año del donativo «todo o nada» y si el Auto-Impulso es gasto deducible.
- **Prerrevisión y decisiones:** [PRERREVISION_LEGAL_Y_FISCAL.md](PRERREVISION_LEGAL_Y_FISCAL.md) (dictamen de los 144 puntos y, en su §3.1, cada decisión del promotor).

### P14 · Dominio, datos de la empresa y cuentas de servicio · 🔴 · S · Promotor *(tema nuevo)*
Junta cosas que hoy están repartidas en ocho sitios y que el 6.1 necesita todas a la vez:
- **Dominio definitivo** (fija `NEXT_PUBLIC_APP_URL`, que hoy vale `localhost`: de ahí salen las canónicas, `hreflang`, sitemap, `llms.txt` y las tarjetas sociales).
- **Datos de la empresa** en `/admin/ajustes`: **NIF y razón social emisores** (sin el NIF un patrocinio con fee no se asienta), correo de soporte y de privacidad (el buzón de la declaración de accesibilidad), clave `seo.indexNowKey`.
- **Cuentas:** Vercel **Pro** (el gratuito prohíbe uso comercial: obligatorio antes del primer cobro), Supabase UE, Brevo u otro email, Sentry UE, analítica, protección en el borde.
- **Correo del dominio:** SPF, DKIM, DMARC y prueba de entrega a Gmail, Outlook e iCloud.
- **Origen:** DECISIONES §8, ficha 6.1, bitácora 2.4, 2.6, 5.4, 5.5b.
- **Destino:** gestión del promotor, antes del Sprint 6.1a.

### P3 · Presupuesto de producción · 🟠 · S · Promotor
Validar con precios reales y decidir el plan de cada servicio. Estimación de partida: **100–250 €/mes** de infraestructura y **5.000–20.000 €** puntuales (abogado, asesoría, prueba de penetración, revisión de nativo, seguros). Valorar planes gratuitos en el piloto y alternativas «todo en uno» (Firebase no sirve: base NoSQL, habría que reescribir el libro mayor). Incluir **seguros** (responsabilidad civil, ciber) y el coste de P6 y P7. Origen: plan P3.
- **Destino:** gestión del promotor, antes del Sprint 6.1a.

### P17 · Sprints 5.10a, 5.10b, 5.10c y 5.10d · Cumplimiento en el código · ✅ hecho (2026-11-27) · L · Claude
Todo lo que el código debe tener antes de que existan cobros reales y que hoy no está (verificado). Fichas en el [plan](PLAN_IMPLEMENTACION_ATOMICO.md).
1. **5.10a (hecho, 2026-11-21):** páginas públicas de los textos legales en es/ca/en con archivo de versiones (`L-057`); primera capa del alta y del acceso (las de los pagos, en el 5.15 y el 5.16b; buzón e invitación, 5.10c; soporte, 5.24a); aceptación registrada del contrato de encargo y de las condiciones en el alta, y de las condiciones de uso al crear una cuenta; aviso de 30 días a las entidades (al momento si es un cambio urgente de proveedor); antiindexación de todo lo que no sea producción.
   **Avisos de cambio que prometen los textos y no construye el 5.10a (prerrevisión legal del 5.10a):** el de un cambio importante de la política de privacidad (política §13: aviso en la plataforma y email a las cuentas), en el **Sprint 5.10b**, con una casilla «cambio importante» al publicarla; y el de las condiciones de la aportación mensual (30 días y cancelación sin coste, §10), en el **Sprint 5.15**, con las condiciones propias de Mi Hucha.
2. **5.10b (hecho, 2026-11-21):** trámite verificado para cambiar el email de una cuenta y autoría de las consultas (`senderUserId`); copia de «mis datos» con los rastros de seguridad y desvinculación a los 12 meses (N16); textos de la supresión; plazos que faltan; purgas pendientes (altas sin verificar en 7 días y auditoría; los ficheros públicos retirados se limpian en el 5.24a). También el aviso de un cambio importante de la política de privacidad y *Mi cuenta* en dos páginas (`R-52`). Decisiones 88 a 91.
3. **5.10c (hecho, 2026-11-21):** firma única también en el alta (decisión 95); KYB al publicar (ya lo exigía); documento de identidad de quien representa (decisión 92); invitación, relevo y consola (compromiso y revisión semestral, decisión 94); buzón de ideas (cookie, huella, firmas en revisión con motivo, decisión 93, y cruce por huella solo con consentimiento); retoques de los puntos R (`R-15`, el teléfono de la segunda firma; `R-41`, los textos del buzón); y la verificación de la deuda heredada (P23).
4. **5.10d (N22, añadida el 2026-11-18; hecho, 2026-11-27):** baja de la entidad desde el panel con una sola firma, 30 días para descargar sus datos, cierre del acceso y borrado o anonimización de lo que no tiene plazo legal; y suspensión por el Super-Admin: la entidad consulta su panel, pero no publica, cambia, firma ni mueve dinero hasta que el Super-Admin levanta la suspensión (decisiones 55 y 56).

Además, de la segunda entrega de la SESIÓN T1: el 5.10a envía el aviso automático de 30 días al publicar una versión nueva de las condiciones para entidades o del contrato de encargo, el 5.10b aplica los plazos nuevos de la [tabla única](legal/tabla-de-plazos.md) (descripción de las ideas y respuestas de la entidad, solicitudes de derechos, alertas y tareas, y lo que se desvincula de la cuenta a los 6 años: auditoría, relevos y aportaciones) y reúne todos los plazos en un archivo; y el 5.10c hace que las búsquedas de la consola que cruzan entidades anoten de qué entidad son.

### P18 · Sprints 5.11a y 5.11b · Endurecimiento previo al despliegue · 🔴 · L · Claude
Lo técnico que es mejor tener hecho antes de tocar infraestructura real.
1. `env.ts` rechaza los secretos de ejemplo publicados en `ci.yml` y `playwright.config.ts` antes de cualquier despliegue (también una demo). *5.11a.*
2. **Cifrar** el `token` y el `otp` de `OutboxMessage.payloadJson` (hoy en claro hasta enviarse; las copias de seguridad los conservan). *5.11a.*
3. **Identificador por petición** que enlace auditoría, Sentry y registros del servidor; **cadena de huellas** de la auditoría, comprobada en la conciliación diaria. *5.11a.*
4. **Subida directa con URL firmada** al almacén: el límite de 4,5 MB de Vercel afecta a las fotos de logros (8 MB), las facturas de proveedor (10 MB) y las fotos de más de 4 MB. *5.11b.*
5. **IP de confianza:** confirmar qué cabecera entrega la plataforma elegida; los límites de pago, la regla padre/madre y la ráfaga dependen de ella. *Preparación en el 5.11b; comprobación en el 6.1a.*
6. **Topes de peticiones en el borde** para `/api/entities`, `/api/og/initiative`, `/api/og/entity` y `/api/auth/get-session`. *Preparación en el 5.11b; activación en el 6.1a.*
7. **Reparto y conciliación:** revisar `clearRefundClaimInTx` con el desfase horario real (riesgo de doble reembolso si Paycomet no rechaza devolver de más); ampliar la conciliación a **devoluciones y repartos**. *5.11b.*
8. **Modelo 182 con campañas sin resolver:** resuelto por la decisión 28 (solo entran las campañas conseguidas). *Sprint 5.22.*
9. **`pg@9`:** pasar la integración con `pg@9` y usar `relationLoadStrategy: 'join'` en lecturas dentro de transacciones. *5.11b.*
10. **Validar con PostgreSQL real** la concurrencia de las funciones que solo se han revisado leyendo código (`reserveTickets`, `checkInPass`, `openGateSession`, `issueInvoice`, `signIdea`, `requestSignature`, `completeSignature` y el canje de vales; el sorteo se retiró en el 5.12a). *5.11b.*
    - **Añadido por las auditorías del Sprint 5.19a2 (2026-11-30), los dos anteriores a ese sprint y sin dinero en riesgo:** (a) las guardas de `EscrowPayout` y `ActivityFundPayout` no miran el **alta** de una liquidación *firmada* (sin la marca de entrega automática, que sí quedó cubierta): quien escribiera en la base por fuera de la aplicación podría crearla ya aprobada. Exigir que toda liquidación nazca esperando firmas obliga a rehacer las pruebas que crean liquidaciones antiguas a un proveedor ya aprobadas o enviadas. (b) Cerrar una campaña al terminar su envío bloquea la entidad y después la iniciativa; aprobar una liquidación del Fondo (firmada o automática) bloquea las iniciativas de sus cobros y después la entidad. Si coinciden sobre la misma campaña, PostgreSQL aborta una de las dos y la tarea diaria la reintenta: unificar el orden y probarlo con concurrencia real. *5.11b.*
11. **Excepción de `npm audit` para `picomatch`** (`GHSA-fc5q-39xc-vjpf`, sin versión corregida el 2026-11-18): está en `scripts/audit-exceptions.json` y caduca el 2026-12-18. Quien abra un sprint después de esa fecha comprueba si ya hay versión corregida: si la hay, sube la dependencia y borra la excepción; si no, la renueva un mes con su motivo. ✅ *Cerrado al cerrar el 5.16a (2026-11-28): `picomatch` ya tiene versión corregida en el árbol y la excepción se borró; la lista queda vacía.*

### P22 · Higiene de claves · 🟠 · S · Promotor *(tema nuevo, hacer hoy)*
La bitácora del Sprint 3.9 recoge que la línea de comandos de un proceso `mcp-remote` de **Stitch** muestra una **clave de API en claro**: conviene rotarla. No consta que se hiciera. Si ya no usas Stitch, retirarlo. Revisar de paso qué otras claves se han escrito en conversaciones (la bitácora cita una clave de la base local «dada en la sesión»: es de una base local, pero conviene cambiarla si el equipo sale de casa).
- **Destino:** gestión del promotor, hoy.

### P25 · SESIÓN D1 · Decisiones pequeñas que quedan · decidido (2026-11-18) · Promotor
Una sesión corta, con el formato «qué pasa hoy, ejemplo, opciones, recomendación». **Decididas las cinco el 2026-11-18** (lo decidido va al final de cada punto):
1. **Gestión de Mi Hucha frente al coste de la pasarela:** con los valores por defecto (0,25 € de gestión; pasarela 1 % + 0,09 €) el aviso ya es crítico desde unos 16–25 € al mes. Como Mi Hucha sale apagada, puede dejarse para cuando se encienda, con los precios reales de P1. **Decidido:** se deja para cuando se encienda (casilla en el 6.1b). Principio del promotor: **toda comisión de la plataforma se ajusta desde la consola del Super-Admin**; la gestión de Mi Hucha ya lo hace (fijo + %, «Motor de reglas globales»), igual que tramos, mantenimiento, gastos de gestión digital, gestión de comercios y pasarela; la tarifa de los vales se añade en el 5.14a.
2. **¿Puede el Super-Admin intervenir en la portería?** Hoy no entra ni crea PIN. **Decidido:** se queda así (ya aprobado en `L-125`), también en el puesto de canje de vales (5.14c). Nada que construir.
3. **Chat de soporte del centro:** hoy no puede contestar dos veces ni reabrir una consulta resuelta. **Decidido:** conversación corta mientras la consulta está abierta (unos 5 mensajes por lado) y reabrir durante 14 días, en la bandeja del centro y en la de KORUM. *Destino: Sprint 5.24a* (pasa de 4–6 h a 6–8 h).
4. **Fotografías de ambiente:** se sustituyeron por ilustraciones vectoriales. Decidir si bastan o si se usarán fotos reales de las entidades piloto (con permisos y sin menores identificables). **Decidido:** bastan las ilustraciones; se vuelve a mirar al cerrar el piloto (6.2).
5. **Revisión cruzada con otro modelo:** si se quiere, y en qué sprints. **Decidido:** solo Claude, con un auditor de otro modelo de Claude, más las revisiones externas (P6 y P7). La guía de IA deja de proponer Gemini como revisión cruzada (Sprint 5.24b, con P8).

**Ya decididas y fuera de esta lista:** el evento de taquilla que llega a su fecha sin agotar el aforo (decisión 30), el aviso por email al cambiar una tarifa global (decisión 34, sustituida por la 87) y el Auto-Impulso en taquilla (decisión 33).

### P15 · Entidades piloto y su acuerdo · 🟠 · M · Promotor
El 6.2 necesita **3 entidades reales con KYB real**. Incluye: elegir cuáles (un colegio, un club y una entidad cultural si se quiere probar las tres verticales), acuerdo de piloto (qué se promete, qué no, duración, soporte), contrato de encargo aceptado (sale de la SESIÓN T1), alta acompañada, **primera campaña de presupuesto y primera taquilla o venta de vales** (las rifas ya se retiraron), y qué se mide (depende del Sprint 5.26). Al cerrarlo se vuelve a mirar si se usan fotos reales de ambiente (SESIÓN D1: de momento bastan las ilustraciones).

### P12 · Revisión crítica de producto · 🟡 · M · Claude *(punto pedido por el promotor)*
Un repaso crítico de toda la aplicación **poniéndolo todo en cuestión** para proponer mejoras de negocio, control, automatismos, simplificación de UX, textos y diseño. Entrega: informe con una tabla común (pantalla o flujo, problema o idea, impacto en negocio, esfuerzo, riesgo, recomendación) y una propuesta de qué entra y en qué sprint. **Va antes de P13, P5 y P11** porque sus conclusiones los alimentan. Lo ejecutan, con contexto separado, `ux-school-director-reviewer` y `korum-community-target-psychologist`, y lo sintetizo yo; después tú decides qué entra.
- **Hipótesis iniciales a validar** (no son decisiones; salen de este barrido):
  1. **Medición:** hoy el embudo de aportación no se mide (ver P19). Sin eso no se puede mejorar la conversión.
  2. **Panel de la entidad con «siguiente mejor acción»:** firma pendiente, campaña que vence en 7 días sin llegar a la meta, agradecimiento pendiente, fotos Antes/Después sin subir.
  3. **Cuadro de control del promotor:** embudo de entidades (alta → KYB → primera campaña → primera meta → renovación), entidades inactivas 60 días, campañas con riesgo de fracaso y salud de precios ya existe.
  4. **Automatismos de crecimiento:** cartel QR y tarjetas de WhatsApp ya existen; faltan bucles de «lleva KORUM a otro colegio» y recordatorio de compartir en las últimas 72 h de una campaña.
  5. **Simplificar el alta:** valorar aplazar el KYB hasta la primera publicación y no pedir lo que luego no se guarda (el teléfono del cofirmante).
  6. **Memoria del curso:** informe anual automático de la entidad (lo conseguido, cifras, fotos) útil para su asamblea; retención.
  7. **Reducción de soporte:** autoservicio para los casos repetidos (reenviar enlace de voto ya existe; faltan cambio de email, recibos, entradas).
  8. **Coherencia de textos:** un solo glosario aplicado por pruebas (la vigilancia de catálogos ya existe).
  9. **Control financiero:** alertas de conciliación y ratios de contracargos y devoluciones en el cuadro de mandos.
- **Destino:** SESIÓN R1 (informe) y Sprint 5.25 (lo que el promotor elija).
- **SESIÓN R1 hecha (2026-11-21):** [INFORME_REVISION_CRITICA_R1.md](INFORME_REVISION_CRITICA_R1.md). 52 hallazgos (`R-01` a `R-52`) en una tabla común. De las nueve hipótesis: confirmadas la 1, 2, 4, 6 y 8; a medias la 3 y la 7; corregida la 5 (el KYB ya está aplazado; lo que sobra son campos del alta); cubierta casi entera la 9 (decisión 72).
- **Qué queda y dónde:**
  - **Decidido por el promotor el 2026-11-21** (informe §6): entran las cuatro entregas propuestas (5.25a a 5.25d); el email de las últimas 72 horas se envía como aviso del servicio (decisión 82); las ideas se firman dentro del panel con la aplicación de verificación y liberar dinero no cambia (5.25f); la ficha de un evento con entradas no lleva ninguna frase de devolución (decisión 83); las familias leen siempre «iniciativa» (5.25b); y **la entidad que recomienda a otra recibe una exención**, informada y controlada desde la consola (decisión 84, 5.25c y 5.25e). El Sprint 5.25 queda en seis entregas, entre 34 y 46 horas.
  - **Un texto que no es verdad (`R-03`):** la ficha y la tarjeta de un evento con entradas dicen «Devolución del 100 % si no se logra la meta». **Hecho en el Sprint 5.15:** se quita la frase (decisión 83) y también la de los 14 días de los vales en su ficha y su tarjeta (decisión 105). `R-32` y `R-33`, también hechos.
  - **Matices para sprints ya planificados**, anotados en cada ficha del plan («De la SESIÓN R1»): 5.10b (`R-52`), 5.10c (`R-15`, `R-41`), 5.15 (`R-03`, `R-32`, `R-33`), 5.16b (`R-42`), 5.17 (`R-27`), 5.18 (`R-43`), 5.20a (`R-36`, hecho), 5.20a3 (`R-35`, hecho), 5.24b (`R-48`), 5.26 (`R-28`, `R-34`, `R-36`), 5.27 (`R-46`), SESIÓN V1 (`R-47`), 5.29 (`R-45`) y 6.1a (`R-37`). `R-44` ya estaba en el 5.19.
  - **Para el piloto (6.2)**, a mirar con entidades reales antes de decidir: `R-20` a `R-23`, `R-29`, `R-49`, `R-50` y `R-51`. `R-39` (la palabra «hucha») se decide el día que se encienda Mi Hucha.

### P19 · Medición del negocio · 🟠 · M · Claude *(tema nuevo, verificado)*
EXPERIENCIA §9 define las métricas del piloto (conversión del checkout ≥ 35 %, tiempo mediano hasta pagar ≤ 15 s, activación de la aportación voluntaria, % de campañas logradas, tiempo de la doble firma…) y promete eventos de Plausible. **En el código no hay ni script ni eventos.** Alcance: conectar Plausible con consentimiento y sin datos personales, eventos del embudo, métricas de negocio desde la base de datos, y una pantalla en la consola. Necesita P14 (dominio) para configurarse del todo. Sin esto, el seguimiento diario del piloto (6.2) se haría a ciegas.
- **Destino:** Sprint 5.26.

### P13 · Gamificación · 🟡 · L · Claude + Promotor *(punto pedido por el promotor)*
Mejorar la experiencia de familias, comercios y entidades con mecánicas de juego **dentro de las reglas de la casa**: sin presión social, sin ranking de personas, sin señalar a quien no aporta, sin importes por curso, sin copiar instituciones (Regla 03 §0 y §6), con `prefers-reduced-motion` y accesible.
- **Lo que ya existe y se puede aprovechar:** medallas Bronce, Plata y Oro de la entidad (kit y beca), retos por curso en positivo, sellos de mérito, pegatinas, celebraciones al firmar y al conseguir un reto, galería Antes/Después, Matching 2x.
- **Direcciones a explorar (propuestas, a decidir tras P12):**
  - **Familias:** «Cuaderno» personal con sellos por cada campaña apoyada; capítulo por curso escolar; hitos de la comunidad (no de personas); sello de constancia en Mi Hucha por meses seguidos, solo visible para la propia persona; «Yo ayudé a…» para compartir con permiso explícito; álbum de logros conseguidos.
  - **Entidades:** lista de **primeros pasos** con progreso (alta → KYB → firmantes → primera idea → primera campaña → primera liquidación con Antes/Después); camino a la **siguiente medalla** con lo que falta; «sello de entidad al día» por liquidar a tiempo y subir fotos; memoria del curso (ver P12).
  - **Comercios:** distintivo visible por categoría, sin importes (ya es regla), con antigüedad y renovación celebrada.
- **Límites a vigilar:** nada que parezca un sorteo o un incentivo económico encubierto (las rifas se han retirado de la plataforma); nada que premie dar más dinero; cualquier ventaja con coste (como la beca de medalla) se decide contigo; privacidad por defecto.
- **Salida:** propuesta con 2–3 mecánicas, maqueta y métricas de éxito (P19) antes de construir; se construye en 1–2 sprints.
- **Destino:** Sprint 5.27.

### P5 · Rediseño visual profundo · 🟡 · XL · Mixto
Entre el 5.9 y el 6.1: tres propuestas en maqueta interactiva de 3 pantallas (portada de entidad, ficha con checkout, panel de la entidad); eliges o mezclas; se aplica primero por tokens (`globals.css`) y luego pantalla a pantalla. Si cambia la marca: actualizar `korum-brand-design-system` y la Regla 03 en `.agents/` y ejecutar `node scripts/sync-ai-context.mjs`; los E2E de estructura se rehacen. **Recomendación:** decidir **sí o no** después de P12 y P13, porque ambos pueden mover pantallas, y antes de P11 (tus microajustes de la landing se perderían si luego se rediseña). Aviso: la portada de la entidad está a 1,8 KB del tope de JavaScript.
- **Destino:** SESIÓN V1 (decidir sí o no) y, solo si es que sí, Sprint 5.28.

### P11 · Revisión de la landing por el promotor · 🟡 · S–M · Promotor + Claude *(punto pedido por el promotor)*
Tu revisión y ajuste de **textos y mensajes** de la landing y de **microcorrecciones de diseño y visualización**. Método: me pasas lotes («dónde → qué»); los textos van a `messages/{es,ca,en}.json`; los **textos oficiales de la Regla 03 §3 no se tocan sin tu aprobación expresa**; cada lote con capturas a 1440 y 430 px y las puertas por niveles. Puedo preparar una hoja con todos los textos de la landing extraídos de los catálogos para que los repases de una vez. **Va después de decidir P5.** Tras él, los textos nuevos entran en la revisión de nativo (P20).
- **Destino:** Sprint 5.29. Incluye el **mensaje de valor** que pide el promotor para la portada, la página de precios y las preguntas frecuentes: «entras gratis, te vas cuando quieres y solo pagas cuando obtienes resultados».

### P20 · Revisión de nativo ca/en · 🟠 · M · Promotor + Externo
**Casi todos los sprints la dejan pendiente.** Hoy los textos en catalán e inglés los escribió el mismo modelo. Se hace **una sola vez, al final**, cuando P11, P12, P13 y los textos legales estén congelados, para no pagarla dos veces. Incluye: espacios `home`, `nav`, `finder`, `calculator`, `cookies`, `marketing`, `auth`, `registration`, `panel`, `gate`, `admin`, `portal`, `email`, `audit` y los de pase, vales, categorías y expediente; «piggy bank»; «the school» frente a clubes y centros culturales; los nombres de curso de la plantilla (Regla 03 §5), que hoy salen sin traducir en el selector ca/en; y la traducción de los textos legales de la SESIÓN T1.
- **Anotado en el Sprint 5.18a (2026-11-29):** «Mi Hucha» se traduce como «Guardiola» en catalán y «Piggy Bank» en inglés en todo el catálogo (portal, emails y consola), mientras que en los ajustes de la consola se trata como nombre propio. Decidir en la revisión si se mantiene el nombre «Mi Hucha» en las tres lenguas o la traducción, y aplicarlo igual en todas partes.
- **Destino:** SESIÓN I1, una sola vez y con los textos congelados.

### P23 · Verificación de la deuda heredada · 🟡 · S · Claude *(tema nuevo)*
Algunas deudas de sprints antiguos se movieron de ficha en ficha y no sé si siguen vivas. Compruebo en código y las tacho o las llevo a su sitio: KYB exigido al publicar; purga de altas sin verificar; email de la entidad desde la ficha 360º; verificación de documentos KYB con `org.kybStatus`; liberar un CIF ocupado; aviso al caducar un relevo; listado de campañas al 0 % por candado semántico; avisos de reembolso rechazado y de factura atascada; `completedThisYear` (contador de demostración) y `medalGrantUsedInTitle` al cancelar una campaña; metas de la semilla; adaptador SMTP (hoy solo Brevo). Se hace en el Sprint 5.10c: cada punto se corrige allí o sale con su sprint.
- **Comprobado en el Sprint 5.10c (2026-11-21):**
  - **Ya hechos, se tachan:** KYB exigido al publicar (`publishInitiative` rechaza sin `kybStatus = VERIFIED`, en campañas, taquillas y vales); purga de altas sin verificar a los 7 días (5.10b); email directo a la entidad desde la ficha 360º (5.3; desde el 5.10c su texto se conserva 12 meses); aviso `org.kybStatus` al verificar o devolver los documentos; liberar el CIF al devolverlos; aviso al caducar un relevo (`EXPIRED`, también desde la tarea diaria); listado de campañas exentas por el candado semántico en el motor de reglas; alertas de reembolso atascado (`REFUND_STUCK`) y de factura atascada con su resolución en la consola; metas de la semilla cuadradas al céntimo (lo vigila el escáner de invariantes).
  - **Fuera de alcance hasta el piloto (ya anotado):** el adaptador SMTP (el registro lo deja como mejora posterior; hoy solo Brevo).
  - **Vivo y con sprint:** **las medallas no suben solas.** `completedThisYear`, `completedHistorical` y `medalRank` solo los pone la semilla y `medalGrantUsedInTitle` nunca se rellena: con entidades reales nadie sube de nivel ni recibe la beca del nivel nuevo, y «Cerradas (Año / Hist.)» se queda en 0. **Destino: Sprint 5.18a** (decisión del promotor, 2026-11-21), con las preguntas de cuándo cuenta una campaña, qué pasa si luego se devuelve y si la beca nueva vale a mitad de curso.
- **Destino:** Sprint 5.10c (hecho); las medallas, Sprint 5.18a (hecho el 2026-11-29: suben solas al liquidar una campaña con presupuesto, con la diferencia de beca, «beca usada en …», celebración y email).

### P8 · Imágenes y animaciones las hace Claude · 🟢 · S · Claude
Decidido el 2026-11-16. Falta ejecutar: actualizar la guía de IA §5, la Regla 04 §3.4, `CLAUDE.md`, la skill de marca y las fichas del plan que citan Gemini («Gemini Argon» para revisión de nativo, revisión cruzada y 6.1, «Gemini Flash» como alternativa de modelo; la revisión cruzada con Gemini la descartó el promotor en la SESIÓN D1; hay 53 menciones repartidas en `AGENTS.md`, la Regla 04, el plan y la guía), y ejecutar `node scripts/sync-ai-context.mjs`. Límite honesto: Claude no genera fotografías ni ilustraciones en mapa de bits (ver P25.5).
- **Destino:** Sprint 5.24b.

### 6.1 · Preproducción · 🔴 · L · Claude + Promotor · Sprints 6.1a, 6.1b y 6.1c
Ficha completa en el [plan](PLAN_IMPLEMENTACION_ATOMICO.md). Tras los sprints 5.10 a 5.24 queda lo que **solo se puede hacer con infraestructura real**:
- **6.1a · Infraestructura y datos:** entornos `preview` y `production` separados, función en Frankfurt, base en la UE, **copias diarias y recuperación a un punto en el tiempo probadas con una restauración real**, rol `korum_app` (con prueba de que no puede alterar el libro mayor), cron visibles en la consola, cubos `korum-public` y `korum-private` (comprobar que el privado lo es), DSN de Sentry en la UE sin datos personales, alertas, IP de confianza y topes en el borde, cookie `korum_device` por HTTPS y ensayo de la **rotación de `ENCRYPTION_KEY`** (rotar `QR_HMAC_SECRET` invalida todos los pases).
- **6.1b · Pagos y correo reales:** entorno de pruebas de Paycomet (pago, reparto, reembolso y contracargo; página de pago `/v1/form`, idioma `ca`, Bizum sin salir de `*.paycomet.com`; `PSP_RECONCILIATION` contra la API real; `AuthCode` de cada cobro; lo que tarda cada reparto, para calibrar los tiempos de la tarea diaria de liquidaciones (`PAYOUT_RESUME_TIME_BUDGET_MS`, `AUTO_DELIVERY_TIME_BUDGET_MS`); venta de vales; tarjeta guardada de Mi Hucha si se va a encender); Brevo con una cuenta real; SPF, DKIM y DMARC; entorno de pruebas de Veri\*factu; `/api/cron/*` solo con `CRON_SECRET`.
- **6.1c · Descubribilidad, dispositivos y operación:** Search Console y Bing con el sitemap, resultados enriquecidos, IndexNow con el dominio definitivo y tarjetas en WhatsApp, Facebook y LinkedIn; cámara y audio de la portería y del puesto de vales en iPhone y Android reales; **simulacro de restauración** y **`docs/MANUAL_OPERACION.md`** (pago fallido, contracargo, caída, solicitud RGPD).
- **Las 11 casillas** de [DECISIONES_TECNICAS §8](DECISIONES_TECNICAS.md) se marcan aquí. **Gate:** `QA-OPS03`.
- **Antes de abrirlo:** P1, P2a, P3 y P14 hechos por el promotor.

### P21 · Accesibilidad real · 🟠 · M · Promotor
VoiceOver (iPhone) y TalkBack (Android) en el pago y en la portería, y recorrido entero con teclado (`QA-X02`). Aplazada el 2026-11-14. **Bloquea el piloto (6.2).** Al hacerla, actualizar `/accesibilidad`, que hoy dice «parcialmente conforme». También por comprobar a mano: el foco del alta de 2FA y de la invitación (solo cubierto con pruebas de componente).
- **Destino:** prueba del promotor tras el Sprint 6.1c; lo que encuentre se corrige en el 6.1e.

### P4 · Rendimiento y escalabilidad de datos · 🟡 · M · Claude
Decidido: **medir primero en la preproducción** (LCP, INP, JavaScript inicial, consultas lentas; el servidor de desarrollo no sirve) y optimizar solo lo que salga mal. Incluye la deuda de volumen anotada en los sprints: `loadLedgerPerInitiative` a `GROUP BY` antes de ~50.000 apuntes; `loadBiSnapshot` por una sola fila para el pop-up; propagación de ajustes a las entidades por lotes; cursor en el cierre de donaciones; la pulsación de «Filtrar» con picos de ~230 ms.
- **Destino:** Sprint 6.1d.

### P6 · Revisión crítica externa · 🟠 · M · Externo
Sobre la preproducción y antes del 6.2: dossier con URL, cuentas de prueba y guion por rol; perfiles (UX, producto o negocio, técnico, 5–8 personas reales); tabla común (pantalla, problema, gravedad, propuesta); yo priorizo por impacto y esfuerzo y tú eliges qué entra. **Distinta de P12:** P12 es mía y anterior, P6 es de ojos ajenos.
- **Destino:** tras el Sprint 6.1c; lo que el promotor elija se corrige en el 6.1e.

### P7 · Prueba de intrusión y de carga · 🔴 · M · Externo
Empresa independiente sobre la preproducción (la interna del 5.6 no la sustituye) y prueba de carga con un acto grande (toda la comunidad en la misma wifi). Presupuesto en P3.
- **Destino:** tras el Sprint 6.1c; todo hallazgo de seguridad se corrige en el 6.1e.

### 6.2 · Piloto · L · Mixto
Alta acompañada de las 3 entidades, primera campaña y primera taquilla o venta de vales, seguimiento diario de métricas (Sprint 5.26), registro de incidencias y lista priorizada de mejoras. **Gate:** conciliación diaria sin diferencias durante todo el piloto. Depende de: contrato de Paycomet en producción, KYB real, textos legales publicados, Veri\*factu en marcha, P21 hecha, P15 y los Sprints 6.1d y 6.1e cerrados. **Con su cierre el proyecto se da por terminado.**

### P24 · Monedero con saldo de Mi Hucha · descartado (2026-11-18)
El promotor confirma que **KORUM no guardará saldo**: el modo `REGULATED_WALLET` no se construye ([CUMPLIMIENTO §8](CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md), decisión 38). Queda una tarea de limpieza con sprint: retirar el modo del esquema, del código, de los ajustes de la consola y de los textos, y con él el aviso oficial de retirada de saldo de la Regla 03 §3. **Destino: Sprint 5.24b.** Mi Hucha queda con dos modos: `DISABLED` (al lanzar) y `PLEDGE`.

### P26 · Deuda menor y cosmética · 🟢 · M · Claude · Sprint 5.24b
Se barre en una sola entrega. Ya no incluye los puntos de rifas, que se retiraron con el Sprint 5.12.
- **Experiencia:** el anillo de foco de las casillas roza el emoji 🛡️ del bloque de aportación voluntaria; aviso de consola «preloaded CSS not used» (del framework); total anunciado a cada pulsación al teclear otro importe (3.4) y resumen de Mi Hucha anunciado a cada pulsación (3.8); la barra de la celebración arranca su valor accesible en el avance anterior; los errores fiscales de Mi Hucha no mueven el foco; el simulador de Mi Hucha no desglosa donación y gestión; el chat solo se refresca al recargar; el bloque de cookie y huella antes de las ideas es demasiado largo; alineación de la navegación con las tarjetas a 1440 px; encabezados de la cabecera de gestión, «tú»/«vosotros», etiqueta genérica de la cofirma y contador en «Aprobaciones» (4.2a).
- **Mi cuenta:** tras suprimir la cuenta siguen visibles llaves e idioma hasta salir; «Dar de alta mi entidad» e «Iniciar sesión» aparecen con sesión iniciada en el cuerpo de la portada; quitar una llave de acceso no pide reautenticación; el historial de aportaciones no se filtra por ejercicio; reservar cupo antes de `requireVerifiedAccount` en la rectificación; los mensajes del alta revelan si un email ya tiene cuenta (limitado a 5 por red y hora); se pide el teléfono del cofirmante pero no se guarda.
- **Dinero y fichas:** la ficha dice «agotadas» con plazas retenidas y barra por debajo del 100 % (M1); un `INC` con gastos ≥ precio ofrece comprar y la reserva lo rechaza (M2); «íntegro para la entidad» no descuenta el mantenimiento (M3); caché de 24 h de la tarjeta social atrasa los días restantes (M4).
- **Tarifa de gestión de la taquilla:** guardar en la iniciativa los gastos de gestión con los que se publicó. **Hecho en el Sprint 5.18** (`Initiative.digitalFeeFixedCents` y `digitalFeeBps`).
- **Semilla y entorno:** `Initiative` de «Toldos y Sombras» con vocabulario interno; Cervantes con `contentLocale = ca` y textos en castellano; fechas de publicación que no siempre caen dentro del curso; `db:seed` conserva fechas y para renovarlas hace falta `db:reset`; las bases de demostración sembradas antes del 2026-11-15 dirán «NO COINCIDE» hasta rehacerlas.
- **Pruebas intermitentes conocidas** bajo carga (`auth-rbac`, `chat-faq-soporte`, `mi-cuenta`, `panel-studio-poster`, `console-settings`, `resize-vote`): se tratan como carga de la máquina; **no lanzar integración y E2E a la vez**.
- **Otros:** la 404 del portal es la genérica del sitio (3.3); al desactivar una entidad `publicIndexing` no se avisa a IndexNow.

### P9 · Acceso a la demo · hecho (revisar) · 🟢 · S
`npm run demo:access` (solo bases locales). Queda revisar con calma la experiencia de acceso y anotar en el README el bloqueo de `npm run db:dev` por un fichero antiguo en `AppData\Local\prisma-dev-nodejs\Data\durable-streams\korum\`.
- **Destino:** Sprint 5.24b.

### N1–N26 · Puntos nuevos de la revisión legal y fiscal del promotor

El resumen de cada decisión está en [CUMPLIMIENTO §8](CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) (decisiones 21 a 87); su detalle, en [PRERREVISION_LEGAL_Y_FISCAL.md](PRERREVISION_LEGAL_Y_FISCAL.md) §3.1 hasta la 47 y en [docs/legal/README.md](legal/README.md) §6 y §8 de la 48 a la 62. Las fichas, en el [plan](PLAN_IMPLEMENTACION_ATOMICO.md).

- **N1 · Sesión de escritura (SESIÓN T1).** Aviso legal; condiciones (familias, entidades, comercios, aportación mensual, entradas y vales); privacidad; cookies; primera capa de cada formulario; contrato de encargo; evaluación de impacto y tabla de plazos. Los valida el promotor. **Primera entrega (2026-11-18):** escritos y revisados los nueve textos públicos ([docs/legal/](legal/README.md)). **Segunda entrega (2026-11-18):** escritos y revisados el [contrato de encargo](legal/contrato-de-encargo.md), la [evaluación de impacto](legal/evaluacion-de-impacto.md), la [tabla única de plazos](legal/tabla-de-plazos.md) y el [registro de actividades de tratamiento](legal/registro-de-actividades.md); validados por el promotor el mismo día (README §8; decisiones 55 a 62 de CUMPLIMIENTO §8). Lo que piden al código tiene sprint: la baja de la entidad y su suspensión por el Super-Admin (N22, 5.10d), el aviso automático de 30 días (5.10a, hecho), los plazos nuevos (5.10b, 5.14c y 5.20b), los contratos y plazos de los proveedores y los procedimientos del manual (6.1a, 6.1b y 6.1c) y la opinión de las personas afectadas (6.2). El promotor contestó el mismo día las doce decisiones de la primera (README §6; decisiones 48 a 54 de CUMPLIMIENTO §8) y todo lo que traen de código tiene sprint: la casilla y la ventana de resumen de cada pago, con el aviso de quién vende (5.15 y 5.16b); los vales cancelados tras liquidar (5.14c); el contacto del comercio que dona y su plazo de 5 años (5.16b y 5.16c); la factura única con la pasarela (5.20); los patrocinios de los colegios con ánimo de lucro (5.22), y el contracargo de una campaña ya liquidada (N21, 5.19b). También asignados: la línea y la primera capa de la pantalla de acceso (5.10a, hecho) y el aviso por email a la persona representante cuando otra sube su documento de identidad (5.10c, con `L-042`).
- **N2 · Retirada de las rifas (5.12a y 5.12b).** 231 archivos las mencionan. Papeletas numeradas, sorteo, acta, números de reserva, ronda extra, aviso normativo, textos, semilla, pruebas y documentación. **5.12a hecho (2026-11-18):** esquema, migración, motor, datos, semilla, pruebas y las pantallas que dependían del esquema. **5.12b hecho (2026-11-19):** los textos de los catálogos, el parámetro `kind` de los textos, las pruebas que leían esos textos y la documentación; la prueba `QA-RET01` vigila ya catálogos, pruebas y documentación vigente. **Cerrado.**
- **N3 · Vales (5.14a, 5.14b y 5.14c), en exclusiva.** Pregunta para el promotor al abrir el 5.14a (sale de la revisión legal del 2026-11-18): el pago «sin producto» ¿es una compra o una donación?, y ¿se ofrece a los colegios con ánimo de lucro? **Respondida el 2026-11-19 (decisiones 64 y 65): aportación sin certificado, y no a los colegios con ánimo de lucro. El motor quedó hecho en el 5.14a; el Estudio, la ficha, la compra, el pase y sus emails, en el 5.14b (con las decisiones 66 y 67 del 2026-11-20: objetivo orientativo sin tope y validez por defecto hasta el inicio del curso siguiente); el puesto, la devolución de 14 días, el recordatorio, el cierre, la cancelación con la devolución de lo no gastado (decisión 69), el cambio de fechas y la liquidación, en el 5.14c (decisión 71). ✅ Cerrado el 2026-11-20.** Unidades de canje en un QR con saldo; puesto con lector y PIN; devolución de 14 días; caducidad; tarifa propia; liquidación por lo vendido.
- **N4 · Comercios en dos modos (5.16a, 5.16b y 5.16c). Hecho (2026-11-28).** *Plazos, factura de la entidad, renovación y bajas hechos en el 5.16c (2026-11-28): sin decisión en 14 días el comercio en publicidad queda admitido, con avisos a 7, 3 y 1 días y el plazo parado por una suspensión (decisiones 78 y 119); factura de la entidad en PDF con recordatorios y enviada al comercio (decisión 120); renovación con la categoría actual y los datos corregibles (decisión 121, `L-079`); segundo pago de una renovación retenido 14 días y recuperable con un botón (decisión 25, `L-089`); baja en cada email de renovación y «Publicidad» en la invitación (decisión 122, `L-078`, `L-087`); avisos de no admisión y del cartel (`L-037`, `L-038`); plazos del contacto y de la facturación (`L-039`); y lo que el 5.16b dejó para este sprint (el «pago recibido», las condiciones §7 con la decisión 117 y la frase de la baja de la decisión 118). Sin deuda nueva.* *Motor hecho en el 5.16a (2026-11-27): modos, declaración, IVA de la entidad al Fondo, dos gestiones, donación con certificado y Modelo 182, mismo comercio por NIF y ampliaciones (decisiones 109 a 112). Pantallas y pago hechos en el 5.16b (2026-11-28): casilla de las condiciones para comercios con su ventana en el pago y en la renovación, dirección y web del comercio, datos de la factura de la entidad, «qué recibes» y elegir campaña en la página de comercios, agradecimiento solo con el nombre, modo y declaración desde el panel y aviso de cada donación (decisiones 113 a 116; `L-040`, `L-081`, `L-082`, `L-088`); los dos textos del 5.16a (email y pestaña del certificado), corregidos. Queda el 5.16c, que además de su ficha incluye, del 5.16b: el email de «pago recibido» al comercio en publicidad (hoy no recibe nada hasta que la entidad decide), con la versión aceptada y el plazo de los 14 días; la versión nueva de las condiciones para comercios con «solo espera a una campaña nueva hasta 70 días desde tu pago» en su §7 (decisión 117); y volver a poner «en cada email tendrás un enlace para darte de baja» en la nota de la renovación cuando exista ese enlace (decisión 118).* Donación con solo el nombre; publicidad con IVA de la entidad; casilla de aceptación; moderación a 14 días (sin decisión, el comercio queda admitido: decisión 78); ampliaciones; renovación; factura de la entidad con recordatorios; mismo comercio reconocido por NIF y email; domicilio fiscal. KORUM no devuelve nada si la entidad retira el anuncio: lo resuelven fuera de la plataforma.
- **N5 · IVA incluido y facturas (5.20a y 5.20b).** Completa a entidades y comercios; simplificada en el recibo de las familias. Una sola factura a la entidad por todo lo retenido, pasarela incluida (decisión 50). **Hecho en el 5.20a** (2026-12-01, DECISIONES §2.56): cada ingreso con el IVA dentro se asienta con su base y su cuota; el BI, las alertas, la salud de precios y el bloqueo de publicar cuentan sin IVA; la cuota de la línea de la pasarela la asume KORUM (decisión 161). **Hecho en el 5.20b** (2026-12-03, DECISIONES §2.59): una factura completa a la entidad en cada liquidación, con una línea por importe retenido; la simplificada de cada compra con gestión, dentro del email del recibo y con enlace firmado al PDF; rectificativas por diferencias cuando el libro deshace algo; la factura de un comercio con contracargo se mantiene salvo que el Super-Admin marque que el banco indicó fraude; domicilio fiscal de la entidad; destinatario vaciado a los 6 años. La leyenda y el QR de Veri\*factu en el PDF llegan con el registro real (5.23).
- **N6 · Veri\*factu (5.23), sprint propio.**
- **N7 · Campañas (5.17). Hecho (2026-11-28).** Devolución automática a los 14 días con avisos a 7, 3 y 1; email a quien donó el día del vencimiento con la fecha exacta. *Construido en el 5.17: 14 días naturales en la hora de España, o el día 72 desde el primer cobro si llega antes; sin votación posible, al vencer (decisión 125); sin pararse por una suspensión (decisión 126); la fecha que se da a quien donó es la de la orden de devolución (decisión 127); avisos a 7, 3 y 1 días; llegada la fecha ya no se vota; preguntas frecuentes con el calendario y la votación; textos de la SESIÓN R1 (`R-27`); el voto sigue unido a su donación mientras esta conserve su email (`L-112`). Sin deuda nueva.*
- **N8 · Entradas (5.13).** El evento se liquida por lo vendido; la cancelación devuelve el 100 %; el cambio de fecha devuelve a quien lo pida en 14 días. **Hecho (2026-11-19):** con las decisiones de apertura del promotor (la liquidación espera a que se cierren los 14 días; se puede aplazar un evento ya celebrado mientras no se haya liquidado; la fecha nueva no pasa del máximo de la campaña desde su publicación; el mantenimiento de un evento que no se agota baja en proporción a lo vendido) y los puntos `L-123`, `L-124`, `L-130` y `L-134`. **Cerrado.**
- **N9 · Tarifas (5.18, decisión 87). Hecho en el Sprint 5.18.** Todo cambio vale al momento para lo que se publique después; la entidad acepta expresamente las condiciones de cada campaña al publicarla y se guarda la tarifa aceptada; email informativo a quien le afecta (decisiones 144 y 145).
- **N10 · Auto-Impulso (5.21).** Siempre visible sin importe (se quita el ajuste de divulgación), frase en el email, línea con importe en la liquidación y el expediente, solo campañas con presupuesto, compensación en el reparto y 💎 sobre la comisión sin IVA.
- **N11 · Liquidación (5.19 y 5.19a2).** Solo a la cuenta de la entidad (pago al proveedor aplazado): **hecho en el Sprint 5.19 (2026-11-30)**; ya no se puede pedir, firmar, aprobar ni enviar hacia un proveedor, y la factura pasa a ser un justificante opcional (decisión 149). La entrega automática 5 días antes de vencer el plazo, de toda la campaña de una vez y también en el Fondo de actividades (decisión 148): **hecha en el Sprint 5.19a2 (2026-11-30)**, sin firmas, con todos los demás bloqueos y una alerta crítica en la consola si algo la impide. **N11 queda cerrado.**
- **N12 · Firma única (5.19). Hecho (2026-11-30).** Frase de los estatutos en la confirmación (panel y alta), cláusula en las condiciones y aviso de cada liberación, de una campaña o del Fondo, al email general de la entidad, que es opcional (decisión 151): sin él, el panel lo recuerda; al cambiarlo se avisa a la dirección anterior.
- **N13 · Mi Hucha (5.15, hecho).** Apagada al lanzar; condiciones propias con versión; devolución automática de la gestión en 14 días.
- **N14 · Aportación voluntaria (5.15 y 5.20a).** Sin IVA ni factura (en el 5.20a se comprobó que su asiento no genera cuota). El enlace de devolución de 14 días en el recibo **se quita** (decisión 80, 2026-11-20): solo se devuelve si la campaña no se consigue.
- **N15 · Aceptación (5.15, hecho).** Casilla obligatoria y ventana de resumen en cada pago (decisión 48), versión guardada y resumen en el recibo.
- **N16 · Privacidad (5.10b, hecho 2026-11-21).** Copia de «mis datos» con los rastros de seguridad; desvincularlos de la cuenta a los 12 meses.
- **N17 · Colegios con ánimo de lucro (5.22).** Entradas, vales y patrocinio con publicidad de comercios, que entra directo en su Fondo de actividades (decisiones 42 y 51).
- **N18 · Modelo 182 (5.22).** Comprobarlo contra el diseño oficial y validarlo en el entorno de pruebas de la Agencia Tributaria (hace falta el certificado digital del promotor).
- **N19 · Los 53 cambios pequeños y los retoques de los puntos R.** Repartidos por sprint en el §3.3 y, uno a uno, en el Anexo A.
- **N20 · Cuatro consultas para más adelante, sin bloquear nada.** Al abogado, el riesgo de la firma única; a la asesoría, la aportación voluntaria sin IVA, el año del donativo «todo o nada» y si el Auto-Impulso es gasto deducible. Redactadas en las partes 1 y 2 de [CONSULTAS_ABOGADO_ASESORIA_PAYCOMET.md](CONSULTAS_ABOGADO_ASESORIA_PAYCOMET.md). Se construye con lo decidido.
- **N21 · Contracargo de una campaña ya liquidada (5.19b, hecho).** Decisión 53 del promotor (2026-11-18): no se asume de forma automática. **Hecho en el Sprint 5.19b** (decisiones 153 a 159): queda en revisión (`CHARGEBACKS_IN_REVIEW`) con su caso en la consola, la petición de información y el resultado a quienes firman, y el Super-Admin lo cierra (ganado, lo asume KORUM o se reclama a la entidad lo que llegó a la campaña). Lo que queda: el cobro de lo reclamado, con N25 (5.20c); la disputa ganada de un cobro en parte aún en la hucha, al saber cómo avisa PAYCOMET (6.1b, N34).
- **N22 · Baja de la entidad y fin del encargo (5.10d). ✅ Hecho el 2026-11-27** (ver la bitácora; decisiones 96 a 99 de CUMPLIMIENTO §8). Salió al escribir el contrato de encargo (2026-11-18): las condiciones para entidades dicen que la entidad puede dejar KORUM cuando quiera y sin coste, y el contrato regula qué pasa entonces con los datos, pero la aplicación no tiene esa función. Baja desde el panel con una sola firma, de cualquiera de las personas firmantes, sin el Super-Admin (decisión 55); lo que está en marcha termina con sus reglas; después, 30 días para descargar los datos; cierre del acceso y borrado o anonimización de lo que no tiene plazo legal. **Suspensión por el Super-Admin (decisión 56):** desde la consola suspende la actividad de una entidad, o de una sola campaña, por uso fraudulento o contrario a la ley, a las normas o a la ética, además de los motivos que ya tenían las condiciones (documentos del titular incorrectos, incumplimiento grave o exigencia de PAYCOMET o de una autoridad). La entidad entra en su panel y lo consulta todo, pero no puede publicar, cambiar, firmar ni mover dinero, salvo lo imprescindible (descargar sus datos, retirar contenidos, atender peticiones de derechos, subir documentos, relevar a quien firma y pedir la baja); el Super-Admin puede levantar la suspensión en cualquier momento. Tres detalles y los tres matices de la revisión legal se le plantean al promotor al abrir el sprint (ficha del plan). Bloquea los cobros reales: sin baja no se pueden devolver ni suprimir los datos al terminar el servicio, como exige el RGPD, art. 28.3.g.
- **N23 · Cargo por cancelación (5.20b2, ✅ hecho el 2026-12-04: se descuenta de la venta, el resto queda como deuda con su factura, la venta que el cargo se lleva entera la cierra la plataforma y el panel avisa del coste antes de decidir).** Decisión 63 del promotor (2026-11-19, tras cerrar el 5.13): hoy, si la entidad cancela, la plataforma devuelve el 100 % (también los Gastos de gestión digital) y KORUM pierde su gestión y lo que ya pagó a Paycomet por el cobro y por cada devolución. Se mantiene la devolución del 100 % por la plataforma (el dinero sigue retenido en Paycomet, y si la entidad devolviera por su cuenta y no lo hiciera, los contracargos caerían sobre KORUM), pero **la entidad que cancela paga a KORUM** esa gestión y esos costes, **sin excepciones**. Vale para eventos y ventas de vales. **Al abrir el Sprint 5.20b se le propone al promotor cómo se cobra** (por ejemplo, descontarlo de la siguiente liquidación de la entidad y, si no tiene ninguna en un plazo, factura con IVA y plazo de pago), con el formato «qué pasa hoy, ejemplo, opciones, recomendación». Hay que avisarlo en las condiciones para entidades (§8 y §9, ya escrito) y en el panel antes de cancelar. **Ampliado el 2026-11-20 (decisiones 69 y 70), tras repasar con el promotor todas las devoluciones:** la misma regla vale para el **cambio de fecha** de un evento o de una venta de vales (hasta ahora gratis para la entidad, y KORUM perdía la gestión y la pasarela de cada persona que pedía la devolución) y para la **devolución de vales en 14 días** (la entidad es quien vende). Con el dinero aún retenido devuelve la plataforma y lo que la entidad debe se descuenta de la liquidación de esa misma venta; lo que no alcance, como en la cancelación. Condiciones para entidades §8 y §9 ya actualizadas (versión 2026-11-20). **Decidido al abrir el 5.20b (2026-12-03, decisiones 179 y 180), que lo separa en el 5.20b2:** el cargo nace cuando terminan las devoluciones; se descuenta de lo que quede por liquidar de esa venta y el resto queda como deuda de la entidad, con su factura (el aviso y el cobro, con el 5.20c); si cancela KORUM por una suspensión, la entidad no paga; lo devuelto al acortarse la validez de unos vales cuenta como un cambio de fecha; la gestión devuelta va con su IVA dentro y la pasarela y las devoluciones con su IVA encima, para que KORUM ni gane ni pierda.
- **N24 · Campaña que supera la meta (5.17b). Hecho (2026-11-28).** Decisión 68 del promotor (2026-11-20), tras comparar con Kickstarter, GoFundMe y Goteo, que dejan la campaña abierta hasta su fecha aunque se supere la meta: hoy la campaña se cierra al llegar a la meta. Pasa a seguir abierta hasta su fecha límite, con aviso antes de pagar de que la meta ya se consiguió y de que lo nuevo va a la reserva adicional del proyecto; lo recaudado de más lleva el coste real de su pasarela y la comisión de KORUM (sin eso, cada cobro extra le costaría dinero a KORUM: su pasarela no está en la meta); la entidad puede cerrarla antes con una firma; la bolsa *Matching 2x* deja de duplicar al llegar a la meta. Una campaña cerrada no admite pagos (ya es así: el pago solo se acepta con la campaña recaudando; el único caso es el pago empezado antes del cierre y confirmado después, que se devuelve entero). Condiciones para familias §4.1 y para entidades §7.2 ya actualizadas (versión 2026-11-20). **Añadido (decisión 79):** los pagos de toda iniciativa (campañas, entradas y vales) se cierran 20 minutos antes de su cierre, y la hora de cierre se muestra siempre junto a la fecha, a quien paga y a la entidad. *Construido en el 5.17b: la campaña sigue recaudando hasta su fecha con «¡Meta superada!», aviso antes de pagar y quinta línea en la ficha; lo recaudado de más paga el porcentaje de tramo de la campaña y la pasarela real de esos pagos (decisión 128); cierre anticipado con una firma; Matching 2x solo hasta la meta; pagos cerrados 20 minutos antes en toda iniciativa y la hora siempre con la fecha (decisiones 129 a 131). La caducidad de la página de pago de PAYCOMET, en su pregunta 22 (bloquea cobros reales, 6.1). DECISIONES_TECNICAS §2.46.*
- **N25 · Deudas de la entidad con KORUM (5.20c, ✅ hecho el 2026-12-04 con las decisiones 190 a 194; lo que queda, N57 en el 5.20c2).** Decisión 75 del promotor (2026-11-20), en el repaso de dónde puede perder o adelantar dinero KORUM: cuando la entidad debe algo (cargos de las decisiones 63, 69 y 70 que su venta no cubra, o una reclamación tras un contracargo), KORUM ya ha pagado y cobra después, así que es un adelanto. La plataforma lo detecta sola y el Super-Admin aprueba cada paso desde un módulo de su consola: aviso, cobro desde las liquidaciones posteriores, bloqueo de publicar y suspensión. Condiciones para entidades §7.6 y §15.2 ya actualizadas (versión 2026-11-20).
- **N26 · Repaso de las fugas de dinero (varios sprints).** Decisiones 72 a 74 y 76 a 81 del promotor (2026-11-20): coste de devoluciones y contracargos medido en la consola y comisión calibrada si Paycomet cobra por devolver (5.20a3, decisión 163); expediente de pruebas y nombre de la entidad en el extracto contra los contracargos (5.19b y 6.1); donación mínima de 5 € y sin recuperación de la aportación voluntaria (5.15); comercio en modo publicidad sin moderar en 14 días, admitido (5.16c; el rechazo sigue devolviendo el 100 % y queda en observación); pagos cerrados 20 minutos antes (5.17b); margen negativo bloqueado (sin el botón, decisión 147), validez de vales de 3 meses y tope de meta opcional (**hecho en el 5.18b**, 2026-11-30; el tope con la forma de la decisión 146); Auto-Impulso con tope (5.21). La renovación pagada dos veces sigue como estaba (decisión 25).

- **N28 y N29 · Exenciones que caducan y tope por campaña (5.18a2). Hecho (2026-11-29).** Decisiones 135 a 137: el exento y la beca se siguen por partes con su plazo (3 meses desde el 1 de septiembre, el alta o la subida de nivel), se gasta primero lo que antes caduca, lo reservado vuelve solo si aún vale y la consola no resucita lo caducado; tope de 50 % y 1.500 € por campaña, global y por entidad, con dos avisos en la salud de precios. Ver la bitácora y DECISIONES_TECNICAS §2.48.

- **N30 · Revisión de las campañas de categoría exenta por el Super-Admin (5.18a3). Hecho (2026-11-29).** Decisiones 138 a 143: una campaña de categoría al 0 % declara su destino de una lista, a quién se pagará y la fecha de la actividad, con el compromiso de quien firma y un justificante opcional; espera sin cobrar, fuera del portal y sin editarse, hasta 5 días; aprobada, se publica con el sello «Causa solidaria revisada por KORUM»; rechazada con uno de los seis motivos cerrados y su explicación, vuelve al Estudio; sin respuesta, se publica sola y sin sello. Lo revisado no cambia; la descripción sí, y la consola la marca con el antes y el después. Condiciones para entidades §5.2, §5.3 y §6.1 en la versión 2026-11-30. Ver DECISIONES §2.49.
- **N32 · Casilla del destino al liquidar una campaña al 0 % (5.19). Hecho en parte (2026-11-30).** La decisión 149 cambió la 143: el justificante es opcional y lo que confirma quien pide la liquidación, en toda campaña, es que el dinero va a lo que describe; al 0 %, al destino declarado, que ve junto a quién se pagará, igual que quien cofirma. **Queda para el Sprint 5.20c**, con N33, que la consola vea esa confirmación y el justificante junto a lo declarado.
- **N33 · Comisión de su tramo si el dinero no va a lo declarado (replanteado por la decisión 196: 5.20c3).** Decisión 143: la cláusula está en las condiciones para entidades (§6.1, reescrita en el 5.19: «si el dinero se destina a otra cosa»); el cobro, como deuda de la entidad aprobada por el Super-Admin, va con el resto de las deudas. **Al abrir el sprint se le plantea al promotor** cómo se sabe que no fue a lo declarado ahora que el justificante es opcional (decisión 149), y se construye la vista de la consola que quedaba de N32.

- **N27 · Devolución parcial retenida (5.19c, hecho; sale del 5.19b por la decisión 156).** **Hecho en el Sprint 5.19c** (DECISIONES §2.55): sección «Devoluciones parciales retenidas» en «Contracargos»; liberarla (sin avisos pendientes ni en curso) o anularla (solo con un aviso de PAYCOMET por el cobro entero que asentar: su contra-asiento y el aviso, en la misma transacción), con el Super-Admin verificado, una nota y auditoría (visible para la entidad, sin la nota); la liquidación de una venta de vales espera mientras lo no gastado esté pendiente de enviar o retenido con salida en la consola. Lo que queda, N38 (6.1b) y N39 (5.20a3). Antes: Sale de la auditoría financiera del Sprint 5.14c: si al cobro de una devolución de lo no gastado de unos vales le llega un contracargo o una devolución por otro importe, la devolución pendiente queda retenida (`PartialRefund.status = ON_HOLD`), con la alerta crítica `PARTIAL_REFUND_HELD`, y no se envía nunca sola (la base de datos no la deja volver a pendiente). Hoy solo sale de ahí si Paycomet confirma que la hizo. Falta la herramienta de la consola para que el Super-Admin, tras revisarlo con Paycomet, la libere (se envía) o la anule (con su contra-asiento), con Super-Admin verificado y auditoría. Encaja con la revisión de contracargos de la decisión 53.

---

## 5. Decisiones ya tomadas que NO son deuda

Para que no se vuelvan a abrir por error. La lista completa, con fecha, está en [CUMPLIMIENTO §8](CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md).
- **Rifas:** retiradas de la plataforma (2026-11-18). No se rediseñan ni se sustituyen por otro juego de azar; las sustituyen los vales.
- **Auto-Impulso:** suma como cualquier aportación; siempre visible y sin importe; solo en campañas con presupuesto; gasto promocional de KORUM, compensado en el reparto (2026-11-18, sustituye a lo decidido el 2026-11-12 y el 2026-11-15).
- **Firma única opcional**, relevos sin esperas y sin Super-Admin (2026-11-12); riesgo aceptado, con aviso de cada liberación al email general de la entidad.
- **Comercios:** el dinero de un comercio admitido no se le devuelve nunca; KORUM no media si la entidad retira su anuncio; no habrá un tercer modo de convenio; los importes se quedan como hoy.
- **Mi Hucha:** KORUM no guardará saldo; sale apagada.
- **Pago directo al proveedor:** aplazado; se liquida solo a la cuenta de la entidad.
- **PAYCOMET:** solo por su nombre, sin logotipo.
- **Quién valida:** el promotor; las preguntas a terceros pasan primero por él.
- Repartos bloqueados o desconocidos: **solo avisar** (2026-11-13).
- Estudio sin el desplegable «Estado» del prototipo (2026-11-15).
- La pasarela se enseña como «cubierta» (2026-11-17); el cargo de quien firma queda como lo escribe la entidad; sin expediente propio del Fondo de actividades.
- «Comercios amigos» es «Local partners» en inglés (2026-11-14).
- El Super-Admin no descarga el Modelo 182 de ninguna entidad (minimización de los NIF de las familias).

---

## 6. Cómo se cierra un punto

1. Se resuelve (código, decisión o respuesta escrita) y se anota en la bitácora con fecha y con la duración real del sprint.
2. Se marca aquí (§3) y en su documento de origen (plan, CUMPLIMIENTO §9 o DECISIONES §8) en el mismo sprint. Un punto legal `L-nnn` abierto se marca en CUMPLIMIENTO §9 y en el Anexo A.
3. Si cambia una regla de negocio, se actualiza el documento que manda (AGENTS §0) y se ejecuta `node .agents/skills/korum-qa-harness-gatekeeper/scripts/verify-invariants.mjs`.
4. **Nada nuevo se queda sin destino:** lo que aparezca en un sprint se corrige dentro de él o se añade a este registro con su sprint.

---

## Anexo A · Los 144 puntos legales y fiscales, uno a uno

> Generado el 2026-11-17 leyendo cada casilla de [CUMPLIMIENTO §9](CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) (la **fuente** del texto completo de cada punto, en la línea indicada). El ID `L-nnn` sigue el orden del documento; **no se renumeran** aunque se resuelvan puntos. «Origen» es el sprint que lo generó. Dos puntos (L-143 y L-144) de la asesoría fiscal estaban en un párrafo sin casilla y se han añadido. **Actualizado el 2026-11-18** con las decisiones del promotor: 92 resueltos y 52 abiertos, cada uno con su destino en la columna «Estado».
> **Para mantenerlo:** al cerrar el sprint de un punto abierto, se marca su casilla en CUMPLIMIENTO y se pone «resuelto» aquí. La columna «Para» indica quién lo resuelve hoy (Claude, Paycomet o Veri\*factu); en los resueltos queda vacía. Un cambio de redacción del punto se hace solo en CUMPLIMIENTO.

#### Paquete 1 · Textos legales, contrato y plazos (0 abiertos)

| ID | Punto | Origen | Línea en CUMPLIMIENTO | Para | Estado |
| :-: | :--- | :-: | :-: | :--- | :-: |
| L-001 | Condiciones de uso, política de privacidad, aviso legal y política de cookies (en es, ca y en) | varios | 230 | — | resuelto (2026-11-17) |
| L-002 | Contrato de encargo del tratamiento con las entidades y reparto de responsabilidades (§5.1) | varios | 231 | — | resuelto (2026-11-17) |
| L-019 | EIPD (§5.3) y plazos de conservación (§6) | varios | 248 | — | resuelto (2026-11-17) |
| L-057 | Textos legales: publicación y archivo | 5.4 | 313 | Claude | resuelto (Sprint 5.10a) |

#### Paquete 2 · Familias, datos personales, Mi cuenta y Mi Hucha (12 abiertos)

| ID | Punto | Origen | Línea en CUMPLIMIENTO | Para | Estado |
| :-: | :--- | :-: | :-: | :--- | :-: |
| L-003 | Validez del diseño antifraude (cookie de dispositivo sin consentimiento, huella con consentimiento) frente a la LSSI art.… | varios | 232 | — | resuelto (2026-11-17) |
| L-004 | Buzón de ideas (Sprint 3.6) · cookie de dispositivo | varios | 233 | Claude | resuelto (Sprint 5.10c) |
| L-005 | Buzón de ideas (Sprint 3.6) · consentimiento de la huella del navegador | varios | 234 | Claude | resuelto (Sprint 5.10c) |
| L-006 | Buzón de ideas (Sprint 3.6) · anonimato y datos de la idea | varios | 235 | — | resuelto (2026-11-17) |
| L-007 | Buzón de ideas (Sprint 3.6) · firmas sospechosas | varios | 236 | Claude | resuelto (Sprint 5.10c) |
| L-008 | Fotos Antes / Después (Sprint 3.6) · menores y derechos de imagen | varios | 237 | Claude | abierto → Sprint 5.24a |
| L-009 | Agradecimiento público del centro (Sprint 3.6) | varios | 238 | — | resuelto (2026-11-17) |
| L-010 | Mi cuenta (Sprint 3.7) · supresión de la cuenta | varios | 239 | Claude | resuelto (Sprint 5.10b) |
| L-011 | Mi cuenta (Sprint 3.7) · exportación de datos | varios | 240 | Claude | resuelto (Sprint 5.10b) |
| L-012 | Mi cuenta (Sprint 3.7) · rectificación | varios | 241 | — | resuelto (2026-11-17) |
| L-013 | Chat anónimo de las ideas (Sprint 3.9) | varios | 242 | — | resuelto (2026-11-17) |
| L-014 | Soporte (Sprint 3.9) | varios | 243 | — | resuelto (2026-11-17) |
| L-015 | Soporte y chat (Sprint 3.9) · puntos que deja la auditoría de seguridad | varios | 244 | Claude | resuelto (Sprint 5.10b) |
| L-016 | Mi Hucha (Sprint 3.8) · aportación mensual | varios | 245 | Claude | ✅ resuelto (Sprint 5.15) |
| L-017 | Llaves de acceso (Sprint 3.7) | varios | 246 | — | resuelto (2026-11-17) |
| L-018 | Si, con el consentimiento de una persona, los dispositivos con la misma huella y red pueden contar también las cuentas de… | varios | 247 | Claude | resuelto (Sprint 5.10c) |
| L-021 | Modo `REGULATED_WALLET` de Mi Hucha, si se quiere activar | varios | 250 | — | resuelto (2026-11-18) |
| L-053 | Cambiar el email de una cuenta como rectificación (RGPD art. 16) — bloquea el paso a cobros reales (Sprint 6.1) | 5.3 | 306 | Claude | resuelto (Sprint 5.10b) |
| L-058 | Monedero con saldo (`REGULATED_WALLET`) | 5.4 | 314 | — | resuelto (2026-11-18) |
| L-115 | El centro lee el texto libre de la familia sin conocer su identidad | 4.4c | 403 | Claude | abierto → Sprint 5.24a |
| L-116 | Aviso por email «tienes una respuesta» sin consentimiento de comunicaciones | 4.4c | 404 | — | resuelto (2026-11-17) |
| L-117 | La respuesta del centro puede aludir a la situación de una familia | 4.4c | 405 | — | resuelto (2026-11-17) |
| L-118 | Consultas de la entidad a KORUM | 4.4c | 406 | — | resuelto (2026-11-17) |
| L-120 | Lo que escribió una persona en nombre de su entidad a KORUM | 4.4c | 409 | — | resuelto (2026-11-17) |
| L-121 | Una respuesta abusiva del centro | 4.4c | 410 | Claude | abierto → Sprint 5.24a |

#### Paquete 3 · Entidades, firmantes, KYB y medallas (5 abiertos)

| ID | Punto | Origen | Línea en CUMPLIMIENTO | Para | Estado |
| :-: | :--- | :-: | :-: | :--- | :-: |
| L-035 | Un sello público «Comunidad Impulsora KORUM» y un informe en PDF pensados para difundirse entre las familias: el informe… | 4.1 | 276 | Claude | abierto → Sprint 5.24a |
| L-036 | La cifra «Recaudado» del informe sale de `raisedCents`, que incluye el bonus Matching 2x de comercios y, cuando exista, el… | 4.1 | 277 | — | resuelto (2026-11-17) |
| L-041 | Qué documentos se piden y quién los verifica | 4.2c | 288 | Paycomet | abierto → Paycomet (P2a) |
| L-042 | DNI de la persona representante a la vista de las dos firmas | 4.2c | 289 | Claude | resuelto (Sprint 5.10c) |
| L-043 | Plazo de conservación del KYB | 4.2c | 290 | — | resuelto (2026-11-17) |
| L-044 | Imagen de menores en la portada y el logotipo de la entidad | 4.2e | 294 | — | resuelto (2026-11-17) |
| L-045 | Cuenta de una tercera persona creada al invitarla | 4.2e | 295 | Claude | resuelto (Sprint 5.10c) |
| L-046 | Firma única y cambio de firmantes sin esperas (Sprint 5.2, decisión del promotor del 2026-11-12) | 4.2e | 296 | — | resuelto (2026-11-17) |
| L-047 | Contacto del alta al relevar a quien dirige | 4.2e | 297 | — | resuelto (2026-11-17) |
| L-048 | Historial de relevos | 4.2e | 298 | — | resuelto (2026-11-17) |
| L-049 | Texto del aviso `signer.handover` | 4.2e | 299 | Claude | resuelto (Sprint 5.10c) |
| L-119 | Imagen de la campaña y fotos con menores | 4.4c | 407 | — | resuelto (2026-11-17) |

#### Paquete 4 · Comercios, patrocinio y Fondo de actividades (0 abiertos)

| ID | Punto | Origen | Línea en CUMPLIMIENTO | Para | Estado |
| :-: | :--- | :-: | :-: | :--- | :-: |
| L-037 | No admitir a un comercio | 4.2b | 281 | Claude | resuelto (Sprint 5.16c) |
| L-038 | Cartel del escaparate | 4.2b | 282 | Claude | resuelto (Sprint 5.16c) |
| L-039 | Conservación del contacto de un comercio cobrado | 4.2b | 283 | Claude | resuelto (Sprint 5.16c) |
| L-040 | Contacto del comercio a la vista de la entidad | 4.2b | 284 | Claude | resuelto (Sprint 5.16b) |
| L-076 | El patrocinio como aportación a fondo perdido | 4.2d | 344 | — | resuelto (2026-11-17) |
| L-077 | Sobrante de una bolsa Matching 2x reasignado | 4.2d | 345 | — | resuelto (2026-11-17) |
| L-078 | Avisos de renovación (LSSI art. 21) | 4.2d | 346 | Claude | resuelto (Sprint 5.16c) |
| L-079 | Datos de la renovación | 4.2d | 347 | Claude | resuelto (Sprint 5.16c) |
| L-080 | Coherencia de la política | 4.2d | 348 | — | resuelto (2026-11-17) |
| L-081 | Bolsa vencida al Fondo de actividades | 4.2f | 354 | Claude | resuelto (Sprint 5.16b) |
| L-082 | Cobro tardío retenido | 4.2f | 355 | Claude | resuelto (Sprint 5.16b) |
| L-083 | Renovación pagada dos veces | 4.2f | 356 | — | resuelto (2026-11-17) |
| L-084 | Invitación a renovar sin «renovar cada año» | 4.2f | 357 | — | resuelto (2026-11-17) |
| L-085 | Justificante del Fondo | 4.2f | 358 | — | resuelto (2026-11-17) |
| L-086 | Destino escrito en texto libre e inmutable | 4.2f | 359 | — | resuelto (2026-11-17) |
| L-087 | Invitación a renovar y la casilla no marcada (decisión 19) | 4.2f | 360 | Claude | resuelto (Sprint 5.16c) |
| L-088 | Aceptación expresa de las condiciones del patrocinio | 4.2f | 361 | Claude | resuelto (Sprint 5.16b) |
| L-089 | Renovación pagada dos veces (cobro de lo indebido, art. 1895 CC) | 4.2f | 362 | Claude | resuelto (Sprint 5.16c) |
| L-090 | Cobro tardío sin decisión de la entidad | 4.2f | 363 | Claude | resuelto (Sprint 5.16c; decisión 78: sin decisión, se entiende admitido) |
| L-091 | «No se devuelve nunca» si la entidad incumple la publicidad | 4.2f | 364 | — | resuelto (2026-11-18) |

#### Paquete 5 · Campañas, checkout, rifas (retiradas) y carteles (4 abiertos)

| ID | Punto | Origen | Línea en CUMPLIMIENTO | Para | Estado |
| :-: | :--- | :-: | :-: | :--- | :-: |
| L-020 | Textos del checkout, de la aportación voluntaria y del aviso de rifas (retirado) | varios | 249 | Claude | ✅ resuelto (Sprints 5.10a y 5.15) |
| L-022 | Publicación o no del Auto-Impulso frente al mensaje "lo han conseguido las familias". Desde el Sprint 5.2 hay un aviso… | varios | 251 | Claude | abierto → Sprint 5.21 |
| L-023 | Para el abogado (anotado por el promotor el 2026-11-12, se trata más adelante) | varios | 252 | — | resuelto (2026-11-18) |
| L-092 | Rifas | 4.3 | 368 | — | resuelto (2026-11-18; rifas retiradas) |
| L-093 | PAYCOMET en el cartel impreso | 4.3 | 369 | — | resuelto (2026-11-18) |
| L-094 | Promesa impresa «se devuelve el 100 % si no se consigue» | 4.3 | 370 | — | resuelto (2026-11-17) |
| L-095 | «Sorteo certificado» | 4.3 | 371 | — | resuelto (2026-11-18; rifas retiradas) |
| L-096 | Cambios con la campaña recaudando | 4.3 | 372 | Claude | resuelto en el Sprint 5.18 |
| L-097 | Plantillas redactadas por KORUM | 4.3 | 373 | Claude | abierto → Sprint 5.24a |
| L-098 | Candado semántico | 4.3 | 374 | — | resuelto (2026-11-17) |

#### Paquete 6 · Liquidaciones y avisos a quienes aportaron (1 abiertos)

| ID | Punto | Origen | Línea en CUMPLIMIENTO | Para | Estado |
| :-: | :--- | :-: | :-: | :--- | :-: |
| L-050 | Dinero que no se puede repartir (Paycomet y asesoría; decisión del promotor, 2026-11-13: solo avisar) | 5.3 | 303 | — | resuelto (2026-11-18) |
| L-099 | Avisos a quienes donaron sin consentimiento de comunicaciones | 4.4a | 378 | — | resuelto (2026-11-17) |
| L-100 | Pago directo al IBAN de un proveedor | 4.4a | 379 | — | resuelto (2026-11-18) |
| L-101 | Factura o proforma del proveedor obligatoria | 4.4a | 380 | — | resuelto (2026-11-17) |
| L-102 | Fotos Antes / Después solo tras la liquidación | 4.4a | 381 | Claude | abierto → Sprint 5.24a |
| L-103 | Papel de KORUM en los avisos a quienes donaron | 4.4a | 382 | — | resuelto (2026-11-17) |
| L-104 | Pago a un tercero y verificación del beneficiario | 4.4a | 383 | — | resuelto (2026-11-18) |
| L-105 | Qué ve quien firma del IBAN del proveedor | 4.4a | 384 | — | resuelto (2026-11-17) |
| L-106 | Facturas subidas y no adjuntadas | 4.4a | 385 | — | resuelto (2026-11-17) |

#### Paquete 7 · Votación de redimensionamiento y devoluciones (2 abiertos)

| ID | Punto | Origen | Línea en CUMPLIMIENTO | Para | Estado |
| :-: | :--- | :-: | :-: | :--- | :-: |
| L-074 | «Reenviarme mi enlace de voto» | 5.5b | 339 | — | resuelto (2026-11-17) |
| L-107 | Votación vinculante para quien no vota | 4.4b | 389 | — | resuelto (2026-11-17) |
| L-108 | Mayoría simple sin quórum, una persona un voto sea cual sea el importe | 4.4b | 390 | — | resuelto (2026-11-17) |
| L-109 | Derecho de devolución | 4.4b | 391 | — | resuelto (2026-11-17) |
| L-110 | El enlace del email como única identificación | 4.4b | 392 | — | resuelto (2026-11-17) |
| L-111 | Avisos sin consentimiento de comunicaciones | 4.4b | 393 | — | resuelto (2026-11-17) |
| L-112 | Conservación de los votos | 4.4b | 394 | Claude | resuelto (Sprint 5.17) |
| L-113 | Una campaña vencida sin decidir | 4.4b | 395 | Claude | resuelto (Sprint 5.17; decisiones 29 y 125 a 127) |

#### Paquete 8 · Portería y sorteo (este, retirado) (0 abiertos)

| ID | Punto | Origen | Línea en CUMPLIMIENTO | Para | Estado |
| :-: | :--- | :-: | :-: | :--- | :-: |
| L-072 | Pase de una papeleta de rifa | 5.6 | 334 | — | resuelto (2026-11-18; rifas retiradas) |
| L-122 | Voluntarios sin cuenta que entran con un PIN compartido | 4.5 | 414 | — | resuelto (2026-11-17) |
| L-123 | Lista de pases y cola de lecturas en el móvil del voluntario | 4.5 | 415 | — | resuelto (2026-11-19; Sprint 5.13) |
| L-124 | Conservación de las lecturas de portería (`TicketCheckIn`, `GateSession`) | 4.5 | 416 | — | resuelto (2026-11-19; Sprint 5.13) |
| L-125 | El Super-Admin no entra en la portería ni crea PIN | 4.5 | 417 | — | resuelto (2026-11-17) |
| L-126 | Lectura sin cobertura | 4.5 | 418 | — | resuelto (2026-11-17) |
| L-127 | La cámara del voluntario | 4.5 | 419 | — | resuelto (2026-11-17) |
| L-128 | Sorteo certificado | 4.5 | 420 | — | resuelto (2026-11-18; rifas retiradas) |
| L-129 | Sorteo desde el día del evento | 4.5 | 421 | — | resuelto (2026-11-18; rifas retiradas) |
| L-130 | Evento sin el aforo completo | 4.5 | 422 | — | resuelto (2026-11-19; Sprint 5.13) |
| L-131 | Ronda extra por una sola persona firmante | 4.6 | 426 | — | resuelto (2026-11-18) |
| L-132 | Qué ven quienes participaron | 4.6 | 427 | — | resuelto (2026-11-18) |
| L-133 | Nombre de quien hace la ronda extra en el aviso por email | 4.6 | 429 | — | resuelto (2026-11-17) |
| L-134 | El enlace de la portería es una credencial compartida por WhatsApp | 4.6 | 430 | — | resuelto (2026-11-19; Sprint 5.13) |

#### Paquete 9 · Consola, soporte de KORUM, auditoría y trazabilidad (6 abiertos)

| ID | Punto | Origen | Línea en CUMPLIMIENTO | Para | Estado |
| :-: | :--- | :-: | :-: | :--- | :-: |
| L-051 | Email directo de KORUM al centro | 5.3 | 304 | — | resuelto (2026-11-17) |
| L-052 | Soporte de KORUM ve el email de quien escribe | 5.3 | 305 | — | resuelto (2026-11-17) |
| L-054 | Texto del email directo y conservación | 5.3 | 307 | Claude | resuelto (Sprint 5.10c) |
| L-055 | Aceptar un aviso de precios con una nota | 5.3 | 308 | — | resuelto (2026-11-17) |
| L-056 | Cambio global del límite exento | 5.3 | 309 | Claude | resuelto en el Sprint 5.18 |
| L-059 | Alta de nuevas personas con acceso total a la consola | 5.4 | 315 | Claude | resuelto (Sprint 5.10c) |
| L-060 | Historial de ajustes | 5.4 | 316 | — | resuelto (2026-11-17) |
| L-061 | «Probar conexión» de Paycomet y del email (suposiciones hasta tener cuentas de pruebas) | 5.4 | 317 | Paycomet | abierto → Paycomet (P2a) · Sprint 6.1b |
| L-062 | Qué ve cada entidad de su registro de actividad | 5.8a | 321 | — | resuelto (2026-11-17) |
| L-063 | Rastros nuevos y su base jurídica | 5.8a | 322 | — | resuelto (2026-11-17) |
| L-064 | Plazos | 5.8a | 323 | Claude | resuelto (Sprint 5.10b) |
| L-065 | Deber del encargado de informar de sus accesos (art. 28.3.h RGPD) | 5.8a | 324 | — | resuelto (2026-11-17) |
| L-066 | Filas que nacen de las familias | 5.8a | 325 | — | resuelto (2026-11-17) |
| L-067 | Derecho de acceso y supresión sobre los rastros de seguridad | 5.8a | 326 | — | resuelto (2026-11-17) |
| L-068 | Aviso a la persona | 5.8a | 327 | — | resuelto (2026-11-17) |
| L-069 | Texto del panel sobre la inalterabilidad del registro | 5.8a | 328 | — | resuelto (2026-11-17) |
| L-070 | Auto-Impulso en el registro de la entidad | 5.8a | 329 | — | resuelto (2026-11-17) |
| L-071 | Expediente exportable (Sprint 5.8b, construido con el criterio más prudente; DECISIONES §2.31) | 5.8a | 330 | Paycomet | abierto → Paycomet (P2a) |
| L-073 | Declaración de accesibilidad | 5.5b | 338 | — | resuelto (2026-11-17) |
| L-075 | IndexNow | 5.5b | 340 | — | resuelto (2026-11-17) |

#### Paquete F · Asesoría fiscal (5 abiertos)

| ID | Punto | Origen | Línea en CUMPLIMIENTO | Para | Estado |
| :-: | :--- | :-: | :-: | :--- | :-: |
| L-024 | Tratamiento de lo recibido por colegios privados con ánimo de lucro | varios | 256 | — | resuelto (2026-11-18) |
| L-025 | IVA del fee a comercios, de la cuota de mantenimiento y de la aportación voluntaria a KORUM | varios | 257 | — | resuelto (2026-11-18) |
| L-026 | Proveedor de facturación Verifactu y fecha de obligatoriedad aplicable | varios | 258 | Veri\*factu + Claude | abierto → Veri\*factu (P2b) · Sprint 5.23 |
| L-027 | Formato y contenido del Modelo 182 y del justificante sin efectos fiscales | varios | 259 | — | resuelto (2026-11-18) |
| L-028 | Certificado de donación y justificante de Mi cuenta (Sprint 3.7): texto de la hoja (`account.documents.sheet.`: «la… | varios | 260 | Claude | abierto → Sprint 5.22 |
| L-029 | Gestión de Mi Hucha | 3.8 | 264 | — | resuelto (2026-11-17) |
| L-030 | Persona de contacto del fichero | 4.1 | 268 | Claude | abierto → Sprint 5.22 |
| L-031 | Campañas sin resolver | 4.1 | 269 | — | resuelto (2026-11-18) |
| L-032 | Declaración complementaria o sustitutiva | 4.1 | 270 | Claude | abierto → Sprint 5.22 |
| L-033 | Texto sin Ley 49/2002 verificada | 4.1 | 271 | — | resuelto (2026-11-17) |
| L-034 | El Super-Admin no descarga el Modelo 182 | 4.1 | 272 | — | resuelto (2026-11-17) |
| L-114 | Finalidad que cambia al redimensionar | 4.4b | 399 | — | resuelto (2026-11-18) |
| L-135 | Fee de un cobro tardío | 4.2f | 434 | — | resuelto (2026-11-17) |
| L-136 | Momento de la rectificativa al no admitir a un comercio | 4.2f | 435 | — | resuelto (2026-11-17) |
| L-137 | Naturaleza del 100 % del comercio que acaba en la entidad | 4.2f | 436 | — | resuelto (2026-11-18) |
| L-138 | Dinero del Fondo liquidado a la entidad | 4.2f | 437 | — | resuelto (2026-11-17) |
| L-139 | Rectificativa al no admitir a un comercio | 4.2b | 441 | — | resuelto (2026-11-17) |
| L-140 | Contracargo de un comercio ya facturado | 4.2b | 442 | — | resuelto (2026-11-18) |
| L-141 | Proveedor Verifactu y rectificativas: el registro de alta de una `R1` necesita `TipoRectificativa = I`,… | 4.2b | 443 | Claude | abierto → Sprint 5.23 |
| L-142 | Devolución del fee y su IVA | 4.2b | 444 | — | resuelto (2026-11-17) |
| L-143 | Factura del fee de cada renovación anual (una por año, en la serie normal) | 4.2d | 350 | — | resuelto (2026-11-17) |
| L-144 | Dinero de un comercio que acaba en la entidad sin campaña concreta: ¿patrocinio o donación? | 4.2d | 350 | — | resuelto (2026-11-17) |
