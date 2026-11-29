import type { CSSProperties } from "react";

export type MenuAnchor =
  | { kind: "element"; el: HTMLElement | null }
  | { kind: "point"; x: number; y: number };

export function computeMenuPosition(
  anchor: MenuAnchor | null,
  menuEl: HTMLElement | null,
  fallbackHeight = 200
): CSSProperties {
  if (!anchor) return { top: 0, right: 8 };
  const margin = 8;
  const gap = 4;
  const menuHeight = menuEl ? menuEl.scrollHeight : fallbackHeight;
  const menuWidth = menuEl ? menuEl.offsetWidth || 176 : 176;

  if (anchor.kind === "point") {
    const spaceBelow = Math.max(0, window.innerHeight - anchor.y - margin);
    const spaceAbove = Math.max(0, anchor.y - margin);
    const openAbove = spaceBelow < menuHeight && spaceAbove >= spaceBelow;
    const left = Math.max(margin, Math.min(anchor.x, window.innerWidth - menuWidth - margin));
    if (openAbove) {
      return {
        left,
        bottom: Math.max(margin, window.innerHeight - anchor.y),
        maxHeight: Math.max(120, spaceAbove),
      };
    }
    return {
      left,
      top: Math.max(margin, anchor.y),
      maxHeight: Math.max(120, spaceBelow),
    };
  }

  const trigger = anchor.el;
  if (!trigger) return { top: 0, right: 8 };
  const rect = trigger.getBoundingClientRect();
  const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - margin - gap);
  const spaceAbove = Math.max(0, rect.top - margin - gap);
  const openAbove = spaceBelow < menuHeight && spaceAbove >= spaceBelow;
  const right = Math.max(margin, window.innerWidth - rect.right);

  if (openAbove) {
    return {
      right,
      bottom: Math.max(margin, window.innerHeight - rect.top + gap),
      maxHeight: Math.max(120, spaceAbove),
    };
  }
  return {
    right,
    top: Math.max(margin, rect.bottom + gap),
    maxHeight: Math.max(120, spaceBelow),
  };
}
