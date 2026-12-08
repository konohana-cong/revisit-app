/**
 * レッスン・再訪問記録アプリ（Lesson・return visit-app） メインロジック
 * - 記録: localStorage（軽量なテキストのみ） / 写真: IndexedDB
 * - Geolocation + GSI(国土地理院) & Nominatim 逆ジオコーディング
 * - Overpass API による周辺マンション・アパート検索
 * - 次回予定・住所ごとの履歴・地図（Leaflet + 地理院タイル）
 * - バックアップ（写真込みJSON）と復元
 */

const STORAGE_KEY = 'revisit_tracker_records_v1';
const LAST_BACKUP_KEY = 'revisit_tracker_last_backup_at';
const LIST_VIEW_KEY = 'revisit_tracker_list_view';
const BACKUP_REMIND_DAYS = 7;
const UPCOMING_DAYS = 7;
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
const TABS = ['form', 'list', 'map'];

let records = [];
let currentCoords = null; // { lat, lon, source: 'gps' | 'demo' | 'record' | 'address' }
let currentHousingFilter = 'ALL';
let listViewMode = 'timeline'; // 'timeline' | 'grouped'
let showUpcoming = false;
let currentTab = 'form';
let lastSavedRecordId = null;
let dialogResolveCallback = null;
const expandedGroups = new Set();

// 初期化処理
document.addEventListener('DOMContentLoaded', () => {
    loadRecordsFromStorage();
    try {
        listViewMode = localStorage.getItem(LIST_VIEW_KEY) === 'grouped' ? 'grouped' : 'timeline';
    } catch (e) { /* 既定値 */ }

    setCurrentDateTime(false);
    toggleHousingFields();
    setupQuickTagButtons();
    setupFormSubmission();
    setupActionDialog();
    setupLightbox();
    setupSectionSummaries();
    setupNextVisitInput();
    setupLocationHint();
    setupOfflineBanner();
    renderFormPhotos();
    updateCoordsStatus();
    updateListViewToggle();
    openPhotoDB().catch(err => console.warn('Photo DB unavailable:', err));
    refreshAll();
    registerServiceWorker();
});

function refreshAll() {
    updateRecordBadges();
    renderRecordsList();
    if (currentTab === 'map') renderMapMarkers(false);
}

/* ==========================================================================
   1. ユーティリティ & UI通知 (Toast / Action Dialog)
   ========================================================================== */
function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const toast = document.createElement('div');

    const styles = {
        success: 'bg-emerald-800 text-white border-emerald-700',
        error: 'bg-rose-800 text-white border-rose-700',
        warning: 'bg-amber-800 text-white border-amber-700',
        info: 'bg-slate-800 text-white border-slate-700'
    };
    const icons = {
        success: 'fa-circle-check text-emerald-300',
        error: 'fa-circle-exclamation text-rose-300',
        warning: 'fa-triangle-exclamation text-amber-300',
        info: 'fa-circle-info text-brand-300'
    };

    toast.className = `pointer-events-auto flex items-center gap-2.5 px-4 py-3 rounded-xl shadow-lg border text-xs sm:text-sm font-medium transition-all duration-300 transform -translate-y-2 opacity-0 ${styles[type] || styles.info}`;
    toast.innerHTML = `
        <i class="fa-solid ${icons[type] || icons.info} text-base shrink-0"></i>
        <span class="flex-1 leading-snug">${escapeHTML(message)}</span>
    `;

    container.appendChild(toast);
    requestAnimationFrame(() => {
        toast.classList.remove('-translate-y-2', 'opacity-0');
    });

    setTimeout(() => {
        toast.classList.add('-translate-y-2', 'opacity-0');
        setTimeout(() => toast.remove(), 300);
    }, 3200);
}

function setupActionDialog() {
    const dialog = document.getElementById('action-dialog');
    const cancelBtn = document.getElementById('dialog-cancel');
    const okBtn = document.getElementById('dialog-ok');
    if (!dialog || !cancelBtn || !okBtn) return;

    cancelBtn.addEventListener('click', () => {
        dialog.style.display = 'none';
        dialogResolveCallback = null;
    });

    okBtn.addEventListener('click', () => {
        dialog.style.display = 'none';
        const cb = dialogResolveCallback;
        dialogResolveCallback = null;
        if (typeof cb === 'function') cb();
    });
}

// variant: 'danger'（赤） | 'primary'（青）
function openConfirmDialog(title, message, onConfirm, okText = '実行', variant = 'danger') {
    const dialog = document.getElementById('action-dialog');
    if (!dialog) {
        if (typeof onConfirm === 'function') onConfirm();
        return;
    }
    document.getElementById('dialog-title').textContent = title;
    document.getElementById('dialog-message').textContent = message;
    const okBtn = document.getElementById('dialog-ok');
    okBtn.textContent = okText;
    okBtn.className = `px-4 py-2 rounded-xl text-xs font-bold text-white active:scale-95 transition ${variant === 'primary' ? 'bg-brand-600 hover:bg-brand-700' : 'bg-rose-600 hover:bg-rose-700'}`;
    dialogResolveCallback = onConfirm;
    dialog.style.display = 'flex';
}

