import React from "react";
import type { WindowMode } from "../types";

export function HandoffIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M12.6633 9.4751C12.9533 9.4751 13.1887 9.71054 13.1887 10.0005V13.3179C13.1887 13.6078 12.9533 13.8433 12.6633 13.8433H9.33325C9.04336 13.8432 8.80786 13.6078 8.80786 13.3179C8.80786 13.028 9.04336 12.7925 9.33325 12.7925H11.3215L8.66333 10.3892C8.4486 10.1948 8.43216 9.86295 8.62622 9.64795C8.82071 9.43315 9.15343 9.41552 9.36841 9.60986L12.1389 12.1147V10.0005C12.1389 9.71067 12.3736 9.4753 12.6633 9.4751Z" fill="currentColor"/> <path d="M12.6663 2.14111C12.9562 2.14111 13.1917 2.37655 13.1917 2.6665V5.99951C13.1917 6.28946 12.9562 6.5249 12.6663 6.5249C12.3765 6.52466 12.1418 6.28931 12.1418 5.99951V3.93311L8.64185 7.43311C8.31369 7.76125 8.09151 7.98914 7.82446 8.15283C7.59858 8.29125 7.35159 8.39274 7.09399 8.45459C6.78949 8.52764 6.47197 8.5249 6.00806 8.5249H1.99731C1.70739 8.5249 1.47196 8.28943 1.47192 7.99951C1.47215 7.70976 1.70751 7.47412 1.99731 7.47412H6.00806C6.5216 7.47412 6.69331 7.47136 6.84888 7.43408C6.99932 7.39795 7.14371 7.33816 7.27563 7.25732C7.41209 7.17367 7.53625 7.05432 7.89966 6.69092L11.3987 3.19189H9.33325C9.04336 3.19183 8.80786 2.95641 8.80786 2.6665C8.80786 2.3766 9.04336 2.14118 9.33325 2.14111H12.6663Z" fill="currentColor"/>
    </svg>
  );
}

export function NavBackIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M13 8H3.25M7.4 3.85L3.25 8L7.4 12.15"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function NavForwardIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3 8H12.75M8.6 3.85L12.75 8L8.6 12.15"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function LeftSidebarIcon({ active = false }: { active?: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="2.4"
        y="3.4"
        width="2.8"
        height="9.2"
        rx="1.2"
        fill="currentColor"
        fillOpacity={active ? "0.26" : "0.1"}
      />
      <rect
        x="1.75"
        y="2.75"
        width="12.5"
        height="10.5"
        rx="2.25"
        stroke="currentColor"
        strokeWidth="1.35"
      />
      <line
        x1="5.75"
        y1="2.75"
        x2="5.75"
        y2="13.25"
        stroke="currentColor"
        strokeWidth="1.35"
      />
    </svg>
  );
}

export function RightSidebarIcon({ active = false }: { active?: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="10.8"
        y="3.4"
        width="2.8"
        height="9.2"
        rx="1.2"
        fill="currentColor"
        fillOpacity={active ? "0.26" : "0.1"}
      />
      <rect
        x="1.75"
        y="2.75"
        width="12.5"
        height="10.5"
        rx="2.25"
        stroke="currentColor"
        strokeWidth="1.35"
      />
      <line
        x1="10.25"
        y1="2.75"
        x2="10.25"
        y2="13.25"
        stroke="currentColor"
        strokeWidth="1.35"
      />
    </svg>
  );
}

export function LayoutModeIcon({ mode }: { mode: WindowMode }) {
  if (mode === "side") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect
          x="8.65"
          y="3.4"
          width="4.95"
          height="9.2"
          rx="1.2"
          fill="currentColor"
          fillOpacity="0.22"
        />
        <rect
          x="1.75"
          y="2.75"
          width="12.5"
          height="10.5"
          rx="2.25"
          stroke="currentColor"
          strokeWidth="1.35"
        />
        <line
          x1="8"
          y1="2.75"
          x2="8"
          y2="13.25"
          stroke="currentColor"
          strokeWidth="1.35"
        />
      </svg>
    );
  }
  if (mode === "multi") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect
          x="7.9"
          y="3.4"
          width="5.7"
          height="4.1"
          rx="0.9"
          fill="currentColor"
          fillOpacity="0.24"
        />
        <rect
          x="7.9"
          y="8.5"
          width="5.7"
          height="4.1"
          rx="0.9"
          fill="currentColor"
          fillOpacity="0.14"
        />
        <rect
          x="1.75"
          y="2.75"
          width="12.5"
          height="10.5"
          rx="2.25"
          stroke="currentColor"
          strokeWidth="1.35"
        />
        <line
          x1="7.25"
          y1="2.75"
          x2="7.25"
          y2="13.25"
          stroke="currentColor"
          strokeWidth="1.35"
        />
        <line
          x1="7.25"
          y1="8"
          x2="14.25"
          y2="8"
          stroke="currentColor"
          strokeWidth="1.25"
        />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="3.1"
        y="4.1"
        width="9.8"
        height="7.8"
        rx="1.15"
        fill="currentColor"
        fillOpacity="0.14"
      />
      <rect
        x="1.75"
        y="2.75"
        width="12.5"
        height="10.5"
        rx="2.25"
        stroke="currentColor"
        strokeWidth="1.35"
      />
    </svg>
  );
}
