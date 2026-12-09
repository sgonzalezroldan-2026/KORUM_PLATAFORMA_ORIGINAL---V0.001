# Experiencia de producto · KORUM v8.5

> Documento que manda en **cómo se vive** KORUM: recorridos, momentos de celebración, emails, estados de pantalla, animaciones, accesibilidad, idiomas, tono y métricas. Lo que la app **hace** está en el [PRD](PRD_3_ENTORNOS_KORUM.md); cómo se **ve**, en la [skill de marca](../.agents/skills/korum-brand-design-system/SKILL.md).
>
> **Decisiones del promotor del 2026-11-17 al 2026-11-19, pendientes de construir salvo las que ya dicen que están construidas.** **Las rifas se retiraron** (papeletas, sorteo, acta y ronda extra) en los Sprints 5.12a y 5.12b, y llegan los **vales** en el 5.14. Sus recorridos y emails se retiraron con ellas. **Zona de pago:** casilla obligatoria de aceptación junto al botón, con una ventana que resume las condiciones (decisión 48); las condiciones completas viven en su página y el resumen llega en el recibo, que incluye la factura simplificada (5.15 y 5.20b). **Emails nuevos:** fecha exacta de devolución el día en que vence una campaña (5.17), cancelación y cambio de fecha de un evento con enlace de devolución (**construidos en el 5.13**; §4), compra, recordatorio y canje de vales (5.14), cambio de tarifas (5.18), avisos de moderación y de factura a comercios (**construidos en el 5.16c**) y aviso de cada liberación con firma única (**construido en el 5.19**; §4). **Auto-Impulso:** la ficha y el email lo dicen siempre, sin importe (5.21). **Métricas del §9:** se conectan en el Sprint 5.26. **Mensaje de valor de la landing** (5.29): «entras gratis, te vas cuando quieres y solo pagas cuando obtienes resultados». Hasta el sprint indicado, lo que sigue describe lo que el código hace hoy y **no se adelanta la regla nueva**. Lista completa en [CUMPLIMIENTO §8](CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) (decisiones 21 a 67); orden y fichas en el [plan](PLAN_IMPLEMENTACION_ATOMICO.md).

---

## 1. Principios

1. **Diez segundos para aportar.** Desde que se abre el checkout hasta que se confirma el pago con Bizum: ≤ 10 s y ≤ 3 toques.
2. **Confianza cálida.** El dinero se explica con claridad (a dónde va, qué pasa si no se llega) y con orgullo de comunidad, nunca con jerga financiera.
3. **Celebrar, nunca culpabilizar.** Se celebra cada aportación y cada logro; jamás se señala a quien no aporta (Regla 03 §6).
4. **Cada pantalla tiene una siguiente acción** obvia, también cuando está vacía o hay un error.
5. **Móvil, accesible y en tu idioma** desde el primer día: castellano, catalán e inglés.

---

## 2. Personas

| Persona | Contexto | Qué necesita | Qué le hace desconfiar |
| :--- | :--- | :--- | :--- |
| **Laura, madre (38)** | Recibe el enlace en el grupo de WhatsApp de 3ºB. Móvil, prisa, Bizum. | Entender en 5 s qué se pide y pagar en 10. | Formularios largos, crear cuenta, letra pequeña. |
| **José, abuelo (68)** | Le reenvían el enlace; dona con tarjeta. | Letra legible, botones grandes, un recibo claro. | Pasos confusos, ventanas emergentes. |
| **Marta, presidenta del AMPA (44)** | Voluntaria con poco tiempo; firma desde el móvil. | Saber qué falta por hacer y firmar en 30 s. | Responsabilidad legal poco clara, papeleo. |
| **Carlos, director del centro (55)** | Prudente; le preocupa la imagen del colegio. | Control, transparencia y que nadie se sienta presionado. | Que parezca un negocio o un banco. |
| **Jordi, tesorero del club (50)** | Lleva las cuentas de un club de base. | Conciliación clara, entradas sin efectivo. | Comisiones ocultas. |
| **Pilar, comercio del barrio (47)** | Panadería o clínica dental cercana. | Visibilidad entre familias y factura al momento. | Pagar sin ver retorno. |
| **Álex, voluntario de portería (35)** | En la puerta de la fiesta, con su móvil y mala cobertura. | Verde o rojo, grande y al instante. | Apps que instalar, contraseñas. |

---

## 3. Recorridos y sus momentos *wow*

| Recorrido | Objetivo | Momento *wow* |
| :--- | :--- | :--- |
| **Familia desde WhatsApp** → ficha → checkout → pago | ≤ 60 s en total; ≤ 10 s el pago | La barra de progreso **sube en directo** con su aportación, mensaje *"¡Sois 165 familias!"* y tarjeta lista para compartir con su curso. |
| **Cofirmante** recibe *"Marta ha firmado, falta tu firma"* → enlace → código → firma | ≤ 30 s | Sello *"APROBADO"* que se estampa con una animación de tampón. |
| **Entidad nueva**: alta → primera campaña con plantilla → publicar | ≤ 5 min hasta tener campaña lista (el KYB se completa antes de cobrar, sin bloquear el borrador) | Vista previa instantánea de **su** tarjeta de WhatsApp y de **su** cartel A4 con QR, con el texto del mensaje para el grupo ya escrito. |
| **Comercio**: patrocinio → factura → directorio | ≤ 2 min | Email *"Ya eres Comercio ORO de CEIP Cervantes"* con un **cartel para su escaparate** ("Comercio amigo de…") en PDF. |
| **Portería**: PIN → escanear | ≤ 0,5 s por entrada | Pantalla entera en verde o rojo, sonido y vibración; contador de aforo en vivo. |
| **Logro**: campaña al 100 % → obra → fotos | Aviso en ≤ 1 min tras el último pago | Email *"¡Lo hemos conseguido!"* a todas las familias y, semanas después, *"Mirad cómo ha quedado"* con el **Antes y Después**. |
| **Campaña que no llega** | Reembolso automático, sin gestiones | Mensaje cálido: *"Esta vez no ha sido posible. Te hemos devuelto el 100 %. ¡Gracias por intentarlo con nosotros!"* |
| **Super-Admin** por la mañana | 2 min para saber cómo va todo | Panel con alertas priorizadas (💎, 🚨, conciliación, firmas atascadas, ventanas de 90 días). |

---

## 4. Catálogo de emails y notificaciones

