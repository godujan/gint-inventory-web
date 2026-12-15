'use strict';
const get = id => document.getElementById(id);
const key = 'warehouse-parts-v1';
let state = { parts: [], movements: [] };
let sessionReady = false;
let revision = -1;
const shortDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' });
const timestamp = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
let mode = 'in';
let activeTab = 'in';
const tabs = ['in', 'out', 'stock', 'repair'];
let editingRepair;
const integer = new Intl.NumberFormat('ko-KR');
const rackOrder = new Intl.Collator('ko-KR', { numeric: true });
let pending;
let cameraStream;
let cameraTimer;
let cameraGeneration = 0;
let lastSeen = '';
let missingFrames = 0;
let beepContext;
let noticeTimer;
let pendingOut;
let confirmingOut = false;
let cameraOpening = false;

function read() { return state; }

async function api(path, payload) {
  return inventoryOnline.api(path, payload);
}

function applyState(result) {
  if (result.revision < revision) return;
  revision = result.revision;
  state = result.state;
  render();
}

async function change(action, report = show) {
  if (!sessionReady) return report('담당자 이름과 비밀번호로 입장해 주세요.', true);
  try {
    const result = await api('/api/movement', action);
    applyState(result);
    report(result.message);
    return true;
  } catch (error) {
    report(error.message, true);
  }
}
function show(message, error = false) {
  get('status').textContent = message;
  get('status').classList.toggle('error', error);
}
function parse(raw) {
  const match = /^([A-Z0-9][A-Z0-9._-]{0,59})(?:\/(\d{6}))?$/i.exec(raw.trim());
  if (!match) throw new Error('품번 또는 품번/연월 형식의 라벨 값을 입력해 주세요.');
  return { sku: match[1].toUpperCase(), labelMonth: match[2] ?? '' };
}
function closeRegister() {
  pending = undefined;
  get('registerForm').hidden = true;
  get('registerForm').reset();
}
async function armBeep() {
  try {
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) return;
    if (!beepContext || beepContext.state === 'closed') beepContext = new Audio();
    if (beepContext.state !== 'running') await beepContext.resume();
  } catch {}
}

for (const event of ['pointerdown', 'keydown', 'touchend']) {
  document.addEventListener(event, () => { void armBeep(); }, { passive: true, capture: true });
}

async function playScanBeep() {
  try {
    await armBeep();
    if (beepContext?.state !== 'running') return;
    const oscillator = beepContext.createOscillator();
    const volume = beepContext.createGain();
    const start = beepContext.currentTime;
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(2500, start);
    volume.gain.setValueAtTime(0.001, start);
    volume.gain.exponentialRampToValueAtTime(0.35, start + 0.005);
    volume.gain.setValueAtTime(0.35, start + 0.06);
    volume.gain.exponentialRampToValueAtTime(0.001, start + 0.079);
    oscillator.connect(volume).connect(beepContext.destination);
    oscillator.onended = () => { oscillator.disconnect(); volume.disconnect(); };
    oscillator.start(start);
    oscillator.stop(start + 0.08);
  } catch {}
}

function acknowledgeScan(sku) {
  void playScanBeep();
  const notice = get('scanNotice');
  notice.textContent = '✓ 스캔 인식 · ' + sku;
  notice.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 1400);
}

function quantityFor(sku) {
  return read().movements.reduce((total, move) => move.sku !== sku || move.voided ? total :
    total + (move.mode === 'in' ? move.qty : -move.qty), 0);
}

function previewOut() {
  if (!pendingOut) return;
  const qty = Number(get('outQty').value);
  const remaining = pendingOut.stock - qty;
  get('outAfter').textContent = qty > 0 && remaining >= 0 ? '출고 후 재고 ' + integer.format(remaining) + '개' : '';
}

function prepareOut(item, raw) {
  const part = read().parts.find(part => part.sku === item.sku);
  if (!part) return show('등록된 부품을 찾을 수 없습니다.', true);
  const stock = quantityFor(part.sku);
  if (stock < 1) return show(part.name + ' · 현재고 0개로 출고할 수 없습니다.', true);
  pendingOut = { sku: item.sku, raw, stock, requestId: crypto.randomUUID() };
  get('outPart').textContent = part.name + ' · ' + part.sku + (part.rack ? ' · 랙 ' + part.rack : '');
  get('outBalance').textContent = '현재고 ' + integer.format(stock) + '개';
  get('outQty').value = '1';
  get('outQty').max = String(Math.min(1000000, stock));
  get('outError').textContent = '';
  get('outConfirm').showModal();
  previewOut();
}

