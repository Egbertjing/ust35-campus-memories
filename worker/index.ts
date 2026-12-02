/**
 * UST35 Campus Memories API on Cloudflare Workers (free plan).
 * Port of scripts/memory-server.py from the original server: same endpoints and rules.
 *   D1 (DB)      memories, version history, legacy change requests, upload log, small previews (thumbs)
 *   KV (PHOTOS)  photo bytes, one key per uploaded image (versions share keys, so edits that
 *                do not replace the photo cost no storage)
 * Static files (the Vite build in ./dist) are served by the assets binding; only /api/* runs here.
 */
interface Env {
  DB: D1;
  PHOTOS: KV;
  ASSETS: { fetch(request: Request): Promise<Response> };
  ADMIN_KEY: string;
  UPLOAD_PER_IP?: string;
  UPLOAD_WINDOW?: string;
  UPLOAD_PER_IP_DAY?: string;
  UPLOAD_GLOBAL_DAY?: string;
  MAX_STORE_BYTES?: string;
}
type D1Result<T = Record<string, unknown>> = { results: T[]; meta: { changes: number; last_row_id: number } };
type D1Stmt = { bind(...v: unknown[]): D1Stmt; first<T = Record<string, unknown>>(): Promise<T | null>; all<T = Record<string, unknown>>(): Promise<D1Result<T>>; run(): Promise<D1Result> };
type D1 = { prepare(sql: string): D1Stmt; batch(s: D1Stmt[]): Promise<D1Result[]> };
type KV = {
  get(key: string, type: 'stream'): Promise<ReadableStream | null>;
  put(key: string, value: ArrayBuffer, options?: { metadata?: unknown }): Promise<void>;
  delete(key: string): Promise<void>;
};
type Ctx = { waitUntil(p: Promise<unknown>): void };
/** `thumb` is true when a small preview is stored in D1 (table thumbs) under the same key. */
type PhotoRef = { key: string; type: string; size: number; thumb?: boolean };
type Checked = { bytes: ArrayBuffer; type: string; thumb: ArrayBuffer | null };
type Point = { x: number; y: number; z: number; name?: string };
/** Who uploaded the photo. Administrator-only: never included in the public photo list. */
type Contributor = { name: string; itsc: string };
type Item = { id: string; title: string; story: string; date: string; point: Point; photo: PhotoRef; contributor?: Contributor };
type Row = { id: string; payload: string; revision: number; hidden: number };

class APIError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const now = () => new Date().toISOString();
const json = (status: number, payload: unknown) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

