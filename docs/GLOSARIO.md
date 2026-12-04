# Glosario · KORUM

> Significado único de cada término. Si un documento usa un término de otra forma, manda este glosario. Los **códigos internos** (en `monoespacio`) no se traducen; las **etiquetas visibles** viven en `messages/{es,ca,en}.json`.
>
> **Decisiones del promotor del 2026-11-17 al 2026-11-19, pendientes de construir salvo las que ya dicen que están construidas.** **Las rifas se retiraron** (papeletas, sorteo, acta y ronda extra) en los Sprints 5.12a y 5.12b, y llegan los **vales** en el 5.14. Los términos de rifa (papeleta, sorteo, acta, ronda extra) se retiraron con ellas; se añaden abajo «vale», «modo donación», «modo publicidad», «regla de los 14 días» y «entrega automática». Hasta el sprint indicado, lo que sigue describe lo que el código hace hoy y **no se adelanta la regla nueva**. Lista completa en [CUMPLIMIENTO §8](CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) (decisiones 21 a 67); orden y fichas en el [plan](PLAN_IMPLEMENTACION_ATOMICO.md).

## Entidades y personas

| Término | Significado |
| :--- | :--- |
| **Entidad / organización** | Comunidad que usa KORUM: colegio, club deportivo o entidad cultural (`Organization`). |
| **Titular legal** | Persona jurídica que cobra y pasa el KYB: AMPA/AFA, titular del colegio, fundación, club o asociación (`legalName`, `legalForm`). Un colegio público siempre cobra a través de su AMPA/AFA. |
| **Vertical** | Tipo de comunidad: `SCHOOL`, `SPORTS_CLUB`, `CULTURAL`. Cambia plantillas, textos y retos. |
| **AMPA / AFA** | Asociación de madres y padres del alumnado (AFA en Cataluña). |
| **`DIRECTOR`** | Rol de gestión principal y 1ª firma de la entidad (Dirección del centro, Presidencia del club…). |
| **`COSIGNER`** | Rol de 2ª firma mancomunada (Presidencia del AMPA/AFA, Tesorería del club, Representación del patronato, Titularidad del colegio…). Su cargo visible es `roleLabel`. |
| **Doble firma (*2-Man Rule*)** | Aprobación que exige dos firmas de dos personas distintas (`DIRECTOR` + `COSIGNER`) para aprobar ideas y liberar fondos. |
| **Portería** | Vista móvil para validar entradas (el sorteo se retiró en el Sprint 5.12a; desde el 5.14c, también canjear vales en el puesto) (`/panel/[orgSlug]/porteria`), con PIN por evento y `GateSession`. |
| **Cambio de fecha de un evento** | La entidad mueve la fecha de un evento con entradas aún sin liquidar (`EventReschedule`, Sprint 5.13). Quien compró antes recibe un **enlace de devolución** personal para recuperar el 100 % durante 14 días; mientras siga abierto, el evento no se liquida. |
| **Liquidar por lo vendido** | Lo que pasa con un evento con entradas al llegar su fecha sin agotar el aforo (decisión 30, Sprint 5.13): se liquida lo recaudado, con el mantenimiento rebajado en la misma proporción. Sin ventas, se cierra sin dinero. |
| **Super-Admin** | Persona que opera la plataforma KORUM (`User.isSuperadmin`). |

## Campañas y estados

