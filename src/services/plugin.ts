import { Order, Sheet1ProductReport } from '../types';
import { auth } from './firebase';
import appConfig from '../config/appConfig.json';
import {
  CustomProductGroup,
  formatCourierRecipientName,
  getCustomProductGroups,
  getOrderCourierInvoice,
  applyOrderProductOverride,
} from './productConfig';
import { getOrderCalendarDateObj } from '../utils/dateGrouping';

/**
 * WooCommerce plugin connector ("AI Order Studio").
 * When a plugin URL + API key are set, the app reads/writes orders directly
 * through the plugin instead of Google Sheets.
 */
const cfg = appConfig as any;

export interface PluginSiteConfig {
  id: string;
  name?: string;
  url: string;
  key: string;
}

const SITES_STORAGE_KEY = 'aibd_plugin_sites';
export const PLUGIN_SITES_CHANGED_EVENT = 'aibd-plugin-sites-changed';
export const PLUGIN_SITE_STATUS_EVENT = 'aibd-plugin-site-status';

export interface SiteSyncStatus {
  siteId: string;
  name: string;
  url: string;
  ok: boolean;
  orderCount: number;
  error?: string;
  checkedAt: number;
}

export const normalizeSiteUrl = (url: string): string => {
  let clean = String(url || '').trim();
  if (!clean) return '';
  clean = clean.replace(/\s+/g, '');
  if (!/^https?:\/\//i.test(clean)) {
    clean = `https://${clean.replace(/^\/+/, '')}`;
  }
  // Strip accidentally pasted WordPress admin / REST paths
  clean = clean.replace(/\/(wp-json|wp-admin|wp-login\.php)(\/.*)?$/i, '');
  clean = clean.replace(/\/?\?rest_route=.*$/i, '');
  clean = clean.replace(/\/+$/, '');
  return clean;
};

const ensureUniqueSiteIds = (sites: PluginSiteConfig[]): PluginSiteConfig[] => {
  const seen = new Set<string>();
  return (sites || []).map((s, idx) => {
    let id = String(s?.id || `site-${idx + 1}`).trim() || `site-${idx + 1}`;
    if (seen.has(id)) {
      let n = idx + 1;
      while (seen.has(`site-${n}`)) n++;
      id = `site-${n}`;
    }
    seen.add(id);
    return {
      id,
      name: String(s?.name || '').trim(),
      url: normalizeSiteUrl(s?.url || ''),
      key: String(s?.key || '').trim(),
    };
  });
};

export const getPluginUrl = (): string => {
  if (typeof window !== 'undefined') {
    const s = localStorage.getItem('aibd_plugin_url');
    if (s && s.trim()) return normalizeSiteUrl(s);
  }
  return normalizeSiteUrl(cfg.pluginUrl || '');
};

export const getPluginKey = (): string => {
  if (typeof window !== 'undefined') {
    const s = localStorage.getItem('aibd_plugin_key');
    if (s && s.trim()) return s.trim();
  }
  return '';
};

export const getPluginSites = (): PluginSiteConfig[] => {
  if (typeof window !== 'undefined') {
    const raw = localStorage.getItem(SITES_STORAGE_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return ensureUniqueSiteIds(parsed);
        }
      } catch {}
    }
  }
  const legacyUrl = getPluginUrl();
  const legacyKey = getPluginKey();
  if (legacyUrl || legacyKey) {
    return [{ id: 'site-1', name: '', url: legacyUrl, key: legacyKey }];
  }
  return [{ id: 'site-1', name: '', url: '', key: '' }];
};

export const getActivePluginSites = (): PluginSiteConfig[] => {
  return getPluginSites().filter((s) => !!s.url.trim() && !!s.key.trim());
};

export const isPluginMode = (): boolean => getActivePluginSites().length > 0;

export const savePluginSites = (sites: PluginSiteConfig[]) => {
  const normalized = ensureUniqueSiteIds(sites || []);

  // Per-site caches are keyed by id + url + key, so an edited site simply gets a fresh entry.
  // (They are NOT wiped here any more: this function also runs on every cloud sync and would force a full re-download.)

  const firstActive = normalized.find((s) => s.url && s.key) || normalized[0] || { url: '', key: '' };

  if (typeof window !== 'undefined') {
    localStorage.setItem(SITES_STORAGE_KEY, JSON.stringify(normalized));
    localStorage.setItem('aibd_plugin_url', firstActive.url || '');
    localStorage.setItem('aibd_plugin_key', firstActive.key || '');
    window.dispatchEvent(new CustomEvent(PLUGIN_SITES_CHANGED_EVENT, { detail: normalized }));
  }

  fetch('/api/save-config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pluginUrl: firstActive.url || '',
      pluginSites: normalized.map((s) => ({ id: s.id, name: s.name || '', url: s.url })),
    }),
  }).catch(() => {});
};

export const savePluginConfig = (url: string, key: string) => {
  const existing = getPluginSites();
  const first = existing[0] || { id: 'site-1', name: '', url: '', key: '' };
  const next = [{ ...first, url: normalizeSiteUrl(url), key: key.trim() }, ...existing.slice(1)];
  savePluginSites(next);
};

const COURIER_STORAGE_KEY = 'aibd_courier';
export const getSelectedCourier = (): string =>
  (typeof window !== 'undefined' && localStorage.getItem(COURIER_STORAGE_KEY)) || 'steadfast';
export const setSelectedCourier = (key: string) => localStorage.setItem(COURIER_STORAGE_KEY, key);

/** Couriers the plugin can send to itself (Carrybee / custom couriers still go through the app's own server). */
export const PLUGIN_SEND_COURIERS = ['steadfast', 'pathao', 'redx'];

/** Saved-courier id / provider / label -> the key the plugin understands (steadfast | pathao | redx | carrybee). */
export const toPluginCourierKey = (key?: string, provider?: string): string => {
  const known = ['steadfast', 'pathao', 'redx', 'carrybee'];
  const p = String(provider || '').trim().toLowerCase();
  if (known.includes(p)) return p;
  const k = String(key || '').trim().toLowerCase();
  if (known.includes(k)) return k;
  const hit = known.find((x) => k.startsWith(x) || k.includes(x));
  return hit || k || 'steadfast';
};

export const isPluginSendCourier = (key?: string, provider?: string): boolean => {
  const raw = String(key || '').trim();
  if (raw.startsWith('plugin:')) return true;
  return PLUGIN_SEND_COURIERS.includes(toPluginCourierKey(key, provider));
};

export const parsePluginCourierCompositeKey = (
  rawKey?: string
): { isPluginScoped: boolean; siteId?: string; courierKey: string } => {
  const s = String(rawKey || '').trim();
  if (s.startsWith('plugin:')) {
    const rest = s.slice('plugin:'.length);
    const sep = rest.indexOf('::');
    if (sep >= 0) {
      return {
        isPluginScoped: true,
        siteId: rest.slice(0, sep).trim() || undefined,
        courierKey: rest.slice(sep + 2).trim() || 'steadfast',
      };
    }
    return { isPluginScoped: true, courierKey: rest.trim() || 'steadfast' };
  }
  return { isPluginScoped: false, courierKey: s };
};

export interface CourierOption {
  key: string;
  label: string;
  ready: boolean;
  provider?: string;
  siteId?: string;
  siteName?: string;
  siteUrl?: string;
}

let lastPluginError = '';
export const getLastPluginError = () => lastPluginError;

const getSiteForOrder = (orderOrPayload?: any): PluginSiteConfig => {
  const active = getActivePluginSites();
  if (active.length === 0) {
    return { id: 'site-1', url: getPluginUrl(), key: getPluginKey() };
  }
  if (orderOrPayload) {
    const targetId = String(orderOrPayload.pluginSiteId || '').trim();
    const targetUrl = normalizeSiteUrl(orderOrPayload.pluginSiteUrl || '');
    const matched = active.find(
      (s) => (targetId && s.id === targetId) || (targetUrl && s.url === targetUrl)
    );
    if (matched) return matched;
  }
  return active[0];
};

export const normalizePhoneKey = (phone?: string | null): string => {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length > 10 ? digits.slice(-10) : digits;
};

/** Last known "change token" + orders per site, keyed by id + url + key so edits never hit stale caches. */
interface SiteState {
  map: Map<string, Order>;      // normalized orders by plugin order id
  sig: Map<string, string>;     // raw JSON of each order, to see if a row REALLY changed
  list: Order[];                // sorted array handed to the app (same array object while nothing changes)
  cursor: number;               // plugin change cursor (0 = plugin without delta support)
  bk: string;                   // backup version, a change needs one full read
  token: string;                // fallback change token for older plugins
  lastReconcileAt: number;      // last lightweight page-1 reconciliation timestamp
  totalPages: number;           // total pages returned by full read (for gentle background sweep)
  nextSweepPage: number;        // next older page (2..totalPages) to sweep
  lastSweepAt: number;          // last older-page sweep timestamp
  dirty?: boolean;              // background check found a change; report it on the next poll
  bgBusy?: boolean;             // a background check is running
  isBackfilling?: boolean;      // cold-start page 1 loaded; older pages 2..N still loading in background
}

const createPersistentMap = <V>(storageKey: string): Map<string, V> => {
  const map = new Map<string, V>();
  if (typeof window !== 'undefined') {
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          Object.entries(parsed).forEach(([k, v]) => {
            if (v !== undefined) map.set(k, v as V);
          });
        }
      }
    } catch {
      /* ignore corrupt cache */
    }
  }
  const persist = () => {
    if (typeof window === 'undefined') return;
    try {
      const obj: Record<string, V> = {};
      map.forEach((v, k) => {
        obj[k] = v;
      });
      localStorage.setItem(storageKey, JSON.stringify(obj));
    } catch {
      /* ignore storage quota errors */
    }
  };
  const origSet = map.set.bind(map);
  const origDelete = map.delete.bind(map);
  map.set = (key: string, value: V) => {
    const res = origSet(key, value);
    persist();
    return res;
  };
  map.delete = (key: string) => {
    const res = origDelete(key);
    if (res) persist();
    return res;
  };
  return map;
};

const siteStates = new Map<string, SiteState>();
const siteSyncStatusMap = new Map<string, SiteSyncStatus>();
const siteFailureCounts = new Map<string, number>();
// Per-site cooldown timestamp so failing sites back off (5s -> 10s -> 20s -> 30s) instead of being hammered every poll
const sitePollNextTryAt = new Map<string, number>();
// Cache /meta courier list per site for 60s so /courier polling doesn't repeatedly hit /meta
const siteMetaCourierCache = new Map<string, { list: CourierOption[]; fetchedAt: number }>();

// Persisted working transport per website URL so cold opens jump straight to the working route (no 5–15s probe delay)
const siteTransportCache = createPersistentMap<{ useProxy: boolean; useRestRoute: boolean }>(
  'aibd_plugin_transport_v1'
);
// Persisted working delete endpoint index per website URL so deletes don't hit 404/405 routes repeatedly
const siteDeleteMethodCache = createPersistentMap<number>('aibd_plugin_delete_route_v1');
// Persisted working courier-data delete endpoint index per website URL
const siteCourierDeleteMethodCache = createPersistentMap<number>('aibd_plugin_courier_del_route_v1');
// Preserve last known /courier tab data per site across reloads so cold opens never flash 0 orders
const siteLastCourierTabCache = createPersistentMap<{
  ready: Order[];
  today: Order[];
  couriers: CourierOption[];
  fromEndpoint: boolean;
}>('aibd_courier_tab_cache_v1');

export const getCachedPluginCourierTab = (): CourierTabResult | null => {
  const sites = getActivePluginSites();
  if (sites.length === 0) return null;
  const cachedReady: Order[] = [];
  const cachedToday: Order[] = [];
  const cachedCouriersBySite: SiteCourierGroup[] = [];
  const flatCouriers: CourierOption[] = [];
  let anyCachedEndpoint = false;
  sites.forEach((site) => {
    const c = siteLastCourierTabCache.get(site.id);
    if (!c) return;
    if (c.fromEndpoint) anyCachedEndpoint = true;
    cachedReady.push(...(c.ready || []));
    cachedToday.push(...(c.today || []));
    if (Array.isArray(c.couriers) && c.couriers.length > 0) {
      cachedCouriersBySite.push({
        siteId: site.id,
        siteName: getSiteCourierGroupLabel(site),
        siteUrl: site.url,
        couriers: c.couriers,
      });
      flatCouriers.push(...c.couriers);
    }
  });
  if (!anyCachedEndpoint && cachedReady.length === 0 && cachedToday.length === 0 && flatCouriers.length === 0) {
    return null;
  }
  return {
    fromPluginEndpoint: anyCachedEndpoint,
    readyToDelivery: cachedReady,
    todayEntry: cachedToday,
    couriers: flatCouriers,
    siteCouriers: cachedCouriersBySite,
  };
};

// Static hosts (like GitHub Pages) have no /api/plugin-proxy backend — calling POST there always returns 405 Not Allowed
let proxyUnavailable =
  typeof window !== 'undefined' &&
  (window.location.hostname.toLowerCase().endsWith('.github.io') ||
    window.location.protocol === 'file:');

// Pause background polling while the user is actively editing, updating, deleting, or sending orders
let activePluginMutations = 0;
let lastMutationStartAt = 0;

export const beginPluginMutation = (): void => {
  activePluginMutations += 1;
  lastMutationStartAt = Date.now();
};

const touchPluginMutation = (): void => {
  if (activePluginMutations > 0) {
    lastMutationStartAt = Date.now();
  }
};

export const endPluginMutation = (): void => {
  activePluginMutations = Math.max(0, activePluginMutations - 1);
  if (activePluginMutations === 0) lastMutationStartAt = 0;
};

export const isPluginMutationActive = (): boolean => {
  if (activePluginMutations <= 0) return false;
  // Safety cap: never stay paused longer than 90s if an unexpected error interrupted cleanup
  if (lastMutationStartAt > 0 && Date.now() - lastMutationStartAt > 90000) {
    activePluginMutations = 0;
    lastMutationStartAt = 0;
    return false;
  }
  return true;
};

const formatPluginFetchError = (err: any, fallback: string): string => {
  const raw = String(err?.message || err || '').trim();
  if (!raw) return fallback;
  if (
    err?.name === 'AbortError' ||
    /signal is aborted|operation was aborted|the user aborted|aborted without reason|timed?\s*out/i.test(raw)
  ) {
    return 'ওয়েবসাইট সাড়া দিতে দেরি করছে';
  }
  return raw;
};

const isHardAuthOrConfigError = (err: any): boolean => {
  const msg = String(err?.message || err || '').toLowerCase();
  return /http\s*(401|403)\b|unauthorized|forbidden|invalid.*key|api\s*key.*(সেট|ভুল|invalid|missing)|url.*সেট করা নেই|অননুমোদিত/.test(
    msg
  );
};

const isTransientSyncError = (err: any): boolean => !isHardAuthOrConfigError(err);

const delayMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const getSiteCacheKey = (site: PluginSiteConfig): string =>
  `${site.id}::${normalizeSiteUrl(site.url)}::${String(site.key || '').trim()}`;

export const getLastSiteSyncStatuses = (): Record<string, SiteSyncStatus> => {
  const out: Record<string, SiteSyncStatus> = {};
  siteSyncStatusMap.forEach((v, k) => {
    out[k] = v;
  });
  return out;
};

const emitSiteSyncStatuses = () => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(PLUGIN_SITE_STATUS_EVENT, { detail: getLastSiteSyncStatuses() })
    );
  }
};

const executePluginHttp = async (
  baseUrl: string,
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  apiKey: string,
  body: any,
  useProxy: boolean,
  useRestRoute: boolean,
  timeoutMs: number = 12000
): Promise<{ ok: boolean; status: number; rawText: string; data: any }> => {
  let res: Response;
  if (useProxy) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      res = await fetch('/api/plugin-proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl,
          path,
          apiKey,
          method,
          useRestRoute,
          timeoutMs,
          ...(method !== 'GET' && body !== undefined ? { body } : {}),
        }),
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
      });
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  } else {
    let rawUrl: string;
    if (useRestRoute) {
      const qIdx = path.indexOf('?');
      const routePart = qIdx >= 0 ? path.slice(0, qIdx) : path;
      const queryPart = qIdx >= 0 ? path.slice(qIdx + 1) : '';
      rawUrl = `${baseUrl}/?rest_route=${encodeURIComponent(`/aibd/v1/${routePart}`)}${
        queryPart ? `&${queryPart}` : ''
      }`;
    } else {
      rawUrl = `${baseUrl}/wp-json/aibd/v1/${path}`;
    }
    const url =
      method === 'GET'
        ? `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}_t=${Date.now()}`
        : rawUrl;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-AIBD-Key': apiKey,
    };
    if (method !== 'GET' && body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: method !== 'GET' && body !== undefined ? JSON.stringify(body) : undefined,
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
      });
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  let rawText = '';
  let data: any = null;
  try {
    rawText = await res.text();
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    /* non-JSON response */
  }
  return { ok: res.ok, status: res.status, rawText, data };
};