function text(value: unknown, limit: number, required = false): string {
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim())) throw new APIError(400, 'Text is invalid or too long');
  return required ? value.trim() : value;
}
function point(p: unknown): Point {
  const o = p as Record<string, unknown>;
  if (!o || typeof o !== 'object' || !['x', 'y', 'z'].every(k => typeof o[k] === 'number' && Number.isFinite(o[k]) && Math.abs(o[k] as number) < 10000)
    // The modelled terrain spans about ±720 m east-west and ±670 m north-south.
    || Math.abs(o.x as number) > 800 || Math.abs(o.z as number) > 750 || (o.y as number) < -50 || (o.y as number) > 500)
    throw new APIError(400, 'Invalid location coordinates');
  return { x: o.x as number, y: o.y as number, z: o.z as number, ...('name' in o ? { name: text(o.name, 120) } : {}) };
}
function date(value: unknown): string {
  const v = text(value ?? '', 10);
  if (v) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    const d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (!m || !d || d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) throw new APIError(400, 'Invalid date');
    // HKUST opened in 1991; allow a little earlier for construction photos, and nothing in the future (one day of time-zone slack).
    if (+m[1] < 1980 || d.getTime() > Date.now() + 86400000) throw new APIError(400, 'Enter a date between 1980 and today.');
  }
  return v;
}
function contributor(value: unknown): Contributor {
  const o = (value ?? {}) as Record<string, unknown>;
  const name = typeof o.name === 'string' ? o.name.trim() : '';
  if (!name || name.length > 80) throw new APIError(400, 'Enter your name.');
  // Students: @connect.ust.hk, staff: @ust.hk. A bare username is taken as a student account.
  const m = /^([a-z0-9][a-z0-9._-]{0,63})(@connect\.ust\.hk|@ust\.hk)?$/.exec((typeof o.itsc === 'string' ? o.itsc : '').trim().toLowerCase());
  if (!m) throw new APIError(400, 'Enter a valid ITSC account (ending in @connect.ust.hk or @ust.hk).');
  return { name, itsc: m[1] + (m[2] || '@connect.ust.hk') };
}
/** Pixel size read from the file's own headers, or null when the bytes are not a complete image header. */
function imageSize(b: Uint8Array, type: string): { w: number; h: number } | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (type === 'image/png') return b.length >= 24 && v.getUint32(12) === 0x49484452 ? { w: v.getUint32(16), h: v.getUint32(20) } : null;
  if (type === 'image/webp') {
    if (b.length < 30) return null;
    const chunk = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (chunk === 'VP8X') return { w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    if (chunk === 'VP8L') return b[20] === 0x2f ? { w: 1 + (((b[22] & 0x3f) << 8) | b[21]), h: 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | (b[22] >> 6)) } : null;
    if (chunk === 'VP8 ') return b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a ? { w: v.getUint16(26, true) & 0x3fff, h: v.getUint16(28, true) & 0x3fff } : null;
    return null;
  }
  // JPEG: walk the segments to the frame header (SOF0..SOF15, except DHT/JPG/DAC).
  for (let i = 2; i + 9 < b.length; ) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { w: v.getUint16(i + 7), h: v.getUint16(i + 5) };
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
    if (marker === 0xda || marker === 0xd9) return null;
    i += 2 + v.getUint16(i + 2);
  }
  return null;
}
function sniff(h: Uint8Array) {
  return h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff ? 'image/jpeg'
    : h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47 ? 'image/png'
    : h.length >= 12 && String.fromCharCode(...h.slice(0, 4)) === 'RIFF' && String.fromCharCode(...h.slice(8, 12)) === 'WEBP' ? 'image/webp'
    : '';
}
const MAX_PHOTO = 8 * 1024 * 1024, MAX_THUMB = 120 * 1024, MAX_SIDE = 8192, MIN_SIDE = 16;
/** Validates the upload from its bytes (never the client's claimed type) before anything is stored or counted. */
async function checkPhoto(file: unknown, thumb: unknown): Promise<Checked> {
  if (!file || typeof file !== 'object' || !('arrayBuffer' in file)) throw new APIError(400, 'Invalid photo');
  if ((file as Blob).size > MAX_PHOTO) throw new APIError(400, 'Only JPG, PNG and WebP images under 8 MB are accepted');
  const bytes = await (file as Blob).arrayBuffer(), view = new Uint8Array(bytes);
  const type = sniff(view.subarray(0, 12));
  if (!type || bytes.byteLength <= 0 || bytes.byteLength > MAX_PHOTO) throw new APIError(400, 'Only JPG, PNG and WebP images under 8 MB are accepted');
  const size = imageSize(view, type);
  if (!size) throw new APIError(400, 'This file is not a readable image. Please choose another photo.');
  if (Math.min(size.w, size.h) < MIN_SIDE || Math.max(size.w, size.h) > MAX_SIDE) throw new APIError(400, `Photos must be between ${MIN_SIDE} and ${MAX_SIDE} pixels on each side.`);
  // Optional small JPEG preview made by the browser; a bad one is dropped (the full photo is used instead), never fatal.
  let small: ArrayBuffer | null = null;
  if (thumb && typeof thumb === 'object' && 'arrayBuffer' in thumb && (thumb as Blob).size > 0 && (thumb as Blob).size <= MAX_THUMB) {
    const t = await (thumb as Blob).arrayBuffer(), tv = new Uint8Array(t), ts = sniff(tv.subarray(0, 12)) === 'image/jpeg' ? imageSize(tv, 'image/jpeg') : null;
    if (ts && Math.max(ts.w, ts.h) <= 640) small = t;
  }
  return { bytes, type, thumb: small };
}
async function storePhoto(env: Env, photo: Checked): Promise<PhotoRef> {
  const { bytes, type } = photo;
  const used = await env.DB.prepare('SELECT COALESCE(SUM(size),0) AS n FROM blobs').first<{ n: number }>();
  if ((used?.n ?? 0) + bytes.byteLength > num(env.MAX_STORE_BYTES, 950 * 1024 * 1024)) throw new APIError(507, 'Photo storage is full. Please contact an administrator.');
  const key = crypto.randomUUID();
  await env.PHOTOS.put(key, bytes, { metadata: { type } });
  try {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO blobs VALUES(?,?,?,?)').bind(key, type, bytes.byteLength, now()),
      ...(photo.thumb ? [env.DB.prepare('INSERT INTO thumbs VALUES(?,?)').bind(key, photo.thumb)] : []),
    ]);
  } catch (e) {
    await env.PHOTOS.delete(key).catch(() => {});
    throw e;
  }
  return { key, type, size: bytes.byteLength, ...(photo.thumb ? { thumb: true } : {}) };
}
/** Removes a just-stored photo whose record could not be saved, so failed requests leave nothing behind. */
async function discardPhoto(env: Env, ref: PhotoRef) {
  await env.PHOTOS.delete(ref.key).catch(() => {});
  await env.DB.batch([env.DB.prepare('DELETE FROM blobs WHERE key=?').bind(ref.key), env.DB.prepare('DELETE FROM thumbs WHERE key=?').bind(ref.key)]).catch(() => {});
}
async function ipHash(request: Request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('ust35-upload:' + ip));
  return [...new Uint8Array(digest).slice(0, 12)].map(b => b.toString(16).padStart(2, '0')).join('');
}
/**
 * Takes one upload slot, or throws 429. The check and the insert are a single statement, so requests arriving
 * at the same moment cannot all slip under the limit. Returns the slot's row id (released if the upload fails).
 */
