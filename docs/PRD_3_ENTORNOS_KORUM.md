# PRD funcional · KORUM v8.5

> **Base funcional:** conserva cada función de `prototype/Korum_v8.html` (acciones, datos, filtros, columnas, alertas e imprimibles) y la eleva con céntimos enteros, libro mayor de doble partida, Paycomet, fiscalidad, multi-vertical, idiomas (es/ca/en), tarjetas para WhatsApp y modo portería. Cómo se vive cada pantalla: [EXPERIENCIA_DE_PRODUCTO.md](EXPERIENCIA_DE_PRODUCTO.md).
>
> **Decisiones del promotor del 2026-11-17 al 2026-11-19, pendientes de construir salvo las que ya dicen que están construidas.** **Las rifas se retiraron** (papeletas, sorteo, acta y ronda extra) en los Sprints 5.12a y 5.12b, y llegan los **vales** en el 5.14. Las **entradas** se liquidan por lo vendido, con devolución si el evento se cancela o cambia de fecha (**construido en el 5.13**; §4.1). **Comercios en dos modos**, donación y publicidad (5.16). Una **campaña vencida** sin decisión se devuelve sola a los 14 días (5.17). **Tarifas** con preaviso de 30 días y guardadas al publicar (5.18). **Liquidación solo a la cuenta de la entidad**, con el justificante opcional y las casillas de compromiso (**construido en el 5.19**), y entrega automática antes de que venza el plazo (**construido en el 5.19a2**). **IVA incluido** y facturas (5.20). **Auto-Impulso** como bonificación sobre la comisión, siempre visible sin importe y solo en campañas con presupuesto (**construido en el 5.21**). **Certificado fiscal** al conseguirse la campaña y colegios con ánimo de lucro solo con entradas y vales (5.22). **Mi Hucha** sale apagada y sin monedero con saldo (5.15 y 5.24b). **Páginas legales**, aceptación de condiciones y cambio de email (5.10 y 5.15). Hasta el sprint indicado, lo que sigue describe lo que el código hace hoy y **no se adelanta la regla nueva**. Lista completa en [CUMPLIMIENTO §8](CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) (decisiones 21 a 67); orden y fichas en el [plan](PLAN_IMPLEMENTACION_ATOMICO.md).

---

## 1. Entorno 1 · Portal público de familias, socios y comercios (`/[orgSlug]`)

### 1.1 Cabecera de la entidad y barra de impacto

- **Identidad por entidad:** logo (o icono según vertical: `🏫` / `🏀` / `🎵`), nombre público, lema, colores propios (`--brand-primary`, `--brand-secondary`) y portada opcional. En el pie, el titular legal que recibe los fondos.
- **Acceso a Mi Hucha** según su modo (ver §1.8): botón *"Aportar cada mes"* en `PLEDGE`, oculto en `DISABLED`.
- **Banda de impacto del curso o temporada:** total conseguido y acceso a *Mejoras logradas (Antes y Después)*.
- **Selector de idioma** (es / ca / en) en cabecera y pie.

### 1.2 Navegación y filtros ocultos por defecto

- **5 pestañas** (nombres cortos e iconos de línea desde el Sprint 5.28, entrega 2; barra inferior en el móvil y pestañas en el ordenador): `Iniciativas`, `Ideas`, `Logros`, `Comercios` y `Ayuda` (antes «Iniciativas y taquilla», «Buzón de ideas», «Logros conseguidos», «Comercios amigos» y «FAQ y soporte»). «Logros» y «Comercios» solo aparecen si tienen contenido (R-09).
- **«Filtrar»** (botón con el icono de la lupa desde el Sprint 5.28): los filtros (categoría, urgencia o formato, etapa o categoría deportiva) están ocultos al cargar; se despliegan con el botón, que muestra un contador y *Limpiar filtros*.

### 1.3 Iniciativas en `FUNDRAISING` y viralidad en WhatsApp

