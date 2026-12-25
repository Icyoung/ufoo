import React from "react";

export type DotGridLoaderSize = "xxs" | "xs" | "sm" | "md" | "lg";

// Unify all loading and queueing animations to the same size as sidebar sessions.
const UNIFIED_SIZE_CLASS = "size-[11px]";

export function DotGridLoader({
  active = true,
  queued = false,
  colorClass = "bg-zinc-200",
  inactiveColorClass = "bg-zinc-400/70",
  label = queued ? "Queued" : "Loading",
  className = "",
}: {
  size?: DotGridLoaderSize;
  active?: boolean;
  queued?: boolean;
  colorClass?: string;
  inactiveColorClass?: string;
  label?: string;
  className?: string;
}) {
  const motion = !active ? "idle" : queued ? "queueing" : "loading";

  return (
    <span
      role="status"
      aria-label={label}
      data-motion={motion}
      className={`dot-grid-loader inline-block shrink-0 ${UNIFIED_SIZE_CLASS} ${active ? colorClass : inactiveColorClass} ${className}`}
    />
  );
}
