export async function submitFaucet(body, send, browser = window) {
  const key = 'wc:faucet:v6:' + body.walletAddress.toLowerCase() + ':' + Number(body.amount).toFixed(6);
  const perform = async lock => {
    if (!lock) throw new Error('Ya hay una solicitud abierta para este importe.');
    const storage = browser.localStorage;
    const requestId = storage.getItem(key) || browser.crypto.randomUUID();
    storage.setItem(key, requestId);
    const {res, data} = await send({...body, requestId});
    if ((res.status === 200 && data.success === true) || (res.status === 409 && data.state === 'failed')) {
      storage.removeItem(key);
    }
    return {res, data};
  };
  if (!browser.navigator.locks) throw new Error('Abre el panel en un navegador actualizado con HTTPS para evitar duplicados.');
  return browser.navigator.locks.request(key, {ifAvailable:true}, perform);
}