const pluginFetch = async (
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'GET',
  body?: any,
  siteOverride?: PluginSiteConfig,
  customTimeoutMs?: number
): Promise<any> => {
  const site = siteOverride || getSiteForOrder();
  const baseUrl = normalizeSiteUrl(site.url || getPluginUrl());
  const apiKey = String(site.key || getPluginKey()).trim();
  if (!baseUrl || !apiKey) {
    const msg = 'ওয়েবসাইট URL বা প্লাগইন API Key সেট করা নেই';
    lastPluginError = msg;
    throw new Error(msg);
  }

  // Default generous timeouts so shared WordPress hosting doesn't abort mid-response
  const defaultTimeout = customTimeoutMs ?? (method === 'GET' ? 18000 : 25000);
  const probeTimeout = customTimeoutMs ?? (method === 'GET' ? 10000 : 25000);

  const isMixedContent =
    typeof window !== 'undefined' &&
    window.location.protocol === 'https:' &&
    baseUrl.toLowerCase().startsWith('http://');

  let attempt: { ok: boolean; status: number; rawText: string; data: any } | null = null;
  let transportErr: any = null;
  const cachedTransport = siteTransportCache.get(baseUrl);
  const effectiveCached =
    cachedTransport && !(proxyUnavailable && cachedTransport.useProxy) ? cachedTransport : undefined;

  const isValidAttempt = (res: { ok: boolean; status: number; rawText: string; data: any } | null): boolean =>
    Boolean(res && res.ok && res.data !== null);

  const shouldInvalidateTransport = (res: { ok: boolean; status: number; rawText: string; data: any } | null): boolean => {
    if (!res) return false;
    // Never wipe cached working transport on timeouts, rate limits, or transient 5xx hiccups
    if (res.status === 408 || res.status === 429 || res.status >= 500) return false;
    return res.status === 403 || res.status === 404 || (res.ok && res.rawText.trim() !== '' && res.data === null);
  };

  // 0. Fast path: reuse the last transport known to work for this site (1 single HTTP round-trip)
  if (effectiveCached && !(isMixedContent && !effectiveCached.useProxy)) {
    try {
      const fastRes = await executePluginHttp(
        baseUrl,
        path,
        method,
        apiKey,
        body,
        effectiveCached.useProxy,
        effectiveCached.useRestRoute,
        defaultTimeout
      );
      if (effectiveCached.useProxy && (fastRes.status === 404 || fastRes.status === 405)) {
        proxyUnavailable = true;
        siteTransportCache.delete(baseUrl);
      } else if (isValidAttempt(fastRes)) {
        attempt = fastRes;
      } else if (shouldInvalidateTransport(fastRes)) {
        siteTransportCache.delete(baseUrl);
        attempt = fastRes;
      } else {
        // Real API response or transient 5xx/429 -> return without triggering a probe storm
        attempt = fastRes;
      }
    } catch (err) {
      // Keep siteTransportCache intact on transient timeouts/network blips so the next poll stays on the fast path
      transportErr = err;
    }
  }

  // 1. Try direct browser fetch (unless http:// on https:// page or we already have an attempt)
  if (!isMixedContent && !attempt && (!effectiveCached || effectiveCached.useProxy)) {
    try {
      const directRes = await executePluginHttp(baseUrl, path, method, apiKey, body, false, false, probeTimeout);
      attempt = directRes;
      if (isValidAttempt(directRes)) {
        siteTransportCache.set(baseUrl, { useProxy: false, useRestRoute: false });
      }
    } catch (err) {
      transportErr = err;
    }
  }

  // 2. Fallback to Express /api/plugin-proxy ONLY when a backend proxy is available (never on GitHub Pages)
  const isProxyMissingError = (res: { status: number; rawText: string; data: any }) =>
    res.status === 405 || (res.status === 404 && !res.data);

  const isTimeoutTransportErr =
    transportErr?.name === 'AbortError' ||
    transportErr?.name === 'TimeoutError' ||
    /aborted|timed?\s*out/i.test(String(transportErr?.message || ''));

  const needsProxyRetry =
    !proxyUnavailable &&
    (!attempt ||
      (attempt.ok && attempt.rawText.trim() !== '' && attempt.data === null) ||
      attempt.status === 403 ||
      attempt.status === 404) &&
    (method === 'GET' ||
      attempt !== null ||
      isMixedContent ||
      !isTimeoutTransportErr);

  if (needsProxyRetry) {
    try {
      const proxyRes = await executePluginHttp(baseUrl, path, method, apiKey, body, true, false, defaultTimeout);
      if (isProxyMissingError(proxyRes)) {
        // Remember that this host has no Express proxy so we never fire 405/404 again
        proxyUnavailable = true;
      } else if (isValidAttempt(proxyRes)) {
        attempt = proxyRes;
        siteTransportCache.set(baseUrl, { useProxy: true, useRestRoute: false });
      } else if (proxyRes.status === 404 || (proxyRes.ok && proxyRes.data === null)) {
        // 3. Fallback for WordPress Plain Permalinks (?rest_route=/aibd/v1/...)
        const restRouteRes = await executePluginHttp(baseUrl, path, method, apiKey, body, true, true, defaultTimeout);
        if (isProxyMissingError(restRouteRes)) {
          proxyUnavailable = true;
        } else if (isValidAttempt(restRouteRes)) {
          attempt = restRouteRes;
          siteTransportCache.set(baseUrl, { useProxy: true, useRestRoute: true });
        } else if (!attempt) {
          attempt = proxyRes;
        }
      } else if (!attempt || transportErr) {
        attempt = proxyRes;
      }
    } catch (proxyErr) {
      if (!attempt && !transportErr) {
        transportErr = proxyErr;
      }
    }
  }

  // 4. Direct ?rest_route= fallback ONLY when WordPress actually returned 404 or non-JSON HTML (never on POST timeout)
  const shouldTryDirectRestRoute =
    !isMixedContent &&
    attempt !== null &&
    (attempt.status === 404 || (attempt.ok && attempt.rawText.trim() !== '' && attempt.data === null));

  if (shouldTryDirectRestRoute) {
    try {
      const directRestRes = await executePluginHttp(baseUrl, path, method, apiKey, body, false, true, probeTimeout);
      if (isValidAttempt(directRestRes)) {
        attempt = directRestRes;
        siteTransportCache.set(baseUrl, { useProxy: false, useRestRoute: true });
      }
    } catch {
      /* ignore fallback error and let original attempt/error propagate */
    }
  }

  if (!attempt) {
    const msg = formatPluginFetchError(transportErr, 'ওয়েবসাইটে সংযোগ করা যায়নি (URL বা সার্ভার চেক করুন)');
    lastPluginError = msg;
    throw new Error(msg);
  }

  const { ok, status, rawText, data } = attempt;
  if (!ok) {
    let cleanedRaw = '';
    if (rawText) {
      const stripped = rawText.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      // Deduplicate repeated nginx/apache titles like "405 Not Allowed 405 Not Allowed"
      const parts = stripped.split(/(?<=\b(?:Allowed|Found|Forbidden|Error|Gateway|Unavailable|Timeout))\s+/i);
      const uniqueParts = Array.from(new Set(parts.map((p) => p.trim()).filter(Boolean)));
      cleanedRaw = uniqueParts.join(' ').slice(0, 140);
    }
    const msg =
      (data && (data.message || data.error)) ||
      cleanedRaw ||
      `HTTP ${status}`;
    lastPluginError = msg;
    throw new Error(msg);
  }

  if (rawText.trim() !== '' && data === null) {
    const msg = 'প্লাগইন থেকে সঠিক JSON ডাটা আসেনি (URL বা প্লাগইন সক্রিয় আছে কিনা দেখুন)';
    lastPluginError = msg;
    throw new Error(msg);
  }

  if (
    data &&
    typeof data === 'object' &&
    data.success === false &&
    !(Array.isArray(data.orders) && data.orders.length > 0)
  ) {
    const msg =
      data.message ||
      data.error ||
      (Array.isArray(data.errors) && data.errors.length ? data.errors.join(' | ') : '') ||
      'WooCommerce প্লাগইন অপারেশন ব্যর্থ হয়েছে';
    lastPluginError = msg;
    throw new Error(msg);
  }
  return data;
};

const isTransientNetworkError = (err: any): boolean => {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    err?.name === 'AbortError' ||
    err?.name === 'TimeoutError' ||
    /timeout|timed?\s*out|সাড়া দিতে দেরি|সংযোগ করা যায়নি|failed to fetch|network|fetch failed|econnreset|socket|http\s*(502|503|504)\b/.test(
      msg
    )
  );
};

// Wrapper with a single automatic retry on transient network hiccups for read-only GET requests
const pluginFetchWithRetry = async (
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'GET',
  body?: any,
  siteOverride?: PluginSiteConfig
): Promise<any> => {
  try {
    return await pluginFetch(path, method, body, siteOverride);
  } catch (err: any) {
    if (method === 'GET' && !isHardAuthOrConfigError(err) && isTransientNetworkError(err)) {
      await delayMs(350);
      return pluginFetch(path, method, body, siteOverride);
    }
    throw err;
  }
};

/** Last invoice list pushed to each site, so we only push when something changed. */
const syncedInvoiceHash = new Map<string, string>();

/**
 * Pushes the app's Main Products + invoice words to every connected plugin, so the plugin
 * (and orders sent from the plugin screen) use exactly the same invoice words as the app.
 */
export const pluginSyncInvoiceMap = async (
  groups: CustomProductGroup[] = getCustomProductGroups(),
  force = false
): Promise<void> => {
  const sites = getActivePluginSites();
  if (sites.length === 0) return;
  let hasStored = false;
  try {
    hasStored = localStorage.getItem('aibd_custom_product_groups') !== null;
  } catch {
    /* ignore */
  }
  // never wipe the plugin's list with an empty list the user never saved
  if ((!groups || groups.length === 0) && !hasStored) return;

  const payload = (groups || []).map((g) => ({
    id: g.id,
    name: g.name,
    invoice: g.invoice || '',
    subNames: g.subNames || [],
  }));
  const hash = JSON.stringify(payload);
  await Promise.allSettled(
    sites.map(async (site) => {
      if (!force && syncedInvoiceHash.get(site.id) === hash) return;
      try {
        await pluginFetch('invoice-map', 'POST', { groups: payload }, site);
        syncedInvoiceHash.set(site.id, hash);
      } catch {
        /* older plugin without /invoice-map: invoices still travel with every send */
      }
    })
  );
};

/** Cache of the last orders fetched (key = siteId::WooCommerce order id) */
const orderCache = new Map<string, Order>();

const parseOptionalNumber = (val: any): number | undefined => {
  if (val === undefined || val === null || val === '') return undefined;
  const cleaned = String(val).replace(/[^0-9.-]/g, '');
  if (!cleaned) return undefined;
  const num = Number(cleaned);
  return isNaN(num) ? undefined : num;
};

export const normalizePluginOrder = (
  raw: any,
  fallback?: Order,
  site?: PluginSiteConfig
): Order => {
  const deliveryAmount = parseOptionalNumber(
    raw?.deliveryAmount ??
      raw?.delivery_amount ??
      raw?.deliveredAmount ??
      raw?.delivered_amount ??
      raw?.collectedAmount ??
      raw?.collected_amount ??
      raw?.steadfast_delivery_amount ??
      raw?.cod_collected ??
      raw?.codCollected ??
      fallback?.deliveryAmount
  );

  const deliveryCharge = parseOptionalNumber(
    raw?.deliveryCharge ??
      raw?.delivery_charge ??
      raw?.courierCharge ??
      raw?.courier_charge ??
      raw?.shippingCharge ??
      raw?.shipping_charge ??
      raw?.shippingTotal ??
      raw?.shipping_total ??
      fallback?.deliveryCharge
  );

  const deliveryStatusRaw =
    raw?.deliveryStatus ?? raw?.delivery_status ?? raw?.courierLabel ?? fallback?.deliveryStatus;
  const deliveryStatus =
    deliveryStatusRaw !== undefined && String(deliveryStatusRaw).trim() !== ''
      ? String(deliveryStatusRaw).trim()
      : undefined;

  const courierStatusRaw =
    raw?.courierStatus ??
    raw?.courier_status ??
    raw?.steadfast_status ??
    fallback?.courierStatus;
  const courierStatus =
    courierStatusRaw !== undefined && String(courierStatusRaw).trim() !== ''
      ? String(courierStatusRaw).trim()
      : undefined;

  const trackingRaw =
    raw?.trackingCode ??
    raw?.tracking_code ??
    raw?.steadfast_tracking_code ??
    raw?.steadfast_consignment_id ??
    raw?.courier_tracking_code ??
    raw?.consignmentId ??
    raw?.consignment_id ??
    raw?.courier_id ??
    fallback?.trackingCode;
  const trackingCode =
    trackingRaw !== undefined && String(trackingRaw).trim() !== ''
      ? String(trackingRaw).trim()
      : undefined;

  const steadfastRaw =
    raw?.steadfastStatus ??
    raw?.courier_action ??
    raw?.steadfast_action ??
    fallback?.steadfastStatus;

  const courierTabRaw =
    raw?.courierTab ??
    raw?.courier_tab ??
    raw?.steadfast_tab ??
    (raw?.today_entry === true || raw?.is_today_entry === true
      ? 'today_entry'
      : raw?.ready_to_delivery === true ||
        raw?.is_ready_to_delivery === true ||
        raw?.ready_for_delivery === true
      ? 'ready_to_delivery'
      : fallback?.courierTab);

  const steadfastSentAtRaw =
    raw?.steadfastSentAt ??
    raw?.steadfast_sent_at ??
    raw?.courier_sent_at ??
    raw?.entry_date ??
    fallback?.steadfastSentAt;

  const amountVal = parseOptionalNumber(raw?.amount ?? raw?.cod ?? raw?.total);
  const finalAmount = amountVal !== undefined ? amountVal : fallback?.amount ?? 0;
  const rawIdStr = String(raw?.id ?? fallback?.id ?? '');
  const numericFromId =
    !/^inv[-_]/i.test(rawIdStr) ? Number(rawIdStr.replace(/\D/g, '')) || undefined : undefined;
  const resolvedRowIndex =
    Number(raw?.rowIndex ?? raw?.wooId ?? raw?.woo_id ?? raw?.order_id ?? fallback?.rowIndex) ||
    numericFromId;

  const rawStatusStr = String(raw?.status ?? raw?.order_status ?? fallback?.status ?? '').trim();
  const rawStatusNorm = rawStatusStr.toLowerCase().replace(/[\s_-]+/g, '');
  const rawWooStatus = String(
    raw?.wooStatus ?? raw?.woo_status ?? raw?.wc_status ?? (fallback as any)?.wooStatus ?? ''
  )
    .trim()
    .replace(/^wc-/i, '')
    .toLowerCase();

  let resolvedStatus = rawStatusStr || 'Pending';
  if (rawStatusNorm.includes('autosave')) {
    if (rawWooStatus === 'completed' || rawWooStatus === 'complete') resolvedStatus = 'Complete';
    else if (rawWooStatus === 'cancelled' || rawWooStatus === 'cancel') resolvedStatus = 'Cancel';
    else if (rawWooStatus === 'on-hold' || rawWooStatus === 'hold') resolvedStatus = 'Hold';
    else if (rawWooStatus === 'pending') resolvedStatus = 'Pending';
    else resolvedStatus = 'Procecing';
  } else if (
    rawStatusNorm.includes('incomp') &&
    (rawWooStatus === 'processing' || rawWooStatus === 'procecing')
  ) {
    resolvedStatus = 'Procecing';
  }

  return applyOrderProductOverride({
    ...(fallback || {}),
    ...(raw || {}),
    id: rawIdStr,
    customerName: String(raw?.customerName ?? raw?.customer ?? raw?.name ?? fallback?.customerName ?? ''),
    customerPhone: String(raw?.customerPhone ?? raw?.phone ?? raw?.number ?? fallback?.customerPhone ?? ''),
    customerAddress: String(raw?.customerAddress ?? raw?.address ?? fallback?.customerAddress ?? ''),
    product: String(raw?.product ?? raw?.productName ?? raw?.product_name ?? fallback?.product ?? ''),
    variant: raw?.variant ?? raw?.selected_product ?? fallback?.variant ?? 'No Sellect',
    source: String(raw?.source ?? fallback?.source ?? 'Website'),
    amount: finalAmount,
    total: parseOptionalNumber(raw?.total) ?? finalAmount,
    quantity: parseOptionalNumber(raw?.quantity ?? raw?.qty) ?? fallback?.quantity ?? 1,
    status: resolvedStatus as any,
    notes: raw?.notes ?? raw?.note ?? raw?.customer_note ?? fallback?.notes,
    image: raw?.image ?? fallback?.image,
    trackingCode,
    courierStatus,
    steadfastStatus:
      steadfastRaw !== undefined && String(steadfastRaw).trim() !== ''
        ? String(steadfastRaw).trim()
        : trackingCode
        ? 'send to steadfast'
        : 'No Sellect',
    courierTab: courierTabRaw ? String(courierTabRaw).trim() : undefined,
    steadfastSentAt: steadfastSentAtRaw ? String(steadfastSentAtRaw).trim() : undefined,
    deliveryStatus,
    // the plugin only knows amounts after the courier reports them (webhook); until then show "not updated"
    deliveryAmount: raw?.amountsKnown === false ? undefined : deliveryAmount,
    deliveryCharge: raw?.amountsKnown === false ? undefined : deliveryCharge,
    codSent: parseOptionalNumber(raw?.codSent) ?? fallback?.codSent,
    amountsKnown: raw?.amountsKnown ?? fallback?.amountsKnown,
    trackingMsg: raw?.trackingMsg ?? fallback?.trackingMsg,
    sfUpdated: raw?.sfUpdated ?? fallback?.sfUpdated,
    courierName: raw?.courierName ?? fallback?.courierName,
    courierLabel: raw?.courierLabel ?? fallback?.courierLabel,
    courierInvoice: String(raw?.courierInvoice ?? fallback?.courierInvoice ?? '').trim() || undefined,
    invoiceWord: String(raw?.invoiceWord ?? fallback?.invoiceWord ?? '').trim() || undefined,
    invoiceSent: String(raw?.invoiceSent ?? fallback?.invoiceSent ?? '').trim() || undefined,
    pluginSiteId: site?.id || raw?.pluginSiteId || fallback?.pluginSiteId,
    pluginSiteUrl: site?.url || raw?.pluginSiteUrl || fallback?.pluginSiteUrl,
    pluginSiteName: site?.name || raw?.pluginSiteName || fallback?.pluginSiteName,
    columnG: raw?.columnG ?? raw?.col_g ?? fallback?.columnG,
    date: String(raw?.date ?? fallback?.date ?? ''),
    rawDate: raw?.rawDate ?? raw?.date ?? fallback?.rawDate,
    rowIndex: resolvedRowIndex,
  });
};

