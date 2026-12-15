/**
 * The sign-in page's background: a fine grid under a soft glow, strongest at the top and fading to
 * nothing towards the bottom, with a few cells lit in the graph colours. All from the tokens; the lit
 * cells hold still when the reader prefers reduced motion.
 */
/** Lit cells: [column from the centre line, row from the top, graph colour, delay in seconds]. */
const CELLS: Array<[col: number, row: number, colour: number, delay: number]> = [
  [-7, 1, 1, 0], [-4, 3, 4, 2.4], [-9, 4, 2, 4.1], [5, 1, 4, 1.2], [8, 3, 1, 3.3], [3, 5, 2, 5.2], [-2, 0, 2, 6], [10, 6, 1, 0.8],
];

export function SignInBackdrop() {
  return (
    <div className="backdrop" aria-hidden>
      <div className="glow" />
      <div className="grid">
        {CELLS.map(([c, r, k, d], i) => (
          <span key={i} className="cell" style={{ left: `calc(50% - var(--cell) / 2 + ${c} * var(--cell))`, top: `calc(${r} * var(--cell))`, background: `color-mix(in srgb, var(--graph-${k}) 16%, transparent)`, animationDelay: `${d}s` }} />
        ))}
      </div>
      <div className="horizon" />
    </div>
  );
}
