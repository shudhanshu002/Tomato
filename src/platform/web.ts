import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import type { App } from './http.ts';

const path = (p: string) => fileURLToPath(new URL(`../../${p}`, import.meta.url));

/** The two screens and their libraries, served from here so the page depends on no CDN. */
export async function serveWeb(app: App) {
  await app.register(fastifyStatic, { root: path('web/'), wildcard: false, maxAge: 0 });
  const vendor = { decorateReply: false, wildcard: true, maxAge: '30d', immutable: true } as const;
  await app.register(fastifyStatic, {
    ...vendor,
    root: path('node_modules/maplibre-gl/dist/'),
    prefix: '/vendor/maplibre/',
  });
  await app.register(fastifyStatic, {
    ...vendor,
    root: path('node_modules/@fontsource-variable/archivo/files/'),
    prefix: '/vendor/archivo/',
  });
}
