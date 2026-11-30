---
name: korum-quorum-antifraud
description: Quórum del buzón de ideas, antifraude en servidor (email canónico y regla padre/madre de máximo 2 cuentas por dispositivo, con privacidad desde el diseño), doble firma mancomunada DIRECTOR + COSIGNER, candado semántico con límites de palabra, fiscalidad (Ley 49/2002, Modelo 182) y derechos RGPD. Cargar siempre que se programen el buzón de ideas, la doble firma, el candado de categorías exentas o el área fiscal y de privacidad.
---

<!-- GENERADO AUTOMÁTICAMENTE desde .agents/skills/korum-quorum-antifraud/SKILL.md por scripts/sync-ai-context.mjs. No editar aquí: edita la fuente y vuelve a ejecutar el script. -->

# Skill · Quórum, antifraude, doble firma y marco fiscal y de privacidad

> **Decisiones del promotor del 2026-11-17 al 2026-11-19, pendientes de construir salvo las que ya dicen que están construidas.** **Las rifas se retiraron** (papeletas, sorteo, acta y ronda extra) en los Sprints 5.12a y 5.12b, y llegan los **vales** en el 5.14. **Fiscalidad:** el certificado solo existe cuando la campaña se consigue y el Modelo 182 recoge las campañas consolidadas en el ejercicio (5.22); lo fiscal pasa a la skill [korum-fiscal-invoicing](../korum-fiscal-invoicing/SKILL.md). **Firma única (5.19, hecho):** la casilla lleva la frase de los estatutos y del órgano de gobierno, en el panel y en el alta, y cada liberación se avisa al email general de la entidad, que es opcional (decisiones 37 y 151; ver §3); se elige también en el alta (5.10c, hecho, decisión 95). **Privacidad (5.10, hecho):** rastros de seguridad desvinculados de la cuenta a los 12 meses, copia de «mis datos» con esos rastros, cambio de email verificado y cruce por huella solo entre cuentas con consentimiento (5.10c, `L-018`). **Quién valida:** el promotor (Regla 04 §2). Hasta el sprint indicado, lo que sigue describe lo que el código hace hoy y **no se adelanta la regla nueva**. Lista completa en [CUMPLIMIENTO §8](../../../docs/CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) (decisiones 21 a 67); orden y fichas en el [plan](../../../docs/PLAN_IMPLEMENTACION_ATOMICO.md).

## 1. Dos formas de participar

1. **Aportar dinero (`💛 Aportar ahora`):** sin registro; en modo invitado solo se pide el email.
2. **Firmar una idea (`✍️ Firmar apoyo`):**
   - Requiere sesión con **email verificado** por enlace mágico u OTP (`user.emailVerified === true`).
   - **Email canónico:** antes de comprobar la unicidad, el servidor normaliza el email: minúsculas, sin sub-alias `+` (`nombre+2@gmail.com` → `nombre@gmail.com`), sin puntos en Gmail/Googlemail, y rechazo de dominios de correo desechable (lista mantenida en `src/core/security/disposable-domains.ts`).
   - **Una firma por email canónico e idea** (`@@unique([ideaId, canonicalEmail])`).

## 2. Regla padre y madre (máximo 2 cuentas por dispositivo)

Permite que madre y padre firmen desde el mismo móvil u ordenador familiar y marca como sospechosa la 3ª cuenta o las ráfagas automatizadas.

**Señales, de menos a más invasiva (privacidad desde el diseño):**

1. **Cookie propia de dispositivo** (`HttpOnly`, `Secure`, `SameSite=Lax`, firmada, 13 meses). Se crea solo cuando la persona firma una idea, porque es necesaria para el servicio que ha pedido (votación segura). En base de datos se guarda solo su hash (`Device.cookieIdHash`).
2. **Subred IP** (`/24` en IPv4, `/48` en IPv6), guardada solo como HMAC (`ipSubnetHash`) y únicamente para detectar ráfagas.
3. **Huella de navegador:** solo con **consentimiento** expreso (`ConsentPurpose.DEVICE_FINGERPRINT`) y siempre como HMAC (`Device.fingerprintHmac`). Sin consentimiento el sistema funciona igual con las señales 1 y 2.

