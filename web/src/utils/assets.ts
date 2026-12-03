const baseUrl = import.meta.env.BASE_URL || "/";
const prefix = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;

export function staticAssetUrl(relativePath: string): string {
  const cleaned = relativePath.replace(/^\/+/, "");
  return `${prefix}static/${cleaned}`;
}

export const STATIC_ASSETS = {
  logoSvg: staticAssetUrl("logo.svg"),
  logoPng: staticAssetUrl("logo.png"),
} as const;