- Solo se listan iniciativas en `FUNDRAISING` (destacando `⚡ Bono multiplicador 2x activo` si tienen *Matching 2x*). Desde el Sprint 5.17b (decisión 68), una campaña con presupuesto que llega al 100 % **sigue en la lista con «¡Meta superada!» hasta su fecha**: antes de pagar se avisa de que lo nuevo va a la reserva adicional del proyecto, que lleva la comisión de la campaña y la pasarela de esos pagos (decisión 128), y la ficha la enseña en una quinta línea del desglose (decisión 129). Un evento agotado pasa a `GOAL_REACHED` y se cierra. Los pagos de toda iniciativa se cierran 20 minutos antes de su hora de cierre (decisión 79).
- **Recomendación entre entidades (Sprint 5.25c):** bajo cada portada, una línea «¿Lo quieres en tu colegio o club?» con el código de la entidad (decisión 251); cada logro tiene su página pública «Así lo consiguió {entidad}» (`/{orgSlug}/logros/[id]`), solo con datos ya públicos y con el alta a un toque.
- **`💛 X aportaciones`** bajo la barra (aportaciones completadas de personas y comercios; el Auto-Impulso no cuenta: es una bonificación sobre la comisión, no dinero, decisión 240). Con el Auto-Impulso aplicado, la ficha dice siempre, sin importe, «La plataforma KORUM también ayudó a conseguir el reto» (decisión 236), la línea de la meta dice solo «Meta: X» (sin el porcentaje del dinero real, que sigue en la barra) y, donde las demás campañas conseguidas dicen «Completado al 100 %» y «¡100 % conseguido! Aportaciones cerradas», dice «Meta conseguida» y «¡Meta conseguida! Aportaciones cerradas» (cambio del promotor del 2026-12-10).
- **Compartir** (con su icono de línea, Sprint 5.28): cada enlace (`/api/og/initiative/[id]?grupo=...`) genera una tarjeta con el logo de la entidad, el porcentaje, los días restantes y el reto del curso o equipo, siempre en positivo.

### 1.4 Ficha pública de la iniciativa (`.mobile-stack`)

- **Sin barra de 6 pasos:** solo la **hucha de la iniciativa (`WLT-ESC-XXX`)** y la **fecha límite**, más *"Si no se llega a la meta, se devuelve el 100 %"*.
- **Reto colectivo** (`rewardEnabled`) con el progreso por curso, equipo o grupo, y **placa conmemorativa** (`plaqueEnabled`), independientes.
- **Desglose público de 4 líneas** si `showPublicBreakdown`, que suman exactamente la meta (Regla 02 §1), con la nota de transparencia de la Regla 03 §3. Si está desactivado, sello de *presupuesto validado por la doble firma de la entidad*.

### 1.5 Checkout dual (familias, taquilla y comercios)

- **Modo 1 · Familia, socio o vecino (10 s, sin registro):**
  - Invitado: un único campo `📧 Tu email para enviarte al instante tu recibo o tus entradas QR`.
  - Botones de importe configurados por la entidad con uno sugerido (`⭐`) + importe libre.
  - Grupo de participación según el vertical: 13 cursos + 2 de comunidad (`SCHOOL`), categorías deportivas + afición (`SPORTS_CLUB`) o grupos culturales (`CULTURAL`).
  - **Aportación voluntaria a KORUM con el check desmarcado** y el texto exacto de la Regla 03 §3 (punto 3 según `ley49` verificada), con selector manual desde 0 €.
  - **NIF opcional** ("Quiero mi certificado fiscal") solo en entidades con Ley 49/2002 verificada.
  - **Casilla obligatoria y desmarcada «He leído y acepto las condiciones»** junto al botón de pago, con la ventana «Las condiciones, en resumen» y «Cómo usamos tus datos» (decisión 48, Sprint 5.15); la versión aceptada se guarda con el pago y el recibo resume lo que aplica. Donación mínima de 5 €.
  - Pago con Bizum, tarjeta, Apple Pay o Google Pay.
  - Tras pagar: pantalla de celebración con el nuevo progreso y la opción de compartir.
