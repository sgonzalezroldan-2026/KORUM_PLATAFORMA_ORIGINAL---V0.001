-- Sprint 5.20a2 · «KORUM cubre la pasarela» (decisión 174): un pago empezado con la pasarela cubierta guarda esa promesa. A quien paga por encima de la meta se le
-- dice que la pasarela de su pago la paga KORUM; si KORUM la deja de cubrir mientras el banco confirma el cobro, el pago la sigue guardando a 0.
ALTER TABLE "Contribution" ADD COLUMN "gatewayCoverPromised" BOOLEAN NOT NULL DEFAULT false;
