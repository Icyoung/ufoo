import React from "react";

export const UFOO_LOGO_SRC = "/icon.svg";

const themedGlyphs = {
  cursor: (
    <svg viewBox="0 0 500 545" width="24" height="24">
      <path d="m466.383 137.073-206.469-119.2034c-6.63-3.8287-14.811-3.8287-21.441 0l-206.4586 119.2034c-5.5734 3.218-9.0144 9.169-9.0144 15.615v240.375c0 6.436 3.441 12.397 9.0144 15.615l206.4686 119.203c6.63 3.829 14.811 3.829 21.441 0l206.468-119.203c5.574-3.218 9.015-9.17 9.015-15.615v-240.375c0-6.436-3.441-12.397-9.015-15.615zm-12.969 25.25-199.316 345.223c-1.347 2.326-4.904 1.376-4.904-1.319v-226.048c0-4.517-2.414-8.695-6.33-10.963l-195.7577-113.019c-2.3263-1.347-1.3764-4.905 1.3182-4.905h398.6305c5.661 0 9.199 6.136 6.368 11.041h-.009z" />
    </svg>
  ),
  codex: (
    <path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" />
  ),
  grok: (
    <path d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815" />
  ),
  kimi: (
    <>
      <path fill="#1783FF" d="M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z" />
      <path d="M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z" />
    </>
  ),
  opencode: (
    <>
      <path opacity={0.4} d="M8 10h8v8H8z" />
      <path d="M16 6H8v12h8V6zm4 16H4V2h16v20z" />
    </>
  ),
};

const BRAND_ASSETS = {
  workbuddy: new URL("../assets/brands/workbuddy.png", import.meta.url).href,
  claude: new URL("../assets/brands/claude.svg", import.meta.url).href,
  antigravity: new URL("../assets/brands/antigravity.svg", import.meta.url).href,
  gemini: new URL("../assets/brands/gemini.svg", import.meta.url).href,
  goose: new URL("../assets/brands/goose.svg", import.meta.url).href,
  ufoo: UFOO_LOGO_SRC,
  ucode: UFOO_LOGO_SRC,
};

/**
 * Curated 12-color non-orange palette for `ucode` workers.
 * Orange is reserved for `ufoo`.
 * Ordered for maximum perceptual contrast across the first workers in a project.
 */
export const UCODE_COLOR_PALETTE = [
  "#38BDF8", // 0: Sky Blue
  "#34D399", // 1: Emerald
  "#A78BFA", // 2: Violet
  "#F472B6", // 3: Rose Pink
  "#FDE047", // 4: Lemon Yellow
  "#22D3EE", // 5: Cyan
  "#E879F9", // 6: Fuchsia
  "#A3E635", // 7: Lime
  "#60A5FA", // 8: Cobalt Blue
  "#2DD4BF", // 9: Teal
  "#818CF8", // 10: Indigo
  "#4ADE80", // 11: Spring Green
] as const;

export const UCODE_DEFAULT_COLOR = UCODE_COLOR_PALETTE[0];

const UCODE_COLOR_STORAGE_KEY = "ufoo.desktop.ucodeColors.v1";

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

let projectColorRegistry: Record<string, Record<string, number>> | null = null;

