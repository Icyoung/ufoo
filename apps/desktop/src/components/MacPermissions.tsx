import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { t } from "../appearance";
import { isTauriEnvironment } from "../bridge/ufooClient";

const permissions = [
  { id: "accessibility", label: "Accessibility", purpose: "Allow Ufoo to control Mac apps." },
  { id: "screenRecording", label: "Screen & System Audio Recording", purpose: "Allow Ufoo to capture the screen." },
] as const;
type Permission = typeof permissions[number]["id"];
type Status = Record<Permission, boolean>;

export function MacPermissions({ optional = false }: { optional?: boolean }) {
  if (!isTauriEnvironment() || !navigator.userAgent.includes("Mac OS X")) return null;
  return <PermissionRows optional={optional} />;
}

function PermissionRows({ optional }: { optional: boolean }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [failed, setFailed] = useState(false);
  const [openError, setOpenError] = useState(false);

  useEffect(() => {
    let generation = 0;
    function refresh() {
      const current = ++generation;
      invoke<Status>("mac_permission_status").then(value => {
        if (current !== generation) return;
        setStatus(value);
        setFailed(false);
      }).catch(() => {
        if (current !== generation) return;
        setStatus(null);
        setFailed(true);
      });
    }
    function refreshIfVisible() {
      if (document.visibilityState === "visible") refresh();
    }
    refresh();
    const timer = window.setInterval(refreshIfVisible, 3000);
    document.addEventListener("visibilitychange", refreshIfVisible);
    window.addEventListener("focus", refresh);
    return () => {
      generation++;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfVisible);
      window.removeEventListener("focus", refresh);
    };
  }, []);

  async function open(permission: Permission) {
    setOpenError(false);
    try {
      await invoke("open_mac_permission", { permission });
    } catch {
      setOpenError(true);
    }
  }

  return (
    <section className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3.5">
      <h3 className="text-[13px] font-medium text-zinc-200">
        {t("Mac permissions")} {optional && t("(optional)")}
      </h3>
      {permissions.map(({ id, label, purpose }) => (
        <div key={id} className="mt-3 flex items-center justify-between gap-3">
          <div>
            <div className="text-[12px] font-medium text-zinc-200">{t(label)}</div>
            <div className="text-[11.5px] text-zinc-500">{t(purpose)}</div>
          </div>
          <div className="flex shrink-0 items-center gap-2 text-[11.5px]">
            <span className="text-zinc-400">
              {t(typeof status?.[id] === "boolean" ? (status[id] ? "Available to Ufoo" : "Unavailable to this Ufoo process") : (failed || status ? "Status unavailable" : "Checking…"))}
            </span>
            {(status?.[id] !== true && (status || failed)) && (
              <button type="button" onClick={() => void open(id)}
                className="cursor-pointer rounded-md border border-white/[0.12] px-2 py-1 text-zinc-200 hover:bg-white/[0.06]">
                {t("Open System Settings")}
              </button>
            )}
          </div>
        </div>
      ))}
      {openError && <p role="alert" className="mt-2 text-xs text-zinc-400">{t("Could not open System Settings.")}</p>}
    </section>
  );
}
