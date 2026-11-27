const MAX_FILE_SIZE = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

const extensionFor = (contentType, fileName = '') => {
  const known = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
  if (known[contentType]) return known[contentType];
  const extension = String(fileName).split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '');
  return extension && extension.length <= 5 ? extension : 'bin';
};

const safeSegment = (value) => String(value || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
const safePath = (value) => String(value || '').split('/').filter(Boolean).map(safeSegment).join('/');

export const isUploadFile = (value) => value && typeof value.arrayBuffer === 'function' && typeof value.size === 'number';

export const getFormFiles = (form, fieldName) => form.getAll(fieldName).filter(isUploadFile);

export async function putImage(env, file, folder, label = 'image') {
  if (!env.ASSETS || typeof env.ASSETS.put !== 'function') throw new Error('R2 ASSETS binding is not configured');
  if (!isUploadFile(file) || !ALLOWED_IMAGE_TYPES.has(file.type)) {
    throw new Error('Only JPG, PNG, WEBP, and GIF images are allowed');
  }
  if (file.size <= 0 || file.size > MAX_FILE_SIZE) throw new Error('Image must be between 1 byte and 5 MB');
  const key = `${safePath(folder)}/${safeSegment(label)}-${crypto.randomUUID()}.${extensionFor(file.type, file.name)}`;
  await env.ASSETS.put(key, await file.arrayBuffer(), {
    httpMetadata: { contentType: file.type, cacheControl: 'public, max-age=31536000, immutable' },
    customMetadata: { originalName: String(file.name || '').slice(0, 200), uploadedAt: new Date().toISOString() }
  });
  return { key, url: assetUrl(env, key), contentType: file.type, size: file.size };
}

export const assetUrl = (env, key) => {
  const base = String(env.ASSET_PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  return base ? `${base}/${key.split('/').map(encodeURIComponent).join('/')}` : `/api/assets/${key.split('/').map(encodeURIComponent).join('/')}`;
};

export { MAX_FILE_SIZE, ALLOWED_IMAGE_TYPES };
