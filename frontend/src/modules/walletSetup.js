export function draftKey(c){return c?.userId&&c?.configuration?.chainId?'winton_backup_draft:'+c.configuration.chainId+':'+c.userId:null;}
export function readDraft(c){const key=draftKey(c);if(!key)return null;try{const d=JSON.parse(localStorage.getItem(key));return /^0x[a-fA-F0-9]{40}$/.test(d?.address)?d:null;}catch{return null;}}

export function isWalletReady(context) {
  return context?.account?.state === 'active' && context.account.backupConfirmed === true;
}

// One explicit, tab-local click. Never store recovery words or transaction details.
export function setupIntent(context, consume = false) {
  const key = draftKey(context);
  if (!key) return false;
  try {
    if (!consume) sessionStorage.setItem('wallet-setup-start', key);
    else {
      const matches = sessionStorage.getItem('wallet-setup-start') === key;
      sessionStorage.removeItem('wallet-setup-start');
      return matches;
    }
  } catch { return false; }
}