**Estado tras el Sprint 2.6:** implementadas y en es/ca/en las plantillas `auth.magicLink`, `auth.otp`, `auth.invitation` (Sprint 3.2), `contribution.receipt`, `ticket.pass`, `gate.pinRevoked`, `initiative.goalReached`, `initiative.expired`, `refund.issued`, `doubleCheck.pending`, `split.windowExpiring`, `split.windowExpired`, `sponsor.renewalNotice`, `tax.certificateReady`, `model182.reminder` y `privacy.inactivityNotice`. El resto (`initiative.achievementPhotos`, `payout.executed`, `sponsor.welcome` (Sprint 4.2b: con los enlaces del justificante y la factura), `sponsor.creditPool`, `pledge.*`, `org.kybStatus`, `support.reply`) se añade al catálogo en el sprint que escribe ese mensaje. **Sprint 3.7:** `tax.certificateReady` ya lo escribe la tarea del 2 de enero (`MODEL182_REMINDER`), y `privacy.exportReady` no se usa: la exportación se descarga al momento desde *Mi cuenta*, sin enlace por email (DECISIONES_TECNICAS §2.5). **Sprint 3.8:** `pledge.charged` (sustituye al recibo genérico en cada mes de Mi Hucha: mes N de M, donación, gestión y total), `pledge.skipped` y `pledge.failed`, en es/ca/en. **Sprint 4.2a:** `idea.quorumReached` e `idea.centerReplied`, en es/ca/en. **Sprint 4.2e:** `signer.handover`, en es/ca/en. **Sprint 4.2d:** `sponsor.renewalNotice` con el enlace de pago, `sponsor.renewalLink` (el día que vence), `sponsor.renewed`, `sponsor.reassigned` y `sponsor.creditPool`, en es/ca/en. **Sprint 4.2f:** `sponsor.renewalInvite`, `sponsor.toEntityFund`, `sponsor.awaitingDecision`, `activityFund.received`, `activityFund.reminder`, `activityFund.paid` y `sponsor.lateReceived`, `sponsor.renewed` con el aviso de pago encadenado, y `doubleCheck.pending` para la liquidación del Fondo, en es/ca/en. **Sprint 4.4a:** `payout.executed`, `payout.changed`, `initiative.goalReachedSupporter` e `initiative.achievementPhotos` (estos dos, a quienes donaron, por lotes y una vez por persona), en es/ca/en. **Sprint 4.4b:** `initiative.expiredDecided` e `initiative.resizeClosed` (a quienes firman), `initiative.resizePoll` (el email con el enlace personal de voto), `initiative.resizeResult` e `initiative.refundingSupporter` (a quienes donaron, por lotes y una vez por persona), en es/ca/en; `initiative.expired` lleva ya a *Campañas vencidas*. **Sprint 5.2:** `org.kybStatus` (verificados, con lo que pasa con la Ley 49/2002, o devueltos con la nota de qué corregir, sin datos personales), en es/ca/en. **Sprint 5.5b:** `expired.decisionReminder` (recordatorio escalado de una campaña vencida sin decidir); `initiative.goalReachedSupporter` elige su texto con el estado de la campaña al enviarse; `initiative.resizePoll` también sale cuando quien donó pide su enlace otra vez desde la página de la votación; en es/ca/en. **Sprint 5.13:** `event.dateReached` (a quienes firman: el evento llegó a su fecha y ya se liquida por lo vendido, o se cerró sin ventas), `event.changed` (a quienes firman: una de ellas canceló el evento o cambió su fecha), `event.cancelledBuyer` (a quien compró: se devuelve el 100 %, una vez por persona) y `event.rescheduledBuyer` (a quien compró antes del cambio: la fecha nueva y su enlace personal para recuperar el 100 % durante 14 días, que lleva a `/{entidad}/entrada/devolucion`) y `gate.refundedPassUsed` (a quienes firman: una entrada que la portería leyó sin cobertura se devolvió después), en es/ca/en. **Sprint 5.14b:** `voucher.pass` y `voucher.noProductReceipt`, en es/ca/en. **Sprint 5.10a:** `legal.changeNotice` (a quienes firman: una versión nueva de las condiciones para entidades o del contrato de encargo, con la fecha desde la que se les aplica, 30 días después o, si es un cambio urgente de proveedor, desde hoy; lo envía KORUM, no la entidad), en es/ca/en. **Sprint 5.10b:** `account.emailChangeCode` (el código al email nuevo de una cuenta), `account.emailChanged` (el aviso al email antiguo) y `legal.privacyChange` (cambio importante de la política de privacidad, a todas las cuentas verificadas), en es/ca/en. **Sprint 5.15:** `pledge.cancelled` (KORUM cancela una aportación mensual: por el email de desistimiento de la persona o porque Mi Hucha deja de estar disponible, con la gestión devuelta si toca) y `pledge.termsChange` (versión nueva de las condiciones de la aportación mensual, que se aplica a los 30 días), en es/ca/en; el recibo de la donación, el pase de entradas, el de vales y el primer mes de Mi Hucha llevan además lo que aplica y la versión de las condiciones aceptadas, y `refund.issued` tiene su variante para la gestión de Mi Hucha devuelta. **Sprint 5.19c:** `pledge.feeRefundCancelled` (a la familia que canceló Mi Hucha en sus 14 días cuando KORUM anula la devolución retenida de su gestión porque ya recuperó el cobro entero, gestión incluida, con su tarjeta o por una devolución: no tiene que esperar otra; lo envía KORUM; decisión 160), en es/ca/en.

Reglas: solo emails **transaccionales** por defecto (los comerciales exigen consentimiento); remitente *"{Entidad} vía KORUM"*; idioma de la persona; versión HTML y de texto; botón principal único; sin adjuntos pesados (enlaces de descarga). WhatsApp se usa **solo para compartir enlaces** (`wa.me`); no se envían mensajes automáticos por WhatsApp.

**Factura simplificada dentro del recibo (Sprint 5.20b):** `ticket.pass`, `voucher.pass`, `voucher.noProductReceipt`, `pledge.charged` y `refund.issued` llevan, antes del pie, un bloque «Tu factura simplificada» con el número, la fecha, la gestión de KORUM («IVA incluido»), la base, la cuota, lo rectificado por devoluciones y quién la emite, y el enlace «Descargar la factura en PDF», que abre sin cuenta. Si aún se está preparando, lo dice y deja el mismo enlace. Un solo email y sin adjuntos; la aportación voluntaria no se factura.