| Término | Significado |
| :--- | :--- |
| **Iniciativa / campaña** | Objetivo de recaudación de una entidad. Formato `BUDGET` (presupuesto de una mejora) o `TICKETING` (entradas; la rifa se retiró en el Sprint 5.12a y la venta de vales llega en el 5.14). |
| **Estados** | `BUDGETING` (Presupuestación) · `FUNDRAISING` (Recaudando) · `GOAL_REACHED` (¡Conseguido!) · `CLOSED` (Cerrada) · `EXPIRED` (Vencida) · `RESIZE_VOTING` (Votación de redimensionamiento) · `REFUNDING` (Devolviendo) · `REFUNDED` (Reembolsada) · `CANCELLED` (Cancelada). Transiciones en el PRD §4. |
| **Hucha de la iniciativa (`WLT-ESC-XXX`)** | Referencia del dinero retenido de una iniciativa en Paycomet. En público se llama así; "Escrow" es solo el término interno. |
| **Todo o nada** | Si no se alcanza la meta, se devuelve el 100 % de lo cobrado (o se vota redimensionar). |
| **Redimensionamiento** | Votación vinculante de los donantes para ejecutar una versión más pequeña del proyecto. |
| **Revisión de una campaña al 0 %** | Paso previo a publicar una campaña con presupuesto de una categoría sin comisión (Sprint 5.18a3, decisiones 138 a 143): espera sin cobrar, fuera del portal y sin editarse, hasta 5 días, la decisión del Super-Admin. Aprobada, se publica con el sello; rechazada con un motivo de la lista cerrada, vuelve al Estudio; sin respuesta, se publica sola, sin sello. En código, `ExemptCampaignReview`. |
| **Destino declarado** | Lo que la entidad dice de una campaña al 0 % al enviarla a revisión: a qué va el dinero (de una lista cerrada), a quién se pagará y, si es una actividad, su fecha, con el compromiso de quien firma de destinarlo solo a eso. Ya no cambia al publicarse. |
| **Justificante del destino** | Documento opcional de una campaña al 0 % (presupuesto, reserva o carta de la ONG) que adelanta su revisión. Privado: lo ven quienes firman y el Super-Admin. No es el justificante, también opcional, de la liquidación. |
| **Campañas al 0 % del curso** | Cuántas campañas de categoría al 0 % puede publicar una entidad por curso escolar: 3 por defecto, ajustable para todas y para una (Sprint 5.20a2, decisiones 166 y 169 a 171). La plaza se ocupa al enviarla a revisión y se libera si se rechaza, se retira, se descarta su borrador o se devuelve. Sin plaza, la campaña se publica con la comisión de su tramo. |
| **Sello «Causa solidaria revisada por KORUM»** | Marca de la ficha, la tarjeta, el cartel y la tarjeta de WhatsApp de una campaña al 0 % que el Super-Admin aprobó de forma expresa. Dice que se revisó, nunca que se garantiza. |
| **Condiciones económicas aceptadas** | Lo que la persona firmante que publica una campaña, un evento o una venta de vales acepta con su casilla: en euros, la comisión (o los Gastos de gestión digital), el mantenimiento, la pasarela y el total que retiene KORUM. Lo publicado las conserva hasta el final, aunque cambien las tarifas (Sprint 5.18). |
| **Tarifas vigentes desde** | Fecha del último cambio de las tarifas generales, que la página de precios enseña. Un cambio vale al momento para lo que se publique desde entonces. |
| **Reto colectivo** | Premio para un curso o equipo si suma un número de familias. Siempre en positivo. |
| **Placa conmemorativa** | Reconocimiento físico opcional del logro, independiente del reto. |
| **Quórum** | Número mínimo de firmas verificadas (`minVotes`) para que una idea pase a la doble firma. |
| **Fase 0** | Moderación previa de una idea antes de hacerse pública. |
| **Alias `#FAM-XXXX`** | Identificador privado de la familia que propone una idea. |

## Dinero

