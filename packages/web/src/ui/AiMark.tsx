import type { SVGProps } from "react";

/**
 * The AI mark, shared with the code graph's UI (`design/icons/ai-mark.svg`): a mind with an agent in
 * orbit. It marks only what comes from a model or an agent, never what rules produce; same grid and
 * stroke as the other icons, monochrome. Pair it with words, or give it a name where it stands alone.
 */
export function AiMark({ className = "i", ...rest }: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" className={`${className} aiMark`} aria-hidden {...rest}>
      <path d="M13.3 5.1A7.3 7.3 0 1 0 18.9 10.7" />
      <circle cx="17.6" cy="6.4" r="2" />
      <circle cx="11.6" cy="12.4" r="2.4" />
    </svg>
  );
}
