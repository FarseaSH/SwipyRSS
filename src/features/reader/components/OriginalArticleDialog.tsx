import { ExternalLink } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ExternalArticleOpenResult } from "@/platform/Platform";

type Props = {
  url: string;
  title: string;
  onOpen: () => Promise<ExternalArticleOpenResult | void>;
  onClose: () => void;
};

/** A fresh click retries blocked popups while the native dialog protects the reader behind it. */
export function OriginalArticleDialog({ url, title, onOpen, onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(false);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [blockedAgain, setBlockedAgain] = useState(false);
  const [error, setError] = useState("");

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    const previousFocus = document.activeElement;
    mountedRef.current = true;
    dialog.showModal();
    confirmRef.current?.focus({ preventScroll: true });
    return () => {
      mountedRef.current = false;
      dialog.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  const retry = () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    // Invoke before yielding the click so Safari retains the new user activation.
    void onOpen().then((result) => {
      if (!mountedRef.current) return;
      if (result === "opened") onClose();
      else if (result === "blocked") setBlockedAgain(true);
      else setError("暂时无法打开，请重试。");
    }).catch(() => {
      if (mountedRef.current) setError("暂时无法打开，请重试。");
    }).finally(() => {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    });
  };

  return createPortal(
    <dialog ref={dialogRef} className="feed-read-confirm original-open-confirm" aria-modal="true"
      aria-labelledby="original-open-title" aria-describedby="original-open-description" aria-busy={busy}
      onCancel={(event) => { event.preventDefault(); if (!busyRef.current) onClose(); }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key !== "Tab") return;
        // Safari may omit buttons from native Tab navigation unless full keyboard access
        // is enabled. Keep both directions inside the modal regardless of that preference.
        event.preventDefault();
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), a[href]"));
        if (!controls.length) return;
        const current = controls.indexOf(document.activeElement as HTMLElement);
        const next = current < 0 ? (event.shiftKey ? controls.length - 1 : 0)
          : (current + (event.shiftKey ? -1 : 1) + controls.length) % controls.length;
        controls[next].focus({ preventScroll: true });
      }}>
      <h2 id="original-open-title">打开原文</h2>
      <p className="feed-read-confirm-name">{title}</p>
      <p id="original-open-description">{blockedAgain
        ? "浏览器仍未允许新标签页打开。你可以在当前标签页访问原文，这会离开应用。"
        : "浏览器未允许此次打开。点击下方按钮继续访问原文。"}</p>
      {error ? <p role="alert" className="mark-read-confirm-error">{error}</p> : null}
      <div className="feed-read-confirm-actions">
        <button ref={confirmRef} type="button" className="mark-read-confirm-submit" disabled={busy} onClick={retry}>
          <ExternalLink size={16}/>{busy ? "正在打开…" : "打开原文"}
        </button>
        {blockedAgain ? <a className="original-open-same-tab" href={url} target="_self" rel="noreferrer" referrerPolicy="no-referrer">在当前标签页打开</a> : null}
        <button type="button" className="feed-read-confirm-cancel" disabled={busy} onClick={onClose}>取消</button>
      </div>
    </dialog>, document.body,
  );
}
