const fs = require('fs');
const path = require('path');

const AGGRESSIVE_SUBDOMAINS = new Set([
  'pixel',
  'telemetry',
  'metrics',
  'beacon',
  'analytics',
  'track',
  'tracker',
  'ads',
  'adserver'
]);

const AGGRESSIVE_PATH_FRAGMENTS = [
  '/gtag/js',
  '/fbevents.js',
  '/analytics.js',
  '/gtm.js',
  '/collect?',
  '/pixel.gif',
  '/beacon'
];

class AetherShield {
  constructor({ session, getTabDomainByWebContentsId, onStatsChanged }) {
    this.session = session;
    this.getTabDomainByWebContentsId = getTabDomainByWebContentsId;
    this.onStatsChanged = onStatsChanged;
    this.enabled = true;
    this.aggressive = false;
    this.pausedDomains = new Set();
    this.blockedByWc = new Map();
    this.totalBlocked = 0;
    this.domainSet = new Set();
    this._attached = false;

    this._loadBlocklist();
  }

  _loadBlocklist() {
    try {
      const raw = fs.readFileSync(path.join(__dirname, 'blocklist.json'), 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.domains)) {
        for (let i = 0; i < parsed.domains.length; i++) {
          const clean = String(parsed.domains[i] || '').trim().toLowerCase();
          if (clean) this.domainSet.add(clean);
        }
      }
    } catch (err) {
      console.error('Failed to load blocklist.json:', err);
    }
  }

  configure({ enabled, pausedDomains, aggressive } = {}) {
    if (typeof enabled === 'boolean') this.enabled = enabled;
    if (typeof aggressive === 'boolean') this.aggressive = aggressive;
    if (Array.isArray(pausedDomains)) {
      this.pausedDomains = new Set(pausedDomains.map(d => String(d).toLowerCase()));
    }
  }

  setAggressive(val) {
    this.aggressive = Boolean(val);
    this.onStatsChanged?.();
    return this.getSnapshot();
  }

  isHostBlocked(hostname) {
    if (!hostname) return false;
    let host = hostname.toLowerCase();
    if (this.domainSet.has(host)) return true;
    let idx = host.indexOf('.');
    while (idx !== -1) {
      host = host.slice(idx + 1);
      if (this.domainSet.has(host)) return true;
      idx = host.indexOf('.');
    }
    return false;
  }

  isDomainPaused(domain) {
    if (!domain) return false;
    return this.pausedDomains.has(domain.toLowerCase());
  }

  toggleGlobal(next) {
    this.enabled = typeof next === 'boolean' ? next : !this.enabled;
    this.onStatsChanged?.();
    return this.getSnapshot();
  }

  toggleDomainPause(domain) {
    if (!domain) return this.getSnapshot();
    const d = domain.toLowerCase();
    if (this.pausedDomains.has(d)) this.pausedDomains.delete(d);
    else this.pausedDomains.add(d);
    this.onStatsChanged?.();
    return this.getSnapshot();
  }

  resetCountForWebContents(wcId) {
    if (typeof wcId === 'number') {
      this.blockedByWc.set(wcId, 0);
    }
  }

  getCountForWebContents(wcId) {
    return this.blockedByWc.get(wcId) || 0;
  }

  getSnapshot() {
    const byWc = {};
    for (const [k, v] of this.blockedByWc.entries()) byWc[k] = v;
    return {
      enabled: this.enabled,
      aggressive: this.aggressive,
      pausedDomains: Array.from(this.pausedDomains),
      totalBlocked: this.totalBlocked,
      byWc,
      ruleCount: this.domainSet.size
    };
  }

  _isAggressiveMatch(urlObj, pageDomain) {
    const host = urlObj.hostname.toLowerCase();
    if (!pageDomain || host === pageDomain || host.endsWith('.' + pageDomain)) {
      return false;
    }

    const firstDot = host.indexOf('.');
    if (firstDot > 0) {
      const firstLabel = host.slice(0, firstDot);
      if (AGGRESSIVE_SUBDOMAINS.has(firstLabel)) return true;
    }

    const pathLower = urlObj.pathname.toLowerCase();
    const searchLower = urlObj.search.toLowerCase();
    const fullPath = searchLower ? pathLower + searchLower : pathLower;
    for (let i = 0; i < AGGRESSIVE_PATH_FRAGMENTS.length; i++) {
      if (fullPath.includes(AGGRESSIVE_PATH_FRAGMENTS[i])) return true;
    }
    return false;
  }

  evaluateRequest(details) {
    if (!this.enabled) return false;
    if (details.resourceType === 'mainFrame') return false;

    let urlObj = null;
    try {
      urlObj = new URL(details.url);
      if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') return false;
    } catch {
      return false;
    }

    const pageDomain = this.getTabDomainByWebContentsId?.(details.webContentsId) || '';
    if (pageDomain && this.isDomainPaused(pageDomain)) return false;

    if (this.isHostBlocked(urlObj.hostname)) return true;
    if (this.aggressive && this._isAggressiveMatch(urlObj, pageDomain)) return true;

    return false;
  }

  attach() {
    if (this._attached || !this.session) return;
    this._attached = true;

    this.session.webRequest.onBeforeRequest((details, callback) => {
      const shouldBlock = this.evaluateRequest(details);
      if (shouldBlock) {
        this.totalBlocked += 1;
        if (typeof details.webContentsId === 'number') {
          this.blockedByWc.set(
            details.webContentsId,
            (this.blockedByWc.get(details.webContentsId) || 0) + 1
          );
        }
        this.onStatsChanged?.(details.webContentsId);
        callback({ cancel: true });
        return;
      }
      callback({ cancel: false });
    });
  }
}

module.exports = { AetherShield };