function escapeHTML(str) {
    if (str === null || str === undefined || str === '') return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

const pad2 = n => String(n).padStart(2, '0');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function toYMD(d) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function todayYMD() {
    return toYMD(new Date());
}
function parseYMD(s) {
    const [y, m, d] = String(s).slice(0, 10).split('-').map(Number);
    return new Date(y, m - 1, d);
}
// a - b を日数で返す（YYYY-MM-DD）
function diffDays(a, b) {
    return Math.round((parseYMD(a) - parseYMD(b)) / 86400000);
}
function addDaysYMD(days) {
    const d = new Date();
    d.setDate(d.getDate() + days);
    return toYMD(d);
}
function formatShortDate(ymd) {
    if (!ymd) return '';
    const d = parseYMD(ymd);
    if (isNaN(d.getTime())) return ymd;
    return `${d.getMonth() + 1}/${d.getDate()}(${WEEKDAYS[d.getDay()]})`;
}
function relativeDayLabel(ymd) {
    const n = diffDays(ymd, todayYMD());
    if (n === 0) return '今日';
    if (n === 1) return '明日';
    if (n === -1) return '昨日';
    return n > 0 ? `${n}日後` : `${-n}日超過`;
}
function formatDisplayDateTime(dtStr) {
    if (!dtStr) return '';
    const d = new Date(dtStr);
    if (isNaN(d.getTime())) return dtStr.replace('T', ' ');
    return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} (${WEEKDAYS[d.getDay()]}) ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function hasCoords(rec) {
    return rec && typeof rec.lat === 'number' && typeof rec.lon === 'number' && isFinite(rec.lat) && isFinite(rec.lon);
}
function notesSnippet(notes, max = 40) {
    const text = (notes || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    return text.length > max ? text.slice(0, max) + '…' : text;
}
// 一覧や予定で使う「場所」の表示名
function placeTitle(rec) {
    if (rec.housingType === 'アパート・マンション' && (rec.buildingName || rec.roomNumber)) {
        return `${rec.buildingName || '建物名未入力'}${rec.roomNumber ? ' ' + rec.roomNumber : ''}`;
    }
    return rec.address || '住所未入力';
}
function mapsUrl(rec, mode = 'search') {
    let target;
    if (hasCoords(rec)) {
        target = `${rec.lat},${rec.lon}`;
    } else {
        target = encodeURIComponent([rec.address, rec.buildingName].filter(Boolean).join(' '));
    }
    return mode === 'dir'
        ? `https://www.google.com/maps/dir/?api=1&destination=${target}`
        : `https://www.google.com/maps/search/?api=1&query=${target}`;
}

/* ==========================================================================
   2. タブ切り替え & 日時自動入力 & オフライン表示
   ========================================================================== */
function switchTab(tabName) {
    if (!TABS.includes(tabName)) return;
    currentTab = tabName;
    TABS.forEach(t => {
        const active = t === tabName;
        document.getElementById(`view-${t}`).classList.toggle('hidden', !active);
        document.getElementById(`tab-btn-${t}`).classList.toggle('tab-active', active);
        document.getElementById(`mobile-nav-${t}`).classList.toggle('nav-active', active);
    });

    if (tabName === 'list') renderRecordsList();
    if (tabName === 'map') showMapView();
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setCurrentDateTime(notify = true) {
    const now = new Date();
    document.getElementById('visit-datetime').value =
        `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}T${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    if (notify) showToast('現在の日時に更新しました', 'info');
}

function setupOfflineBanner() {
    const banner = document.getElementById('offline-banner');
    const update = () => banner.classList.toggle('hidden', navigator.onLine !== false);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    update();
}

function registerServiceWorker() {
    if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
    navigator.serviceWorker.register('./sw.js').catch(err => console.warn('Service worker registration failed:', err));
}

/* ==========================================================================
   3. 位置情報取得 & 逆ジオコーディング (住所候補取得)
   ========================================================================== */
function getCurrentPositionAsync(options = { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }) {
    return new Promise((resolve, reject) => {
        if (!navigator.geolocation) {
            reject(new Error('NOT_SUPPORTED'));
            return;
        }
        navigator.geolocation.getCurrentPosition(resolve, reject, options);
    });
}

function geolocationErrorMessage(error) {
    if (error && error.message === 'NOT_SUPPORTED') return 'お使いのブラウザは位置情報取得に対応していません。';
    if (error && error.code === 1) return '位置情報の利用が許可されていません。ブラウザ（またはiPhoneの設定 > プライバシー > 位置情報サービス）を確認してください。';
    if (error && error.code === 2) return '現在地の位置情報を特定できませんでした。';
    if (error && error.code === 3) return '位置情報の取得がタイムアウトしました。';
    return '位置情報の取得に失敗しました。';
}

async function fetchCurrentLocation(autoTriggeredByHousing = false) {
    if (!navigator.geolocation) {
        showToast('お使いのブラウザは位置情報取得に対応していません', 'error');
        return false;
    }

    const btn = document.getElementById('btn-get-location');
    const icon = document.getElementById('loc-icon');
    const text = document.getElementById('loc-btn-text');

    btn.disabled = true;
    icon.className = 'fa-solid fa-spinner fa-spin';
    text.textContent = '位置情報を取得中...';

    try {
        const position = await getCurrentPositionAsync();
        currentCoords = { lat: position.coords.latitude, lon: position.coords.longitude, source: 'gps' };
        updateCoordsStatus();
        await resolveAddressAndBuildings(currentCoords.lat, currentCoords.lon, autoTriggeredByHousing);
        return true;
    } catch (error) {
        showToast(geolocationErrorMessage(error), 'error');
        return false;
    } finally {
        btn.disabled = false;
        icon.className = 'fa-solid fa-location-crosshairs';
        text.textContent = '現在地から住所を取得';
    }
}

// デモ用位置情報（大阪市西区江戸堀周辺）
async function useDemoLocation() {
    currentCoords = { lat: 34.6889, lon: 135.4955, source: 'demo' };
    updateCoordsStatus();
    showToast('サンプル座標（大阪市西区周辺）で住所と集合住宅を検索します', 'info');
    await resolveAddressAndBuildings(currentCoords.lat, currentCoords.lon, false);
}

function updateCoordsStatus() {
    const el = document.getElementById('coords-status');
    if (!el) return;
    if (!currentCoords) {
        el.className = 'text-[11px] flex items-center gap-1.5 flex-wrap text-slate-400';
        el.innerHTML = '<i class="fa-solid fa-circle-info"></i><span>位置なし（「現在地から住所を取得」を押すと地図に表示できます）</span>';
        return;
    }
    const label = { gps: '現在地', demo: 'デモ位置', record: '記録済みの位置', address: '住所から推定' }[currentCoords.source] || '位置';
    el.className = 'text-[11px] flex items-center gap-1.5 flex-wrap text-emerald-700 font-semibold';
    el.innerHTML = `<i class="fa-solid fa-map-location-dot"></i><span>地図用の位置を記録します（${label}）</span>
        <button type="button" onclick="clearFormCoords()" class="text-slate-400 font-medium underline px-1">外す</button>`;
}

function clearFormCoords() {
    currentCoords = null;
    updateCoordsStatus();
}

function clearAddressInput() {
    document.getElementById('visit-address').value = '';
    updateLocationHint();
}

async function resolveAddressAndBuildings(lat, lon, forceSearchBuildings = false) {
    const candidatesBox = document.getElementById('address-candidates-box');
    const candidatesList = document.getElementById('address-candidates-list');
    const coordsDisplay = document.getElementById('coords-display');

    coordsDisplay.textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    candidatesBox.classList.remove('hidden');
    candidatesList.innerHTML = `<div class="text-xs text-slate-500 py-2 flex items-center gap-2"><i class="fa-solid fa-spinner fa-spin text-brand-600"></i> 住所候補を検索中...</div>`;

    const candidates = new Set();

    // 1. 国土地理院 逆ジオコーディングAPI（町丁目レベル）
    try {
        const gsiRes = await fetch(`https://mreversegeocoder.gsi.go.jp/reverse-geocoder/LonLatToAddress?lat=${lat}&lon=${lon}`);
        if (gsiRes.ok) {
            const gsiData = await gsiRes.json();
            if (gsiData && gsiData.results && gsiData.results.lv01Nm) {
                candidates.add(gsiData.results.lv01Nm);
            }
        }
    } catch (e) {
        console.warn('GSI API error:', e);
    }

    // 2. OpenStreetMap Nominatim API（番地・建物周辺の補足候補）
    try {
        const nomRes = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&accept-language=ja`);
        if (nomRes.ok) {
            const nomData = await nomRes.json();
            if (nomData && nomData.address) {
                const a = nomData.address;
                const pref = a.province || a.state || '';
                const city = a.city || a.town || a.village || '';
                const ward = a.suburb || a.city_district || '';
                const neighbourhood = a.neighbourhood || a.quarter || '';
                const road = a.road || '';
                const houseNumber = a.house_number || '';

                const fullJapaneseAddr = `${pref}${city}${ward}${neighbourhood}${houseNumber}`.trim();
                if (fullJapaneseAddr) candidates.add(fullJapaneseAddr);
                if (road && fullJapaneseAddr !== `${pref}${city}${ward}${road}`) {
                    candidates.add(`${pref}${city}${ward}${road}`.trim());
                }
            }
        }
    } catch (e) {
        console.warn('Nominatim API error:', e);
    }

    candidatesList.innerHTML = '';
    const candidateArray = Array.from(candidates);

    if (candidateArray.length > 0) {
        const addrInput = document.getElementById('visit-address');
        if (!addrInput.value.trim() || !forceSearchBuildings) {
            addrInput.value = candidateArray[0];
        }

        candidateArray.forEach((addr, idx) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `text-left px-3 py-2 rounded-lg text-xs font-medium border transition flex items-center justify-between gap-2 ${
                idx === 0
                ? 'bg-brand-50 border-brand-300 text-brand-900 font-semibold'
                : 'bg-white border-slate-200 text-slate-700 hover:bg-brand-50 hover:border-brand-200'
            }`;
            btn.innerHTML = `
                <span class="truncate">${escapeHTML(addr)}</span>
                <span class="text-[10px] px-1.5 py-0.5 rounded bg-white/80 text-brand-700 border border-brand-100 shrink-0">選択</span>
            `;
            btn.onclick = () => {
                document.getElementById('visit-address').value = addr;
                updateLocationHint();
                showToast('住所を反映しました（番地等を追記できます）', 'success');
            };
            candidatesList.appendChild(btn);
        });
        updateLocationHint();
        if (!forceSearchBuildings) {
            showToast('現在地の住所を取得しました', 'success');
        }
    } else {
        candidatesList.innerHTML = `<p class="text-xs text-rose-600 py-1">住所候補が見つかりませんでした。手動で入力してください。</p>`;
    }

    const housingType = document.querySelector('input[name="housing-type"]:checked').value;
    if (housingType === 'アパート・マンション' || forceSearchBuildings) {
        await searchNearbyBuildings(false);
    }
}

/* ==========================================================================
   4. 住居タイプ切り替え & Overpass API 周辺アパート・マンション検索
   ========================================================================== */
// autoSearch: ユーザーが住居タイプを切り替えた時だけ周辺検索を自動実行（編集・再訪問時はGPSを起動しない）
async function toggleHousingFields(autoSearch = false) {
    const selectedEl = document.querySelector('input[name="housing-type"]:checked');
    const selected = selectedEl ? selectedEl.value : '戸建て';
    const aptFields = document.getElementById('apartment-fields');

    if (selected === 'アパート・マンション') {
        aptFields.classList.add('open');
        if (!autoSearch) return;
        if (currentCoords) {
            if (document.getElementById('building-candidates-list').children.length === 0) {
                await searchNearbyBuildings(false);
            }
        } else {
            await fetchCurrentLocation(true);
        }
    } else {
        aptFields.classList.remove('open');
    }
}

// 2点間の距離（メートル）
function calculateDistanceMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = deg => deg * Math.PI / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

// 一般店舗・公共施設を除外し、集合住宅らしさを判定
function isApartmentOrResidence(tags, name) {
    if (!tags || !name) return false;

    const excludedKeys = ['shop', 'amenity', 'tourism', 'leisure', 'healthcare', 'office', 'craft', 'industrial', 'railway', 'highway', 'public_transport'];
    for (const key of excludedKeys) {
        if (tags[key]) return false;
    }

    const bldg = (tags.building || '').toLowerCase();
    const excludedBuildings = ['commercial', 'retail', 'office', 'school', 'university', 'college', 'kindergarten', 'hospital', 'clinic', 'church', 'shrine', 'temple', 'public', 'civic', 'government', 'warehouse', 'factory', 'industrial', 'hotel', 'train_station', 'parking', 'garage'];
    if (excludedBuildings.includes(bldg)) return false;

    const nonResidentialNameRegex = /(小学校|中学校|高等学校|大学|幼稚園|保育園|こども園|病院|クリニック|薬局|銀行|郵便局|交番|警察|消防|市役所|区役所|図書館|体育館|公園|神社|寺院|教会|ホテル|旅館|スーパー|コンビニ|セブン-イレブン|ローソン|ファミリーマート|ストア|ショップ|カフェ|レストラン|駐車場|パーキング|駅|ビルディング)$/;
    if (nonResidentialNameRegex.test(name)) return false;

    if (['apartments', 'residential', 'dormitory', 'terrace', 'semidetached_house'].includes(bldg)) {
        return true;
    }

    const aptKeywordRegex = /(マンション|アパート|ハイツ|コーポ|メゾン|レジデンス|パレス|ヴィラ|シャトー|グランデ|エステート|プラザ|タワー|ヒルズ|コート|ハウス|荘|館|ハイム|レオパレス|シャーメゾン|セジュール|フォーブル|コンフォート|エクセル|サンライズ|サンハイツ|グリーンハイツ|パークサイド|リバーサイド|ダイアパレス|ライオンズ|サーパス|ワコーレ|プレサンス|エスリード|ローレル|プラウド|パークハウス|シティハウス|ブランズ|クレヴィア|ジオ|プレミスト|メイツ|ファミール|ベルメゾン|コスモ|朝日プラザ|日商岩井|藤和|東急ドエル|三井パーク)/i;
    return aptKeywordRegex.test(name);
}

async function searchNearbyBuildings(silent = false) {
    if (!currentCoords) {
        const ok = await fetchCurrentLocation(true);
        if (!ok || !currentCoords) return;
    }

    const btn = document.getElementById('btn-search-buildings');
    const icon = document.getElementById('bldg-icon');
    const btnText = document.getElementById('bldg-btn-text');
    const container = document.getElementById('building-candidates-container');
    const list = document.getElementById('building-candidates-list');

    btn.disabled = true;
    icon.className = 'fa-solid fa-spinner fa-spin';
    btnText.textContent = 'アパート・マンション検索中...';
    container.classList.remove('hidden');
    list.innerHTML = `<span class="text-xs text-slate-500 flex items-center gap-1.5 py-1"><i class="fa-solid fa-spinner fa-spin text-brand-600"></i> 周辺のアパート・マンションを検索しています...</span>`;

    const { lat, lon } = currentCoords;
    const radius = 320;
    const aptRegex = 'マンション|アパート|ハイツ|コーポ|メゾン|レジデンス|パレス|ヴィラ|シャトー|グランデ|エステート|プラザ|タワー|ヒルズ|コート|ハウス|荘|ハイム|レオパレス|シャーメゾン|ダイアパレス|ライオンズ|サーパス|ワコーレ|プレサンス|エスリード|ローレル|プラウド|パークハウス|ブランズ|クレヴィア|ジオ|プレミスト|メイツ';

    const query = `
        [out:json][timeout:12];
        (
          way["building"~"^(apartments|residential|dormitory)$"]["name"][!"shop"][!"amenity"][!"office"](around:${radius},${lat},${lon});
          node["building"~"^(apartments|residential|dormitory)$"]["name"][!"shop"][!"amenity"][!"office"](around:${radius},${lat},${lon});
          relation["building"~"^(apartments|residential|dormitory)$"]["name"][!"shop"][!"amenity"][!"office"](around:${radius},${lat},${lon});
          way["building"]["name"~"${aptRegex}"][!"shop"][!"amenity"](around:${radius},${lat},${lon});
          node["building"]["name"~"${aptRegex}"][!"shop"][!"amenity"](around:${radius},${lat},${lon});
          node["name"~"${aptRegex}"][!"shop"][!"amenity"][!"office"][!"railway"](around:${radius},${lat},${lon});
        );
        out center tags;
    `;

    try {
        const response = await fetch('https://overpass-api.de/api/interpreter', {
            method: 'POST',
            body: 'data=' + encodeURIComponent(query),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        });
        if (!response.ok) throw new Error('Overpass API response error');

        const data = await response.json();
        const buildingMap = new Map();

        if (data && Array.isArray(data.elements)) {
            data.elements.forEach(el => {
                if (!el.tags || !el.tags.name) return;
                const name = el.tags.name.trim();
                if (!isApartmentOrResidence(el.tags, name)) return;

                const elLat = el.lat ?? el.center?.lat;
                const elLon = el.lon ?? el.center?.lon;
                const dist = (elLat != null && elLon != null) ? calculateDistanceMeters(lat, lon, elLat, elLon) : 9999;
                if (!buildingMap.has(name) || buildingMap.get(name).distance > dist) {
                    buildingMap.set(name, { name, distance: dist });
                }
            });
        }

        const sortedBuildings = Array.from(buildingMap.values()).sort((a, b) => a.distance - b.distance);
        list.innerHTML = '';

        if (sortedBuildings.length > 0) {
            sortedBuildings.forEach(item => {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white text-brand-800 border border-brand-200 hover:bg-brand-600 hover:text-white active:scale-95 transition shadow-sm flex items-center gap-1.5 text-left';
                const distBadge = item.distance < 9999
                    ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-brand-50 text-brand-600 font-normal shrink-0">約${item.distance}m</span>`
                    : '';
                chip.innerHTML = `<i class="fa-solid fa-building text-[10px] text-brand-500 shrink-0"></i><span>${escapeHTML(item.name)}</span>${distBadge}`;
                chip.onclick = () => {
                    document.getElementById('building-name').value = item.name;
                    updateLocationHint();
                    showToast(`建物名「${item.name}」を入力しました`, 'success');
                };
                list.appendChild(chip);
            });
            if (!silent) showToast(`周辺で ${sortedBuildings.length} 件のマンション・アパートが見つかりました`, 'success');
        } else {
            list.innerHTML = `<span class="text-xs text-slate-500 leading-relaxed">半径${radius}m以内に登録されたアパート・マンション名が見つかりませんでした。建物名を手入力してください。</span>`;
            if (!silent) showToast('周辺にアパート・マンション名の登録データが見つかりませんでした', 'info');
        }
    } catch (error) {
        console.error('Building search error:', error);
        list.innerHTML = `<span class="text-xs text-rose-600">周辺建物の検索中に通信エラーが発生しました。再検索または手入力をお試しください。</span>`;
        if (!silent) showToast('周辺建物の検索中に通信エラーが発生しました', 'error');
    } finally {
        btn.disabled = false;
        icon.className = 'fa-solid fa-magnifying-glass-location';
        btnText.textContent = '周辺建物を再検索';
    }
}