| `templateKey` | Cuándo | A quién | Contenido y botón |
| :--- | :--- | :--- | :--- |
| `auth.magicLink` / `auth.otp` | Al iniciar sesión | Persona | Enlace o código, caducidad visible |
| `auth.invitation` | Al dar de alta una entidad (cofirmante) o el primer Super-Admin | Persona invitada | Enlace de un solo uso (72 h) para crear la contraseña; recuerda que después se activa la verificación en dos pasos |
| `contribution.receipt` | Pago confirmado | Donante | Importe, iniciativa, titular legal que recibe, qué pasa si no se llega; *Ver la iniciativa* |
| `ticket.pass` | Entrada comprada | Comprador | QR adjunto, número de serie, fecha y lugar; *Ver mi entrada* (el calendario va como `.ics` adjunto) |
| `voucher.pass` | Vales comprados (Sprint 5.14b) | Comprador | QR adjunto (uno por compra), número de serie, cuántos vales, hasta cuándo se gastan y la devolución de 14 días si no se gasta ninguno; *Ver mis vales*. Nunca dice «saldo» |
| `voucher.saleClosed` | La venta de vales llega a su cierre (Sprint 5.14c) | Quienes firman | Con algo vendido, cuántos vales y lo recaudado, y que se liquida por lo vendido cuando pasen los 14 días de devolución; sin nada, que se ha cerrado sin dinero. Botón a «Liquidaciones» o al panel |
| `voucher.changed` | Una persona firmante cancela la venta o cambia sus fechas (Sprint 5.14c) | Quienes firman | Cancelación (antes de liquidar, la plataforma devuelve lo no gastado; después, responde la entidad) o las fechas nuevas. Botón a «Taquilla y portería» |
| `voucher.cancelledBuyer` | La entidad cancela la venta (Sprint 5.14c, decisión 69) | Quien tiene vales sin gastar (una vez por persona) | Que sus vales ya no se gastan; antes de liquidar, que se le devuelve solo lo no gastado (más «Devolución realizada» por cada devolución); ya liquidada, que se lo pida a la entidad, con el botón a su página de ayuda |
| `voucher.validityChanged` | La entidad alarga o acorta la validez (Sprint 5.14c) | Quien tiene vales sin gastar (por compra) | La fecha nueva y, si se acortó, hasta cuándo puede recuperar lo no gastado. Botón a sus vales |
| `voucher.expiryReminder` | Faltan 7 días o menos para que caduquen (Sprint 5.14c) | Quien tiene vales sin gastar (por compra) | Hasta cuándo se pueden gastar y que después no valen ni se devuelven. Botón a sus vales |
| `voucher.noProductReceipt` | Aportación «sin producto» confirmada (Sprint 5.14b) | Quien aporta | A cuántos vales equivale, lo que llega a la entidad, los Gastos de gestión digital y el total; que no da vales ni QR, ni certificado fiscal, y que no se devuelve salvo que la entidad cancele la venta |
| `gate.pinRevoked` | 25 intentos fallidos de PIN en un evento | Firmantes (las dos personas) | Que el PIN se ha revocado por seguridad, que las sesiones abiertas siguen, que crear uno nuevo las cierra, y *Crear un PIN nuevo* (lleva a «Taquilla y portería») |
| `initiative.goalReached` | Campaña al 100 %; desde el Sprint 5.17b, una vez al llegar a la meta (sigue abierta) y otra al cerrarse por su fecha o porque la entidad la cierra | Firmantes | Celebración y próximos pasos: hasta cuándo sigue abierta, que lo nuevo va a la reserva adicional y que pueden cerrarla antes; al cerrarse, que ya pueden liquidar (*Ir a Liquidaciones*) |
| `initiative.goalReachedSupporter` | Campaña al 100 % (Sprint 4.4a; por lotes, tarea `SUPPORTER_BROADCAST`) | Quienes donaron (donaciones completadas, una vez por persona) | «¡Lo hemos conseguido!», cuántas aportaciones lo han hecho posible y que el dinero espera en la hucha de la iniciativa hasta la doble firma; *Compartir el logro*. Desde el Sprint 5.17b (decisión 131) añade, si la campaña sigue abierta, hasta cuándo y que lo nuevo va a la reserva adicional del proyecto. |
| `initiative.achievementPhotos` | Campaña cerrada (liquidación hecha) con las dos fotos (Sprint 4.4a) | Quienes donaron (una vez por persona) | «Mirad cómo ha quedado»: Antes y Después; *Ver cómo ha quedado* |
| `initiative.expired` | Vence sin meta | Firmantes | Lo reunido frente a la meta, «las familias ya han dicho cuánto quieren esto» y los dos caminos (proyecto más pequeño o devolver); el último día para decidir y el día en que la plataforma devuelve sola (Sprint 5.17, `R-27`). Sin votación posible, que la devolución ya ha empezado; *Decidir ahora* |
| `initiative.expiredSupporter` | Vence sin meta y aún se puede votar (Sprint 5.17, decisiones 29 y 127; por lotes, una vez por persona) | Quienes donaron | Que la entidad puede proponer un proyecto más pequeño hasta el día anterior y que, si no, ese día se le devuelve todo a su tarjeta o Bizum sin hacer nada (puede tardar unos días en verse); que si hay votación le llegará el enlace; «Gracias por intentarlo con nosotros». Sin importes; *Cómo funciona* (ayuda del portal) |
| `expired.decisionReminder` | Vencida y sin decidir: 7, 3 y 1 días antes de la devolución automática (Sprint 5.17; antes, por la ventana de 90 días) | Firmantes | Hasta qué día se decide y qué día devuelve la plataforma; que aún pueden proponer un proyecto más pequeño o devolver ellos; el último día, «Hoy es el último día para decidir»; *Decidir ahora* |
| `initiative.expiredDecided` (devolución automática) | Nadie decidió en el plazo, o ya no se puede votar (Sprint 5.17) | Firmantes | Que la plataforma ha empezado a devolver el 100 % y por qué; que los comercios siguen su regla; *Ver las campañas vencidas* |
| `refund.issued` | Reembolso ejecutado | Donante | Importe devuelto y medio; plazo bancario orientativo |
| `doubleCheck.pending` | Se pide una firma, o falta la 2ª | Quien debe firmar | Qué se firma, código de 6 dígitos y caducidad; *Firmar ahora* (enlace de un solo uso, con el token en el fragmento `#t=`). Enlace y código se borran del mensaje al enviarse |
| `idea.quorumReached` | Una idea del buzón alcanza el quórum (por una firma, al aprobarla o al revalidar una firma) | Firmantes | Título y código `#FAM-XXXX` de la idea y que hacen falta las dos firmas; *Ir a Aprobaciones* |
| `idea.centerReplied` | La entidad responde en el chat de una idea o la desestima (como mucho uno al día por idea y tipo) | Quien propuso la idea | **Sin el texto del mensaje** (privacidad): que hay un mensaje o una decisión; *Leer en mi cuenta* |
| `signer.handover` | Se propone el relevo de una persona firmante (a quien sale: **aviso, sin pedir su visto bueno**), se completa (a quien sale y a quien sigue) o la entidad pasa a firma única (a la cofirma, que deja el puesto) | Firmantes | **Sin nombres ni emails** (se ven en el panel): qué ha pasado con el puesto; «si no reconoces este cambio, habla con la entidad; el cambio queda registrado»; *Ver el equipo que firma* |
| `payout.executed` | Liquidación hecha (Sprint 4.4a: sale al momento tras la segunda firma) | Firmantes | Referencia `LQ-N`, importe y destino; *Subir las fotos del Después* |
| `payout.changed` | Una liquidación que espera firmas cambia de justificante o de cifras (Sprint 4.4a) | La otra persona firmante | Que sus firmas ya no valen y que revise la liquidación antes de volver a firmar; *Revisar la liquidación* |
| `payout.released` | Con firma única, se aprueba la liquidación de una campaña (Sprint 5.19, decisión 37) | Email general de la entidad, si lo tiene | Importe, campaña, que va a la cuenta de la entidad y quién firmó; por qué lo recibe y qué hacer si no lo esperaba. Sin botón: quien lo lee puede no tener cuenta |
| `activityFund.released` | Con firma única, se aprueba una liquidación del Fondo de actividades (Sprint 5.19) | Email general de la entidad, si lo tiene | Lo mismo, con la referencia `FA-N` |
| `payout.autoDelivered` | La plataforma aprueba sola la entrega de una campaña conseguida que nadie había liquidado, a cinco días del final del plazo de PAYCOMET; sale en ese momento, antes de que termine el envío (Sprint 5.19a2, decisión 148) | Firmantes y email general de la entidad, si lo tiene | Qué ha pasado y por qué, importe, referencia y destino; que no hay nada que firmar ni que justificar, ni ahora ni después, y que los enlaces de una liquidación que esperase firmas ya no sirven. A quien firma, el paso siguiente (las fotos) y *Subir las fotos del Después*; al email general, sin botón y diciendo por qué lo recibe. Sustituye a `payout.executed`, que no se envía después |
| `activityFund.autoDelivered` | Lo mismo con todo lo disponible del Fondo de actividades (Sprint 5.19a2) | Firmantes y email general de la entidad, si lo tiene | Lo mismo, con la referencia `FA-N` y dónde estará su justificante en PDF al terminar el envío. Sustituye a `activityFund.paid`, que no se envía después |
| `chargeback.caseOpened` | Llega el contracargo de un pago de algo ya liquidado y parte de ese dinero llegó a la entidad (Sprint 5.19b, decisión 53) | Firmantes | Que una persona ha reclamado con su tarjeta un pago a la campaña (la fecha en que PAYCOMET confirmó el cobro y lo que de ese pago llegó a la entidad, nunca quién pagó), que no se les descuenta nada, que KORUM lo discute a través de PAYCOMET y cómo ayudar: escribir desde el buzón prioritario del panel citando la referencia `CB-N`. *Escribir a KORUM desde el panel* |
| `chargeback.caseResolved` | El Super-Admin cierra ese caso (Sprint 5.19b) | Firmantes | El resultado (disputa ganada, lo asume KORUM o se os reclama el importe), con su motivo de la lista si se reclama y la explicación de KORUM; al reclamar, que llegará un aviso aparte con el plazo y la forma de pagarlo (condiciones §7.6); siempre, que se puede pedir la documentación en que se apoya la conclusión (condiciones §7.4) y otra revisión desde el buzón prioritario. *Escribir a KORUM desde el panel* |
| `chargeback.caseReviewed` | El Super-Admin revisa, a petición de la entidad, un caso cerrado que se le reclamó (Sprint 5.20c3c, decisiones 218 y 219) | Firmantes y email general | El resultado de la revisión, con la explicación de KORUM: **se mantiene** (la deuda sigue con su plazo y cómo pagarla) o **a vuestro favor** (lo que faltaba se cancela y lo ya pagado lo devuelve KORUM por transferencia a la cuenta verificada, con aviso al hacerla); que ya no se vuelve a revisar desde la plataforma. *Escribir a KORUM desde el panel* |
| `chargeback.reviewReturnSent` | El Super-Admin marca hecha la transferencia de una revisión a favor (Sprint 5.20c3c) | Firmantes y email general | El importe transferido a la cuenta verificada de la entidad, el caso al que corresponde y la referencia de la transferencia, que puede tardar uno o dos días hábiles en verse; si el banco de la entidad ya le devolvió una parte (un contracargo de un pago de esa deuda), lo anunciado y esa parte, para que cuadre. *Escribir a KORUM desde el panel* (no en el email general) |
| `org.generalEmailChanged` | La entidad cambia o quita su email general (Sprint 5.19) | La dirección anterior | Que deja de recibir los avisos de la entidad, entre ellos el de cada liberación con firma única. Sin la dirección nueva |
| `medal.levelUp` | La entidad sube de medalla al terminar de liquidar una campaña con presupuesto (Sprint 5.18a, decisiones 132 y 134) | Firmantes | El nivel nuevo, las campañas del curso que lo han hecho posible, la beca sin comisión que suma (la diferencia con el nivel anterior), hasta qué día vale (Sprint 5.18a2) y la que queda ahora; *Ver el panel*, donde está el kit |
| `exemption.granted` | La entidad consigue su importe sin comisión: al empezar el curso y al darse de alta (Sprint 5.18a2, decisiones 135 y 137) | Firmantes | Cada parte (importe exento del curso, beca de medalla) con su importe y su último día; que basta con publicar antes; que cada campaña usa como mucho una parte; *Preparar una campaña* |
| `exemption.expiringSoon` | Quedan 15 días para que caduque una parte sin usar (Sprint 5.18a2) | Firmantes | Lo que queda de cada parte y el día en que caduca, con la invitación a publicar pronto; *Preparar una campaña* |
| `exemptReview.submitted` | Una campaña al 0 % se envía a la revisión de KORUM (Sprint 5.18a3) | Firmantes | Que KORUM la revisa en un máximo de 5 días, el día en que como muy tarde se publica sola, que mientras tanto no cobra y cómo retirarla para editarla, y la promesa del sello si se aprueba; *Abrir la campaña en el Estudio* |
| `exemptReview.approved` | KORUM aprueba la campaña, pasan los 5 días sin respuesta o, aprobada, no se pudo publicar (Sprint 5.18a3) | Firmantes | Aprobada y publicada con el sello (con la nota de KORUM, si la hay), publicada sola sin sello, o aprobada pero sin publicar con el motivo y cómo publicarla sin volver a revisión; *Ver el panel* o *Abrir la campaña en el Estudio* |
| `exemptReview.rejected` | KORUM no aprueba la campaña (Sprint 5.18a3) | Firmantes | El motivo de la lista y el texto de KORUM, y que sigue en el Estudio sin cobrar: corregirla y reenviarla o pasarla a una categoría por tramos; *Abrir la campaña en el Estudio* |
| `tariff.accepted` | Se publica una campaña, un evento o una venta de vales (Sprint 5.18) | Firmantes | Desde el Sprint 5.19, también el compromiso de destinar lo recaudado solo a lo que describe (decisión 150). Las condiciones económicas que aceptó quien la publicó, en euros: la comisión (o los Gastos de gestión digital por entrada o compra y con todo vendido), el mantenimiento, la pasarela y el total que retiene KORUM, con el día en que se aceptaron, y que se mantienen hasta el final; *Ver la campaña en el Estudio* |
| `tariff.changed` | El Super-Admin cambia tarifas que afectan a la entidad, en el motor de reglas o en su ficha 360º (Sprint 5.18) | Firmantes | Desde qué día, cada tarifa que cambia de cuánto a cuánto, que lo ya publicado conserva lo aceptado y que lo concedido se respeta durante su plazo; *Ver las tarifas vigentes* (o *Abrir el Estudio* si son las propias). Desde el Sprint 5.20a2, también el coste de PAYCOMET propio de la entidad (de antes y de ahora) |
| `gateway.covered` | El Super-Admin decide que KORUM cubra la pasarela de pago de una campaña (Sprint 5.20a2, decisión 174) | Firmantes | Que KORUM paga el coste de PAYCOMET y que al liquidar recibirán también la línea de la pasarela (su importe), y, si recaudan más de la meta, tampoco la pasarela de lo recaudado de más, con la explicación de KORUM, y que la meta y las cuatro líneas del desglose público no cambian; *Abrir la campaña en el Estudio* |
| `gateway.uncovered` | El Super-Admin deja de cubrir la pasarela antes de que se pida la liquidación (Sprint 5.20a2) | Firmantes | Que la línea de la pasarela (su importe) vuelve a retenerse al liquidar, como se publicó, y, si recaudan más de la meta, también la pasarela de lo que se pague por encima de ella desde entonces (la de los pagos hechos mientras KORUM la cubría la sigue pagando KORUM), con la explicación de KORUM; *Abrir la campaña en el Estudio* |
| `split.windowExpiring` / `split.windowExpired` | Faltan 15 días de la ventana de 90 / ha vencido | Firmantes | Qué hacer para liquidar a tiempo y, desde el Sprint 5.19a2, que si está conseguida y nadie la liquida, a cinco días del final la plataforma la entrega sola; *Liquidar ahora* |
| `sponsor.welcome` | Patrocinio confirmado | Comercio | Factura, justificante y cartel de escaparate |
| `sponsor.renewalNotice` | 30 días antes de renovar | Comercio | Importe, fecha y enlace de pago de la renovación |
| `sponsor.renewalLink` | El día que vence el distintivo | Comercio | Enlace de pago (vale 30 días) |
| `sponsor.renewed` | Renovación pagada | Comercio | Vigencia, a qué campaña va (o hasta cuándo espera) y documentos |
| `sponsor.reassigned` | Su dinero pasa a otra campaña | Comercio | Campañas que lo reciben |
| `sponsor.creditPool` | Su dinero espera campaña | Comercio | Plazo y qué pasa al vencer |
| `sponsor.creditPool` | Patrocinio en la bolsa | Comercio | Plazo y opciones |
| `sponsor.renewalInvite` | La entidad le invita a renovar (una vez por año, si no pidió renovar cada año; Sprint 4.2f) | Comercio | Invitación sin compromiso y enlace de pago |
| `sponsor.toEntityFund` | Su bolsa vence sin campaña (Sprint 4.2f) | Comercio | Su aportación pasa al Fondo de actividades de la entidad; por qué no se devuelve |
| `sponsor.awaitingDecision` | Un comercio cobrado espera decisión con la campaña fuera de juego (Sprint 4.2f) | Firmantes | Importe, fecha límite y *Revisar el comercio* (sin su nombre) |
| `sponsor.lateReceived` | Su pago llega con la campaña ya cerrada (Sprint 4.2f) | Comercio | La entidad decidirá; qué pasa si le admite o no |
| `activityFund.received` | Entra dinero en el Fondo de actividades (Sprint 4.2f) | Firmantes | Importe, fecha límite y *Abrir el Fondo* |
| `activityFund.reminder` | Faltan 10 días o menos para el día 90 del primer cobro del Fondo | Firmantes | Importe y fecha límite, y que cinco días antes de ella la plataforma entrega sola todo lo disponible (Sprint 5.19a2) |
| `activityFund.paid` | El Fondo se ha enviado a la cuenta de la entidad | Firmantes | Importe, referencia `FA-N` y *Ver el justificante* |
| `pledge.charged` / `pledge.skipped` | Cobro mensual de Mi Hucha o mes sin iniciativa activa | Familia | A qué iniciativa ha ido; *Pausar o cambiar* |
| `tax.certificateReady` | Enero | Donantes con NIF en entidades con Ley 49/2002 | Descargar certificado |
| `model182.reminder` | 2 de enero | Firmantes de entidades con Ley 49/2002 | Descargar el Modelo 182 |
| `org.kybStatus` | Cambia el estado del KYB | Firmantes | Qué falta o confirmación |
| `legal.changeNotice` | KORUM publica una versión nueva de las condiciones para entidades o del contrato de encargo (también si solo cambia la lista de proveedores) | Firmantes de cada entidad en marcha que leen ese texto en ese idioma | Qué cambia, desde cuándo se aplica (30 días; al momento si es urgente), que pueden irse sin coste u oponerse a un proveedor; *Leer la versión nueva* |
| `privacy.exportReady` | *(no se usa: la exportación se descarga al momento desde Mi cuenta, Sprint 3.7)* | — | — |
| `account.emailChangeCode` | La persona pide cambiar el email de su cuenta en *Mi cuenta* (Sprint 5.10b) | El email **nuevo** | El código de 6 dígitos (10 minutos) y que, si no lo ha pedido, lo ignore; sin botón |
| `account.emailChanged` | Se confirma el cambio de email (Sprint 5.10b) | El email **antiguo** | Cuándo cambió, que ya no se entra con él y, si no fue la persona, el enlace de un solo uso (14 días) para deshacerlo; sin el email nuevo; *No he sido yo* |
| `legal.privacyChange` | Se publica una versión de la política de privacidad marcada como cambio importante (Sprint 5.10b, decisión 90) | Todas las cuentas con el email verificado que leen esa versión | Qué cambia, la versión y cómo ejercer los derechos; *Leer la política de privacidad*. Lo envía KORUM, por lotes |
| `privacy.inactivityNotice` | 3 años sin actividad (`DATA_RETENTION_PURGE`) | Persona | Que su cuenta se suprimirá el día `eraseOn` si no vuelve a entrar, qué se conserva por ley y que basta con iniciar sesión para conservarla; *Entrar en mi cuenta* |
| `support.reply` | Respuesta a un ticket | Remitente | Respuesta y enlace al hilo |

