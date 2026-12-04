const ATTACHMENT_HREF_RE = /^\/api\/scan\/attachments\/([0-9a-f-]{36})(?:\?([^#\s]*))?$/i;

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.bmp'
]);

export interface ParsedChatAttachment {
  kind: 'image' | 'file';
  id: string;
  filename: string;
  previewUrl: string;
  downloadUrl: string;
  sizeLabel?: string;
}

export function isSupportedChatImageFilename(filename: string): boolean {
  const clean = String(filename || '').trim().split(/[?#]/)[0].toLowerCase();
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx === -1) return false;
  return IMAGE_EXTENSIONS.has(clean.slice(dotIdx));
}

export function parseChatAttachmentLink(
  label: string,
  href: string,
  sizeLabel?: string
): ParsedChatAttachment | null {
  const trimmedHref = String(href || '').trim();
  const match = ATTACHMENT_HREF_RE.exec(trimmedHref);
  if (!match) return null;

  const id = match[1];
  const rawFilename = String(label || '').trim() || 'anexo';
  const cleanFilename = rawFilename.replace(/^📎\s*/, '').trim() || 'anexo';
  const isImage = isSupportedChatImageFilename(cleanFilename);
  const previewUrl = `/api/scan/attachments/${id}`;
  const downloadUrl = `/api/scan/attachments/${id}?download=1`;

  return {
    kind: isImage ? 'image' : 'file',
    id,
    filename: cleanFilename,
    previewUrl,
    downloadUrl,
    sizeLabel: sizeLabel ? String(sizeLabel).trim() : undefined
  };
}
