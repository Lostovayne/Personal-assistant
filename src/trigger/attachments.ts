/**
 * Bounded in-memory registry for files produced during a turn that must be
 * delivered back to the user as chat attachments.
 *
 * Tools register finished files (exported documents, images) here and return
 * only a small descriptor in their output. After the turn, the channel
 * connector reads those descriptors out of the reply's tool outputs
 * (see collectAttachments), looks the bytes up in this registry, and posts
 * each file to the chat. Descriptors are plain JSON, so they survive in the
 * transcript; the bytes live only in this process and are evicted oldest-first.
 */

export type AttachmentDescriptor = {
  id: string;
  filename: string;
  mediaType: string;
  sizeBytes: number;
};

export type StoredAttachment = AttachmentDescriptor & { data: Uint8Array };

const MAX_ATTACHMENTS = 24;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

const store = new Map<string, StoredAttachment>();

export function registerAttachment(
  data: Uint8Array,
  filename: string,
  mediaType: string,
): AttachmentDescriptor {
  if (data.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error('file too large');
  }
  const id = crypto.randomUUID();
  const stored: StoredAttachment = {
    id,
    filename: filename || 'file',
    mediaType: mediaType || 'application/octet-stream',
    sizeBytes: data.byteLength,
    data,
  };
  store.set(id, stored);
  while (store.size > MAX_ATTACHMENTS) {
    const oldest = store.keys().next().value as string;
    store.delete(oldest);
  }
  return { id, filename: stored.filename, mediaType: stored.mediaType, sizeBytes: stored.sizeBytes };
}

export function getAttachment(id: string): StoredAttachment | undefined {
  return store.get(id);
}

export function resetAttachments(): void {
  store.clear();
}

function toDescriptor(value: unknown): AttachmentDescriptor | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== 'string' || v.id.length === 0) return null;
  return {
    id: v.id,
    filename: typeof v.filename === 'string' && v.filename ? v.filename : 'file',
    mediaType: typeof v.mediaType === 'string' && v.mediaType ? v.mediaType : 'application/octet-stream',
    sizeBytes: typeof v.sizeBytes === 'number' ? v.sizeBytes : 0,
  };
}

/**
 * Collect attachment descriptors from a finished assistant message's parts.
 * Only completed tool results count; streaming or errored parts are ignored.
 * Duplicates (the same file referenced twice) collapse to one delivery.
 */
export function collectAttachments(message: { parts?: unknown[] } | null | undefined): AttachmentDescriptor[] {
  if (!message || !Array.isArray(message.parts)) return [];
  const found: AttachmentDescriptor[] = [];
  const seen = new Set<string>();
  const push = (value: unknown) => {
    const descriptor = toDescriptor(value);
    if (descriptor && !seen.has(descriptor.id)) {
      seen.add(descriptor.id);
      found.push(descriptor);
    }
  };
  for (const part of message.parts) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    const type = typeof p.type === 'string' ? p.type : '';
    if (!(type.startsWith('tool-') || type === 'dynamic-tool')) continue;
    if (p.state !== 'output-available') continue;
    const output = p.output as Record<string, unknown> | null;
    if (!output || typeof output !== 'object') continue;
    push(output.attachment);
    if (Array.isArray(output.attachments)) {
      for (const item of output.attachments) push(item);
    }
  }
  return found;
}
