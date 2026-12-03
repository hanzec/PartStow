import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { X } from "lucide-react";

interface ToastItem {
  id: number;
  kind: "info" | "success" | "error";
  text: string;
}

interface ToastContextValue {
  pushToast: (text: string, kind?: "info" | "success" | "error") => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);
let nextToastId = 1;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const pushToast = useCallback((text: string, kind: "info" | "success" | "error" = "info") => {
    const id = nextToastId++;
    setToasts((prev) => [...prev.slice(-2), { id, kind, text }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 4000);
  }, []);

  const dismiss = (id: number) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  };

  return (
    <ToastContext.Provider value={{ pushToast }}>
      {children}
      <div className="toast-stack" aria-live="polite" aria-atomic="true">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            role="status"
            className={`toast ${toast.kind === "error" ? "toast-error" : toast.kind === "success" ? "toast-success" : ""}`}
          >
            <span>{toast.text}</span>
            <button
              type="button"
              className="btn-ghost"
              style={{ color: "#fff", padding: "2px", border: "none", cursor: "pointer" }}
              onClick={() => dismiss(toast.id)}
              aria-label="关闭通知"
            >
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error("useToast must be used within ToastProvider");
  }
  return ctx;
}