/* ==========================================================================
   5. フォーム：折りたたみセクション・次回予定・場所の判定
   ========================================================================== */
function isSectionOpen(name) {
    return document.getElementById(`section-body-${name}`).classList.contains('open');
}

function setSectionOpen(name, open) {
    document.getElementById(`section-body-${name}`).classList.toggle('open', open);
    document.getElementById(`section-chevron-${name}`).classList.toggle('rotate-180', open);
    document.getElementById(`section-toggle-${name}`).setAttribute('aria-expanded', open ? 'true' : 'false');
}

function toggleSection(name) {
    setSectionOpen(name, !isSectionOpen(name));
}

function getPersonSummary() {
    const name = document.getElementById('person-name').value.trim();
    const gender = document.querySelector('input[name="person-gender"]:checked')?.value || 'その他・不明';
    const age = document.querySelector('input[name="person-age"]:checked')?.value || '不明';
    return [name, gender !== 'その他・不明' ? gender : '', age !== '不明' ? age : ''].filter(Boolean).join('・');
}

function updateSectionSummaries() {
    const person = getPersonSummary();
    const personEl = document.getElementById('section-summary-person');
    personEl.textContent = person || '未入力';
    personEl.classList.toggle('text-brand-700', !!person);
    personEl.classList.toggle('font-semibold', !!person);

    const photosEl = document.getElementById('section-summary-photos');
    photosEl.textContent = formPhotos.length ? `${formPhotos.length}枚` : 'なし';
    photosEl.classList.toggle('text-brand-700', formPhotos.length > 0);
    photosEl.classList.toggle('font-semibold', formPhotos.length > 0);
}

function setupSectionSummaries() {
    document.getElementById('person-name').addEventListener('input', updateSectionSummaries);
    document.querySelectorAll('input[name="person-gender"], input[name="person-age"]').forEach(r => {
        r.addEventListener('change', updateSectionSummaries);
    });
    updateSectionSummaries();
}

function setupNextVisitInput() {
    const input = document.getElementById('next-visit-date');
    document.querySelectorAll('.next-chip').forEach(chip => {
        chip.addEventListener('click', () => {
            const days = chip.getAttribute('data-days');
            input.value = days ? addDaysYMD(Number(days)) : '';
            updateNextVisitLabel();
        });
    });
    input.addEventListener('change', updateNextVisitLabel);
    input.addEventListener('input', updateNextVisitLabel);
    updateNextVisitLabel();
}

function updateNextVisitLabel() {
    const val = document.getElementById('next-visit-date').value;
    const label = document.getElementById('next-visit-label');
    if (!val) {
        label.textContent = '予定なし';
        label.className = 'text-xs font-bold text-slate-400';
    } else {
        const rel = relativeDayLabel(val);
        const past = diffDays(val, todayYMD()) < 0;
        label.textContent = `${formatShortDate(val)}・${rel}`;
        label.className = `text-xs font-bold ${past ? 'text-rose-600' : 'text-brand-700'}`;
    }
}

/* ---------- 同じ場所の判定（住所・建物名・部屋番号の表記ゆれを吸収） ---------- */
function normalizeForKey(str) {
    return (str || '').normalize('NFKC').toLowerCase()
        .replace(/\s/g, '')
        .replace(/[‐‑‒–—―−]/g, '-')
        .replace(/(\d+)丁目/g, '$1-')
        .replace(/(\d+)番地?/g, '$1-')
        .replace(/(\d+)号(?!室)/g, '$1')
        .replace(/-+/g, '-')
        .replace(/-$/, '');
}

function normalizeRoom(str) {
    return (str || '').normalize('NFKC').toLowerCase().replace(/\s/g, '').replace(/号室|号|室/g, '');
}

function locationKey(rec) {
    const addr = normalizeForKey(rec.address);
    if (rec.housingType === 'アパート・マンション') {
        const building = normalizeForKey(rec.buildingName);
        const room = normalizeRoom(rec.roomNumber);
        if (building) {
            // 建物名があれば番地の細かな違いは無視（町名＋建物名＋部屋番号で判定）
            const town = addr.replace(/[\d-]+$/, '');
            return `apt|${town}|${building}|${room}`;
        }
        return `apt|${addr}||${room}`;
    }
    return `house|${addr}`;
}

const byDatetimeDesc = (a, b) => (b.datetime || '').localeCompare(a.datetime || '');

// 場所ごとに記録をまとめる（各グループは新しい順）
function buildGroups() {
    const map = new Map();
    for (const r of records) {
        const key = locationKey(r);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(r);
    }
    for (const list of map.values()) list.sort(byDatetimeDesc);
    return map;
}

// 記録ID → { n: 何回目, total: その場所の訪問回数, latest: 最新か }
function computeVisitInfo(groups) {
    const info = new Map();
    for (const list of groups.values()) {
        const total = list.length;
        list.forEach((r, i) => info.set(r.id, { n: total - i, total, latest: i === 0 }));
    }
    return info;
}

function getFormLocationDraft() {
    return {
        address: document.getElementById('visit-address').value,
        housingType: document.querySelector('input[name="housing-type"]:checked')?.value || '戸建て',
        buildingName: document.getElementById('building-name').value,
        roomNumber: document.getElementById('room-number').value
    };
}

let locationHintTimer = null;
function setupLocationHint() {
    ['visit-address', 'building-name', 'room-number'].forEach(id => {
        document.getElementById(id).addEventListener('input', () => {
            clearTimeout(locationHintTimer);
            locationHintTimer = setTimeout(updateLocationHint, 300);
        });
    });
    document.querySelectorAll('input[name="housing-type"]').forEach(r => r.addEventListener('change', updateLocationHint));
}

// 入力中の場所に過去の訪問があれば知らせる
function updateLocationHint() {
    const hint = document.getElementById('location-hint');
    const revisitShown = !document.getElementById('revisit-banner').classList.contains('hidden');
    const draft = getFormLocationDraft();
    if (revisitShown || !draft.address.trim()) {
        hint.classList.add('hidden');
        return;
    }
    const editId = document.getElementById('edit-record-id').value;
    const key = locationKey(draft);
    const past = records.filter(r => r.id !== editId && locationKey(r) === key).sort(byDatetimeDesc);
    if (past.length === 0) {
        hint.classList.add('hidden');
        return;
    }

    const rows = past.slice(0, 3).map(r => `
        <li class="flex gap-2 text-xs">
            <span class="font-bold text-violet-800 shrink-0 w-16">${escapeHTML(formatShortDate(r.datetime))}</span>
            <span class="text-slate-700 min-w-0 truncate">${escapeHTML(notesSnippet(r.notes, 50)) || '<span class="text-slate-400">メモなし</span>'}</span>
        </li>`).join('');

    hint.innerHTML = `
        <p class="text-xs font-bold text-violet-900 flex items-center gap-1.5">
            <i class="fa-solid fa-clock-rotate-left"></i>
            この場所は過去に${past.length}回訪問しています（今回は${past.length + 1}回目）
        </p>
        <ul class="space-y-1">${rows}</ul>
        ${past.length > 3 ? `<p class="text-[11px] text-violet-700">ほか${past.length - 3}件は「一覧」の「住所ごと」で確認できます</p>` : ''}
    `;
    hint.classList.remove('hidden');
}

/* ==========================================================================
   6. フォーム入力補助（定型タグ・名前）
   ========================================================================== */
function setPersonName(val) {
    const input = document.getElementById('person-name');
    if (input) {
        input.value = val;
        updateSectionSummaries();
        showToast(`お名前に「${val}」を入力しました`, 'info');
    }
}

function setupQuickTagButtons() {
    const memoInput = document.getElementById('memoInput');
    if (!memoInput) return;

    document.querySelectorAll('.quick-tag-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            const tag = btn.getAttribute('data-tag');
            if (!tag) return;

            const tagFormatted = `【${tag}】`;
            let currentVal = memoInput.value;

            if (currentVal.includes(tagFormatted)) {
                currentVal = currentVal
                    .replace(tagFormatted, '')
                    .replace(/^[、\s\n]+|[、\s\n]+$/g, '')
                    .replace(/\n{2,}/g, '\n');
                memoInput.value = currentVal;
                showToast(`「${tag}」をメモから解除しました`, 'info');
            } else {
                const separator = currentVal.trim().length > 0 ? '\n' : '';
                memoInput.value = `${currentVal.trimEnd()}${separator}${tagFormatted} `;
                showToast(`「${tag}」をメモに追加しました`, 'success');
            }

            syncQuickTagButtonStates();
            btn.classList.add('ring-2', 'ring-brand-400', 'scale-95');
            setTimeout(() => btn.classList.remove('ring-2', 'ring-brand-400', 'scale-95'), 220);
        });
    });

    memoInput.addEventListener('input', syncQuickTagButtonStates);
}

function syncQuickTagButtonStates() {
    const memoInput = document.getElementById('memoInput');
    if (!memoInput) return;
    const currentVal = memoInput.value;

    document.querySelectorAll('.quick-tag-btn').forEach(btn => {
        const tag = btn.getAttribute('data-tag');
        if (currentVal.includes(`【${tag}】`)) {
            btn.className = 'quick-tag-btn px-3 py-1.5 rounded-lg text-xs font-bold bg-brand-600 text-white active:scale-95 transition border border-brand-600 shadow-sm';
            btn.innerHTML = `<i class="fa-solid fa-check mr-1"></i>${escapeHTML(tag)}`;
        } else {
            btn.className = 'quick-tag-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 text-slate-700 hover:bg-brand-50 hover:text-brand-700 active:scale-95 transition border border-slate-200/80';
            btn.textContent = `+ ${tag}`;
        }
    });
}

/* ==========================================================================
   7. 保存・リセット・再訪問・編集・削除
   ========================================================================== */
function setupFormSubmission() {
    const form = document.getElementById('visit-form');
    if (form) {
        form.addEventListener('submit', (e) => {
            e.preventDefault();
            saveVisitRecord();
        });
    }
}

let isSavingRecord = false;