**Sin email, a propósito (Sprint 5.20b2):** el cargo a la entidad por las devoluciones que provoca, la deuda que su venta no cubre y la venta que la plataforma cierra porque el cargo se la lleva entera **no envían email**: se ven en Liquidaciones (tarjeta de la venta, historial y «Cargos por devoluciones», con su factura). La deuda sí avisa desde el Sprint 5.20c (párrafo siguiente). Antes de decidir, «Taquilla y portería» avisa del coste: el importe si se cancela y, si se cambia la fecha o se acorta la validez, lo que costaría cada compra que pidiera su dinero y lo máximo si lo pidieran todas (decisión 186).

**Deudas de la entidad (Sprint 5.20c, decisiones 190 a 194):** cada deuda (`DE-n`) avisa por email a quienes firman y al email general de la entidad (este, sin botón de entrar): al nacer (`debt.created`: cuánto, de dónde sale, el plazo de 30 días y que se descuenta sola de las liquidaciones), a los 15 días, 7 días y 1 día antes del plazo (`debt.reminder`), al vencer (`debt.overdue`: ya no se puede publicar nada nuevo) y el día en que empieza a cobrarse entera (`debt.fullCollection`); cada liquidación que la descuenta (`debt.collected`, que dice si queda saldada o cuánto falta y, si se la lleva entera, que se cerró sin firmas) y cada cambio del Super-Admin, con su explicación (`debt.adjusted`: rebajada, deja de reclamarse, plazo ampliado o bloqueo levantado). Todos remiten al buzón prioritario para pedir un acuerdo o no estar de acuerdo y, desde el Sprint 5.20c2, el del nacimiento y los recordatorios dicen que se puede pagar desde Liquidaciones. En el panel, Liquidaciones enseña «Lo que debéis a KORUM» con cada deuda, su etapa (texto, no solo color), lo que queda, su plazo y el aviso de bloqueo, y antes de pedir una liquidación, lo que se descontará.

