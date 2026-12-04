const HEX = /^#[0-9a-fA-F]{6}$/;

/** WCAG 2.x relative luminance of a #RRGGBB colour; null when the input is not a valid hex. */
export function relativeLuminance(hex: string): number | null {
  if (!HEX.test(hex)) return null;
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two #RRGGBB colours (1..21); null if either is invalid. */
export function contrastRatio(a: string, b: string): number | null {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  if (la === null || lb === null) return null;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function contrastLabel(ratio: number): 'Boa' | 'Só texto grande' | 'Baixa' {
  if (ratio >= 4.5) return 'Boa';
  if (ratio >= 3) return 'Só texto grande';
  return 'Baixa';
}