const getCacheKey = (siteId: string | undefined, wooId: number) => `${siteId || 'site-1'}::${wooId}`;

const remember = (o: Order) => {
  if (o && o.rowIndex) {
    orderCache.set(getCacheKey(o.pluginSiteId, Number(o.rowIndex)), o);
  }
};

const rawKey = (raw: any): string => String(raw?.orderId ?? raw?.rowIndex ?? raw?.id ?? '');

const getOrderSortTimestamp = (order: any): number => {
  const rawTs = Number(order?.ts);
  if (Number.isFinite(rawTs) && rawTs > 0) {
    return rawTs < 1e12 ? rawTs * 1000 : rawTs;
  }
  const dt = getOrderCalendarDateObj(order || {});
  return dt ? dt.getTime() : 0;
};

const sortOrders = (arr: Order[]): Order[] =>
  arr.sort((a: any, b: any) => {
    const ba = a.isBackup ? 1 : 0;
    const bb = b.isBackup ? 1 : 0;
    if (ba !== bb) return ba - bb; // imported backup orders stay after the website orders, like before
    const diff = getOrderSortTimestamp(b) - getOrderSortTimestamp(a);
    if (diff !== 0) return diff;
    return (Number(b.rowIndex) || 0) - (Number(a.rowIndex) || 0);
  });

const buildState = (
  site: PluginSiteConfig,
  rows: any[],
  cursor: number,
  bk: string,
  token: string,
  totalPages: number = 1
): SiteState => {
  const map = new Map<string, Order>();
  const sig = new Map<string, string>();
  rows.forEach((raw) => {
    const k = rawKey(raw);
    if (!k) return;
    sig.set(k, JSON.stringify(raw));
    map.set(k, normalizePluginOrder(raw, undefined, site));
  });
  const now = Date.now();
  return {
    map,
    sig,
    list: sortOrders(Array.from(map.values())),
    cursor,
    bk,
    token,
    lastReconcileAt: now,
    totalPages: Math.max(1, totalPages),
    nextSweepPage: 2,
    lastSweepAt: now,
  };
};

const extractOrdersPayload = (payload: any): any[] => {
  if (Array.isArray(payload?.orders)) return payload.orders;
  if (Array.isArray(payload?.data?.orders)) return payload.data.orders;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload)) return payload;
  return [];
};

/**
 * Fast cold-start read: returns page 1 (newest 500 orders) IMMEDIATELY so the app connects & renders in ~1s.
 * When `progressive` is true and pages > 1, older pages 2..N backfill quietly in the background.
 */
const fetchAllSiteOrders = async (
  site: PluginSiteConfig,
  progressive = false
): Promise<SiteState> => {
  const first = await pluginFetch(`orders?page=1&per=500`, 'GET', undefined, site);
  let rows: any[] = extractOrdersPayload(first).slice();
  const pages = Number(first?.pages ?? first?.data?.pages) || 1;
  const cursor = Number(first?.cursor ?? first?.data?.cursor) || 0;
  const bk = String(first?.bk ?? first?.data?.bk ?? '');
  const token = String(first?.token ?? first?.data?.token ?? '');

  if (progressive && pages > 1) {
    const partialState = buildState(site, rows, cursor, bk, token, pages);
    partialState.isBackfilling = true;

    // Backfill older pages quietly in the background without blocking initial connection
    (async () => {
      try {
        for (let p = 2; p <= pages; p += 3) {
          if (siteStates.get(getSiteCacheKey(site)) !== partialState) return; // replaced by a newer full read
          const batch: Promise<any>[] = [];
          for (let q = p; q < p + 3 && q <= pages; q++) {
            batch.push(pluginFetch(`orders?page=${q}&per=500`, 'GET', undefined, site));
          }
          const got = await Promise.allSettled(batch);
          let added = false;
          got.forEach((res) => {
            if (res.status !== 'fulfilled') return;
            const pageRows = extractOrdersPayload(res.value);
            pageRows.forEach((raw) => {
              const k = rawKey(raw);
              if (!k || partialState.map.has(k)) return;
              partialState.sig.set(k, JSON.stringify(raw));
              partialState.map.set(k, normalizePluginOrder(raw, undefined, site));
              added = true;
            });
          });
          if (added) {
            partialState.list = sortOrders(Array.from(partialState.map.values()));
            partialState.dirty = true;
          }
        }
      } finally {
        if (siteStates.get(getSiteCacheKey(site)) === partialState) {
          partialState.isBackfilling = false;
          partialState.dirty = true;
          const prevStatus = siteSyncStatusMap.get(site.id);
          if (prevStatus && prevStatus.ok) {
            siteSyncStatusMap.set(site.id, {
              ...prevStatus,
              orderCount: partialState.list.length,
              checkedAt: Date.now(),
            });
            emitSiteSyncStatuses();
          }
        }
      }
    })();

    return partialState;
  }

  for (let p = 2; p <= pages; p += 3) {
    const batch: Promise<any>[] = [];
    for (let q = p; q < p + 3 && q <= pages; q++) {
      batch.push(pluginFetch(`orders?page=${q}&per=500`, 'GET', undefined, site));
    }
    const got = await Promise.all(batch);
    got.forEach((d) => {
      rows = rows.concat(extractOrdersPayload(d));
    });
  }
  return buildState(site, rows, cursor, bk, token, pages);
};

/**
 * Bring one site up to date.
 * First time it loads page 1 immediately (progressive backfill for older pages); after that only delta changes.
 * Returns the site's orders and whether anything really changed.
 */
const syncSiteOrdersOnce = async (
  site: PluginSiteConfig,
  force: boolean
): Promise<{ orders: Order[]; changed: boolean }> => {
  const key = getSiteCacheKey(site);
  let st = siteStates.get(key);

  // Never hammer WordPress hosting with background polling while a user edit/update/delete is running
  if (!force && st && isPluginMutationActive()) {
    return { orders: st.list, changed: false };
  }

  const full = async (progressive: boolean) => {
    const fresh = await fetchAllSiteOrders(site, progressive);
    siteStates.set(key, fresh);
    return { orders: fresh.list, changed: true };
  };

  if (force || !st) return full(!force);

  const applyRows = (rows: any[]): boolean => {
    let anyRowChanged = false;
    rows.forEach((raw) => {
      const k = rawKey(raw);
      if (!k) return;
      const js = JSON.stringify(raw);
      if (st!.sig.get(k) === js) return;
      st!.sig.set(k, js);
      st!.map.set(k, normalizePluginOrder(raw, undefined, site));
      anyRowChanged = true;
    });
    return anyRowChanged;
  };

  const reconcileRecent = async (): Promise<boolean> => {
    st!.lastReconcileAt = Date.now();
    try {
      const recent = await pluginFetch('orders?page=1&per=100', 'GET', undefined, site);
      const recentRows = extractOrdersPayload(recent);
      const recentCursor = Number(recent?.cursor ?? recent?.data?.cursor) || 0;
      if (recentCursor > st!.cursor) st!.cursor = recentCursor;
      return recentRows.length > 0 ? applyRows(recentRows) : false;
    } catch {
      return false;
    }
  };

  const sweepOlderPage = async (): Promise<boolean> => {
    if ((st!.totalPages || 1) <= 1 || Date.now() - (st!.lastSweepAt || 0) <= 60000) return false;
    st!.lastSweepAt = Date.now();
    const targetPage = st!.nextSweepPage >= 2 && st!.nextSweepPage <= st!.totalPages ? st!.nextSweepPage : 2;
    st!.nextSweepPage = targetPage >= st!.totalPages ? 2 : targetPage + 1;
    try {
      const res = await pluginFetch(`orders?page=${targetPage}&per=500`, 'GET', undefined, site);
      const rows = extractOrdersPayload(res);
      const reportedPages = Number(res?.pages ?? res?.data?.pages) || st!.totalPages;
      if (reportedPages >= 1) st!.totalPages = reportedPages;
      return rows.length > 0 ? applyRows(rows) : false;
    } catch {
      return false;
    }
  };

  // The two safety-net checks (newest 100 orders / one older page) are big downloads: they run in the
  // background so a poll never waits for them. A change they find is reported on the very next poll.
  const kickBackground = () => {
    if (st!.bgBusy || isPluginMutationActive()) return;
    const due = Date.now() - (st!.lastReconcileAt || 0) > 15000;
    st!.bgBusy = true;
    (due ? reconcileRecent() : sweepOlderPage())
      .then((ch) => {
        if (ch) {
          st!.list = sortOrders(Array.from(st!.map.values()));
          st!.dirty = true;
        }
      })
      .catch(() => {})
      .finally(() => {
        st!.bgBusy = false;
      });
  };

  // Plugin with delta support: ask only for what changed (with a small overlap so same-second writes never slip through)
  if (st.cursor) {
    let changed = false;
    let guard = 0;
    let sinceCursor = Math.max(0, st.cursor - 5);
    for (;;) {
      const d = await pluginFetch(`orders?since=${sinceCursor}`, 'GET', undefined, site);
      if (!d || !Array.isArray(d.orders) || d.cursor === undefined) return full(false); // plugin answered with a full list
      if (String(d.bk ?? '') !== st.bk) return full(false); // backup rows changed: rare, one full read
      if (applyRows(d.orders as any[])) changed = true;
      ((d.deleted as any[]) || []).forEach((id) => {
        const k = String(id);
        if (st!.map.delete(k)) {
          st!.sig.delete(k);
          changed = true;
        }
      });
      const nextCursor = Number(d.cursor) || st.cursor;
      st.cursor = Math.max(st.cursor, nextCursor);
      sinceCursor = nextCursor;
      if (!d.more || ++guard > 50) break;
    }

    // Safety net for edits that bypassed the cursor: checked in the background, never blocks this poll
    if (st.dirty) {
      st.dirty = false;
      changed = true;
    }
    kickBackground();

    if (changed) st.list = sortOrders(Array.from(st.map.values()));
    return { orders: st.list, changed };
  }

  // Older plugin (no delta): small "ping", download everything only when it changed
  let token = '';
  try {
    const p = await pluginFetch('ping', 'GET', undefined, site);
    token = String(p?.token || '');
    if (p?.cursor) return full(false); // the plugin finished building its index: switch to the fast "changes only" mode
  } catch {
    /* no ping -> always download */
  }
  if (token && st.token === token) {
    // Even if ping token looks unchanged (cached host or hook gap), reconcile newest 100 orders every 4s
    let changed = false;
    if (st.dirty) {
      st.dirty = false;
      changed = true;
    }
    kickBackground();
    return { orders: st.list, changed };
  }
  const fresh = await fetchAllSiteOrders(site);
  if (!fresh.token) fresh.token = token;
  siteStates.set(key, fresh);
  return { orders: fresh.list, changed: true };
};

const syncSiteOrders = async (
  site: PluginSiteConfig,
  force: boolean
): Promise<{ orders: Order[]; changed: boolean }> => {
  try {
    return await syncSiteOrdersOnce(site, force);
  } catch (err) {
    if (!isTransientSyncError(err)) throw err;
    await delayMs(400);
    return syncSiteOrdersOnce(site, force);
  }
};

export const pluginTestSite = async (site: PluginSiteConfig): Promise<SiteSyncStatus> => {
  const normalizedSite: PluginSiteConfig = {
    id: site.id || 'site-test',
    name: (site.name || '').trim(),
    url: normalizeSiteUrl(site.url || ''),
    key: String(site.key || '').trim(),
  };
  const checkedAt = Date.now();
  try {
    const r = await fetchAllSiteOrders(normalizedSite);
    siteStates.set(getSiteCacheKey(normalizedSite), r);
    siteFailureCounts.set(normalizedSite.id, 0);
    const status: SiteSyncStatus = {
      siteId: normalizedSite.id,
      name: normalizedSite.name || normalizedSite.url,
      url: normalizedSite.url,
      ok: true,
      orderCount: r.list.length,
      checkedAt,
    };
    siteSyncStatusMap.set(normalizedSite.id, status);
    emitSiteSyncStatuses();
    return status;
  } catch (err: any) {
    const status: SiteSyncStatus = {
      siteId: normalizedSite.id,
      name: normalizedSite.name || normalizedSite.url,
      url: normalizedSite.url,
      ok: false,
      orderCount: 0,
      error: err?.message || 'সংযোগ ব্যর্থ হয়েছে',
      checkedAt,
    };
    siteSyncStatusMap.set(normalizedSite.id, status);
    emitSiteSyncStatuses();
    return status;
  }
};

let lastMergedOrders: Order[] = [];
let lastSitesSignature = '';

export const pluginGetOrders = async (
  forceRefresh = false
): Promise<{
  orders: Order[];
  tabName: string;
  changed: boolean;
  siteStatuses: SiteSyncStatus[];
  siteErrors: Array<{ siteId: string; name: string; url: string; error: string }>;
  isBackfilling?: boolean;
}> => {
  const sites = getActivePluginSites();
  if (sites.length === 0) {
    siteSyncStatusMap.clear();
    emitSiteSyncStatuses();
    return { orders: [], tabName: 'WooCommerce', changed: true, siteStatuses: [], siteErrors: [] };
  }

  const activeSiteIds = new Set(sites.map((s) => s.id));
  Array.from(siteSyncStatusMap.keys()).forEach((id) => {
    if (!activeSiteIds.has(id)) {
      siteSyncStatusMap.delete(id);
      siteFailureCounts.delete(id);
      sitePollNextTryAt.delete(id);
    }
  });

  const nowStart = Date.now();
  const results = await Promise.allSettled(
    sites.map((site) => {
      if (!forceRefresh) {
        const nextTry = sitePollNextTryAt.get(site.id) || 0;
        const cached = siteStates.get(getSiteCacheKey(site));
        if (cached && nowStart < nextTry) {
          return Promise.resolve({ orders: cached.list, changed: false });
        }
      }
      return syncSiteOrders(site, forceRefresh);
    })
  );

  const mergedOrders: Order[] = [];
  const siteStatuses: SiteSyncStatus[] = [];
  const siteErrors: Array<{ siteId: string; name: string; url: string; error: string }> = [];
  let firstHardErr: any = null;
  let anyChanged = false;
  let statusChanged = false;
  const now = Date.now();

  results.forEach((r, idx) => {
    const site = sites[idx];
    const displayName = site.name?.trim() || site.url;
    const prevStatus = siteSyncStatusMap.get(site.id);
    if (r.status === 'fulfilled') {
      siteFailureCounts.set(site.id, 0);
      sitePollNextTryAt.delete(site.id);
      mergedOrders.push(...r.value.orders);
      if (r.value.changed) anyChanged = true;
      const st: SiteSyncStatus = {
        siteId: site.id,
        name: displayName,
        url: site.url,
        ok: true,
        orderCount: r.value.orders.length,
        checkedAt: now,
      };
      if (!prevStatus || prevStatus.ok !== st.ok || prevStatus.orderCount !== st.orderCount || prevStatus.error) {
        statusChanged = true;
      }
      siteStatuses.push(st);
      siteSyncStatusMap.set(site.id, st);
    } else {
      const failCount = (siteFailureCounts.get(site.id) || 0) + 1;
      siteFailureCounts.set(site.id, failCount);
      const errMsg = formatPluginFetchError(r.reason, 'সংযোগ ব্যর্থ হয়েছে');
      const isHardErr = isHardAuthOrConfigError(r.reason);
      if (!isHardErr) {
        const backoffMs = Math.min(30000, 5000 * Math.pow(2, Math.min(failCount - 1, 3)));
        sitePollNextTryAt.set(site.id, now + backoffMs);
      }
      // Keep previously cached orders for this site if a transient poll fails
      const cachedState = siteStates.get(getSiteCacheKey(site));
      const cachedList = cachedState?.list || [];
      if (cachedList.length > 0) {
        mergedOrders.push(...cachedList);
      }

      // Suppress transient errors so the app retries silently in the background without flashing disconnected
      const shouldSuppressError =
        !isHardErr &&
        ((cachedList.length > 0 && failCount < 8) ||
          (!forceRefresh && cachedList.length === 0 && failCount < 5));

      if (shouldSuppressError) {
        const st: SiteSyncStatus = {
          siteId: site.id,
          name: displayName,
          url: site.url,
          ok: true,
          orderCount: cachedList.length,
          checkedAt: prevStatus?.checkedAt || now,
        };
        if (prevStatus && (!prevStatus.ok || prevStatus.error)) {
          statusChanged = true;
        }
        siteStatuses.push(st);
        siteSyncStatusMap.set(site.id, st);
        return;
      }

      if (!firstHardErr) firstHardErr = r.reason;
      const st: SiteSyncStatus = {
        siteId: site.id,
        name: displayName,
        url: site.url,
        ok: false,
        orderCount: cachedList.length,
        error: errMsg,
        checkedAt: now,
      };
      if (
        !prevStatus ||
        prevStatus.ok !== st.ok ||
        prevStatus.orderCount !== st.orderCount ||
        prevStatus.error !== st.error
      ) {
        statusChanged = true;
      }
      siteStatuses.push(st);
      siteSyncStatusMap.set(site.id, st);
      siteErrors.push({ siteId: site.id, name: displayName, url: site.url, error: errMsg });
    }
  });

  if (mergedOrders.length === 0 && firstHardErr && siteErrors.length === sites.length) {
    emitSiteSyncStatuses();
    throw firstHardErr;
  }

  // Sort merged orders globally across ALL connected websites so newest orders from every site appear first
  sortOrders(mergedOrders);

  // the sites list itself (added / removed / edited site) also counts as a change
  const sitesSig = sites.map((s) => getSiteCacheKey(s)).join('|');
  if (sitesSig !== lastSitesSignature) {
    lastSitesSignature = sitesSig;
    anyChanged = true;
  }

  // Status badges only need a refresh when something changed (avoids re-rendering the app every few seconds)
  if (anyChanged || forceRefresh || statusChanged) emitSiteSyncStatuses();

  if (anyChanged || forceRefresh) {
    orderCache.clear();
    mergedOrders.forEach(remember);
    lastMergedOrders = mergedOrders;
  }
  const anyBackfilling = sites.some((s) => Boolean(siteStates.get(getSiteCacheKey(s))?.isBackfilling));
  return {
    orders: anyChanged || forceRefresh ? mergedOrders : lastMergedOrders,
    tabName: sites.length > 1 ? `WooCommerce (${sites.length})` : 'WooCommerce',
    changed: anyChanged || forceRefresh,
    siteStatuses,
    siteErrors,
    isBackfilling: anyBackfilling,
  };
};