**Pagar las deudas desde el panel (Sprint 5.20c2, decisiones 188, 195 y 201 a 206):** en «Lo que debéis a KORUM», quien firma (con su segundo factor; también con la entidad suspendida) elige una deuda o todas, el importe (propuesto entero; mínimo 5 €, salvo que quede menos, y nunca más de lo que se debe, con el error junto al campo y el foco en él) y tarjeta o Bizum; antes de pagar, un resumen que se anuncia al cambiar dice qué se paga, si queda saldada o cuánto quedará, si lleva IVA (el de un cargo, citando su factura; lo reclamado tras un contracargo no lo lleva), que con «todas» se paga primero la más antigua y que la comisión de PAYCOMET la asume KORUM; el botón dice el importe y el medio («Pagar 10,00 € con tarjeta»). Tras la página de PAYCOMET (en `mock`, un simulador con «Confirmar el pago» y «Rechazar el pago»), la vuelta (`/panel/{slug}/liquidaciones/pago-deuda?pedido=KE…`) enseña lo guardado, que lo decide el aviso de PAYCOMET y nunca la vuelta: «Pago recibido» con lo que bajó, lo que sobraba y se devuelve y lo que queda, «Esperando la confirmación» con un enlace para mirarlo de nuevo, «El pago no se ha completado» o «Pago devuelto por un contracargo». Mientras un pago espera su confirmación, el formulario cede el sitio a un aviso con su pedido. Debajo, el historial de los pagos con su pedido, su fecha, su medio, su estado (texto) y lo que bajó. Cada deuda lleva «Pedir a KORUM un acuerdo sobre esta deuda», que abre el buzón prioritario con el tema «Un acuerdo para pagar una deuda» y el asunto ya escritos; el bloqueo del Estudio enlaza a Liquidaciones. «Descontad toda la deuda» dice cómo está, se pide o se quita con un botón (aviso de éxito) y explica por qué no se puede cambiar con una liquidación pendiente de firmas (la de una campaña al 0 %, que no descuenta deuda, no lo impide); se quita sola al saldar. **Emails:** el justificante de cada pago (`debt.paymentReceived`, a quienes firman y al email general: lo pagado, el medio, el pedido, lo que bajó de cada deuda, lo que sobraba y se devuelve, lo que queda o que ya no se debe nada, y que no es una factura) y el del contracargo de un pago (`debt.paymentChargedBack`: lo que vuelve a deberse, con su plazo, y que se puede volver a pagar; si la deuda ya se revisó a favor de la entidad, que no vuelve a deberse y baja lo que KORUM le iba a transferir, Sprint 5.20c3c). «Vuestros pagos», en Liquidaciones, dice lo mismo de cada pago devuelto por el banco: si volvió a deberse, si bajó la transferencia o las dos cosas. La suspensión por una deuda vencida que se levanta sola avisa con el email de siempre del levantamiento.

