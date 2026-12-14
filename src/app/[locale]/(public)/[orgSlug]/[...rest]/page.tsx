import { notFound } from 'next/navigation';

// Una ruta del portal sin página propia muestra el 404 de la entidad, con su cabecera (Sprint 5.24b).
export default function PortalCatchAllPage() {
  notFound();
}
