-- Sprint 5.24b (N153): la entidad marca «Hemos retirado la imagen» sin haber cambiado ni borrado ninguna desde que se pidió: la consola lo ve y lo comprueba.
ALTER TYPE "OpsAlertType" ADD VALUE 'IMAGE_REMOVAL_UNCHANGED';
