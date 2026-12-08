// Same fallback as WorkShelf, plus an explicit tooltip so a missing cover is never a silent broken icon (B-024).
export function coverFallback(event: Event) {
  const img = event.currentTarget as HTMLImageElement;
  img.onerror = null;
  img.removeAttribute('srcset');
  img.removeAttribute('sizes');
  img.src = '/brand/nox-symbol.webp?v=3';
  img.title = 'Capa indisponível';
  img.alt = img.alt || 'Capa indisponível';
}
