const inventoryOnline = (() => {
  const config = window.inventoryConfig;
  const base = config.url.replace(/\/$/, '') + '/functions/v1/inventory';
  const storageKey = 'gint-inventory-access-v3';
  const storage = location.hostname === 'appassets.androidplatform.net' ? localStorage : sessionStorage;

  async function request(path, method = 'GET', payload, token) {
    const response = await fetch(base + path, {
      method,
      headers: {
        apikey: config.publishableKey,
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(payload ? { 'Content-Type': 'application/json' } : {})
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      cache: 'no-store'
    });
    const body = await response.json();
    if (!response.ok) {
      const error = new Error(body.error || '온라인 서버에 연결할 수 없습니다.');
      error.status = response.status;
      throw error;
    }
    return body;
  }

  async function api(path, payload) {
    const token = storage.getItem(storageKey);
    if (!token) throw new Error('담당자 이름과 구성 비밀번호로 입장해 주세요.');
    const action = path === '/api/scan' ? { ...payload, type: 'scan' } : payload;
    return request('', action ? 'POST' : 'GET', action, token);
  }

  async function enter(name, password, setupCode) {
    const { token } = await request('/session', 'POST', { name, password, setupCode });
    storage.setItem(storageKey, token);
    return api('/api/state');
  }

  async function logout() {
    const token = storage.getItem(storageKey);
    storage.removeItem(storageKey);
    if (token) await request('/session', 'DELETE', undefined, token).catch(() => {});
  }

  return {
    api, enter, logout, status: () => request('/status'),
    configured: Boolean(config.url && config.publishableKey),
    hasSession: () => Boolean(storage.getItem(storageKey))
  };
})();