| Término | Significado |
| :--- | :--- |
| **Céntimos y bps** | Todo importe en céntimos enteros (`2500` = 25,00 €); todo porcentaje en puntos básicos (`100` = 1 %). |
| **Libro mayor** | Registro contable de doble partida: **asientos** (`LedgerJournal`) formados por **apuntes** (`EscrowLedgerEntry`) en los que cargos y abonos suman igual. |
| **Paycomet** | Entidad de pago que cobra, retiene, reparte y devuelve el dinero. KORUM no custodia fondos. |
| ***Split transfer*** | Reparto de Paycomet desde el saldo cobrado a la cuenta destino de una entidad. Solo dentro de los **90 días** siguientes al cobro. |
| **KYB** | Verificación de la entidad titular antes de cobrar: CIF, estatutos o escrituras, DNI de quien la representa y certificado de titularidad de su cuenta (más la acreditación de la Ley 49/2002 si la declara). Se suben en *Ajustes* del panel y se envían a revisión. |
| **Estudio de edición** | Pantalla de la entidad (`/panel/{slug}/estudio`) donde diseña una campaña de presupuesto o de taquilla (la rifa se retiró en el Sprint 5.12a; la venta de vales llega en el 5.14), ve la pizarra TCO en vivo y la publica con confirmación. |
| **Plantilla de campaña** | Punto de partida del Estudio (confort, patio, excursión, becas, festival…; la de rifa se retiró en el Sprint 5.12a): rellena título, descripción y categoría, nunca el presupuesto de un proveedor. |
| **Cartel A4 con QR** | Hoja imprimible de una campaña que está recaudando, con QR real hacia su ficha pública, título y mensaje de la entidad y la dirección escrita. |
| **TCO / pizarra TCO** | Desglose interno del coste total de una campaña en el Estudio (5 líneas en `BUDGET`). |
| **Desglose de 4 líneas** | Versión pública del presupuesto, que suma exactamente la meta. |
| **Importe exento** | Cupo anual sin comisión (`exemptLimitCents`, 1.000 € por defecto). |
| **Medallas y becas** | Bronce, Plata y Oro según las campañas con presupuesto conseguidas y liquidadas en el curso; cada una amplía el importe exento con su beca. Suben solas al liquidar, con la diferencia de beca al momento, y nunca bajan (Sprint 5.18a). |
| **Parte de la exención** (`ExemptionLot`) | Cada importe sin comisión con su propio plazo (Sprint 5.18a2): el exento del curso (desde el 1 de septiembre o el alta), la beca del curso y la diferencia de cada subida de medalla (desde la subida). Vale 3 meses por defecto; basta con publicar antes; lo que caduca no vuelve. |
| **Tope de descuento por campaña** | Lo máximo que una campaña usa sin comisión: el menor entre un porcentaje de lo que recibe la entidad y un importe (50 % y 1.500 € por defecto, Sprint 5.18a2). Lo que sobra queda para la siguiente. No se aplica a las categorías al 0 %. |
| **Comisión por tramos** | Porcentaje de KORUM sobre el resto sujeto (`t1`/`t2`/`t3`). |
| **Mantenimiento ("La Baza")** | Cuota opcional por campaña con tope anual que se desactiva sola al alcanzarse. |
| **Meta máxima** | La meta más alta con la que se puede publicar una campaña, una taquilla o una venta de vales (Sprint 5.18b, decisiones 77 y 146). La fija el Super-Admin, global (`GlobalConfig.maxGoalCents`) o de una entidad (`Organization.maxGoalCents`, que manda si existe); vacías, sin límite. No es una tarifa. Interno: `GOAL_ABOVE_CAP`. |
| **Aportación voluntaria a KORUM** | Importe opcional que la familia puede añadir para sostener la plataforma (`guaranteeContributionCents`; sugerido por `fullIntegrityCheckCents`). Check **desmarcado** por defecto. Nunca "propina". |
| **Gastos de gestión digital** | Importe por entrada o, en los vales, por compra (la papeleta de rifa se retiró en el Sprint 5.12a) que cubre la pasarela y el servicio en taquilla. Nombre exacto obligatorio. Si no dejan margen positivo sobre el cobro de PAYCOMET, la taquilla o venta de vales no se publica (Sprint 5.18b, decisiones 74 y 147; interno: `GATEWAY_NOT_COVERED`); el margen se mide sin su IVA (Sprint 5.20a, decisión 164). |
| **IVA incluido (base y cuota)** | La comisión por tramos, el mantenimiento, la línea de la pasarela que KORUM retiene al liquidar (en las campañas con presupuesto publicadas desde el Sprint 5.20a2, el coste de PAYCOMET con su IVA encima, decisión 173), los Gastos de gestión digital y la gestión de Mi Hucha llevan el 21 % de IVA **dentro** del importe que se muestra: la **cuota** es `Math.round(importe × 21 / 121)` y la **base**, el resto, que es lo que KORUM ingresa. Nadie paga más, salvo la línea de la pasarela de las campañas con presupuesto publicadas desde el Sprint 5.20a2 (decisión 173). En el libro mayor cada uno va partido en su cuenta de ingreso (base) y `TAX_PAYABLE_VAT` (cuota), y el BI y las alertas cuentan la base (Sprint 5.20a, decisiones 21 y 161 a 164). La aportación voluntaria no lleva IVA; la gestión de comercios lo lleva encima. |
| **Matching 2x** | Bolsa de un comercio que duplica las donaciones de las familias hasta agotarse. |
| **Comercios amigos** | Patrocinadores locales por categoría ORO, PLATA o BRONCE. El 100 % va a la iniciativa; el fee se cobra encima. |
| **`CREDIT_POOL`** | Bolsa donde espera (retenido en Paycomet) un patrocinio cuya campaña falló o una renovación, mientras no hay campaña a la que llevarlo; plazo limitado por la ventana de 90 días. Al vencer (día 70 desde el cobro como mucho) no se devuelve al comercio: pasa al Fondo de actividades de la entidad. |
| **Fondo de actividades** | Dinero de comercios admitidos que no se pudo llevar a ninguna campaña antes de que venciera su bolsa (Sprint 4.2f). Es de la entidad para sus actividades; lo liquida a su cuenta con un destino escrito, doble firma y justificante en PDF, antes de los 90 días de Paycomet. |
| **Auto-Impulso** | Aportación de KORUM para completar una campaña cuando es rentable hacerlo. Siempre asentada. **Decidido (Sprint 5.21):** siempre visible y sin importe, solo en campañas con presupuesto; es un gasto promocional de KORUM que se compensa cobrando de menos en el reparto. Hasta entonces, su visibilidad pública la decide el Super-Admin. |
| **Retorno negativo** | Campaña en la que KORUM pierde dinero por algo que se corrige con precios: su neto es negativo sin contar la cuota de IVA de la línea de la pasarela que KORUM asume (`netRevenueCents + assumedGatewayVatCents < 0`; Sprint 5.20a, decisión 165), ni la pasarela que KORUM decide cubrir (`+ coveredGatewayCents`; Sprint 5.20a2, decisión 174), salvo en una campaña que no se consigue, donde la pasarela pagada es el coste de devolver. |
| **IVA de PAYCOMET encima** | Desde el Sprint 5.20a2 (decisión 173), la línea de la pasarela de toda campaña con presupuesto nueva es el coste estimado de PAYCOMET más su 21 % encima, antes del redondeo al euro (una excursión de 690 € al 0 % pide 702 € en vez de 700 €). Así KORUM ni gana ni pierde con PAYCOMET (salvo los céntimos del redondeo al euro, que siguen siendo parte de la línea, como siempre). Lo publicado antes conserva su línea (`Initiative.gatewayVatOnTop`). |
| **Coste de PAYCOMET propio** | Porcentaje y fijo por cobro de una entidad concreta, que el Super-Admin pone en su ficha 360º en lugar del general (Sprint 5.20a2, decisiones 167 y 172). Vale en todo lo suyo: la línea de la pasarela, el margen de sus entradas y vales, el coste de cada cobro y el BI. Es una tarifa: se avisa a quienes firman. |
| **Cargo a la entidad por las devoluciones que provoca** | Lo que la entidad paga a KORUM, con su IVA, cuando cancela o cambia la fecha de un evento o de una venta de vales, acorta la validez de unos vales o alguien devuelve sus vales en 14 días: la gestión devuelta (IVA dentro) y el coste de PAYCOMET de lo devuelto y de cada devolución (IVA encima; en una devolución de solo una parte, el fijo entero y el porcentaje en proporción). Las familias recuperan siempre el 100 %. Uno por venta (`EntityRefundCharge`, referencia `CD-n`, con su factura completa): se descuenta de la liquidación de esa venta y lo que no cubre queda como **deuda de la entidad** (`ORG_CHARGES_RECEIVABLE`), que se ve en Liquidaciones y se cobra como las demás deudas (Sprint 5.20c). Si se lleva toda la venta, la plataforma la cierra sola, sin firmas (**venta cerrada por el cargo**). Nunca si cancela KORUM por una suspensión (Sprint 5.20b2, decisiones 63, 69, 70, 179, 180 y 184 a 186). |
| **KORUM cubre la pasarela** | Decisión del Super-Admin, campaña a campaña y con su explicación, de que KORUM pague PAYCOMET (Sprint 5.20a2, decisión 174): la meta no cambia y, al liquidar, la entidad recibe también la línea de la pasarela. Solo en una campaña con presupuesto recaudando o conseguida, sin liquidación pedida y que no se haya rehecho por votación (ni en una publicada antes con «KORUM asume la pasarela» fuera de su meta, que KORUM sigue pagando: `LINE_OUTSIDE_GOAL`); se avisa a quienes firman. No enciende el 🚨, salvo en una campaña que no se consigue; y cubre la pasarela de la meta y la de lo recaudado de más, no la de Mi Hucha ni la de los comercios, que pagan sus gestiones. Si deja de cubrirla, la de los pagos por encima de la meta hechos mientras la cubría la sigue pagando KORUM. |
| **Salud de precios** | Comprobación (`evaluatePricingHealth`) que avisa al Super-Admin con `❗` / `⚠️` cuando una regla de precio pierde dinero o es incoherente. Nunca bloquea: el Super-Admin ajusta o acepta y registra. |
| **Modo de tramos (`FLAT` / `MARGINAL`)** | `FLAT`: el tramo se elige por el importe total y se aplica a todo lo sujeto (con efecto escalón). `MARGINAL`: cada tramo grava solo su porción. |
| **Tareas externas aplazadas** | Gestiones con terceros (Paycomet, abogado, asesoría fiscal, proveedor Veri\*factu) que el promotor ha dejado para más adelante; bloquean el cobro de dinero real, no la construcción. |
| **6 fuentes de ingresos** | Aportación voluntaria, comisión por tramos, fee de comercios, gastos de gestión digital, mantenimiento y gestión de recargas de la Hucha. |
| **Real frente a proyectado** | Ingresos ya asentados en el libro mayor frente a los previstos si las campañas llegan al 100 %. |
| **Mi Hucha** | Área de la familia para aportar de forma recurrente. Modos: `DISABLED` (así sale en el lanzamiento, Sprint 5.15) y `PLEDGE` (aportación mensual programada, sin saldo). `REGULATED_WALLET` (monedero con saldo) queda **descartado** y se retira del código en el Sprint 5.24b. |
| **Vale** | Unidad de canje de pago anticipado que vende una entidad, como la ficha de una feria: precio único, sin numerar, en un solo QR con saldo que se gasta en su puesto. No es dinero ni una donación: sin certificado y fuera del Modelo 182. Sus Gastos de gestión digital van por compra, no por vale. Construido en los Sprints 5.14a, 5.14b y 5.14c. |
| **Puesto de canje** | Pantalla del móvil de quien atiende el puesto de una venta de vales (`/panel/{slug}/porteria/{código}`), con el PIN del puesto, que vale hasta que caducan los vales. Solo con red: se lee el QR, se ve cuántos vales quedan y se teclea cuántos se gastan (Sprint 5.14c). |
| **Devolución de lo no gastado** | Lo que vuelve de una compra de vales con algún vale gastado cuando la entidad cancela la venta antes de liquidarla o acorta la validez (decisión 69): la parte de lo pagado (vales y Gastos de gestión digital) que corresponde a los vales sin gastar. Lo gastado se queda y se liquida a la entidad (`PartialRefund`, Sprint 5.14c). |
| **Aportación «sin producto»** | Pago a una venta de vales agotada, si la entidad lo permite, sin recibir vales ni QR. Es una aportación sin certificado, fuera del Modelo 182, con los mismos Gastos de gestión digital; no se ofrece a un colegio con ánimo de lucro (decisiones 64 y 65). Sprint 5.14a. |
| **Modo donación / modo publicidad** | Los dos modos en que una entidad recibe dinero de comercios. *Donación* (por defecto): entra directo, sin moderación, y la entidad puede agradecerlo solo con el nombre. *Publicidad*: la entidad factura con IVA y el comercio recibe distintivo, categoría, ventaja y cartel. Sprint 5.16. |
| **Gestión (de comercios)** | Comisión de KORUM sobre la aportación de un comercio, con un porcentaje para cada modo. Sustituye a «gestión publicitaria» en el Sprint 5.16. |
| **Regla de los 14 días** | Plazo único de las devoluciones automáticas cuando quien debe decidir calla o cuando una persona se arrepiente de un pago que no es una donación (Regla 02 §12). |
| **Entrega automática** | Reparto que la plataforma hace sola a la cuenta verificada de la entidad cinco días antes de que venza la ventana de 90 días del cobro más antiguo de una campaña conseguida: todo el dinero de la campaña de una vez (decisión 148), sin firmas, sin la casilla del destino y sin justificante, que no se piden después. Vale para toda iniciativa conseguida y para todo lo disponible del Fondo de actividades. Queda marcada (`autoDeliveredAt`) en el panel, la consola, el expediente y el justificante del Fondo. Si algo la impide (documentos sin verificar, suspensión, un plazo de devolución abierto…), no sale nada y la consola abre la alerta crítica `AUTO_DELIVERY_BLOCKED`. Construida en el Sprint 5.19a2. |
| **Contracargo en revisión / caso de contracargo** | Lo que el banco retira de un pago cuando el dinero ya no estaba en la hucha (liquidado a la entidad, o ya devuelto): no se descuenta a la entidad ni lo asume KORUM al momento, sino que queda en `CHARGEBACKS_IN_REVIEW` y abre un caso (`ChargebackCase`, referencia `CB-N`) que el Super-Admin discute a través de PAYCOMET y cierra como **disputa ganada**, **lo asume KORUM** o **se reclama a la entidad** lo que llegó a la campaña, que queda como su deuda (`ORG_CLAIMS_RECEIVABLE`; Sprint 5.19b, decisiones 53 y 153 a 159). |
| **Deuda de la entidad (`DE-n`)** | Lo que una entidad debe a KORUM: el cargo por las devoluciones que provocó y su venta no cubrió, o lo reclamado al cerrar un contracargo. Nace sola, con su referencia `DE-n` y un aviso por email a quienes firman y al email general; se paga **descontándose sola de sus liquidaciones** (el pago desde el panel llega en el Sprint 5.20c2). La base no deja editarla ni borrarla: solo baja con movimientos, cada uno con su asiento (Sprint 5.20c, decisiones 189 a 194). |
| **Etapa de una deuda** | Cómo está una deuda y, por tanto, cuánto se descuenta de cada liquidación: **en plazo** (los 30 días desde el aviso: la deuda entera si no pasa de 100 € o del 25 % de lo que recibe la entidad, y si no lo mayor de los dos), **vencida** (igual con el 50 %; no deja publicar nada nuevo) y **se cobra entera** (pasados 60 días desde el aviso, más los que se haya ampliado el plazo: toda, aunque sea todo lo que recibe; la consola avisa al Super-Admin). Si la entidad debe varias, la etapa del cobro la decide la más antigua. Los valores, en el motor de reglas (Sprint 5.20c, decisiones 190 a 192). |
| **Liquidación cerrada por la deuda** | La que la deuda de la entidad se lleva entera: no queda nada que entregar y la plataforma la cierra sola, sin firmas (`closedByDebtAt`), como la venta cerrada por el cargo (Sprint 5.20c, decisión 191). |
| **Devolución parcial retenida** | Lo no gastado de unos vales, o la gestión de Mi Hucha, que se iba a devolver y no se envía porque a su cobro le llegó un contracargo o una devolución por otro importe (o la liquidación ya repartió el cobro): espera a que el Super-Admin la revise con PAYCOMET y la **libere** (se envía) o la **anule** (vuelve a la campaña con su contra-asiento y el aviso de PAYCOMET se asienta a la vez); mientras tanto, la campaña no se liquida (Sprint 5.19c, decisión 156). En código, `PartialRefund` en `ON_HOLD`. |
| **Justificante de una liquidación** | Documento que la entidad puede adjuntar al pedir una liquidación (factura, proforma, albarán u otro). Es opcional y por transparencia (decisión 149, Sprint 5.19): lo ven quienes firman y, si se adjunta, forma parte de lo firmado. |
| **Compromiso de destino** | Casilla obligatoria con la que quien publica una campaña, un evento o una venta de vales se compromete, en nombre de la entidad, a destinar lo recaudado solo a lo que describe (decisión 150), y con la que quien pide una liquidación confirma que ese dinero va a eso (decisión 149). Sprint 5.19. |
| **Sesión** | Trabajo del plan que no escribe código de la aplicación (textos legales, decisiones, revisión crítica, maquetas, revisión de nativo). |
| **`JET-ID`** | Tokenización de tarjetas de Paycomet para cobros recurrentes sin guardar el número de tarjeta. |