async function scan(raw) {
  if (pending || pendingOut) return;
  try {
    const item = parse(raw);
    acknowledgeScan(item.sku);
    if (!sessionReady) return show('담당자 이름과 비밀번호로 입장해 주세요.', true);
    if (mode === 'out') {
      const result = await api('/api/state');
      applyState(result);
      if (activeTab === 'out' && !pendingOut) {
        const part = read().parts.find(part => part.barcode === item.sku);
        prepareOut(part ? { ...item, sku: part.sku } : item, raw);
      }
      return;
    }
    const result = await api('/api/scan', { raw, direction: mode });
    applyState(result);
    if (result.registration) {
      if (activeTab !== 'in') return;
      pending = { item };
      stopCamera();
      get('registerForm').hidden = false;
      show(item.sku + ' · 처음 보는 품번입니다.');
      get('name').focus();
    } else show(result.message);
  } catch (error) {
    show(error.message, true);
  }
}
function selectTab(next) {
  if (activeTab !== next) stopCamera();
  activeTab = next;
  closeRegister();
  const overview = next === 'stock';
  get('workArea').hidden = overview || next === 'repair';
  get('stockFilters').hidden = !overview;
  get('visibleParts').hidden = !overview;
  get(overview ? 'stockOverview' : 'stockSide').append(get('stockList'));
  for (const id of tabs) {
    get(id).classList.toggle('active', id === next);
    get(id).setAttribute('aria-selected', id === next);
    get(id).tabIndex = id === next ? 0 : -1;
    get(id + 'Panel').hidden = id !== next;
  }
  if (overview || next === 'repair') {
    if (next === 'repair' && !get('repairDate').value) get('repairDate').value = shortDate.format(new Date());
    render();
    refresh();
    return;
  }
  mode = next;
  get(next + 'Panel').append(get('scanner'));
  get('scanHint').textContent = next === 'in'
    ? '스캔하면 한국시간 기준 당일 입고로 1개가 즉시 기록됩니다.'
    : '스캔 후 현재고와 실제 출고 수량을 확인하고 출고를 확정하세요.';
  get('submitScan').textContent = next === 'in' ? '입고 처리' : '출고 처리';
  show('스캔 대기 중');
  render();
  get('code').focus();
}

function stopCamera() {
  cameraGeneration++;
  cameraOpening = false;
  clearTimeout(cameraTimer);
  cameraStream?.getTracks().forEach(track => track.stop());
  cameraStream = undefined;
  const video = get('video');
  video.srcObject = null;
  video.hidden = true;
  get('camera').textContent = '카메라 스캔';
}
function cameraError(error) {
  if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
    return '카메라 권한이 차단됐습니다. 브라우저의 사이트 설정에서 카메라를 허용한 뒤 다시 누르세요.';
  }
  if (error.name === 'NotFoundError') return '사용할 수 있는 카메라를 찾지 못했습니다.';
  if (error.name === 'NotReadableError') return '카메라를 사용할 수 없습니다. 다른 앱에서 카메라를 사용 중이면 닫아 주세요.';
  return '카메라를 열 수 없습니다. 모바일 브라우저에서 앱을 열고 다시 시도해 주세요.';
}

