# Sar Pay Zone Cloudflare Worker

This directory is the staged Cloudflare Worker backend. It is intentionally isolated from the existing Express/Turso runtime while the migration is validated.

## D1 binding

`wrangler.toml` binds the production D1 database as `env.DB`. The adapter in `src/db.js` preserves the existing `{ rows, rowsAffected, lastInsertRowid }` result shape used by the Express routes, but executes through `D1Database.prepare()`.

The production R2 bucket is bound as `env.ASSETS`. `src/storage.js` accepts the same JPG/PNG/WEBP/GIF image types as the existing upload middleware, with a 5 MB per-file limit. New files use hierarchical keys under `products/` and `stores/`; existing Cloudinary objects are not deleted by these routes.

## First ported endpoints

- `GET /api/health`
- `POST /api/auth/buyer/check-code`
- `POST /api/auth/buyer/register`
- `POST /api/auth/buyer/login`
- `POST /api/auth/seller/login`
- `GET /api/auth/me`
- `GET /api/products`
- `GET /api/products/categories/all`
- `GET /api/products/banners`
- `GET /api/store/public/:sellerId`
- `GET /api/assets/:key`
- `POST /api/products` (seller multipart upload)
- `PATCH /api/store/profile` (seller logo/banner multipart upload)

Authentication now uses the existing bcrypt password hashes from D1 and Web Crypto HS256 JWTs. Set `JWT_SECRET` as a Cloudflare Worker secret before enabling login in a deployed environment. R2 uploads, wallet writes, orders, and Durable Objects chat remain on the existing backend until their Worker-compatible implementations are ported and tested.

## Local checks

From the repository root:

```bash
node --check worker/src/db.js
node --check worker/src/index.js
```

Do not copy `.env` values into `wrangler.toml`. Worker secrets and production deployment should be configured through Cloudflare secrets/variables after staging verification.
