// Версия приложения подставляется из package.json при сборке (define в vite.config.ts),
// чтобы её не приходилось обновлять вручную в коде.
declare const __APP_VERSION__: string;

export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';
