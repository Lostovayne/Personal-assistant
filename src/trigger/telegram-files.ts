/**
 * Telegram file download plumbing.
 *
 * Telegram delivers files by file_id; the bytes live behind the Bot API and
 * need the bot token, which must never reach the model, the transcript, or
 * logs. So inbound messages carry a synthetic owned URL
 * (https://telegram-files.local/<file_id>?name=...&type=...). The channel
 * runtime asks this module's downloader for those URLs, and only here is the
 * real Bot API file URL constructed — internally, never exposed.
 *
 * Owned URLs resolve via getFile + the file download endpoint. Any other URL
 * returns null so the runtime can fall back to its default handling.
 */

export type TelegramFileDownload = {
  data: Uint8Array;
  mediaType?: string;
  filename?: string;
};

type FetchFn = (input: string, init?: Record<string, unknown>) => Promise<Response>;

const OWNED_HOST = 'telegram-files.local';

export function telegramFileUrl(fileId: string, filename?: string, mediaType?: string): string {
  const query = new URLSearchParams();
  if (filename) query.set('name', filename);
  if (mediaType) query.set('type', mediaType);
  const suffix = query.toString();
  return 'https://' + OWNED_HOST + '/' + encodeURIComponent(fileId) + (suffix ? '?' + suffix : '');
}

export function parseTelegramFileUrl(
  url: URL | string,
): { fileId: string; filename?: string; mediaType?: string } | null {
  let parsed: URL;
  try {
    parsed = typeof url === 'string' ? new URL(url) : url;
  } catch {
    return null;
  }
  if (parsed.hostname !== OWNED_HOST) return null;
  const fileId = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!fileId) return null;
  return {
    fileId,
    filename: parsed.searchParams.get('name') ?? undefined,
    mediaType: parsed.searchParams.get('type') ?? undefined,
  };
}

function botToken(): string {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN is not set');
  }
  return token;
}

/** Resolve a Telegram file_id to its bytes via getFile + the file endpoint. */
export async function downloadTelegramFileById(fileId: string, fetchFn: FetchFn = fetch): Promise<Uint8Array> {
  const token = botToken();
  const metaResponse = await fetchFn(
    'https://api.telegram.org/bot' + token + '/getFile?file_id=' + encodeURIComponent(fileId),
  );
  if (!metaResponse.ok) {
    throw new Error('Telegram getFile failed');
  }
  const meta = (await metaResponse.json()) as { ok: boolean; result?: { file_path?: string } };
  const filePath = meta?.result?.file_path;
  if (!meta.ok || !filePath) {
    throw new Error('Telegram getFile returned no file_path');
  }
  const fileResponse = await fetchFn('https://api.telegram.org/file/bot' + token + '/' + filePath);
  if (!fileResponse.ok) {
    throw new Error('Telegram file download failed');
  }
  return new Uint8Array(await fileResponse.arrayBuffer());
}

/**
 * Connector downloader: owned synthetic URLs download the real bytes; every
 * other URL returns null (not ours). An owned URL that cannot be read throws,
 * so the runtime replaces it with a short note and the turn still runs.
 */
export async function downloadTelegramFile(
  url: URL,
  fetchFn: FetchFn = fetch,
): Promise<TelegramFileDownload | null> {
  const parsed = parseTelegramFileUrl(url);
  if (!parsed) return null;
  const data = await downloadTelegramFileById(parsed.fileId, fetchFn);
  return { data, mediaType: parsed.mediaType, filename: parsed.filename };
}

/** Decode a data: URL (base64 or percent-encoded) to bytes, or null. */
export function bytesFromDataUrl(url: string): { data: Uint8Array; mediaType?: string } | null {
  const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(url);
  if (!match) return null;
  const mediaType = match[1] || undefined;
  const isBase64 = Boolean(match[2]);
  const payload = match[3] ?? '';
  try {
    if (isBase64) {
      return { data: Uint8Array.from(Buffer.from(payload, 'base64')), mediaType };
    }
    return { data: new TextEncoder().encode(decodeURIComponent(payload)), mediaType };
  } catch {
    return null;
  }
}
