export interface ParsedSkillTag {
  name: string;
  path: string;
}

const GENERIC_SKILL_LABELS = new Set(["use skill", "skill", "skill.md"]);

export function decodeSkillHref(rawHref: string): string {
  const trimmed = String(rawHref || "").trim().replace(/[#?].*$/, "");
  if (!trimmed.toLowerCase().startsWith("skill://")) return trimmed;
  const encoded = trimmed.slice("skill://".length);
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

export function deriveSkillDisplayName(label: string, skillPath: string): string {
  const cleanLabel = String(label || "").trim();
  if (cleanLabel && !GENERIC_SKILL_LABELS.has(cleanLabel.toLowerCase())) {
    return cleanLabel;
  }
  const normalized = String(skillPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length >= 2 && /^skill\.md$/i.test(parts[parts.length - 1])) {
    return parts[parts.length - 2];
  }
  return parts[parts.length - 1] || cleanLabel || "skill";
}

export function extractSkillTags(rawText: string): {
  skills: ParsedSkillTag[];
  text: string;
} {
  const input = String(rawText || "");
  if (!input.includes("skill://") && !/SKILL\.md\)/i.test(input)) {
    return { skills: [], text: input };
  }

  const skills: ParsedSkillTag[] = [];
  const seen = new Set<string>();
  const linkRe = /\[([^\]]+)\]\((skill:\/\/[^)\s]+|(?:[^)\s]*[/\\])?SKILL\.md(?:[#?][^)\s]*)?)\)/gi;

  const stripped = input.replace(linkRe, (_full, rawLabel: string, rawHref: string) => {
    const decodedPath = decodeSkillHref(rawHref);
    const name = deriveSkillDisplayName(rawLabel, decodedPath);
    const key = decodedPath || name;
    if (!seen.has(key)) {
      seen.add(key);
      skills.push({ name, path: decodedPath });
    }
    return "";
  });

  if (skills.length === 0) {
    return { skills: [], text: input };
  }

  const cleanedText = stripped
    .replace(/^[ \t]*\r?\n+/, "")
    .replace(/\r?\n+[ \t]*$/, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { skills, text: cleanedText };
}
