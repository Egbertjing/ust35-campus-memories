/**
 * Every upload is re-drawn in the browser: long side capped at 2048px, saved as JPEG, EXIF (incl. GPS) dropped.
 * A small preview is made at the same time for map pins and the gallery, so visitors never download
 * full-size photos just to see the map.
 */
const MAX_SIDE = 2048, THUMB_SIDE = 400, MIN_SIDE = 16, MAX_UPLOAD = 8 * 1024 * 1024;
export type Prepared = { photo: Blob; thumb: Blob | null; width: number; height: number };
type Source = ImageBitmap | HTMLImageElement;
const UNREADABLE = 'This file could not be opened as an image. Please choose another photo.';
async function decode(file: Blob): Promise<Source> {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    // Older browsers, or formats createImageBitmap refuses but <img> can show.
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}
function render(source: Source, sw: number, sh: number, maxSide: number, quality: number): Promise<Blob | null> {
  const scale = Math.min(1, maxSide / Math.max(sw, sh));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(sw * scale));
  canvas.height = Math.max(1, Math.round(sh * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);
  ctx.fillStyle = '#ffffff'; // transparent PNG/WebP areas become white, not black
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise(resolve => canvas.toBlob(b => resolve(b && b.type === 'image/jpeg' ? b : null), 'image/jpeg', quality));
}
/** Throws an Error with a message for the visitor when the file is not a usable photo. Never returns the original bytes. */
export async function preparePhoto(file: Blob): Promise<Prepared> {
  let source: Source;
  try {
    source = await decode(file);
  } catch {
    throw Error(UNREADABLE);
  }
  try {
    const sw = 'naturalWidth' in source ? source.naturalWidth : source.width;
    const sh = 'naturalHeight' in source ? source.naturalHeight : source.height;
    if (!sw || !sh) throw Error(UNREADABLE);
    const scale = Math.min(1, MAX_SIDE / Math.max(sw, sh));
    if (Math.min(sw, sh) * scale < MIN_SIDE) throw Error('This image is too small or too narrow to show on the map. Please choose another photo.');
    const photo = await render(source, sw, sh, MAX_SIDE, 0.86);
    if (!photo) throw Error('Your browser could not process this photo. Try a smaller one, or another browser.');
    if (photo.size > MAX_UPLOAD) throw Error('This photo is still over 8 MB after resizing. Please choose another one.');
    const thumb = await render(source, sw, sh, THUMB_SIDE, 0.8);
    return { photo, thumb, width: Math.round(sw * scale), height: Math.round(sh * scale) };
  } finally {
    if ('close' in source) source.close();
  }
}
/** POST JSON fields plus the photo (and its small preview) as raw bytes (multipart), so the server never decodes base64. */
export async function postWithPhoto(path: string, data: object, prepared: Prepared, key?: string) {
  const form = new FormData();
  form.append('data', JSON.stringify(data));
  form.append('photo', prepared.photo, 'photo');
  if (prepared.thumb) form.append('thumb', prepared.thumb, 'thumb');
  let r: Response;
  try {
    r = await fetch(path, { method: 'POST', body: form, headers: key ? { Authorization: 'Bearer ' + key } : {} });
  } catch {
    throw Error('Could not reach the server. Check your connection and try again; your draft is kept.');
  }
  const d = (await r.json().catch(() => null)) as { error?: string } | null;
  if (!r.ok) throw Error(d?.error || 'Upload failed. Your draft is kept; please retry.');
  return d as Record<string, unknown>;
}
