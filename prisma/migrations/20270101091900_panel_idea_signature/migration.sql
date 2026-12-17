-- Sprint 5.25f (R-14; decisión del promotor del 2026-11-21): para aprobar una idea, quien firma puede hacerlo dentro del panel con el código de su aplicación de
-- verificación, sin pedir el enlace por email. La firma sigue siendo de la persona, una por cargo y con su auditoría. Liberar dinero no cambia: una liquidación de
-- campaña o del Fondo de actividades solo se firma con el enlace y el código del email, y la base no deja guardar otra cosa.

CREATE TYPE "DoubleCheckMethod" AS ENUM ('EMAIL_LINK', 'PANEL_APP_CODE');

ALTER TABLE "DoubleCheckSignature" ADD COLUMN "method" "DoubleCheckMethod" NOT NULL DEFAULT 'EMAIL_LINK';

-- Por el panel, solo ideas.
ALTER TABLE "DoubleCheckSignature" ADD CONSTRAINT "DoubleCheckSignature_panel_method_check"
  CHECK ("method" = 'EMAIL_LINK' OR ("targetType")::text = 'IDEA_APPROVAL');