async function startCamera() {
  if (cameraStream || cameraOpening) return stopCamera();
  if (!sessionReady) return show('담당자 이름과 비밀번호로 입장해 주세요.', true);
  armBeep();
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    return show('카메라를 쓰려면 앱을 HTTPS 주소로 모바일 브라우저에서 열어 주세요.', true);
  }
  if (!window.ZXingBrowser) return show('스캔 기능을 불러오지 못했습니다. 페이지를 새로고침해 주세요.', true);
  const generation = ++cameraGeneration;
  cameraOpening = true;
  get('camera').textContent = '카메라 열기 취소';
  show('카메라 권한 화면이 뜨면 허용을 선택하세요.');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }
    });
    if (generation !== cameraGeneration) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    cameraOpening = false;
    cameraStream = stream;
    const video = get('video');
    video.srcObject = stream;
    video.hidden = false;
    get('camera').textContent = '카메라 닫기';
    await video.play();
    if (generation !== cameraGeneration) return;
    show('카메라에 바코드 또는 QR을 맞춰 주세요.');
    const reader = new ZXingBrowser.BrowserMultiFormatReader();
    reader.possibleFormats = [ZXingBrowser.BarcodeFormat.CODE_128, ZXingBrowser.BarcodeFormat.QR_CODE];
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('카메라 이미지를 읽을 수 없습니다.');
    lastSeen = '';
    missingFrames = 0;

    async function detect() {
      if (generation !== cameraGeneration) return;
      let raw;
      if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
        if (canvas.width !== video.videoWidth) canvas.width = video.videoWidth;
        if (canvas.height !== video.videoHeight) canvas.height = video.videoHeight;
        context.drawImage(video, 0, 0);
        try { raw = reader.decodeFromCanvas(canvas).getText(); } catch {}
      }
      let sku;
      if (raw) {
        try { sku = parse(raw).sku; } catch {}
      }
      if (!sku) {
        missingFrames++;
        if (missingFrames >= 5) lastSeen = '';
      } else {
        missingFrames = 0;
        if (sku !== lastSeen) {
          lastSeen = sku;
          if (!pendingOut) await scan(raw);
        }
      }
      if (generation === cameraGeneration) cameraTimer = setTimeout(scanFrame, 170);
    }

    function scanFrame() {
      detect().catch(error => {
        if (generation !== cameraGeneration) return;
        stopCamera();
        show(cameraError(error), true);
      });
    }

    stream.getVideoTracks().forEach(track => track.addEventListener('ended', () => {
      if (generation !== cameraGeneration) return;
      stopCamera();
      show('카메라 연결이 끊겼습니다. 다시 열어 주세요.', true);
    }, { once: true }));
    scanFrame();
  } catch (error) {
    if (generation !== cameraGeneration) return;
    stopCamera();
    show(cameraError(error), true);
  }
}
function cell(row, value, className = '') {
  const td = row.insertCell();
  td.textContent = value;
  td.className = className;
  return td;
}
function button(container, label, onClick) {
  const element = document.createElement('button');
  element.textContent = label;
  element.onclick = onClick;
  container.append(element);
}
function renderInventory(parts, balances) {
  const overview = activeTab === 'stock';
  const query = get('search').value.trim().toLowerCase();
  const rackFilter = get('rackFilter');
  if (overview) {
    const selected = rackFilter.value;
    const racks = [...new Set(parts.map(part => part.rack).filter(Boolean))].sort(rackOrder.compare);
    rackFilter.replaceChildren(new Option('전체 랙', 'all'), new Option('랙 미지정', 'missing'));
    for (const rack of racks) rackFilter.add(new Option(rack, 'rack:' + rack));
    rackFilter.value = [...rackFilter.options].some(option => option.value === selected) ? selected : 'all';
    const quantities = parts.map(part => balances.get(part.sku) ?? 0);
    get('partCount').textContent = sessionReady ? integer.format(parts.length) + '종' : '–';
    get('stockCount').textContent = sessionReady ? integer.format(quantities.reduce((total, qty) => total + qty, 0)) + '개' : '–';
    get('emptyCount').textContent = sessionReady ? integer.format(quantities.filter(qty => qty === 0).length) + '종' : '–';
  }
  const rack = overview ? rackFilter.value : 'all';
  const quantity = overview ? get('quantityFilter').value : 'all';
  const inventory = get('inventory');
  inventory.replaceChildren();
  for (const part of parts) {
    if (!`${part.sku} ${part.name} ${part.maker} ${part.rack ?? ''} ${part.barcode ?? ''}`.toLowerCase().includes(query)) continue;
    const qty = balances.get(part.sku) ?? 0;
    if (rack !== 'all' && (rack === 'missing' ? Boolean(part.rack) : rack !== 'rack:' + part.rack)) continue;
    if (quantity === 'low' && !(part.targetStock != null && qty < part.targetStock)) continue;
    if ((quantity === 'available' && qty === 0) || (quantity === 'empty' && qty > 0)) continue;
    const row = inventory.insertRow();
    cell(row, [part.maker, part.name].filter(Boolean).join(' '));
    const identity = cell(row, part.sku);
    if (overview) {
      if (part.barcode) identity.append(document.createElement('br'), part.barcode);
      identity.append(document.createElement('br'));
      button(identity, '바코드·적정재고 수정', () => {
        const barcode = prompt('별도 바코드 (없으면 빈칸)', part.barcode || '');
        if (barcode === null) return;
        const target = prompt('적정재고 (미지정은 빈칸)', part.targetStock ?? '');
        if (target === null) return;
        const trimmed = target.trim();
        change({ type: 'part_details', sku: part.sku, barcode: barcode.trim(),
          targetStock: trimmed ? Number(trimmed) : null }, (message, error) => {
            get('stockSync').textContent = message;
            get('stockSync').classList.toggle('out', Boolean(error));
          });
      });
    }
    const location = cell(row, '', 'rack');
    button(location, part.rack || '입력', () => {
      const raw = prompt(part.name + ' 랙 번호', part.rack || '');
      if (raw === null) return;
      const rack = raw.trim();
      if (rack.length > 50) return show('랙 번호는 50자 이내로 입력해 주세요.', true);
      change({ type: 'rack', sku: part.sku, rack });
    });
    location.firstChild.setAttribute('aria-label', part.name + ' 랙 번호 ' + (part.rack || '입력'));
    cell(row, integer.format(qty) + '개' + (overview && part.targetStock != null ? ' / 적정 ' + integer.format(part.targetStock) : ''), qty === 0 ? 'number stock-empty' : 'number');
  }
  get('visibleParts').textContent = '표시 ' + integer.format(inventory.rows.length) + '종 / 전체 ' + integer.format(parts.length) + '종';
  if (!inventory.rows.length) cell(inventory.insertRow(), '검색 결과가 없습니다.').colSpan = 4;
}

