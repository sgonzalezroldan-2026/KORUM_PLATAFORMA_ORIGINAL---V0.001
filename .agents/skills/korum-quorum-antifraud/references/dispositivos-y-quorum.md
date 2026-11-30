# Regla padre y madre: dispositivos, ráfagas y firmas en revisión

> Detalle de la skill `korum-quorum-antifraud` §2. Léelo antes de tocar el buzón de ideas, el antifraude del quórum, la cookie de dispositivo o la huella de navegador. Vuelve a la [skill](../SKILL.md) para lo demás.

Permite que madre y padre firmen desde el mismo móvil u ordenador familiar y marca como sospechosa la 3ª cuenta o las ráfagas automatizadas.

**Señales, de menos a más invasiva (privacidad desde el diseño):**

1. **Cookie propia de dispositivo** (`HttpOnly`, `Secure`, `SameSite=Lax`, firmada, 13 meses). Se crea solo cuando la persona firma una idea, porque es necesaria para el servicio que ha pedido (votación segura). En base de datos se guarda solo su hash (`Device.cookieIdHash`).
2. **Subred IP** (`/24` en IPv4, `/48` en IPv6), guardada solo como HMAC (`ipSubnetHash`) y únicamente para detectar ráfagas.
3. **Huella de navegador:** solo con **consentimiento** expreso (`ConsentPurpose.DEVICE_FINGERPRINT`) y siempre como HMAC (`Device.fingerprintHmac`). Sin consentimiento el sistema funciona igual con las señales 1 y 2.

La validez legal de este diseño (LSSI art. 22.2 y RGPD) está en la lista de comprobación del abogado ([docs/CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md](../../../../docs/CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) §5).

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