async function saveVisitRecord() {
    if (isSavingRecord) return;

    const datetimeEl = document.getElementById('visit-datetime');
    const addressEl = document.getElementById('visit-address');
    const housingEl = document.querySelector('input[name="housing-type"]:checked');
    const genderEl = document.querySelector('input[name="person-gender"]:checked');
    const ageEl = document.querySelector('input[name="person-age"]:checked');
    const editId = document.getElementById('edit-record-id').value;

    if (!datetimeEl.value) setCurrentDateTime(false);
    const addressVal = addressEl.value.trim();
    if (!addressVal) {
        showToast('住所を入力するか「現在地から住所を取得」を押してください', 'warning');
        addressEl.focus();
        return;
    }

    const housingType = housingEl ? housingEl.value : '戸建て';
    const isApt = housingType === 'アパート・マンション';

    // 新しく追加された写真を先にIndexedDBへ保存（失敗したら記録も保存せずフォームを保持）
    isSavingRecord = true;
    const submitBtn = document.getElementById('submit-btn');
    submitBtn.disabled = true;
    try {
        const newPhotos = formPhotos.filter(p => p.isNew);
        if (newPhotos.length > 0) {
            await putPhotos(newPhotos.map(p => ({ id: p.id, blob: p.blob, thumb: p.thumb, createdAt: p.createdAt })));
            requestPersistentStorage();
        }
    } catch (err) {
        console.error('Photo save error:', err);
        showToast('写真の保存に失敗しました。空き容量を確認して再度お試しください', 'error');
        isSavingRecord = false;
        submitBtn.disabled = false;
        return;
    }
    const photosToDelete = [...removedPhotoIds];
    const existing = editId ? records.find(r => r.id === editId) : null;
    const nowIso = new Date().toISOString();

    const recordData = {
        id: editId || ('rec_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)),
        datetime: datetimeEl.value,
        address: addressVal,
        housingType: housingType,
        buildingName: isApt ? document.getElementById('building-name').value.trim() : '',
        roomNumber: isApt ? document.getElementById('room-number').value.trim() : '',
        personName: document.getElementById('person-name').value.trim(),
        gender: genderEl ? genderEl.value : 'その他・不明',
        ageGroup: ageEl ? ageEl.value : '不明',
        notes: document.getElementById('memoInput').value.trim(),
        nextVisitDate: document.getElementById('next-visit-date').value || '',
        photoIds: formPhotos.map(p => p.id),
        createdAt: existing?.createdAt || nowIso,
        updatedAt: nowIso
    };
    if (currentCoords) {
        recordData.lat = Number(currentCoords.lat.toFixed(6));
        recordData.lon = Number(currentCoords.lon.toFixed(6));
        recordData.geoSource = currentCoords.geoSource || currentCoords.source;
    }

    if (existing) {
        records[records.indexOf(existing)] = recordData;
    } else {
        records.unshift(recordData);
    }
    lastSavedRecordId = recordData.id;
    saveRecordsToStorage();

    if (photosToDelete.length > 0) {
        photosToDelete.forEach(evictThumbCache);
        deletePhotos(photosToDelete).catch(err => console.warn('Photo delete error:', err));
    }
    isSavingRecord = false;
    submitBtn.disabled = false;

    resetForm(false);
    refreshAll();
    switchTab('list');

    showToast(recordData.nextVisitDate
        ? `記録を保存しました（次回 ${formatShortDate(recordData.nextVisitDate)}）`
        : '記録を保存しました！', 'success');
}

function resetForm(notify = false) {
    const form = document.getElementById('visit-form');
    if (form) form.reset();

    document.getElementById('edit-record-id').value = '';
    document.getElementById('edit-badge').classList.add('hidden');
    document.getElementById('submit-btn-text').textContent = 'この内容で記録を保存';
    document.getElementById('revisit-banner').classList.add('hidden');
    document.getElementById('memoInput').placeholder = '話した内容、次回の訪問予定、反応などを自由に記録してください...';

    // 前の場所の位置・候補は持ち越さない
    currentCoords = null;
    document.getElementById('address-candidates-box').classList.add('hidden');
    document.getElementById('building-candidates-container').classList.add('hidden');
    document.getElementById('building-candidates-list').innerHTML = '';
    document.getElementById('bldg-btn-text').textContent = '周辺建物を検索';

    setCurrentDateTime(false);
    toggleHousingFields();
    syncQuickTagButtonStates();
    clearFormPhotos();
    updateNextVisitLabel();
    updateCoordsStatus();
    setSectionOpen('person', false);
    setSectionOpen('photos', false);
    updateSectionSummaries();
    updateLocationHint();

    if (notify) showToast('入力内容をリセットしました', 'info');
}

function confirmResetForm() {
    openConfirmDialog(
        'フォームのリセット',
        '現在入力中の内容をすべて消去して初期状態に戻しますか？',
        () => resetForm(true),
        'リセットする'
    );
}

// 記録の場所・相手情報をフォームに入れる（再訪問・編集の共通処理）
function fillFormWithPlaceAndPerson(target) {
    document.getElementById('visit-address').value = target.address || '';
    document.querySelectorAll('input[name="housing-type"]').forEach(r => {
        r.checked = (r.value === target.housingType);
    });
    toggleHousingFields();
    if (target.housingType === 'アパート・マンション') {
        document.getElementById('building-name').value = target.buildingName || '';
        document.getElementById('room-number').value = target.roomNumber || '';
    }
    document.getElementById('person-name').value = target.personName || '';
    document.querySelectorAll('input[name="person-gender"]').forEach(r => {
        r.checked = (r.value === (target.gender || 'その他・不明'));
    });
    document.querySelectorAll('input[name="person-age"]').forEach(r => {
        r.checked = (r.value === (target.ageGroup || '不明'));
    });
    if (hasCoords(target)) {
        currentCoords = { lat: target.lat, lon: target.lon, source: 'record', geoSource: target.geoSource || 'gps' };
    }
    updateCoordsStatus();
    updateSectionSummaries();
    setSectionOpen('person', !!getPersonSummary());
}

// 「再訪問する」：住所・住居・相手情報を引き継いで現在時刻で新規入力
function startRevisit(recordId) {
    const target = records.find(r => r.id === recordId);
    if (!target) return;
    if (typeof closeMapPopup === 'function') closeMapPopup();

    resetForm(false);
    fillFormWithPlaceAndPerson(target);

    const key = locationKey(target);
    const visits = records.filter(r => locationKey(r) === key).sort(byDatetimeDesc);
    const last = visits[0] || target;
    if (last.notes) {
        document.getElementById('memoInput').placeholder = `【前回の記録】${last.notes}`;
    }
    const lastSnippet = notesSnippet(last.notes, 30);
    document.getElementById('revisit-summary').textContent =
        `この場所への${visits.length + 1}回目の訪問です（前回 ${formatShortDate(last.datetime)}${lastSnippet ? '：' + lastSnippet : ''}）`;
    document.getElementById('revisit-banner').classList.remove('hidden');
    updateLocationHint();

    switchTab('form');
    showToast('前回の情報を引き継ぎました。今回の内容を入力してください', 'info');
}

// 既存記録の編集
function editRecord(recordId) {
    const target = records.find(r => r.id === recordId);
    if (!target) return;

    resetForm(false);
    document.getElementById('edit-record-id').value = target.id;
    document.getElementById('edit-badge').classList.remove('hidden');
    document.getElementById('submit-btn-text').textContent = '変更内容を保存する';

    document.getElementById('visit-datetime').value = target.datetime;
    fillFormWithPlaceAndPerson(target);
    document.getElementById('memoInput').value = target.notes || '';
    syncQuickTagButtonStates();
    document.getElementById('next-visit-date').value = target.nextVisitDate || '';
    updateNextVisitLabel();

    formPhotos = (target.photoIds || []).map(id => ({ id, isNew: false }));
    removedPhotoIds = [];
    renderFormPhotos();
    setSectionOpen('photos', formPhotos.length > 0);
    updateLocationHint();

    switchTab('form');
    showToast('編集モードで開きました', 'info');
}

function deleteRecord(recordId) {
    openConfirmDialog(
        '記録の削除',
        'この訪問記録を削除してもよろしいですか？削除後は元に戻せません。',
        () => {
            const target = records.find(r => r.id === recordId);
            const photoIds = (target && target.photoIds) || [];
            records = records.filter(r => r.id !== recordId);
            if (photoIds.length > 0) {
                photoIds.forEach(evictThumbCache);
                deletePhotos(photoIds).catch(err => console.warn('Photo delete error:', err));
            }
            saveRecordsToStorage();
            refreshAll();
            showToast('記録を削除しました', 'success');
        },
        '削除する'
    );
}

// 予定を対応不要にする（その場所の最新記録の次回予定を消す）
function dismissDue(recordId) {
    const target = records.find(r => r.id === recordId);
    if (!target) return;
    openConfirmDialog(
        '予定の解除',
        `${placeTitle(target)} の次回予定（${formatShortDate(target.nextVisitDate)}）を解除しますか？`,
        () => {
            target.nextVisitDate = '';
            target.updatedAt = new Date().toISOString();
            saveRecordsToStorage();
            refreshAll();
            showToast('予定を解除しました', 'success');
        },
        '解除する',
        'primary'
    );
}

/* ==========================================================================
   8. LocalStorage 管理
   ========================================================================== */
function loadRecordsFromStorage() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) records = parsed;
        }
    } catch (e) {
        records = records || [];
    }
}

function saveRecordsToStorage() {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
        return true;
    } catch (e) {
        console.error('Failed to save records:', e);
        showToast('データの保存に失敗しました（ストレージ容量不足の可能性があります）', 'error');
        return false;
    }
}

/* ==========================================================================
   9. 一覧：予定パネル・時系列／住所ごと表示・検索・フィルタ
   ========================================================================== */
function updateRecordBadges() {
    const count = records.length;
    document.getElementById('record-count-badge').textContent = count;
    document.getElementById('mobile-badge-count').textContent = count;

    const due = computeDue(buildGroups());
    const urgent = due.overdue.length + due.today.length;
    ['due-badge', 'mobile-due-badge'].forEach(id => {
        const el = document.getElementById(id);
        el.textContent = urgent;
        el.classList.toggle('hidden', urgent === 0);
    });
}

// 各場所の最新記録の「次回予定」から、期限切れ・今日・今後の予定を抽出
function computeDue(groups) {
    const today = todayYMD();
    const res = { overdue: [], today: [], upcoming: [] };
    for (const list of groups.values()) {
        const latest = list[0];
        if (!latest.nextVisitDate) continue;
        const days = diffDays(latest.nextVisitDate, today);
        const item = { latest, list, days };
        if (days < 0) res.overdue.push(item);
        else if (days === 0) res.today.push(item);
        else if (days <= UPCOMING_DAYS) res.upcoming.push(item);
    }
    res.overdue.sort((a, b) => a.days - b.days);
    res.upcoming.sort((a, b) => a.days - b.days);
    return res;
}

// 'overdue' | 'today' | 'upcoming'（7日より先も含む） | 'none'
function dueStatusOf(latest) {
    if (!latest.nextVisitDate) return 'none';
    const d = diffDays(latest.nextVisitDate, todayYMD());
    return d < 0 ? 'overdue' : d === 0 ? 'today' : 'upcoming';
}

const DUE_STYLES = {
    overdue: { bar: 'bg-rose-500', chip: 'bg-rose-50 text-rose-700 border-rose-200', label: '期限切れ' },
    today: { bar: 'bg-amber-500', chip: 'bg-amber-50 text-amber-800 border-amber-200', label: '今日' },
    upcoming: { bar: 'bg-sky-500', chip: 'bg-sky-50 text-sky-700 border-sky-200', label: '予定' },
    none: { bar: 'bg-slate-300', chip: 'bg-slate-100 text-slate-500 border-slate-200', label: '' }
};

function toggleUpcoming() {
    showUpcoming = !showUpcoming;
    renderRecordsList();
}

function renderDuePanel(groups) {
    const panel = document.getElementById('due-panel');
    const due = computeDue(groups);
    const urgent = [...due.overdue, ...due.today];

    if (urgent.length === 0 && due.upcoming.length === 0) {
        panel.classList.add('hidden');
        return;
    }
    panel.classList.remove('hidden');

    const chip = (n, cls, text) => n > 0 ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold border ${cls}">${text} ${n}</span>` : '';
    document.getElementById('due-summary').innerHTML =
        chip(due.overdue.length, DUE_STYLES.overdue.chip, '期限切れ') +
        chip(due.today.length, DUE_STYLES.today.chip, '今日') +
        chip(due.upcoming.length, DUE_STYLES.upcoming.chip, `${UPCOMING_DAYS}日以内`);

    const items = showUpcoming ? [...urgent, ...due.upcoming] : urgent;
    const listEl = document.getElementById('due-list');
    listEl.innerHTML = items.length
        ? items.map(dueItemHTML).join('')
        : `<p class="px-4 py-3 text-xs text-slate-500">今日・期限切れの予定はありません。</p>`;

    const toggle = document.getElementById('due-upcoming-toggle');
    toggle.classList.toggle('hidden', due.upcoming.length === 0);
    toggle.innerHTML = showUpcoming
        ? '<i class="fa-solid fa-chevron-up mr-1"></i>今後の予定を隠す'
        : `<i class="fa-solid fa-chevron-down mr-1"></i>今後${UPCOMING_DAYS}日の予定 ${due.upcoming.length}件を表示`;
}

