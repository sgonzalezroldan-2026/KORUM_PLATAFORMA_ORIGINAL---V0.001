'use client';

import clsx from 'clsx';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useRef, useState, useSyncExternalStore, useTransition } from 'react';
import { submitSupportTicketAction } from '@/app/[locale]/(public)/[orgSlug]/ayuda/actions';
import { useReauth } from '@/components/account/use-reauth';
import { FormAlert } from '@/components/auth/auth-ui';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { cleanSupportText, clipText, SUPPORT_MESSAGE_MAX, SUPPORT_MESSAGE_MIN, SUPPORT_SUBJECT_MAX, SUPPORT_SUBJECT_MIN, SUPPORT_TOPICS, targetOfTopic, type SupportTopicValue } from '@/core/support/support-text';
import { Link } from '@/i18n/navigation';
import { authClient } from '@/lib/auth/auth-client';
import { safeNextPath } from '@/lib/auth/protected-paths';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { helpPath } from '@/lib/seo/portal-routes';
import type { Locale } from '@/i18n/routing';

/**
 * Formulario de soporte (`help-routing-select` del prototipo). Escribir exige una sesión con el email verificado: así la consulta es de quien la
 * envía, tiene su código y se ve en *Mi cuenta*. La página del portal se genera una vez y se comparte, por lo que la sesión se consulta en el
 * navegador. «Corregir mis datos» pide antes confirmar la identidad (código por email) y abre la solicitud RGPD de rectificación. Los errores de
 * texto se detectan también aquí (con los mismos mínimos que el servidor), se asocian a su campo y mueven el foco al primero que falla.
 */

/** La parte de la dirección tras «?». Se lee así porque al volver del acceso se navega sin recargar y la dirección cambia después del primer pintado. */
const subscribeNothing = () => () => undefined;
const readSearch = () => window.location.search;
const serverSearch = () => '';

const fieldClass = (invalid: boolean) => clsx('min-h-11 w-full rounded-xl border-2 bg-white px-3 py-2 font-semibold', invalid ? 'border-red-700' : 'border-patio-rule-strong');

type Sent = { ticketCode: string; rectification: boolean };

/** La petición de retirar una imagen que llega desde «Pedir que se retire esta imagen» (Sprint 5.24a): su tema y de qué imagen se trata, en la dirección. */
function imageRequestFrom(search: string): { about: string } | null {
  const params = new URLSearchParams(search);
  return params.get('tema') === 'imagen' ? { about: clipText(cleanSupportText(params.get('de') ?? ''), SUPPORT_SUBJECT_MAX) } : null;
}

/**
 * «¿Algún problema con este pago?» desde un recibo (Sprint 5.25a, R-08): el tema «pago» y la referencia del pago, solo para escribir el asunto. No da acceso a
 * nada: para escribir hay que entrar como siempre. La referencia se limpia (solo letras, números, «#» y guiones).
 */