function render() {
  const data = read();
  get('today').textContent = shortDate.format(new Date()) + ' · 한국시간';
  const balances = new Map();
  const names = new Map(data.parts.map(part => [part.sku, part.name]));
  for (const move of data.movements) {
    if (move.voided) continue;
    const delta = move.mode === 'in' ? move.qty : -move.qty;
    balances.set(move.sku, (balances.get(move.sku) ?? 0) + delta);
  }
  renderInventory(data.parts, balances);
  if (activeTab === 'repair') renderMaintenance(data.maintenance ?? []);
  const log = get('log');
  log.replaceChildren();
  for (const move of data.movements.slice().reverse()) {
    const row = log.insertRow();
    cell(row, timestamp.format(new Date(move.at)));
    cell(row, move.voided ? '취소' : move.opening ? '초기 재고' : move.mode === 'in' ? '입고' : '출고', move.mode === 'in' ? 'tag' : 'tag out');
    cell(row, names.get(move.sku) + ' · ' + move.sku);
    cell(row, move.operator?.name || '미기록');
    cell(row, String(move.qty), 'number');
    const actions = cell(row, '');
    if (move.voided || move.opening) continue;
    const controls = document.createElement('div');
    controls.className = 'row';
    actions.append(controls);
    button(controls, '수량 수정', () => {
      const raw = prompt('이 건의 전체 수량을 입력하세요.', move.qty);
      if (raw === null) return;
      const qty = Number(raw);
      if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(qty) || qty < 1 || qty > 1000000) {
        show('수량은 1~1,000,000 사이의 정수로 입력해 주세요.', true);
        return;
      }
      change({ type: 'quantity', id: move.id, qty });
    });
    button(controls, '취소', () => {
      if (!confirm('이 입·출고 기록을 취소할까요?')) return;
      change({ type: 'void', id: move.id });
    });
  }
  if (!log.rows.length) cell(log.insertRow(), '입·출고 기록이 없습니다.').colSpan = 6;
}
get('scanForm').onsubmit = event => {
  event.preventDefault();
  if (pending) return get('name').focus();
  armBeep();
  const input = get('code');
  const raw = input.value;
  input.value = '';
  input.focus();
  scan(raw);
};
get('registerForm').onsubmit = event => {
  event.preventDefault();
  if (!pending) return;
  const { item } = pending;
  const name = get('name').value.trim();
  const maker = get('maker').value.trim();
  const rack = get('rack').value.trim();
  if (!name) return show('부품명을 입력해 주세요.', true);
  closeRegister();
  change({ type: 'register', raw: item.sku + (item.labelMonth ? '/' + item.labelMonth : ''), name, maker, rack });
  get('code').focus();
};
for (const id of tabs) get(id).onclick = () => selectTab(id);
get('in').parentElement.addEventListener('keydown', event => {
  const current = tabs.indexOf(activeTab);
  const keys = { ArrowLeft: (current + tabs.length - 1) % tabs.length, ArrowRight: (current + 1) % tabs.length, Home: 0, End: tabs.length - 1 };
  if (!Object.hasOwn(keys, event.key)) return;
  event.preventDefault();
  const target = tabs[keys[event.key]];
  selectTab(target);
  get(target).focus();
});
get('cancelRegister').onclick = () => selectTab(mode);
get('camera').onclick = startCamera;
if (window.self !== window.top) get('openBrowser').hidden = false;
get('search').oninput = render;
get('rackFilter').onchange = render;
get('quantityFilter').onchange = render;
get('refreshStock').onclick = refresh;
get('outQty').oninput = previewOut;
get('cancelOut').onclick = () => get('outConfirm').close();
get('outConfirm').oncancel = event => { if (confirmingOut) event.preventDefault(); };
get('outConfirm').onclose = () => { pendingOut = undefined; };
get('outForm').onsubmit = async event => {
  event.preventDefault();
  if (!pendingOut || confirmingOut) return;
  const selected = pendingOut;
  const qty = Number(get('outQty').value);
  confirmingOut = true;
  get('commitOut').disabled = true;
  get('cancelOut').disabled = true;
  try {
    const result = await api('/api/movement', {
      type: 'confirm_out', raw: selected.raw, qty,
      expectedStock: selected.stock, requestId: selected.requestId
    });
    applyState(result);
    get('outConfirm').close();
    pendingOut = undefined;
    show(result.message);
  } catch (error) {
    get('outError').textContent = error.message;
    if (error.status === 400) {
      try {
        applyState(await api('/api/state'));
        selected.stock = quantityFor(selected.sku);
        get('outBalance').textContent = '현재고 ' + integer.format(selected.stock) + '개';
        get('outQty').max = String(Math.min(1000000, selected.stock));
        previewOut();
      } catch {}
    }
  } finally {
    confirmingOut = false;
    get('commitOut').disabled = false;
    get('cancelOut').disabled = false;
  }
};