const resolveWooId = (payload: any): { wooId: number; site: PluginSiteConfig; cached?: Order } => {
  const site = getSiteForOrder(payload);
  const hasExplicitSite = Boolean(
    String(payload?.pluginSiteId || '').trim() || String(payload?.pluginSiteUrl || '').trim()
  );

  const direct = Number(
    payload?.wooId || payload?.woo_id || payload?.rowIndex || payload?.row_number || payload?.row || 0
  );
  if (direct > 0) {
    const directCached = orderCache.get(getCacheKey(site.id, direct));
    if (directCached || hasExplicitSite) {
      return { wooId: direct, site, cached: directCached };
    }
  }

  const rawOrderId = String(payload?.orderId || payload?.id || payload?.trackingId || '').trim();
  if (rawOrderId) {
    let matchedById: Order | undefined;
    orderCache.forEach((o) => {
      if (matchedById) return;
      if (hasExplicitSite && o.pluginSiteId && o.pluginSiteId !== site.id) return;
      if (String(o.id || '').trim() === rawOrderId) {
        matchedById = o;
      }
    });
    if (matchedById && matchedById.rowIndex) {
      return {
        wooId: Number(matchedById.rowIndex),
        site: getSiteForOrder(matchedById),
        cached: matchedById,
      };
    }
  }

  const phone = String(payload?.number || payload?.phone || payload?.customerPhone || '').trim();
  const date = String(payload?.date || payload?.rawDate || '').trim();
  if (phone) {
    let foundOrder: Order | undefined;
    orderCache.forEach((o) => {
      if (foundOrder) return;
      if (hasExplicitSite && o.pluginSiteId && o.pluginSiteId !== site.id) return;
      if (String(o.customerPhone || '').trim() === phone && (!date || String(o.rawDate || o.date || '') === date)) {
        foundOrder = o;
      }
    });
    if (foundOrder && foundOrder.rowIndex) {
      return { wooId: Number(foundOrder.rowIndex), site: getSiteForOrder(foundOrder), cached: foundOrder };
    }
  }

  const idDigits =
    rawOrderId && !/^inv[-_]/i.test(rawOrderId)
      ? Number(rawOrderId.replace(/\D/g, ''))
      : 0;
  const resolvedId = direct || idDigits || 0;
  return { wooId: resolvedId, site, cached: orderCache.get(getCacheKey(site.id, resolvedId)) };
};

/** Update an order from the app's "order card" payload (always forwards explicit edits). */
export const pluginUpdateFromCard = async (payload: any) => {
  const { wooId, site, cached } = resolveWooId(payload);
  if (!wooId) throw new Error('WooCommerce অর্ডার আইডি পাওয়া যায়নি');

  const explicitSet = new Set<string>(
    Array.isArray(payload._explicitFields) ? payload._explicitFields : []
  );
  const isExplicit = (...keys: string[]) => keys.some((k) => explicitSet.has(k));

  const d: Record<string, any> = {};
  const set = (key: string, val: any, cur: any, forceSend = false) => {
    if (val === undefined || val === null) return;
    if (forceSend || !cached || String(val).trim() !== String(cur ?? '').trim()) {
      d[key] = val;
    }
  };

  const name = payload.name ?? payload.customerName;
  const phone = payload.number ?? payload.phone ?? payload.customerPhone;
  const addr = payload.address ?? payload.customerAddress;
  const price = payload.price ?? payload.amount;
  const qty = payload.quantity ?? payload.orderQuantity ?? payload.qty;
  const product = payload.product ?? payload.productName;
  const variant = payload.productSelect ?? payload.variant;
  const source = payload.orderSource ?? payload.source;
  const status = payload.orderStatus ?? payload.status;
  const notes = payload.notes ?? payload.note;
  const image = payload.image;
  const courierStatus = payload.courierStatus ?? payload.courier_status;
  const steadfastAction = payload.columnMValue ?? payload.steadfastStatus ?? payload.courier_action;
  const deliveryAmount = parseOptionalNumber(payload.deliveryAmount ?? payload.delivery_amount);
  const deliveryCharge = parseOptionalNumber(payload.deliveryCharge ?? payload.delivery_charge);

  set('name', name, cached?.customerName, isExplicit('name', 'customerName'));
  set('phone', phone, cached?.customerPhone, isExplicit('number', 'phone', 'customerPhone'));
  set('address', addr, cached?.customerAddress, isExplicit('address', 'customerAddress'));

  if (
    price !== undefined &&
    (isExplicit('price', 'amount') || !cached || Number(price) !== Number(cached?.amount ?? NaN))
  ) {
    d.amount = Number(price);
  }
  if (
    qty !== undefined &&
    (isExplicit('quantity', 'orderQuantity', 'qty') || !cached || Number(qty) !== Number(cached?.quantity ?? NaN))
  ) {
    d.quantity = Math.max(1, Number(qty) || 1);
  }

  if (product !== undefined && (isExplicit('product', 'productName') || (cached && String(product).trim() !== String(cached.product ?? '').trim()))) {
    d.product = String(product).trim();
  }

  const explicitVariant = isExplicit('productSelect', 'variant');
  const shouldCheckVariant =
    variant !== undefined &&
    (explicitVariant ||
      (!(cached && cached.variant === 'No Sellect' && variant === cached.product) &&
        (cached !== undefined || variant !== 'No Sellect')));
  if (shouldCheckVariant) {
    set('variant', variant, cached?.variant, explicitVariant);
  }

  set('source', source, cached?.source, isExplicit('orderSource', 'source'));

  if (
    status !== undefined &&
    (isExplicit('orderStatus', 'status') || !cached || String(status).trim() !== String(cached?.status ?? '').trim())
  ) {
    d.status = status;
  }

  if (notes !== undefined && (isExplicit('notes', 'note') || (cached && String(notes).trim() !== String(cached.notes ?? '').trim()))) {
    d.notes = String(notes);
  }

  if (image !== undefined && isExplicit('image')) {
    d.image = String(image);
  }

  if (
    courierStatus !== undefined &&
    (isExplicit('courierStatus', 'courier_status') ||
      !cached ||
      String(courierStatus).trim() !== String(cached?.courierStatus ?? '').trim())
  ) {
    d.courier_status = courierStatus;
  }

  if (
    steadfastAction !== undefined &&
    String(steadfastAction).trim() !== '' &&
    (isExplicit('columnMValue', 'steadfastStatus', 'courier_action') ||
      !cached ||
      String(steadfastAction).trim().toLowerCase() !== String(cached?.steadfastStatus ?? '').trim().toLowerCase())
  ) {
    d.steadfast_status = steadfastAction;
    d.courier_action = steadfastAction;
  }

  const trackingCodeVal = payload.trackingCode ?? payload.tracking_code ?? payload.consignment_id;
  if (
    trackingCodeVal !== undefined &&
    String(trackingCodeVal).trim() !== '' &&
    (isExplicit('trackingCode', 'tracking_code') || !cached || String(trackingCodeVal).trim() !== String(cached?.trackingCode ?? '').trim())
  ) {
    d.tracking_code = String(trackingCodeVal).trim();
  }

  const courierNameVal = payload.courierName ?? payload.courier_name;
  if (
    courierNameVal !== undefined &&
    String(courierNameVal).trim() !== '' &&
    (isExplicit('courierName', 'courier_name') || !cached || String(courierNameVal).trim() !== String(cached?.courierName ?? '').trim())
  ) {
    d.courier_name = String(courierNameVal).trim();
  }

  if (
    deliveryAmount !== undefined &&
    (isExplicit('deliveryAmount', 'delivery_amount') || !cached || deliveryAmount !== cached?.deliveryAmount)
  ) {
    d.delivery_amount = deliveryAmount;
  }
  if (
    deliveryCharge !== undefined &&
    (isExplicit('deliveryCharge', 'delivery_charge') || !cached || deliveryCharge !== cached?.deliveryCharge)
  ) {
    d.delivery_charge = deliveryCharge;
  }

  if (Object.keys(d).length === 0) return { success: true, unchanged: true, order: cached };

  let res: any;
  try {
    res = await pluginFetch(`orders/${wooId}`, 'POST', d, site);
  } catch (err: any) {
    const msg = String(err?.message || '');
    if (/404|405|no route|not allowed/i.test(msg)) {
      res = await pluginFetch(`orders/${wooId}`, 'PUT', d, site);
    } else {
      throw err;
    }
  }

  const normalized = res?.order ? normalizePluginOrder(res.order, cached, site) : undefined;
  if (normalized) {
    remember(normalized);
    return { success: true, order: normalized };
  }

  // Keep local cache in sync if plugin didn't return full order object
  if (cached) {
    const patched: Order = {
      ...cached,
      ...(d.name !== undefined ? { customerName: String(d.name) } : {}),
      ...(d.phone !== undefined ? { customerPhone: String(d.phone) } : {}),
      ...(d.address !== undefined ? { customerAddress: String(d.address) } : {}),
      ...(d.amount !== undefined ? { amount: Number(d.amount), total: Number(d.amount) } : {}),
      ...(d.quantity !== undefined ? { quantity: Number(d.quantity) } : {}),
      ...(d.product !== undefined ? { product: String(d.product) } : {}),
      ...(d.variant !== undefined ? { variant: String(d.variant) } : {}),
      ...(d.source !== undefined ? { source: String(d.source) } : {}),
      ...(d.status !== undefined ? { status: d.status as any } : {}),
      ...(d.notes !== undefined ? { notes: String(d.notes) } : {}),
      ...(d.courier_status !== undefined ? { courierStatus: String(d.courier_status) } : {}),
      ...(d.steadfast_status !== undefined ? { steadfastStatus: d.steadfast_status } : {}),
      ...(d.delivery_amount !== undefined ? { deliveryAmount: Number(d.delivery_amount) } : {}),
      ...(d.delivery_charge !== undefined ? { deliveryCharge: Number(d.delivery_charge) } : {}),
    };
    remember(patched);
  }
  return { success: true, order: undefined };
};

export const pluginUndoSteadfast = async (orders: Order | Order[]) => {
  const list = Array.isArray(orders) ? orders : [orders];
  const updatedOrders: Order[] = [];
  const errors: string[] = [];

  beginPluginMutation();
  try {
    for (const o of list) {
      touchPluginMutation();
      const resolved = resolveWooId(o);
      const wooId = resolved.wooId;
      const site = resolved.site;
      if (!wooId) {
        errors.push(`অর্ডার #${o.id} এর WooCommerce আইডি পাওয়া যায়নি`);
        continue;
      }

      let handled = false;
      const attempts: Array<() => Promise<any>> = [
        () => pluginFetch('steadfast/undo', 'POST', { ids: [wooId], id: wooId }, site),
        () => pluginFetch('steadfast/remove', 'POST', { ids: [wooId], id: wooId }, site),
        () =>
          pluginFetch(
            `orders/${wooId}`,
            'POST',
            {
              steadfast_status: 'No Sellect',
              courier_action: 'No Sellect',
              courier_tab: 'ready_to_delivery',
              tracking_code: '',
            },
            site
          ),
      ];

      for (const attempt of attempts) {
        try {
          const res = await attempt();
          const fallback: Order = {
            ...o,
            steadfastStatus: 'No Sellect',
            courierTab: 'ready_to_delivery',
          };
          const norm = res?.order ? normalizePluginOrder(res.order, fallback, site) : fallback;
          remember(norm);
          updatedOrders.push(norm);
          handled = true;
          break;
        } catch (e: any) {
          lastPluginError = e?.message || String(e);
        }
      }

      if (!handled) {
        errors.push(lastPluginError || `অর্ডার #${o.id} স্টেডফাস্ট থেকে সরানো যায়নি`);
      }
    }
  } finally {
    endPluginMutation();
  }

  return {
    success: errors.length === 0 || updatedOrders.length > 0,
    updatedOrders,
    errors,
  };
};

export const pluginSendSteadfast = async (
  orders: Order | Order[],
  action: string = 'send to steadfast',
  courierKey?: string
) => {
  if (/no\s*sel/i.test(action)) {
    return pluginUndoSteadfast(orders);
  }

  const list = Array.isArray(orders) ? orders : [orders];
  const bySite = new Map<string, { site: PluginSiteConfig; ids: number[]; byWooId: Map<number, Order> }>();
  list.forEach((o) => {
    const resolved = resolveWooId(o);
    const id = resolved.wooId;
    if (!id) return;
    const site = resolved.site;
    const entry = bySite.get(site.id) || { site, ids: [] as number[], byWooId: new Map<number, Order>() };
    entry.ids.push(id);
    entry.byWooId.set(id, o);
    bySite.set(site.id, entry);
  });

  if (bySite.size === 0) return { success: false, updatedOrders: [] as Order[], errors: ['অর্ডার আইডি নেই'] };

  let combinedErrors: string[] = [];
  const updatedOrders: Order[] = [];
  let lastRes: any = { success: true };
  const parsedChoice = parsePluginCourierCompositeKey(courierKey || getSelectedCourier() || 'steadfast');
  const rawChosenCourierKey = parsedChoice.courierKey || 'steadfast';
  const targetSiteId = parsedChoice.siteId;

  const groups = getCustomProductGroups();
  beginPluginMutation();
  try {
    try {
      await pluginSyncInvoiceMap(groups);
    } catch {
      // Never block sending parcels to courier if syncing invoice map has a transient hiccup
    }

    const SEND_CHUNK_SIZE = 5;

    for (const { site, ids, byWooId } of bySite.values()) {
      // Preserve exact custom/multi-account key (e.g. steadfast_2) for its owning site;
      // for a different site in a multi-site batch, fall back to the provider key unless no scope was set.
      const siteCourierKey =
        !targetSiteId || targetSiteId === 'all' || site.id === targetSiteId
          ? rawChosenCourierKey
          : toPluginCourierKey(rawChosenCourierKey);

      const chunks: number[][] = [];
      for (let i = 0; i < ids.length; i += SEND_CHUNK_SIZE) {
        chunks.push(ids.slice(i, i + SEND_CHUNK_SIZE));
      }

      for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
        const chunkIds = chunks[cIdx];
        if (cIdx > 0) await delayMs(250);
        touchPluginMutation();
        try {
          const invoicesById: Record<string, string> = {};
          const recipientNamesById: Record<string, string> = {};
          const uniqueInvoices = new Set<string>();
          chunkIds.forEach((wooId) => {
            const orderObj = byWooId.get(wooId);
            if (!orderObj) return;
            const customInv = String(
              (orderObj as any).courierInvoice || getOrderCourierInvoice(orderObj, groups) || ''
            ).trim();
            const effectiveInv = customInv || String(orderObj.id || wooId).replace(/^#/, '').trim();
            if (customInv) {
              invoicesById[String(wooId)] = customInv;
              uniqueInvoices.add(customInv);
            }
            if (effectiveInv) {
              recipientNamesById[String(wooId)] = formatCourierRecipientName(
                orderObj.customerName,
                effectiveInv
              );
            }
          });
          const singleInvoice = uniqueInvoices.size === 1 ? Array.from(uniqueInvoices)[0] : undefined;

          // Generous 60s timeout per 5-order batch so slow WordPress hosting doesn't abort mid-booking
          const res = await pluginFetch(
            'courier/send',
            'POST',
            {
              ids: chunkIds,
              courier: siteCourierKey,
              ...(singleInvoice ? { invoice: singleInvoice } : {}),
              ...(Object.keys(invoicesById).length > 0 ? { invoices: invoicesById } : {}),
              ...(Object.keys(recipientNamesById).length > 0
                ? { recipient_names: recipientNamesById, recipientNames: recipientNamesById }
                : {}),
              append_invoice_to_name: true,
            },
            site,
            60000
          );
          lastRes = res;

          const attachSentInvoice = (norm: Order, rawId: number): Order => {
            const inv = invoicesById[String(rawId)];
            if (inv && !norm.courierInvoice) {
              return { ...norm, courierInvoice: inv };
            }
            return norm;
          };

          if (res?.order) {
            const rawId = Number(res.order.rowIndex ?? res.order.wooId ?? res.order.id ?? 0);
            const norm = attachSentInvoice(normalizePluginOrder(res.order, byWooId.get(rawId), site), rawId);
            remember(norm);
            updatedOrders.push(norm);
          }
          if (Array.isArray(res?.orders)) {
            res.orders.forEach((raw: any) => {
              const rawId = Number(raw?.rowIndex ?? raw?.wooId ?? raw?.id ?? 0);
              const norm = attachSentInvoice(normalizePluginOrder(raw, byWooId.get(rawId), site), rawId);
              remember(norm);
              updatedOrders.push(norm);
            });
          }
          if (Array.isArray(res?.results)) {
            res.results.forEach((item: any) => {
              if (item?.order) {
                const rawId = Number(item.order.rowIndex ?? item.order.wooId ?? item.order.id ?? 0);
                const norm = attachSentInvoice(
                  normalizePluginOrder(item.order, byWooId.get(rawId), site),
                  rawId
                );
                remember(norm);
                updatedOrders.push(norm);
              }
            });
          }
          if (res && Array.isArray(res.errors) && res.errors.length) {
            combinedErrors = [...combinedErrors, ...res.errors];
          }
        } catch (e: any) {
          combinedErrors.push(e?.message || String(e));
        }
      }
    }
  } finally {
    endPluginMutation();
  }

  if (combinedErrors.length) {
    lastPluginError = combinedErrors.join(' | ');
    console.warn('Steadfast:', lastPluginError);
  }
  return {
    ...lastRes,
    success: combinedErrors.length === 0 || updatedOrders.length > 0,
    updatedOrders,
    errors: combinedErrors,
  };
};