function dueItemHTML(item) {
    const { latest, list } = item;
    const status = dueStatusOf(latest);
    const st = DUE_STYLES[status];
    const coordsRec = list.find(hasCoords) || latest;
    const isApt = latest.housingType === 'アパート・マンション' && (latest.buildingName || latest.roomNumber);
    const lastSnippet = notesSnippet(latest.notes, 36);

    return `
    <div class="px-4 py-3 flex gap-3">
        <div class="w-1 rounded-full ${st.bar} shrink-0"></div>
        <div class="flex-1 min-w-0 space-y-1">
            <div class="flex items-center gap-2 flex-wrap">
                <span class="px-1.5 py-0.5 rounded-md text-[11px] font-bold border ${st.chip}">${escapeHTML(formatShortDate(latest.nextVisitDate))}・${escapeHTML(relativeDayLabel(latest.nextVisitDate))}</span>
                <span class="text-[11px] font-semibold text-slate-400">訪問${list.length}回</span>
            </div>
            <p class="text-sm font-bold text-slate-800 truncate">${escapeHTML(placeTitle(latest))}</p>
            ${isApt ? `<p class="text-[11px] text-slate-500 truncate">${escapeHTML(latest.address)}</p>` : ''}
            <p class="text-xs text-slate-500 truncate">
                ${latest.personName ? `<span class="font-semibold text-slate-600">${escapeHTML(latest.personName)}</span>・` : ''}前回 ${escapeHTML(formatShortDate(latest.datetime))}${lastSnippet ? '：' + escapeHTML(lastSnippet) : ''}
            </p>
            <div class="flex items-center gap-1.5 pt-1">
                <button type="button" onclick="startRevisit('${latest.id}')" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-brand-600 text-white hover:bg-brand-700 active:scale-95 transition">
                    <i class="fa-solid fa-rotate-right"></i>再訪問する
                </button>
                <a href="${mapsUrl(coordsRec, 'dir')}" target="_blank" rel="noopener" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-100 text-slate-700 hover:bg-slate-200 active:scale-95 transition">
                    <i class="fa-solid fa-route"></i>経路
                </a>
                <button type="button" onclick="dismissDue('${latest.id}')" class="ml-auto inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold text-slate-500 hover:bg-slate-100 active:scale-95 transition" title="この予定を解除">
                    <i class="fa-solid fa-check"></i>解除
                </button>
            </div>
        </div>
    </div>`;
}

function renderBackupReminder() {
    const el = document.getElementById('backup-reminder');
    if (records.length === 0) {
        el.classList.add('hidden');
        return;
    }
    const last = getLastBackupAt();
    const latestChange = records.reduce((max, r) => Math.max(max, Date.parse(r.updatedAt || r.createdAt || 0) || 0), 0);
    if (last) {
        const lastMs = Date.parse(last);
        const days = Math.floor((Date.now() - lastMs) / 86400000);
        if (days < BACKUP_REMIND_DAYS || latestChange <= lastMs) {
            el.classList.add('hidden');
            return;
        }
        document.getElementById('backup-reminder-text').textContent = `前回のバックアップから${days}日経過しています。`;
    } else {
        document.getElementById('backup-reminder-text').textContent = '記録と写真はこの端末にしかありません。';
    }
    el.classList.remove('hidden');
}

function setListViewMode(mode) {
    listViewMode = mode === 'grouped' ? 'grouped' : 'timeline';
    try { localStorage.setItem(LIST_VIEW_KEY, listViewMode); } catch (e) { /* 無視 */ }
    updateListViewToggle();
    renderRecordsList();
}

function updateListViewToggle() {
    ['timeline', 'grouped'].forEach(m => {
        const btn = document.getElementById(`view-mode-${m}`);
        btn.classList.toggle('view-mode-active', listViewMode === m);
    });
}

function setHousingFilter(filterValue) {
    currentHousingFilter = filterValue;
    document.querySelectorAll('.filter-chip').forEach(btn => {
        btn.className = 'filter-chip px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 text-slate-600 hover:bg-slate-200 transition whitespace-nowrap';
    });
    const activeBtn = document.getElementById(`filter-${filterValue}`);
    if (activeBtn) {
        activeBtn.className = 'filter-chip px-3 py-1.5 rounded-lg text-xs font-bold bg-brand-600 text-white transition whitespace-nowrap';
    }
    renderRecordsList();
}

function clearSearch() {
    document.getElementById('search-input').value = '';
    renderRecordsList();
}

function toggleGroupHistory(groupId) {
    if (expandedGroups.has(groupId)) expandedGroups.delete(groupId);
    else expandedGroups.add(groupId);
    renderRecordsList();
}

function recordMatches(rec, keyword) {
    if (currentHousingFilter !== 'ALL' && rec.housingType !== currentHousingFilter) return false;
    if (!keyword) return true;
    const targetText = [rec.address, rec.buildingName, rec.roomNumber, rec.personName, rec.notes, rec.ageGroup, rec.gender]
        .join(' ').normalize('NFKC').toLowerCase();
    return targetText.includes(keyword);
}

function renderRecordsList() {
    const container = document.getElementById('records-container');
    const emptyState = document.getElementById('empty-state');
    const keyword = document.getElementById('search-input').value.trim().normalize('NFKC').toLowerCase();
    document.getElementById('clear-search-btn').classList.toggle('hidden', keyword.length === 0);

    const groups = buildGroups();
    const visitInfo = computeVisitInfo(groups);
    renderDuePanel(groups);
    renderBackupReminder();

    let html = '';
    let shownCount = 0;

    if (listViewMode === 'grouped') {
        const groupLists = [...groups.values()]
            .filter(list => list.some(r => recordMatches(r, keyword)))
            .sort((a, b) => byDatetimeDesc(a[0], b[0]));
        shownCount = groupLists.length;
        const recCount = groupLists.reduce((n, l) => n + l.length, 0);
        document.getElementById('filtered-count-label').textContent = `${groupLists.length}か所・${recCount}件`;
        html = groupLists.map(list => renderRecordCard(list[0], visitInfo, list)).join('');
    } else {
        const filtered = [...records].sort(byDatetimeDesc).filter(r => recordMatches(r, keyword));
        shownCount = filtered.length;
        document.getElementById('filtered-count-label').textContent = `${filtered.length}件表示`;
        html = filtered.map(r => renderRecordCard(r, visitInfo, null)).join('');
    }

    if (shownCount === 0) {
        container.innerHTML = '';
        const hasRecords = records.length > 0;
        document.getElementById('empty-title').textContent = hasRecords ? '該当する記録がありません' : '記録がまだありません';
        document.getElementById('empty-desc').textContent = hasRecords
            ? '検索キーワードや絞り込み条件を変えてお試しください。'
            : '「記録」タブから訪問日時や住所、対応内容を入力して保存すると、ここに履歴が蓄積されます。';
        emptyState.classList.remove('hidden');
        return;
    }

    emptyState.classList.add('hidden');
    container.innerHTML = html;
    hydrateThumbs(container);

    if (lastSavedRecordId) {
        setTimeout(() => { lastSavedRecordId = null; }, 2200);
    }
}

// groupList を渡すと「住所ごと」表示（過去の訪問をカード内にまとめる）
function renderRecordCard(rec, visitInfo, groupList) {
    const isHighlighted = rec.id === lastSavedRecordId;
    const isApt = rec.housingType === 'アパート・マンション';
    const info = visitInfo.get(rec.id) || { n: 1, total: 1, latest: true };

    const housingBadge = isApt
        ? `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200/70"><i class="fa-solid fa-building-user"></i> 集合住宅</span>`
        : `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200/70"><i class="fa-solid fa-house"></i> 戸建て</span>`;

    const visitBadge = groupList
        ? `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-violet-50 text-violet-700 border border-violet-200/70"><i class="fa-solid fa-clock-rotate-left"></i> 訪問${groupList.length}回</span>`
        : info.total > 1
            ? `<span class="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold bg-violet-50 text-violet-700 border border-violet-200/70">${info.n}回目</span>`
            : '';

    const photoIds = Array.isArray(rec.photoIds) ? rec.photoIds : [];
    const photoBadge = photoIds.length > 0
        ? `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-50 text-amber-700 border border-amber-200/70"><i class="fa-solid fa-camera"></i> ${photoIds.length}</span>`
        : '';
    const photoStrip = photoIds.length > 0
        ? `<div class="flex gap-2 overflow-x-auto no-scrollbar -mx-1 px-1">
            ${photoIds.map((pid, i) => `
            <button type="button" onclick="openRecordPhotos('${rec.id}', ${i})" class="relative shrink-0 w-20 h-20 rounded-xl overflow-hidden bg-slate-100 border border-slate-200 active:scale-95 transition" aria-label="写真${i + 1}を拡大">
                <img data-photo-thumb="${escapeHTML(pid)}" alt="" class="w-full h-full object-cover">
            </button>`).join('')}
           </div>`
        : '';

    // 次回予定（その場所の最新記録のものだけが有効）
    let nextVisitLine = '';
    if (rec.nextVisitDate) {
        if (info.latest) {
            const st = DUE_STYLES[dueStatusOf(rec)];
            nextVisitLine = `<div class="flex items-center gap-2 text-xs">
                <span class="inline-flex items-center gap-1 px-2 py-1 rounded-lg font-bold border ${st.chip}"><i class="fa-regular fa-calendar-check"></i>次回 ${escapeHTML(formatShortDate(rec.nextVisitDate))}・${escapeHTML(relativeDayLabel(rec.nextVisitDate))}</span>
            </div>`;
        } else {
            nextVisitLine = `<p class="text-[11px] text-slate-400"><i class="fa-regular fa-calendar-check mr-1"></i>次回予定 ${escapeHTML(formatShortDate(rec.nextVisitDate))}（再訪問済み）</p>`;
        }
    }

    const aptDetail = isApt && (rec.buildingName || rec.roomNumber)
        ? `<p class="text-sm font-bold text-slate-800 mt-0.5 flex items-center gap-1.5">
             <i class="fa-regular fa-building text-indigo-500 text-xs"></i>
             <span>${escapeHTML(rec.buildingName || '建物名未入力')} ${rec.roomNumber ? `<span class="text-indigo-700 bg-indigo-50 px-1.5 py-0.5 rounded">${escapeHTML(rec.roomNumber)}</span>` : ''}</span>
           </p>`
        : '';

    const genderBadge = rec.gender === '男性'
        ? `<span class="text-sky-700 bg-sky-50 border border-sky-200/70 px-2 py-0.5 rounded-md text-[11px] font-semibold"><i class="fa-solid fa-mars mr-0.5"></i>男性</span>`
        : rec.gender === '女性'
        ? `<span class="text-rose-700 bg-rose-50 border border-rose-200/70 px-2 py-0.5 rounded-md text-[11px] font-semibold"><i class="fa-solid fa-venus mr-0.5"></i>女性</span>`
        : `<span class="text-slate-600 bg-slate-100 px-2 py-0.5 rounded-md text-[11px] font-medium">性別不明</span>`;

    const ageBadge = rec.ageGroup && rec.ageGroup !== '不明'
        ? `<span class="text-slate-700 bg-slate-100 border border-slate-200/80 px-2 py-0.5 rounded-md text-[11px] font-semibold">${escapeHTML(rec.ageGroup)}</span>`
        : '';

    // 住所ごと表示：過去の訪問
    let historyBlock = '';
    if (groupList && groupList.length > 1) {
        const expanded = expandedGroups.has(rec.id);
        const rows = expanded ? groupList.slice(1).map(historyRowHTML).join('') : '';
        historyBlock = `
        <div class="rounded-xl border border-violet-200/70 overflow-hidden">
            <button type="button" onclick="toggleGroupHistory('${rec.id}')" class="w-full flex items-center justify-between px-3 py-2 text-xs font-bold text-violet-800 bg-violet-50/70 hover:bg-violet-50">
                <span><i class="fa-solid fa-clock-rotate-left mr-1.5"></i>過去の訪問 ${groupList.length - 1}件</span>
                <i class="fa-solid fa-chevron-down transition-transform ${expanded ? 'rotate-180' : ''}"></i>
            </button>
            ${expanded ? `<ol class="divide-y divide-slate-100 bg-white">${rows}</ol>` : ''}
        </div>`;
    }

    return `
    <article class="bg-white rounded-2xl p-4 sm:p-5 shadow-sm border border-slate-200/80 hover:border-brand-300 transition space-y-3 ${isHighlighted ? 'card-highlight' : ''}">
        <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-1.5 text-xs font-bold text-slate-500">
                <i class="fa-regular fa-clock text-brand-600"></i>
                <time>${escapeHTML(formatDisplayDateTime(rec.datetime))}</time>
            </div>
            <div class="flex items-center gap-1.5 flex-wrap">
                ${visitBadge}
                ${photoBadge}
                ${housingBadge}
            </div>
        </div>

        <div class="space-y-0.5">
            <p class="text-xs sm:text-sm font-semibold text-slate-600 flex items-start gap-1.5">
                <i class="fa-solid fa-location-dot text-rose-500 mt-1 shrink-0"></i>
                <span>${escapeHTML(rec.address)}</span>
            </p>
            ${aptDetail}
        </div>

        <div class="flex items-center flex-wrap gap-2 pt-1 border-t border-slate-100">
            <div class="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                <i class="fa-solid fa-user-circle text-slate-400"></i>
                <span>${escapeHTML(rec.personName || 'お名前未入力')}</span>
            </div>
            ${genderBadge}
            ${ageBadge}
        </div>

        ${rec.notes ? `<div class="bg-slate-50 rounded-xl p-3 text-xs sm:text-sm text-slate-700 whitespace-pre-wrap leading-relaxed border border-slate-200/60">${escapeHTML(rec.notes)}</div>` : ''}

        ${nextVisitLine}
        ${photoStrip}
        ${historyBlock}

        <div class="flex items-center justify-between gap-2 pt-2 border-t border-slate-100">
            <button type="button" onclick="startRevisit('${rec.id}')"
                class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-brand-50 text-brand-700 hover:bg-brand-600 hover:text-white active:scale-95 transition">
                <i class="fa-solid fa-rotate-right"></i>
                <span>再訪問する</span>
            </button>

            <div class="flex items-center gap-1.5">
                <a href="${mapsUrl(rec)}" target="_blank" rel="noopener"
                    class="px-3 py-2 rounded-xl text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 active:scale-95 transition" title="地図アプリで開く">
                    <i class="fa-solid fa-map-location-dot ${hasCoords(rec) ? 'text-emerald-600' : ''}"></i>
                </a>
                <button type="button" onclick="editRecord('${rec.id}')"
                    class="px-3 py-2 rounded-xl text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 active:scale-95 transition" title="編集">
                    <i class="fa-solid fa-pen"></i>
                    <span class="hidden sm:inline ml-1">編集</span>
                </button>
                <button type="button" onclick="deleteRecord('${rec.id}')"
                    class="px-3 py-2 rounded-xl text-xs font-semibold text-rose-600 bg-rose-50 hover:bg-rose-100 active:scale-95 transition" title="削除">
                    <i class="fa-solid fa-trash-can"></i>
                </button>
            </div>
        </div>
    </article>`;
}

