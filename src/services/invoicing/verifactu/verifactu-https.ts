import { request } from 'node:https';
import type { TransportResult, VerifactuOperation, VerifactuTransport } from './verifactu-transport';

/**
 * Envío por HTTPS al servicio web de la AEAT con autenticación de cliente: el certificado electrónico de la sociedad (PKCS#12) y su contraseña, que llegan
 * descifrados desde los Ajustes de la consola y solo viven en memoria. SOAP 1.1, `SOAPAction` vacío (WSDL `SistemaFacturacion.wsdl`). Sin el certificado
 * real, este camino solo se prueba en el 6.1 (decisión 249): con `PAYCOMET_MODE=mock` se usa el simulador.
 */

/** Una remisión de 1.000 registros puede tardar; pasado esto, el resultado es desconocido y se consulta. */
const TIMEOUT_MS = 120_000;
/** Una respuesta de 1.000 líneas no llega a 2 MB; más que esto no es una respuesta de la AEAT. */
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

/**
 * Una alerta TLS del servidor (`ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED`, `ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE`…): con TLS 1.3 el servidor puede rechazar el
 * certificado de cliente después de que el cliente dé el saludo por terminado. No llegó al servicio: es la configuración, no un resultado desconocido.
 */
export const isTlsAlert = (error: unknown): boolean => typeof (error as { code?: unknown } | null)?.code === 'string' && /^ERR_SSL_.*ALERT/.test((error as { code: string }).code);

export interface HttpsTransportOptions {
  endpoint: string;
  pfx: Buffer;
  passphrase: string;
  timeoutMs?: number;
}

export class HttpsVerifactuTransport implements VerifactuTransport {
  constructor(private readonly options: HttpsTransportOptions) {}

  send(_operation: VerifactuOperation, xml: string): Promise<TransportResult> {
    const body = Buffer.from(xml, 'utf8');
    return new Promise<TransportResult>((resolve) => {
      let settled = false;
      // Solo cuenta como enviado si la conexión segura llegó a establecerse y el mensaje salió entero: un certificado rechazado en el saludo TLS no envía nada.
      let connected = false;
      let bodySent = false;
      const finish = (result: TransportResult) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      let req: ReturnType<typeof request>;
      try {
        req = request(this.options.endpoint, {
          method: 'POST',
          // Una conexión nueva cada vez: el certificado va en cada petición y así se sabe si el saludo TLS terminó.
          agent: false,
          pfx: this.options.pfx,
          passphrase: this.options.passphrase,
          headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '""', 'Content-Length': body.length },
          timeout: this.options.timeoutMs ?? TIMEOUT_MS
        });
      } catch (error) {
        // Un certificado ilegible o una contraseña errónea fallan antes de conectar: no salió nada.
        finish({ delivered: false, reachedServer: false, reason: error instanceof Error ? error.message : 'connection-setup-failed' });
        return;
      }
      req.on('socket', (socket) => {
        socket.once('secureConnect', () => {
          connected = true;
        });
      });
      req.on('finish', () => {
        bodySent = true;
      });
      req.on('response', (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            res.destroy();
            finish({ delivered: false, reachedServer: true, reason: 'response-too-large' });
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => finish({ delivered: true, status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', (error) => finish({ delivered: false, reachedServer: true, reason: error.message }));
      });
      req.on('timeout', () => {
        req.destroy(new Error('timeout'));
      });
      req.on('error', (error) => finish({ delivered: false, reachedServer: connected && bodySent && !isTlsAlert(error), reason: error.message }));
      req.end(body);
    });
  }
}
