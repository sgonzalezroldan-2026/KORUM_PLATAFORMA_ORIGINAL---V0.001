---
name: korum-quorum-antifraud
description: Quórum del buzón de ideas, antifraude en servidor (email canónico y regla padre/madre de máximo 2 cuentas por dispositivo, con privacidad desde el diseño), doble firma mancomunada DIRECTOR + COSIGNER, candado semántico con límites de palabra, fiscalidad (Ley 49/2002, Modelo 182) y derechos RGPD. Cargar siempre que se programen el buzón de ideas, la doble firma, el candado de categorías exentas o el área fiscal y de privacidad.
---

<!-- GENERADO AUTOMÁTICAMENTE desde .agents/skills/korum-quorum-antifraud/SKILL.md por scripts/sync-ai-context.mjs. No editar aquí: edita la fuente y vuelve a ejecutar el script. -->

# Skill · Quórum, antifraude, doble firma y marco fiscal y de privacidad

> **Qué describe.** Lo que el código hace hoy. Las decisiones del promotor pendientes de construir están en [CUMPLIMIENTO §8](../../../docs/CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) y su orden en el [plan](../../../docs/PLAN_IMPLEMENTACION_ATOMICO.md): **no se adelantan**. Lo fiscal manda en la skill [korum-fiscal-invoicing](../korum-fiscal-invoicing/SKILL.md). Las rifas se retiraron (Sprint 5.12) y ningún texto nuevo habla de ellas. Lo legal lo valida el promotor (Regla 04 §2).
>
> **Detalle bajo demanda.** Lo que solo hace falta al tocar cada pieza está en `references/` y se lee entonces: [dispositivos y quórum](references/dispositivos-y-quorum.md) (§2), [privacidad](references/privacidad.md) (§6) y [trazabilidad](references/trazabilidad.md) (§7).

## 1. Dos formas de participar

1. **Aportar dinero (`💛 Aportar ahora`):** sin registro; en modo invitado solo se pide el email.
2. **Firmar una idea (`✍️ Firmar apoyo`):**
   - Requiere sesión con **email verificado** por enlace mágico u OTP (`user.emailVerified === true`).
   - **Email canónico:** antes de comprobar la unicidad, el servidor normaliza el email: minúsculas, sin sub-alias `+` (`nombre+2@gmail.com` → `nombre@gmail.com`), sin puntos en Gmail/Googlemail, y rechazo de dominios de correo desechable (lista mantenida en `src/core/security/disposable-domains.ts`).
   - **Una firma por email canónico e idea** (`@@unique([ideaId, canonicalEmail])`).

## 2. Regla padre y madre (máximo 2 cuentas por dispositivo)

- Madre y padre pueden firmar desde el mismo móvil u ordenador; la 3ª cuenta del dispositivo, o una ráfaga (6 o más firmas de la misma subred en 10 minutos), queda **en revisión** (`SUSPICIOUS`), nunca rechazada ni señalada ante la familia.
- Señales, de menos a más invasiva: cookie propia de dispositivo (solo su hash), subred IP (solo HMAC) y huella de navegador **solo con consentimiento** (HMAC); sin consentimiento funciona igual con las dos primeras.
- Una firma por persona e idea (email canónico y `userId`). La entidad da por buena una firma en revisión con un motivo de la lista cerrada `REVALIDATION_REASONS`, sin texto libre.
- Código: `evaluateIdeaSignatureFraud`, `signIdea` (`device-quorum.service.ts`), `email-normalizer.ts`, `idea-requests.service.ts`.
- **Antes de tocar el buzón de ideas, el antifraude o la huella, lee [references/dispositivos-y-quorum.md](references/dispositivos-y-quorum.md):** la función de evaluación, cómo se cuentan las cuentas entre dispositivos, las ráfagas, los textos y la interfaz.

## 3. Doble firma mancomunada (`DIRECTOR` + `COSIGNER`), o firma única si la entidad la elige