## Seguridad, fiscalidad y privacidad

| Término | Significado |
| :--- | :--- |
| **Email canónico** | Email normalizado (sin `+alias` ni puntos de Gmail) para impedir firmas múltiples. |
| **Regla padre/madre** | Hasta 2 cuentas familiares por dispositivo cuentan como verificadas; la 3ª, como sospechosa. |
| **Candado semántico** | Bloqueo de categorías exentas cuando el texto describe obras o equipamiento (expresiones con límites de palabra). |
| **QR HMAC** | Código de entrada firmado que no se puede falsificar ni reutilizar. |
| **Ley 49/2002 (`ley49`)** | Régimen fiscal del mecenazgo. Solo con `ley49VerifiedAt` se emiten certificados fiscales y el Modelo 182. |
| **Modelo 182** | Declaración informativa anual de donativos a la AEAT. |
| **Justificante nominativo** | Documento de la aportación sin efectos fiscales (entidades sin Ley 49/2002). |
| **Factura completa** | Factura de KORUM con los datos del destinatario (razón social, NIF y domicilio fiscal): a la entidad, una por liquidación, por todo lo que KORUM retiene (comisión, mantenimiento y pasarela, cada uno en su línea); al comercio, por su gestión. Serie `FAC` (Sprint 5.20b). |
| **Factura simplificada** | Factura de KORUM sin datos de quien compra, por los Gastos de gestión digital de una entrada o de unos vales, o por la gestión de Mi Hucha. Va dentro del email del recibo, con «IVA incluido» y un enlace al PDF. Serie `FS` (Sprint 5.20b). La aportación voluntaria no se factura. |
| **Rectificativa** | Factura que corrige otra y dice cuál: por diferencias, en negativo, cuando se devuelve lo facturado (series `REC` de una completa y `RFS` de una simplificada). Una factura emitida nunca se cambia ni se borra (Sprint 5.20b). |
| **Domicilio fiscal de la entidad** | Calle y número del titular, que exige la factura completa (decisión 183). Se escribe en el alta o en *Ajustes* y es obligatorio para enviar los documentos a verificar; si falta, la liquidación sale igual y la consola avisa. |
| **Veri\*factu** | Sistema de la AEAT para facturas verificables (huella encadenada y QR). KORUM factura a través de un proveedor homologado. |
| **HMAC** | Huella con clave de un dato (NIF, IP) que permite buscarlo sin guardarlo en claro. |
| **EIPD** | Evaluación de impacto en protección de datos. |

## Método de trabajo

| Término | Significado |
| :--- | :--- |
| **Sprint** | Unidad de entrega del plan (`4–8` archivos con sus tests). |
| **5 puertas** | Invariantes y tipos · tests unitarios · auditoría *War Room* · navegador real · no regresión. |
| ***War Room*** | Subagentes auditores independientes (financiero, seguridad y legal, experiencia, QA). |
| **Constructor (*builder*)** | Subagente que escribe el código de un sprint. |
| **Bitácora** | [BITACORA_SPRINTS.md](BITACORA_SPRINTS.md): estado y traspaso entre sesiones y modelos. |
| **Ancla** | Texto exacto (`id="..."` o `function ...`) para localizar un bloque del prototipo. |
