export type BadgeTone =
  | "neutral"
  | "muted"
  | "strong"
  | "accent"
  | "success"
  | "warning"
  | "danger";

export type BadgeSize = "xs" | "sm" | "md";
export type BadgeShape = "tag" | "pill";

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: "bg-white/[0.08] text-zinc-300",
  muted: "bg-white/[0.05] text-zinc-400",
  strong: "bg-white/[0.14] text-zinc-100",
  accent: "bg-blue-500/15 text-ui-blue-300",
  success: "bg-emerald-500/15 text-ui-emerald-300",
  warning: "bg-amber-500/15 text-ui-amber-300",
  danger: "bg-rose-500/15 text-ui-rose-300",
};

const TAG_SIZE_CLASSES: Record<BadgeSize, string> = {
  xs: "px-1.5 py-0.5 text-[9.5px] leading-none",
  sm: "px-1.5 py-0.5 text-[10px] leading-4",
  md: "px-2 py-0.5 text-[10.5px] leading-4",
};

const PILL_SIZE_CLASSES: Record<BadgeSize, string> = {
  xs: "px-1.5 py-0.5 text-[9.5px] leading-none",
  sm: "px-1.5 py-0.5 text-[10px] leading-none",
  md: "px-2 py-0.5 text-[10.5px] leading-4",
};

/**
 * Unified styling helper for all non-interactive badges, status indicators,
 * metadata tags, and numeric count pills.
 *
 * Design contract:
 * - Static badges NEVER carry borders/outlines (borders are reserved for buttons/controls).
 * - Metadata, protocols (MCP / ACP / HTTP / STDIO), scopes, branches, and counts stay neutral monochrome.
 * - Semantic tones (success / warning / danger / accent) are reserved for live states & default markers.
 */
export function badgeClass({
  tone = "neutral",
  size = "sm",
  shape = "tag",
  mono = false,
  display = "inline-flex",
  className = "",
}: {
  tone?: BadgeTone;
  size?: BadgeSize;
  shape?: BadgeShape;
  mono?: boolean;
  display?: string;
  className?: string;
} = {}): string {
  const shapeCls = shape === "pill" ? "rounded-full" : "rounded-md";
  const sizeCls = shape === "pill" ? PILL_SIZE_CLASSES[size] : TAG_SIZE_CLASSES[size];
  return [
    display,
    "shrink-0 items-center gap-1 whitespace-nowrap font-medium",
    shapeCls,
    sizeCls,
    TONE_CLASSES[tone],
    mono ? "font-mono tabular-nums" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");
}