> **Modo de firma (decisión del promotor, 2026-11-12):** `Organization.signatureMode` es `DOUBLE` (por defecto) o `SINGLE`. Lo cambia `DIRECTOR` desde los ajustes, con el código reciente y una confirmación expresa, **al instante y sin el Super-Admin** (`changeSignatureMode`). Con `SINGLE` el puesto de `COSIGNER` desaparece (su cuenta no se borra), basta la firma de `DIRECTOR` (`evaluateDoubleCheck` lee el modo cada vez y devuelve `mode`; `requiredRolesFor`) y la entidad asume la responsabilidad. Los relevos de firmantes no esperan ningún visto bueno: la invitación sale al momento, quien sale recibe un aviso (sin veto; solo quien propuso el relevo lo retira) y todo queda en `AuditLog`. El Super-Admin no da de baja ni confirma puestos.

- **Firma única desde el Sprint 5.19 (decisiones 37 y 151):** pasar a `SINGLE` enseña los textos validados de [primeras-capas §9](../../../docs/legal/primeras-capas.md) (la casilla dice que el modo es conforme con los estatutos y con lo acordado por el órgano de gobierno). Cada liberación de dinero aprobada con firma única se avisa al `Organization.generalEmail`, si lo hay (`queueReleaseNotice`); es opcional: sin él, el panel lo recuerda en los ajustes y en Liquidaciones y la auditoría guarda `generalEmailNotified: false`. Cambiar o quitar ese email avisa a la dirección anterior (`org.generalEmailChanged`), sin la nueva y con un tope de 3 cambios al día por entidad; pasado el tope el cambio no se guarda (no se verifica: sin tope serviría para escribir a direcciones ajenas, y así ninguna dirección se sustituye sin su aviso).
- La doble firma exige **dos registros en `DoubleCheckSignature` de dos personas distintas**, una con rol `DIRECTOR` y otra con rol `COSIGNER`, para:
  1. Pasar una idea con quórum (`DOUBLE_CHECK`) a `BUDGETING`.
  2. Liberar fondos (`ESCROW_PAYOUT`) hacia la cuenta de la entidad (desde el Sprint 5.19, nunca a un proveedor, y solo con el destino del dinero confirmado por quien la pidió: una liquidación antigua con otro destino o sin esa confirmación no se puede firmar ni aprobar, se pide de nuevo). **Única salida sin firmas (Sprint 5.19a2, decisión 148):** la entrega automática del día 85 de una campaña conseguida o del Fondo que nadie ha liquidado, que no lleva firmas, ni quién la pidió, ni confirmación del destino; la aprueba la plataforma por el mismo camino, con todos los demás bloqueos, y la base de datos solo la admite con su marca (`autoDeliveredAt`) y un cobro en su día 85 (skill de pagos §8).