La validez legal de este diseño (LSSI art. 22.2 y RGPD) está en la lista de comprobación del abogado ([docs/CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md](../../../docs/CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) §5).

```typescript
export interface SignatureAuditResult {
  status: 'VERIFIED' | 'SUSPICIOUS';
  /** Clave de traducción del motivo (los textos viven en messages/{es,ca,en}.json). */
  reasonKey: 'ideas.audit.ipBurst' | 'ideas.audit.firstAccount' | 'ideas.audit.secondAccount' | 'ideas.audit.tooManyAccounts';
  deviceAccountOrder: number;
}

export function evaluateIdeaSignatureFraud(params: {
  deviceAccountOrder: number;
  ipBurstSignaturesLast10Min: number;
}): SignatureAuditResult {
  const { deviceAccountOrder } = params;
  if (params.ipBurstSignaturesLast10Min >= 6) return { status: 'SUSPICIOUS', reasonKey: 'ideas.audit.ipBurst', deviceAccountOrder };
  if (deviceAccountOrder > 2) return { status: 'SUSPICIOUS', reasonKey: 'ideas.audit.tooManyAccounts', deviceAccountOrder };
  return { status: 'VERIFIED', reasonKey: deviceAccountOrder === 1 ? 'ideas.audit.firstAccount' : 'ideas.audit.secondAccount', deviceAccountOrder };
}
```

El email canónico está en `src/core/security/email-normalizer.ts` y el orden lo calcula `signIdea` (`device-quorum.service.ts`):

- **Una firma por persona e idea:** se comprueba por email canónico y por `userId`; cambiar de email no da otra firma.
- **La cuenta se identifica por `userId`** y su orden se fija al llegar al dispositivo. Con consentimiento e IP válida, cuentan juntos los dispositivos con la **misma huella y la misma red en los últimos 30 días**: solo la huella no basta, porque dos móviles iguales de dos familias pueden darla idéntica. **De esos otros dispositivos solo cuentan las cuentas cuyo último consentimiento lo concede** (Sprint 5.10c, `L-018`): quien comparte el móvil con una persona que consintió no entra en la cuenta de otro dispositivo por una huella que no autorizó.
- **Dar por buena una firma en revisión** (la entidad, desde Aprobaciones) exige uno de los motivos de `REVALIDATION_REASONS` (familia que comparte el dispositivo, red del centro o de un acto, la persona lo ha confirmado, otro motivo comprobado), sin texto libre; queda en `IdeaSignatureAudit.revalidationReason` (con su `CHECK`) y en la auditoría (decisión 93, `L-007`). El aviso a la familia no habla de sospecha: dice que el centro la revisará y que se le puede escribir desde «FAQ y soporte».
- **Ráfaga:** firmas previas de la misma subred, por idea, en 10 minutos. Sin una IP válida se usa el grupo común `unknown-ip`, que también cuenta.
- **Retirar el consentimiento** borra la huella de todos los dispositivos de esa persona y devuelve su orden al de llegada en cada uno (`clearFingerprintsOf`).

Textos de referencia en castellano para esas claves: `⚠️ Muchas firmas desde la misma red en menos de 10 minutos.` · `1ª cuenta familiar en este dispositivo (verificada).` · `2ª cuenta familiar en el mismo dispositivo (padre/madre, verificada).` · `⚠️ {n}ª cuenta firmando desde el mismo dispositivo (máximo 2 por familia).`

- **Interfaz y petición (Sprint 3.6):** `signIdeaForRequest` y `proposeIdeaForRequest` (`src/services/ideas/idea-requests.service.ts`) las llama la Server Action del buzón, que entrega la IP de `trustedClientIp` y la cookie `korum_device`; sin IP válida se abre la alerta `TRUSTED_IP_MISSING`. La firma y la supresión usan el **mismo** `DATA_HMAC_SECRET`. El alias de una idea es siempre `#FAM-NNNN` y lo genera el servidor (`generateIdeaAlias`). La huella solo se calcula y envía tras el consentimiento y se retira con un clic en el propio buzón.

