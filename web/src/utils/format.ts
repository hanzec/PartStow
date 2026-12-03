export function formatMoney(value: string | null | undefined, currencySymbol = "¥"): string {
  if (value === null || value === undefined || value === "") {
    return "—";
  }
  const neg = value.startsWith("-");
  const clean = neg ? value.slice(1) : value;
  const [whole, frac = ""] = clean.split(".");
  const padded = (frac + "000000").slice(0, 6);
  // Preserve at least 2 decimal places and all significant sub-cent digits
  let trimmed = padded.replace(/0+$/, "");
  if (trimmed.length < 2) {
    trimmed = padded.slice(0, 2);
  }
  return `${neg ? "-" : ""}${currencySymbol}${whole}.${trimmed}`;
}

export function formatMinor(minor: number, currency = "CNY"): string {
  const neg = minor < 0;
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, "0");
  const symbol = currency === "CNY" ? "¥" : currency === "USD" ? "$" : `${currency} `;
  return `${neg ? "-" : ""}${symbol}${whole}.${cents}`;
}

export function formatSpendMap(spend: Record<string, number>): string {
  const entries = Object.entries(spend);
  if (entries.length === 0) {
    return "¥0.00";
  }
  return entries.map(([currency, minor]) => formatMinor(minor, currency)).join(" + ");
}

export function parseMajorToMinor(input: string): number | null {
  const trimmed = input.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
    return null;
  }
  const [whole, frac = ""] = trimmed.split(".");
  const cents = frac.padEnd(2, "0");
  const val = Number(whole) * 100 + Number(cents);
  return Number.isSafeInteger(val) ? val : null;
}

export function normalizeSkuInput(value: string): string {
  return value.trim().toUpperCase();
}

export function isValidSku(value: string): boolean {
  return /^C[0-9]{1,39}$/.test(normalizeSkuInput(value));
}

export function formatDateTime(iso: string): string {
  if (!iso) return "—";
  const normalized = /[Zz]|[+-]\d{2}:\d{2}$/.test(iso) ? iso : `${iso}Z`;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export const MOVEMENT_KIND_META: Record<string, { label: string; tone: "success" | "warning" | "danger" | "info" | "teal" | "neutral" }> = {
  receipt: { label: "采购收货", tone: "success" },
  opening: { label: "期初建档", tone: "teal" },
  count_gain: { label: "盘盈", tone: "success" },
  count_loss: { label: "盘亏", tone: "danger" },
  count_check: { label: "盘点无差异", tone: "neutral" },
  issue: { label: "项目领料", tone: "warning" },
  return: { label: "项目退料", tone: "info" },
  price_correction: { label: "价格更正", tone: "info" },
};

export const BATCH_STATUS_META: Record<string, { label: string; tone: "success" | "warning" | "danger" | "info" | "teal" | "neutral" }> = {
  open: { label: "进行中", tone: "teal" },
  closed: { label: "已结批", tone: "neutral" },
  cancelled: { label: "已取消", tone: "danger" },
};

export const ASSET_MOVEMENT_LABELS: Record<string, string> = {
  pcb_issue: "PCB 领用",
  stencil_use: "钢网使用",
  scrap: "资产报废",
};

export const AUTH_MODE_LABELS: Record<string, string> = {
  local: "本机免登录",
  oauth: "OAuth 2.0 / OIDC",
  forward_auth: "authentik Forward Auth",
};

export async function fileToBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function decodeBase64Preview(base64: string, encoding: "utf-8" | "utf-8-sig" | "gb18030"): string {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const label = encoding === "utf-8-sig" ? "utf-8" : encoding;
    const text = new TextDecoder(label).decode(bytes);
    return text.replace(/^\ufeff/, "");
  } catch {
    return "";
  }
}