- Cada firma guarda `signatureHash`, HMAC de la entidad, el tipo y el id del objetivo, lo firmado (`targetDigest`: importe, cuenta destino y justificante adjunto de una liquidación; texto de una idea), el firmante, su rol, la fila de su cargo (`membershipId`), la fecha y `otpVerifiedAt`. Si cambia lo firmado, o quien firmó pierde el cargo, la firma deja de valer, aunque luego se le devuelva: un trigger impide editar el rol de una fila de `OrganizationMember`, así que recuperarlo crea una fila nueva. Al volver a firmar ese rol, la firma antigua se sustituye y se copia entera a `AuditLog` (`double_check.signature_superseded`), con lo necesario para verificar su huella.
- **Toda firma de una liquidación exige enlace + OTP + la sesión de esa misma persona**, con 2FA activado. **Una idea (`IDEA_APPROVAL`, que no mueve dinero) se firma además dentro del panel con el código de la aplicación de verificación** (Sprint 5.25f, R-14; `signIdeaInPanel` en `panel-idea-signature.service.ts`): con la sesión que ya superó el segundo factor, un código por firma comprobado por Better Auth con los límites de KORUM (10 intentos cada 15 minutos, 24 h de bloqueo tras 8 fallos) y gastado al aceptarse (`PANEL_SIGN_CODE_RULE`: el mismo código no firma dos veces), y sobre lo que el panel enseñó (`panelSeenToken`); la firma guarda `method = PANEL_APP_CODE` y la base de datos no la admite en una liquidación (`DoubleCheckSignature_panel_method_check`). Las dos maneras comparten `signLockedTarget`; el enlace por email sigue como alternativa y, al firmar en el panel, el que tuviera pedido esa persona se anula. El Super-Admin y las cuentas anonimizadas nunca firman. Dos cuentas con la misma bandeja de entrada canónica cuentan como una sola persona (`SAME_INBOX`). `completeSignature` no aprueba una liquidación: quien llama ejecuta `approvePayout`, que lo vuelve a comprobar todo en la transacción que mueve el dinero. Los intentos denegados quedan en `AuditLog` (`double_check.denied`).
- Tras la 1ª firma (`1/2`), la otra persona recibe un enlace firmado de un solo uso (caduca en 72 h) + OTP de 6 dígitos para firmar en 1 clic desde el móvil (si es una idea, también puede firmarla en el panel).
- **Etiqueta visible del cargo** (`OrganizationMember.roleLabel`), según la entidad: *Dirección del centro*, *Presidencia del AMPA/AFA*, *Presidencia/Tesorería del club*, *Representación del patronato*, *Titularidad del colegio*. Una misma persona nunca ocupa los dos roles en la misma entidad.

## 4. Candado semántico de categorías exentas (`\b`, sin falsos positivos)

Cuando una entidad elige una categoría `EXEMPT` (`0 %`, distinta de *Taquilla*):

- **Prohibido `.includes('obra')`** (bloqueaba *"c**obra**r"*, *"s**obra**s"*, *"mani**obra**"* u *"obra de teatro"*).
- Se normalizan acentos, se eliminan primero las expresiones culturales seguras (`obra de teatro`, `obra social`, `obra solidaria`, `taller de pintura`, `mano de obra solidaria`…) y se buscan palabras completas sobre infraestructura y equipamiento, en **castellano, catalán e inglés**. Las listas viven en `src/core/security/semantic-lock.ts`, que es lo que manda.
- **La lista blanca solo admite expresiones cerradas**, que no puedan continuar con un aparato o una instalación: `fans de` dejaría pasar «fans de techo», y `reforma educativa` dejaría pasar «reforma educativa del gimnasio». Ante la duda se bloquea, porque el candado solo pide elegir una categoría con tramos.

### 4.1 Revisión de las campañas al 0 % por el Super-Admin (Sprint 5.18a3, decisiones 138 a 143)

El candado es la primera barrera; la segunda es la revisión. Toda campaña con presupuesto que se calcula al 0 % por su categoría:

- **Declara su destino** de una lista cerrada (`ExemptPurposeType`), a quién se pagará y, en las actividades con fecha, cuándo; quien firma se compromete a destinarlo solo a eso (`exemptCommitment`) y puede adjuntar un justificante privado (`EXEMPT_EVIDENCE`). Debe cerrar al menos 12 días después del envío.
- **Espera sin cobrar**, fuera del portal y sin editarse (`Initiative.exemptReviewDeadlineAt`), hasta 5 días. Lo enviado se toma de la base, nunca del navegador, con su huella (`exemptFingerprint`).
- **El Super-Admin decide** con el segundo factor reciente y una escritura condicional: aprobar publica al momento con el sello; rechazar exige uno de los seis motivos cerrados y un texto de al menos 10 caracteres, sin datos personales. Sin respuesta, `CAMPAIGN_EXPIRY` la publica sola, sin sello.
- **Lo revisado no cambia:** título, categoría, presupuesto y destino quedan fijos al publicarse; la descripción sí, y la consola marca el cambio con el antes y el después (`exempt_review.text_changed`). Una aprobación solo sirve para publicar después sin otra revisión si la huella no cambió.
- Al liquidar (Sprint 5.19, decisión 149, que cambia la 143): el justificante es opcional; quien pide la liquidación confirma con su casilla que el dinero va al destino declarado, que ve junto a quién se pagará, y quien cofirma lo ve en su página de firma. **La vista de la consola y el dinero que no va a lo declarado (Sprint 5.20c3, decisiones 196, 211, 213 y 214):** «Liquidaciones al 0 %», en Revisiones de la consola (`loadExemptPayouts` en `src/services/admin/exempt-payouts.ts`, solo para el Super-Admin, con auditoría), enseña cada liquidación con su destino, a quién se pagará, la casilla de quien la pidió y con qué cargo (o «entrega automática»), el justificante y la deuda que se le haya puesto; si el dinero fue a otro destino, el Super-Admin pone una deuda por incumplimiento desde la ficha 360º (skill de pagos §9), que es siempre la comisión que correspondía (decisión 214), como mucho la de su tramo con las tarifas de ese día sobre todo lo recaudado. El dinero de una campaña al 0 % nunca paga deudas de la entidad (decisión 211).