## 3. Doble firma mancomunada (`DIRECTOR` + `COSIGNER`), o firma única si la entidad la elige

> **Modo de firma (decisión del promotor, 2026-11-12):** `Organization.signatureMode` es `DOUBLE` (por defecto) o `SINGLE`. Lo cambia `DIRECTOR` desde los ajustes, con el código reciente y una confirmación expresa, **al instante y sin el Super-Admin** (`changeSignatureMode`). Con `SINGLE` el puesto de `COSIGNER` desaparece (su cuenta no se borra), basta la firma de `DIRECTOR` (`evaluateDoubleCheck` lee el modo cada vez y devuelve `mode`; `requiredRolesFor`) y la entidad asume la responsabilidad. Los relevos de firmantes no esperan ningún visto bueno: la invitación sale al momento, quien sale recibe un aviso (sin veto; solo quien propuso el relevo lo retira) y todo queda en `AuditLog`. El Super-Admin no da de baja ni confirma puestos.

- **Firma única desde el Sprint 5.19 (decisiones 37 y 151):** pasar a `SINGLE` enseña los textos validados de [primeras-capas §9](../../../docs/legal/primeras-capas.md) (la casilla dice que el modo es conforme con los estatutos y con lo acordado por el órgano de gobierno). Cada liberación de dinero aprobada con firma única se avisa al `Organization.generalEmail`, si lo hay (`queueReleaseNotice`); es opcional: sin él, el panel lo recuerda en los ajustes y en Liquidaciones y la auditoría guarda `generalEmailNotified: false`. Cambiar o quitar ese email avisa a la dirección anterior (`org.generalEmailChanged`), sin la nueva y con un tope de 3 cambios al día por entidad; pasado el tope el cambio no se guarda (no se verifica: sin tope serviría para escribir a direcciones ajenas, y así ninguna dirección se sustituye sin su aviso).
- La doble firma exige **dos registros en `DoubleCheckSignature` de dos personas distintas**, una con rol `DIRECTOR` y otra con rol `COSIGNER`, para:
  1. Pasar una idea con quórum (`DOUBLE_CHECK`) a `BUDGETING`.
  2. Liberar fondos (`ESCROW_PAYOUT`) hacia la cuenta de la entidad (desde el Sprint 5.19, nunca a un proveedor, y solo con el destino del dinero confirmado por quien la pidió: una liquidación antigua con otro destino o sin esa confirmación no se puede firmar ni aprobar, se pide de nuevo). **Única salida sin firmas (Sprint 5.19a2, decisión 148):** la entrega automática del día 85 de una campaña conseguida o del Fondo que nadie ha liquidado, que no lleva firmas, ni quién la pidió, ni confirmación del destino; la aprueba la plataforma por el mismo camino, con todos los demás bloqueos, y la base de datos solo la admite con su marca (`autoDeliveredAt`) y un cobro en su día 85 (skill de pagos §8).
- Cada firma guarda `signatureHash`, HMAC de la entidad, el tipo y el id del objetivo, lo firmado (`targetDigest`: importe, cuenta destino y justificante adjunto de una liquidación; texto de una idea), el firmante, su rol, la fila de su cargo (`membershipId`), la fecha y `otpVerifiedAt`. Si cambia lo firmado, o quien firmó pierde el cargo, la firma deja de valer, aunque luego se le devuelva: un trigger impide editar el rol de una fila de `OrganizationMember`, así que recuperarlo crea una fila nueva. Al volver a firmar ese rol, la firma antigua se sustituye y se copia entera a `AuditLog` (`double_check.signature_superseded`), con lo necesario para verificar su huella.
- **Toda firma exige enlace + OTP + la sesión de esa misma persona**, con 2FA activado. El Super-Admin y las cuentas anonimizadas nunca firman. Dos cuentas con la misma bandeja de entrada canónica cuentan como una sola persona (`SAME_INBOX`). `completeSignature` no aprueba una liquidación: quien llama ejecuta `approvePayout`, que lo vuelve a comprobar todo en la transacción que mueve el dinero. Los intentos denegados quedan en `AuditLog` (`double_check.denied`).
- Tras la 1ª firma (`1/2`), la otra persona recibe un enlace firmado de un solo uso (caduca en 72 h) + OTP de 6 dígitos para firmar en 1 clic desde el móvil.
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
- Al liquidar (Sprint 5.19, decisión 149, que cambia la 143): el justificante es opcional; quien pide la liquidación confirma con su casilla que el dinero va al destino declarado, que ve junto a quién se pagará, y quien cofirma lo ve en su página de firma. La vista de la consola y qué pasa si no va a lo declarado, en el Sprint 5.20c (N33).

