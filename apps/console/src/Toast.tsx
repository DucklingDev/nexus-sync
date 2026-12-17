import { useCallback, useEffect, useState } from "react";

export function useToast(kind: "success" | "error") {
  const [item, setItem] = useState<{ message: string } | null>(null);
  const show = useCallback((message: string) => {
    // A repeated message starts a fresh five-second interval.
    setItem(message ? { message } : null);
  }, []);

  useEffect(() => {
    if (!item) return;
    const timer = window.setTimeout(() => {
      setItem(current => current === item ? null : current);
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [item]);

  const failed = kind === "error";
  const toast = item && (
    <div className={`toast toast-${kind}`} role={failed ? "alert" : "status"}>
      <span className="toast-icon" aria-hidden="true">{failed ? "!" : "✓"}</span>
      <span>{item.message}</span>
      <button type="button" aria-label="关闭通知" onClick={() => show("")}>×</button>
    </div>
  );
  return [toast, show] as const;
}