- **Modo 2 · Taquilla:** selector `-` / `+` con **aforo atómico** (`ticketMax − ticketsSold`), desglose de precio + *"Gastos de gestión digital"*, y pase con QR firmado (`#PASE-2026-XXXX`) enviado por email.
- **Modo 3 · Comercio (100 % íntegro + fee encima):** categoría `🥉 BRONCE`, `🥈 PLATA ⭐` u `🥇 ORO` (con opción de destinarlo a *Matching 2x*), datos fiscales, cupón para familias y renovación anual con enlace de pago (sin tarjeta guardada) y preaviso de 30 días; su dinero solo se devuelve si la entidad no lo admite; justificante del 100 % + factura de KORUM registrada en Veri\*factu.

### 1.6 Buzón de ideas (quórum con regla padre/madre en servidor)

- Propuestas con alias privado (`#FAM-XXXX`) y moderación previa (Fase 0).
- `✍️ Firmar apoyo` exige email verificado y canónico: 1 firma por persona e idea.
- Hasta 2 cuentas por dispositivo cuentan como `🟢 Verificadas`; desde la 3ª o ante ráfagas, `⚠️ Sospechosa`. La huella del navegador solo se usa con consentimiento.
- Las ideas no se indexan en buscadores.

### 1.7 Comercios amigos

- Sin importes ni fees en público; solo `🥇 ORO`, `🥈 PLATA` o `🥉 BRONCE`, en ese orden, con la ventaja o el código para familias.

### 1.8 Mi Hucha, Mi cuenta y soporte

- **Mi Hucha según `hucha.mode`:**
  - `PLEDGE`: aportación mensual programada a la entidad (importe desde 5 €, duración, iniciativa preferida), con sus condiciones propias aceptadas con su casilla, pausa, cambio y cancelación en 1 clic (en los 14 días desde el primer pago, con la gestión devuelta) e historial de lo conseguido.
  - `DISABLED` (por defecto desde el Sprint 5.15): no aparece. Apagarla con aportaciones vivas las cancela con su aviso y, en sus 14 días, devuelve la gestión (decisión 106).
- **Mi cuenta:** mis aportaciones, mis entradas QR, datos fiscales (NIF/NIE validado en vivo) y descarga del certificado (Ley 49/2002 verificada) o del justificante nominativo, **solo con donaciones completadas y no reembolsadas** (nunca entradas). Desde el Sprint 5.10b, lo que no es de diario vive en *Mi cuenta › Privacidad y acceso* (`/mi-cuenta/privacidad`): **cambiar el email de la cuenta** (código al email actual y al nuevo; lo que colgaba del antiguo pasa al nuevo), consentimientos, exportar mis datos (con los rastros de seguridad de 12 meses y la información sobre el tratamiento), mis solicitudes, suprimir mi cuenta, llaves de acceso e idioma. Un cambio importante de la política de privacidad se avisa arriba durante 30 días.
- **Chat anónimo** con la entidad (`#FAM-XXXX`), **FAQ** y **buzón de soporte** con enrutamiento a la entidad o a KORUM.
  - *Mis propuestas y mensajes con el centro* y *Mis firmas* viven en *Mi cuenta* (`/mi-cuenta/propuestas`): el centro solo ve el código; la familia puede escribir hasta 3 mensajes seguidos sin respuesta.
  - *FAQ y soporte* (`/[orgSlug]/ayuda`): preguntas frecuentes y formulario. Escribir exige una cuenta con el email verificado; cada consulta lleva su código `TCK-XXXXXX`, se contesta a la entidad (iniciativas y eventos) o a KORUM (pagos, cuenta, datos, sugerencias) y se sigue en *Mi cuenta*. Desde el Sprint 5.24a la consulta es una conversación corta (hasta 5 mensajes por lado después de la primera), con un email en cada respuesta y sin que el centro vea el email de quien escribe; una resuelta se puede reabrir durante 14 días. La familia puede denunciar una respuesta del centro (KORUM la oculta o la mantiene) y pedir que se retire una imagen en la que aparece su hijo o su hija (72 horas; si no, la retira KORUM). «Corregir mis datos personales» abre una solicitud de rectificación con plazo de un mes.

---