## 5. Fiscalidad (Ley 49/2002 y Modelo 182)

1. **Separación de conceptos:** recargas (`TOPUP`) y entradas (`TICKET`) nunca aparecen en certificados; solo las **donaciones (`DONATION`) completadas y no reembolsadas**.
2. **Certificado fiscal y Modelo 182** solo si `organization.ley49 === true` **y** `ley49VerifiedAt` no es nulo (fundaciones y asociaciones declaradas de utilidad pública que lo hayan acreditado). El panel de la entidad ofrece en enero la descarga del fichero del **Modelo 182** (registro de declarante y registros de declarados, en formato de longitud fija de la AEAT), con el NIF, nombre, provincia, importe y marca de recurrencia de cada donante (calculada por `donorTaxIdHmac` sobre los dos ejercicios anteriores).
3. **Resto de entidades** (la mayoría de AMPAs y clubes): se emite un **justificante nominativo de aportación**, sin efectos fiscales.
4. **Validación de NIF/NIE/CIF** con el algoritmo oficial (módulo 23 para DNI/NIE y dígito de control para CIF).
5. **Ojo:** las cantidades aportadas a un **colegio privado con ánimo de lucro** pueden no ser donaciones a efectos fiscales; el alta de una entidad `SCHOOL_OWNER` no puede marcar `ley49` y su tratamiento lo confirma la asesoría (ver la lista del abogado).

## 6. Derechos RGPD

- **Acceso y portabilidad:** exportación en JSON y PDF de los datos de la persona desde *Mi cuenta* (`PrivacyRequest` `EXPORT`), en menos de un mes.
- **Supresión (derecho al olvido):** se anonimizan nombre, email, NIF, tokens e identificadores de dispositivo (`gdprAnonymizedAt`) y se **conservan** los asientos y documentos fiscales el tiempo que exige la ley (Ley General Tributaria y normativa contable), sin datos que identifiquen a la persona más allá de lo obligatorio.
- **Oposición y consentimientos:** cada consentimiento (`ConsentRecord`) se puede retirar desde *Mi cuenta* con el mismo esfuerzo con el que se dio.
- Plazos de conservación: **tabla única en [docs/legal/tabla-de-plazos.md](../../../docs/legal/tabla-de-plazos.md)** (resumida en [CUMPLIMIENTO §6](../../../docs/CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md)), aplicados por la tarea `DATA_RETENTION_PURGE`. Un sprint que añade un dato personal añade su fila en la tabla, con su plazo, antes de cerrarse.
- **Interfaz (Sprint 3.7):** *Mi cuenta* (`/mi-cuenta`) ofrece retirar la huella (`source: cuenta`), descargar los datos en JSON y PDF (`POST /api/cuenta/exportar`) y suprimir la cuenta (`eraseAccountAction`), con `account-privacy.service.ts` (solicitud `PrivacyRequest` por operación y tope diario por persona). Exportar y suprimir exigen una prueba de identidad de los últimos 10 minutos en esa sesión: la interfaz pregunta con `accountReauthIsFresh` (sin rastro) y pide un código por email; la operación lo vuelve a comprobar con `requireVerifiedAccount`.
- **Dónde está (Sprint 2.5):** `src/core/privacy/` — `consents.ts` (`recordConsent`: retirar la huella llama a `clearFingerprintsOf` al momento), `privacy-requests.ts` (plazo de un mes, email solo como HMAC), `personal-data-export.ts` + `export-pdf.ts` (JSON y PDF con los textos de `privacy.export.*`), `erasure.service.ts` (`erasePersonalData`) y `retention-*.ts`. Al anonimizar **no se borran filas `DeviceAccount`** (el orden de las demás cuentas se calcula con ellas): se sustituye su email canónico por una marca `anonimizado:*`, igual que en `IdeaSignatureAudit` e `Idea.authorCanonicalEmail`.