**Deudas en el Fondo de actividades, umbrales propios y coste por devolución propio (Sprint 5.20c2b, decisiones 187 y 205 a 210):** antes de pedir la liquidación del Fondo, el panel dice lo que se descontará para las deudas y lo que llegará a la entidad (si es todo, que no llegaría nada a la cuenta y la plataforma cerraría la liquidación al pedirla, sin firmas; el botón dice entonces «Descontarlo de la deuda»); lo descontado figura en la vista previa de la firma, en el historial del Fondo, en su justificante en PDF, en el expediente y en el email `debt.fundCollected` (lo descontado, lo que llega a la entidad y si queda saldada). Con la entidad suspendida por una deuda vencida, «Lo que debéis a KORUM» explica que cada liquidación (de campaña o del Fondo, también la entrega automática) descuenta primero toda la deuda que quepa y que el resto solo llega si con eso se levanta la suspensión; con umbrales propios, dice que son los particulares de la entidad y que se puede pedir que se revisen. Si el Super-Admin pone umbrales propios más exigentes, el email `debt.rulesChanged` (a quienes firman y al email general) dice los de antes y los de ahora, el motivo, desde cuándo valen y que se puede pedir que se revisen desde el buzón prioritario; Liquidaciones enseña siempre los que se aplican. Si lo que se endurece son los generales (decisión 210), el mismo email empieza con «KORUM ha cambiado los umbrales de deuda generales, los que se aplican a vuestra entidad» y llega a cada entidad que los sigue; en el motor de reglas, antes de guardar, se dice cuántos umbrales se endurecen y que se avisará a esas entidades, y el motivo es obligatorio. El coste por devolución, general o propio, llega como un cambio de tarifas (`tariff.changed`) y la página de precios tiene la fila «Devoluciones que provoca la entidad». **Accesibilidad del pago de deudas (N70):** en «Antes de pagar», solo la línea que cambia con el importe es región viva, y la vuelta del pago dice si lo pagado lleva IVA en la factura del cargo o, si fue lo reclamado tras un contracargo, que no lo lleva.

