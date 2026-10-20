// Backend base URL (no trailing slash). Set VITE_BACKEND_URL at build time for deployments.
export const BACKEND_URL = (import.meta.env.VITE_BACKEND_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '');
