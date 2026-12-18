import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MotiveSurvey } from '@/components/checkout/motive-survey';
import { CampaignFeedbackCard } from '@/components/panel/campaign-feedback-card';
import { renderWithIntl } from '../utils/render-with-intl';

const answerMotiveAction = vi.fn();
const answerCampaignFeedbackAction = vi.fn();
vi.mock('@/app/[locale]/(public)/[orgSlug]/iniciativas/[id]/aportar/resultado/actions', () => ({ answerMotiveAction: (...args: unknown[]) => answerMotiveAction(...args) }));
vi.mock('@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/feedback-actions', () => ({ answerCampaignFeedbackAction: (...args: unknown[]) => answerCampaignFeedbackAction(...args) }));

/** Sprint 5.26 (R-28; decisiones 264 y 265): las dos preguntas de una sola respuesta, que se pueden dejar y que no piden escribir nada. */

beforeEach(() => {
  answerMotiveAction.mockReset();
  answerCampaignFeedbackAction.mockReset();
});

const survey = { orgSlug: 'colegio-sol', initiativeId: 7, order: 'KR7', signature: 'firma' };

describe('«¿Qué te ha animado a aportar?» tras pagar', () => {
  it('ofrece cuatro respuestas y «Ahora no», y el reto del curso solo a quien aportó con uno', () => {
    const { unmount } = renderWithIntl(<MotiveSurvey {...survey} hasChallenge={false} />);
    expect(screen.getByRole('heading', { name: '¿Qué te ha animado a aportar?' })).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['La iniciativa en sí', 'Me toca de cerca', 'Me lo han pedido', 'Apoyar a la entidad', 'Ahora no']);
    unmount();
    renderWithIntl(<MotiveSurvey {...survey} hasChallenge />);
    expect(screen.getByRole('button', { name: 'El reto de mi curso o equipo' })).toBeInTheDocument();
  });

  it('envía la respuesta elegida con el enlace firmado del pago y da las gracias con el foco en el mensaje', async () => {
    answerMotiveAction.mockResolvedValue('ANSWERED');
    renderWithIntl(<MotiveSurvey {...survey} hasChallenge />);
    fireEvent.click(screen.getByRole('button', { name: 'Me toca de cerca' }));
    const done = await screen.findByTestId('motive-survey-done');
    expect(answerMotiveAction).toHaveBeenCalledWith({ ...survey, answer: 'CLOSE_TO_ME' });
    expect(done).toHaveTextContent('Gracias por contárnoslo.');
    expect(done).toHaveAttribute('role', 'status');
    await waitFor(() => expect(done).toHaveFocus());
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('«Ahora no» cierra la pregunta sin dar una respuesta', async () => {
    answerMotiveAction.mockResolvedValue('ANSWERED');
    renderWithIntl(<MotiveSurvey {...survey} hasChallenge={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ahora no' }));
    expect(await screen.findByTestId('motive-survey-done')).toHaveTextContent('Sin problema. Gracias por aportar.');
    expect(answerMotiveAction).toHaveBeenCalledWith({ ...survey, answer: 'SKIP' });
  });

  it('si no se puede guardar lo dice con un aviso y deja claro que el pago está hecho', async () => {
    answerMotiveAction.mockRejectedValue(new Error('red'));
    const { unmount } = renderWithIntl(<MotiveSurvey {...survey} hasChallenge={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'La iniciativa en sí' }));
    const failed = await screen.findByRole('alert');
    expect(failed).toHaveTextContent('Tu aportación ya está hecha');
    unmount();
    answerMotiveAction.mockResolvedValue('NOT_FOUND');
    renderWithIntl(<MotiveSurvey {...survey} hasChallenge={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'La iniciativa en sí' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('habla de iniciativa y nunca de campaña, y en catalán y en inglés usa el apóstrofo tipográfico', () => {
    const { unmount } = renderWithIntl(<MotiveSurvey {...survey} hasChallenge />, 'ca');
    expect(screen.getByRole('heading')).toHaveTextContent('Què t’ha animat a aportar?');
    unmount();
    renderWithIntl(<MotiveSurvey {...survey} hasChallenge />, 'en');
    expect(screen.getByRole('heading')).toHaveTextContent('What encouraged you to contribute?');
  });
});

describe('«¿Cómo ha ido?» al terminar una campaña', () => {
  const items = [
    { initiativeId: 11, title: 'Pizarras para ESO', achieved: true },
    { initiativeId: 12, title: 'Excursión a la sierra', achieved: false }
  ];

  it('pregunta por cada campaña terminada con cuatro respuestas y «Ahora no», y dice si se consiguió', () => {
    renderWithIntl(<CampaignFeedbackCard orgSlug="colegio-sol" items={items} />);
    expect(screen.getByText('¡La campaña «Pizarras para ESO» ha conseguido su meta! ¿Cómo ha ido?')).toBeInTheDocument();
    expect(screen.getByText('La campaña «Excursión a la sierra» ha terminado. ¿Cómo ha ido?')).toBeInTheDocument();
    expect(screen.getAllByTestId('feedback-VERY_GOOD')).toHaveLength(2);
    expect(screen.getAllByTestId('feedback-skip')).toHaveLength(2);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('responde una campaña sin tocar la otra', async () => {
    answerCampaignFeedbackAction.mockResolvedValue({ status: 'OK' });
    renderWithIntl(<CampaignFeedbackCard orgSlug="colegio-sol" items={items} />);
    fireEvent.click(screen.getAllByTestId('feedback-GOOD')[0]!);
    const done = await screen.findByTestId('campaign-feedback-done');
    expect(answerCampaignFeedbackAction).toHaveBeenCalledWith('colegio-sol', { initiativeId: 11, rating: 'GOOD' });
    expect(done).toHaveTextContent('Gracias por contárnoslo.');
    await waitFor(() => expect(done).toHaveFocus());
    expect(screen.getAllByTestId('campaign-feedback-question')).toHaveLength(1);
  });

  it('«Ahora no» se guarda como tal y un fallo se avisa', async () => {
    answerCampaignFeedbackAction.mockResolvedValueOnce({ status: 'OK' }).mockResolvedValueOnce({ status: 'ERROR' });
    renderWithIntl(<CampaignFeedbackCard orgSlug="colegio-sol" items={items} />);
    fireEvent.click(screen.getAllByTestId('feedback-skip')[0]!);
    await screen.findByTestId('campaign-feedback-done');
    expect(answerCampaignFeedbackAction).toHaveBeenCalledWith('colegio-sol', { initiativeId: 11, rating: 'SKIP' });
    // «Ahora no» no dice «gracias por contárnoslo»: no se ha contado nada.
    expect(screen.getByTestId('campaign-feedback-done')).toHaveTextContent('No volveremos a preguntar por esta campaña');
    fireEvent.click(screen.getByTestId('feedback-BAD'));
    expect(await screen.findByRole('alert')).toHaveTextContent('No hemos podido guardar tu respuesta');
    // Si falla, la pregunta sigue ahí para reintentar sin recargar.
    expect(screen.getByTestId('feedback-BAD')).toBeEnabled();
    answerCampaignFeedbackAction.mockResolvedValueOnce({ status: 'OK' });
    fireEvent.click(screen.getByTestId('feedback-BAD'));
    await waitFor(() => expect(screen.queryByTestId('campaign-feedback-question')).toBeNull());
  });
});
