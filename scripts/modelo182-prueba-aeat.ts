/**
 * Fichero de prueba del Modelo 182 para el entorno de pruebas de la Agencia Tributaria (decisión 46, Sprint 5.22a).
 *
 * Genera, con el mismo código que usa el panel (`buildModel182File`), un fichero con un caso de cada tipo: persona física hasta 250 €, persona
 * física por encima de 250 € con recurrencia, persona jurídica y entidad en atribución de rentas. Los donantes son ficticios, con NIF de
 * dígito de control correcto. El declarante es quien presenta con su certificado digital: su NIF es un dato personal, así que se pasa como
 * argumento y el fichero se escribe siempre **fuera del repositorio**, para que nunca se versione.
 *
 * Uso (guía en docs/GUIA_PRUEBA_MODELO_182_AEAT.md):
 *   npx tsx scripts/modelo182-prueba-aeat.ts --nif <NIF del certificado> --nombre "<apellidos y nombre o razón social>" \
 *     --telefono <9 cifras> --salida <ruta fuera del repositorio> [--ejercicio 2026] [--contacto "<apellidos y nombre>"] \
 *     [--tipo NORMAL|C|S --anterior <número de 13 cifras de la declaración que se complementa o se sustituye>]
 *
 * La complementaria (`--tipo C`) lleva solo al último donante, como si faltara en la anterior; la sustitutiva (`--tipo S`), a todos.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildModel182File, declaredNature, type Model182Donor, type Model182Kind } from '../src/core/tax/model182-format';
import { validateTaxId } from '../src/core/tax/tax-id';

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function required(name: string): string {
  const value = argument(name);
  if (value === undefined || value.trim() === '') throw new Error(`Falta --${name}.`);
  return value.trim();
}

function fictitiousDonor(taxId: string, fullName: string, provinceCode: string, amountCents: number, previousYearsCents: readonly [number, number]): Model182Donor {
  const id = validateTaxId(taxId);
  if (!id.valid) throw new Error(`El NIF ficticio ${taxId} no pasa su dígito de control.`);
  return { taxId: id.normalized, kind: id.kind, fullName, provinceCode, amountCents, previousYearsCents };
}

function main(): void {
  const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const output = path.resolve(required('salida'));
  const comparable = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value);
  const relative = path.relative(comparable(repositoryRoot), comparable(output));
  // Fuera del repositorio: sube por encima de su carpeta o está en otra unidad (entonces la ruta relativa es absoluta).
  if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
    throw new Error('El fichero lleva tu NIF: escríbelo fuera del repositorio (por ejemplo, en tu carpeta de Descargas).');
  }
  const fiscalYear = Number(argument('ejercicio') ?? '2026');
  const name = required('nombre');
  const kinds: Record<string, Model182Kind> = { NORMAL: 'NORMAL', C: 'COMPLEMENTARY', S: 'SUBSTITUTE' };
  const kind = kinds[(argument('tipo') ?? 'NORMAL').toUpperCase()];
  if (!kind) throw new Error('--tipo debe ser NORMAL, C o S.');
  const previous = kind === 'NORMAL' ? undefined : required('anterior');
  const all = [
    fictitiousDonor('12345678Z', 'PRUEBA UNO, FAMILIA', '28', 150_00, [0, 0]),
    fictitiousDonor('11111111H', 'PRUEBA DOS, FAMILIA', '08', 400_00, [300_00, 350_00]),
    fictitiousDonor('B12345674', 'COMERCIO PRUEBA SL', '46', 500_00, [0, 0]),
    fictitiousDonor('E12345674', 'COMUNIDAD DE BIENES PRUEBA', '41', 100_00, [0, 0])
  ];
  const donors = kind === 'COMPLEMENTARY' ? all.slice(-1) : all;
  const file = buildModel182File(
    {
      taxId: required('nif'),
      legalName: name,
      contactPhone: required('telefono'),
      contactName: argument('contacto') ?? name,
      fiscalYear,
      declarationNumber: `182${fiscalYear}${{ NORMAL: '000001', COMPLEMENTARY: '000002', SUBSTITUTE: '000003' }[kind]}`,
      kind,
      ...(previous === undefined ? {} : { previousDeclarationNumber: previous })
    },
    donors
  );
  writeFileSync(output, file.bytes);
  const natures = donors.map((donor) => declaredNature(donor.taxId, donor.kind)).join(', ');
  console.log(`Fichero escrito: ${output}`);
  console.log(`${kind} · ejercicio ${fiscalYear} · ${file.donorCount} donantes (${natures}) · total ${(file.totalCents / 100).toFixed(2)} € · ${file.bytes.length} bytes`);
}

main();