function historyRowHTML(r) {
    const photoCount = (r.photoIds || []).length;
    const d = new Date(r.datetime);
    const time = isNaN(d.getTime()) ? '' : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    return `
    <li class="px-3 py-2.5 flex gap-2.5 items-start">
        <span class="text-[11px] font-bold text-slate-600 w-16 shrink-0 leading-tight">${escapeHTML(formatShortDate(r.datetime))}<br><span class="font-medium text-slate-400">${time}</span></span>
        <div class="flex-1 min-w-0 text-xs text-slate-700 whitespace-pre-wrap line-clamp-3 leading-relaxed">${r.notes ? escapeHTML(r.notes) : '<span class="text-slate-400">メモなし</span>'}</div>
        ${photoCount ? `<button type="button" onclick="openRecordPhotos('${r.id}', 0)" class="shrink-0 px-2 py-1 rounded-lg text-[11px] font-bold bg-amber-50 text-amber-700 border border-amber-200/70"><i class="fa-solid fa-camera mr-0.5"></i>${photoCount}</button>` : ''}
        <button type="button" onclick="editRecord('${r.id}')" class="shrink-0 px-2 py-1 rounded-lg text-slate-400 hover:bg-slate-100" title="編集"><i class="fa-solid fa-pen text-[11px]"></i></button>
    </li>`;
}

/* ==========================================================================
   10. CSV エクスポート（Excel文字化け防止 BOM付きUTF-8）
   ========================================================================== */
function exportToCSV() {
    if (records.length === 0) {
        showToast('出力できる記録データがありません', 'warning');
        return;
    }

    const headers = ['訪問日時', '住所', '住居タイプ', '建物名', '部屋番号', '名前', '性別', '年代', '訪問内容・メモ', '次回予定日', '写真枚数', '緯度', '経度'];
    const escapeCSV = (val) => {
        if (val === null || val === undefined) return '""';
        return `"${String(val).replace(/"/g, '""')}"`;
    };

    const rows = [...records].sort(byDatetimeDesc).map(r => [
        r.datetime ? r.datetime.replace('T', ' ') : '',
        r.address, r.housingType, r.buildingName, r.roomNumber, r.personName, r.gender, r.ageGroup, r.notes,
        r.nextVisitDate || '',
        (r.photoIds || []).length,
        hasCoords(r) ? r.lat : '',
        hasCoords(r) ? r.lon : ''
    ].map(escapeCSV).join(','));

    const csvContent = '﻿' + [headers.join(','), ...rows].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    downloadBlob(blob, `再訪問記録_${toYMD(new Date()).replace(/-/g, '')}.csv`);
    showToast(`${records.length}件の記録をCSV出力しました`, 'success');
}

function downloadBlob(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ==========================================================================
   11. 写真（カメラ撮影 → 自動圧縮 → IndexedDB保存 / サムネイル / 全画面ビューア）
   - 写真本体はlocalStorageに入らないためIndexedDBに保存し、記録にはphotoIdsだけを持たせる
   ========================================================================== */
const PHOTO_DB_NAME = 'revisit_tracker_photos_v1';
const PHOTO_STORE = 'photos';
const MAX_PHOTOS_PER_RECORD = 10;
const PHOTO_MAX_EDGE = 1600;
const PHOTO_QUALITY = 0.8;
const THUMB_MAX_EDGE = 360;
const THUMB_QUALITY = 0.7;

let photoDBPromise = null;
let formPhotos = [];        // フォーム上の写真 { id, isNew, blob?, thumb?, thumbUrl?, createdAt? }
let removedPhotoIds = [];   // 編集中に外した既存写真（保存時に削除）
let persistRequested = false;
const thumbUrlCache = new Map();
const lightboxState = { items: [], index: 0, url: null, blob: null, token: 0 };

function openPhotoDB() {
    if (photoDBPromise) return photoDBPromise;
    photoDBPromise = new Promise((resolve, reject) => {
        if (!('indexedDB' in window)) {
            reject(new Error('IDB_NOT_SUPPORTED'));
            return;
        }
        const req = indexedDB.open(PHOTO_DB_NAME, 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(PHOTO_STORE)) {
                db.createObjectStore(PHOTO_STORE, { keyPath: 'id' });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
    photoDBPromise.catch(() => { photoDBPromise = null; });
    return photoDBPromise;
}

async function photoTx(mode, fn) {
    const db = await openPhotoDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(PHOTO_STORE, mode);
        const req = fn(tx.objectStore(PHOTO_STORE));
        let result;
        if (req) req.onsuccess = () => { result = req.result; };
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });
}

const putPhotos = (items) => photoTx('readwrite', store => { items.forEach(item => store.put(item)); });
const getPhoto = (id) => photoTx('readonly', store => store.get(id));
const deletePhotos = (ids) => photoTx('readwrite', store => { ids.forEach(id => store.delete(id)); });

function requestPersistentStorage() {
    // ブラウザによる自動削除を防ぐため、永続ストレージを要求（対応ブラウザのみ）
    if (persistRequested) return;
    persistRequested = true;
    try {
        if (navigator.storage && navigator.storage.persist) {
            navigator.storage.persist().catch(() => {});
        }
    } catch (e) { /* 非対応 */ }
}

function newPhotoId() {
    return 'ph_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
}

function loadImageFromFile(file) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('IMAGE_LOAD_FAILED')); };
        img.src = url;
    });
}

// 画像を指定サイズ以内に縮小してJPEG化（スマホの向き情報はブラウザが自動反映）
function drawImageToBlob(img, maxEdge, quality) {
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    const scale = Math.min(1, maxEdge / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.drawImage(img, 0, 0, cw, ch);
    return new Promise((resolve, reject) => {
        canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('ENCODE_FAILED')), 'image/jpeg', quality);
    });
}

function setPhotoBusy(busy) {
    document.getElementById('photo-processing').classList.toggle('hidden', !busy);
    const buttons = document.getElementById('photo-add-buttons');
    buttons.classList.toggle('opacity-50', busy);
    buttons.classList.toggle('pointer-events-none', busy);
}

async function handlePhotoInput(event) {
    const input = event.target;
    const files = Array.from(input.files || []);
    input.value = ''; // 同じ写真を続けて選べるようにリセット
    if (files.length === 0) return;

    const room = MAX_PHOTOS_PER_RECORD - formPhotos.length;
    if (room <= 0) {
        showToast(`写真は1件の記録につき最大${MAX_PHOTOS_PER_RECORD}枚までです`, 'warning');
        return;
    }
    const targets = files.slice(0, room);
    if (files.length > room) {
        showToast(`最大${MAX_PHOTOS_PER_RECORD}枚までのため、${targets.length}枚だけ追加します`, 'warning');
    }

    setSectionOpen('photos', true);
    setPhotoBusy(true);
    let added = 0;
    let failed = 0;
    for (const file of targets) {
        if (file.type && !file.type.startsWith('image/')) { failed++; continue; }
        try {
            const img = await loadImageFromFile(file);
            const blob = await drawImageToBlob(img, PHOTO_MAX_EDGE, PHOTO_QUALITY);
            const thumb = await drawImageToBlob(img, THUMB_MAX_EDGE, THUMB_QUALITY);
            formPhotos.push({
                id: newPhotoId(),
                isNew: true,
                blob,
                thumb,
                thumbUrl: URL.createObjectURL(thumb),
                createdAt: new Date().toISOString()
            });
            added++;
            renderFormPhotos();
        } catch (err) {
            console.warn('Photo processing error:', err);
            failed++;
        }
    }
    setPhotoBusy(false);
    renderFormPhotos();

    if (added > 0) showToast(`写真を${added}枚追加しました（保存ボタンで確定）`, 'success');
    if (failed > 0) showToast(`${failed}枚の写真を読み込めませんでした`, 'error');
}