## 2. Entorno 2 · Panel de la entidad (`/panel/[orgSlug]`)

1. **Estado de la entidad, medallas y Modelo 182** (en «Hoy», a la derecha en el ordenador y al final en el móvil, desde el Sprint 5.28, entrega 4; en las demás páginas, la cabecera del panel con el nombre de la entidad y el estado de las firmas): la hucha, los dos firmantes con su cargo, estado del KYB, cupo exento restante, beca de medalla, botón `🏅 Sello + texto para redes` y, solo con Ley 49/2002 verificada, `📥 Descargar el Modelo 182`.
2. **Cuadro de mandos:** arriba, **«Hoy toca»** (Sprint 5.25b): lo que espera algo de quien mira, con plazos y dinero primero (campaña vencida sin decidir, deuda vencida, firmas, liquidación por rehacer o cobrar, campaña que cierra en 7 días sin llegar, comercios, ideas, facturas a comercios, PIN de un evento cercano, documentos de la entidad, segunda firma sin aceptar y fotos del Después) y, sin nada, «Todo al día»; los cupos del curso y las medallas, plegados. Después, filtros ocultos tras «Filtrar», 5 KPIs, línea de 6 estados con su `WLT-ESC-XXX` y acceso al Estudio. Para una entidad nueva, guía de 3 pasos. El menú va ordenado por uso y esconde «Campañas vencidas» y «Fondo de actividades» mientras están vacíos. **Desde el Sprint 5.28 (entrega 4):** en el ordenador, menú lateral con «Cuadro de mandos», «Aprobaciones», «Estudio» y «Liquidaciones» y, por grupos (Campañas, Dinero y Entidad), el resto; en el móvil, barra inferior de 5 (`Hoy`, `Aprobar`, `Estudio`, `Liquidar` y `Más`) con la hoja «Más» para lo demás, el idioma y salir. Las cifras empiezan por lo recaudado y el Modelo 182 también va plegado.
3. **Aprobaciones, doble firma y ajustes:**
   - Ideas con auditoría de firmas (`🟢 Verificadas` / `⚠️ Sospechosas`), chat anónimo y **doble firma real (`1/2` → `2/2`) entre `DIRECTOR` y `COSIGNER`**, con enlace de un solo uso y OTP. **Una idea se firma también dentro del panel** con el código de la aplicación de verificación de quien firma, un código por firma (Sprint 5.25f, R-14); liberar dinero sigue exigiendo el enlace y el código del email.
   - KYB (4 documentos + acreditación de Ley 49/2002 si procede), moderación y renovación de comercios (con `CREDIT_POOL` y una invitación a renovar por año a quien no lo pidió), **Fondo de actividades** (`/panel/{slug}/fondo`, Sprint 4.2f: bolsas de comercios vencidas, liquidación a la cuenta de la entidad con destino escrito, doble firma y justificante en PDF), importes de donación, grupos de participación, identidad visual, idioma del contenido e indexación pública.
4. **Estudio dual:** plantillas de campaña; presupuesto con proveedor libre o taquilla; candado semántico; reto y placa independientes; duración máxima de 60 días; pizarra TCO en céntimos (`0,00 €` limpio cuando no hay mantenimiento); cartel A4 con QR.
5. **Logros, liquidaciones y portería:**
   - Liquidación solo a la cuenta verificada de la entidad (Sprint 5.19: el pago directo al proveedor queda aplazado), con la casilla del destino del dinero, un justificante opcional y **las firmas que exige la entidad** (dos por defecto); aviso de la ventana de 90 días; fotos Antes/Después; votación de redimensionamiento o reembolso del 100 % (liberando cupos y reasignando comercios o enviándolos a `CREDIT_POOL`).
   - **Factura de KORUM de cada liquidación** (Sprint 5.20b, decisión 50): una sola, completa, por todo lo retenido (comisión, mantenimiento y pasarela, cada uno en su línea), con el domicilio fiscal de la entidad, que quien firma descarga en PDF desde el historial de Liquidaciones. El domicilio fiscal se escribe en el alta o en *Ajustes* (decisión 183) y el cuadro de mandos lo recuerda si falta.
   - **PIN por evento** para `/panel/[orgSlug]/porteria` (escáner con cámara, alerta ante pases usados y modo sin cobertura).
   - **Fecha y cancelación de cada evento** en «Taquilla y portería» (Sprint 5.13, decisión 30): cancelar devuelve el 100 % a quienes compraron; cambiar la fecha les envía un enlace para recuperar el 100 % durante 14 días y la liquidación espera a que se cierre ese plazo. Una persona firmante con su segundo factor, mientras no se haya liquidado. Al llegar la fecha, el evento se liquida por lo vendido.