## 5. Fiscalidad

Certificado, justificante nominativo, Modelo 182, IVA y facturas mandan en la skill [korum-fiscal-invoicing](../korum-fiscal-invoicing/SKILL.md) (§4 para los donativos). Aquí, solo lo que toca a seguridad y datos:

- El NIF/NIE/CIF se valida con el algoritmo oficial (módulo 23 y dígito de control), se guarda cifrado y se busca por HMAC (`donorTaxIdHmac`, con el que también se calcula la recurrencia del Modelo 182).
- Solo cuentan las donaciones (`DONATION`) completadas y no reembolsadas; nunca recargas (`TOPUP`) ni entradas (`TICKET`).
- El certificado y el Modelo 182 exigen `organization.ley49 === true` **y** `ley49VerifiedAt`; una entidad `SCHOOL_OWNER` (colegio privado con ánimo de lucro) no puede marcar `ley49`.

## 6. Derechos RGPD

- **Acceso y portabilidad:** copia en JSON y PDF desde *Mi cuenta*. **Supresión:** se anonimiza a la persona y se conservan los asientos y los documentos fiscales el tiempo que exige la ley; no se borran filas `DeviceAccount` (se marca su email como `anonimizado:*`). **Consentimientos:** se retiran con el mismo esfuerzo con que se dieron.
- **Plazos:** tabla única en [docs/legal/tabla-de-plazos.md](../../../docs/legal/tabla-de-plazos.md), aplicada por la tarea `DATA_RETENTION_PURGE`. **Un sprint que añade un dato personal añade su fila, con su plazo, antes de cerrarse.**
- Código en `src/core/privacy/`. **Antes de tocar *Mi cuenta*, la exportación, la supresión o un consentimiento, lee [references/privacidad.md](references/privacidad.md).**

## 7. Trazabilidad

- **Toda acción nueva de `AuditLog` se añade a `src/core/audit/audit-catalog.ts`** (su familia) **y a `audit.actions.*` en `messages/{es,ca,en}.json`** (su texto en lenguaje llano). Sin eso fallan `tests/unit/audit-catalog.spec.ts` y el cierre de la suite de integración. Una familia de `CONSOLE_ONLY_CATEGORIES` no la ve ninguna entidad.
- **Cambiar el estado de una iniciativa exige `recordStatusChange`** (`src/services/audit/status-change-audit.ts`) en la misma transacción, con su motivo (`STATUS_CHANGE_REASONS`).
- **Los detalles de una anotación no llevan datos personales.** Si guardan una cuenta, la clave termina en `UserId` y está en `AUDIT_PERSON_KEYS` (`src/core/privacy/retention-unlink.ts`), para que la purga la desvincule; lo vigila `tests/unit/retention-policy.spec.ts`.
- **Antes de tocar el visor de la auditoría (consola o panel), el expediente en PDF o un rastro de seguridad, lee [references/trazabilidad.md](references/trazabilidad.md).**
