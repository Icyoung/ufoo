import React, { useEffect, useRef, useState } from "react";
import { CaretDown, CaretRight, GitBranch } from "@phosphor-icons/react";
import { t } from "../appearance";
import { sourceLabel, type Patch, type Scope } from "./client";

const reasons: Record<string, string> = {
  unsupported: "Unsupported", symlink: "Symbolic link", binary: "Binary file", sensitive: "Sensitive file",
  too_large: "File too large", submodule: "Submodule", conflict: "Unresolved conflict", no_lines: "No text changes",
};

export function ScopeHeader({ scope }: { scope: Scope }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-[12px] text-zinc-400">
      <GitBranch className="shrink-0" size={15} />
      <span className="truncate text-left font-medium text-zinc-200" dir="rtl" title={scope.worktreeRoot}><bdi dir="ltr">{scope.worktreeRoot}</bdi></span>
      <span className="max-w-[28%] shrink-0 truncate font-mono" title={scope.branch}>{scope.branch || t("Detached HEAD")}</span>
      <span className="shrink-0 font-mono">{scope.head.slice(0, 8) || t("No commits yet")}</span>
      <span className="ml-auto shrink-0">{t("Files selected")} {scope.selectedCount} / {scope.files.length}</span>
    </div>
  );
}

export function SnapshotDiff({ patch, row }: { patch: Patch; row?: number }) {
  const mark = useRef<HTMLElement>(null);
  useEffect(() => {
    const details = mark.current?.closest("details");
    if (!details) return;
    const locate = () => {
      if (details.open) mark.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    details.addEventListener("toggle", locate);
    return () => details.removeEventListener("toggle", locate);
  }, [patch.id, row]);
  const lines = patch.diff.split("\n");
  let oldLine: number | undefined;
  let newLine: number | undefined;
  const first = row == null ? 0 : Math.max(0, row - 5);
  const last = row == null ? lines.length : row + 6;
  const excerpt = row == null && lines.length > 1200 ? patch.diff : lines.slice(0, last).map((body, i) => {
    const hunk = body.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
    }
    if (oldLine == null || newLine == null) return null;
    const add = body[0] === "+";
    const remove = body[0] === "-";
    const oldNo = (remove || body[0] === " ") ? oldLine++ : "";
    const newNo = (add || body[0] === " ") ? newLine++ : "";
    if (i < first || (!body && i === lines.length - 1)) return null;
    const text = (
      <>
        <span aria-hidden="true" className="mr-3 inline-flex select-none text-right text-zinc-500">
          <span className="w-10">{oldNo}</span><span className="w-10">{newNo}</span>
        </span>
        {body}
      </>
    );
    if (row === i) return (
      <mark key={i} ref={mark} className="block scroll-my-12 border-l-2 border-amber-500 bg-amber-500/15 pr-3 text-ui-amber-200">{text}</mark>
    );
    const tint = add ? "bg-emerald-500/10 text-ui-emerald-300" : remove ? "bg-rose-500/10 text-ui-rose-300" : hunk ? "text-ui-blue-300" : "";
    return <span key={i} className={"block border-l-2 border-transparent pr-3 " + tint}>{text}</span>;
  });
  return (
    <div className="min-w-0 bg-ui-canvas text-xs">
      {row == null && (
        <div className="flex items-center gap-2 border-y border-white/[0.06] px-3 py-1.5 text-zinc-400">
          <span>{sourceLabel(patch.source)}</span>
          {patch.redacted && <span className="text-ui-amber-300">{t("Possible secrets masked")}</span>}
        </div>
      )}
      <pre tabIndex={0} aria-label={patch.path} className="relative max-h-60 overflow-auto py-2 font-mono text-[11.5px] leading-5 text-zinc-300 selectable-text">
        <code className="block w-max min-w-full">{excerpt}</code>
      </pre>
    </div>
  );
}

export function FileList({ scope }: { scope: Scope }) {
  const [expanded, setExpanded] = useState("");
  return (
    <div className="max-h-[clamp(10rem,calc(89vh-25rem),40vh)] min-w-0 divide-y divide-white/[0.065] overflow-auto rounded-xl border border-white/[0.09] text-[12px]">
      {scope.files.map(file => {
        const key = file.sources.join("+") + ":" + file.path;
        const patches = scope.patches.filter(p => p.path === file.path && file.sources.includes(p.source));
        const open = expanded === key && patches.length > 0;
        const hint = file.reason ? t(reasons[file.reason] || "Unsupported") : file.sources.map(sourceLabel).join(" + ");
        return (
          <div key={key}>
            <div className="flex min-h-10 items-center gap-2 px-3 py-1.5">
              <button type="button" aria-expanded={open} disabled={!patches.length}
                onClick={() => setExpanded(open ? "" : key)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left enabled:cursor-pointer enabled:hover:text-ui-blue-300">
                {patches.length > 0 && (open ? <CaretDown className="shrink-0" /> : <CaretRight className="shrink-0" />)}
                <span title={file.path} className={file.selected ? "truncate font-mono" : "truncate font-mono text-zinc-500"}>{file.path}</span>
              </button>
              <span className="max-w-[46%] text-right text-[11px] text-zinc-400">
                {!file.selected && t("Excluded") + " · "}{hint}
              </span>
            </div>
            {open && patches.map(patch => <SnapshotDiff key={patch.id} patch={patch} />)}
          </div>
        );
      })}
    </div>
  );
}
