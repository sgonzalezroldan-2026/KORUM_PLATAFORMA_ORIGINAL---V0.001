'use client';

import { useTranslations } from 'next-intl';
import { useState } from 'react';

/**
 * Descargar y compartir la memoria del curso (Sprint 5.25c, R-24). «Compartir» va en dos toques: primero prepara el PDF y después lo manda con el menú del móvil
 * (el navegador solo deja abrir ese menú justo tras un toque, y preparar la hoja tarda). Donde no se pueden compartir ficheros (la mayoría de ordenadores), se
 * descarga. La casilla decide si la hoja lleva los nombres de quienes firman o solo sus cargos. No se prepara nada sin pedirlo: cada PDF queda en la auditoría.
 */
export function CourseReportActions({ baseHref, fileName, shareTitle }: { baseHref: string; fileName: string; shareTitle: string }) {
  const t = useTranslations('panel.courseReport');
  const [names, setNames] = useState(true);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState<{ href: string; file: File } | null>(null);
  const [notice, setNotice] = useState('');
  /** El aviso de «ya podéis enviarlo» solo vale mientras el PDF preparado siga valiendo. */
  const [readyNotice, setReadyNotice] = useState(false);
  const href = `${baseHref}&nombres=${names ? '1' : '0'}`;
  // Un PDF preparado con otra casilla u otro curso ya no vale.
  const file = ready?.href === href ? ready.file : null;

  const save = (blob: Blob) => {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const prepare = async () => {
    setBusy(true);
    setNotice('');
    setReadyNotice(false);
    try {
      const response = await fetch(href, { cache: 'no-store' });
      if (!response.ok) throw new Error(String(response.status));
      const prepared = new File([await response.blob()], fileName, { type: 'application/pdf' });
      if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [prepared] })) {
        setReady({ href, file: prepared });
        setReadyNotice(true);
      } else {
        save(prepared);
        setNotice(t('downloadedInstead'));
      }
    } catch {
      setNotice(t('shareError'));
    } finally {
      setBusy(false);
    }
  };

  const send = async (prepared: File) => {
    try {
      await navigator.share({ files: [prepared], title: shareTitle });
      setReadyNotice(false);
    } catch (error) {
      // Cerrar el menú de compartir no es un fallo.
      if (error instanceof DOMException && error.name === 'AbortError') return;
      save(prepared);
      setReadyNotice(false);
      setNotice(t('downloadedInstead'));
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <label className="inline-flex min-h-11 items-center gap-3 font-semibold text-varsity-navy">
        <input type="checkbox" className="korum-check" checked={names} onChange={(event) => setNames(event.target.checked)} />
        {t('showNames')}
      </label>
      <div className="mobile-stack flex flex-col gap-2 md:flex-row">
        <a href={href} download={fileName} className="inline-flex min-h-11 items-center justify-center rounded-xl bg-varsity-navy px-5 font-extrabold text-white hover:bg-varsity-navy-deep">
          {t('download')}
        </a>
        <button
          type="button"
          // Sin `disabled`: el botón conserva el foco del teclado mientras prepara, que es donde aparece «Enviar el PDF».
          onClick={() => {
            if (!busy) void (file ? send(file) : prepare());
          }}
          aria-disabled={busy}
          className="inline-flex min-h-11 items-center justify-center rounded-xl border-2 border-varsity-navy px-5 font-extrabold text-varsity-navy aria-disabled:opacity-60"
        >
          {busy ? t('preparing') : file ? t('send') : t('share')}
        </button>
      </div>
      <p role="status" className="min-h-6 text-sm font-semibold text-varsity-navy">
        {notice || (readyNotice && file ? t('readyToSend') : '')}
      </p>
    </div>
  );
}