window.addEventListener('pagehide', stopCamera);
document.addEventListener('visibilitychange', () => {
  if (document.hidden && cameraStream) stopCamera();
});
render();

const stockColumns = {
  sku: ['품번', '부품번호', '부품코드', '상품코드', 'sku', 'productcode'],
  name: ['부품명', '품명', '상품명', 'productname(required)'],
  qty: ['현재고', '재고수량', '초기재고', '기초재고', '수량', '재고', 'basicstock'],
  maker: ['제조사', '브랜드'],
  rack: ['랙번호', '랙', '보관위치', '위치', 'location'],
  barcode: ['바코드', 'barcode'],
  targetStock: ['적정재고', 'appropriatestock']
};

function readStockRows(sheet) {
  if (!sheet || sheet.rowCount > 10001 || sheet.columnCount > 100) {
    throw new Error('첫 시트에 재고를 최대 10,000행, 100열까지 넣어 주세요.');
  }
  const headers = sheet.getRow(1).values.map(value => String(value ?? '').replace(/\s/g, '').toLowerCase());
  const cols = Object.fromEntries(Object.entries(stockColumns).map(([field, aliases]) => [
    field, headers.findIndex(header => aliases.includes(header))
  ]));
  if (['sku', 'name', 'qty'].some(field => cols[field] < 1)) {
    throw new Error('첫 시트 1행에 품번, 부품명, 현재고 열이 필요합니다.');
  }
  const items = new Map();
  sheet.eachRow((row, number) => {
    if (number === 1 || !row.values.some(value => String(value ?? '').trim())) return;
    const field = key => cols[key] < 1 ? '' : row.getCell(cols[key]).text.trim();
    let sku;
    try {
      if (field('sku').includes('/')) throw new Error();
      sku = parse(field('sku')).sku;
    } catch {
      throw new Error(number + '행의 품번을 확인해 주세요.');
    }
    const name = field('name');
    const maker = field('maker');
    const rack = field('rack');
    const rawQty = field('qty');
    const qty = Number(rawQty.replace(/,/g, ''));
    if (!name || name.length > 100 || maker.length > 50 || rack.length > 50) {
      throw new Error(number + '행의 부품명, 제조사, 랙 번호를 확인해 주세요.');
    }
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(rawQty) || qty > 1000000) {
      throw new Error(number + '행의 현재고를 0~1,000,000 사이 정수로 입력해 주세요.');
    }
    if (items.has(sku)) throw new Error(number + '행에 중복 품번이 있습니다. 품번당 한 줄로 합쳐 주세요.');
    const targetRaw = field('targetStock').replace(/,/g, '');
    if (targetRaw && !/^\d+$/.test(targetRaw)) throw new Error(number + '행의 적정재고를 확인해 주세요.');
    items.set(sku, { sku, name, maker, rack, qty, barcode: field('barcode'),
      targetStock: targetRaw ? Number(targetRaw) : null });
  });
  if (!items.size) throw new Error('등록할 재고 데이터가 없습니다.');
  return items;
}

