/**
 * Cómo llega un mensaje a la AEAT (Sprint 5.23): por HTTPS con el certificado de la sociedad (`verifactu-https.ts`) o al simulador (`aeat-simulator.ts`). La
 * cola solo necesita saber si hubo respuesta y, si no la hubo, si el mensaje llegó a salir: un envío que salió y no contestó puede haberse registrado, y
 * entonces se consulta antes de volver a enviarlo.
 */

export type VerifactuOperation = 'REGISTER' | 'QUERY';

export type TransportResult =
  /** La AEAT contestó (con un registro, un `SOAPFault` o algo ilegible). */
  | { delivered: true; status: number; body: string }
  /** Sin respuesta. `reachedServer`: el mensaje salió entero (corte o tiempo agotado después): su resultado es desconocido. */
  | { delivered: false; reachedServer: boolean; reason: string };

export interface VerifactuTransport {
  send(operation: VerifactuOperation, xml: string): Promise<TransportResult>;
}