6. **Registro de actividad (`/panel/[orgSlug]/auditoria`, Sprint 5.8a):** todo lo ocurrido en la entidad (firmas, liquidaciones, campañas y sus cambios de estado con el motivo, relevos, comercios, portería y accesos denegados), en lenguaje llano, de lo más reciente a lo más antiguo, con filtros plegados por tipo de actividad, acción, persona firmante, campaña y fechas. Solo lectura y **solo lo suyo**: no aparecen las consultas de KORUM, los ajustes de la plataforma ni las tareas automáticas, y de las personas solo se nombra a quien firma hoy por la entidad ([DECISIONES_TECNICAS.md](DECISIONES_TECNICAS.md) §2.30). Desde ahí se descarga el **expediente en PDF** de una de sus campañas o liquidaciones (Sprint 5.8b): los movimientos de la hucha, las firmas, los emails enviados y los cambios de estado, con cada cifra contrastada con el libro mayor y sin datos de quienes aportan (§2.31).
- **Memoria del curso (`/panel/[orgSlug]/memoria`, Sprint 5.25c):** por curso escolar, lo conseguido, cuántas aportaciones, los logros con su Antes y Después, las ideas del buzón que llegaron a campaña, los comercios amigos por nombre y quienes firman (con una casilla para dejarlos fuera del PDF, decisión 250), sin importes por curso ni de comercios ni nombres de familias; PDF de una hoja para descargar o compartir y enlace al relevo de firmantes. **Recomendar KORUM:** el código de la entidad, su enlace y un mensaje listo, en Ajustes y en Logros; el alta tiene un campo opcional con el código (o desde Ajustes mientras la entidad no haya publicado nada), una sola vez y nunca a sí misma. La consola enseña quién recomendó a quién. No mueve dinero.
- **Exención por recomendación (Sprint 5.25e, decisiones 84 y 258 a 262):** en «Ajustes» (`#recomendar`), la oferta del programa y las entidades que ha traído, cada una con su estado (pendiente, concedida con su importe y su último día, sin exención con el motivo, o anulada); la cabecera de gestión la suma a los cupos y el Estudio la usa en su propia línea de la pizarra, «Exención por recomendación». Email al concederla, cambiarla o anularla. Nunca es dinero.
7. **Baja de la entidad y suspensión (Sprint 5.10d, decisiones 55, 56 y 96 a 99):** en los ajustes, «Dejar KORUM» (`#baja`) y el **email general de la entidad**. La baja la pide una sola persona firmante con su código; desde entonces no se publica nada nuevo y lo que está en marcha termina con sus reglas; cuando no queda dinero por mover, ni deuda con KORUM ni contracargos abiertos que se le puedan reclamar, empiezan **30 días para descargar** el registro, los expedientes, el Modelo 182 y las facturas; después se cierra el acceso, la página deja de ser pública y se borran o anonimizan las ideas, consultas, voluntarios, imágenes y lo que se publicaba de cada comercio. Hasta los 30 días la anula cualquiera de las personas firmantes. Si KORUM la suspende, un **aviso fijo** enseña el motivo, los hechos y el plazo; el panel queda en solo lectura (el servidor rechaza publicar, cambiar, firmar o mover dinero) salvo las excepciones de las condiciones §15.2. **Con deuda o contracargos abiertos (Sprint 5.20c3b, decisiones 197 y 215 a 217):** Ajustes enseña lo pendiente con los enlaces para pagarlo (Liquidaciones) o pedir un acuerdo (buzón prioritario) y pedir la baja exige la casilla que lo reconoce; desde entonces cada liquidación descuenta toda la deuda que quepa (salvo la de una campaña al 0 %); sin nada en marcha queda en **«baja operativa»**, sin plazo y con su aviso, hasta quedar a 0 (también en un cierre de KORUM); a 0 y sin nada en marcha, el **certificado de saldo cero** en PDF. Una entidad ya cerrada no recibe deudas: su contracargo se gana o lo asume KORUM.

