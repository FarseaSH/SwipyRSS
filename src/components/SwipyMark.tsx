import type { SVGProps } from "react";

export function SwipyMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="76 76 360 360"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path strokeWidth="52" d="M114 114 A284 284 0 0 1 398 398"/>
      <path strokeWidth="52" d="M114 216 A182 182 0 0 1 296 398"/>
      <path strokeWidth="50" d="M111 387 L152 346 Q160 338 168 346 L209 387"/>
    </svg>
  );
}
