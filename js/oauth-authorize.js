(async function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const ALLOWED_HOSTS = new Set([
    'oauth-redirect.googleusercontent.com',
    'oauth-redirect-sandbox.googleusercontent.com',
    'oauth-redirect-test.googleusercontent.com',
  ]);
  const url = new URL(location.href);
  // Strip OAuth query parameters from the address bar immediately.
  history.replaceState(null, '', url.pathname);

  const requestInput = $('oauth-request-token');
  const requestToken = requestInput ? requestInput.value : '';
  const approveButton = $('oauth-approve');
  const denyButton = $('oauth-deny');
  const retryButton = $('retry-purchase');
  const support = $('purchase-support');
  if (support && window.SiteFacts) {
    support.textContent = window.SiteFacts.supportEmail;
    support.href = `mailto:${window.SiteFacts.supportEmail}`;
  }

  const showError = (message) => {
    const el = $('oauth-error');
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
  };
  const clearError = () => {
    const el = $('oauth-error');
    if (el) el.hidden = true;
  };

  function isSafeGoogleRedirect(href) {
    try {
      const parsed = new URL(href);
      return parsed.protocol === 'https:' && ALLOWED_HOSTS.has(parsed.hostname) &&
        (parsed.pathname.startsWith('/r/') || parsed.pathname.startsWith('/a/'));
    } catch {
      return false;
    }
  }

  if (!requestToken) {
    $('oauth-status').textContent = 'Authorization request unavailable.';
    showError('This authorization request is missing or expired. Restart the connection from your app.');
    return;
  }

  let purchaseToken = '';
  let checkingPurchase = false;

  async function checkPurchase() {
    if (checkingPurchase) return;
    checkingPurchase = true;
    retryButton.hidden = true;
    retryButton.disabled = true;
    $('purchase-help').hidden = true;
    approveButton.disabled = true;
    $('purchase-status').textContent = 'Checking your purchase…';
    try {
      try {
        purchaseToken = localStorage.getItem(window.SiteFacts.proTokenStorageKey) || '';
      } catch {
        purchaseToken = '';
      }
      if (!purchaseToken) {
        $('oauth-status').textContent = 'Purchase access needed.';
        $('purchase-status').textContent = 'Your original purchase access is needed.';
        $('purchase-help').hidden = false;
        return;
      }
      let response;
      try {
        response = await fetch('/api/v1/access-key', {
          headers: { Authorization: 'Bearer ' + purchaseToken },
          credentials: 'omit',
          cache: 'no-store',
        });
      } catch {
        $('purchase-status').textContent = 'Could not check your purchase just now. Check your connection and try again.';
        retryButton.hidden = false;
        retryButton.disabled = false;
        return;
      }
      if (!response.ok && ![401, 403].includes(response.status)) {
        $('purchase-status').textContent = response.status === 429
          ? 'Too many purchase checks were made just now. Wait a minute, then try again.'
          : 'Could not check your purchase just now. Try again in a moment.';
        retryButton.hidden = false;
        retryButton.disabled = false;
        return;
      }
      if (!response.ok) {
        $('oauth-status').textContent = 'Purchase access needed.';
        $('purchase-status').textContent = 'Your original purchase access is needed.';
        $('purchase-help').hidden = false;
        return;
      }
      const paid = await response.json().catch(() => null);
      if (!paid || !Number.isInteger(paid.maxRows)) {
        $('purchase-status').textContent = 'Could not check your purchase just now. Try again in a moment.';
        retryButton.hidden = false;
        retryButton.disabled = false;
        return;
      }
      $('oauth-status').textContent = 'Review the permissions below before continuing.';
      $('purchase-status').textContent = `${paid.plan === 'team' ? 'Team' : 'Individual'} access · up to ${paid.maxRows} signatures per batch.`;
      approveButton.disabled = false;
    } finally {
      checkingPurchase = false;
    }
  }

  async function submitDecision(decision) {
    clearError();
    approveButton.disabled = true;
    denyButton.disabled = true;
    const headers = { 'Content-Type': 'application/json' };
    if (decision === 'approve') {
      if (!purchaseToken) return;
      headers.Authorization = 'Bearer ' + purchaseToken;
      approveButton.textContent = 'Connecting…';
    }
    try {
      const response = await fetch('/oauth/authorize', {
        method: 'POST',
        credentials: 'omit',
        cache: 'no-store',
        headers,
        body: JSON.stringify({ request_token: requestToken, decision }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result || !isSafeGoogleRedirect(result.redirect_uri)) {
        throw new Error(response.status === 429
          ? 'Too many requests right now. Wait a minute and try again.'
          : 'Could not complete authorization. Restart the connection from your app.');
      }
      purchaseToken = '';
      location.replace(result.redirect_uri);
    } catch (err) {
      showError(err.message || 'Could not complete authorization. Try again shortly.');
      approveButton.textContent = 'Allow access';
      approveButton.disabled = !purchaseToken;
      denyButton.disabled = false;
    }
  }

  retryButton.addEventListener('click', checkPurchase);
  $('oauth-consent-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    await submitDecision('approve');
  });
  denyButton.addEventListener('click', () => submitDecision('deny'));

  await checkPurchase();
}());