---

## 3. Entorno 3 · Consola del Super-Admin (`/admin`)

1. **BI ejecutivo:** filtros por provincia, entidad, salud y trimestre; ingresos reales del libro mayor separados de la proyección al 100 %; gráfico de las 6 fuentes cuadrado al céntimo; avisos de conciliación.
2. **Tablas ordenables (`↕`) y alertas:** rendimiento por entidad (`Cerradas (Año / Hist.)`, `Comercios (Act. / Hist.)`), top 10 y listado global (`💛 Aportaciones`), con 💎 Auto-Impulso rentable (solo si lo que falta cabe en su tope; si no, la tabla lo dice) y 🚨 Retorno negativo.
3. **Pop-up ejecutivo:** enlace público, comercios participantes, **armar o desarmar el Auto-Impulso** con el segundo factor, sin aviso ni rastro público (se aplica al cerrar la campaña en su fecha si lo que falta cabe en el tope, decisión 239), y corrección de tarifas en 1 clic.
4. **Ficha 360º (`/admin/entidades/[orgId]`):** titular legal, **revisión del KYB** (abrir cada documento, verificar o devolver con nota, liberar un CIF ocupado, verificación de Ley 49/2002), quién firma (baja de la cofirma que ya no está), condiciones económicas individuales, categorías propias, facturas Veri\*factu (cada una en PDF, con la descarga en la auditoría; Sprint 5.20b), gráfico de ingresos y tabla de iniciativas. Las entidades que esperan revisión aparecen primero en `/admin/entidades`. **Suspensión y cierre** (`#situacion`, Sprint 5.10d): suspender la entidad o una campaña (motivo de la lista cerrada de condiciones §15.2, hechos y plazo; con fraude, un uso ilegal, «la ética» o lo que exija PAYCOMET o una autoridad, la página deja de verse y de cobrar), levantarla, decidir el dinero de lo suspendido (devolverlo o dejar que la entidad lo liquide; si nadie decide, se devuelve solo el día 78 del cobro), anunciar el cierre con 30 días de aviso (o al momento con su causa) y anularlo, y abrir 24 horas la copia bloqueada de una entidad cerrada para una reclamación o una autoridad.
   - **Recomendaciones (Sprint 5.25e):** quién la recomendó y a quién ha traído, con el estado de cada exención y lo concedido, usado y por usar (también en el listado de entidades); el Super-Admin cambia el importe o anula una exención **sin usar**, con su segundo factor y una explicación que recibe la entidad, y queda en la auditoría.
