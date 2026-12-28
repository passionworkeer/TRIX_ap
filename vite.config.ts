import path from 'path';
import { defineConfig, type ConfigEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ mode }: ConfigEnv) => {
  const isProduction = mode === 'production';

  const productionBuild = {
    target: 'es2015',
    minify: 'terser' as const,
    terserOptions: {
      maxWorkers: process.env.CI ? 1 : undefined,
      compress: {
        drop_console: true,
        drop_debugger: true,
        pure_funcs: ['console.log', 'console.debug'],
        passes: 2,
      },
      mangle: {
        safari10: true,
      },
    },
    rollupOptions: {
      output: {
        manualChunks: {
          'react-vendor': ['react', 'react-dom', 'react-router-dom'],
          supabase: ['@supabase/supabase-js'],
          leaflet: ['leaflet', 'react-leaflet'],
          motion: ['framer-motion'],
          utils: ['socket.io-client', 'i18next', 'i18next-browser-languagedetector'],
        },
        chunkFileNames: 'assets/js/[name]-[hash].js',
        entryFileNames: 'assets/js/[name]-[hash].js',
        assetFileNames: 'assets/[ext]/[name]-[hash].[ext]',
      },
    },
    chunkSizeWarningLimit: 1200,
    sourcemap: false,
    cssCodeSplit: true,
    modulePreload: {
      polyfill: true,
    },
    reportCompressedSize: true,
  };

  return {
    root: '.',
    build: isProduction ? productionBuild : undefined,
    server: {
      host: '0.0.0.0',
      strictPort: false,
    },
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
        'use-sync-external-store/shim': path.resolve(__dirname, './src/shims/use-sync-external-store/shim'),
      },
    },
    optimizeDeps: {
      include: [
        'react',
        'react-dom',
        'react-router-dom',
        '@supabase/supabase-js',
        'i18next',
        'use-sync-external-store/shim',
      ],
      exclude: ['html5-qrcode', 'framer-motion'],
    },
  };
});