const pruneDeletedOrderFromCaches = (site: PluginSiteConfig, wooId: number) => {
  orderCache.delete(getCacheKey(site.id, wooId));
  const stateKey = getSiteCacheKey(site);
  const st = siteStates.get(stateKey);
  if (st) {
    let removed = false;
    const idStr = String(wooId);
    if (st.map.delete(idStr)) {
      st.sig.delete(idStr);
      removed = true;
    } else {
      Array.from(st.map.entries()).forEach(([k, ord]) => {
        if (Number(ord?.rowIndex) === wooId) {
          st.map.delete(k);
          st.sig.delete(k);
          removed = true;
        }
      });
    }
    if (removed) {
      st.list = sortOrders(Array.from(st.map.values()));
    }
  }
};

const verifyOrderDeletedOnSite = async (site: PluginSiteConfig, wooId: number): Promise<boolean> => {
  try {
    const recent = await pluginFetchWithRetry('orders?page=1&per=100', 'GET', undefined, site);
    const list = extractOrdersPayload(recent);
    if (Array.isArray(list)) {
      const stillPresent = list.some((raw: any) => {
        const rid = Number(raw?.rowIndex ?? raw?.wooId ?? raw?.woo_id ?? raw?.order_id ?? raw?.id ?? 0);
        return rid === wooId;
      });
      return !stillPresent;
    }
  } catch (err: any) {
    if (/http\s*404\b|not found/i.test(String(err?.message || ''))) return true;
  }
  return false;
};

export const pluginDeleteOrder = async (
  order: Order
): Promise<{ success: boolean; message?: string }> => {
  const { wooId, site } = resolveWooId(order);
  if (!wooId) {
    return { success: false, message: 'WooCommerce অর্ডার আইডি পাওয়া যায়নি' };
  }

  const baseUrl = normalizeSiteUrl(site.url || getPluginUrl());
  const routeDefs: Array<{ idx: number; run: () => Promise<any> }> = [
    { idx: 0, run: () => pluginFetch(`orders/${wooId}/delete`, 'POST', { force: false }, site) },
    { idx: 1, run: () => pluginFetch(`orders/${wooId}`, 'DELETE', undefined, site) },
    { idx: 2, run: () => pluginFetch(`orders/${wooId}?force=false`, 'DELETE', undefined, site) },
  ];

  // Try the cached working delete route first for this website
  const cachedIdx = siteDeleteMethodCache.get(baseUrl);
  const orderedRoutes =
    cachedIdx !== undefined
      ? [...routeDefs.filter((r) => r.idx === cachedIdx), ...routeDefs.filter((r) => r.idx !== cachedIdx)]
      : routeDefs;

  beginPluginMutation();
  try {
    let lastErr = '';
    for (const route of orderedRoutes) {
      let retried = false;
      for (;;) {
        try {
          const res = await route.run();
          siteDeleteMethodCache.set(baseUrl, route.idx);
          pruneDeletedOrderFromCaches(site, wooId);
          return { success: true, message: res?.message };
        } catch (e: any) {
          const msg = String(e?.message || e || '');
          lastErr = msg;

          // If timeout/network blip occurred, check if the server already deleted the order
          if (isTransientNetworkError(e)) {
            const alreadyGone = await verifyOrderDeletedOnSite(site, wooId);
            if (alreadyGone) {
              siteDeleteMethodCache.set(baseUrl, route.idx);
              pruneDeletedOrderFromCaches(site, wooId);
              return { success: true, message: 'অর্ডারটি সার্ভার থেকে ডিলিট হয়েছে' };
            }
            if (!retried) {
              retried = true;
              await delayMs(400);
              continue;
            }
            // Do not blindly spam other delete routes after a confirmed transient outage
            return { success: false, message: lastErr || 'ওয়েবসাইটে সংযোগ করা যায়নি, আবার চেষ্টা করুন' };
          }

          // Clear stale cached route if plugin responded 404/405/no route
          if (cachedIdx === route.idx && /404|405|no route|rest_no_route|not allowed/i.test(msg)) {
            siteDeleteMethodCache.delete(baseUrl);
          }

          // Fall through to next delete route ONLY if this route doesn't exist / method isn't allowed
          if (/404|405|no route|rest_no_route|not allowed/i.test(msg)) {
            break;
          }
          // Real application error (e.g., auth/validation) — stop immediately
          return { success: false, message: msg || 'WooCommerce থেকে অর্ডার ডিলিট করা যায়নি' };
        }
      }
    }

    return { success: false, message: lastErr || 'WooCommerce থেকে অর্ডার ডিলিট করা যায়নি' };
  } finally {
    endPluginMutation();
  }
};

export const pluginDeleteCourierData = async (
  order: Order
): Promise<{ success: boolean; order?: Order; message?: string }> => {
  const { wooId, site } = resolveWooId(order);
  if (!wooId) {
    return { success: false, message: 'WooCommerce অর্ডার আইডি পাওয়া যায়নি' };
  }

  let handled = false;
  let lastErr = '';
  let latestRes: any = null;

  const baseUrl = normalizeSiteUrl(site.url || getPluginUrl());
  const endpointDefs: Array<{ idx: number; run: () => Promise<any> }> = [
    {
      idx: 0,
      run: () =>
        pluginFetch(
          'courier/delete',
          'POST',
          { ids: [wooId], id: wooId, clear_courier_only: true },
          site
        ),
    },
    { idx: 1, run: () => pluginFetch('steadfast/undo', 'POST', { ids: [wooId], id: wooId }, site) },
    { idx: 2, run: () => pluginFetch('steadfast/remove', 'POST', { ids: [wooId], id: wooId }, site) },
  ];

  const cachedCourierDelIdx = siteCourierDeleteMethodCache.get(baseUrl);
  const orderedEndpoints =
    cachedCourierDelIdx !== undefined
      ? [
          ...endpointDefs.filter((r) => r.idx === cachedCourierDelIdx),
          ...endpointDefs.filter((r) => r.idx !== cachedCourierDelIdx),
        ]
      : endpointDefs;

  beginPluginMutation();
  try {
    // 1. Try cached/dedicated courier/steadfast delete or undo endpoints first
    for (const ep of orderedEndpoints) {
      try {
        latestRes = await ep.run();
        siteCourierDeleteMethodCache.set(baseUrl, ep.idx);
        handled = true;
        break;
      } catch (e: any) {
        const msg = String(e?.message || e || '');
        lastErr = msg;
        if (cachedCourierDelIdx === ep.idx && /404|405|no route|rest_no_route|not allowed/i.test(msg)) {
          siteCourierDeleteMethodCache.delete(baseUrl);
        }
        // Only try alternate endpoints if this route is missing — never spam after a timeout
        if (!/404|405|no route|rest_no_route|not allowed/i.test(msg)) {
          break;
        }
      }
    }

    // 2. Also explicitly clear all courier meta fields on the order record itself
    const clearCourierPayload = {
      steadfast_status: 'No Sellect',
      courier_action: 'No Sellect',
      steadfast_action: 'No Sellect',
      courier_tab: 'ready_to_delivery',
      tracking_code: '',
      courier_tracking_code: '',
      steadfast_tracking_code: '',
      steadfast_consignment_id: '',
      consignment_id: '',
      courier_id: '',
      courier_status: '',
      courier_name: '',
      courier_label: '',
      delivery_status: '',
      delivery_amount: '',
      delivery_charge: '',
      cod_sent: '',
      tracking_msg: '',
      sf_updated: '',
      courier_sent_at: '',
      steadfast_sent_at: '',
      clear_courier: true,
    };

    if (!handled) {
      try {
        const orderRes = await pluginFetch(`orders/${wooId}`, 'POST', clearCourierPayload, site);
        if (orderRes) latestRes = orderRes;
        handled = true;
      } catch (err: any) {
        const msg = String(err?.message || '');
        if (/404|405|no route|not allowed/i.test(msg)) {
          try {
            const putRes = await pluginFetch(`orders/${wooId}`, 'PUT', clearCourierPayload, site);
            if (putRes) latestRes = putRes;
            handled = true;
          } catch (putErr: any) {
            lastErr = putErr?.message || String(putErr);
          }
        } else {
          lastErr = msg;
        }
      }
    } else {
      // Dedicated endpoint succeeded: send one lightweight clear-meta sync only if response didn't already clear tracking
      const resOrder = latestRes?.order;
      if (!resOrder || resOrder.trackingCode || resOrder.tracking_code || resOrder.courierStatus) {
        try {
          const orderRes = await pluginFetch(`orders/${wooId}`, 'POST', clearCourierPayload, site);
          if (orderRes) latestRes = orderRes;
        } catch {
          // Dedicated delete already succeeded on the plugin
        }
      }
    }
  } finally {
    endPluginMutation();
  }

  if (!handled) {
    return {
      success: false,
      message: lastErr || 'প্লাগইন থেকে কুরিয়ার ডাটা ডিলিট করা যায়নি',
    };
  }

  const baseCleared: Order = {
    ...order,
    trackingCode: undefined,
    courierStatus: undefined,
    steadfastStatus: 'No Sellect',
    courierTab: 'ready_to_delivery',
    courierName: undefined,
    courierLabel: undefined,
    steadfastSentAt: undefined,
    deliveryStatus: undefined,
    deliveryAmount: undefined,
    deliveryCharge: undefined,
    codSent: undefined,
    amountsKnown: false,
    trackingMsg: undefined,
    sfUpdated: undefined,
  };

  const normalized = latestRes?.order
    ? {
        ...normalizePluginOrder(latestRes.order, baseCleared, site),
        trackingCode: undefined,
        courierStatus: undefined,
        steadfastStatus: 'No Sellect',
        courierTab: 'ready_to_delivery',
        courierName: undefined,
        courierLabel: undefined,
        steadfastSentAt: undefined,
        deliveryStatus: undefined,
        deliveryAmount: undefined,
        deliveryCharge: undefined,
        codSent: undefined,
        amountsKnown: false,
        trackingMsg: undefined,
        sfUpdated: undefined,
      }
    : baseCleared;

  remember(normalized);
  return { success: true, order: normalized };
};

export interface SiteCourierGroup {
  siteId: string;
  siteName: string;
  siteUrl: string;
  couriers: CourierOption[];
}

export interface CourierTabResult {
  fromPluginEndpoint: boolean;
  readyToDelivery: Order[];
  todayEntry: Order[];
  couriers?: CourierOption[];
  siteCouriers?: SiteCourierGroup[];
}

const getSiteCourierGroupLabel = (site: PluginSiteConfig): string => {
  const name = String(site.name || '').trim();
  if (name) return name;
  try {
    return new URL(normalizeSiteUrl(site.url)).hostname.replace(/^www\./i, '') || site.url;
  } catch {
    return site.url || site.id;
  }
};

const isFalseLike = (v: any): boolean =>
  v === false || v === 0 || v === '0' || String(v).trim().toLowerCase() === 'false';

const isTrueLike = (v: any): boolean =>
  v === true || v === 1 || v === '1' || String(v).trim().toLowerCase() === 'true';

const hasNonEmptySavedCredentials = (item: any): { hasCredFields: boolean; valid: boolean } => {
  const sources = [item, item?.credentials].filter((x) => x && typeof x === 'object');
  const credKeys = [
    'api_key',
    'apiKey',
    'secret_key',
    'secretKey',
    'client_id',
    'clientId',
    'client_secret',
    'clientSecret',
    'client_context',
    'clientContext',
    'access_token',
    'accessToken',
    'api_token',
    'apiToken',
    'token',
    'username',
    'password',
    'webhook_url',
    'webhookUrl',
    'custom_code',
    'customCode',
  ];

  let hasCredFields = false;
  let anyNonEmpty = false;
  const pick = (...names: string[]): string | undefined => {
    for (const src of sources) {
      for (const n of names) {
        if (src[n] !== undefined) {
          hasCredFields = true;
          const val = String(src[n] ?? '').trim();
          if (val) anyNonEmpty = true;
          return val;
        }
      }
    }
    return undefined;
  };

  const apiKey = pick('api_key', 'apiKey');
  const secretKey = pick('secret_key', 'secretKey');
  const clientId = pick('client_id', 'clientId');
  const clientSecret = pick('client_secret', 'clientSecret');
  const accessToken = pick('access_token', 'accessToken', 'api_token', 'apiToken', 'token');
  const username = pick('username');
  const password = pick('password');
  const webhookUrl = pick('webhook_url', 'webhookUrl');
  const customCode = pick('custom_code', 'customCode');

  // Scan remaining keys just to detect if any credKey was set
  if (!hasCredFields) {
    for (const src of sources) {
      for (const k of credKeys) {
        if (src[k] !== undefined) {
          hasCredFields = true;
          if (String(src[k] ?? '').trim()) anyNonEmpty = true;
        }
      }
    }
  }

  if (!hasCredFields) {
    return { hasCredFields: false, valid: false };
  }

  // Validate provider-specific required pairs when those fields are exposed on the item
  if (apiKey !== undefined && secretKey !== undefined) {
    return { hasCredFields: true, valid: Boolean(apiKey && secretKey) };
  }
  if (clientId !== undefined && clientSecret !== undefined) {
    if (username !== undefined && password !== undefined) {
      return { hasCredFields: true, valid: Boolean(clientId && clientSecret && username && password) };
    }
    return { hasCredFields: true, valid: Boolean(clientId && clientSecret) };
  }
  if (accessToken !== undefined) {
    return { hasCredFields: true, valid: Boolean(accessToken) };
  }
  if (webhookUrl !== undefined || customCode !== undefined) {
    return { hasCredFields: true, valid: Boolean(webhookUrl || customCode || apiKey) };
  }

  return { hasCredFields: true, valid: anyNonEmpty };
};

const isRawCourierReady = (item: any): boolean => {
  if (!item || typeof item !== 'object') return false;

  // 1. Reject immediately on any explicit negative status
  const flagKeys = [
    'ready',
    'connected',
    'is_ready',
    'is_connected',
    'configured',
    'has_credentials',
    'hasCredentials',
    'has_api',
    'hasApi',
    'saved',
    'is_saved',
    'isSaved',
  ];
  for (const fk of flagKeys) {
    if (item[fk] !== undefined && isFalseLike(item[fk])) {
      return false;
    }
  }
  if (item.enabled === false || item.active === false) {
    return false;
  }

  // 2. If credential fields are exposed on this courier item, require them to actually be filled
  const credCheck = hasNonEmptySavedCredentials(item);
  if (credCheck.hasCredFields) {
    return credCheck.valid;
  }

  // 3. Otherwise require an explicit positive readiness / saved-details flag
  for (const fk of flagKeys) {
    if (item[fk] !== undefined && isTrueLike(item[fk])) {
      return true;
    }
  }

  return false;
};

const extractReadyCouriersForSite = (payloads: any[], site: PluginSiteConfig): CourierOption[] => {
  const siteName = getSiteCourierGroupLabel(site);
  const byKey = new Map<string, CourierOption>();

  const pushEntry = (item: any, mapKey?: string) => {
    if (!item || typeof item !== 'object') return;
    if (!isRawCourierReady(item)) return;
    const key = String(
      item.key ??
        item.id ??
        item.slug ??
        item.courier_key ??
        item.account_id ??
        item.code ??
        mapKey ??
        ''
    ).trim();
    if (!key) return;
    const label = String(
      item.label ??
        item.name ??
        item.title ??
        item.account_name ??
        item.accountName ??
        item.display_name ??
        item.displayName ??
        item.store_name ??
        key
    ).trim();
    const rawProvider = String(
      item.provider ?? item.type ?? item.courier ?? item.gateway ?? ''
    )
      .trim()
      .toLowerCase();
    const provider = rawProvider || toPluginCourierKey(key, label);
    const dedupeKey = key.toLowerCase();
    if (!byKey.has(dedupeKey)) {
      byKey.set(dedupeKey, {
        key,
        label: label || key,
        ready: true,
        provider,
        siteId: site.id,
        siteName,
        siteUrl: site.url,
      });
    }
  };

  payloads.forEach((rawSource) => {
    if (!rawSource) return;
    if (Array.isArray(rawSource)) {
      rawSource.forEach((item) => pushEntry(item));
    } else if (typeof rawSource === 'object') {
      Object.entries(rawSource).forEach(([k, v]) => pushEntry(v, k));
    }
  });

  return Array.from(byKey.values());
};