5. **Motor de reglas y soporte:** el programa de recomendación (encendido o apagado, importe y premios por curso; Sprint 5.25e), categorías globales (exenta / por tramos), tramos de comisión configurables (modo plano o marginal, umbrales y tarifas), fee de Mi Hucha (fijo + porcentaje), costes de Paycomet, duración máxima de campaña, *"Gastos de gestión digital"* con validador, mantenimiento con tope anual, medallas y bandeja central de soporte. **Salud de precios:** si una regla pierde dinero o es incoherente, la consola muestra un aviso `❗` / `⚠️` con la cifra concreta y el Super-Admin decide si ajusta o acepta y registra ([DECISIONES_TECNICAS.md](DECISIONES_TECNICAS.md) §6.1).
6. **Ajustes de la plataforma (`/admin/ajustes`):** Paycomet, email, Veri\*factu, modo de Mi Hucha, SEO y rastreadores de IA, textos legales por idioma, límites y equipo ([DECISIONES_TECNICAS.md](DECISIONES_TECNICAS.md) §6). **Antes de ver la consola**, cada persona del equipo acepta un compromiso de confidencialidad (versión y fecha), y cada 6 meses se revisa y se anota quién tiene acceso (Sprint 5.10c, decisión 94, §2.39).
7. **Auditoría (`/admin/auditoria`, Sprint 5.8a):** visor de `AuditLog` (que no se edita ni se borra): quién hizo qué, cuándo y desde dónde en toda la plataforma, con búsqueda por persona (su email, que no viaja en la dirección), entidad, campaña, tipo de actividad, acción y fechas; cada registro abre su detalle guardado, ya limpio de datos personales ([DECISIONES_TECNICAS.md](DECISIONES_TECNICAS.md) §2.30). Desde esa misma página se descarga el **expediente en PDF** de una aportación (por su número o por su pedido de Paycomet), de una campaña o de una liquidación (Sprint 5.8b): cobro, asientos del libro mayor, firmas, avisos de Paycomet, emails enviados y cambios de estado, con cada cifra contrastada con el libro mayor y sin emails, NIF ni nombres de quienes aportan ([DECISIONES_TECNICAS.md](DECISIONES_TECNICAS.md) §2.31).

---

## 4. Máquinas de estado

### 4.1 Iniciativa (`InitiativeStatus`)

```text
BUDGETING ──publicar (KYB verificado, ≤ maxCampaignDays)──► FUNDRAISING
BUDGETING ──descartar──────────────────────────────────────► CANCELLED
FUNDRAISING ──evento: aforo completo──────────────────────► GOAL_REACHED
FUNDRAISING ──campaña con la meta superada: llega su fecha───► GOAL_REACHED (sigue recaudando hasta entonces, Sprint 5.17b)
FUNDRAISING ──campaña con la meta superada: la entidad la cierra con una firma──► GOAL_REACHED (Sprint 5.17b)
FUNDRAISING ──vence la fecha sin meta (CAMPAIGN_EXPIRY)────► EXPIRED (campaña de presupuesto)
FUNDRAISING ──evento: llega su fecha con ventas───────────► GOAL_REACHED (se liquida por lo vendido, Sprint 5.13)
FUNDRAISING ──evento: llega su fecha sin ventas───────────► CANCELLED
FUNDRAISING / GOAL_REACHED ──la entidad cancela el evento─► REFUNDING (sin ventas: CANCELLED)
GOAL_REACHED ──evento sin agotar que se aplaza────────────► FUNDRAISING (hasta la fecha nueva)
GOAL_REACHED ──evento celebrado que se queda sin dinero───► CANCELLED
EXPIRED ──la entidad lanza votación────────────────────────► RESIZE_VOTING
EXPIRED ──la entidad elige reembolsar──────────────────────► REFUNDING
EXPIRED ──nadie decide en 14 días (o ya no se puede votar)─► REFUNDING (la plataforma sola, Sprint 5.17)
RESIZE_VOTING ──aprobada (nueva meta ≤ lo recaudado)───────► GOAL_REACHED
RESIZE_VOTING ──rechazada──────────────────────────────────► REFUNDING
REFUNDING ──todas las devoluciones ejecutadas──────────────► REFUNDED
GOAL_REACHED ──doble firma + split transfer hecho──────────► CLOSED (las fotos se publican desde ahí)
GOAL_REACHED ──nadie la liquida y llega el día 85 de su cobro más antiguo: entrega automática + split transfer hecho──► CLOSED
GOAL_REACHED ──contracargo baja de la meta, sin liquidar───► FUNDRAISING
```