## 7. Trazabilidad: catálogo y visor de la auditoría (Sprint 5.8a)

- **Toda acción nueva de `AuditLog` se añade a `src/core/audit/audit-catalog.ts`** (su familia) **y a `audit.actions.*` en `messages/{es,ca,en}.json`** (su texto en lenguaje llano). Sin eso fallan `tests/unit/audit-catalog.spec.ts` y el cierre de la suite de integración (`tests/integration/global-setup.ts`), que revisa las acciones escritas de verdad. Una familia de `CONSOLE_ONLY_CATEGORIES` no la ve ninguna entidad.
- **Visor:** consola en `/admin/auditoria` (`getConsoleAudit`) y panel en `/panel/{slug}/auditoria` (`getEntityAudit`: siempre con el `organizationId` de la entidad y la lista cerrada `ENTITY_VISIBLE_ACTIONS`; sin detalle guardado, sin red, sin nombres de quien no firma hoy por ella, sin acciones personales (`PERSONAL_ACTIONS`), sin lecturas ni fallos de consulta de KORUM (`READ_ACTIONS`, `SECURITY_ACTIONS`; el papel de cada cuenta se juzga en la fecha de la fila, `loadKorumPeriods`) y sin distinguir un recurso ajeno de uno inexistente). El email con el que se busca a una persona se traduce a su identificador en una acción de servidor y nunca viaja en la dirección. Detalle en DECISIONES_TECNICAS §2.30.
- **Expediente exportable en PDF (Sprint 5.8b, DECISIONES_TECNICAS §2.31):** `downloadDossier` (`src/repositories/dossier.repository.ts`) de una aportación, una campaña o una liquidación. Consola: los tres tipos (documento interno de KORUM); panel: solo campañas y liquidaciones de la entidad, con lo que entra y sale de lo suyo (`INITIATIVE_ESCROW` y `ORG_PAYABLE`) **sumado por tipo para toda la campaña, nunca por días** (`groupEntityMovements`: con filas por días, una resta entre dos dejaba una aportación sola; la bolsa Matching 2x, además, sin su número ni sus días), sin horas ni números internos, solo con los avisos dirigidos a la entidad (`ENTITY_EMAIL_TEMPLATES`) y sin que se note el Auto-Impulso (tampoco en una taquilla ni cuando KORUM lo recupera: `entityKindOf`). **Nunca lleva** email, NIF, nombre, IP, tarjeta ni identificador de cuenta de quien aporta; nombra a quien firma por la entidad, al titular que recibe la liquidación y, en la consola, al comercio que paga. Cada cifra se contrasta con el libro mayor en una misma foto de la base («COINCIDE» / «NO COINCIDE»), cada descarga deja `dossier.downloaded` antes de entregarse, hay un tope por cuenta y hora (`DOSSIER_RULE`) y la página solo comprueba lo pedido si se llega desde la propia aplicación (`requestIsFromOwnSite`). Un dato nuevo en el PDF se añade en `src/core/dossier/dossier-model.ts`, no en la maquetación.
- **Cambiar el estado de una iniciativa exige `recordStatusChange`** (`src/services/audit/status-change-audit.ts`) en la misma transacción, con el motivo (`STATUS_CHANGE_REASONS`); `tests/unit/status-change-audit.spec.ts` lee el código y falla si falta.
- **Rastros de seguridad sin datos personales:** `account.certificate_denied` y `account.passkey_delete_denied` (`account-probes.ts`: solo si el recurso existe y es de otra persona, con tope por cuenta) y `auth.sign_in_failed_repeatedly` (`src/lib/auth/failed-sign-in.ts`: al tercer fallo seguido y después doblando el hueco, también en el paso del segundo factor; nunca el email tecleado).