function reportImport(message, error = false) {
  const status = get('importStatus');
  status.textContent = message;
  status.classList.toggle('out', error);
}

get('importForm').onsubmit = async event => {
  event.preventDefault();
  const input = get('stockFile');
  const file = input.files[0];
  if (!file) return;
  if (!/\.xlsx$/i.test(file.name) || file.size > 10 * 1024 * 1024) {
    return reportImport('10MB 이하의 .xlsx 파일을 선택해 주세요.', true);
  }
  const submit = get('importButton');
  submit.disabled = true;
  try {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await file.arrayBuffer());
    const items = readStockRows(workbook.worksheets[0]);
    await change({ type: 'import', items: [...items.values()] }, reportImport);
  } catch (error) {
    reportImport('엑셀을 읽을 수 없습니다. ' + error.message, true);
  } finally {
    submit.disabled = false;
  }
};

function showSession(result) {
  sessionReady = true;
  get('operator').textContent = result.operator.name;
  get('signOut').hidden = false;
  get('loginPanel').hidden = true;
  get('inventoryApp').hidden = false;
  applyState(result);
  get('stockSync').textContent = '조회 시각 ' + timestamp.format(new Date());
}

async function refresh() {
  if (!inventoryOnline.configured || !inventoryOnline.hasSession()) return;
  try { showSession(await api('/api/state')); }
  catch (error) {
    const message = get('inventoryApp').hidden ? get('loginStatus') : get('stockSync');
    message.textContent = error.message;
    if (error.status === 401 || error.status === 403) {
      await inventoryOnline.logout();
      clearSession(error.message);
    }
  }
}

function clearSession(message) {
  stopCamera();
  sessionReady = false;
  revision = -1;
  state = { parts: [], movements: [] };
  get('inventoryApp').hidden = true;
  get('loginPanel').hidden = false;
  get('signOut').hidden = true;
  get('operator').textContent = '입장 대기';
  get('loginStatus').textContent = message;
  get('loginForm').reset();
  resetRepairForm();
  updateEntryStatus();
  render();
}

async function updateEntryStatus() {
  try {
    const { needsSetup } = await inventoryOnline.status();
    get('setupFields').hidden = !needsSetup;
    get('entrySetup').required = needsSetup;
    get('entryConfirm').required = needsSetup;
    get('entryPassword').autocomplete = needsSetup ? 'new-password' : 'current-password';
    get('entrySubmit').textContent = needsSetup ? '공용 비밀번호 만들기' : '입장';
  } catch (error) { get('loginStatus').textContent = error.message; }
}

