import { createSecureContext } from 'node:tls';
import { getEnv } from '@/config/env';
import { getKeyring } from '@/config/keyring';
import { DecryptionError, type Keyring } from '@/core/security/crypto';
import { VERIFACTU_QR_BASE_URL, VERIFACTU_QR_TEST_BASE_URL } from '@/core/tax/verifactu/huella';
import type { SistemaInformatico } from '@/core/tax/verifactu/registro';
import type { VerifactuEnvironment } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import { getSecret, readSettingNow } from '@/services/settings/settings.service';
import { getSharedAeatSimulator } from './aeat-simulator';
import { HttpsVerifactuTransport } from './verifactu-https';
import type { VerifactuTransport } from './verifactu-transport';

/**
 * Configuración del envío directo a la AEAT (Sprint 5.23, decisiones 246 a 248). El entorno sale de `PAYCOMET_MODE`: con cobros reales (`live`), el real;
 * con el simulador (`mock`), el de pruebas contra un simulador de la AEAT dentro del propio servidor; con `sandbox`, el de pruebas de verdad. El interruptor
 * (`invoicing.verifactuSending`) decide si las facturas **nuevas** se envían; el NIF, la razón social y el certificado salen solo de los Ajustes de la consola
 * (el certificado y su contraseña, cifrados; el NIF y la razón social, que van impresos en cada factura, como ajustes) o de sus variables de respaldo, nunca del
 * código.
 */

export const VERIFACTU_SENDING_SETTING = 'invoicing.verifactuSending' as const;

type PaycometMode = 'mock' | 'sandbox' | 'live';

export const verifactuEnvironmentOf = (mode: PaycometMode): VerifactuEnvironment => (mode === 'live' ? 'PRODUCTION' : 'TEST');

/** Servicio web de remisión y consulta (WSDL `SistemaFacturacion.wsdl`): el de certificado de persona o de representante, no el de sello. */
export const VERIFACTU_ENDPOINTS: Readonly<Record<VerifactuEnvironment, string>> = {
  TEST: 'https://prewww1.aeat.es/wlpl/TIKE-CONT/ws/SistemaFacturacion/VerifactuSOAP',
  PRODUCTION: 'https://www1.agenciatributaria.gob.es/wlpl/TIKE-CONT/ws/SistemaFacturacion/VerifactuSOAP'
};

export const qrBaseUrlOf = (environment: VerifactuEnvironment): string => (environment === 'PRODUCTION' ? VERIFACTU_QR_BASE_URL : VERIFACTU_QR_TEST_BASE_URL);

/**
 * Identificación del sistema informático de facturación (la misma que firma la declaración responsable, `docs/legal/declaracion-responsable-sif.md`): KORUM
 * produce su propio sistema y lo usa solo en modo VERI*FACTU, para un único obligado (ella misma). Una instalación por entorno.
 */
export const KORUM_SIF = { name: 'KORUM', id: 'KO', version: '1.0' } as const;

export function sistemaInformaticoOf(issuer: { name: string; taxId: string }, environment: VerifactuEnvironment): SistemaInformatico {
  return { producerName: issuer.name, producerTaxId: issuer.taxId, ...KORUM_SIF, installationNumber: environment === 'PRODUCTION' ? 'KORUM-1' : 'KORUM-PRUEBAS-1' };
}

/**
 * Entorno al que irá una factura que se emite ahora, o `null` si el envío está apagado. Se lee dentro de la transacción de la cadena, tras su bloqueo, y sin la
 * caché de los ajustes: la consola toma el mismo bloqueo para no dejar apagarlo con una factura ya emitida para el entorno real, y con varios servidores la
 * caché de otro aún diría lo de antes.
 */
export async function environmentForNewInvoice(tx: Db, mode?: PaycometMode): Promise<VerifactuEnvironment | null> {
  const sending = await readSettingNow(tx, VERIFACTU_SENDING_SETTING);
  return sending === 'ON' ? verifactuEnvironmentOf(mode ?? getEnv().PAYCOMET_MODE) : null;
}

/** Quien envía a la AEAT: el entorno, el transporte y lo que falta configurar (sin certificado no se envía nada y la consola lo avisa). */
export interface VerifactuSender {
  environment: VerifactuEnvironment;
  transport: VerifactuTransport;
  /** Claves de los Ajustes que faltan o no se pueden usar (un certificado que no se abre con su contraseña) para enviar. Vacío si se puede. */
  missing: string[];
  /** Para descifrar el NIF del destinatario de una factura completa. */
  keyring: Keyring;
}

/** El certificado (.p12 o .pfx en base64, con o sin saltos de línea) como bytes. */
const certificateBytes = (certificate: string): Buffer => Buffer.from(certificate.replace(/\s+/g, ''), 'base64');

/** ¿Se abre el certificado con su contraseña? Sin llamar a nadie: la conexión con la AEAT se comprueba con el primer envío. */
export function certificateOpens(certificate: string, password: string): boolean {
  try {
    createSecureContext({ pfx: certificateBytes(certificate), passphrase: password });
    return true;
  } catch {
    return false;
  }
}

/** Sin certificado: un transporte que nunca envía (la cola ya se para antes por `missing`). */
const NO_TRANSPORT: VerifactuTransport = { send: async () => ({ delivered: false, reachedServer: false, reason: 'no-certificate' }) };

/**
 * Un secreto que no se puede descifrar (la clave con que se guardó ya no está, tras una rotación sin la anterior) cuenta como que falta: la cola lo avisa como un
 * fallo de configuración en lugar de fallar en cada ejecución sin decir por qué.
 */
async function readSecret(db: Db, keyring: Keyring, key: 'invoicing.aeatCertificate' | 'invoicing.aeatCertificatePassword'): Promise<string | undefined> {
  try {
    return await getSecret(db, keyring, key);
  } catch (error) {
    if (error instanceof DecryptionError) return undefined;
    throw error;
  }
}

export async function buildVerifactuSender(db: Db, options: { mode?: PaycometMode; keyring?: Keyring } = {}): Promise<VerifactuSender> {
  const mode = options.mode ?? getEnv().PAYCOMET_MODE;
  const keyring = options.keyring ?? getKeyring();
  const environment = verifactuEnvironmentOf(mode);
  if (mode === 'mock') return { environment, transport: getSharedAeatSimulator(), missing: [], keyring };
  const [certificate, password] = await Promise.all([readSecret(db, keyring, 'invoicing.aeatCertificate'), readSecret(db, keyring, 'invoicing.aeatCertificatePassword')]);
  const missing = [...(certificate ? [] : ['invoicing.aeatCertificate']), ...(password ? [] : ['invoicing.aeatCertificatePassword'])];
  if (!certificate || !password) return { environment, transport: NO_TRANSPORT, missing, keyring };
  // Un certificado que no se abre con su contraseña (archivo equivocado, contraseña cambiada) es un fallo de configuración, no una caída de la AEAT.
  if (!certificateOpens(certificate, password)) return { environment, transport: NO_TRANSPORT, missing: ['invoicing.aeatCertificate', 'invoicing.aeatCertificatePassword'], keyring };
  return { environment, transport: new HttpsVerifactuTransport({ endpoint: VERIFACTU_ENDPOINTS[environment], pfx: certificateBytes(certificate), passphrase: password }), missing: [], keyring };
}
