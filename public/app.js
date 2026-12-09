const $ = id => document.getElementById(id);

let adminKey = '';
let qrTimer = null;
let refreshTimer = null;
let refreshing = false;

function notice(message) {
  $('notice').textContent = message;
}

async function api(path, method = 'GET', body) {
  const options = {
    method,
    headers: {
      Authorization: `Bearer ${adminKey}`,
      'Content-Type': 'application/json'
    },
    cache: 'no-store'
  };

  if (body !== undefined) {
    options.body = JSON.stringify(body);
  }

  const response = await fetch('/v1' + path, options);
  const result = await response.json();

  if (!response.ok || !result.success) {
    throw new Error(result.error || 'REQUEST_FAILED');
  }

  return result.data;
}

function text(tag, value, className = '') {
  const node = document.createElement(tag);
  node.textContent = value;
  node.className = className;
  return node;
}

function button(label, action, className = '') {
  const node = document.createElement('button');

  node.textContent = label;
  node.className = className;

  node.onclick = async () => {
    node.disabled = true;

    try {
      await action();
    } catch (error) {
      notice(error.message);
    } finally {
      node.disabled = false;
    }
  };

  return node;
}

function renderAccounts(accounts) {
  const online = accounts.filter(
    account => account.status === 'online'
  ).length;

  $('total').textContent = accounts.length;
  $('online').textContent = online;
  $('offline').textContent = accounts.length - online;

  const list = $('accounts');
  const select = $('accountSelect');
  const selected = select.value;

  list.replaceChildren();
  select.replaceChildren();

  for (const account of accounts) {
    const row = document.createElement('div');
    row.className = 'item';

    row.append(
      text('strong', account.name),
      text('p', `UID: ${account.uid}`, 'muted'),
      text('p', `ID: ${account.id}`, 'muted'),
      text(
        'p',
        `Trạng thái: ${account.status}`,
        account.status === 'online'
          ? 'online'
          : 'offline'
      )
    );

    row.append(
      button('Kết nối lại', async () => {
        await api(
          `/admin/accounts/${account.id}/resume`,
          'POST'
        );
        await refresh();
      }),

      button('Tạm dừng', async () => {
        await api(
          `/admin/accounts/${account.id}/pause`,
          'POST'
        );
        await refresh();
      }, 'secondary'),

      button('Xóa', async () => {
        if (!confirm(`Xóa ${account.name}?`)) return;

        await api(
          `/admin/accounts/${account.id}`,
          'DELETE'
        );

        await refresh();
      }, 'danger')
    );

    list.append(row);

    const option = document.createElement('option');

    option.value = account.id;
    option.textContent = account.name;

    select.append(option);
  }

  if (accounts.some(account => account.id === selected)) {
    select.value = selected;
  }

  if (!accounts.length) {
    list.append(text('p', 'Chưa có tài khoản Zalo.'));
  }
}

function renderKeys(keys) {
  const list = $('keys');
  list.replaceChildren();

  for (const key of keys) {
    const row = document.createElement('div');
    row.className = 'item';

    row.append(
      text('strong', key.name),
      text('p', `Account: ${key.account_id}`, 'muted'),
      text('p', `Quyền: ${key.scopes.join(', ')}`),
      text('p', key.enabled ? 'ACTIVE' : 'REVOKED')
    );

    if (key.enabled) {
      row.append(
        button('Thu hồi API Key', async () => {
          if (!confirm('Thu hồi API Key này?')) return;

          await api(
            `/admin/api-keys/${key.id}`,
            'DELETE'
          );

          await refresh();
        }, 'danger')
      );
    }

    list.append(row);
  }

  if (!keys.length) {
    list.append(text('p', 'Chưa có API Key.'));
  }
}

async function refresh() {
  if (!adminKey || refreshing) return;

  refreshing = true;

  try {
    const [accounts, keys] = await Promise.all([
      api('/accounts'),
      api('/admin/api-keys')
    ]);

    if (!adminKey) return;

    renderAccounts(accounts);
    renderKeys(keys);

  } catch (error) {
    notice(error.message);
  } finally {
    refreshing = false;
  }
}