get('loginForm').onsubmit = async event => {
  event.preventDefault();
  const button = get('entrySubmit');
  const name = get('entryName').value.trim();
  const password = get('entryPassword').value;
  const settingUp = !get('setupFields').hidden;
  if (settingUp && get('entryConfirm').value !== password) {
    get('loginStatus').textContent = '비밀번호 확인이 일치하지 않습니다.';
    return;
  }
  button.disabled = true;
  try {
    showSession(await inventoryOnline.enter(name, password, settingUp ? get('entrySetup').value.trim() : undefined));
    get('loginForm').reset();
  } catch (error) {
    get('loginStatus').textContent = error.message;
    if (error.status === 409) updateEntryStatus();
  } finally { button.disabled = false; }
};
get('signOut').onclick = async event => {
  event.preventDefault();
  await inventoryOnline.logout();
  clearSession('창고에서 나왔습니다.');
};
if (!inventoryOnline.hasSession()) updateEntryStatus();
get('backup').onclick = () => {
  const saved = localStorage.getItem(key);
  if (!saved) return;
  const url = URL.createObjectURL(new Blob([saved], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = '이전-브라우저-재고.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
try { get('backup').hidden = !localStorage.getItem(key); } catch {}
refresh();
window.addEventListener('focus', refresh);
setInterval(() => { if (!document.hidden && activeTab === 'stock') refresh(); }, 15000);

const repairFields = {
  equipment: 'repairEquipment', date: 'repairDate', status: 'repairStatus',
  work: 'repairWork', partsCost: 'repairParts', laborCost: 'repairLabor',
  meter: 'repairMeter', unit: 'repairUnit', note: 'repairNote'
};

function renderMaintenance(rows) {
  const query = get('repairSearch').value.trim().toLowerCase();
  const table = get('repairLog');
  table.replaceChildren();
  const ordered = rows.slice().sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt.localeCompare(a.updatedAt));
  for (const job of ordered) {
    if (![job.equipment, job.work, job.status, job.operator?.name, job.note].join(' ').toLowerCase().includes(query)) continue;
    const row = table.insertRow();
    cell(row, job.date);
    cell(row, job.equipment);
    cell(row, job.work + (job.note ? '\n' + job.note : ''), 'repair-note');
    cell(row, job.status);
    cell(row, job.meter === null ? '—' : integer.format(job.meter) + ' ' + (job.unit === 'h' ? '시간' : 'km'));
    cell(row, integer.format(job.partsCost) + ' / ' + integer.format(job.laborCost) + '원');
    cell(row, job.operator?.name || '미기록');
    button(cell(row, ''), '수정', () => {
      editingRepair = { id: job.id, revision: job.revision };
      for (const [key, id] of Object.entries(repairFields)) get(id).value = job[key] ?? '';
      get('saveRepair').textContent = '정비 수정 저장';
      get('resetRepair').hidden = false;
      get('repairEquipment').focus();
    });
  }
  if (!table.rows.length) cell(table.insertRow(), '표시할 정비 이력이 없습니다.').colSpan = 8;
}

function resetRepairForm() {
  editingRepair = undefined;
  get('repairForm').reset();
  get('repairDate').value = shortDate.format(new Date());
  get('saveRepair').textContent = '정비 등록';
  get('resetRepair').hidden = true;
}

get('repairSearch').oninput = () => renderMaintenance(read().maintenance ?? []);
get('reloadRepair').onclick = async () => {
  try { applyState(await api('/api/state')); get('repairFeedback').textContent = '최신 정비 이력을 불러왔습니다.'; }
  catch (error) { get('repairFeedback').textContent = error.message; }
};
get('resetRepair').onclick = resetRepairForm;
get('repairForm').onsubmit = async event => {
  event.preventDefault();
  const save = get('saveRepair');
  if (save.disabled) return;
  const values = Object.fromEntries(Object.entries(repairFields).map(([key, id]) => [key, get(id).value]));
  const action = { type: 'maintenance', ...(editingRepair ?? { id: crypto.randomUUID(), revision: null }),
    ...values, partsCost: Number(values.partsCost), laborCost: Number(values.laborCost),
    meter: values.meter === '' ? null : Number(values.meter) };
  save.disabled = true;
  try {
    if (await change(action, (message, error) => {
      get('repairFeedback').textContent = message;
      get('repairFeedback').classList.toggle('out', Boolean(error));
    })) resetRepairForm();
  } finally { save.disabled = false; }
};
