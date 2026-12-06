import { getApiUrl } from './config.js';

// A transaction already sent by the owner needs only its reference and hash.
// Both automatic and manual confirmation use this read-back path.
export async function confirmOwnerTransaction(operationId, txHash) {
  const response = await fetch(`${getApiUrl()}/api/admin/web3/owner/confirm`, {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ operationId, txHash }),
  });
  const result = await response.json();
  if (response.status === 409 || (response.ok && result?.state === 'conflict')) {
    return {
      ...result, success: false, pending: false, state: 'conflict', operationId, txHash,
      message: result.message || 'La operación requiere conciliación. Conserva la referencia y no repitas la firma.',
    };
  }
  if (!response.ok) throw new Error(result?.message || `Error de confirmación (${response.status}).`);
  return { ...result, operationId, txHash };
}
