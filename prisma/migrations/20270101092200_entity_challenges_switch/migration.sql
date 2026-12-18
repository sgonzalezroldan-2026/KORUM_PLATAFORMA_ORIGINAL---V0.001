-- Sprint 5.27a (decisión 266): interruptor de los retos por grupos para toda la entidad.
-- Encendido por defecto: lo que ya existe se queda como está. Apagado, ninguna ficha de la entidad enseña el reto ni el pago pide el grupo.
ALTER TABLE "Organization" ADD COLUMN "challengesEnabled" BOOLEAN NOT NULL DEFAULT true;
