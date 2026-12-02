import { formatLocalDateTime } from './formatters.js';
import { StorageService } from './storage.js';

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export async function checkLocationPermissionState() {
  if (!('geolocation' in navigator)) {
    return 'unsupported';
  }
  if (navigator.permissions?.query) {
    try {
      const res = await navigator.permissions.query({ name: 'geolocation' });
      return res.state; // 'granted' | 'prompt' | 'denied'
    } catch {
      return 'prompt';
    }
  }
  return 'prompt';
}

export function accuracyQualityLabel(accuracyMeters) {
  if (!accuracyMeters || accuracyMeters <= 0) return 'не указана';
  if (accuracyMeters <= 30) return 'высокая';
  if (accuracyMeters <= 80) return 'средняя';
  return 'приблизительная';
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 6500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...options, signal: controller.signal });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function queryNominatim(lat, lon) {
  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&addressdetails=1&accept-language=ru&zoom=18`;
  const data = await fetchJsonWithTimeout(url, { headers: { Accept: 'application/json' } }, 6500);
  if (!data || !data.address) return null;
  const a = data.address;
  const street = a.road || a.pedestrian || a.street || a.footway || '';
  const houseNumber = a.house_number || '';
  const locality = a.city || a.town || a.village || a.hamlet || '';
  const district = a.state_district || a.county || a.city_district || '';
  const suburb = a.suburb || a.neighbourhood || a.quarter || '';
  const region = a.state || a.region || '';
  const postalCode = a.postcode || '';
  const placeName = a.amenity || a.building || a.office || a.shop || data.name || '';
  const parts = [postalCode, region, district, locality, street, houseNumber].filter(Boolean);
  return {
    provider: 'OpenStreetMap Nominatim',
    postalCode,
    region,
    district,
    suburb,
    locality,
    street,
    houseNumber,
    placeName,
    fullAddress: parts.join(', ') || data.display_name || '',
    entrance: ''
  };
}

async function queryPhoton(lat, lon) {
  const url = `https://photon.komoot.io/reverse?lat=${lat}&lon=${lon}&limit=3`;
  const data = await fetchJsonWithTimeout(url, { headers: { Accept: 'application/json' } }, 5500);
  const feat = data?.features?.[0];
  if (!feat || !feat.properties) return null;
  const p = feat.properties;
  const street = p.street || '';
  const houseNumber = p.housenumber || '';
  const locality = p.city || p.town || p.village || '';
  const district = p.district || p.county || '';
  const region = p.state || '';
  const postalCode = p.postcode || '';
  const placeName = p.name || '';
  const parts = [postalCode, region, district, locality, street, houseNumber].filter(Boolean);
  return {
    provider: 'Komoot Photon',
    postalCode,
    region,
    district,
    suburb: '',
    locality,
    street,
    houseNumber,
    placeName,
    fullAddress: parts.join(', '),
    entrance: ''
  };
}

async function queryOverpassBuildingAndEntrance(lat, lon) {
  const q = `[out:json][timeout:4];(way["addr:housenumber"](around:75,${lat},${lon});node["entrance"](around:55,${lat},${lon});node["addr:housenumber"](around:75,${lat},${lon}););out tags center 6;`;
  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
  ];
  for (const endpoint of endpoints) {
    const data = await fetchJsonWithTimeout(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: `data=${encodeURIComponent(q)}`
    }, 4500);
    if (!data || !Array.isArray(data.elements)) continue;
    let houseNumber = '';
    let street = '';
    let entrance = '';
    for (const el of data.elements) {
      const tags = el.tags || {};
      if (!houseNumber && tags['addr:housenumber']) houseNumber = String(tags['addr:housenumber']);
      if (!street && tags['addr:street']) street = String(tags['addr:street']);
      if (!entrance && (tags.ref || tags.entrance)) {
        entrance = String(tags.ref || (tags.entrance !== 'yes' ? tags.entrance : '') || '').trim();
      }
    }
    if (houseNumber || entrance || street) {
      return { houseNumber, street, entrance };
    }
  }
  return null;
}

