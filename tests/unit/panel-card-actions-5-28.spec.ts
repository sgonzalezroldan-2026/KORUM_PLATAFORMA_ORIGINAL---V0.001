import { describe, expect, it } from 'vitest';
import ca from '../../messages/ca.json';
import en from '../../messages/en.json';
import es from '../../messages/es.json';

/**
 * Sprint 5.28 (entrega 4): los botones de cada tarjeta del cuadro de mandos enseñan un nombre corto («Liquidar», «Cartel A4 con QR») y llevan
 * en `aria-label` el nombre largo con el título de la campaña. WCAG 2.5.3 (etiqueta en el nombre): el texto visible tiene que estar dentro del
 * nombre accesible, para que quien maneja la pantalla con la voz pueda decir lo que ve. Esta prueba lo vigila en los tres idiomas.
 */
const PAIRS = {
  settle: 'settle',
  edit: 'editInStudio',
  view: 'viewInStudio',
  poster: 'poster',
  public: 'viewPublic',
  decide: 'decideExpired',
  vote: 'followVote',
  refund: 'followRefund'
} as const;

describe('Tarjetas del cuadro de mandos: el nombre visible está dentro del nombre accesible (WCAG 2.5.3)', () => {
  for (const [locale, messages] of [['es', es], ['ca', ca], ['en', en]] as const) {
    it(`en ${locale}, cada acción corta cabe en su nombre largo`, () => {
      const card = messages.panel.dashboard.card as unknown as Record<string, string> & { action: Record<string, string> };
      for (const [short, long] of Object.entries(PAIRS)) {
        const visible = card.action[short];
        const name = card[long];
        expect(visible, `${locale}: card.action.${short}`).toBeTruthy();
        expect(name, `${locale}: card.${long}`).toBeTruthy();
        expect(name!.toLocaleLowerCase(locale), `${locale}: «${visible}» dentro de «${name}»`).toContain(visible!.toLocaleLowerCase(locale));
      }
    });
  }
});
