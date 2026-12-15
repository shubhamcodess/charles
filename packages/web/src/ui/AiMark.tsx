import type { SVGProps } from "react";

/**
 * The app's own mark for what the model writes or ranks (asking, answers, learned weights, mined
 * candidates), drawn in place of a generic sparkle: a cell of the knowledge graph, a rounded hexagon
 * holding a small three-node graph with one node lit, the same grid motif as the sign-in page. It
 * sizes and strokes like the other icons (`svg.i`); the lit node takes the design system's graph colour.
 */
export function AiMark({ className = "i", ...rest }: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" className={`${className} aiMark`} aria-hidden {...rest}>
      <path d="M10.5 2.87a3 3 0 0 1 3 0l5.66 3.27a3 3 0 0 1 1.5 2.6v6.52a3 3 0 0 1-1.5 2.6l-5.66 3.27a3 3 0 0 1-3 0l-5.66-3.27a3 3 0 0 1-1.5-2.6V8.74a3 3 0 0 1 1.5-2.6z" />
      <path d="M8.6 14.6 12 8.6l3.4 6z" strokeWidth={1.4} />
      <circle cx="8.6" cy="14.6" r="1.7" className="aiNode" />
      <circle cx="15.4" cy="14.6" r="1.7" className="aiNode" />
      <circle cx="12" cy="8.6" r="2.1" className="aiCore" />
    </svg>
  );
}