function paymentRequestFrom(search: string): { reference: string } | null {
  const params = new URLSearchParams(search);
  return params.get('tema') === 'pago' ? { reference: (params.get('referencia') ?? '').replace(/[^A-Za-z0-9#-]/g, '').slice(0, 40) } : null;
}

/** El acceso que devuelve a la consulta del pago, con su referencia. */
function paymentLoginHref(helpHref: string, reference: string, fallback: string): string {
  const next = `${helpHref}?${new URLSearchParams({ tema: 'pago', referencia: reference }).toString()}#support-title`;
  return safeNextPath(next) ? `/login?next=${encodeURIComponent(next)}` : fallback;
}

/** El acceso que devuelve a la petición de retirada. Si el nombre de la imagen no cabe en lo que admite `next` (512 caracteres), va recortado. */
function imageLoginHref(helpHref: string, about: string, fallback: string): string {
  const next = [about, clipText(about, 40)].map((name) => `${helpHref}?tema=imagen&de=${encodeURIComponent(name)}#support-title`).find((path) => safeNextPath(path));
  return next ? `/login?next=${encodeURIComponent(next)}` : fallback;
}

export function SupportForm({ orgSlug, orgName, loginHref, forProfitSchool = false }: { orgSlug: string; orgName: string; loginHref: string; forProfitSchool?: boolean }) {
  const t = useTranslations('portal.help.support');
  const locale = useLocale() as Locale;
  const { data, isPending, error: sessionError, refetch } = authClient.useSession();
  // Con muchas familias detrás de la misma IP, la consulta de la sesión puede llegar al tope por minuto (`429`, Sprint 5.11b): eso no es «sin sesión», así que
  // se sigue esperando y se vuelve a preguntar en unos segundos, en lugar de pedir que entre a quien ya ha entrado.
  const throttled = !data && sessionError?.status === 429;
  const loadingSession = isPending || throttled;
  useEffect(() => {
    if (!throttled) return;
    const timer = setTimeout(() => void refetch(), 5_000);
    return () => clearTimeout(timer);
  }, [throttled, refetch]);
  const email = data?.user.email ?? '';
  const reauth = useReauth(email);
  const ids = { topic: useId(), subject: useId(), message: useId(), hint: useId(), counter: useId(), limits: useId(), routing: useId(), error: useId(), privacy: useId() };
  const search = useSyncExternalStore(subscribeNothing, readSearch, serverSearch);
  const imageRequest = imageRequestFrom(search);
  const paymentRequest = imageRequest ? null : paymentRequestFrom(search);
  // Quien llega sin sesión a pedir que se retire una imagen (o desde «¿Algún problema con este pago?») vuelve, al entrar, con la petición ya elegida.
  const helpHref = localizedPath(locale, helpPath(orgSlug));
  const loginTarget = imageRequest ? imageLoginHref(helpHref, imageRequest.about, loginHref) : paymentRequest ? paymentLoginHref(helpHref, paymentRequest.reference, loginHref) : loginHref;
  // Mientras la persona no elija otra cosa, mandan los de la petición que trae la dirección.
  const [chosenTopic, setTopic] = useState<SupportTopicValue | null>(null);
  const [typedSubject, setSubject] = useState<string | null>(null);
  const topic = chosenTopic ?? (imageRequest ? 'IMAGE_REMOVAL' : paymentRequest ? 'PAYMENT' : 'INITIATIVE');
  const subject =
    typedSubject ??
    (imageRequest?.about
      ? clipText(t('imageSubject', { about: imageRequest.about }), SUPPORT_SUBJECT_MAX)
      : paymentRequest
        ? clipText(paymentRequest.reference ? t('paymentSubject', { reference: paymentRequest.reference }) : t('paymentSubjectPlain'), SUPPORT_SUBJECT_MAX)
        : '');
  const [message, setMessage] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<Sent | null>(null);
  const [pending, startTransition] = useTransition();
  const sentHeading = useRef<HTMLHeadingElement>(null);
  const subjectField = useRef<HTMLInputElement>(null);
  const messageField = useRef<HTMLTextAreaElement>(null);

  // Al enviarse, el formulario se sustituye por la confirmación: el foco va a su título y no se pierde al principio del documento.
  useEffect(() => {
    if (sent) sentHeading.current?.focus();
  }, [sent]);

  /** Mismos mínimos que el servidor: el aviso sale al momento, junto al campo, y el foco va al primero que falla. */
  function invalidField(): 'subject' | 'message' | null {
    if (cleanSupportText(subject).length < SUPPORT_SUBJECT_MIN) return 'subject';
    if (cleanSupportText(message).length < SUPPORT_MESSAGE_MIN) return 'message';
    return null;
  }

  function submit() {
    setError(null);
    startTransition(async () => {
      try {
        const result = await submitSupportTicketAction({ orgSlug, topic, subject, message, locale });
        if (result.status === 'SENT') {
          setSent({ ticketCode: result.ticketCode, rectification: result.rectification });
          setSubject('');
          setMessage('');
        } else if (result.status === 'LOGIN_REQUIRED') setError('errors.login');
        else if (result.reason === 'REAUTH_REQUIRED') reauth.request('email', submit);
        else if (result.reason === 'INVALID_INPUT') setError('errors.invalid');
        else if (result.reason === 'RATE_LIMITED') setError('errors.rateLimited');
        else if (result.reason === 'ACCOUNT_NOT_ALLOWED') setError('errors.account');
        else setError('errors.failed');
      } catch {
        setError('errors.failed');
      }
    });
  }

  function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    const invalid = invalidField();
    if (invalid) {
      setError('errors.invalid');
      (invalid === 'subject' ? subjectField : messageField).current?.focus();
      return;
    }
    if (topic === 'RECTIFICATION') void reauth.ensureFresh(submit);
    else submit();
  }

  if (loadingSession) {
    return (
      <LoadingRegion>
        <Skeleton className="h-40 w-full rounded-2xl" />
      </LoadingRegion>
    );
  }

  if (!data?.session) {
    return (
      <div className="flex flex-col gap-3 rounded-2xl border-2 border-varsity-navy bg-varsity-ivory p-4" data-testid="support-login">
        <h3 className="font-corp text-lg font-extrabold text-varsity-navy">{t('loginTitle')}</h3>
        <p className="text-ink-soft">{t('loginText')}</p>
        <Link href={loginTarget} prefetch={false} className="tactile-btn self-start">
          {t('loginAction')}
        </Link>
      </div>
    );
  }

  if (sent) {
    return (
      <div role="status" className="flex flex-col gap-3 rounded-2xl border-2 border-varsity-emerald bg-emerald-50 p-4" data-testid="support-sent">
        <h3 ref={sentHeading} tabIndex={-1} className="font-corp text-lg font-extrabold text-emerald-950">
          {t('sentTitle')}
        </h3>
        <p className="text-emerald-950">{t('sentText', { code: sent.ticketCode })}</p>
        {sent.rectification ? <p className="text-emerald-950">{t('sentRectification')}</p> : null}
        <div className="flex flex-wrap gap-2">
          <a href={localizedPath(locale, '/mi-cuenta#support')} className="tactile-btn">
            {t('sentAction')}
          </a>
          <button type="button" onClick={() => setSent(null)} className="min-h-11 rounded-xl border-2 border-varsity-navy px-4 font-semibold text-varsity-navy hover:bg-varsity-navy/10">
            {t('another')}
          </button>
        </div>
      </div>
    );
  }

  const invalid = error === 'errors.invalid';
  const topicHint = topic === 'RECTIFICATION' ? t('rectificationHint') : topic === 'IMAGE_REMOVAL' ? t('imageHint', { entity: orgName }) : null;
  const topicDescription = [ids.routing, topicHint ? ids.hint : null].filter(Boolean).join(' ');
  const target = targetOfTopic(topic);

  // El diálogo de confirmación lleva sus propios formularios: va **fuera** de este (un `<form>` dentro de otro rompe la hidratación).
  return (
    <>
      <form onSubmit={onSubmit} className="flex flex-col gap-3" aria-busy={pending} noValidate>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.topic} className="font-bold text-varsity-navy">
            {t('topicLabel')}
          </label>
          <select id={ids.topic} value={topic} onChange={(event) => setTopic(event.target.value as SupportTopicValue)} aria-describedby={topicDescription} className={fieldClass(false)}>
            {SUPPORT_TOPICS.map((option) => (
              <option key={option} value={option}>
                {forProfitSchool && option === 'PAYMENT' ? t('topics.PAYMENT_SCHOOL') : t(`topics.${option}`)}
              </option>
            ))}
          </select>
          <p id={ids.routing} className="text-sm font-semibold text-varsity-navy" data-testid="support-routing">
            {t(`routing.${targetOfTopic(topic)}`)}
          </p>
          {topicHint ? (
            <p id={ids.hint} className="text-sm text-ink-soft">
              {topicHint}
            </p>
          ) : null}
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.subject} className="font-bold text-varsity-navy">
            {t('subjectLabel')}
          </label>
          <input
            id={ids.subject}
            ref={subjectField}
            value={subject}
            onChange={(event) => setSubject(event.target.value)}
            maxLength={SUPPORT_SUBJECT_MAX}
            aria-invalid={invalid && cleanSupportText(subject).length < SUPPORT_SUBJECT_MIN}
            aria-describedby={invalid ? `${ids.limits} ${ids.error}` : ids.limits}
            className={fieldClass(invalid && cleanSupportText(subject).length < SUPPORT_SUBJECT_MIN)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.message} className="font-bold text-varsity-navy">
            {t('messageLabel')}
          </label>
          <textarea
            id={ids.message}
            ref={messageField}
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            maxLength={SUPPORT_MESSAGE_MAX}
            rows={5}
            aria-invalid={invalid && cleanSupportText(message).length < SUPPORT_MESSAGE_MIN}
            aria-describedby={invalid ? `${ids.counter} ${ids.limits} ${ids.privacy} ${ids.error}` : `${ids.counter} ${ids.limits} ${ids.privacy}`}
            className={clsx(fieldClass(invalid && cleanSupportText(message).length < SUPPORT_MESSAGE_MIN), 'min-h-32')}
          />
          <p id={ids.counter} className="text-sm text-ink-soft">
            {t('counter', { count: message.length, max: SUPPORT_MESSAGE_MAX })}
          </p>
          <p id={ids.limits} className="text-sm text-ink-soft">
            {t('limits', { subjectMin: SUPPORT_SUBJECT_MIN, messageMin: SUPPORT_MESSAGE_MIN })}
          </p>
          {/* Lo que se hace con el mensaje, según a quién va (`L-115`; textos de docs/legal/primeras-capas.md §6). */}
          <div id={ids.privacy} className="text-sm text-ink-soft" data-testid="support-privacy">
            <p>{t(`privacy.${target}`, { entity: orgName })}</p>
            <Link href="/privacidad" prefetch={false} className="inline-flex min-h-11 items-center underline">
              {t('privacy.link')}
            </Link>
          </div>
        </div>
        {error ? (
          <div id={ids.error}>
            <FormAlert>
              {t(error, { subjectMin: SUPPORT_SUBJECT_MIN, messageMin: SUPPORT_MESSAGE_MIN, messageMax: SUPPORT_MESSAGE_MAX })}
              {error === 'errors.login' ? (
                <>
                  {' '}
                  <Link href={loginTarget} prefetch={false} className="underline">
                    {t('loginAction')}
                  </Link>
                </>
              ) : null}
            </FormAlert>
          </div>
        ) : null}
        <button type="submit" disabled={pending} className="tactile-btn min-h-11 self-start">
          {pending ? t('sending') : t('send')}
        </button>
      </form>
      {reauth.dialog}
    </>
  );
}
