/**
 * Enlace para compartir por WhatsApp (`wa.me`), el único uso de WhatsApp en KORUM: abre la aplicación con el mensaje escrito y la persona decide si lo envía
 * y a quién (EXPERIENCIA §4; nunca se envían mensajes automáticos). Lo usan el diálogo de compartir, la pantalla tras pagar y los emails a quien aportó.
 */
export function whatsappShareUrl(message: string, link: string): string {
  return `https://wa.me/?text=${encodeURIComponent(`${message} ${link}`)}`;
}

/** Enlace de la ficha con el grupo elegido: la página sigue teniendo una sola canónica, solo cambia la imagen social. */
export function buildShareUrl(url: string, groupSlug: string): string {
  if (groupSlug === '') return url;
  const target = new URL(url);
  target.searchParams.set('grupo', groupSlug);
  return target.toString();
}