**Deuda por incumplimiento y campañas al 0 % (Sprint 5.20c3, decisiones 196 y 211 a 214):** el email `debt.created` de una deuda por incumplimiento dice su tipo (la comisión que correspondía, que lleva el IVA dentro como toda comisión de KORUM, o una penalización, que no lo lleva porque es una indemnización), la iniciativa y la explicación de KORUM, y dónde verá su factura o su justificante. En «Lo que debéis a KORUM», cada una enseña su tipo, el motivo, la explicación y su documento: la factura de la comisión o el justificante de la penalización, en PDF. Antes de pagarla, el panel dice si lleva IVA (en su factura) o no (penalización), y la vuelta del pago lo repite con una frase por cada clase de deuda pagada. Cerrada (pagada, cobrada en una liquidación o que KORUM dejó de reclamar), sigue en «Deudas por incumplimiento cerradas» con su factura o su justificante. En la ficha 360º, el formulario «Poner una deuda por incumplimiento» enseña cada iniciativa que ya no recauda y, en una campaña al 0 % ya liquidada, su comisión, lo ya puesto y lo que queda hasta el tope. El tipo no se elige: al elegir el motivo, el formulario dice el suyo (la comisión que correspondía en una campaña al 0 %, una penalización en otro incumplimiento) y qué lleva. En Revisiones, «Liquidaciones al 0 %» enseña lo que se declaró, lo que confirmó quien la pidió y el justificante, con un enlace para poner la deuda en cuanto la campaña queda cerrada (mientras la liquidación se envía, lo dice con texto); el formulario de la ficha 360º incluye también las campañas al 0 % cerradas más antiguas. Las introducciones de las deudas dicen que nunca se descuentan de una campaña al 0 %.

**Baja con deuda o con contracargos abiertos (Sprint 5.20c3b, decisiones 197 y 215 a 217):** en Ajustes, antes de pedir la baja, «Lo que tenéis pendiente con KORUM» dice lo que se debe y los contracargos abiertos que se pueden reclamar, que la baja no termina hasta quedar a 0, sin plazo máximo, y lo que KORUM conserva (art. 17.3.e del RGPD), con «Pagar lo que debéis» (Liquidaciones) y «Pedir un acuerdo» (buzón prioritario); la casilla que lo reconoce es obligatoria y el botón no se activa sin ella. El email de la baja pedida (`org.standing`, `EXIT_REQUESTED`) añade que la baja espera a quedar a 0 y, según lo que haya, cómo pagar y que un contracargo abierto se resuelve antes. Al quedar en «baja operativa», un email una sola vez (`EXIT_OPERATIONAL`, asunto «{entidad}: la salida de KORUM espera a que no debáis nada») a quienes firman y al email general, y el aviso fijo del panel lo dice con lo que se debe y el enlace para pagar. A 0 y sin nada en marcha (en la práctica, con los 30 días abiertos o a punto de abrirse), el aviso fijo y Ajustes ofrecen el **certificado de saldo cero**; con el cargo de unas devoluciones aún por calcular, Ajustes lo dice en lugar de «No debéis nada»; el email de los 30 días lo menciona. Si en esos 30 días nace algo, el aviso fijo dice que la cuenta no se cerrará hasta quedar a 0. Con la baja pedida, «Lo que debéis a KORUM» avisa de que cada liquidación descontará toda la deuda que quepa.

---

## 5. Estados de pantalla

| Vista | Vacío | Error |
| :--- | :--- | :--- |
| Portada de la entidad sin campañas | *"Todavía no hay campañas abiertas. ¿Tienes una idea para el cole? Propónla en el Buzón."* → *Proponer idea* | *"No hemos podido cargar las campañas. Vuelve a intentarlo en unos segundos."* → *Reintentar* |
| Buzón de ideas vacío | *"Sé la primera familia en proponer una mejora."* | Igual que arriba |
| Logros vacíos | *"Aquí aparecerán las mejoras conseguidas, con su Antes y Después."* | — |
| Pago rechazado | — | *"Bizum no ha confirmado el pago. No se te ha cobrado nada."* → *Probar otra vez* / *Pagar con tarjeta* (sin perder lo introducido) |
| Panel de una entidad nueva | Guía de 3 pasos: *Crea tu primera campaña* (con plantillas) · *Invita a tu cofirmante* · *Completa el KYB* | — |
| Portería sin conexión | — | Banda ámbar: *"Sin conexión: seguimos validando con la lista descargada."* |
| Super-Admin sin alertas | *"Todo en orden. Ninguna alerta pendiente."* | — |
| Registro de actividad de la entidad y auditoría de la consola (Sprint 5.8a) | Sin registros: *"Todavía no hay nada registrado."* Con filtros: *"No hay nada registrado con esos filtros. Prueba a quitar alguno o a ampliar las fechas."* → *Quitar todos los filtros* | La página de error general del panel o de la consola, con *Reintentar*. En el buscador por persona de la consola, junto al campo: *"No hay ninguna cuenta con ese email."* |

