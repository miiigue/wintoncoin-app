import { getApiUrl } from './config.js';

export async function adminRequest(path, options, phase, seconds = 30) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), seconds * 1000);
  try {
    const response = await fetch(`${getApiUrl()}/api/admin/web3/${path}`, {
      credentials: 'include', cache: 'no-store', ...options, signal: controller.signal
    });
    const data = await response.json();
    return { response, data };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`${phase} tardó más de ${seconds} segundos. Consulta el estado antes de reintentar.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function lookupAdminIdentity(username) {
  const { response, data } = await adminRequest(
    `identity?username=${encodeURIComponent(username)}`, {}, 'La consulta del usuario', 15
  );
  if (!response.ok || data.success !== true) throw new Error(data.message || 'No se pudo verificar al usuario.');
  return data;
}
