/**
 * The sign-in page's background: a slow-moving tonal wash, a faint dot grid, and a small knowledge
 * graph (sources joined to what they say) drawn in the graph colours, with a few edges carrying a
 * pulse. All from the tokens; static when the reader prefers reduced motion.
 */
const NODES: Array<[x: number, y: number, r: number, kind: number]> = [
  [140, 170, 5, 1], [290, 110, 3.5, 2], [250, 300, 4, 3], [90, 430, 3.5, 4], [230, 560, 5, 5], [130, 690, 3, 6],
  [380, 690, 4, 2], [330, 430, 3, 7], [1060, 140, 5, 4], [920, 90, 3.5, 6], [980, 290, 4, 1], [1120, 400, 3.5, 3],
  [880, 470, 3, 8], [1000, 580, 5, 2], [1110, 700, 3.5, 5], [840, 690, 4, 7], [560, 90, 3, 5], [660, 730, 3.5, 1],
];
const EDGES: Array<[a: number, b: number, pulse?: boolean]> = [
  [0, 1], [0, 2, true], [2, 3], [2, 7], [3, 4], [4, 5], [4, 6, true], [7, 4], [1, 16],
  [8, 9], [8, 10, true], [10, 11], [10, 12], [12, 13], [13, 14, true], [13, 15], [15, 17], [9, 16], [6, 17],
];

export function SignInBackdrop() {
  return (
    <div className="backdrop" aria-hidden>
      <div className="wash a" />
      <div className="wash b" />
      <div className="dots" />
      <svg className="constellation" viewBox="0 0 1200 800" preserveAspectRatio="xMidYMid slice">
        <g className="edges">
          {EDGES.map(([a, b, pulse], i) => {
            const [x1, y1] = NODES[a]!;
            const [x2, y2] = NODES[b]!;
            return (
              <g key={i}>
                <line x1={x1} y1={y1} x2={x2} y2={y2} className={i % 4 === 3 ? "dashed" : undefined} />
                {pulse && <line x1={x1} y1={y1} x2={x2} y2={y2} className="pulse" style={{ animationDelay: `${(i % 5) * 1.3}s` }} />}
              </g>
            );
          })}
        </g>
        {NODES.map(([x, y, r, k], i) => (
          <circle key={i} cx={x} cy={y} r={r} className="node" style={{ fill: `var(--graph-${k})`, animationDelay: `${-(i * 1.7) % 14}s` }} />
        ))}
      </svg>
    </div>
  );
}