async function reserveUpload(env: Env, ip: string): Promise<number> {
  const t = Math.floor(Date.now() / 1000), day = t - 86400, win = t - num(env.UPLOAD_WINDOW, 600);
  await env.DB.prepare('DELETE FROM uploads WHERE ts<?').bind(day).run();
  // Workers KV free plan allows 1,000 writes per day; the global cap keeps headroom for administrator photo replacements.
  const slot = await env.DB.prepare(
    `INSERT INTO uploads(ip,ts) SELECT ?1,?2
     WHERE (SELECT COUNT(*) FROM uploads WHERE ip=?1 AND ts>=?3) < ?4
       AND (SELECT COUNT(*) FROM uploads WHERE ip=?1) < ?5
       AND (SELECT COUNT(*) FROM uploads) < ?6`,
  ).bind(ip, t, win, num(env.UPLOAD_PER_IP, 20), num(env.UPLOAD_PER_IP_DAY, 80), num(env.UPLOAD_GLOBAL_DAY, 800)).run();
  if (slot.meta.changes === 1) return slot.meta.last_row_id;
  const everyone = await env.DB.prepare('SELECT COUNT(*) AS n FROM uploads').first<{ n: number }>();
  if ((everyone?.n ?? 0) >= num(env.UPLOAD_GLOBAL_DAY, 800)) throw new APIError(429, 'The daily upload limit for the site has been reached. Please try again tomorrow.');
  throw new APIError(429, 'Too many uploads from your network. Please try again later.');
}
const photoUrl = (r: Row) => `/api/photos/${r.id}?v=${r.revision}`;
const blobUrl = (p: PhotoRef | string | undefined) => (typeof p === 'object' && p ? `/api/blobs/${p.key}` : p);
const parse = (r: Row) => JSON.parse(r.payload) as Item;
const publicItem = (r: Row) => {
  const { contributor: _private, ...item } = parse(r);
  // `thumb` is the small preview for map pins and the gallery; older photos without one fall back to the full image.
  return { ...item, revision: r.revision, photo: photoUrl(r), thumb: item.photo.thumb ? `/api/thumbs/${r.id}?v=${r.revision}` : photoUrl(r) };
};
const edgeCache = () => (caches as unknown as { default: Cache }).default;
const LIST_URL = 'https://cache.internal/api/memories';
/** After any change: drop this location's cached list and the photo's cached copies (other locations expire on their own). */
function purge(ctx: Ctx, request: Request, r?: Row) {
  const origin = new URL(request.url).origin, cache = edgeCache();
  ctx.waitUntil(Promise.all([
    cache.delete(LIST_URL),
    ...(r ? [cache.delete(origin + photoUrl(r)), cache.delete(`${origin}/api/thumbs/${r.id}?v=${r.revision}`)] : []),
  ]).catch(() => {}));
}
async function getMemory(env: Env, id: unknown): Promise<Row> {
  const r = typeof id === 'string' ? await env.DB.prepare('SELECT * FROM memories WHERE id=?').bind(id).first<Row>() : null;
  if (!r) throw new APIError(404, 'Photo not found');
  return r;
}
/** New revision + version row in one transaction, only if nobody changed the photo meanwhile. */
async function commitVersion(env: Env, r: Row, item: Item, hidden: number, action: string) {
  const rev = r.revision + 1, payload = JSON.stringify(item);
  const [update] = await env.DB.batch([
    env.DB.prepare('UPDATE memories SET payload=?,hidden=?,revision=? WHERE id=? AND revision=?').bind(payload, hidden, rev, r.id, r.revision),
    env.DB.prepare('INSERT INTO versions SELECT ?,?,?,?,?,? WHERE changes()=1').bind(r.id, rev, payload, hidden, now(), action),
  ]);
  if (update.meta.changes !== 1) throw new APIError(409, 'The version has changed. Please refresh.');
  return rev;
}
async function admin(env: Env, request: Request) {
  const given = new TextEncoder().encode(request.headers.get('Authorization') || '');
  const expected = new TextEncoder().encode('Bearer ' + (env.ADMIN_KEY || ''));
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView): boolean };
  if (!env.ADMIN_KEY || given.byteLength !== expected.byteLength || !subtle.timingSafeEqual(given, expected))
    throw new APIError(401, 'Invalid administrator key. Please sign in again.');
}
/** JSON body, or multipart with a "data" JSON field plus a "photo" file (photos are sent as raw bytes). */
async function body(request: Request): Promise<{ data: Record<string, unknown>; photo?: unknown; thumb?: unknown }> {
  const length = Number(request.headers.get('Content-Length') || '0');
  if (length > 12 * 1024 * 1024) throw new APIError(413, 'Request exceeds the size limit');
  try {
    if ((request.headers.get('Content-Type') || '').startsWith('multipart/form-data')) {
      const form = await request.formData();
      const data = JSON.parse(String(form.get('data') ?? '{}'));
      if (!data || typeof data !== 'object') throw 0;
      return { data, photo: form.get('photo'), thumb: form.get('thumb') };
    }
    const data = await request.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw 0;
    return { data: data as Record<string, unknown> };
  } catch {
    throw new APIError(400, 'Invalid request format');
  }
}