function renderFormPhotos() {
    const grid = document.getElementById('form-photo-grid');
    const label = document.getElementById('photo-count-label');
    if (!grid) return;
    label.textContent = `${formPhotos.length} / ${MAX_PHOTOS_PER_RECORD}枚`;
    updateSectionSummaries();
    grid.classList.toggle('hidden', formPhotos.length === 0);

    grid.innerHTML = formPhotos.map((p, i) => `
        <div class="relative aspect-square rounded-xl overflow-hidden bg-slate-100 border border-slate-200">
            <button type="button" onclick="openFormPhotoPreview(${i})" class="block w-full h-full" aria-label="写真${i + 1}を拡大">
                <img ${p.isNew ? `src="${p.thumbUrl}"` : `data-photo-thumb="${escapeHTML(p.id)}"`} alt="" class="w-full h-full object-cover">
            </button>
            <button type="button" onclick="removeFormPhoto('${escapeHTML(p.id)}')" class="absolute top-1 right-1 w-7 h-7 rounded-full bg-black/60 text-white text-xs flex items-center justify-center active:scale-90 transition" aria-label="写真を外す">
                <i class="fa-solid fa-xmark"></i>
            </button>
            ${p.isNew ? '<span class="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-brand-600 text-white text-[9px] font-bold">NEW</span>' : ''}
        </div>
    `).join('');

    hydrateThumbs(grid);
}

function removeFormPhoto(photoId) {
    const idx = formPhotos.findIndex(p => p.id === photoId);
    if (idx === -1) return;
    const [removed] = formPhotos.splice(idx, 1);
    if (removed.isNew) {
        if (removed.thumbUrl) URL.revokeObjectURL(removed.thumbUrl);
    } else {
        removedPhotoIds.push(removed.id);
    }
    renderFormPhotos();
    showToast('写真を外しました（保存ボタンで確定）', 'info');
}

function clearFormPhotos() {
    formPhotos.forEach(p => { if (p.isNew && p.thumbUrl) URL.revokeObjectURL(p.thumbUrl); });
    formPhotos = [];
    removedPhotoIds = [];
    renderFormPhotos();
}

async function getThumbUrl(photoId) {
    if (thumbUrlCache.has(photoId)) return thumbUrlCache.get(photoId);
    const rec = await getPhoto(photoId);
    if (!rec) return null;
    const url = URL.createObjectURL(rec.thumb || rec.blob);
    thumbUrlCache.set(photoId, url);
    return url;
}

function evictThumbCache(photoId) {
    const url = thumbUrlCache.get(photoId);
    if (url) URL.revokeObjectURL(url);
    thumbUrlCache.delete(photoId);
}

// data-photo-thumb 属性を持つ<img>にIndexedDBからサムネイルを読み込む
function hydrateThumbs(root) {
    root.querySelectorAll('img[data-photo-thumb]').forEach(async img => {
        const id = img.getAttribute('data-photo-thumb');
        try {
            const url = await getThumbUrl(id);
            if (url) {
                img.src = url;
            } else {
                img.replaceWith(Object.assign(document.createElement('div'), {
                    className: 'w-full h-full flex items-center justify-center text-slate-300 text-lg',
                    innerHTML: '<i class="fa-regular fa-image"></i>'
                }));
            }
        } catch (err) {
            console.warn('Thumb load error:', err);
        }
    });
}

/* ---------- 全画面ビューア ---------- */
function setupLightbox() {
    const stage = document.getElementById('lightbox-stage');
    let startX = null;
    let startY = null;
    stage.addEventListener('touchstart', e => {
        if (e.touches.length !== 1) { startX = null; return; }
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
    }, { passive: true });
    stage.addEventListener('touchend', e => {
        if (startX === null) return;
        const dx = e.changedTouches[0].clientX - startX;
        const dy = e.changedTouches[0].clientY - startY;
        startX = null;
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) {
            stepLightbox(dx < 0 ? 1 : -1);
        } else if (dy > 90 && Math.abs(dy) > Math.abs(dx)) {
            closeLightbox(); // 下スワイプで閉じる
        }
    });
    document.addEventListener('keydown', e => {
        if (document.getElementById('photo-lightbox').style.display === 'none') return;
        if (e.key === 'Escape') closeLightbox();
        if (e.key === 'ArrowLeft') stepLightbox(-1);
        if (e.key === 'ArrowRight') stepLightbox(1);
    });
}

function openLightbox(items, index = 0) {
    if (!items || items.length === 0) return;
    lightboxState.items = items;
    document.getElementById('photo-lightbox').style.display = 'block';
    document.body.style.overflow = 'hidden';
    const multiple = items.length > 1;
    document.getElementById('lightbox-prev').style.display = multiple ? '' : 'none';
    document.getElementById('lightbox-next').style.display = multiple ? '' : 'none';
    showLightboxAt(index);
}

function openRecordPhotos(recordId, index) {
    const rec = records.find(r => r.id === recordId);
    if (!rec || !rec.photoIds) return;
    openLightbox(rec.photoIds.map(id => ({ kind: 'db', id })), index);
}

function openFormPhotoPreview(index) {
    openLightbox(formPhotos.map(p => p.isNew ? { kind: 'blob', blob: p.blob } : { kind: 'db', id: p.id }), index);
}

function stepLightbox(delta) {
    if (lightboxState.items.length <= 1) return;
    showLightboxAt(lightboxState.index + delta);
}

async function showLightboxAt(index) {
    const n = lightboxState.items.length;
    lightboxState.index = ((index % n) + n) % n;
    const token = ++lightboxState.token;
    const img = document.getElementById('lightbox-img');
    const status = document.getElementById('lightbox-status');
    document.getElementById('lightbox-counter').textContent = `${lightboxState.index + 1} / ${n}`;
    img.style.opacity = '0';
    status.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';

    try {
        const item = lightboxState.items[lightboxState.index];
        let blob = item.blob;
        if (item.kind === 'db') {
            const rec = await getPhoto(item.id);
            blob = rec ? rec.blob : null;
        }
        if (token !== lightboxState.token) return;
        if (!blob) throw new Error('NOT_FOUND');

        if (lightboxState.url) URL.revokeObjectURL(lightboxState.url);
        lightboxState.url = URL.createObjectURL(blob);
        lightboxState.blob = blob;
        img.onload = () => {
            if (token !== lightboxState.token) return;
            img.style.opacity = '1';
            status.innerHTML = '';
        };
        img.src = lightboxState.url;
    } catch (err) {
        if (token !== lightboxState.token) return;
        lightboxState.blob = null;
        status.innerHTML = '<i class="fa-regular fa-image"></i> 写真を読み込めませんでした';
    }
}

function closeLightbox() {
    lightboxState.token++;
    document.getElementById('photo-lightbox').style.display = 'none';
    document.body.style.overflow = '';
    const img = document.getElementById('lightbox-img');
    img.removeAttribute('src');
    img.style.opacity = '0';
    if (lightboxState.url) URL.revokeObjectURL(lightboxState.url);
    lightboxState.url = null;
    lightboxState.blob = null;
    lightboxState.items = [];
}

// スマホでは共有シートから「画像を保存」、PCではダウンロード
async function shareLightboxPhoto() {
    const blob = lightboxState.blob;
    if (!blob) return;
    const fileName = `訪問写真_${Date.now()}.jpg`;
    const file = new File([blob], fileName, { type: 'image/jpeg' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
            await navigator.share({ files: [file] });
        } catch (err) {
            if (err.name !== 'AbortError') showToast('共有できませんでした', 'error');
        }
        return;
    }
    const link = document.createElement('a');
    link.href = lightboxState.url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}

/* ==========================================================================
   12. データ管理：バックアップ（写真込みJSON）・復元・使用量
   ========================================================================== */
const BACKUP_APP_ID = 'revisit-tracker';
const BACKUP_VERSION = 2;

function getLastBackupAt() {
    try { return localStorage.getItem(LAST_BACKUP_KEY); } catch (e) { return null; }
}
function setLastBackupAt(iso) {
    try { localStorage.setItem(LAST_BACKUP_KEY, iso); } catch (e) { /* 無視 */ }
}