/**
 * Fetch Ready to Delivery & Today Entry lists directly from the WooCommerce plugin's Courier tab.
 * Preserves connected couriers per website in exact site order (including multiple accounts per courier).
 */
export const pluginGetCourierOrders = async (): Promise<CourierTabResult> => {
  const sites = getActivePluginSites();
  if (sites.length === 0) {
    return { fromPluginEndpoint: false, readyToDelivery: [], todayEntry: [], couriers: [], siteCouriers: [] };
  }

  const readyAll: Order[] = [];
  const todayAll: Order[] = [];
  let anyMatchedEndpoint = false;
  const couriersBySiteId = new Map<string, CourierOption[]>();

  const extractCourierListsFromRes = (res: any, site: PluginSiteConfig) => {
    if (!res || typeof res !== 'object') return null;

    const readyRaw =
      res.ready_to_delivery ??
      res.readyToDelivery ??
      res.ready_for_delivery ??
      res.readyForDelivery ??
      res.ready ??
      res.unentered ??
      res.data?.ready_to_delivery ??
      res.data?.readyToDelivery ??
      res.data?.ready_for_delivery ??
      res.data?.ready;

    const todayRaw =
      res.today_entry ??
      res.todayEntry ??
      res.today_entries ??
      res.todayEntries ??
      res.today ??
      res.entered_today ??
      res.data?.today_entry ??
      res.data?.todayEntry ??
      res.data?.today_entries ??
      res.data?.today;

    if (Array.isArray(readyRaw) || Array.isArray(todayRaw)) {
      return {
        ready: Array.isArray(readyRaw)
          ? readyRaw.map((raw) => {
              const norm = normalizePluginOrder(raw, undefined, site);
              remember(norm);
              return norm;
            })
          : [],
        today: Array.isArray(todayRaw)
          ? todayRaw.map((raw) => {
              const norm = normalizePluginOrder(raw, undefined, site);
              remember(norm);
              return norm;
            })
          : [],
      };
    }

    // Check if orders array has explicit courier_tab markers
    const ordersArr = Array.isArray(res.orders) ? res.orders : null;
    if (
      ordersArr &&
      ordersArr.some(
        (o: any) =>
          o?.courier_tab !== undefined ||
          o?.courierTab !== undefined ||
          o?.ready_to_delivery !== undefined ||
          o?.today_entry !== undefined
      )
    ) {
      const ready: Order[] = [];
      const today: Order[] = [];
      ordersArr.forEach((raw: any) => {
        const norm = normalizePluginOrder(raw, undefined, site);
        remember(norm);
        const tab = String(norm.courierTab || '').toLowerCase();
        if (tab.includes('today')) {
          today.push(norm);
        } else if (tab.includes('ready') || tab.includes('unentered')) {
          ready.push(norm);
        }
      });
      return { ready, today };
    }

    return null;
  };

  // While an edit/delete/send mutation is active, return cached courier lists immediately without hitting WP
  if (isPluginMutationActive()) {
    const cachedReady: Order[] = [];
    const cachedToday: Order[] = [];
    const cachedCouriersBySite: SiteCourierGroup[] = [];
    const flatCouriers: CourierOption[] = [];
    let anyCachedEndpoint = false;
    sites.forEach((site) => {
      const c = siteLastCourierTabCache.get(site.id);
      if (!c) return;
      if (c.fromEndpoint) anyCachedEndpoint = true;
      cachedReady.push(...c.ready);
      cachedToday.push(...c.today);
      if (c.couriers.length > 0) {
        cachedCouriersBySite.push({
          siteId: site.id,
          siteName: getSiteCourierGroupLabel(site),
          siteUrl: site.url,
          couriers: c.couriers,
        });
        flatCouriers.push(...c.couriers);
      }
    });
    return {
      fromPluginEndpoint: anyCachedEndpoint,
      readyToDelivery: cachedReady,
      todayEntry: cachedToday,
      couriers: flatCouriers,
      siteCouriers: cachedCouriersBySite,
    };
  }

  await Promise.allSettled(
    sites.map(async (site) => {
      let siteReadyCouriers: CourierOption[] = [];
      const cachedTab = siteLastCourierTabCache.get(site.id);
      const cachedMeta = siteMetaCourierCache.get(site.id);
      const getMetaCouriers = async (): Promise<CourierOption[]> => {
        if (cachedMeta && Date.now() - cachedMeta.fetchedAt < 60000) {
          return cachedMeta.list;
        }
        try {
          const meta = await pluginFetch('meta', 'GET', undefined, site);
          const list = extractReadyCouriersForSite(
            [meta?.sendCouriers, meta?.couriers, meta?.courier_accounts, meta?.courierAccounts],
            site
          );
          siteMetaCourierCache.set(site.id, { list, fetchedAt: Date.now() });
          return list;
        } catch {
          return cachedMeta?.list || [];
        }
      };

      try {
        const res = await pluginFetch('courier', 'GET', undefined, site);
        siteReadyCouriers = extractReadyCouriersForSite(
          [
            res?.couriers,
            res?.courier_accounts,
            res?.courierAccounts,
            res?.sendCouriers,
            res?.send_couriers,
            res?.accounts,
            res?.extra_couriers,
            res?.custom_couriers,
            res?.data?.couriers,
            res?.data?.courier_accounts,
          ],
          site
        );
        const extracted = extractCourierListsFromRes(res, site);
        // Fallback to cached /meta only if /courier had no courier list
        if (siteReadyCouriers.length === 0) {
          siteReadyCouriers = await getMetaCouriers();
        }
        if (extracted) {
          anyMatchedEndpoint = true;
          readyAll.push(...extracted.ready);
          todayAll.push(...extracted.today);
          siteLastCourierTabCache.set(site.id, {
            ready: extracted.ready,
            today: extracted.today,
            couriers: siteReadyCouriers,
            fromEndpoint: true,
          });
        } else if (cachedTab) {
          if (cachedTab.fromEndpoint) anyMatchedEndpoint = true;
          readyAll.push(...cachedTab.ready);
          todayAll.push(...cachedTab.today);
          siteLastCourierTabCache.set(site.id, {
            ...cachedTab,
            couriers: siteReadyCouriers.length > 0 ? siteReadyCouriers : cachedTab.couriers,
          });
        }
      } catch {
        // Keep last known Ready/Today lists during transient hiccups instead of flashing 0 orders
        if (cachedTab) {
          if (cachedTab.fromEndpoint) anyMatchedEndpoint = true;
          readyAll.push(...cachedTab.ready);
          todayAll.push(...cachedTab.today);
        }
        siteReadyCouriers = await getMetaCouriers();
        if (siteReadyCouriers.length === 0 && cachedTab?.couriers?.length) {
          siteReadyCouriers = cachedTab.couriers;
        }
      }
      couriersBySiteId.set(site.id, siteReadyCouriers);
    })
  );

  // Preserve exact connected website serial order
  const siteCouriers: SiteCourierGroup[] = [];
  const orderedCouriers: CourierOption[] = [];
  sites.forEach((site) => {
    const list = couriersBySiteId.get(site.id) || [];
    if (list.length > 0) {
      siteCouriers.push({
        siteId: site.id,
        siteName: getSiteCourierGroupLabel(site),
        siteUrl: site.url,
        couriers: list,
      });
      orderedCouriers.push(...list);
    }
  });

  return {
    fromPluginEndpoint: anyMatchedEndpoint,
    readyToDelivery: readyAll,
    todayEntry: todayAll,
    couriers: orderedCouriers,
    siteCouriers,
  };
};

/**
 * Check live courier status & delivery amount from the WooCommerce plugin.
 * Tries dedicated courier-check endpoints first, then falls back to refreshing the order list.
 */
export const pluginCheckCourierStatus = async (
  order: Order
): Promise<{ success: boolean; order: Order; message?: string }> => {
  const { wooId, site } = resolveWooId(order);
  const body = {
    ids: wooId ? [wooId] : [],
    id: wooId || undefined,
    order_id: wooId || order.id,
    tracking_code: order.trackingCode || undefined,
    consignment_id: order.trackingCode || undefined,
  };

  const tryEndpoints: Array<() => Promise<any>> = [
    () => pluginFetch('steadfast/check', 'POST', body, site),
    () => pluginFetch('steadfast/status', 'POST', body, site),
    ...(wooId ? [() => pluginFetch(`orders/${wooId}/courier-status`, 'POST', body, site)] : []),
    ...(wooId ? [() => pluginFetch(`orders/${wooId}/courier-status`, 'GET', undefined, site)] : []),
    () => pluginFetch('orders', 'GET', undefined, site),
  ];

  let lastErr: any = null;
  for (const attempt of tryEndpoints) {
    try {
      const res = await attempt();
      if (!res) continue;

      if (res.success === false && Array.isArray(res.errors) && res.errors.length) {
        const e: any = new Error(res.errors.join(' | '));
        e.__final = true;
        throw e;
      }

      if (res.order) {
        const updated = normalizePluginOrder(res.order, order, site);
        remember(updated);
        return { success: true, order: updated, message: res.message };
      }

      if (Array.isArray(res.orders)) {
        const matched = res.orders.find(
          (o: any) =>
            (wooId && Number(o.rowIndex ?? o.wooId ?? o.id) === wooId) ||
            String(o.id) === String(order.id) ||
            (order.trackingCode && String(o.trackingCode ?? o.tracking_code ?? '') === String(order.trackingCode))
        );
        if (matched) {
          const updated = normalizePluginOrder(matched, order, site);
          remember(updated);
          return { success: true, order: updated, message: res.message };
        }
      }

      const hasCourierFields =
        res.courierStatus !== undefined ||
        res.courier_status !== undefined ||
        res.delivery_status !== undefined ||
        res.deliveryStatus !== undefined ||
        res.deliveryAmount !== undefined ||
        res.delivery_amount !== undefined ||
        res.deliveryCharge !== undefined ||
        res.delivery_charge !== undefined ||
        res.trackingCode !== undefined ||
        res.tracking_code !== undefined;

      if (hasCourierFields) {
        const updated = normalizePluginOrder(res, order, site);
        remember(updated);
        return { success: true, order: updated, message: res.message };
      }
    } catch (err: any) {
      lastErr = err;
      // only a missing endpoint (older plugin) may fall through to the next pattern; real errors must be shown
      if (err?.__final || !/no route|rest_no_route|HTTP 404/i.test(String(err?.message || ''))) {
        throw err;
      }
    }
  }

  if (lastErr) {
    throw lastErr;
  }
  return { success: false, order, message: 'প্লাগইন থেকে কুরিয়ার স্ট্যাটাস পাওয়া যায়নি' };
};

export interface CourierHistoryBreakdown {
  courier: string;
  total: number;
  delivered: number;
  cancelled: number;
  successRate?: number;
}

export interface CourierHistoryResult {
  success: boolean;
  phone: string;
  totalParcels: number;
  deliveredParcels: number;
  cancelledParcels: number;
  successRate: number | null;
  couriers: CourierHistoryBreakdown[];
  events: Array<{
    date?: string;
    status?: string;
    note?: string;
    trackingCode?: string;
    deliveryAmount?: number;
  }>;
  updatedOrder?: Order;
  rawMessage?: string;
  fromPlugin: boolean;
}

export interface SharedCourierHistoryEntry {
  status: 'loading' | 'loaded';
  data: CourierHistoryResult | null;
  updatedOrder?: Order;
  checkedAt?: number;
}

const COURIER_COOLDOWN_STORAGE_KEY = 'aibd_courier_check_cooldown_v1';
const RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000; // 30 min when a courier API hits its limit
const TEMP_ERROR_COOLDOWN_MS = 5 * 60 * 1000; // 5 min for transient/blocked errors

type CourierCooldownMap = Record<string, { until: number; reason: string }>;

const readCourierCooldowns = (): CourierCooldownMap => {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(COURIER_COOLDOWN_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const now = Date.now();
    const cleaned: CourierCooldownMap = {};
    Object.entries(parsed).forEach(([k, v]: [string, any]) => {
      if (v && typeof v.until === 'number' && v.until > now) {
        cleaned[k] = { until: v.until, reason: String(v.reason || '') };
      }
    });
    return cleaned;
  } catch {
    return {};
  }
};

const setCourierCooldown = (siteId: string, provider: string, reason: string, isRateLimit: boolean) => {
  if (typeof window === 'undefined') return;
  try {
    const map = readCourierCooldowns();
    const ttl = isRateLimit ? RATE_LIMIT_COOLDOWN_MS : TEMP_ERROR_COOLDOWN_MS;
    map[`${siteId || 'main'}::${provider}`] = {
      until: Date.now() + ttl,
      reason: String(reason || '').slice(0, 180),
    };
    localStorage.setItem(COURIER_COOLDOWN_STORAGE_KEY, JSON.stringify(map));
  } catch {}
};

const isCourierOnCooldown = (siteId: string, provider: string): boolean => {
  const map = readCourierCooldowns();
  const entry = map[`${siteId || 'main'}::${provider}`];
  return Boolean(entry && entry.until > Date.now());
};

