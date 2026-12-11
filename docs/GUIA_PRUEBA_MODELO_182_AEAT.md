# Guía para probar el fichero del Modelo 182 en el entorno de pruebas de la Agencia Tributaria

> **Para quién:** el promotor, con su certificado digital instalado en el navegador. **Cuánto tarda:** unos 20 minutos.
> **Para qué:** comprobar que la Agencia Tributaria acepta el formato del fichero que KORUM genera (decisión 46). Es un entorno **de pruebas**: lo que se sube ahí no se presenta de verdad ni tiene efectos.
> **Preparada en el Sprint 5.22a (2026-12-11).** El fichero lleva **tu NIF** como declarante (tiene que coincidir con el de tu certificado), así que se guarda siempre **fuera del proyecto** y no se sube a GitHub.

## 1. Crear el fichero de prueba

1. En Visual Studio Code, abre una terminal (menú *Terminal* → *Nuevo terminal*).
2. Copia esta orden, cambia lo que va en mayúsculas y pulsa Intro:

   ```powershell
   npx tsx scripts/modelo182-prueba-aeat.ts --nif TU_NIF --nombre "APELLIDOS NOMBRE" --telefono 6XXXXXXXX --salida "$HOME\Downloads\modelo182-prueba.txt"
   ```

   - `--nif`: el NIF de tu certificado digital.
   - `--nombre`: tus apellidos y nombre, como en el certificado.
   - `--telefono`: un teléfono de 9 cifras.
3. Debe responder algo como `Fichero escrito: …\Downloads\modelo182-prueba.txt` y `Ejercicio 2026 · 4 donantes (F, F, J, E) · total 1150.00 €`.

El fichero trae cuatro donantes ficticios, uno de cada tipo:

| Donante | Tipo | Importe | Qué comprueba |
| :--- | :--- | ---: | :--- |
| PRUEBA UNO, FAMILIA | Persona física | 150,00 € | Deducción del 80 % (hasta 250 €) |
| PRUEBA DOS, FAMILIA | Persona física | 400,00 € | Recurrencia (300 € y 350 € los dos años anteriores) |
| COMERCIO PRUEBA SL | Persona jurídica | 500,00 € | Deducción del 40 % |
| COMUNIDAD DE BIENES PRUEBA | Entidad en atribución de rentas | 100,00 € | Tipo `E` |

Para probar también la **complementaria** y la **sustitutiva**, crea otros dos ficheros con la misma orden, cambiando el final:

- Complementaria (lleva solo a la comunidad de bienes, como si hubiera faltado en la primera): `--tipo C --anterior 1822026000001 --salida "$HOME\Downloads\modelo182-prueba-C.txt"`
- Sustitutiva (lleva a los cuatro y sustituye a la primera): `--tipo S --anterior 1822026000001 --salida "$HOME\Downloads\modelo182-prueba-S.txt"`

Si usas el ejercicio 2025, el número anterior es `1822025000001`.

## 2. Subirlo al entorno de pruebas

1. Entra en el portal de pruebas de la Agencia Tributaria: <https://preportal.aeat.es/PRE-Exteriores/Inicio/Inicio.html>.
2. Busca la presentación de declaraciones informativas mediante fichero (TGVI online). El enlace directo es <https://prewww1.aeat.es/wlpl/OVPT-NTGV/TGVIOnline>.
3. Identifícate con tu certificado digital.
4. Elige el **Modelo 182** y el **ejercicio 2026**. Si el entorno de pruebas todavía no ofrece el 2026, repite el paso 1 añadiendo `--ejercicio 2025` a la orden y elige 2025.
5. Selecciona el fichero `modelo182-prueba.txt` de tu carpeta de Descargas.
6. Pulsa **Validar** (no hace falta presentar).
7. Repite los pasos 5 y 6 con `modelo182-prueba-C.txt` y con `modelo182-prueba-S.txt`. La complementaria y la sustitutiva citan a la primera (`…000001`): si el entorno de pruebas pide que esa primera esté **presentada**, presenta antes la primera (en pruebas no tiene efectos) y vuelve a validarlas.
8. Para saber si la sustitutiva anula también la complementaria, hazlo en este orden: presenta la primera (`modelo182-prueba.txt`), después presenta la complementaria (`modelo182-prueba-C.txt`) y, por último, valida la sustitutiva (`modelo182-prueba-S.txt`).

## 3. Cómo leer el resultado

- **Prueba superada:** la validación no da ningún error de formato (longitud de los registros, posiciones, totales, número de justificante, porcentajes o recurrencia). Es posible que avise de que los NIF de los donantes **no constan en el censo** o no están identificados: es lo esperado, porque son ficticios, y no cuenta como fallo.
- **Declarante:** el fichero lleva tu NIF personal como si fueras la entidad que recibe los donativos. Si el aviso es sobre el declarante o su naturaleza (por ejemplo, que una persona física no puede ser entidad beneficiaria del mecenazgo), es por usar tu NIF en la prueba, no un fallo del formato: anótalo y no cuenta como fallo.
- **Sustitutiva:** anota si el entorno de pruebas pide **dar de baja** la primera antes de aceptar la sustitutiva, o si la acepta sin más. Con eso se confirma el aviso que la tarjeta del panel enseña al elegirla. Si presentaste la complementaria antes, anota también si la sustitutiva la anula a ella (la tarjeta supone que sí: después ya no deja complementar la primera).
- **Prueba no superada:** cualquier otro error. Copia el mensaje tal como aparece (o haz una captura) y pégalo en una sesión de Claude Code, que lo corrige.

## 4. Después

Dile a Claude el resultado de los tres ficheros («validados sin errores de formato» o el mensaje de error) y lo que viste con la sustitutiva. Queda anotado en la bitácora del sprint y en la decisión 46 de CUMPLIMIENTO §8. Cuando termines, puedes borrar los ficheros de tu carpeta de Descargas.
