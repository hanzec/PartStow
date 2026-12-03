import type { ReactNode } from "react";

export type BadgeTone = "success" | "warning" | "danger" | "info" | "teal" | "neutral";

export function Badge({ tone = "neutral", children }: { tone?: BadgeTone; children: ReactNode }) {
  const cls = tone === "neutral" ? "badge" : `badge badge-${tone}`;
  return <span className={cls}>{children}</span>;
}