const clearCourierCooldown = (siteId: string, provider: string) => {
  if (typeof window === 'undefined') return;
  try {
    const map = readCourierCooldowns();
    const key = `${siteId || 'main'}::${provider}`;
    if (map[key]) {
      delete map[key];
      localStorage.setItem(COURIER_COOLDOWN_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {}
};

const getCanonicalCourierProvider = (rawName: string): string => {
  const s = String(rawName || '').toLowerCase().trim();
  if (!s) return 'unknown';
  if (s.includes('steadfast') || s.includes('packzy') || /^sf[\s\-_#\d(]/i.test(s) || s === 'sf') {
    return 'steadfast';
  }
  if (s.includes('pathao') || s.includes('hermes')) return 'pathao';
  if (s.includes('redx') || s.includes('red x') || s.includes('red-x')) return 'redx';
  if (s.includes('carrybee') || s.includes('carry bee') || s.includes('carry-bee') || /^cb[\s\-_#\d(]/i.test(s)) {
    return 'carrybee';
  }
  if (s.includes('paperfly') || s.includes('paper fly')) return 'paperfly';
  if (s.includes('ecourier') || s.includes('e-courier') || s.includes('e courier')) return 'ecourier';
  if (s.includes('sundarban')) return 'sundarban';
  return s.replace(/[\s\-_#()0-9]+/g, '') || s;
};

const isLimitOrBlockedError = (msg?: string): boolean => {
  const s = String(msg || '').toLowerCase();
  return /429|limit|quota|rate|too many|exceed|block|exhaust|cap reached|daily|hourly|not allowed|forbidden|403|401|unauthorized|temporarily/.test(
    s
  );
};

const isMissingEndpointError = (msg?: string): boolean => {
  return /no route|rest_no_route|HTTP 404/i.test(String(msg || ''));
};

const isFailedCourierEntry = (entry: any): { failed: boolean; reason: string; isLimit: boolean } => {
  if (!entry || typeof entry !== 'object') {
    return { failed: true, reason: 'Invalid courier response', isLimit: false };
  }
  const statusStr = String(entry.status ?? entry.state ?? '').toLowerCase().trim();
  const msgStr = String(entry.message ?? entry.error ?? entry.reason ?? '').trim();
  const explicitFail =
    entry.ok === false ||
    entry.success === false ||
    entry.rate_limited === true ||
    entry.rateLimited === true ||
    entry.limit_reached === true ||
    entry.limitReached === true ||
    entry.blocked === true ||
    Boolean(entry.error) ||
    /^(error|err|fail|failed|limit|limited|rate_limit|rate_limited|blocked|quota|skip|skipped|timeout|unavailable|denied)$/.test(
      statusStr
    );
  if (explicitFail) {
    return {
      failed: true,
      reason: msgStr || statusStr || 'Courier check failed',
      isLimit: entry.rate_limited === true || entry.limit_reached === true || isLimitOrBlockedError(msgStr || statusStr),
    };
  }
  return { failed: false, reason: '', isLimit: false };
};

const dedupeCouriersByProvider = (list: CourierHistoryBreakdown[]): CourierHistoryBreakdown[] => {
  const byProvider = new Map<string, CourierHistoryBreakdown>();
  list.forEach((item) => {
    const providerKey = getCanonicalCourierProvider(item.courier);
    const existing = byProvider.get(providerKey);
    if (!existing) {
      byProvider.set(providerKey, item);
    } else if (existing.total === 0 && item.total > 0) {
      // Prefer the entry that actually returned parcel history over an empty duplicate account
      byProvider.set(providerKey, item);
    }
  });
  return Array.from(byProvider.values());
};

/**
 * Fetch customer courier history / fraud check report from the WooCommerce plugin by phone / order.
 * Enforces 1 API check per courier provider and automatically fails over to another connected
 * plugin site/account when a provider hits its rate limit or fails to return data.
 */
export const pluginCheckCourierHistory = async (
  phone: string,
  order?: Order
): Promise<CourierHistoryResult> => {
  const cleanPhone = String(phone || '').trim();
  const resolved = order ? resolveWooId(order) : { wooId: 0, site: getSiteForOrder() };
  const wooId = resolved.wooId;
  const primarySite = resolved.site;

  // Order connected sites: order's own site first, then backup connected sites for failover
  const allSites = getActivePluginSites();
  const orderedSites: PluginSiteConfig[] = [];
  if (primarySite) orderedSites.push(primarySite);
  allSites.forEach((s) => {
    if (!orderedSites.some((o) => o.id === s.id)) {
      orderedSites.push(s);
    }
  });

  // Skip sites currently in whole-site cooldown (unless ALL sites are in cooldown)
  const nonCooldownSites = orderedSites.filter((s) => !isCourierOnCooldown(s.id, '__all__'));
  const candidateSites = nonCooldownSites.length > 0 ? nonCooldownSites : orderedSites;

  let lastHistErr = '';
  const resolvedByProvider = new Map<string, CourierHistoryBreakdown>();
  const failedProviderReasons = new Map<string, string>();
  const activeProvidersToRetry = new Set<string>();
  let fallbackSummary: { t: number; d: number; x: number; r?: number } | null = null;
  let collectedEvents: CourierHistoryResult['events'] = [];
  let updatedOrderResult: Order | undefined;
  let anySiteResponded = false;
  let anySuccessFlag = false;
  let lastMessage: string | undefined;

  const parseCourierCounts = (obj: any) => {
    const d =
      parseOptionalNumber(
        obj?.total_delivered ??
          obj?.deliveredParcels ??
          obj?.delivered_parcels ??
          obj?.delivered ??
          obj?.success_parcel ??
          obj?.success_parcels ??
          obj?.success ??
          obj?.delivery
      ) ?? 0;
    const x =
      parseOptionalNumber(
        obj?.total_cancelled ??
          obj?.total_cancel ??
          obj?.cancelledParcels ??
          obj?.cancelled_parcels ??
          obj?.cancel_parcel ??
          obj?.cancel_parcels ??
          obj?.cancelled ??
          obj?.cancel ??
          obj?.returned ??
          obj?.return_parcel
      ) ?? 0;
    const rawT = parseOptionalNumber(
      obj?.total_parcels ??
        obj?.totalParcels ??
        obj?.total_parcel ??
        obj?.total ??
        obj?.parcels ??
        obj?.total_orders ??
        obj?.orders
    );
    const t = rawT !== undefined ? rawT : d + x > 0 ? d + x : 0;
    const r = parseOptionalNumber(
      obj?.success_rate ??
        obj?.successRate ??
        obj?.success_ratio ??
        obj?.delivery_rate ??
        obj?.ratio
    );
    return { t, d, x, r };
  };

  for (let siteIdx = 0; siteIdx < candidateSites.length; siteIdx++) {
    const site = candidateSites[siteIdx];
    const isFailoverAttempt = siteIdx > 0;
    const alreadyResolvedProviders = Array.from(resolvedByProvider.keys());

    // If this is a backup site attempt and no provider failed or site 1 already returned clean data, stop immediately
    if (isFailoverAttempt && activeProvidersToRetry.size === 0 && anySiteResponded) {
      break;
    }

    const needOnly =
      isFailoverAttempt && activeProvidersToRetry.size > 0
        ? Array.from(activeProvidersToRetry)
        : [];
    const qsObj: Record<string, string> = {
      force: '1', // a click = fresh check; the result is then shared with the plugin screen (6h cache)
      phone: cleanPhone,
      // Explicitly instruct plugin to check ONLY 1 API account per courier provider & fail over internally on limit
      per_provider: '1',
      max_per_provider: '1',
      failover: '1',
      dedupe_provider: '1',
      ...(wooId && siteIdx === 0 ? { id: String(wooId), order_id: String(wooId) } : {}),
      ...(order?.trackingCode && siteIdx === 0 ? { tracking_code: order.trackingCode } : {}),
      ...(alreadyResolvedProviders.length > 0
        ? { skip_providers: alreadyResolvedProviders.join(',') }
        : {}),
      ...(needOnly.length > 0 ? { only_providers: needOnly.join(',') } : {}),
    };
    const qs = new URLSearchParams(qsObj).toString();

    const body = {
      phone: cleanPhone,
      number: cleanPhone,
      per_provider: 1,
      max_per_provider: 1,
      failover: true,
      dedupe_provider: true,
      ...(alreadyResolvedProviders.length > 0 ? { skip_providers: alreadyResolvedProviders } : {}),
      ...(needOnly.length > 0 ? { only_providers: needOnly } : {}),
      id: siteIdx === 0 ? wooId || undefined : undefined,
      order_id: siteIdx === 0 ? wooId || order?.id || undefined : undefined,
      ids: siteIdx === 0 && wooId ? [wooId] : [],
      tracking_code: siteIdx === 0 ? order?.trackingCode || undefined : undefined,
    };

    const attempts: Array<() => Promise<any>> = [
      () => pluginFetch(`courier-check?${qs}`, 'GET', undefined, site),
      () => pluginFetch('courier-check', 'POST', body, site),
      () => pluginFetch(`fraud-check?${qs}`, 'GET', undefined, site),
      () => pluginFetch('fraud-check', 'POST', body, site),
      () => pluginFetch(`courier/history?${qs}`, 'GET', undefined, site),
      () => pluginFetch('courier/check', 'POST', body, site),
      () => pluginFetch('steadfast/check', 'POST', body, site),
      ...(wooId && siteIdx === 0
        ? [() => pluginFetch(`orders/${wooId}/courier-status`, 'GET', undefined, site)]
        : []),
    ];

    let siteHandled = false;
    let siteErrorMsg = '';

    for (const attempt of attempts) {
      try {
        const res = await attempt();
        if (!res) continue;

        // If plugin explicitly signals a rate-limit/error response without data, fail over to next site instead of hammering more endpoints
        if (
          res.success === false &&
          !res.couriers &&
          !res.breakdown &&
          !res.courierData &&
          !res.courier_data &&
          !res.data?.couriers
        ) {
          siteErrorMsg = String(res.message || res.error || 'Courier check failed');
          lastHistErr = siteErrorMsg;
          setCourierCooldown(site.id, '__all__', siteErrorMsg, isLimitOrBlockedError(siteErrorMsg));
          break;
        }

        const summary =
          res.summary ||
          res.stats ||
          res.courierData?.summary ||
          res.courier_data?.summary ||
          res.data?.summary ||
          res.data?.courierData?.summary ||
          res.data ||
          res;

        const topCounts = parseCourierCounts(summary);

        let courierSource =
          res.couriers ||
          res.breakdown ||
          res.courierData ||
          res.courier_data ||
          summary?.couriers ||
          summary?.courierData ||
          summary?.courier_data ||
          res.data?.couriers ||
          res.data?.courierData;

        if (!courierSource && typeof res === 'object') {
          const candidateObj =
            res.data && typeof res.data === 'object' && !Array.isArray(res.data) ? res.data : res;
          const extracted: Record<string, any> = {};
          Object.entries(candidateObj).forEach(([k, v]: [string, any]) => {
            if (
              k === 'summary' ||
              k === 'stats' ||
              k === 'order' ||
              !v ||
              typeof v !== 'object' ||
              Array.isArray(v)
            ) {
              return;
            }
            if (
              v.total !== undefined ||
              v.total_parcel !== undefined ||
              v.total_parcels !== undefined ||
              v.delivered !== undefined ||
              v.success !== undefined ||
              v.success_parcel !== undefined ||
              v.cancelled !== undefined ||
              v.cancel !== undefined ||
              v.cancel_parcel !== undefined ||
              v.status !== undefined ||
              v.error !== undefined
            ) {
              extracted[k] = v;
            }
          });
          if (Object.keys(extracted).length > 0) {
            courierSource = extracted;
          }
        }

        const rawEntries: Array<{ label: string; rawObj: any }> = [];
        if (Array.isArray(courierSource)) {
          courierSource.forEach((c: any) => {
            if (!c || typeof c !== 'object') return;
            rawEntries.push({
              label: String(c.courier || c.name || c.title || c.provider || c.key || 'Courier'),
              rawObj: c,
            });
          });
        } else if (courierSource && typeof courierSource === 'object') {
          Object.entries(courierSource).forEach(([key, val]: [string, any]) => {
            if (key === 'summary' || key === 'stats' || !val || typeof val !== 'object') return;
            rawEntries.push({
              label: String(val.name || val.courier || val.provider || key),
              rawObj: val,
            });
          });
        }

        // Process at most 1 working result per canonical provider; track failed/rate-limited ones for failover
        const siteFailedProviders = new Set<string>();
        rawEntries.forEach(({ label, rawObj }) => {
          const providerKey = getCanonicalCourierProvider(label);
          const failCheck = isFailedCourierEntry(rawObj);

          if (failCheck.failed) {
            if (!resolvedByProvider.has(providerKey)) {
              siteFailedProviders.add(providerKey);
              failedProviderReasons.set(providerKey, failCheck.reason);
              setCourierCooldown(site.id, providerKey, failCheck.reason, failCheck.isLimit);
            }
            return;
          }

          clearCourierCooldown(site.id, providerKey);
          const { t, d, x, r } = parseCourierCounts(rawObj);
          const parsedItem: CourierHistoryBreakdown = {
            courier: label,
            total: t,
            delivered: d,
            cancelled: x,
            successRate: r ?? (t > 0 ? Math.round((d / t) * 100) : undefined),
          };

          const existing = resolvedByProvider.get(providerKey);
          // Only keep 1 entry per provider (never double-count 2 accounts of the same provider)
          if (!existing || (existing.total === 0 && parsedItem.total > 0)) {
            resolvedByProvider.set(providerKey, parsedItem);
            activeProvidersToRetry.delete(providerKey);
            failedProviderReasons.delete(providerKey);
          }
        });

        siteFailedProviders.forEach((pk) => {
          if (!resolvedByProvider.has(pk)) {
            activeProvidersToRetry.add(pk);
          }
        });

        if (!fallbackSummary && (topCounts.t > 0 || topCounts.d > 0 || topCounts.x > 0)) {
          fallbackSummary = topCounts;
        }

        const rawEvents = Array.isArray(res.history)
          ? res.history
          : Array.isArray(res.events)
          ? res.events
          : Array.isArray(res.logs)
          ? res.logs
          : [];
        if (collectedEvents.length === 0 && rawEvents.length > 0) {
          collectedEvents = rawEvents.map((ev: any) => ({
            date: ev.date || ev.created_at || ev.time || '',
            status: ev.status || ev.courier_status || ev.title || '',
            note: ev.note || ev.message || ev.description || '',
            trackingCode: ev.tracking_code || ev.consignment_id || '',
            deliveryAmount: parseOptionalNumber(ev.delivery_amount ?? ev.deliveryAmount),
          }));
        }

        if (!updatedOrderResult && siteIdx === 0) {
          const maybeUpdated = res.order
            ? normalizePluginOrder(res.order, order, site)
            : order &&
              (res.courier_status !== undefined ||
                res.courierStatus !== undefined ||
                res.delivery_amount !== undefined ||
                res.deliveryAmount !== undefined)
            ? normalizePluginOrder(res, order, site)
            : undefined;
          if (maybeUpdated) {
            remember(maybeUpdated);
            updatedOrderResult = maybeUpdated;
          }
        }

        const hasUsefulFromSite =
          resolvedByProvider.size > 0 ||
          topCounts.t > 0 ||
          collectedEvents.length > 0 ||
          updatedOrderResult !== undefined ||
          res.success === true;

        if (hasUsefulFromSite) {
          anySiteResponded = true;
          anySuccessFlag = true;
          if (res.message) lastMessage = String(res.message);
          clearCourierCooldown(site.id, '__all__');
          siteHandled = true;
          break; // Stop trying alias endpoints on this same site!
        }

        if (rawEntries.length > 0 && siteFailedProviders.size > 0) {
          // Plugin responded, but its courier APIs failed/rate-limited -> fail over to next site immediately
          siteHandled = true;
          lastHistErr = Array.from(failedProviderReasons.values()).join(' | ');
          break;
        }
      } catch (e: any) {
        siteErrorMsg = String(e?.message || '');
        lastHistErr = siteErrorMsg;
        // CRITICAL: Only try the next alias URL on 404 (missing route).
        // On rate-limit / 429 / quota / server error, stop immediately so we don't burn API limits by hammering 8 endpoints!
        if (!isMissingEndpointError(siteErrorMsg)) {
          setCourierCooldown(site.id, '__all__', siteErrorMsg, isLimitOrBlockedError(siteErrorMsg));
          break;
        }
      }
    }

    // If this site succeeded cleanly and no courier providers need retry, we are done in 1 call!
    if (siteHandled && anySiteResponded && activeProvidersToRetry.size === 0) {
      break;
    }
  }

  const couriers = dedupeCouriersByProvider(Array.from(resolvedByProvider.values()));
  let totalParcels = 0;
  let deliveredParcels = 0;
  let cancelledParcels = 0;

  if (couriers.length > 0) {
    totalParcels = couriers.reduce((acc, c) => acc + c.total, 0);
    deliveredParcels = couriers.reduce((acc, c) => acc + c.delivered, 0);
    cancelledParcels = couriers.reduce((acc, c) => acc + c.cancelled, 0);
  } else if (fallbackSummary) {
    totalParcels = fallbackSummary.t;
    deliveredParcels = fallbackSummary.d;
    cancelledParcels = fallbackSummary.x;
  }

  const rawRate = couriers.length === 0 ? fallbackSummary?.r : undefined;
  const successRate =
    rawRate !== undefined
      ? Math.round(rawRate)
      : totalParcels > 0
      ? Math.round((deliveredParcels / totalParcels) * 100)
      : null;

  if (anySuccessFlag || totalParcels > 0 || couriers.length > 0 || collectedEvents.length > 0 || updatedOrderResult) {
    const failedNote =
      failedProviderReasons.size > 0
        ? Array.from(failedProviderReasons.entries())
            .map(([p, r]) => `${p}: ${r}`)
            .join(' | ')
        : undefined;
    return {
      success: true,
      phone: cleanPhone,
      totalParcels,
      deliveredParcels,
      cancelledParcels,
      successRate,
      couriers,
      events: collectedEvents,
      updatedOrder: updatedOrderResult,
      rawMessage: failedNote || lastMessage,
      fromPlugin: true,
    };
  }

  return {
    rawMessage: lastHistErr || undefined,
    success: false,
    phone: cleanPhone,
    totalParcels: 0,
    deliveredParcels: 0,
    cancelledParcels: 0,
    successRate: null,
    couriers: [],
    events: [],
    fromPlugin: false,
  };
};

/** Courier history the plugin (or another device) already checked — read from ALL connected plugins' shared cache, no courier call. */
export const pluginPeekHistory = async (phones: string[]): Promise<Record<string, CourierHistoryResult>> => {
  const out: Record<string, CourierHistoryResult> = {};
  const metaByKey = new Map<string, { ts: number; total: number; courierCount: number }>();
  const sites = getActivePluginSites();
  const uniq = Array.from(new Set(phones.map((p) => String(p || '').trim()).filter(Boolean)));
  if (!sites.length || !uniq.length) return out;

  const CHUNK_SIZE = 500;
  const chunks: string[][] = [];
  for (let i = 0; i < uniq.length; i += CHUNK_SIZE) {
    chunks.push(uniq.slice(i, i + CHUNK_SIZE));
  }

  const parsePeekTs = (m: any): number => {
    const raw = m?.checked_at || m?.updated_at || m?.checkedAt || m?.updatedAt || m?.timestamp || m?.ts;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw < 1e12 ? raw * 1000 : raw;
    }
    if (typeof raw === 'string' && raw.trim()) {
      const asNum = Number(raw);
      if (Number.isFinite(asNum)) return asNum < 1e12 ? asNum * 1000 : asNum;
      const parsed = Date.parse(raw);
      if (!Number.isNaN(parsed)) return parsed;
    }
    return 0;
  };

  const tasks: Array<Promise<{ res: any; site: PluginSiteConfig } | null>> = [];
  sites.forEach((site) => {
    chunks.forEach((chunk) => {
      tasks.push(
        pluginFetch('history/peek', 'POST', { phones: chunk }, site)
          .then((res) => ({ res, site }))
          .catch(() => null) // plugin older than 1.9.0 or temporarily unreachable
      );
    });
  });

  const settled = await Promise.all(tasks);
  settled.forEach((item) => {
    const mapObj = item?.res?.map;
    if (!mapObj || typeof mapObj !== 'object') return;
    Object.entries(mapObj).forEach(([mapKey, m]: [string, any]) => {
      if (!m || typeof m !== 'object') return;
      const rawCouriers: CourierHistoryBreakdown[] = (Array.isArray(m.couriers) ? m.couriers : [])
        .filter((c: any) => c && c.status === 'ok' && !isFailedCourierEntry(c).failed)
        .map((c: any) => ({
          courier: String(c.label || c.key || 'Courier'),
          total: Number(c.total) || 0,
          delivered: Number(c.success) || 0,
          cancelled: Number(c.cancel) || 0,
          successRate: Number(c.total) > 0 ? Math.round((Number(c.success) * 100) / Number(c.total)) : undefined,
        }));
      const couriers = dedupeCouriersByProvider(rawCouriers);
      const sm = m.summary || {};
      const t = couriers.length > 0 ? couriers.reduce((a, c) => a + c.total, 0) : Number(sm.total) || 0;
      const d = couriers.length > 0 ? couriers.reduce((a, c) => a + c.delivered, 0) : Number(sm.success) || 0;
      const x = couriers.length > 0 ? couriers.reduce((a, c) => a + c.cancelled, 0) : Number(sm.cancel) || 0;

      // Skip uncached entries that have no real data
      if (m.cached === false && t === 0 && couriers.length === 0) return;
      if (!m.cached && t === 0 && couriers.length === 0) return;

      const phoneStr = String(m.phone || mapKey || '').trim();
      const key = normalizePhoneKey(phoneStr);
      if (!key) return;

      const ts = parsePeekTs(m);
      const prevMeta = metaByKey.get(key);
      const shouldReplace =
        !prevMeta ||
        (ts > 0 && prevMeta.ts > 0
          ? ts > prevMeta.ts || (ts === prevMeta.ts && (t > prevMeta.total || couriers.length > prevMeta.courierCount))
          : ts > 0 && prevMeta.ts === 0
          ? true
          : t > prevMeta.total || (t === prevMeta.total && couriers.length > prevMeta.courierCount));

      if (!shouldReplace) return;

      metaByKey.set(key, { ts, total: t, courierCount: couriers.length });
      out[key] = {
        success: true,
        phone: phoneStr,
        totalParcels: t,
        deliveredParcels: d,
        cancelledParcels: x,
        successRate: t > 0 ? Math.round((d * 100) / t) : null,
        couriers,
        events: [],
        fromPlugin: true,
      };
    });
  });
  return out;
};

export const pluginCreateOrder = async (order: Order) => {
  const site = getSiteForOrder(order);
  const res = await pluginFetch(
    'orders',
    'POST',
    {
      name: order.customerName,
      phone: order.customerPhone,
      address: order.customerAddress,
      amount: Number(order.amount ?? order.total ?? 0),
      total: Number(order.total ?? order.amount ?? 0),
      price: Number(order.amount ?? order.total ?? 0),
      quantity: Math.max(1, Number(order.quantity) || 1),
      product: order.product,
      product_name: order.product,
      source: order.source,
      variant: order.variant,
      selected_product: order.variant,
      status: order.status,
      order_status: order.status,
      date: order.date || order.rawDate,
      notes: order.notes || '',
      ...(order.steadfastStatus && order.steadfastStatus !== 'No Sellect'
        ? { steadfast_status: order.steadfastStatus, courier_action: order.steadfastStatus }
        : {}),
    },
    site
  );

  const fallbackOrder: Order = {
    ...order,
    trackingCode: order.trackingCode || undefined,
    courierStatus: order.courierStatus || undefined,
    pluginSiteId: site.id,
    pluginSiteUrl: site.url,
    pluginSiteName: site.name,
  };

  let normalized: Order | undefined;
  if (res?.order) {
    normalized = normalizePluginOrder(res.order, fallbackOrder, site);
  } else if (res?.wooId || res?.woo_id || res?.order_id || res?.id) {
    const createdId = res.wooId ?? res.woo_id ?? res.order_id ?? res.id;
    normalized = normalizePluginOrder(
      {
        ...res,
        id: String(createdId),
        wooId: Number(createdId) || undefined,
      },
      fallbackOrder,
      site
    );
  } else {
    // Attempt to locate newly created order directly from plugin list
    try {
      const listRes = await pluginFetch('orders', 'GET', undefined, site);
      const list: Order[] = ((listRes?.orders || []) as any[]).map((raw) =>
        normalizePluginOrder(raw, undefined, site)
      );
      list.forEach(remember);
      const cleanPhone = normalizePhoneKey(order.customerPhone);
      normalized = list.find(
        (o) =>
          normalizePhoneKey(o.customerPhone) === cleanPhone &&
          String(o.customerName || '').trim().toLowerCase() ===
            String(order.customerName || '').trim().toLowerCase()
      );
    } catch {
      /* ignore lookup fallback failure */
    }
  }

  if (normalized) {
    if (order.manualProductGroupId) {
      normalized.manualProductGroupId = order.manualProductGroupId;
    }
    if (order.manualProductName) {
      normalized.manualProductName = order.manualProductName;
    }
    if (order.variant && order.variant !== 'No Sellect' && (!normalized.variant || normalized.variant === 'No Sellect')) {
      normalized.variant = order.variant;
    }
    remember(normalized);
  }
  return { ...res, success: true, order: normalized || res?.order };
};

/** Verify (against the live plugin data) that an update was actually applied. */
export const pluginVerify = async (
  order: Order,
  checks: Record<string, any>,
  tries = 2
): Promise<{ verified: boolean; matchedOrder?: Order; reason?: string }> => {
  const site = getSiteForOrder(order);
  const norm = (v: any) => String(v ?? '').trim().toLowerCase();
  const labelEq = (a: any, b: any) => {
    const x = norm(a);
    const y = norm(b);
    const alias: Record<string, string> = {
      cancelled: 'cancel',
      complete: 'delivered',
      completed: 'delivered',
      'partial delivered': 'partial',
      'on-hold': 'hold',
      'on hold': 'hold',
      procecing: 'processing',
    };
    return (alias[x] || x) === (alias[y] || y);
  };
  let last: Order | undefined;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 1000));
    try {
      const data = await pluginFetch('orders', 'GET', undefined, site);
      const list: Order[] = ((data.orders || []) as any[]).map((raw) => normalizePluginOrder(raw, undefined, site));
      list.forEach(remember);
      last = list.find(
        (o) =>
          (order.rowIndex && Number(o.rowIndex) === Number(order.rowIndex)) ||
          (order.id && String(o.id) === String(order.id))
      );
      if (!last) continue;
      let ok = true;
      if (checks.status !== undefined && !labelEq(last.status, checks.status)) ok = false;
      if (checks.source !== undefined && norm(last.source) !== norm(checks.source)) ok = false;
      if (checks.variant !== undefined) {
        const expV = norm(checks.variant);
        const actV = norm(last.variant || '');
        if (!(expV === 'no sellect' && (!actV || actV === 'no sellect')) && actV !== expV) {
          ok = false;
        }
      }
      if (checks.quantity !== undefined && Number(last.quantity) !== Number(checks.quantity)) ok = false;
      if (checks.amount !== undefined && Number(last.amount) !== Number(checks.amount)) ok = false;
      if (checks.customerName !== undefined && norm(last.customerName) !== norm(checks.customerName)) ok = false;
      if (checks.customerPhone !== undefined && norm(last.customerPhone) !== norm(checks.customerPhone)) ok = false;
      if (checks.steadfastStatus !== undefined) {
        const wantSent = /steadfast/i.test(String(checks.steadfastStatus));
        if (wantSent && !last.trackingCode && !/steadfast/i.test(String(last.steadfastStatus || ''))) ok = false;
      }
      if (ok) return { verified: true, matchedOrder: last };
    } catch (e: any) {
      lastPluginError = e?.message || String(e);
    }
  }
  return { verified: false, matchedOrder: last, reason: lastPluginError || 'প্লাগইনে আপডেট মেলেনি' };
};

export const pluginMeta = async (
  targetSiteId?: string
): Promise<{ businessName: string; sources: string[]; productNames: string[] }> => {
  const allSites = getActivePluginSites();
  const sites = targetSiteId
    ? allSites.filter((s) => s.id === targetSiteId)
    : allSites;
  const targetSites = sites.length > 0 ? sites : allSites;
  if (targetSites.length === 0) return { businessName: '', sources: [], productNames: [] };

  const results = await Promise.allSettled(
    targetSites.map((site) => pluginFetch('meta', 'GET', undefined, site))
  );
  let businessName = '';
  const sourcesMap = new Map<string, string>();
  const productsSet = new Set<string>();
  results.forEach((r) => {
    if (r.status !== 'fulfilled' || !r.value) return;
    if (!businessName && r.value.businessName) businessName = r.value.businessName;
    const rawSources =
      r.value.sources ??
      r.value.order_sources ??
      r.value.orderSources ??
      r.value.source_list ??
      [];
    const sourceItems = Array.isArray(rawSources)
      ? rawSources
      : rawSources && typeof rawSources === 'object'
      ? Object.values(rawSources)
      : [];
    sourceItems.forEach((s: any) => {
      const clean =
        typeof s === 'string'
          ? s.trim()
          : String(s?.label ?? s?.name ?? s?.value ?? s?.title ?? '').trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (!sourcesMap.has(key)) sourcesMap.set(key, clean);
    });
    (r.value.productNames || []).forEach((p: string) => p && productsSet.add(p));
  });
  return {
    businessName,
    sources: Array.from(sourcesMap.values()),
    productNames: Array.from(productsSet),
  };
};

export const pluginReports = async (): Promise<{ products: Sheet1ProductReport[]; tabName: string }> => {
  const sites = getActivePluginSites();
  if (sites.length === 0) return { products: [], tabName: 'WooCommerce' };
  const results = await Promise.allSettled(sites.map((site) => pluginFetch('reports', 'GET', undefined, site)));
  const products: Sheet1ProductReport[] = [];
  results.forEach((r, sIdx) => {
    if (r.status !== 'fulfilled' || !r.value) return;
    (r.value.products || []).forEach((p: any, i: number) => {
      products.push({
        id: `plugin-${sIdx}-${i}`,
        productName: p.productName,
        rawHeader: p.productName,
        overall: p.overall,
        sources: (p.sources || []).map((s: any) => ({
          ...s,
          source: `${s.sourceName} (${s.sharePercent})`,
        })),
      });
    });
  });
  return { products, tabName: sites.length > 1 ? `WooCommerce (${sites.length})` : 'WooCommerce' };
};

export interface HubInfo {
  steadfastUrl: string;
  steadfastToken: string;
  pathaoUrl: string;
  pathaoSecret: string;
  redxUrl: string;
  carrybeeUrl: string;
  carrybeeToken: string;
  /** the website that receives every courier webhook */
  receiver: string;
  siteCount: number;
  /** per-site result of pushing the URLs into the plugin */
  connected?: Array<{ url: string; ok: boolean; error?: string }>;
  /** courier setup shared by every website of this app */
  courierSync?: { group: string; updated: number; failed: Array<{ url: string; error: string }>; source: string };
}

const HUB_COURIERS = ['steadfast', 'pathao', 'redx', 'carrybee'] as const;

const randomToken = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

/** Tokens live in the plugins, so they stay the same on every device and when the receiver site changes. */
const readLinks = (sites: PluginSiteConfig[]) =>
  Promise.all(sites.map((s) => pluginFetch('app/status', 'GET', undefined, s).then((r) => ({ ok: true, link: r }), () => ({ ok: false, link: null as any }))));

const toInfo = (receiver: string, couriers: any, siteCount: number): HubInfo => ({
  steadfastUrl: couriers.steadfast.url,
  steadfastToken: couriers.steadfast.token,
  pathaoUrl: couriers.pathao.url,
  pathaoSecret: couriers.pathao.token,
  redxUrl: couriers.redx.url,
  carrybeeUrl: couriers.carrybee.url,
  carrybeeToken: couriers.carrybee.token,
  receiver,
  siteCount,
});

interface CourierSnap {
  data: Record<string, any>;
  rev: number;
  group: string;
  hasData: boolean;
}

const newGroupId = () => `g-${randomToken().slice(0, 12)}`;

const readCourierSnaps = (sites: PluginSiteConfig[]) =>
  Promise.all(
    sites.map((s) =>
      pluginFetch('app/couriers', 'GET', undefined, s).then(
        (r) => ({ ok: true, snap: r as CourierSnap }),
        () => ({ ok: false, snap: null as any as CourierSnap })
      )
    )
  );

/**
 * ONE courier setup for every website under this app.
 * - the group id lives in the plugins (the group most websites already have wins, so a second device never starts a new group)
 * - websites already in the group: the newest edit (highest rev) is the truth
 * - websites that were in another app / never synced: they take the group's data (the new app overrides them)
 * - a brand new group (nobody in it yet): seeded from the website that already has the newest courier data
 * Edits made later in any plugin are pushed to the other plugins by the plugins themselves.
 */
const syncCourierSetup = async (
  sites: PluginSiteConfig[]
): Promise<{ group: string; updated: number; failed: Array<{ url: string; error: string }>; source: string }> => {
  const snaps = await readCourierSnaps(sites);
  const failed: Array<{ url: string; error: string }> = [];
  snaps.forEach((r, i) => {
    if (!r.ok) failed.push({ url: sites[i].url, error: 'প্লাগিন আপডেট করুন (১.৩৫.০ বা নতুন) / সাইটে পৌঁছানো যায়নি' });
  });
  const live = snaps.map((r, i) => ({ ...r, site: sites[i] })).filter((r) => r.ok && r.snap);
  if (live.length === 0) return { group: '', updated: 0, failed, source: '' };

  // group: most common among websites, the earliest website wins a tie
  const count = new Map<string, number>();
  live.forEach((r) => {
    if (r.snap.group) count.set(r.snap.group, (count.get(r.snap.group) || 0) + 1);
  });
  let group = '';
  let best = 0;
  live.forEach((r) => {
    const g = r.snap.group;
    if (g && (count.get(g) || 0) > best) {
      best = count.get(g) || 0;
      group = g;
    }
  });
  if (!group) group = newGroupId();

  const members = live.filter((r) => r.snap.group === group);
  let source: (typeof live)[number] | undefined;
  let rev = 0;
  if (members.length) {
    source = members.reduce((a, b) => (b.snap.rev > a.snap.rev ? b : a));
    rev = source.snap.rev || Date.now();
  } else {
    const withData = live.filter((r) => r.snap.hasData);
    source = withData.length ? withData.reduce((a, b) => (b.snap.rev > a.snap.rev ? b : a)) : live[0];
    rev = Date.now();
  }

  const targets = live.filter((r) => !(r.snap.group === group && r.snap.rev === rev));
  let updated = 0;
  await Promise.all(
    targets.map(async (t) => {
      try {
        await pluginFetch('app/couriers', 'POST', { data: source!.snap.data, rev, group, force: true, from: 'app' }, t.site);
        updated += 1;
      } catch (e: any) {
        failed.push({ url: t.site.url, error: e?.message || 'সিঙ্ক হয়নি' });
      }
    })
  );
  return { group, updated, failed, source: source.site.url };
};

/**
 * The first website in the list receives all courier webhooks; its URL is pushed to every plugin.
 * Every plugin also learns who else is in the group, and the courier setup is made identical on all of them.
 */
export const pluginSetupHub = async (): Promise<HubInfo> => {
  const sites = getActivePluginSites();
  if (!sites.length) throw new Error('আগে ওয়েবসাইট কানেক্ট করুন');
  const links = await readLinks(sites);
  const receiver = normalizeSiteUrl(sites[0].url);
  const couriers: any = {};
  for (const c of HUB_COURIERS) {
    let token = links.map((l) => l.link?.couriers?.[c]?.token).find(Boolean);
    if (!token) {
      // never invent a new token while a site is unreachable: it may hold the one already set at the courier
      if (links.some((l) => !l.ok)) throw new Error('সব ওয়েবসাইটে পৌঁছানো যায়নি — প্লাগিন API Key ও সাইট চেক করুন');
      token = randomToken();
    }
    const url = `${receiver}/wp-json/aibd/v1/hook/${c}${c === 'redx' ? `?token=${token}` : ''}`;
    couriers[c] = { url, token };
  }
  const connected = await Promise.all(
    sites.map(async (s, i) => {
      const peers = i === 0 ? sites.slice(1).map((p) => ({ url: normalizeSiteUrl(p.url), key: p.key })) : [];
      const others = sites.filter((o) => o.id !== s.id).map((o) => ({ url: normalizeSiteUrl(o.url), key: o.key }));
      try {
        await pluginFetch('app/connect', 'POST', { ...couriers, receiver, peers, sites: others }, s);
        return { url: s.url, ok: true };
      } catch (e: any) {
        return { url: s.url, ok: false, error: e?.message || 'সাইটে পৌঁছানো যায়নি' };
      }
    })
  );
  let courierSync: HubInfo['courierSync'];
  try {
    courierSync = await syncCourierSetup(sites);
  } catch (e: any) {
    courierSync = { group: '', updated: 0, source: '', failed: [{ url: '', error: e?.message || 'কুরিয়ার সিঙ্ক হয়নি' }] };
  }
  return { ...toInfo(receiver, couriers, sites.length), connected, courierSync };
};

/** The website was removed from this app: its courier data stays there (visible), but it is locked until a new app connects it. */
export const pluginDisconnectSite = async (site: PluginSiteConfig): Promise<void> => {
  if (!site?.url || !site?.key) return;
  try {
    await pluginFetch('app/disconnect', 'POST', {}, { ...site, url: normalizeSiteUrl(site.url) });
  } catch {
    /* the site is offline: it stays as it is */
  }
};

/** Silent version: runs by itself whenever the connected websites change (no button needed). */
let autoHubBusy = false;
export const pluginAutoHub = async (): Promise<HubInfo | null> => {
  if (autoHubBusy || getActivePluginSites().length === 0) return null;
  autoHubBusy = true;
  try {
    return await pluginSetupHub();
  } catch {
    return null; // a site is offline: tried again on the next change
  } finally {
    autoHubBusy = false;
  }
};

/** Read the callback URLs stored in the receiver site (changes nothing). */
export const pluginGetHubInfo = async (): Promise<HubInfo | null> => {
  const sites = getActivePluginSites();
  if (!sites.length) return null;
  try {
    const link = await pluginFetch('app/status', 'GET', undefined, sites[0]);
    return link?.connected && link.receiver ? toInfo(link.receiver, link.couriers, sites.length) : null;
  } catch {
    return null;
  }
};
