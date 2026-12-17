const encoder = new TextEncoder();

function decodeKey(value: string): Uint8Array {
  const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  if (bytes.length !== 32) throw new Error("SENDER_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  return bytes;
}

export async function encryptSenderPayload(value: unknown, keyValue: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", decodeKey(keyValue), "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(JSON.stringify(value)));
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(ciphertext), iv.length);
  return btoa(Array.from(combined, (byte) => String.fromCharCode(byte)).join(""));
}
