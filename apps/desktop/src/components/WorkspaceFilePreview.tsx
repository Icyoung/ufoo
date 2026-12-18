import { useEffect, useRef, useState } from "react";
import { ufooBridge } from "../bridge/ufooClient";
import type { GeneratedImage } from "../types";
import { t } from "../appearance";
import { DotGridLoader } from "./DotGridLoader";

interface PreviewInfo {
  mime: string;
  revision: string;
  size: number;
}

interface Props extends PreviewInfo {
  filePath: string;
  inline?: boolean;
  onImageLoad?: (image: HTMLImageElement) => void;
}

export function WorkspaceFilePreview({ filePath, mime, revision, size, inline, onImageLoad }: Props) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [percent, setPercent] = useState(0);
  const name = filePath.split("/").pop() || filePath;

  useEffect(() => {
    let cancelled = false;
    let objectUrl = "";
    async function load() {
      const parts: BlobPart[] = [];
      let offset = 0;
      while (offset < size) {
        const chunk = await ufooBridge.sendCommand<{ data: string; nextOffset: number; error?: string }>(
          "workspace.file.preview", { filePath, revision, offset }
        );
        if (cancelled) return;
        if (!chunk.data || !(chunk.nextOffset > offset)) throw new Error(chunk.error || "Could not load file preview");
        parts.push(Uint8Array.from(atob(chunk.data), char => char.charCodeAt(0)));
        offset = chunk.nextOffset;
        if (!inline) setPercent(Math.floor(100 * offset / size));
      }
      objectUrl = URL.createObjectURL(new Blob(parts, { type: mime }));
      setUrl(objectUrl);
    }
    void load().catch(err => { if (!cancelled) setError(String(err.message || err)); });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [filePath, mime, revision, size, inline]);

  if (inline && error) return <span className="px-3 text-xs text-zinc-400">{t("Image changed or unavailable")}</span>;
  if (inline && !url) return <DotGridLoader size="sm" label={t("Loading…")} />;
  if (error || !url) return <p className="p-3 text-xs text-zinc-400">{error || `Loading preview… ${percent}%`}</p>;
  if (mime === "text/html") return <iframe title={name} src={url} sandbox="allow-scripts" className="h-full w-full border-0 bg-[#fff]" />;
  if (mime.startsWith("video/")) return <video src={url} aria-label={name} controls playsInline
    className="h-full w-full object-contain" onError={() => setError("This video could not be played in this browser.")} />;
  // SVG stays in an image context. Never inject workspace markup into the app.
  return <img src={url} alt={name} className={inline ? "h-full w-full object-contain" : "mx-auto max-h-full max-w-full object-contain"}
    onLoad={event => onImageLoad?.(event.currentTarget)}
    onError={() => setError("This image could not be displayed.")} />;
}

export function ChatImageCard({ filePath, label, generated, onOpenFile }: {
  filePath: string;
  label?: string;
  generated?: GeneratedImage;
  onOpenFile?: (path: string) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  const [info, setInfo] = useState<PreviewInfo | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const name = filePath.split(/[\\/]/).pop() || filePath;

  // Defer both metadata and bytes until a restored message is near the viewport.
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setVisible(true);
        observer.disconnect();
      }
    }, { rootMargin: "320px" });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible || generated) return;
    let cancelled = false;
    void ufooBridge.sendCommand<PreviewInfo>("workspace.file.preview", { filePath, imageInfo: true })
      .then(meta => {
        if (cancelled) return;
        if (meta?.mime?.startsWith("image/") && meta.revision && meta.size > 0) setInfo(meta);
        else setUnavailable(true);
      })
      .catch(() => { if (!cancelled) setUnavailable(true); });
    return () => { cancelled = true; };
  }, [filePath, visible, generated]);

  const preview = generated ? {
    mime: /\.png$/i.test(filePath) ? "image/png" : "image/jpeg", revision: generated.revision, size: generated.bytes,
  } : info;
  const dimensions = generated || natural;
  const ratio = dimensions ? dimensions.width / dimensions.height : 2;
  return (
    <button ref={ref} type="button" title={label && label !== name ? `${label} · ${name}` : name}
      aria-label={`${t("Open image")} ${name}`} onClick={() => onOpenFile?.(filePath)} disabled={!onOpenFile}
      className="group block max-w-full self-start cursor-pointer rounded-xl text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-zinc-400 disabled:cursor-default"
      style={{ width: unavailable ? undefined : Math.min(420, 320 * ratio) }}>
      {!unavailable && (
        <span className="flex w-full items-center justify-center overflow-hidden rounded-xl bg-white/[0.04] ring-1 ring-white/10 transition group-hover:ring-white/25"
          style={{ aspectRatio: ratio }}>
          {visible && (preview
            ? <WorkspaceFilePreview key={preview.revision} filePath={filePath} {...preview} inline
                onImageLoad={image => {
                  if (!generated && image.naturalWidth && image.naturalHeight) {
                    setNatural({ width: image.naturalWidth, height: image.naturalHeight });
                  }
                }} />
            : <DotGridLoader size="sm" label={t("Loading…")} />)}
        </span>
      )}
      <span className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-zinc-400">
        <span className="truncate group-hover:text-zinc-200">{name}</span>
        <span className="shrink-0 tabular-nums">
          {unavailable ? t("Image changed or unavailable") : preview?.mime === "image/svg+xml" ? "SVG"
            : dimensions ? `${dimensions.width} × ${dimensions.height}` : null}
        </span>
      </span>
    </button>
  );
}
