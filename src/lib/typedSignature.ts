/**
 * A typed signature as an image, so it is stored and shown exactly like a drawn one.
 * Same look as the Type tab in SignatureCanvas: navy italic serif on a transparent 600x200 PNG.
 * Returns null for an empty name, so callers can treat "nothing typed" as "not signed".
 */
export function typedSignatureDataUrl(name: string): string | null {
  const text = name.trim();
  if (!text) return null;
  const canvas = document.createElement('canvas');
  canvas.width = 600;
  canvas.height = 200;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  // Shrink long names so they stay inside the image instead of being clipped at the edges.
  let size = 48;
  ctx.font = `italic ${size}px "Georgia", serif`;
  while (size > 18 && ctx.measureText(text).width > 560) {
    size -= 2;
    ctx.font = `italic ${size}px "Georgia", serif`;
  }
  ctx.fillStyle = '#1e3a5f';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 300, 100);
  return canvas.toDataURL('image/png');
}