function loadProjectColorRegistry(): Record<string, Record<string, number>> {
  if (projectColorRegistry) return projectColorRegistry;
  projectColorRegistry = {};
  try {
    const raw = window.localStorage.getItem(UCODE_COLOR_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        for (const [projectKey, entries] of Object.entries(parsed as Record<string, unknown>)) {
          if (!entries || typeof entries !== "object") continue;
          const clean: Record<string, number> = {};
          for (const [workerId, slot] of Object.entries(entries as Record<string, unknown>)) {
            if (typeof slot === "number" && Number.isInteger(slot) && slot >= 0 && slot < UCODE_COLOR_PALETTE.length) {
              clean[workerId] = slot;
            }
          }
          projectColorRegistry[projectKey] = clean;
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return projectColorRegistry;
}

function saveProjectColorRegistry(registry: Record<string, Record<string, number>>) {
  try {
    window.localStorage.setItem(UCODE_COLOR_STORAGE_KEY, JSON.stringify(registry));
  } catch {
    // ignore storage errors
  }
}

export function resolveBrandKey(raw?: string): keyof typeof BRAND_ASSETS | keyof typeof themedGlyphs | null {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return null;
  if (s.includes("claude") || s.includes("anthropic")) return "claude";
  if (
    s.includes("codex") ||
    s.includes("openai") ||
    /(?:^|\/)(?:gpt[-.]|chatgpt[-.]|o[134](?:[-.]|$))/.test(s)
  ) {
    return "codex";
  }
  if (s.includes("antigravity") || s === "agy" || s.startsWith("agy-") || s.startsWith("agy:")) return "antigravity";
  if (s.includes("gemini")) return "gemini";
  if (s.includes("opencode")) return "opencode";
  if (s.includes("kimi") || s.includes("moonshot")) return "kimi";
  if (s.includes("workbuddy") || s.includes("codebuddy")) return "workbuddy";
  if (s.includes("cursor")) return "cursor";
  if (s.includes("grok") || s.includes("xai")) return "grok";
  if (s.includes("goose")) return "goose";
  if (s === "ucode" || s.startsWith("ucode-") || s.startsWith("ucode:")) return "ucode";
  if (s === "ufoo" || s.startsWith("ufoo-") || s.endsWith(":ufoo-agent") || s === "main") return "ufoo";
  return null;
}

export function isUcodeBrand(typeOrId?: string): boolean {
  return resolveBrandKey(typeOrId) === "ucode";
}

export function resolveUcodeFallbackColor(seed?: string): string {
  const s = String(seed || "").trim().toLowerCase();
  if (!s || s === "ucode") return UCODE_DEFAULT_COLOR;
  return UCODE_COLOR_PALETTE[hashString(s) % UCODE_COLOR_PALETTE.length];
}

export interface UcodeColorCandidate {
  id: string;
  label?: string;
  type?: string;
  group_member_id?: string;
}

/**
 * Assigns a stable, unique non-orange color from the 12-color palette to each
 * `ucode` worker within a project so no two `ucode` workers in the same project
 * share a color (up to 12).
 */
export function buildProjectUcodeColorMap(
  projectRoot: string,
  workers: ReadonlyArray<UcodeColorCandidate>,
  archived: ReadonlyArray<UcodeColorCandidate> = []
): Record<string, string> {
  const projectKey = String(projectRoot || "__default__").trim() || "__default__";
  const registry = loadProjectColorRegistry();
  const assigned = registry[projectKey] || (registry[projectKey] = {});
  const projectOffset = projectRoot ? hashString(projectKey) % UCODE_COLOR_PALETTE.length : 0;

  const seenIds = new Set<string>();
  const activeUcodes: UcodeColorCandidate[] = [];
  const archivedUcodes: UcodeColorCandidate[] = [];

  for (const w of workers || []) {
    if (!w?.id || seenIds.has(w.id)) continue;
    if (!isUcodeBrand(w.type) && !isUcodeBrand(w.id)) continue;
    seenIds.add(w.id);
    activeUcodes.push(w);
  }
  for (const a of archived || []) {
    if (!a?.id || seenIds.has(a.id)) continue;
    if (!isUcodeBrand(a.type) && !isUcodeBrand(a.id)) continue;
    seenIds.add(a.id);
    archivedUcodes.push(a);
  }

  const ordered = [...activeUcodes, ...archivedUcodes];
  const usedByActive = new Set<number>();
  const usedByCurrent = new Set<number>();
  const activeIdSet = new Set(activeUcodes.map((w) => w.id));
  let dirty = false;

  // Keep valid non-colliding assignments first (active workers have priority)
  const needsSlot: UcodeColorCandidate[] = [];
  for (const item of ordered) {
    const existing = assigned[item.id];
    const isActive = activeIdSet.has(item.id);
    const validSlot =
      typeof existing === "number" &&
      Number.isInteger(existing) &&
      existing >= 0 &&
      existing < UCODE_COLOR_PALETTE.length;
    if (validSlot && (!usedByCurrent.has(existing) || (!isActive && usedByCurrent.size >= UCODE_COLOR_PALETTE.length))) {
      usedByCurrent.add(existing);
      if (isActive) usedByActive.add(existing);
    } else {
      needsSlot.push(item);
    }
  }

  const usedHistorically = new Set<number>(Object.values(assigned));

  for (const item of needsSlot) {
    const isActive = activeIdSet.has(item.id);
    let chosen = -1;
    // 1. Prefer a slot never used in this project yet
    for (let step = 0; step < UCODE_COLOR_PALETTE.length; step += 1) {
      const candidate = (projectOffset + step) % UCODE_COLOR_PALETTE.length;
      if (!usedByCurrent.has(candidate) && !usedHistorically.has(candidate)) {
        chosen = candidate;
        break;
      }
    }
    // 2. Otherwise pick any slot unused by currently present workers/archived items
    if (chosen === -1) {
      for (let step = 0; step < UCODE_COLOR_PALETTE.length; step += 1) {
        const candidate = (projectOffset + step) % UCODE_COLOR_PALETTE.length;
        if (!usedByCurrent.has(candidate)) {
          chosen = candidate;
          break;
        }
      }
    }
    // 3. If >12 ucode workers exist in one project, avoid colliding with active workers first
    if (chosen === -1) {
      for (let step = 0; step < UCODE_COLOR_PALETTE.length; step += 1) {
        const candidate = (projectOffset + step) % UCODE_COLOR_PALETTE.length;
        if (!usedByActive.has(candidate)) {
          chosen = candidate;
          break;
        }
      }
    }
    if (chosen === -1) {
      chosen = (projectOffset + hashString(item.id)) % UCODE_COLOR_PALETTE.length;
    }
    assigned[item.id] = chosen;
    usedByCurrent.add(chosen);
    usedHistorically.add(chosen);
    if (isActive) usedByActive.add(chosen);
    dirty = true;
  }

  if (dirty) {
    saveProjectColorRegistry(registry);
  }

  const map: Record<string, string> = {};
  for (const [histId, slot] of Object.entries(assigned)) {
    const color = UCODE_COLOR_PALETTE[slot];
    if (!color) continue;
    map[histId] = color;
    map[histId.toLowerCase()] = color;
  }
  for (const item of ordered) {
    const slot = assigned[item.id];
    const color = UCODE_COLOR_PALETTE[slot] || UCODE_DEFAULT_COLOR;
    map[item.id] = color;
    map[item.id.toLowerCase()] = color;
    if (item.label) {
      map[item.label] = color;
      map[item.label.toLowerCase()] = color;
    }
    if (item.group_member_id) {
      map[item.group_member_id] = color;
      map[item.group_member_id.toLowerCase()] = color;
    }
  }
  return map;
}

export function BrandIcon({
  brand,
  color,
  size = 15,
  className = "",
}: {
  brand?: string;
  color?: string;
  size?: number;
  className?: string;
}) {
  const key = resolveBrandKey(brand);
  if (!key) return null;
  if (key === "cursor" || key === "grok" || key === "codex" || key === "kimi" || key === "opencode") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="currentColor"
        fillRule="evenodd"
        className={`shrink-0 select-none text-zinc-100 ${className}`}
      >
        {themedGlyphs[key]}
      </svg>
    );
  }
  const src = BRAND_ASSETS[key];

  // Keep the painted bands when tinting the shared transparent planet for each worker.
  if (key === "ucode") {
    const tint = color || resolveUcodeFallbackColor(brand);
    const image = `url("${src}")`;
    return (
      <span
        role="img"
        aria-hidden="true"
        style={{
          width: size,
          height: size,
          backgroundColor: tint,
          backgroundImage: image,
          backgroundSize: "contain",
          backgroundPosition: "center",
          backgroundRepeat: "no-repeat",
          backgroundBlendMode: "luminosity",
          WebkitMaskImage: image,
          maskImage: image,
          WebkitMaskSize: "contain",
          maskSize: "contain",
          WebkitMaskRepeat: "no-repeat",
          maskRepeat: "no-repeat",
          WebkitMaskPosition: "center",
          maskPosition: "center",
        }}
        className={`inline-block shrink-0 select-none ${className}`}
      />
    );
  }

  return (
    <img
      src={src}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      style={{ width: size, height: size }}
      className={`shrink-0 object-contain select-none ${className}`}
    />
  );
}

/**
 * Geometric Model Context Protocol (MCP) interlocking-arch mark.
 * Crisp at 12px-24px and inherits monochrome theme color via currentColor.
 */
export function McpIcon({
  size = 14,
  className = "",
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`inline-block shrink-0 select-none ${className}`}
    >
      <path d="M3.5 12 11.5 4a2.83 2.83 0 0 1 4 4l-6 6" />
      <path d="M7.5 16 15.5 8a2.83 2.83 0 0 1 4 4l-7 7" />
      <path d="M12.5 19 14.5 21" />
    </svg>
  );
}