async function handleGet(env: Env, request: Request, path: string, ctx: Ctx): Promise<Response> {
  const cache = edgeCache();
  if (path === '/api/memories') {
    // List carries text + photo URLs only; images are fetched (and cached) one by one.
    // Kept at the edge for a few seconds so a busy moment costs one database read, not one per visitor.
    const hit = await cache.match(LIST_URL);
    let body = hit ? await hit.text() : '';
    if (!hit) {
      const { results } = await env.DB.prepare('SELECT * FROM memories WHERE hidden=0 ORDER BY rowid DESC').all<Row>();
      body = JSON.stringify(results.map(publicItem));
      ctx.waitUntil(cache.put(LIST_URL, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=20' } })).catch(() => {}));
    }
    return new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  }
  let m = /^\/api\/(photos|thumbs)\/([0-9A-Za-z-]{1,64})$/.exec(path);
  if (m) {
    // Only the exact current address (?v=<revision>) is cached; anything else is sent there, so junk query strings cannot fill the cache.
    const hit = await cache.match(request.url);
    if (hit) return hit;
    const r = await env.DB.prepare('SELECT * FROM memories WHERE id=? AND hidden=0').bind(m[2]).first<Row>();
    if (!r) throw new APIError(404, 'Photo not found');
    const url = new URL(request.url), ref = parse(r).photo, small = m[1] === 'thumbs' && ref.thumb;
    const canonical = small ? `/api/thumbs/${r.id}?v=${r.revision}` : photoUrl(r);
    if (url.pathname + url.search !== canonical) return new Response(null, { status: 302, headers: { Location: canonical, 'Cache-Control': 'no-store' } });
    let response: Response;
    if (small) {
      const t = await env.DB.prepare('SELECT data FROM thumbs WHERE key=?').bind(ref.key).first<{ data: ArrayBuffer | number[] }>();
      if (!t) throw new APIError(404, 'Photo not found');
      response = new Response(t.data instanceof ArrayBuffer ? t.data : new Uint8Array(t.data), { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' } });
    } else response = await servePhoto(env, ref.key, ref.type, 'public, max-age=31536000, immutable');
    // Edge copy for a day keeps KV reads (100k/day free) low when many visitors load the same pins.
    const edge = new Response(response.clone().body, response);
    edge.headers.set('Cache-Control', 'public, max-age=86400');
    ctx.waitUntil(cache.put(request.url, edge).catch(() => {}));
    return response;
  }
  // Content-addressed by an unguessable key; used by the moderation view, including hidden photos and old versions.
  m = /^\/api\/blobs\/([0-9a-f-]{36})$/.exec(path);
  if (m) {
    const b = await env.DB.prepare('SELECT type FROM blobs WHERE key=?').bind(m[1]).first<{ type: string }>();
    if (!b) throw new APIError(404, 'Photo not found');
    return servePhoto(env, m[1], b.type, 'private, max-age=86400');
  }
  if (path.startsWith('/api/admin/')) {
    await admin(env, request);
    if (path === '/api/admin/dashboard') {
      const memories = (await env.DB.prepare('SELECT * FROM memories ORDER BY rowid DESC').all<Row>()).results.map(r => ({ ...parse(r), photo: blobUrl(parse(r).photo), revision: r.revision, hidden: !!r.hidden }));
      const requests = (await env.DB.prepare('SELECT * FROM requests ORDER BY rowid DESC LIMIT 200').all<Record<string, unknown>>()).results.map(r => {
        const patch = JSON.parse(String(r.patch));
        return { ...r, patch: { ...patch, ...(patch.photo ? { photo: blobUrl(patch.photo) } : {}) } };
      });
      return json(200, { memories, requests });
    }
    m = /^\/api\/admin\/memories\/([^/]+)\/versions$/.exec(path);
    if (m) {
      await getMemory(env, m[1]);
      const { results } = await env.DB.prepare('SELECT * FROM versions WHERE memory_id=? ORDER BY revision DESC').bind(m[1]).all<Record<string, unknown>>();
      return json(200, results.map(v => {
        const payload = JSON.parse(String(v.payload));
        return { ...v, payload: { ...payload, photo: blobUrl(payload.photo) } };
      }));
    }
  }
  throw new APIError(404, 'Endpoint not found');
}
async function servePhoto(env: Env, key: string, type: string, cacheControl: string) {
  const stream = await env.PHOTOS.get(key, 'stream');
  if (!stream) throw new APIError(404, 'Photo not found');
  return new Response(stream, { headers: { 'Content-Type': type, 'Cache-Control': cacheControl, 'X-Content-Type-Options': 'nosniff' } });
}

async function handlePost(env: Env, request: Request, path: string, ctx: Ctx): Promise<Response> {
  if (path.startsWith('/api/admin/')) await admin(env, request);
  if (path === '/api/modifications') throw new APIError(410, 'Visitor change requests are disabled. Please contact an administrator.');
  const { data: d, photo, thumb } = await body(request);
  if (path === '/api/memories') {
    const fields = { title: text(d.title, 80, true), story: text(d.story ?? '', 2000), date: date(d.date), point: point(d.point), contributor: contributor(d.contributor) };
    // Order matters: reject bad files first (they cost nothing), then take a rate-limit slot, then store.
    const checked = await checkPhoto(photo, thumb);
    const slot = await reserveUpload(env, await ipHash(request));
    let ref: PhotoRef | undefined;
    try {
      ref = await storePhoto(env, checked);
      const item: Item = { id: crypto.randomUUID(), ...fields, photo: ref };
      const payload = JSON.stringify(item);
      await env.DB.batch([
        env.DB.prepare('INSERT INTO memories(id,payload,revision,hidden) VALUES(?,?,1,0)').bind(item.id, payload),
        env.DB.prepare("INSERT INTO versions VALUES(?,1,?,0,?,'created')").bind(item.id, payload, now()),
      ]);
      purge(ctx, request);
      return json(201, { id: item.id, revision: 1, thumb: !!ref.thumb });
    } catch (e) {
      if (ref) await discardPhoto(env, ref);
      await env.DB.prepare('DELETE FROM uploads WHERE rowid=?').bind(slot).run().catch(() => {});
      throw e;
    }
  }
  if (path === '/api/admin/edit') {
    // Direct administrator edit: one new revision, previous content kept in versions.
    const r = await getMemory(env, d.memory_id);
    if (d.revision !== r.revision) throw new APIError(409, 'The version has changed. Please refresh.');
    const kind = d.kind, patch = (d.patch ?? {}) as Record<string, unknown>, item = parse(r);
    if (kind === 'edit') {
      const keys = Object.keys(patch);
      if (!keys.length || keys.some(k => !['title', 'story', 'date'].includes(k))) throw new APIError(400, 'A text edit cannot change the image or location');
      if ('title' in patch) item.title = text(patch.title, 80, true);
      if ('story' in patch) item.story = text(patch.story, 2000);
      if ('date' in patch) item.date = date(patch.date);
    } else if (kind === 'replace') item.photo = await storePhoto(env, await checkPhoto(photo, thumb));
    else if (kind === 'move') item.point = point(patch.point);
    else if (kind !== 'hide') throw new APIError(400, 'Invalid change type');
    let rev: number;
    try {
      rev = await commitVersion(env, r, item, kind === 'hide' ? 1 : r.hidden, 'admin-edit:' + kind);
    } catch (e) {
      if (kind === 'replace') await discardPhoto(env, item.photo);
      throw e;
    }
    purge(ctx, request, r);
    return json(200, { ok: true, revision: rev });
  }
  if (path === '/api/admin/review') {
    const req = await env.DB.prepare('SELECT * FROM requests WHERE id=?').bind(String(d.request_id ?? '')).first<Record<string, unknown>>();
    if (!req) throw new APIError(404, 'Request not found');
    if (req.status !== 'pending') throw new APIError(409, 'This request has already been reviewed');
    const decision = d.decision, note = text(d.note ?? '', 1000);
    if (decision !== 'approve' && decision !== 'reject') throw new APIError(400, 'Invalid review decision');
    if (decision === 'approve') {
      const r = await getMemory(env, req.memory_id);
      if (r.revision !== req.base_revision) throw new APIError(409, 'The current version has changed. Reject this stale request and submit a new one to avoid overwriting changes.');
      await commitVersion(env, r, { ...parse(r), ...JSON.parse(String(req.patch)) }, req.kind === 'hide' ? 1 : r.hidden, 'approved:' + req.id);
      purge(ctx, request, r);
    }
    await env.DB.prepare('UPDATE requests SET status=?,reviewed=?,note=? WHERE id=?').bind(decision === 'approve' ? 'approved' : 'rejected', now(), note, req.id).run();
    return json(200, { ok: true });
  }
  if (path === '/api/admin/visibility') {
    const r = await getMemory(env, d.memory_id);
    if (d.revision !== r.revision) throw new APIError(409, 'The version has changed. Please refresh.');
    if (typeof d.hidden !== 'boolean') throw new APIError(400, 'Invalid visibility status');
    if (!!r.hidden === d.hidden) throw new APIError(409, 'The status is unchanged');
    await commitVersion(env, r, parse(r), d.hidden ? 1 : 0, d.hidden ? 'admin-hide' : 'admin-restore');
    purge(ctx, request, r);
    return json(200, { ok: true });
  }
  if (path === '/api/admin/rollback') {
    const r = await getMemory(env, d.memory_id);
    if (d.revision !== r.revision) throw new APIError(409, 'The version has changed. Please refresh.');
    const old = await env.DB.prepare('SELECT * FROM versions WHERE memory_id=? AND revision=?').bind(r.id, d.target_revision ?? -1).first<{ payload: string; revision: number }>();
    if (!old) throw new APIError(404, 'Version not found');
    // Content rollback preserves current visibility; restoring hidden photos is a separate action.
    await commitVersion(env, r, JSON.parse(old.payload), r.hidden, 'rollback:' + old.revision);
    purge(ctx, request, r);
    return json(200, { ok: true });
  }
  throw new APIError(404, 'Endpoint not found');
}

export default {
  async fetch(request: Request, env: Env, ctx: Ctx): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      if (request.method === 'GET' || request.method === 'HEAD') return await handleGet(env, request, path, ctx);
      if (request.method === 'POST') return await handlePost(env, request, path, ctx);
      return json(405, { error: 'Method not allowed' });
    } catch (e) {
      if (e instanceof APIError) return json(e.status, { error: e.message });
      console.error(e);
      return json(500, { error: 'Something went wrong. Please try again.' });
    }
  },
};