export async function reverseGeocodeSnapshot(snapshot) {
  if (!snapshot || !Number.isFinite(snapshot.latitude) || !Number.isFinite(snapshot.longitude)) {
    return snapshot;
  }
  const start = Date.now();
  const key = `${snapshot.latitude.toFixed(4)}_${snapshot.longitude.toFixed(4)}`;
  const cache = StorageService.loadGeoCache();
  if (cache[key] && cache[key].fullAddress) {
    return {
      ...snapshot,
      ...cache[key],
      addressResolved: true,
      resolveDurationMs: Date.now() - start
    };
  }

  const [nom, photon, overpass] = await Promise.all([
    queryNominatim(snapshot.latitude, snapshot.longitude),
    queryPhoton(snapshot.latitude, snapshot.longitude),
    queryOverpassBuildingAndEntrance(snapshot.latitude, snapshot.longitude)
  ]);

  const primary = nom?.fullAddress ? nom : photon;
  if (!primary && !overpass) {
    return { ...snapshot, addressResolved: false, resolveDurationMs: Date.now() - start };
  }

  const street = primary?.street || overpass?.street || '';
  const houseNumber = primary?.houseNumber || overpass?.houseNumber || '';
  const entrance = overpass?.entrance || primary?.entrance || '';
  const locality = primary?.locality || photon?.locality || '';
  const district = primary?.district || photon?.district || '';
  const suburb = primary?.suburb || '';
  const region = primary?.region || photon?.region || '';
  const postalCode = primary?.postalCode || photon?.postalCode || '';
  const placeName = primary?.placeName || photon?.placeName || '';

  const addressParts = [postalCode, region, district, locality, street, houseNumber].filter(Boolean);
  const fullAddress = addressParts.join(', ') || primary?.fullAddress || '';

  const enriched = {
    postalCode,
    region,
    district,
    suburb,
    locality,
    street,
    houseNumber,
    placeName,
    entrance,
    fullAddress,
    geocoderProvider: primary ? `${primary.provider}${overpass ? ' + Overpass' : ''}` : 'Overpass OSM'
  };

  if (fullAddress) {
    StorageService.putGeoCache(key, enriched);
  }

  return {
    ...snapshot,
    ...enriched,
    addressResolved: Boolean(fullAddress),
    resolveDurationMs: Date.now() - start
  };
}

export async function captureFreshGeoSnapshot() {
  if (!('geolocation' in navigator)) {
    throw new Error('Браузер не поддерживает геолокацию');
  }

  const getPos = (highAccuracy, timeoutMs) =>
    new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(
        resolve,
        reject,
        { enableHighAccuracy: highAccuracy, timeout: timeoutMs, maximumAge: 15000 }
      );
    });

  let pos = null;
  let sourceLabel = 'Геолокация iPhone / браузера';
  let jammerSuspected = false;
  let warningNote = null;

  try {
    pos = await getPos(true, 9000);
  } catch (errHigh) {
    if (errHigh && errHigh.code === 1) {
      throw new Error('Доступ к геолокации запрещён. Разрешите геолокацию в настройках Safari / iPhone.');
    }
    try {
      pos = await getPos(false, 7000);
      sourceLabel = 'Wi-Fi / сотовая сеть';
    } catch (errLow) {
      const cached = StorageService.loadLastGoodGeo();
      if (cached) {
        return {
          ...cached,
          sourceLabel: 'Последняя точка до входа на объект',
          jammerSuspected: true,
          warningNote: 'Свежий сигнал GPS/Wi-Fi недоступен - использована сохранённая точка',
          capturedAtText: cached.capturedAtText || formatLocalDateTime()
        };
      }
      throw new Error(errLow?.message || 'Не удалось определить координаты объекта');
    }
  }

  const coords = pos.coords;
  const nowMs = Date.now();
  const prev = StorageService.loadLastGoodGeo();

  // Basic anti-spoof speed sanity check (> 300 km/h jump)
  if (prev && prev.capturedAtEpochMs && nowMs > prev.capturedAtEpochMs) {
    const dtHours = (nowMs - prev.capturedAtEpochMs) / 3600000;
    const distKm = haversineMeters(prev.latitude, prev.longitude, coords.latitude, coords.longitude) / 1000;
    if (dtHours > 0.0005 && dtHours < 0.25 && distKm / dtHours > 300 && coords.accuracy > 150) {
      jammerSuspected = true;
      warningNote = 'Зафиксирован резкий скачок координат (возможны помехи GPS)';
    }
  }

  const baseSnapshot = {
    latitude: coords.latitude,
    longitude: coords.longitude,
    accuracyMeters: Number(coords.accuracy || 0),
    altitudeMeters: Number.isFinite(coords.altitude) ? coords.altitude : null,
    capturedAtEpochMs: nowMs,
    capturedAtText: formatLocalDateTime(new Date(nowMs)),
    sourceLabel: coords.accuracy <= 35 ? 'GPS / Комплексная геолокация' : 'Wi-Fi / сотовая триангуляция',
    providerCount: coords.accuracy <= 35 ? 2 : 1,
    jammerSuspected,
    warningNote,
    postalCode: '',
    region: '',
    district: '',
    suburb: '',
    locality: '',
    street: '',
    houseNumber: '',
    placeName: '',
    entrance: '',
    fullAddress: '',
    addressResolved: false,
    geocoderProvider: ''
  };

  if (!jammerSuspected) {
    StorageService.saveLastGoodGeo(baseSnapshot);
  }
  const enriched = await reverseGeocodeSnapshot(baseSnapshot);
  if (!jammerSuspected) {
    StorageService.saveLastGoodGeo(enriched);
  }
  return enriched;
}
