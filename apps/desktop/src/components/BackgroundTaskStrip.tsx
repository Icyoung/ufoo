import { t } from "../appearance";
import { useState } from "react";
import { Clock } from "@phosphor-icons/react";
import type { BackgroundTask, CronTask } from "../types";
import { DotGridLoader } from "./DotGridLoader";

export function BackgroundTaskStrip({ tasks, cronTasks }: { tasks: BackgroundTask[]; cronTasks: CronTask[] }) {
  const [expanded, setExpanded] = useState("");
  const items = [
    ...tasks.map(task => ({
      key: `task:${task.id}`,
      title: task.title,
      icon: <DotGridLoader size="xs" queued={task.status === "queued"} label={task.status === "queued" ? t("Queued") : t("In progress")} />,
      schedule: task.status === "queued" ? t("Queued") : t("In progress"),
      progress: task.progress,
      detail: task.progress?.text ?? task.detail,
    })),
    ...cronTasks.map(task => ({
      key: `cron:${task.id}`,
      title: task.title || task.label || task.prompt || "Scheduled task",
      icon: <Clock size={14} className="shrink-0 text-zinc-400" aria-label={t("Scheduled")} />,
      schedule: [task.onceAt || (task.interval && `Every ${task.interval}`), task.targets?.join(", ")].filter(Boolean).join(" · "),
      progress: undefined,
      detail: task.prompt || task.summary,
    })),
  ];
  const selected = items.find(item => item.key === expanded);
  if (!items.length) return null;
  return (
    <div className="relative mb-1" onKeyDown={event => {
      if (event.key === "Escape") setExpanded("");
    }}>
      {selected && (
        <div className="absolute inset-x-0 bottom-full z-10 mb-1 max-h-[30dvh] overflow-y-auto rounded-xl border border-white/10 bg-zinc-900 p-3 text-xs shadow-lg">
          <strong>{selected.title}</strong>
          <span className="ml-2 text-zinc-400">{selected.schedule}</span>
          {selected.progress?.kind === "tool" && (
            <div className="mt-2 flex flex-wrap items-baseline gap-x-2">
              <span className="break-all font-mono text-zinc-200">{selected.progress.title}</span>
              <span className="text-zinc-400">{{ running: "Running", done: "Done", failed: "Failed" }[selected.progress.status]}</span>
            </div>
          )}
          <p className="mt-1 whitespace-pre-wrap break-words text-zinc-300">{selected.detail}</p>
        </div>
      )}
      <div className="flex gap-1.5 overflow-x-auto py-1">
        {items.map(task => (
          <button key={task.key} type="button" aria-expanded={expanded === task.key}
            onClick={() => setExpanded(expanded === task.key ? "" : task.key)}
            className="inline-flex h-7 max-w-56 shrink-0 items-center gap-2 rounded-lg border border-white/10 bg-zinc-900 px-2.5 text-xs text-zinc-300 hover:bg-zinc-800 aria-expanded:bg-zinc-800">
            {task.icon}
            <span className="truncate">{task.title}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
