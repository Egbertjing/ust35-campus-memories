/** Client check of the chosen file, before it is resized. The server re-checks the uploaded bytes. */
export function validatePhoto(file: Pick<File, 'type' | 'size'>): string | null {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) return 'Choose a JPG, PNG or WebP image.';
  // The original may be large (phone cameras produce 5 to 15 MB): it is resized in the browser before upload.
  if (file.size <= 0) return 'This file is empty. Please choose another photo.';
  if (file.size > 40 * 1024 * 1024) return 'This file is over 40 MB. Please choose a smaller photo.';
  return null;
}
export function validMemoryDate(value: string): boolean {
  if (!value) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y,m,d]=value.split('-').map(Number);
  if(y<1||y>9999||m<1||m>12||d<1)return false;
  const leap=y%4===0&&(y%100!==0||y%400===0);
  return d <= [31,leap?29:28,31,30,31,30,31,31,30,31,30,31][m-1];
}
/** Contributor's ITSC account: students use @connect.ust.hk, staff @ust.hk.
 * Accepts "username" (with the chosen domain) or a full address on either domain; returns the full address or null. */
export const ITSC_DOMAINS = ['@connect.ust.hk', '@ust.hk'] as const;
export type ItscDomain = (typeof ITSC_DOMAINS)[number];
export function normalizeItsc(value: string, domain: ItscDomain = '@connect.ust.hk'): string | null {
  const v = value.trim().toLowerCase();
  const m = /^(.*?)(@connect\.ust\.hk|@ust\.hk)$/.exec(v);
  const local = m ? m[1] : v;
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(local) ? local + (m ? m[2] : domain) : null;
}