$('loginBtn').onclick = async () => {
  adminKey = $('adminKey').value.trim();

  if (!adminKey) {
    return notice('Vui lòng nhập Admin API Key.');
  }

  try {
    await api('/admin/api-keys');

    $('adminKey').value = '';
    $('loginPanel').hidden = true;
    $('dashboard').hidden = false;

    notice('');

    await refresh();

    clearInterval(refreshTimer);
    refreshTimer = setInterval(refresh, 10000);

  } catch (error) {
    adminKey = '';
    notice('Đăng nhập thất bại: ' + error.message);
  }
};

$('logoutBtn').onclick = () => {
  clearInterval(refreshTimer);
  clearTimeout(qrTimer);

  adminKey = '';
  $('newKey').value = '';
  $('keyResult').hidden = true;
  $('qrImage').removeAttribute('src');

  location.reload();
};

$('refreshBtn').onclick = refresh;

async function pollQR(id) {
  if (!adminKey) return;

  try {
    const job = await api(`/admin/login/qr/${id}`);

    const labels = {
      generating: 'Đang tạo mã QR...',
      waiting_scan: 'Mở Zalo trên điện thoại để quét QR.',
      waiting_confirm: 'Đã quét. Hãy xác nhận trên điện thoại.',
      authenticating: 'Đang kết nối tài khoản...',
      success: 'Đăng nhập thành công.',
      expired: 'Mã QR hết hạn. Vui lòng tạo lại.',
      declined: 'Đã từ chối đăng nhập.',
      duplicate: 'Tài khoản đã tồn tại.',
      failed: 'Đăng nhập thất bại.'
    };

    $('qrStatus').textContent =
      labels[job.status] || job.status;

    const validQR =
      typeof job.qr === 'string' &&
      /^data:image\/png;base64,[A-Za-z0-9+/=]+$/
        .test(job.qr);

    $('qrImage').hidden = !validQR;

    if (validQR) {
      $('qrImage').src = job.qr;
    } else {
      $('qrImage').removeAttribute('src');
    }

    const finished = [
      'success',
      'failed',
      'expired',
      'declined',
      'duplicate'
    ].includes(job.status);

    if (finished) {
      $('qrBtn').disabled = false;
      await refresh();
      return;
    }

    qrTimer = setTimeout(() => pollQR(id), 1500);

  } catch (error) {
    $('qrImage').hidden = true;
    $('qrImage').removeAttribute('src');
    $('qrBtn').disabled = false;
    notice(error.message);
  }
}

$('qrBtn').onclick = async () => {
  $('qrBtn').disabled = true;

  try {
    clearTimeout(qrTimer);

    const job = await api('/admin/login/qr', 'POST', {
      name: $('accountName').value.trim()
    });

    $('qrPanel').hidden = false;
    $('qrStatus').textContent = 'Đang tạo mã QR...';

    await pollQR(job.id);

  } catch (error) {
    $('qrBtn').disabled = false;
    notice(error.message);
  }
};

$('createKeyBtn').onclick = async () => {
  $('createKeyBtn').disabled = true;

  try {
    const scopes = [];

    if ($('scopeRead').checked) scopes.push('read');
    if ($('scopeSend').checked) scopes.push('send');
    if ($('scopeReceive').checked) scopes.push('receive');

    const result = await api('/admin/api-keys', 'POST', {
      name: $('toolName').value.trim(),
      account_id: $('accountSelect').value,
      scopes
    });

    $('keyResult').hidden = false;
    $('newKey').value = result.api_key;

    await refresh();

  } catch (error) {
    notice(error.message);
  } finally {
    $('createKeyBtn').disabled = false;
  }
};

$('copyKeyBtn').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('newKey').value);
    notice('Đã sao chép API Key.');
  } catch {
    $('newKey').select();
    notice('Hãy sao chép API Key đã được chọn.');
  }
};
