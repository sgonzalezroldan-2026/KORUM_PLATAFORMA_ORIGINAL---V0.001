/** Hojas del laurel (centro y giro de cada una), alternando oro y marfil, de abajo arriba y en espejo. Copiadas de la lámina de la portada de la propuesta C. */
const LEAVES: ReadonlyArray<{ cx: number; cy: number; rotate: number; gold: boolean }> = [
  { cx: 31.45, cy: 79.68, rotate: 84, gold: true },
  { cx: 18.29, cy: 75.99, rotate: 178.7, gold: false },
  { cx: 17.25, cy: 62.35, rotate: 121.3, gold: true },
  { cx: 9.02, cy: 51.43, rotate: 216, gold: false },
  { cx: 16.47, cy: 39.96, rotate: 158.7, gold: true },
  { cx: 16.55, cy: 26.29, rotate: 253.3, gold: false },
  { cx: 29.43, cy: 21.68, rotate: 196, gold: true }
];

/**
 * Corona de laurel alrededor del escudo de la entidad (propuesta C, Sprint 5.28): la unión de la comunidad. Decorativa (`aria-hidden`) y de servidor; en
 * alto contraste desaparece con el resto de colores de fondo, sin perder nada.
 */
export function Laurels({ size }: { size: number }) {
  return (
    <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 100 100" className="block">
      {LEAVES.flatMap((leaf) => {
        const fill = leaf.gold ? 'var(--color-varsity-gold)' : 'var(--color-varsity-ivory)';
        const mirror = 100 - leaf.cx;
        return [
          <ellipse key={`l${leaf.cx}`} cx={leaf.cx} cy={leaf.cy} rx={2.8} ry={6.8} transform={`rotate(${leaf.rotate} ${leaf.cx} ${leaf.cy})`} fill={fill} />,
          <ellipse key={`r${leaf.cx}`} cx={mirror} cy={leaf.cy} rx={2.8} ry={6.8} transform={`rotate(${-leaf.rotate} ${mirror} ${leaf.cy})`} fill={fill} />
        ];
      })}
    </svg>
  );
}