Carga: siempre **esqueletos** con la forma del contenido; nunca pantallas en blanco ni spinners a pantalla completa.

---

## 6. Movimiento, sonido y celebraciones

- **Duración:** 150–300 ms, curvas suaves. Nada se mueve sin motivo.
- **Celebraciones:** barra de progreso que se llena al confirmar el pago; confeti breve al llegar al 100 %; sello de tampón al aprobar una firma; pegatina que "salta" al desbloquear un reto de curso.
- **Portería:** pitido corto + vibración corta (válida); zumbido + vibración larga (no válida). Sonido desactivable.
- **`prefers-reduced-motion`:** sin confeti ni desplazamientos; solo cambios de opacidad.

---

## 7. Accesibilidad

- **WCAG 2.2 AA** en toda la aplicación (Regla 03 §8). La Ley Europea de Accesibilidad se aplica a servicios de comercio electrónico desde junio de 2025.
- Página de **declaración de accesibilidad** con un canal para comunicar problemas.
- Tamaño de texto base de 16 px, ampliable al 200 % sin romper el diseño; objetivos táctiles de 44 px.
- Prueba manual con lector de pantalla (VoiceOver y TalkBack) en el checkout y en la portería en el Sprint 5.5.
- **Hecho en el Sprint 5.5b:** la declaración está en `/accesibilidad` (pie de todas las páginas, tres idiomas), «parcialmente conforme» hasta completar la prueba con lector de pantalla en dispositivos reales, que queda como tarea del promotor antes del piloto (DECISIONES_TECNICAS §2.27). Su redacción legal la revisa el abogado (CUMPLIMIENTO §9).

---

## 8. Idiomas

- **Idiomas de lanzamiento:** castellano (`es`, por defecto), catalán (`ca`) e inglés (`en`).
- **Proceso:** el texto nace en castellano en `messages/es.json`; el catalán y el inglés se escriben de forma nativa (no traducción literal) y los textos legales los revisa una persona nativa.
- **Vocabulario fijo:**

| Concepto | es | ca | en |
| :--- | :--- | :--- | :--- |
| Mi Hucha | Mi Hucha | La meva Guardiola | My Piggy Bank |
| AMPA / AFA | AMPA | AFA | Parents' Association |
| Recaudando (`FUNDRAISING`) | Recaudando | Recaptant | Fundraising |
| Logro conseguido (`GOAL_REACHED`) | ¡Conseguido! | Aconseguit! | Goal reached! |
| Comercios amigos | Comercios amigos | Comerços amics | Local partners |
| Gastos de gestión digital | Gastos de gestión digital | Despeses de gestió digital | Digital handling fee |
| Aportación voluntaria a KORUM | Aportación voluntaria | Aportació voluntària | Optional contribution |

- **Ampliación futura:** valenciano (como variante de `ca`), euskera y gallego, cuando haya entidades que lo pidan; la arquitectura ya lo permite.

---

## 9. Métricas y analítica

- **Métrica principal:** campañas que alcanzan su meta por mes.
- **Embudo de aportación:** vista de la ficha → apertura del checkout → pago completado (objetivo de conversión del piloto: ≥ 35 % desde la apertura del checkout) y tiempo mediano hasta pagar (≤ 15 s).
- **Otras:** % de campañas logradas, tiempo mediano de la doble firma, tasa de activación de la aportación voluntaria (sustituye al 75 % supuesto del business case), entidades activas, retención anual de entidades, aportaciones por campaña, satisfacción de las entidades (encuesta de 1 pregunta tras cada campaña).
- **Cómo se mide:** eventos de Plausible **sin datos personales** (`checkout_open`, `payment_success`, `share_click`, `idea_signed`) y consultas a nuestra base de datos para todo lo económico. El Super-Admin ve estas métricas en su panel.

---

## 10. Tono y microcopy

- **De tú, cálido, breve, concreto.** Una idea por frase. Verbos de acción en los botones (*Aportar 25 €*, *Firmar ahora*).
- **Sí:** *"Con tu aportación, 3ºB está más cerca de su tarde de cine."* · *"Si no llegamos a la meta, te devolvemos el 100 %."*
- **No:** *"Faltan las aportaciones de 7 familias de 3ºB."* · *"Tu deuda"* · *"propina"* · jerga como *"split transfer"* o *"escrow"* en público.
- Números siempre con su unidad y formato del idioma; fechas relativas cuando ayudan (*"quedan 5 días"*).

---

## 11. Plantillas de campaña (alta en 5 minutos)

Cada plantilla trae título, descripción, categoría, reto sugerido y una imagen de portada. La entidad solo ajusta presupuesto y fechas. **Sprint 5.5b:** los textos (y los premios del reto) cambian con la vertical: un club ve «Torneo o desplazamiento» y «Fiesta de fin de temporada»; una entidad cultural, «Encuentro o gira» y «Concierto solidario».

| Plantilla | Vertical | Formato | Categoría |
| :--- | :--- | :--- | :--- |
| Ventiladores para las aulas | Escolar | Presupuesto | Infraestructura y confort |
| Toldos y sombra en el patio | Escolar | Presupuesto | Patios y deporte |
| Pizarras digitales | Escolar | Presupuesto | Tecnología y recursos |
| Biblioteca de aula | Escolar | Presupuesto | Tecnología y recursos |
| Viaje de fin de curso | Escolar | Presupuesto | Comunidad y viajes (exenta) |
| Marcador LED del pabellón | Deportiva | Presupuesto | Patios y deporte |
| Equipaciones para las categorías base | Deportiva | Presupuesto | Patios y deporte |
| Instrumentos para la banda o la escuela de música | Cultural | Presupuesto | Tecnología y recursos |
| Festival con entradas | Todas | Taquilla | Taquilla |
| Becas para que nadie se quede fuera | Todas | Presupuesto | Solidaridad y becas (exenta) |