- `stepIndex` de la línea de 6 estados del panel: idea (1) → quórum (2) → `BUDGETING` (3) → `FUNDRAISING` (4) → `GOAL_REACHED` / `CLOSED` (5–6).
- Al entrar en `REFUNDED` o `CANCELLED` se liberan los cupos reservados.
- **Rastro de cada transición (Sprint 5.8a):** todo cambio de estado escribe en `AuditLog`, en la misma transacción, una fila `initiative.status_changed` con el estado anterior, el nuevo y el motivo (`PUBLISHED`, `GOAL_REACHED`, `DEADLINE_PASSED`, `DRAFT_DISCARDED`, `PAYOUT_SENT`, `ENTITY_CHOSE_REFUND`, `RESIZE_VOTE_OPENED`, `RESIZE_VOTE_WITHOUT_PROJECT`, `RESIZE_VOTE_APPROVED`, `RESIZED_LEFT_EMPTY`, `ALL_REFUNDED`, `REOPENED_BY_REVERSAL` y, desde el Sprint 5.13, `EVENT_DATE_REACHED`, `EVENT_CANCELLED`, `EVENT_RESCHEDULED` y `EVENT_EMPTIED`). Una campaña redimensionada a la que un contracargo deja sin fondos pasa de `GOAL_REACHED` a `REFUNDING` (`RESIZED_LEFT_EMPTY`, Sprint 4.4b).
- **Sprint 5.17 (decisión 29):** la entidad tiene 14 días naturales desde el día del vencimiento para decidir (o hasta el día 72 desde el primer cobro, si llega antes); si calla, la plataforma devuelve el 100 % sola. Sin votación posible, se devuelve al vencer (decisión 125). Una suspensión no para el plazo (decisión 126). Avisos a quienes firman 7, 3 y 1 días antes; el día del vencimiento, quien donó recibe la fecha (decisión 127). La tarjeta del panel enseña el último día para decidir y el de la devolución.
- **Sprint 4.4b:** una campaña vencida se decide en `/panel/{slug}/vencidas` (una persona firmante: reembolsar o lanzar la votación de 7 días, solo campañas de presupuesto con donaciones y margen en la ventana de 90 días). Votan quienes donaron, una persona un voto, con «Prefiero que me devolváis mi aportación» siempre disponible (devolución del 100 % en el acto). Gana la opción de proyecto más votada y se hace solo con lo que aportaron quienes votaron un proyecto: **a quien no vota se le devuelve el 100 %** (`GOAL_REACHED` con meta = lo que queda y comisiones proporcionales); sin votos o con empate, `REFUNDING`. Una campaña redimensionada no vuelve a recaudar por un contracargo.
- **Sprint 4.4a:** la liquidación de una campaña conseguida se pide en `/panel/{slug}/liquidaciones` (entonces, destino y factura del proveedor; desde el Sprint 5.19, solo a la cuenta de la entidad, con la casilla del destino del dinero y un justificante opcional) y se puede cambiar mientras espera la doble firma (las firmas se vuelven a pedir). Con las dos firmas se aprueba y se envía en el acto; al terminar el envío, la campaña pasa a `CLOSED` y las fotos Antes/Después que suba la entidad se ven en *Logros conseguidos*.

### 4.2 Idea (`IdeaPhase`)

```text
PHASE0_MOD ──la entidad aprueba──► PUBLIC_VOTING ──verifiedVotes ≥ minVotes──► DOUBLE_CHECK ──2 firmas──► CONVERTED (crea la iniciativa en BUDGETING)
PHASE0_MOD / PUBLIC_VOTING / DOUBLE_CHECK ──rechazo o vence maxIdeaDays──► REJECTED (con mensaje al proponente)
```

### 4.3 Liquidación (`PayoutStatus`)

```text
PENDING_DOUBLE_CHECK ──2ª firma──► APPROVED ──se envía a Paycomet──► PROCESSING ──confirmación──► EXECUTED
PROCESSING ──error──► FAILED ──reintento o corrección──► PROCESSING
PENDING_DOUBLE_CHECK ──la campaña se devuelve o se cancela──► CANCELLED (la anula la base de datos, con sus enlaces de firma; Sprint 5.20c3c)
```

### 4.4 Aportación (`ContributionStatus`)

```text
PENDING ──webhook de pago correcto──► COMPLETED ──reembolso aprobado──► REFUND_PENDING ──ejecutado──► REFUNDED
PENDING ──pago fallido o abandonado──► FAILED
COMPLETED ──contracargo──► CHARGEBACK
```
