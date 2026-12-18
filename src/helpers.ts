export function encodeBase64Url(value: Uint8Array): string {
  return btoa(String.fromCharCode(...value))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));

  return Uint8Array.from(bytes, (character) => character.charCodeAt(0));
}

export function createRandomToken(byteLength = 32): string {
  return encodeBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function hashString(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));

  return encodeBase64Url(new Uint8Array(digest));
}

export function getCurrentUnixTime(): number {
  return Math.floor(Date.now() / 1000);
}

export function isHttpsUrl(url: string): boolean {
  return new URL(url).protocol === "https:";
}

function getCookieSecurityOptions(url: string) {
  return {
    secure: isHttpsUrl(url),
    sameSite: "Lax" as const,
  };
}

export function getHttpOnlyCookieOptions(url: string) {
  return {
    ...getCookieSecurityOptions(url),
    httpOnly: true,
  };
}
