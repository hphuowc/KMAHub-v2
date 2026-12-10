import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import basicSsl from '@vitejs/plugin-basic-ssl';

const useHttps = process.env.VITE_DEV_HTTPS === 'true' || process.env.VITE_DEV_HTTPS === '1';

let lastProxyWarnAt = 0;

function attachGracefulProxyError(proxy) {
  proxy.on('error', (err, _req, res) => {
    const now = Date.now();
    if (now - lastProxyWarnAt > 3000) {
      lastProxyWarnAt = now;
      const code = err?.code || 'PROXY_ERROR';
      console.warn(
        `[KMA Hub Proxy] Backend 127.0.0.1:8000 đang khởi động lại (${code}) — thử lại sau 1-2 giây.`
      );
    }
    if (res && !res.headersSent && typeof res.writeHead === 'function') {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          detail: 'Máy chủ Backend đang khởi động lại, vui lòng thử lại sau 1-2 giây.',
        })
      );
    }
  });
}

function devCspPlugin() {
  const devConnectOrigins =
    'http://localhost:* ws://localhost:* http://127.0.0.1:* ws://127.0.0.1:* wss://*.trycloudflare.com https://*.trycloudflare.com';
  return {
    name: 'kma-dev-csp',
    apply: 'serve',
    transformIndexHtml(html) {
      return html.replace(/connect-src\s+'self'/, `connect-src 'self' ${devConnectOrigins}`);
    },
  };
}

export default defineConfig({
  plugins: useHttps ? [react(), devCspPlugin(), basicSsl()] : [react(), devCspPlugin()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (
            normalized.includes('node_modules/react/') ||
            normalized.includes('node_modules/react-dom/') ||
            normalized.includes('node_modules/react-router-dom/') ||
            normalized.includes('node_modules/react-router/')
          ) {
            return 'vendor-react';
          }
          if (normalized.includes('node_modules/maplibre-gl/')) {
            return 'vendor-maplibre';
          }
          if (
            normalized.includes('node_modules/html5-qrcode/') ||
            normalized.includes('node_modules/qrcode/')
          ) {
            return 'vendor-qr';
          }
          return undefined;
        },
      },
    },
  },
  optimizeDeps: {
    exclude: ['maplibre-gl'],
  },
  server: {
    port: 5173,
    strictPort: false,
    host: true,
    allowedHosts: useHttps ? true : ['localhost', '127.0.0.1'],
    https: useHttps ? true : undefined,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
        secure: false,
        timeout: 600000,
        proxyTimeout: 600000,
        configure: attachGracefulProxyError,
      },
      '/uploads': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
        secure: false,
        configure: attachGracefulProxyError,
      },
    },
  },
});