function formatBytes(n) {
    if (!n && n !== 0) return '-';
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))}KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)}GB`;
}

async function openDataSheet() {
    document.getElementById('data-sheet').style.display = 'block';
    document.body.style.overflow = 'hidden';
    await refreshDataStats();
}

function closeDataSheet() {
    document.getElementById('data-sheet').style.display = 'none';
    document.body.style.overflow = '';
}

async function refreshDataStats() {
    document.getElementById('stat-records').textContent = records.length;

    let photoCount = '-';
    try { photoCount = await photoTx('readonly', store => store.count()); } catch (e) { /* 非対応 */ }
    document.getElementById('stat-photos').textContent = photoCount;

    let usage = '-';
    let persistText = '';
    try {
        if (navigator.storage && navigator.storage.estimate) {
            const est = await navigator.storage.estimate();
            usage = formatBytes(est.usage || 0);
            if (est.quota) persistText = `利用可能な上限の目安：${formatBytes(est.quota)}。`;
        }
        if (navigator.storage && navigator.storage.persisted) {
            const persisted = await navigator.storage.persisted();
            persistText += persisted
                ? 'データはブラウザによる自動削除の対象外（永続化済み）です。'
                : 'iPhoneでは「ホーム画面に追加」して使うと、データが自動削除されにくくなります。';
        }
    } catch (e) { /* 非対応 */ }
    document.getElementById('stat-usage').textContent = usage;
    document.getElementById('stat-persist').textContent = persistText;

    const last = getLastBackupAt();
    document.getElementById('stat-last-backup').textContent = last
        ? `前回：${formatDisplayDateTime(last)}`
        : 'まだ作成していません';
}

function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
}

async function dataURLToBlob(dataUrl) {
    const res = await fetch(dataUrl);
    return res.blob();
}

async function exportBackup() {
    if (records.length === 0) {
        showToast('バックアップする記録がありません', 'warning');
        return;
    }
    const btn = document.getElementById('btn-export-backup');
    const btnText = document.getElementById('btn-export-backup-text');
    btn.disabled = true;
    btnText.textContent = 'バックアップを作成中...';

    try {
        // 記録から参照されている写真だけを含める
        const referenced = new Set(records.flatMap(r => r.photoIds || []));
        let storedPhotos = [];
        try {
            storedPhotos = await photoTx('readonly', store => store.getAll());
        } catch (e) {
            console.warn('Photo DB read error:', e);
        }

        const photos = [];
        for (const p of storedPhotos) {
            if (!referenced.has(p.id) || !p.blob) continue;
            photos.push({
                id: p.id,
                createdAt: p.createdAt || null,
                image: await blobToDataURL(p.blob),
                thumb: p.thumb ? await blobToDataURL(p.thumb) : null
            });
        }

        const exportedAt = new Date().toISOString();
        const payload = {
            app: BACKUP_APP_ID,
            version: BACKUP_VERSION,
            exportedAt,
            recordCount: records.length,
            photoCount: photos.length,
            records,
            photos
        };
        const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
        const d = new Date();
        const fileName = `再訪問記録_バックアップ_${toYMD(d).replace(/-/g, '')}_${pad2(d.getHours())}${pad2(d.getMinutes())}.json`;

        const saved = await shareOrDownloadFile(blob, fileName, 'application/json');
        if (saved) {
            setLastBackupAt(exportedAt);
            renderBackupReminder();
            await refreshDataStats();
            showToast(`バックアップを作成しました（記録${records.length}件・写真${photos.length}枚・${formatBytes(blob.size)}）`, 'success');
        }
    } catch (err) {
        console.error('Backup error:', err);
        showToast('バックアップの作成に失敗しました', 'error');
    } finally {
        btn.disabled = false;
        btnText.textContent = 'バックアップを作成（写真を含む）';
    }
}

// スマホは共有シート（「"ファイル"に保存」など）、それ以外はダウンロード。成功したら true
async function shareOrDownloadFile(blob, fileName, type) {
    const file = new File([blob], fileName, { type });
    const isTouch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    if (isTouch && navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
            await navigator.share({ files: [file], title: fileName });
            return true;
        } catch (err) {
            if (err.name === 'AbortError') {
                showToast('バックアップの保存をキャンセルしました', 'info');
                return false;
            }
            console.warn('Share failed, fallback to download:', err);
        }
    }
    downloadBlob(blob, fileName);
    return true;
}

async function handleBackupFile(event) {
    const input = event.target;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;

    let data;
    try {
        data = JSON.parse(await file.text());
    } catch (e) {
        showToast('ファイルを読み込めませんでした（バックアップファイルか確認してください）', 'error');
        return;
    }
    // 旧形式（記録の配列だけ）にも対応
    if (Array.isArray(data)) data = { app: BACKUP_APP_ID, records: data, photos: [] };
    if (!data || data.app !== BACKUP_APP_ID || !Array.isArray(data.records)) {
        showToast('このアプリのバックアップファイルではありません', 'error');
        return;
    }

    const validRecords = data.records.filter(r => r && typeof r.id === 'string' && typeof r.address === 'string');
    const photos = Array.isArray(data.photos) ? data.photos : [];
    const existingIds = new Set(records.map(r => r.id));
    const newCount = validRecords.filter(r => !existingIds.has(r.id)).length;
    const when = data.exportedAt ? formatDisplayDateTime(data.exportedAt) : '日時不明';

    openConfirmDialog(
        'バックアップから復元',
        `作成日時：${when}\n記録 ${validRecords.length}件（うち新規 ${newCount}件）・写真 ${photos.length}枚\n\n今の記録に統合します。同じ記録がある場合は、更新日時が新しい方を残します。`,
        () => importBackupData(validRecords, photos),
        '復元する',
        'primary'
    );
}

async function importBackupData(importRecords, importPhotos) {
    showToast('復元しています...', 'info');
    let photoOk = 0;
    let photoNg = 0;

    // 写真を少しずつIndexedDBへ
    const BATCH = 10;
    for (let i = 0; i < importPhotos.length; i += BATCH) {
        const batch = [];
        for (const p of importPhotos.slice(i, i + BATCH)) {
            try {
                if (!p || !p.id || !p.image) throw new Error('INVALID');
                batch.push({
                    id: p.id,
                    createdAt: p.createdAt || null,
                    blob: await dataURLToBlob(p.image),
                    thumb: p.thumb ? await dataURLToBlob(p.thumb) : null
                });
            } catch (e) {
                photoNg++;
            }
        }
        if (batch.length) {
            try {
                await putPhotos(batch);
                photoOk += batch.length;
            } catch (e) {
                console.error('Photo restore error:', e);
                photoNg += batch.length;
            }
        }
    }

    // 記録を統合（同じIDは更新日時が新しい方を採用）
    const byId = new Map(records.map(r => [r.id, r]));
    let added = 0;
    let updated = 0;
    for (const r of importRecords) {
        const cur = byId.get(r.id);
        if (!cur) {
            byId.set(r.id, r);
            added++;
        } else if ((Date.parse(r.updatedAt || 0) || 0) > (Date.parse(cur.updatedAt || 0) || 0)) {
            byId.set(r.id, r);
            updated++;
        }
    }
    records = [...byId.values()];
    saveRecordsToStorage();
    requestPersistentStorage();
    thumbUrlCache.forEach(url => URL.revokeObjectURL(url));
    thumbUrlCache.clear();
    refreshAll();
    await refreshDataStats();

    showToast(`復元しました：新規${added}件・更新${updated}件・写真${photoOk}枚`, 'success');
    if (photoNg > 0) showToast(`${photoNg}枚の写真を復元できませんでした`, 'warning');
}

/* ==========================================================================
   13. 地図（Leaflet + 国土地理院タイル。地図タブを開いた時だけ読み込む）
   ========================================================================== */
const LEAFLET_JS = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js';
const LEAFLET_CSS = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css';
const MARKER_COLORS = { overdue: '#e11d48', today: '#f59e0b', upcoming: '#0284c7', none: '#64748b' };

let leafletPromise = null;
let mapInstance = null;
let markersLayer = null;
let meMarker = null;
let mapFittedOnce = false;

function loadLeaflet() {
    if (window.L) return Promise.resolve();
    if (leafletPromise) return leafletPromise;
    leafletPromise = new Promise((resolve, reject) => {
        const css = document.createElement('link');
        css.rel = 'stylesheet';
        css.href = LEAFLET_CSS;
        document.head.appendChild(css);

        const script = document.createElement('script');
        script.src = LEAFLET_JS;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error('LEAFLET_LOAD_FAILED'));
        document.head.appendChild(script);
    });
    leafletPromise.catch(() => { leafletPromise = null; });
    return leafletPromise;
}

async function showMapView() {
    const loading = document.getElementById('map-loading');
    try {
        await loadLeaflet();
    } catch (e) {
        loading.innerHTML = '<span class="px-6 text-center"><i class="fa-solid fa-wifi mr-1"></i>地図を読み込めませんでした。電波の良い場所で開き直してください。</span>';
        document.getElementById('map-summary').textContent = '地図は利用できません';
        return;
    }
    loading.style.display = 'none';

    if (!mapInstance) {
        mapInstance = L.map('map', { zoomControl: true, attributionControl: true });
        L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png', {
            maxZoom: 19,
            maxNativeZoom: 18,
            attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">地理院タイル</a>'
        }).addTo(mapInstance);
        markersLayer = L.featureGroup().addTo(mapInstance);
    }
    // タブ表示直後はサイズが0のため再計算
    setTimeout(() => {
        mapInstance.invalidateSize();
        renderMapMarkers(!mapFittedOnce);
        mapFittedOnce = true;
    }, 60);
}

function closeMapPopup() {
    if (mapInstance) mapInstance.closePopup();
}

function mapPopupHTML(latest, list, coordsRec) {
    const status = dueStatusOf(latest);
    const st = DUE_STYLES[status];
    const lastSnippet = notesSnippet(latest.notes, 40);
    return `
    <div class="space-y-1.5 text-slate-800" style="min-width: 200px;">
        <p class="text-sm font-bold leading-snug">${escapeHTML(placeTitle(latest))}</p>
        ${latest.housingType === 'アパート・マンション' && (latest.buildingName || latest.roomNumber) ? `<p class="text-[11px] text-slate-500">${escapeHTML(latest.address)}</p>` : ''}
        <p class="text-xs text-slate-600">訪問${list.length}回・前回 ${escapeHTML(formatShortDate(latest.datetime))}${latest.personName ? '・' + escapeHTML(latest.personName) : ''}</p>
        ${lastSnippet ? `<p class="text-xs text-slate-500">${escapeHTML(lastSnippet)}</p>` : ''}
        ${latest.nextVisitDate ? `<p><span class="inline-block px-1.5 py-0.5 rounded-md text-[11px] font-bold border ${st.chip}">次回 ${escapeHTML(formatShortDate(latest.nextVisitDate))}・${escapeHTML(relativeDayLabel(latest.nextVisitDate))}</span></p>` : ''}
        <div class="flex gap-1.5 pt-1">
            <button type="button" onclick="startRevisit('${latest.id}')" class="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold bg-brand-600 text-white">
                <i class="fa-solid fa-rotate-right"></i>再訪問
            </button>
            <a href="${mapsUrl(coordsRec, 'dir')}" target="_blank" rel="noopener" class="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold bg-slate-100 text-slate-700">
                <i class="fa-solid fa-route"></i>経路
            </a>
        </div>
    </div>`;
}

function renderMapMarkers(fit = false) {
    if (!mapInstance || !markersLayer) return;
    markersLayer.clearLayers();

    const groups = buildGroups();
    let shown = 0;
    let missingPlaces = 0;
    // 予定が近いものほど上に重なるよう、表示順を調整
    const order = { none: 0, upcoming: 1, today: 2, overdue: 3 };
    const items = [];

    for (const list of groups.values()) {
        const latest = list[0];
        const coordsRec = list.find(hasCoords);
        if (!coordsRec) {
            missingPlaces++;
            continue;
        }
        items.push({ latest, list, coordsRec, status: dueStatusOf(latest) });
    }
    items.sort((a, b) => order[a.status] - order[b.status]);

    for (const it of items) {
        const marker = L.circleMarker([it.coordsRec.lat, it.coordsRec.lon], {
            radius: it.status === 'none' ? 8 : 10,
            color: '#ffffff',
            weight: 2.5,
            fillColor: MARKER_COLORS[it.status],
            fillOpacity: 0.95
        });
        marker.bindPopup(mapPopupHTML(it.latest, it.list, it.coordsRec), { maxWidth: 280 });
        markersLayer.addLayer(marker);
        shown++;
    }

    const missingRecords = records.filter(r => !hasCoords(r) && r.address).length;
    document.getElementById('map-summary').textContent = records.length === 0
        ? 'まだ記録がありません'
        : `${shown}か所を表示${missingPlaces ? `・位置なし ${missingPlaces}か所` : ''}`;
    const geoBtn = document.getElementById('btn-geocode');
    geoBtn.style.display = missingRecords === 0 ? 'none' : '';
    document.getElementById('geocode-text').textContent = `住所から位置を推定（${missingRecords}件）`;

    if (fit) {
        if (shown > 0) {
            mapInstance.fitBounds(markersLayer.getBounds().pad(0.15), { maxZoom: 17 });
        } else if (currentCoords) {
            mapInstance.setView([currentCoords.lat, currentCoords.lon], 16);
        } else {
            mapInstance.setView([36.2, 137.8], 5);
        }
    }
}

async function locateMeOnMap() {
    if (!mapInstance) {
        await showMapView();
        if (!mapInstance) return;
    }
    const icon = document.getElementById('locate-icon');
    icon.className = 'fa-solid fa-spinner fa-spin';
    try {
        const pos = await getCurrentPositionAsync({ enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 });
        const latlng = [pos.coords.latitude, pos.coords.longitude];
        if (!meMarker) {
            meMarker = L.circleMarker(latlng, { radius: 7, color: '#ffffff', weight: 3, fillColor: '#2563eb', fillOpacity: 1 }).addTo(mapInstance);
            meMarker.bindTooltip('現在地');
        } else {
            meMarker.setLatLng(latlng);
        }
        mapInstance.setView(latlng, Math.max(mapInstance.getZoom(), 16));
    } catch (error) {
        showToast(geolocationErrorMessage(error), 'error');
    } finally {
        icon.className = 'fa-solid fa-location-crosshairs';
    }
}

// 国土地理院の住所検索APIで、位置のない記録の座標を推定
async function geocodeAddress(address) {
    const res = await fetch(`https://msearch.gsi.go.jp/address-search/AddressSearch?q=${encodeURIComponent(address)}`);
    if (!res.ok) throw new Error('GEOCODE_HTTP_' + res.status);
    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) return null;
    const [lon, lat] = data[0].geometry.coordinates;
    return (typeof lat === 'number' && typeof lon === 'number') ? { lat, lon } : null;
}

let geocodeRunning = false;
async function geocodeMissing() {
    if (geocodeRunning) return;
    const targets = records.filter(r => !hasCoords(r) && r.address);
    if (targets.length === 0) return;

    geocodeRunning = true;
    const icon = document.getElementById('geocode-icon');
    const text = document.getElementById('geocode-text');
    icon.className = 'fa-solid fa-spinner fa-spin';

    const cache = new Map();
    let ok = 0;
    let ng = 0;
    for (let i = 0; i < targets.length; i++) {
        const r = targets[i];
        text.textContent = `推定中 ${i + 1}/${targets.length}`;
        let coords = cache.get(r.address);
        if (coords === undefined) {
            try {
                coords = await geocodeAddress(r.address);
            } catch (e) {
                coords = null;
            }
            cache.set(r.address, coords);
            await sleep(250);
        }
        if (coords) {
            r.lat = Number(coords.lat.toFixed(6));
            r.lon = Number(coords.lon.toFixed(6));
            r.geoSource = 'address';
            ok++;
        } else {
            ng++;
        }
    }
    saveRecordsToStorage();
    geocodeRunning = false;
    icon.className = 'fa-solid fa-map-pin';
    renderMapMarkers(true);
    renderRecordsList();
    showToast(`${ok}件の位置を住所から推定しました${ng ? `（${ng}件は見つかりませんでした）` : ''}`, ok ? 'success' : 'warning');
}
