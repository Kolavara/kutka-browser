const fs = require('fs');
const path = require('path');
const tls = require('tls');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { app, BaseWindow, WebContentsView, ipcMain, safeStorage, session, shell, powerMonitor, dialog } = require('electron');
const { JarvisService } = require('./jarvis');
const { AetherShield } = require('./adblocker');
const { KutkaUpdater } = require('./updater');

const WORKSPACES = ['Core', 'Studio', 'Labs'];

const INTERNAL_URLS = new Set([
  'kutka://start',
  'kutka://telemetry',
  'https://kutka.dev/architecture',
  'aether://start',
  'aether://telemetry',
  'https://aether.dev/architecture'
]);

const DEFAULT_BOOKMARKS = [
  { id: 'start', title: 'Start Page', url: 'kutka://start', icon: 'grid' },
  { id: 'arch', title: 'Architecture', url: 'https://kutka.dev/architecture', icon: 'layers' },
  { id: 'telemetry', title: 'Telemetry', url: 'kutka://telemetry', icon: 'activity' },
  { id: 'github', title: 'GitHub', url: 'https://github.com', icon: 'code' }
];

const SECURITY_PRESETS = {
  standard: {
    preset: 'standard',
    httpsOnly: false,
    blockThirdPartyCookies: false,
    aggressiveBlocking: false,
    alwaysAskPermissions: false
  },
  strict: {
    preset: 'strict',
    httpsOnly: true,
    blockThirdPartyCookies: true,
    aggressiveBlocking: true,
    alwaysAskPermissions: true
  }
};

const PERMISSION_KEYS = ['camera', 'microphone', 'geolocation', 'notifications', 'clipboard'];

const SENSITIVE_DOMAIN_PATTERNS = [
  /(^|\.)accounts\.google\.com$/i,
  /(^|\.)(login|signin|auth|sso|oauth|id|account|vault)\./i,
  /(^|\.)(chase|bankofamerica|wellsfargo|citibank|capitalone|hsbc|barclays|hdfcbank|icicibank|sbi\.co\.in)\./i,
  /bank/i,
  /(^|\.)(paypal|stripe|wise|venmo|revolut|coinbase|binance|kraken)\.com$/i,
  /(^|\.)(1password|bitwarden|dashlane|lastpass)\.(com|io)$/i
];

function migrateLegacyUrl(url) {
  const s = String(url || '').trim();
  if (s === 'aether://start') return 'kutka://start';
  if (s === 'aether://telemetry') return 'kutka://telemetry';
  if (s === 'https://aether.dev/architecture') return 'https://kutka.dev/architecture';
  if (s.startsWith('aether://')) return 'kutka://' + s.slice('aether://'.length);
  return s;
}

function createDefaultWorkspaces() {
  return {
    Core: {
      activeTabId: 'tab-start',
      tabs: [
        { id: 'tab-start', url: 'kutka://start', title: 'Start Page' },
        { id: 'tab-arch', url: 'https://kutka.dev/architecture', title: 'Architecture' },
        { id: 'tab-telemetry', url: 'kutka://telemetry', title: 'Telemetry' }
      ]
    },
    Studio: {
      activeTabId: 'tab-studio-start',
      tabs: [{ id: 'tab-studio-start', url: 'kutka://start', title: 'Start Page' }]
    },
    Labs: {
      activeTabId: 'tab-labs-start',
      tabs: [{ id: 'tab-labs-start', url: 'kutka://start', title: 'Start Page' }]
    }
  };
}

const DEFAULT_PERFORMANCE = {
  tabSleepMinutes: 10,
  efficiencyMode: 'auto'
};

function createDefaultBookmarkFolders() {
  return [
    {
      id: 'default',
      name: 'Bookmarks',
      items: DEFAULT_BOOKMARKS.map((b, idx) => ({
        id: b.id || `bm-def-${idx}`,
        title: b.title,
        url: b.url,
        createdAt: Date.now()
      }))
    }
  ];
}

function createDefaultWorkspaceFolders() {
  return { Core: [], Studio: [], Labs: [] };
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function escapeHtmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseNetscapeBookmarksHtml(html) {
  const src = String(html || '');
  const folders = [];
  const rootItems = [];
  const folderStack = [];
  const tokenRx = /<H3[^>]*>([\s\S]*?)<\/H3>|<A[^>]*HREF=["']([^"']+)["'][^>]*>([\s\S]*?)<\/A>|<\/DL>/gi;
  let match;

  while ((match = tokenRx.exec(src)) !== null) {
    if (match[1] !== undefined) {
      const folderName = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, '')).trim() || 'Imported Folder';
      const folder = {
        id: `bmf-${Date.now()}-${folders.length + 1}`,
        name: folderName,
        items: []
      };
      folders.push(folder);
      folderStack.push(folder);
    } else if (match[2] !== undefined) {
      const url = decodeHtmlEntities(match[2]).trim();
      const title = decodeHtmlEntities((match[3] || '').replace(/<[^>]+>/g, '')).trim() || url;
      if (isSafeWebUrl(url) || isInternalUrl(url)) {
        const entry = {
          id: `bm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          title,
          url,
          createdAt: Date.now()
        };
        const currentFolder = folderStack[folderStack.length - 1];
        if (currentFolder) currentFolder.items.push(entry);
        else rootItems.push(entry);
      }
    } else {
      if (folderStack.length > 0) folderStack.pop();
    }
  }

  if (rootItems.length > 0) {
    folders.unshift({
      id: `bmf-root-${Date.now()}`,
      name: 'Imported Bookmarks',
      items: rootItems
    });
  }
  return folders.filter(f => f.items.length > 0);
}

function exportNetscapeBookmarksHtml(bookmarkFolders = []) {
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Kutka Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>'
  ];

  for (const folder of bookmarkFolders) {
    lines.push(`  <DT><H3>${escapeHtmlAttr(folder.name || 'Bookmarks')}</H3>`);
    lines.push('  <DL><p>');
    for (const item of (folder.items || [])) {
      lines.push(`    <DT><A HREF="${escapeHtmlAttr(item.url)}">${escapeHtmlAttr(item.title || item.url)}</A>`);
    }
    lines.push('  </DL><p>');
  }

  lines.push('</DL><p>');
  return lines.join('\n');
}

const DEFAULT_PREFERENCES = {
  theme: 'dark',
  tabLayout: 'vertical',
  model: 'Gemini 3.8 Flash',
  pinnedBookmarks: DEFAULT_BOOKMARKS,
  bookmarkFolders: createDefaultBookmarkFolders(),
  browsingHistory: [],
  workspaceFolders: createDefaultWorkspaceFolders(),
  activeWorkspace: 'Core',
  workspaces: createDefaultWorkspaces(),
  shield: { enabled: true, pausedDomains: [] },
  security: { ...SECURITY_PRESETS.standard },
  performance: { ...DEFAULT_PERFORMANCE },
  sitePermissions: {},
  jarvisDomainOverrides: {}
};

function isInternalUrl(url) {
  return !url || url.startsWith('kutka://') || url.startsWith('aether://') || INTERNAL_URLS.has(url);
}

function isSensitiveDomain(domain) {
  if (!domain) return false;
  const clean = String(domain).toLowerCase();
  return SENSITIVE_DOMAIN_PATTERNS.some(rx => rx.test(clean));
}

function isSafeWebUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function safeOpenExternal(raw) {
  if (!isSafeWebUrl(raw)) return false;
  shell.openExternal(raw).catch(() => {});
  return true;
}

function normalizeUrl(raw, httpsOnly = false) {
  const s = String(raw || '').trim();
  if (!s) return 'kutka://start';
  if (/^(kutka|aether):\/\//i.test(s)) return migrateLegacyUrl(s);
  if (/^https?:\/\//i.test(s)) {
    if (httpsOnly && /^http:\/\//i.test(s)) {
      try {
        const u = new URL(s);
        if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1' && u.hostname !== '[::1]') {
          u.protocol = 'https:';
          return u.toString();
        }
      } catch {}
    }
    return s;
  }
  if (/^(javascript|vbscript|data|file):/i.test(s)) {
    return 'kutka://start';
  }
  if (s.includes('.') && !s.includes(' ')) return 'https://' + s;
  return 'https://www.google.com/search?q=' + encodeURIComponent(s);
}

function getHostname(url) {
  if (!url || isInternalUrl(url)) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

function getOrigin(url) {
  if (!url || isInternalUrl(url)) return '';
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin;
  } catch {
    return '';
  }
}

function isLocalhostHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function isSameSiteOrSubdomain(hostA, hostB) {
  if (!hostA || !hostB) return false;
  const a = hostA.toLowerCase();
  const b = hostB.toLowerCase();
  if (a === b) return true;
  const rootA = a.split('.').slice(-2).join('.');
  const rootB = b.split('.').slice(-2).join('.');
  return rootA === rootB;
}

const tlsInfoCache = new Map();

function inspectTlsCertificate(hostname, port = 443) {
  if (!hostname) return Promise.resolve(null);
  const key = `${hostname}:${port}`;
  const cached = tlsInfoCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < 10 * 60 * 1000) {
    return Promise.resolve(cached);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    try {
      const socket = tls.connect(
        {
          host: hostname,
          port: Number(port) || 443,
          servername: hostname,
          rejectUnauthorized: true,
          timeout: 1500
        },
        () => {
          try {
            const cert = socket.getPeerCertificate(false);
            const protocol = socket.getProtocol() || 'TLS 1.3';
            const issuer = cert?.issuer?.O || cert?.issuer?.CN || 'Trusted CA';
            const info = {
              protocol,
              issuer,
              subject: cert?.subject?.CN || hostname,
              validFrom: cert?.valid_from || '',
              validTo: cert?.valid_to || '',
              authorized: socket.authorized !== false,
              fetchedAt: Date.now()
            };
            tlsInfoCache.set(key, info);
            socket.end();
            finish(info);
          } catch {
            socket.destroy();
            finish(null);
          }
        }
      );

      socket.on('timeout', () => {
        socket.destroy();
        finish(null);
      });

      socket.on('error', () => {
        socket.destroy();
        finish(null);
      });
    } catch {
      finish(null);
    }
  });
}

class PreferencesStore {
  constructor() {
    this.filePath = null;
    this.data = {
      ...DEFAULT_PREFERENCES,
      workspaces: createDefaultWorkspaces(),
      bookmarkFolders: createDefaultBookmarkFolders(),
      workspaceFolders: createDefaultWorkspaceFolders(),
      browsingHistory: [],
      shield: { enabled: true, pausedDomains: [] },
      security: { ...SECURITY_PRESETS.standard },
      performance: { ...DEFAULT_PERFORMANCE },
      sitePermissions: {},
      jarvisDomainOverrides: {},
      geminiApiKeyEnc: null,
      geminiApiKeyPlain: null,
      openrouterApiKeyEnc: null,
      openrouterApiKeyPlain: null
    };
  }

  init() {
    const userDataDir = app.getPath('userData');
    this.filePath = path.join(userDataDir, 'kutka-preferences.json');
    let loadPath = fs.existsSync(this.filePath) ? this.filePath : null;
    if (!loadPath) {
      const legacyCandidates = [
        path.join(userDataDir, 'aether-preferences.json')
      ];
      const resolvedUserData = path.resolve(userDataDir).toLowerCase();
      const resolvedAppData = path.resolve(app.getPath('appData')).toLowerCase();
      if (resolvedUserData.startsWith(resolvedAppData)) {
        legacyCandidates.push(
          path.join(app.getPath('appData'), 'aether-browser', 'aether-preferences.json'),
          path.join(app.getPath('appData'), 'Aether Browser', 'aether-preferences.json'),
          path.join(app.getPath('appData'), 'kutka-browser', 'aether-preferences.json')
        );
      }
      loadPath = legacyCandidates.find(p => fs.existsSync(p)) || null;
    }
    try {
      if (loadPath && fs.existsSync(loadPath)) {
        const parsed = JSON.parse(fs.readFileSync(loadPath, 'utf8'));
        const defaultsWs = createDefaultWorkspaces();
        const savedWs = parsed.workspaces && typeof parsed.workspaces === 'object' ? parsed.workspaces : {};
        const mergedWs = {};
        for (const ws of WORKSPACES) {
          const entry = savedWs[ws];
          if (entry && Array.isArray(entry.tabs) && entry.tabs.length > 0) {
            mergedWs[ws] = {
              activeTabId: entry.activeTabId || entry.tabs[0].id,
              tabs: entry.tabs.map(t => ({
                id: String(t.id || `tab-${ws.toLowerCase()}-${Date.now()}`),
                url: migrateLegacyUrl(t.url || 'kutka://start'),
                title: String(t.title || 'Start Page'),
                pinned: Boolean(t.pinned),
                folderId: t.folderId ? String(t.folderId) : null
              }))
            };
          } else {
            mergedWs[ws] = defaultsWs[ws];
          }
        }

        const savedWsFolders = parsed.workspaceFolders && typeof parsed.workspaceFolders === 'object'
          ? parsed.workspaceFolders
          : {};
        const mergedWsFolders = {};
        for (const ws of WORKSPACES) {
          mergedWsFolders[ws] = Array.isArray(savedWsFolders[ws])
            ? savedWsFolders[ws].map(f => ({
                id: String(f.id || `wsf-${Date.now()}`),
                name: String(f.name || 'Folder'),
                collapsed: Boolean(f.collapsed)
              }))
            : [];
        }

        const savedBmFolders = Array.isArray(parsed.bookmarkFolders) && parsed.bookmarkFolders.length
          ? parsed.bookmarkFolders.map(f => ({
              id: String(f.id || `bmf-${Date.now()}`),
              name: String(f.name || 'Bookmarks'),
              items: Array.isArray(f.items)
                ? f.items.map(it => ({
                    id: String(it.id || `bm-${Date.now()}`),
                    title: String(it.title || it.url || 'Bookmark'),
                    url: migrateLegacyUrl(it.url || 'kutka://start'),
                    createdAt: Number(it.createdAt) || Date.now()
                  }))
                : []
            }))
          : createDefaultBookmarkFolders();

        const savedHistory = Array.isArray(parsed.browsingHistory)
          ? parsed.browsingHistory.slice(0, 500)
          : [];

        const savedSec = parsed.security && typeof parsed.security === 'object' ? parsed.security : {};
        const preset = ['standard', 'strict', 'custom'].includes(savedSec.preset) ? savedSec.preset : 'standard';
        const baseSec = preset === 'strict' ? SECURITY_PRESETS.strict : SECURITY_PRESETS.standard;

        const savedPerf = parsed.performance && typeof parsed.performance === 'object' ? parsed.performance : {};
        const validMinutes = [0, 5, 10, 30].includes(Number(savedPerf.tabSleepMinutes))
          ? Number(savedPerf.tabSleepMinutes)
          : 10;
        const validEff = ['auto', 'on', 'off'].includes(savedPerf.efficiencyMode)
          ? savedPerf.efficiencyMode
          : 'auto';

        this.data = {
          ...DEFAULT_PREFERENCES,
          ...parsed,
          tabLayout: parsed.tabLayout === 'horizontal' ? 'horizontal' : 'vertical',
          activeWorkspace: WORKSPACES.includes(parsed.activeWorkspace) ? parsed.activeWorkspace : 'Core',
          workspaces: mergedWs,
          workspaceFolders: mergedWsFolders,
          bookmarkFolders: savedBmFolders,
          browsingHistory: savedHistory,
          shield: {
            enabled: parsed.shield?.enabled !== false,
            pausedDomains: Array.isArray(parsed.shield?.pausedDomains) ? parsed.shield.pausedDomains : []
          },
          security: preset === 'custom'
            ? {
                preset: 'custom',
                httpsOnly: Boolean(savedSec.httpsOnly),
                blockThirdPartyCookies: Boolean(savedSec.blockThirdPartyCookies),
                aggressiveBlocking: Boolean(savedSec.aggressiveBlocking),
                alwaysAskPermissions: Boolean(savedSec.alwaysAskPermissions)
              }
            : { ...baseSec },
          performance: {
            tabSleepMinutes: validMinutes,
            efficiencyMode: validEff
          },
          sitePermissions: parsed.sitePermissions && typeof parsed.sitePermissions === 'object'
            ? parsed.sitePermissions
            : {},
          jarvisDomainOverrides: parsed.jarvisDomainOverrides && typeof parsed.jarvisDomainOverrides === 'object'
            ? parsed.jarvisDomainOverrides
            : {},
          pinnedBookmarks: Array.isArray(parsed.pinnedBookmarks) && parsed.pinnedBookmarks.length
            ? parsed.pinnedBookmarks.map(b => ({ ...b, url: migrateLegacyUrl(b.url) }))
            : DEFAULT_BOOKMARKS
        };
        if (loadPath !== this.filePath) {
          this._persist();
        }
      }
    } catch {
      this.data = {
        ...DEFAULT_PREFERENCES,
        workspaces: createDefaultWorkspaces(),
        shield: { enabled: true, pausedDomains: [] },
        security: { ...SECURITY_PRESETS.standard },
        sitePermissions: {},
        jarvisDomainOverrides: {},
        geminiApiKeyEnc: null,
        geminiApiKeyPlain: null,
        openrouterApiKeyEnc: null,
        openrouterApiKeyPlain: null
      };
    }
  }

  _persist() {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf8');
    } catch (err) {
      console.error('Failed to persist preferences:', err);
    }
  }

  getSecuritySettings() {
    return { ...this.data.security };
  }

  setSecurityPreset(preset) {
    if (preset === 'standard' || preset === 'strict') {
      this.data.security = { ...SECURITY_PRESETS[preset] };
    } else if (preset === 'custom') {
      this.data.security = { ...this.data.security, preset: 'custom' };
    }
    this._persist();
    return this.getSecuritySettings();
  }

  updateCustomSecurity(patch = {}) {
    this.data.security = {
      ...this.data.security,
      preset: 'custom',
      httpsOnly: typeof patch.httpsOnly === 'boolean' ? patch.httpsOnly : this.data.security.httpsOnly,
      blockThirdPartyCookies: typeof patch.blockThirdPartyCookies === 'boolean'
        ? patch.blockThirdPartyCookies
        : this.data.security.blockThirdPartyCookies,
      aggressiveBlocking: typeof patch.aggressiveBlocking === 'boolean'
        ? patch.aggressiveBlocking
        : this.data.security.aggressiveBlocking,
      alwaysAskPermissions: typeof patch.alwaysAskPermissions === 'boolean'
        ? patch.alwaysAskPermissions
        : this.data.security.alwaysAskPermissions
    };
    this._persist();
    return this.getSecuritySettings();
  }

  getSitePermissions(origin) {
    const existing = (origin && this.data.sitePermissions?.[origin]) || {};
    const out = {};
    for (const k of PERMISSION_KEYS) {
      const v = existing[k];
      out[k] = v === 'allow' || v === 'block' ? v : 'ask';
    }
    return out;
  }

  getSitePermission(origin, permKey) {
    if (!origin || !PERMISSION_KEYS.includes(permKey)) return 'ask';
    const v = this.data.sitePermissions?.[origin]?.[permKey];
    return v === 'allow' || v === 'block' ? v : 'ask';
  }

  setSitePermission(origin, permKey, decision) {
    if (!origin || !PERMISSION_KEYS.includes(permKey)) return this.getSitePermissions(origin);
    const val = decision === 'allow' || decision === 'block' ? decision : 'ask';
    if (!this.data.sitePermissions[origin]) this.data.sitePermissions[origin] = {};
    this.data.sitePermissions[origin][permKey] = val;
    this._persist();
    return this.getSitePermissions(origin);
  }

  isJarvisBlockedForDomain(domain) {
    if (!domain) return false;
    const d = String(domain).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(this.data.jarvisDomainOverrides || {}, d)) {
      return Boolean(this.data.jarvisDomainOverrides[d]);
    }
    return isSensitiveDomain(d);
  }

  setJarvisDomainBlocked(domain, blocked) {
    if (!domain) return false;
    const d = String(domain).toLowerCase();
    if (!this.data.jarvisDomainOverrides) this.data.jarvisDomainOverrides = {};
    this.data.jarvisDomainOverrides[d] = Boolean(blocked);
    this._persist();
    return this.isJarvisBlockedForDomain(d);
  }

  getPerformanceSettings() {
    const p = this.data.performance || DEFAULT_PERFORMANCE;
    return {
      tabSleepMinutes: [0, 5, 10, 30].includes(Number(p.tabSleepMinutes)) ? Number(p.tabSleepMinutes) : 10,
      efficiencyMode: ['auto', 'on', 'off'].includes(p.efficiencyMode) ? p.efficiencyMode : 'auto'
    };
  }

  updatePerformanceSettings(patch = {}) {
    const cur = this.getPerformanceSettings();
    const nextMin = patch.tabSleepMinutes !== undefined && [0, 5, 10, 30].includes(Number(patch.tabSleepMinutes))
      ? Number(patch.tabSleepMinutes)
      : cur.tabSleepMinutes;
    const nextEff = ['auto', 'on', 'off'].includes(patch.efficiencyMode)
      ? patch.efficiencyMode
      : cur.efficiencyMode;
    this.data.performance = { tabSleepMinutes: nextMin, efficiencyMode: nextEff };
    this._persist();
    return this.getPerformanceSettings();
  }

  getBookmarks() {
    const folders = Array.isArray(this.data.bookmarkFolders) && this.data.bookmarkFolders.length
      ? this.data.bookmarkFolders
      : createDefaultBookmarkFolders();
    return folders.map(f => ({
      id: f.id,
      name: f.name,
      items: Array.isArray(f.items) ? f.items.map(it => ({ ...it })) : []
    }));
  }

  addBookmark({ folderId = 'default', title = '', url = '' } = {}) {
    const cleanUrl = String(url || '').trim();
    if (!cleanUrl || (!isSafeWebUrl(cleanUrl) && !isInternalUrl(cleanUrl))) {
      return this.getBookmarks();
    }
    if (!Array.isArray(this.data.bookmarkFolders) || !this.data.bookmarkFolders.length) {
      this.data.bookmarkFolders = createDefaultBookmarkFolders();
    }
    let folder = this.data.bookmarkFolders.find(f => f.id === folderId) || this.data.bookmarkFolders[0];
    if (!Array.isArray(folder.items)) folder.items = [];
    const existing = folder.items.find(it => it.url === cleanUrl);
    if (existing) {
      if (title) existing.title = String(title).trim();
    } else {
      folder.items.unshift({
        id: `bm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        title: String(title || cleanUrl).trim(),
        url: cleanUrl,
        createdAt: Date.now()
      });
    }
    this._persist();
    return this.getBookmarks();
  }

  createBookmarkFolder(name = 'New Folder') {
    const cleanName = String(name || '').trim() || 'New Folder';
    if (!Array.isArray(this.data.bookmarkFolders)) {
      this.data.bookmarkFolders = createDefaultBookmarkFolders();
    }
    const created = {
      id: `bmf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: cleanName,
      items: []
    };
    this.data.bookmarkFolders.push(created);
    this._persist();
    return { folders: this.getBookmarks(), created };
  }

  removeBookmark(folderId, itemId) {
    if (!Array.isArray(this.data.bookmarkFolders)) return this.getBookmarks();
    if (!itemId && folderId && folderId !== 'default') {
      this.data.bookmarkFolders = this.data.bookmarkFolders.filter(f => f.id !== folderId);
    } else {
      const folder = this.data.bookmarkFolders.find(f => f.id === folderId);
      if (folder && Array.isArray(folder.items)) {
        folder.items = folder.items.filter(it => it.id !== itemId);
      }
    }
    this._persist();
    return this.getBookmarks();
  }

  importBookmarkFolders(parsedFolders = []) {
    if (!Array.isArray(parsedFolders) || !parsedFolders.length) return this.getBookmarks();
    if (!Array.isArray(this.data.bookmarkFolders)) {
      this.data.bookmarkFolders = createDefaultBookmarkFolders();
    }
    for (const incoming of parsedFolders) {
      let target = this.data.bookmarkFolders.find(f => f.name.toLowerCase() === String(incoming.name || '').toLowerCase());
      if (!target) {
        target = {
          id: incoming.id || `bmf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: incoming.name || 'Imported',
          items: []
        };
        this.data.bookmarkFolders.push(target);
      }
      const seen = new Set((target.items || []).map(it => it.url));
      for (const it of (incoming.items || [])) {
        if (!seen.has(it.url)) {
          target.items.push(it);
          seen.add(it.url);
        }
      }
    }
    this._persist();
    return this.getBookmarks();
  }

  addHistoryEntry({ url = '', title = '' } = {}) {
    const cleanUrl = String(url || '').trim();
    if (!cleanUrl || isInternalUrl(cleanUrl) || !isSafeWebUrl(cleanUrl)) return;
    if (!Array.isArray(this.data.browsingHistory)) this.data.browsingHistory = [];
    const now = Date.now();
    const top = this.data.browsingHistory[0];
    if (top && top.url === cleanUrl && now - top.visitedAt < 10000) {
      if (title && title !== cleanUrl) top.title = title;
      top.visitedAt = now;
    } else {
      this.data.browsingHistory.unshift({
        id: `hist-${now}-${Math.random().toString(36).slice(2, 6)}`,
        url: cleanUrl,
        title: String(title || cleanUrl),
        visitedAt: now
      });
      if (this.data.browsingHistory.length > 500) {
        this.data.browsingHistory.length = 500;
      }
    }
    this._persist();
  }

  getHistory(query = '') {
    const list = Array.isArray(this.data.browsingHistory) ? this.data.browsingHistory : [];
    const q = String(query || '').trim().toLowerCase();
    if (!q) return list.slice(0, 200);
    return list.filter(item =>
      String(item.title || '').toLowerCase().includes(q) ||
      String(item.url || '').toLowerCase().includes(q)
    ).slice(0, 200);
  }

  clearHistory() {
    this.data.browsingHistory = [];
    this._persist();
    return [];
  }

  getWorkspaceFolders(ws = 'Core') {
    const wf = this.data.workspaceFolders || createDefaultWorkspaceFolders();
    return Array.isArray(wf[ws]) ? wf[ws].map(f => ({ ...f })) : [];
  }

  createWorkspaceFolder(ws = 'Core', name = 'Group') {
    if (!WORKSPACES.includes(ws)) return [];
    if (!this.data.workspaceFolders) this.data.workspaceFolders = createDefaultWorkspaceFolders();
    if (!Array.isArray(this.data.workspaceFolders[ws])) this.data.workspaceFolders[ws] = [];
    const cleanName = String(name || '').trim() || 'Tab Group';
    this.data.workspaceFolders[ws].push({
      id: `wsf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: cleanName,
      collapsed: false
    });
    this._persist();
    return this.getWorkspaceFolders(ws);
  }

  toggleWorkspaceFolderCollapse(ws = 'Core', folderId) {
    const list = this.data.workspaceFolders?.[ws];
    if (!Array.isArray(list)) return [];
    const folder = list.find(f => f.id === folderId);
    if (folder) {
      folder.collapsed = !folder.collapsed;
      this._persist();
    }
    return this.getWorkspaceFolders(ws);
  }

  getPublicPreferences() {
    return {
      theme: this.data.theme === 'light' ? 'light' : 'dark',
      tabLayout: this.data.tabLayout === 'horizontal' ? 'horizontal' : 'vertical',
      model: this.data.model || 'Gemini 3.8 Flash',
      pinnedBookmarks: Array.isArray(this.data.pinnedBookmarks)
        ? this.data.pinnedBookmarks
        : DEFAULT_BOOKMARKS,
      bookmarkFolders: this.getBookmarks(),
      workspaceFolders: this.data.workspaceFolders || createDefaultWorkspaceFolders(),
      activeWorkspace: this.data.activeWorkspace || 'Core',
      workspaces: this.data.workspaces,
      shield: this.data.shield,
      security: this.getSecuritySettings(),
      performance: this.getPerformanceSettings(),
      sitePermissions: this.data.sitePermissions || {},
      jarvisDomainOverrides: this.data.jarvisDomainOverrides || {}
    };
  }

  updatePublicPreferences(patch = {}) {
    if (patch.theme === 'dark' || patch.theme === 'light') {
      this.data.theme = patch.theme;
    }
    if (patch.tabLayout === 'vertical' || patch.tabLayout === 'horizontal') {
      this.data.tabLayout = patch.tabLayout;
    }
    if (typeof patch.model === 'string' && patch.model.trim()) {
      this.data.model = patch.model.trim();
    }
    if (Array.isArray(patch.pinnedBookmarks)) {
      this.data.pinnedBookmarks = patch.pinnedBookmarks;
    }
    if (WORKSPACES.includes(patch.activeWorkspace)) {
      this.data.activeWorkspace = patch.activeWorkspace;
    }
    if (patch.workspaces && typeof patch.workspaces === 'object') {
      this.data.workspaces = patch.workspaces;
    }
    if (patch.shield && typeof patch.shield === 'object') {
      this.data.shield = {
        enabled: patch.shield.enabled !== false,
        pausedDomains: Array.isArray(patch.shield.pausedDomains) ? patch.shield.pausedDomains : []
      };
    }
    this._persist();
    return this.getPublicPreferences();
  }

  _providerFields(provider = 'gemini') {
    return provider === 'openrouter'
      ? { enc: 'openrouterApiKeyEnc', plain: 'openrouterApiKeyPlain', envVar: 'OPENROUTER_API_KEY' }
      : { enc: 'geminiApiKeyEnc', plain: 'geminiApiKeyPlain', envVar: 'GEMINI_API_KEY' };
  }

  _isPlaceholderKey(val) {
    return !val || val === 'paste_your_key_here' || val === 'YOUR_API_KEY_HERE' || val === 'YOUR_OPENROUTER_API_KEY_HERE';
  }

  setSavedApiKey(rawKey, provider = 'gemini') {
    const key = String(rawKey || '').trim();
    const fields = this._providerFields(provider);
    if (!key) {
      this.clearSavedApiKey(provider);
      return;
    }
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      this.data[fields.enc] = safeStorage.encryptString(key).toString('base64');
      this.data[fields.plain] = null;
    } else {
      this.data[fields.enc] = null;
      this.data[fields.plain] = key;
    }
    this._persist();
  }

  clearSavedApiKey(provider = 'gemini') {
    const fields = this._providerFields(provider);
    this.data[fields.enc] = null;
    this.data[fields.plain] = null;
    this._persist();
  }

  getSavedApiKey(provider = 'gemini') {
    const fields = this._providerFields(provider);
    try {
      if (this.data[fields.enc] && safeStorage && safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(Buffer.from(this.data[fields.enc], 'base64'));
      }
      if (this.data[fields.plain]) {
        return this.data[fields.plain];
      }
    } catch {
      return '';
    }
    return '';
  }

  getEffectiveApiKey(provider = 'gemini') {
    const saved = this.getSavedApiKey(provider).trim();
    if (saved) return saved;
    const { envVar } = this._providerFields(provider);
    const envKey = String(process.env[envVar] || '').trim();
    if (!this._isPlaceholderKey(envKey)) return envKey;
    return '';
  }

  getApiKeyStatus(provider = 'gemini') {
    const saved = this.getSavedApiKey(provider).trim();
    const { envVar } = this._providerFields(provider);
    const envKey = String(process.env[envVar] || '').trim();
    const validEnv = !this._isPlaceholderKey(envKey) ? envKey : '';
    const active = saved || validEnv;
    const masked = active
      ? active.length > 8
        ? `${active.slice(0, 4)}••••${active.slice(-4)}`
        : '••••••••'
      : '';
    return {
      provider,
      hasKey: Boolean(active),
      source: saved ? 'saved' : (validEnv ? 'env' : 'none'),
      masked
    };
  }
}

class TabManager {
  constructor(win, emitEvent, attachShortcuts, onPersistWorkspaces, getShield, prefsStore, options = {}) {
    this.win = win;
    this.emitEvent = emitEvent;
    this.attachShortcuts = attachShortcuts;
    this.onPersistWorkspaces = onPersistWorkspaces;
    this.getShield = getShield;
    this.prefsStore = prefsStore;
    this.isPrivate = Boolean(options.isPrivate);
    this.ses = options.session || session.defaultSession;
    this._privateFolders = { Core: [], Studio: [], Labs: [] };
    this.closedTabsStack = [];
    this.peekView = null;
    this.peekUrl = '';
    this.peekBounds = { x: 0, y: 0, width: 0, height: 0, visible: false };
    this.tabs = new Map();
    this.activeWorkspace = 'Core';
    this.workspaceActiveTab = { Core: null, Studio: null, Labs: null };
    this.workspaceSplit = {
      Core: { enabled: false, leftTabId: null, rightTabId: null, focusedPane: 'left', ratio: 0.5 },
      Studio: { enabled: false, leftTabId: null, rightTabId: null, focusedPane: 'left', ratio: 0.5 },
      Labs: { enabled: false, leftTabId: null, rightTabId: null, focusedPane: 'left', ratio: 0.5 }
    };
    this.activeTabId = null;
    this.viewportBounds = {
      split: false,
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      visible: false,
      left: { x: 0, y: 0, width: 0, height: 0, visible: false },
      right: { x: 0, y: 0, width: 0, height: 0, visible: false }
    };
    this.seq = 1;
    this._persistTimer = null;
  }

  _schedulePersist() {
    if (this.isPrivate || !this.onPersistWorkspaces) return;
    if (this._persistTimer) clearTimeout(this._persistTimer);
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this.persistNow();
    }, 200);
  }

  persistNow() {
    if (this.isPrivate || !this.onPersistWorkspaces) return;
    const workspaces = {};
    for (const ws of WORKSPACES) {
      const wsTabs = [];
      for (const tab of this.tabs.values()) {
        if (tab.workspace === ws) {
          wsTabs.push({
            id: tab.id,
            url: tab.url,
            title: tab.title,
            pinned: Boolean(tab.pinned),
            folderId: tab.folderId || null
          });
        }
      }
      workspaces[ws] = {
        activeTabId: this.workspaceActiveTab[ws] || (wsTabs[0]?.id || null),
        tabs: wsTabs
      };
    }
    this.onPersistWorkspaces({
      activeWorkspace: this.activeWorkspace,
      workspaces
    });
  }

  hydrateFromPreferences(prefs) {
    const savedWs = prefs?.workspaces || createDefaultWorkspaces();
    const targetWs = WORKSPACES.includes(prefs?.activeWorkspace) ? prefs.activeWorkspace : 'Core';

    for (const ws of WORKSPACES) {
      const entry = savedWs[ws];
      const list = entry && Array.isArray(entry.tabs) && entry.tabs.length
        ? entry.tabs
        : [{ id: `tab-${ws.toLowerCase()}-1`, url: 'kutka://start', title: 'Start Page' }];

      for (const item of list) {
        this.createTab(item.url || 'kutka://start', item.id, false, ws, true, {
          pinned: Boolean(item.pinned),
          folderId: item.folderId || null
        });
        const created = this.tabs.get(item.id);
        if (created && item.title && isInternalUrl(created.url)) {
          created.title = item.title;
        }
      }

      const desiredActive = entry?.activeTabId;
      const validActive = desiredActive && this.tabs.get(desiredActive)?.workspace === ws
        ? desiredActive
        : list[0].id;
      this.workspaceActiveTab[ws] = validActive;
    }

    this.activeWorkspace = targetWs;
    this.activeTabId = this.workspaceActiveTab[targetWs];
    this._applyVisibilityAndBounds();
  }

  getActiveSplit() {
    return this.workspaceSplit[this.activeWorkspace];
  }

  _buildBaseSecurity(url) {
    if (isInternalUrl(url)) {
      return {
        state: 'internal',
        protocol: 'Kutka Internal',
        host: url,
        origin: '',
        certIssuer: 'Built-in Verified Runtime',
        certValidTo: 'Local Session',
        certError: ''
      };
    }
    try {
      const u = new URL(url);
      if (u.protocol === 'http:') {
        return {
          state: 'insecure',
          protocol: 'HTTP (Unencrypted)',
          host: u.hostname,
          origin: u.origin,
          certIssuer: 'None (Plaintext HTTP)',
          certValidTo: 'Connection not encrypted',
          certError: ''
        };
      }
      return {
        state: 'secure',
        protocol: 'TLS 1.3',
        host: u.hostname,
        origin: u.origin,
        certIssuer: 'Verifying certificate…',
        certValidTo: '',
        certError: ''
      };
    } catch {
      return {
        state: 'insecure',
        protocol: 'Unknown',
        host: url,
        origin: '',
        certIssuer: '',
        certValidTo: '',
        certError: ''
      };
    }
  }

  _refreshTlsForTab(tab) {
    if (!tab || isInternalUrl(tab.url)) return;
    let parsed = null;
    try {
      parsed = new URL(tab.url);
    } catch {
      return;
    }
    if (parsed.protocol !== 'https:') return;
    const targetUrl = tab.url;
    inspectTlsCertificate(parsed.hostname, parsed.port || 443).then((info) => {
      if (!info || tab.url !== targetUrl) return;
      if (tab.security?.state === 'warning') return;
      tab.security = {
        state: info.authorized ? 'secure' : 'warning',
        protocol: info.protocol || 'TLS 1.3',
        host: parsed.hostname,
        origin: parsed.origin,
        certIssuer: info.issuer || 'Trusted CA',
        certValidTo: info.validTo || 'Valid Certificate',
        certError: info.authorized ? '' : 'Certificate verification failed'
      };
      if (tab.workspace === this.activeWorkspace) {
        this._emitState('tab:updated', tab);
      }
    });
  }

  _serialize(tab) {
    const shield = this.getShield?.();
    const wcId = tab.view?.webContents?.id;
    const domain = getHostname(tab.url);
    const origin = getOrigin(tab.url);
    return {
      tabId: tab.id,
      workspace: tab.workspace,
      title: tab.title,
      url: tab.url,
      domain,
      origin,
      favicon: tab.favicon,
      isLoading: tab.isLoading,
      canGoBack: tab.canGoBack,
      canGoForward: tab.canGoForward,
      isInternal: isInternalUrl(tab.url),
      sleeping: Boolean(tab.sleeping),
      isAudible: Boolean(tab.isAudible),
      pinned: Boolean(tab.pinned),
      muted: Boolean(tab.muted),
      folderId: tab.folderId || null,
      zoomFactor: Number(tab.zoomFactor) || 1.0,
      isPrivate: this.isPrivate,
      blockedCount: shield && typeof wcId === 'number' ? shield.getCountForWebContents(wcId) : 0,
      security: tab.security || this._buildBaseSecurity(tab.url),
      jarvisBlocked: domain ? this.prefsStore?.isJarvisBlockedForDomain(domain) : false,
      jarvisSensitiveDefault: domain ? isSensitiveDomain(domain) : false,
      sitePermissions: !this.isPrivate && origin ? this.prefsStore?.getSitePermissions(origin) : null
    };
  }

  getWorkspaceFolders(ws = this.activeWorkspace) {
    if (this.isPrivate) return this._privateFolders[ws] || [];
    return this.prefsStore?.getWorkspaceFolders(ws) || [];
  }

  _getWorkspaceTabs(ws = this.activeWorkspace) {
    const list = [];
    for (const tab of this.tabs.values()) {
      if (tab.workspace === ws) list.push(this._serialize(tab));
    }
    return list;
  }

  _emitState(type, tab) {
    this.emitEvent({
      type,
      activeWorkspace: this.activeWorkspace,
      activeTabId: this.activeTabId,
      isPrivate: this.isPrivate,
      canReopenClosed: this.closedTabsStack.length > 0,
      folders: this.getWorkspaceFolders(this.activeWorkspace),
      peekUrl: this.peekUrl || '',
      split: { ...this.getActiveSplit() },
      tab: tab ? this._serialize(tab) : null,
      tabs: this._getWorkspaceTabs(this.activeWorkspace)
    });
  }

  emitFullSync(type = 'state:sync') {
    this._emitState(type, this.getActiveTab());
  }

  getSleepingCount() {
    let count = 0;
    for (const tab of this.tabs.values()) {
      if (tab.sleeping) count++;
    }
    return count;
  }

  _applyVisibilityAndBounds() {
    const splitState = this.getActiveSplit();
    const vb = this.viewportBounds;

    if (splitState.enabled) {
      const leftRect = vb.left || { x: 0, y: 0, width: 0, height: 0, visible: false };
      const rightRect = vb.right || { x: 0, y: 0, width: 0, height: 0, visible: false };

      for (const [id, tab] of this.tabs.entries()) {
        if (!tab.view) continue;
        const wc = tab.view.webContents;
        if (tab.workspace !== this.activeWorkspace || isInternalUrl(tab.url) || tab.sleeping) {
          tab.view.setVisible(false);
          wc?.setBackgroundThrottling?.(true);
          continue;
        }

        if (id === splitState.leftTabId && leftRect.visible && leftRect.width > 0 && leftRect.height > 0) {
          tab.view.setBounds({
            x: leftRect.x,
            y: leftRect.y,
            width: leftRect.width,
            height: leftRect.height
          });
          if (typeof tab.view.setBorderRadius === 'function') tab.view.setBorderRadius(14);
          tab.view.setVisible(true);
          wc?.setBackgroundThrottling?.(false);
        } else if (
          id === splitState.rightTabId &&
          id !== splitState.leftTabId &&
          rightRect.visible &&
          rightRect.width > 0 &&
          rightRect.height > 0
        ) {
          tab.view.setBounds({
            x: rightRect.x,
            y: rightRect.y,
            width: rightRect.width,
            height: rightRect.height
          });
          if (typeof tab.view.setBorderRadius === 'function') tab.view.setBorderRadius(14);
          tab.view.setVisible(true);
          wc?.setBackgroundThrottling?.(false);
        } else {
          tab.view.setVisible(false);
          wc?.setBackgroundThrottling?.(true);
        }
      }
      return;
    }

    const single = vb.split ? vb.left : vb;
    const { x, y, width, height, visible } = single || { x: 0, y: 0, width: 0, height: 0, visible: false };
    const validRect = width > 0 && height > 0;

    for (const [id, tab] of this.tabs.entries()) {
      if (!tab.view) continue;
      const wc = tab.view.webContents;
      const shouldShow =
        tab.workspace === this.activeWorkspace &&
        id === this.activeTabId &&
        visible &&
        validRect &&
        !tab.sleeping &&
        !isInternalUrl(tab.url);

      if (shouldShow) {
        tab.view.setBounds({ x, y, width, height });
        if (typeof tab.view.setBorderRadius === 'function') {
          tab.view.setBorderRadius(18);
        }
        tab.view.setVisible(true);
        wc?.setBackgroundThrottling?.(false);
      } else {
        tab.view.setVisible(false);
        wc?.setBackgroundThrottling?.(true);
      }
    }
  }

  _sanitizeRect(r = {}) {
    return {
      x: Math.round(Number(r.x) || 0),
      y: Math.round(Number(r.y) || 0),
      width: Math.max(0, Math.round(Number(r.width) || 0)),
      height: Math.max(0, Math.round(Number(r.height) || 0)),
      visible: Boolean(r.visible)
    };
  }

  setViewportBounds(rect = {}) {
    if (rect.split) {
      this.viewportBounds = {
        ...this.viewportBounds,
        split: true,
        left: this._sanitizeRect(rect.left),
        right: this._sanitizeRect(rect.right)
      };
    } else {
      const clean = this._sanitizeRect(rect);
      this.viewportBounds = {
        ...this.viewportBounds,
        split: false,
        ...clean
      };
    }
    this._applyVisibilityAndBounds();
  }

  _ensureTabView(tab) {
    if (tab.view) return tab.view;

    const view = new WebContentsView({
      webPreferences: {
        session: this.ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false
      }
    });

    view.setVisible(false);
    this.win.contentView.addChildView(view);
    tab.view = view;

    const wc = view.webContents;
    wc.setBackgroundThrottling?.(true);
    wc.setAudioMuted(Boolean(tab.muted));
    if (tab.zoomFactor && tab.zoomFactor !== 1) {
      try { wc.setZoomFactor(tab.zoomFactor); } catch {}
    }
    if (typeof this.attachShortcuts === 'function') {
      this.attachShortcuts(wc);
    }

    const syncNavFlags = () => {
      tab.canGoBack = wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack();
      tab.canGoForward = wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward();
    };

    wc.on('dom-ready', () => {
      if (isInternalUrl(tab.url)) return;
      wc.executeJavaScript(`(() => {
        if (window.__aetherPeekWired) return;
        window.__aetherPeekWired = true;
        document.addEventListener('click', (e) => {
          if (!e.altKey || e.button !== 0) return;
          const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
          if (!a || !a.href) return;
          if (/^https?:/i.test(a.href)) {
            e.preventDefault();
            e.stopPropagation();
            window.open(a.href, '_aether_peek');
          }
        }, true);
      })()`).catch(() => {});
    });

    wc.on('found-in-page', (_ev, result) => {
      this.emitEvent({
        type: 'find:result',
        tabId: tab.id,
        activeMatchOrdinal: result?.activeMatchOrdinal || 0,
        matches: result?.matches || 0,
        finalUpdate: Boolean(result?.finalUpdate)
      });
    });

    wc.on('audio-state-changed', (ev) => {
      tab.isAudible = Boolean(ev?.audible);
    });

    wc.on('focus', () => {
      tab.lastActiveAt = Date.now();
      const splitState = this.workspaceSplit[tab.workspace];
      if (tab.workspace === this.activeWorkspace && splitState?.enabled) {
        if (tab.id === splitState.leftTabId && splitState.focusedPane !== 'left') {
          this.focusSplitPane('left');
        } else if (tab.id === splitState.rightTabId && splitState.focusedPane !== 'right') {
          this.focusSplitPane('right');
        }
      }
    });

    wc.on('will-navigate', (event, targetUrl) => {
      if (!isSafeWebUrl(targetUrl)) {
        event.preventDefault();
      }
    });

    wc.on('did-start-navigation', (_e, _navUrl, _isInPlace, isMainFrame) => {
      if (isMainFrame) {
        this.getShield?.()?.resetCountForWebContents(wc.id);
      }
    });

    wc.on('did-start-loading', () => {
      if (isInternalUrl(tab.url)) return;
      tab.isLoading = true;
      if (tab.workspace === this.activeWorkspace) this._emitState('tab:updated', tab);
    });

    wc.on('did-stop-loading', () => {
      if (isInternalUrl(tab.url)) return;
      tab.isLoading = false;
      syncNavFlags();
      if (!this.isPrivate) {
        this.prefsStore?.addHistoryEntry({ url: tab.url, title: tab.title });
      }
      if (tab.workspace === this.activeWorkspace) this._emitState('tab:updated', tab);
      this._schedulePersist();
    });

    wc.on('page-title-updated', (_e, title) => {
      if (isInternalUrl(tab.url)) return;
      if (title) tab.title = title;
      if (!this.isPrivate) {
        this.prefsStore?.addHistoryEntry({ url: tab.url, title: tab.title });
      }
      if (tab.workspace === this.activeWorkspace) this._emitState('tab:updated', tab);
      this._schedulePersist();
    });

    wc.on('page-favicon-updated', (_e, favicons) => {
      if (isInternalUrl(tab.url)) return;
      tab.favicon = Array.isArray(favicons) && favicons.length ? favicons[0] : '';
      if (tab.workspace === this.activeWorkspace) this._emitState('tab:updated', tab);
    });

    wc.on('did-navigate', (_e, navUrl) => {
      if (!navUrl || navUrl === 'about:blank') return;
      tab.url = navUrl;
      tab.security = this._buildBaseSecurity(navUrl);
      syncNavFlags();
      if (tab.workspace === this.activeWorkspace) this._emitState('tab:updated', tab);
      this._refreshTlsForTab(tab);
      this._schedulePersist();
    });

    wc.on('did-navigate-in-page', (_e, navUrl) => {
      if (!navUrl || navUrl === 'about:blank') return;
      tab.url = navUrl;
      syncNavFlags();
      if (tab.workspace === this.activeWorkspace) this._emitState('tab:updated', tab);
      this._schedulePersist();
    });

    wc.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL) => {
      if (errorCode === -3) return;
      tab.isLoading = false;
      if (errorCode <= -200 && errorCode >= -218) {
        tab.security = {
          state: 'warning',
          protocol: 'TLS Error',
          host: getHostname(validatedURL || tab.url) || tab.url,
          origin: getOrigin(validatedURL || tab.url),
          certIssuer: 'Untrusted / Invalid Certificate',
          certValidTo: 'Blocked',
          certError: errorDescription || `ERR_CERT (${errorCode})`
        };
      }
      if (tab.workspace === this.activeWorkspace) this._emitState('tab:updated', tab);
    });

    wc.setWindowOpenHandler(({ url: targetUrl, frameName }) => {
      if (frameName === '_aether_peek' && targetUrl && isSafeWebUrl(targetUrl)) {
        this.openPeekOverlay(targetUrl);
        return { action: 'deny' };
      }
      if (targetUrl && isSafeWebUrl(targetUrl)) {
        this.createTab(targetUrl, null, true, tab.workspace);
      }
      return { action: 'deny' };
    });

    return view;
  }

  _ensurePeekView() {
    if (this.peekView) return this.peekView;
    const view = new WebContentsView({
      webPreferences: {
        session: this.ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false
      }
    });
    view.setVisible(false);
    this.win.contentView.addChildView(view);
    const wc = view.webContents;
    if (typeof this.attachShortcuts === 'function') {
      this.attachShortcuts(wc);
    }
    wc.on('will-navigate', (event, targetUrl) => {
      if (!isSafeWebUrl(targetUrl)) event.preventDefault();
    });
    wc.on('did-navigate', (_e, navUrl) => {
      if (navUrl && isSafeWebUrl(navUrl)) {
        this.peekUrl = navUrl;
        this.emitEvent({ type: 'peek:updated', url: navUrl });
      }
    });
    wc.on('page-title-updated', (_e, title) => {
      this.emitEvent({ type: 'peek:updated', url: this.peekUrl, title });
    });
    wc.setWindowOpenHandler(({ url: targetUrl }) => {
      if (targetUrl && isSafeWebUrl(targetUrl)) {
        this.openPeekOverlay(targetUrl);
      }
      return { action: 'deny' };
    });
    this.peekView = view;
    return view;
  }

  openPeekOverlay(targetUrl) {
    if (!targetUrl || !isSafeWebUrl(targetUrl)) return { ok: false };
    this.peekUrl = targetUrl;
    const view = this._ensurePeekView();
    try {
      // Move peekView on top of child views so it sits inside #peekViewport above dimmed workspace
      this.win.contentView.removeChildView(view);
      this.win.contentView.addChildView(view);
    } catch {}
    view.webContents.loadURL(targetUrl).catch(() => {});
    this.emitEvent({ type: 'peek:opened', url: targetUrl, title: targetUrl });
    return { ok: true, url: targetUrl };
  }

  setPeekBounds(rect = {}) {
    if (!this.peekView) return;
    const clean = this._sanitizeRect(rect);
    this.peekBounds = clean;
    if (clean.visible && clean.width > 0 && clean.height > 0 && this.peekUrl) {
      this.peekView.setBounds({ x: clean.x, y: clean.y, width: clean.width, height: clean.height });
      if (typeof this.peekView.setBorderRadius === 'function') {
        this.peekView.setBorderRadius(14);
      }
      this.peekView.setVisible(true);
    } else {
      this.peekView.setVisible(false);
    }
  }

  closePeekOverlay() {
    this.peekUrl = '';
    this.peekBounds = { x: 0, y: 0, width: 0, height: 0, visible: false };
    if (this.peekView) {
      try { this.peekView.setVisible(false); } catch {}
      try { this.win.contentView.removeChildView(this.peekView); } catch {}
      try { this.peekView.webContents.close(); } catch {}
      this.peekView = null;
    }
    this._applyVisibilityAndBounds();
    this.emitEvent({ type: 'peek:closed' });
    return { ok: true };
  }

  openPeekInTab() {
    const url = this.peekUrl;
    this.closePeekOverlay();
    if (url && isSafeWebUrl(url)) {
      this.createTab(url, null, true, this.activeWorkspace);
      return { ok: true, url };
    }
    return { ok: false };
  }

  cleanupAll() {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    this.closePeekOverlay();
    for (const tab of this.tabs.values()) {
      if (tab.view) {
        try { this.win.contentView.removeChildView(tab.view); } catch {}
        try { tab.view.webContents.close(); } catch {}
        tab.view = null;
      }
    }
  }

  sleepTab(tab) {
    if (!tab || tab.sleeping || !tab.view) return false;
    try {
      this.win.contentView.removeChildView(tab.view);
    } catch {}
    try {
      tab.view.webContents.close();
    } catch {}
    tab.view = null;
    tab.sleeping = true;
    tab.isLoading = false;
    tab.isAudible = false;
    return true;
  }

  wakeTab(tab) {
    if (!tab) return;
    tab.lastActiveAt = Date.now();
    if (!tab.sleeping && tab.view) return;
    tab.sleeping = false;
    if (isInternalUrl(tab.url)) return;
    const view = this._ensureTabView(tab);
    tab.isLoading = true;
    view.webContents.loadURL(tab.url).catch(() => {});
    this._refreshTlsForTab(tab);
  }

  runAutoSleepCheck(forceAll = false) {
    const perf = this.prefsStore?.getPerformanceSettings?.() || DEFAULT_PERFORMANCE;
    const minutes = perf.tabSleepMinutes;
    if (!forceAll && (!minutes || minutes <= 0)) return 0;

    const cutoff = forceAll ? Infinity : Date.now() - minutes * 60 * 1000;
    const normalizePinKey = (u) => String(u || '').trim().replace(/\/+$/, '').toLowerCase();
    const pinnedUrls = new Set((this.prefsStore?.getPublicPreferences?.().pinnedBookmarks || []).map(b => normalizePinKey(b.url)));
    const activeSplit = this.getActiveSplit();
    let slept = 0;

    for (const tab of this.tabs.values()) {
      if (tab.sleeping || !tab.view || isInternalUrl(tab.url)) continue;
      if (tab.id === this.activeTabId) continue;
      if (
        tab.workspace === this.activeWorkspace &&
        activeSplit?.enabled &&
        (tab.id === activeSplit.leftTabId || tab.id === activeSplit.rightTabId)
      ) {
        continue;
      }
      if (pinnedUrls.has(normalizePinKey(tab.url)) || tab.pinned) continue;
      if (tab.isAudible || tab.view.webContents.isCurrentlyAudible?.()) continue;
      if (forceAll || tab.lastActiveAt <= cutoff) {
        if (this.sleepTab(tab)) slept++;
      }
    }

    if (slept > 0) {
      this._applyVisibilityAndBounds();
      this._emitState('tab:updated', this.getActiveTab());
    }
    return slept;
  }

  createTab(input = 'kutka://start', explicitId = null, activate = true, workspace = null, silent = false, extra = {}) {
    const ws = WORKSPACES.includes(workspace) ? workspace : this.activeWorkspace;
    const httpsOnly = Boolean(this.prefsStore?.getSecuritySettings()?.httpsOnly);
    const url = normalizeUrl(input, httpsOnly);
    const id = explicitId || `tab-${Date.now()}-${this.seq++}`;

    if (this.tabs.has(id)) {
      if (activate && ws === this.activeWorkspace) this.switchTab(id);
      return this.tabs.get(id);
    }

    const tab = {
      id,
      workspace: ws,
      view: null,
      url,
      title: isInternalUrl(url) ? this._deriveInternalTitle(url) : url,
      favicon: '',
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      sleeping: false,
      isAudible: false,
      pinned: Boolean(extra.pinned),
      muted: Boolean(extra.muted),
      folderId: extra.folderId || null,
      zoomFactor: 1.0,
      lastActiveAt: Date.now(),
      security: this._buildBaseSecurity(url)
    };

    this.tabs.set(id, tab);

    if (activate || !this.workspaceActiveTab[ws]) {
      this.workspaceActiveTab[ws] = id;
      if (ws === this.activeWorkspace) {
        this.activeTabId = id;
        const splitState = this.getActiveSplit();
        if (splitState.enabled && !silent) {
          if (splitState.focusedPane === 'right') splitState.rightTabId = id;
          else splitState.leftTabId = id;
        }
      }
    }

    if (!isInternalUrl(url)) {
      const view = this._ensureTabView(tab);
      tab.isLoading = true;
      view.webContents.loadURL(url).catch(() => {});
      this._refreshTlsForTab(tab);
    }

    if (!silent) {
      this._applyVisibilityAndBounds();
      if (ws === this.activeWorkspace) this._emitState('tab:created', tab);
      this._schedulePersist();
    }
    return tab;
  }

  _deriveInternalTitle(url) {
    if (url === 'kutka://start' || url === 'aether://start') return 'Start Page';
    if (url === 'kutka://telemetry' || url === 'aether://telemetry') return 'Telemetry';
    if (url === 'https://kutka.dev/architecture' || url === 'https://aether.dev/architecture') return 'Architecture';
    return url;
  }

  closeTab(tabId) {
    const targetId = tabId || this.activeTabId;
    const tab = this.tabs.get(targetId);
    if (!tab) return;

    const ws = tab.workspace;
    const wsTabs = Array.from(this.tabs.values()).filter(t => t.workspace === ws);

    if (tab.url && !isInternalUrl(tab.url)) {
      this.closedTabsStack.push({
        url: tab.url,
        title: tab.title,
        workspace: ws,
        pinned: Boolean(tab.pinned),
        folderId: tab.folderId || null
      });
      if (this.closedTabsStack.length > 30) this.closedTabsStack.shift();
    }

    if (wsTabs.length <= 1) {
      this.navigate(targetId, 'kutka://start');
      return;
    }

    const idx = wsTabs.findIndex(t => t.id === targetId);
    this.tabs.delete(targetId);
    if (tab.view) {
      try {
        this.win.contentView.removeChildView(tab.view);
      } catch {}
      try {
        tab.view.webContents.close();
      } catch {}
    }

    const remaining = Array.from(this.tabs.values()).filter(t => t.workspace === ws);
    const nextTab = remaining[Math.max(0, idx - 1)] || remaining[0];

    if (this.workspaceActiveTab[ws] === targetId) {
      this.workspaceActiveTab[ws] = nextTab ? nextTab.id : null;
    }
    if (ws === this.activeWorkspace && this.activeTabId === targetId) {
      this.activeTabId = this.workspaceActiveTab[ws];
    }

    const splitState = this.workspaceSplit[ws];
    if (splitState.enabled) {
      if (splitState.leftTabId === targetId) {
        splitState.leftTabId = remaining.find(t => t.id !== splitState.rightTabId)?.id || nextTab?.id || null;
      }
      if (splitState.rightTabId === targetId) {
        splitState.rightTabId = remaining.find(t => t.id !== splitState.leftTabId)?.id || nextTab?.id || null;
      }
      if (!splitState.leftTabId || !splitState.rightTabId || splitState.leftTabId === splitState.rightTabId) {
        splitState.enabled = false;
      }
      if (ws === this.activeWorkspace) {
        this.activeTabId = splitState.focusedPane === 'right' && splitState.rightTabId
          ? splitState.rightTabId
          : (splitState.leftTabId || this.activeTabId);
        this.workspaceActiveTab[ws] = this.activeTabId;
      }
    }

    this._applyVisibilityAndBounds();
    if (ws === this.activeWorkspace) this._emitState('tab:closed', this.getActiveTab());
    this._schedulePersist();
  }

  reopenClosedTab() {
    if (!this.closedTabsStack.length) return null;
    const item = this.closedTabsStack.pop();
    const targetWs = WORKSPACES.includes(item.workspace) ? item.workspace : this.activeWorkspace;
    if (targetWs !== this.activeWorkspace) {
      this.switchWorkspace(targetWs);
    }
    const reopened = this.createTab(item.url, null, true, targetWs, false, {
      pinned: Boolean(item.pinned),
      folderId: item.folderId || null
    });
    return this._serialize(reopened);
  }

  toggleTabPin(tabId) {
    const tab = this.tabs.get(tabId || this.activeTabId);
    if (!tab) return null;
    tab.pinned = !tab.pinned;
    if (tab.workspace === this.activeWorkspace) this._emitState('tab:updated', tab);
    this._schedulePersist();
    return this._serialize(tab);
  }

  toggleTabMute(tabId) {
    const tab = this.tabs.get(tabId || this.activeTabId);
    if (!tab) return null;
    tab.muted = !tab.muted;
    if (tab.view && !tab.view.webContents.isDestroyed()) {
      tab.view.webContents.setAudioMuted(tab.muted);
    }
    if (tab.workspace === this.activeWorkspace) this._emitState('tab:updated', tab);
    return this._serialize(tab);
  }

  setTabFolder(tabId, folderId) {
    const tab = this.tabs.get(tabId || this.activeTabId);
    if (!tab) return null;
    tab.folderId = folderId || null;
    if (tab.workspace === this.activeWorkspace) this._emitState('tab:updated', tab);
    this._schedulePersist();
    return this._serialize(tab);
  }

  createFolder(name) {
    const clean = String(name || '').trim() || 'Tab Group';
    if (this.isPrivate) {
      this._privateFolders[this.activeWorkspace].push({
        id: `wsf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: clean,
        collapsed: false
      });
    } else {
      this.prefsStore?.createWorkspaceFolder(this.activeWorkspace, clean);
    }
    this._emitState('state:sync', this.getActiveTab());
    return this.getWorkspaceFolders(this.activeWorkspace);
  }

  toggleFolderCollapse(folderId) {
    if (this.isPrivate) {
      const f = (this._privateFolders[this.activeWorkspace] || []).find(x => x.id === folderId);
      if (f) f.collapsed = !f.collapsed;
    } else {
      this.prefsStore?.toggleWorkspaceFolderCollapse(this.activeWorkspace, folderId);
    }
    this._emitState('state:sync', this.getActiveTab());
    return this.getWorkspaceFolders(this.activeWorkspace);
  }

  findInPage(text, options = {}) {
    const tab = this.getActiveTab();
    const query = String(text || '');
    if (!tab || !tab.view || tab.view.webContents.isDestroyed() || isInternalUrl(tab.url)) {
      return { ok: false, matches: 0, activeMatchOrdinal: 0 };
    }
    if (!query) {
      try { tab.view.webContents.stopFindInPage('clearSelection'); } catch {}
      return { ok: true, matches: 0, activeMatchOrdinal: 0 };
    }
    const reqId = tab.view.webContents.findInPage(query, {
      forward: options.forward !== false,
      findNext: Boolean(options.findNext),
      matchCase: Boolean(options.matchCase)
    });
    return { ok: true, requestId: reqId };
  }

  stopFindInPage() {
    const tab = this.getActiveTab();
    if (tab?.view && !tab.view.webContents.isDestroyed()) {
      try { tab.view.webContents.stopFindInPage('clearSelection'); } catch {}
    }
    return { ok: true };
  }

  adjustZoom(delta = 0.1) {
    const tab = this.getActiveTab();
    if (!tab) return { zoomFactor: 1.0 };
    const next = Math.min(3.0, Math.max(0.3, Math.round(((tab.zoomFactor || 1.0) + Number(delta || 0)) * 100) / 100));
    tab.zoomFactor = next;
    if (tab.view && !tab.view.webContents.isDestroyed()) {
      tab.view.webContents.setZoomFactor(next);
    }
    this._emitState('tab:updated', tab);
    return { zoomFactor: next };
  }

  resetZoom() {
    const tab = this.getActiveTab();
    if (!tab) return { zoomFactor: 1.0 };
    tab.zoomFactor = 1.0;
    if (tab.view && !tab.view.webContents.isDestroyed()) {
      tab.view.webContents.setZoomFactor(1.0);
    }
    this._emitState('tab:updated', tab);
    return { zoomFactor: 1.0 };
  }

  switchTab(tabId) {
    const tab = this.tabs.get(tabId);
    if (!tab) return;

    if (tab.workspace !== this.activeWorkspace) {
      this.activeWorkspace = tab.workspace;
    }

    this.activeTabId = tabId;
    this.workspaceActiveTab[this.activeWorkspace] = tabId;
    this.wakeTab(tab);

    const splitState = this.getActiveSplit();
    if (splitState.enabled) {
      if (splitState.focusedPane === 'right') {
        if (splitState.leftTabId === tabId) {
          splitState.focusedPane = 'left';
        } else {
          splitState.rightTabId = tabId;
        }
      } else {
        if (splitState.rightTabId === tabId) {
          splitState.focusedPane = 'right';
        } else {
          splitState.leftTabId = tabId;
        }
      }
    }

    this._applyVisibilityAndBounds();
    this._emitState('tab:switched', tab);
    this._schedulePersist();
  }

  switchWorkspace(workspace) {
    if (!WORKSPACES.includes(workspace)) return;
    if (this.activeWorkspace === workspace) return;

    this.activeWorkspace = workspace;
    let wsTabs = Array.from(this.tabs.values()).filter(t => t.workspace === workspace);
    if (wsTabs.length === 0) {
      const created = this.createTab('kutka://start', null, true, workspace, true);
      wsTabs = [created];
    }

    let nextActiveId = this.workspaceActiveTab[workspace];
    if (!nextActiveId || this.tabs.get(nextActiveId)?.workspace !== workspace) {
      nextActiveId = wsTabs[0].id;
      this.workspaceActiveTab[workspace] = nextActiveId;
    }
    this.activeTabId = nextActiveId;
    this.wakeTab(this.tabs.get(nextActiveId));

    this._applyVisibilityAndBounds();
    this._emitState('workspace:switched', this.getActiveTab());
    this._schedulePersist();
  }

  toggleSplitScreen(forceState = null) {
    const splitState = this.getActiveSplit();
    const nextEnabled = typeof forceState === 'boolean' ? forceState : !splitState.enabled;

    if (!nextEnabled) {
      splitState.enabled = false;
      this._applyVisibilityAndBounds();
      this._emitState('split:updated', this.getActiveTab());
      return;
    }

    const wsTabs = Array.from(this.tabs.values()).filter(t => t.workspace === this.activeWorkspace);
    const primaryId = this.activeTabId || wsTabs[0]?.id;
    let secondaryTab = wsTabs.find(t => t.id !== primaryId);
    if (!secondaryTab) {
      secondaryTab = this.createTab('kutka://start', null, false, this.activeWorkspace, true);
    }

    splitState.enabled = true;
    splitState.leftTabId = primaryId;
    splitState.rightTabId = secondaryTab.id;
    splitState.focusedPane = 'left';
    this.activeTabId = primaryId;
    this.workspaceActiveTab[this.activeWorkspace] = primaryId;

    this._applyVisibilityAndBounds();
    this._emitState('split:updated', this.getActiveTab());
  }

  focusSplitPane(pane) {
    const splitState = this.getActiveSplit();
    if (!splitState.enabled) return;
    if (pane !== 'left' && pane !== 'right') return;

    splitState.focusedPane = pane;
    const targetId = pane === 'left' ? splitState.leftTabId : splitState.rightTabId;
    if (targetId && this.tabs.has(targetId)) {
      this.activeTabId = targetId;
      this.workspaceActiveTab[this.activeWorkspace] = targetId;
      this.wakeTab(this.tabs.get(targetId));
    }
    this._emitState('split:updated', this.getActiveTab());
    this._schedulePersist();
  }

  assignSplitPane(pane, tabId) {
    const splitState = this.getActiveSplit();
    if (!splitState.enabled) return;
    if (pane !== 'left' && pane !== 'right') return;

    let targetTab = null;
    if (tabId === '__new_start__') {
      targetTab = this.createTab('kutka://start', null, false, this.activeWorkspace, true);
    } else {
      targetTab = this.tabs.get(tabId);
    }
    if (!targetTab || targetTab.workspace !== this.activeWorkspace) return;

    if (pane === 'left') {
      if (splitState.rightTabId === targetTab.id) {
        splitState.rightTabId = splitState.leftTabId;
      }
      splitState.leftTabId = targetTab.id;
    } else {
      if (splitState.leftTabId === targetTab.id) {
        splitState.leftTabId = splitState.rightTabId;
      }
      splitState.rightTabId = targetTab.id;
    }

    splitState.focusedPane = pane;
    this.activeTabId = targetTab.id;
    this.workspaceActiveTab[this.activeWorkspace] = targetTab.id;
    this.wakeTab(targetTab);

    this._applyVisibilityAndBounds();
    this._emitState('split:updated', targetTab);
    this._schedulePersist();
  }

  setSplitRatio(ratio) {
    const splitState = this.getActiveSplit();
    const num = Number(ratio);
    if (!Number.isFinite(num)) return;
    splitState.ratio = Math.min(0.75, Math.max(0.25, num));
  }

  navigate(tabId, input) {
    const targetId = tabId || this.activeTabId;
    const tab = this.tabs.get(targetId);
    if (!tab) return;

    const httpsOnly = Boolean(this.prefsStore?.getSecuritySettings()?.httpsOnly);
    const url = normalizeUrl(input, httpsOnly);
    tab.url = url;
    tab.sleeping = false;
    tab.lastActiveAt = Date.now();
    tab.security = this._buildBaseSecurity(url);
    if (tab.view) {
      this.getShield?.()?.resetCountForWebContents(tab.view.webContents.id);
    }

    if (isInternalUrl(url)) {
      if (tab.view) {
        try { this.win.contentView.removeChildView(tab.view); } catch {}
        try { tab.view.webContents.close(); } catch {}
        tab.view = null;
      }
      tab.isLoading = false;
      tab.title = this._deriveInternalTitle(url);
      tab.favicon = '';
      this._applyVisibilityAndBounds();
      if (tab.workspace === this.activeWorkspace) this._emitState('tab:updated', tab);
      this._schedulePersist();
      return;
    }

    const view = this._ensureTabView(tab);
    tab.isLoading = true;
    tab.title = url;
    this._applyVisibilityAndBounds();
    if (tab.workspace === this.activeWorkspace) this._emitState('tab:updated', tab);
    view.webContents.loadURL(url).catch(() => {});
    this._refreshTlsForTab(tab);
    this._schedulePersist();
  }

  goBack(tabId) {
    const tab = this.tabs.get(tabId || this.activeTabId);
    if (!tab || !tab.view || isInternalUrl(tab.url)) return;
    const wc = tab.view.webContents;
    if (wc.navigationHistory && wc.navigationHistory.canGoBack()) {
      wc.navigationHistory.goBack();
    } else if (wc.canGoBack()) {
      wc.goBack();
    }
  }

  goForward(tabId) {
    const tab = this.tabs.get(tabId || this.activeTabId);
    if (!tab || !tab.view || isInternalUrl(tab.url)) return;
    const wc = tab.view.webContents;
    if (wc.navigationHistory && wc.navigationHistory.canGoForward()) {
      wc.navigationHistory.goForward();
    } else if (wc.canGoForward()) {
      wc.goForward();
    }
  }

  reload(tabId) {
    const tab = this.tabs.get(tabId || this.activeTabId);
    if (!tab || isInternalUrl(tab.url)) return;
    if (tab.sleeping || !tab.view) {
      this.wakeTab(tab);
      return;
    }
    tab.view.webContents.reload();
  }

  getActiveTab() {
    return this.tabs.get(this.activeTabId) || null;
  }

  getDomainByWebContentsId(wcId) {
    for (const tab of this.tabs.values()) {
      if (tab.view?.webContents?.id === wcId) {
        return getHostname(tab.url);
      }
    }
    return '';
  }

  getTabByWebContentsId(wcId) {
    for (const tab of this.tabs.values()) {
      if (tab.view?.webContents?.id === wcId) return tab;
    }
    return null;
  }
}

class DownloadManager {
  constructor(sendEvent) {
    this.sendEvent = sendEvent;
    this.items = new Map();
    this.seq = 1;
    this._attached = false;
  }

  _serialize(entry) {
    return {
      id: entry.id,
      filename: entry.filename,
      url: entry.url,
      receivedBytes: entry.receivedBytes,
      totalBytes: entry.totalBytes,
      state: entry.state,
      savePath: entry.savePath,
      startTime: entry.startTime
    };
  }

  getList() {
    return Array.from(this.items.values())
      .sort((a, b) => b.startTime - a.startTime)
      .map(e => this._serialize(e));
  }

  _emit() {
    this.sendEvent({
      type: 'downloads:updated',
      downloads: this.getList()
    });
  }

  attach(ses) {
    if (this._attached || !ses) return;
    this._attached = true;

    ses.on('will-download', (_event, item) => {
      const id = `dl-${Date.now()}-${this.seq++}`;
      const entry = {
        id,
        item,
        filename: item.getFilename() || 'download',
        url: item.getURL() || '',
        receivedBytes: 0,
        totalBytes: item.getTotalBytes() || 0,
        state: 'progressing',
        savePath: item.getSavePath() || '',
        startTime: Date.now()
      };

      this.items.set(id, entry);
      this._emit();

      item.on('updated', (_ev, state) => {
        entry.receivedBytes = item.getReceivedBytes();
        entry.totalBytes = item.getTotalBytes();
        entry.savePath = item.getSavePath() || entry.savePath;
        entry.state = state === 'interrupted' ? 'interrupted' : 'progressing';
        this._emit();
      });

      item.once('done', (_ev, state) => {
        entry.receivedBytes = item.getReceivedBytes();
        entry.totalBytes = item.getTotalBytes();
        entry.savePath = item.getSavePath() || entry.savePath;
        entry.state = state;
        this._emit();
      });
    });
  }

  async openFile(id) {
    const entry = this.items.get(id);
    if (!entry || !entry.savePath) return { ok: false };
    const err = await shell.openPath(entry.savePath);
    return { ok: !err, error: err || '' };
  }

  showInFolder(id) {
    const entry = this.items.get(id);
    if (!entry || !entry.savePath) return { ok: false };
    shell.showItemInFolder(entry.savePath);
    return { ok: true };
  }

  cancel(id) {
    const entry = this.items.get(id);
    if (!entry || !entry.item || entry.state !== 'progressing') return { ok: false };
    entry.item.cancel();
    return { ok: true };
  }

  clearCompleted() {
    for (const [id, entry] of this.items.entries()) {
      if (entry.state !== 'progressing') {
        this.items.delete(id);
      }
    }
    this._emit();
    return this.getList();
  }
}

let mainWindow = null;
let rootView = null;
let tabManager = null;
let jarvisService = null;
let shield = null;
let downloadManager = null;
let metricsTimer = null;
let sleeperTimer = null;
let appUpdater = null;
const prefsStore = new PreferencesStore();
const pendingPermissionPrompts = new Map();
const windowContexts = new Map();
let promptSeq = 1;

function getPowerAndEfficiencyState() {
  const perf = prefsStore.getPerformanceSettings();
  let onBattery = false;
  try {
    if (powerMonitor && typeof powerMonitor.isOnBatteryPower === 'function') {
      onBattery = Boolean(powerMonitor.isOnBatteryPower());
    }
  } catch {}
  const effectiveEfficiency = perf.efficiencyMode === 'on' || (perf.efficiencyMode === 'auto' && onBattery);
  return {
    ...perf,
    onBattery,
    effectiveEfficiency
  };
}

function getTelemetrySnapshot(ctx = null) {
  const metrics = typeof app.getAppMetrics === 'function' ? app.getAppMetrics() : [];
  let totalKb = 0;
  for (let i = 0; i < metrics.length; i++) {
    totalKb += metrics[i]?.memory?.workingSetSize || 0;
  }
  const tm = ctx?.tabManager || tabManager;
  return {
    totalMemoryMB: Math.round(totalKb / 1024),
    processCount: metrics.length,
    tabCount: tm?.tabs?.size || 0,
    sleepingCount: tm?.getSleepingCount?.() || 0,
    ...getPowerAndEfficiencyState()
  };
}

function getContextForEvent(event) {
  if (!event || !event.sender) return null;
  const ctx = windowContexts.get(event.sender.id);
  if (!ctx || !ctx.rootView || ctx.rootView.webContents.isDestroyed()) return null;
  if (event.sender !== ctx.rootView.webContents) return null;
  return ctx;
}

function isTrustedRendererEvent(event) {
  return Boolean(getContextForEvent(event));
}

function mapElectronPermission(permission, details = {}) {
  if (permission === 'media') {
    const types = Array.isArray(details.mediaTypes) ? details.mediaTypes : [];
    if (types.includes('video')) return 'camera';
    if (types.includes('audio')) return 'microphone';
    return 'microphone';
  }
  if (permission === 'geolocation') return 'geolocation';
  if (permission === 'notifications') return 'notifications';
  if (permission === 'clipboard-read' || permission === 'clipboard-sanitized-write') return 'clipboard';
  return null;
}

function permissionDisplayLabel(permKey) {
  const labels = {
    camera: 'Camera',
    microphone: 'Microphone',
    geolocation: 'Location',
    notifications: 'Notifications',
    clipboard: 'Clipboard'
  };
  return labels[permKey] || permKey;
}

function attachShortcuts(wc, ctx) {
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const mod = process.platform === 'darwin' ? input.meta : input.control;
    const key = String(input.key || '').toLowerCase();
    const activeCtx = ctx || { rootView, tabManager };
    const rv = activeCtx.rootView;
    const tm = activeCtx.tabManager;

    if (mod && input.shift && !input.alt) {
      if (key === 's') {
        event.preventDefault();
        tm?.toggleSplitScreen();
        return;
      }
      if (key === 'j') {
        event.preventDefault();
        rv?.webContents.focus();
        rv?.webContents.send('browser:event', { type: 'shortcut:voice-jarvis' });
        return;
      }
      if (key === 't') {
        event.preventDefault();
        tm?.reopenClosedTab();
        return;
      }
      if (key === 'n') {
        event.preventDefault();
        createBrowserWindow({ isPrivate: true });
        return;
      }
    }

    if (mod && !input.alt && (key === '=' || key === '+')) {
      event.preventDefault();
      tm?.adjustZoom(0.1);
      return;
    }

    if (mod && !input.alt && !input.shift) {
      if (key === 'w') {
        event.preventDefault();
        tm?.closeTab(tm.activeTabId);
      } else if (key === 't') {
        event.preventDefault();
        tm?.createTab('kutka://start', null, true);
      } else if (key === 'r') {
        event.preventDefault();
        tm?.reload(tm.activeTabId);
      } else if (key === 'l') {
        event.preventDefault();
        rv?.webContents.focus();
        rv?.webContents.send('browser:event', { type: 'shortcut:focus-omnibox' });
      } else if (key === 'k') {
        event.preventDefault();
        rv?.webContents.focus();
        rv?.webContents.send('browser:event', { type: 'shortcut:toggle-spotlight' });
      } else if (key === 'f') {
        event.preventDefault();
        rv?.webContents.focus();
        rv?.webContents.send('browser:event', { type: 'shortcut:find-in-page' });
      } else if (key === 'h') {
        event.preventDefault();
        rv?.webContents.focus();
        rv?.webContents.send('browser:event', { type: 'shortcut:open-history' });
      } else if (key === 'd') {
        event.preventDefault();
        rv?.webContents.focus();
        rv?.webContents.send('browser:event', { type: 'shortcut:bookmark-page' });
      } else if (key === 'j') {
        event.preventDefault();
        rv?.webContents.focus();
        rv?.webContents.send('browser:event', { type: 'shortcut:open-downloads' });
      } else if (key === '-' || key === '_') {
        event.preventDefault();
        tm?.adjustZoom(-0.1);
      } else if (key === '0') {
        event.preventDefault();
        tm?.resetZoom();
      }
    } else if (input.alt && !input.control && !input.meta) {
      if (input.key === 'ArrowLeft') {
        event.preventDefault();
        tm?.goBack(tm.activeTabId);
      } else if (input.key === 'ArrowRight') {
        event.preventDefault();
        tm?.goForward(tm.activeTabId);
      }
    }
  });
}

function attachNetworkSecurityHooks(ses, getCtxShield, getDomainByWcId) {
  // HTTPS-Only upgrade on mainFrame HTTP requests
  ses.webRequest.onBeforeRequest((details, callback) => {
    const sec = prefsStore.getSecuritySettings();
    if (sec.httpsOnly && details.resourceType === 'mainFrame' && details.url.startsWith('http://')) {
      try {
        const u = new URL(details.url);
        if (!isLocalhostHost(u.hostname)) {
          u.protocol = 'https:';
          callback({ redirectURL: u.toString() });
          return;
        }
      } catch {}
    }

    const activeShield = typeof getCtxShield === 'function' ? getCtxShield() : shield;
    if (activeShield) {
      const shouldBlock = activeShield.evaluateRequest(details);
      if (shouldBlock) {
        activeShield.totalBlocked += 1;
        if (typeof details.webContentsId === 'number') {
          activeShield.blockedByWc.set(
            details.webContentsId,
            (activeShield.blockedByWc.get(details.webContentsId) || 0) + 1
          );
        }
        activeShield.onStatsChanged?.(details.webContentsId);
        callback({ cancel: true });
        return;
      }
    }
    callback({ cancel: false });
  });

  // Third-party cookie blocking when enabled
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const sec = prefsStore.getSecuritySettings();
    if (sec.blockThirdPartyCookies && details.resourceType !== 'mainFrame') {
      const pageDomain = (typeof getDomainByWcId === 'function' ? getDomainByWcId(details.webContentsId) : '') || '';
      const reqDomain = getHostname(details.url);
      if (pageDomain && reqDomain && !isSameSiteOrSubdomain(pageDomain, reqDomain)) {
        const headers = { ...details.requestHeaders };
        delete headers.Cookie;
        delete headers.cookie;
        callback({ requestHeaders: headers });
        return;
      }
    }
    callback({ requestHeaders: details.requestHeaders });
  });

  ses.webRequest.onHeadersReceived((details, callback) => {
    const sec = prefsStore.getSecuritySettings();
    if (sec.blockThirdPartyCookies && details.resourceType !== 'mainFrame') {
      const pageDomain = (typeof getDomainByWcId === 'function' ? getDomainByWcId(details.webContentsId) : '') || '';
      const reqDomain = getHostname(details.url);
      if (pageDomain && reqDomain && !isSameSiteOrSubdomain(pageDomain, reqDomain)) {
        const headers = { ...details.responseHeaders };
        delete headers['Set-Cookie'];
        delete headers['set-cookie'];
        callback({ responseHeaders: headers });
        return;
      }
    }
    callback({ responseHeaders: details.responseHeaders });
  });
}

function createBrowserWindow(options = {}) {
  const isPrivate = Boolean(options.isPrivate);
  const initialPrefs = prefsStore.getPublicPreferences();
  const iconFile = path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
  const win = new BaseWindow({
    title: isPrivate ? 'Kutka — Private' : 'Kutka',
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 620,
    frame: false,
    icon: fs.existsSync(iconFile) ? iconFile : undefined,
    backgroundColor: isPrivate ? '#0B0B11' : (initialPrefs.theme === 'light' ? '#E5E7EB' : '#08090C'),
    show: false
  });

  const ses = isPrivate
    ? session.fromPartition(`aether-private-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, { cache: false })
    : session.defaultSession;

  const rv = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false
    }
  });

  const ctx = {
    isPrivate,
    win,
    rootView: rv,
    ses,
    tabManager: null,
    jarvisService: null,
    shield: null,
    downloadManager: null,
    metricsTimer: null,
    ephemeralPermissions: {}
  };

  windowContexts.set(rv.webContents.id, ctx);

  if (!isPrivate) {
    mainWindow = win;
    rootView = rv;
  }

  win.contentView.addChildView(rv);
  attachShortcuts(rv.webContents, ctx);

  // Lock down rootView navigation so external pages cannot replace the browser shell
  rv.webContents.on('will-navigate', (event, targetUrl) => {
    if (!targetUrl.startsWith('file://')) {
      event.preventDefault();
      if (isSafeWebUrl(targetUrl)) {
        ctx.tabManager?.createTab(targetUrl, null, true);
      }
    }
  });
  rv.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (isSafeWebUrl(targetUrl)) {
      safeOpenExternal(targetUrl);
    }
    return { action: 'deny' };
  });

  const syncRootBounds = () => {
    if (!win || win.isDestroyed()) return;
    const [width, height] = win.getContentSize();
    rv.setBounds({ x: 0, y: 0, width, height });
  };

  syncRootBounds();
  win.on('resize', syncRootBounds);
  win.on('maximize', () => {
    syncRootBounds();
    emitEvent({ type: 'window:maximized', maximized: win.isMaximized() });
  });
  win.on('unmaximize', () => {
    syncRootBounds();
    emitEvent({ type: 'window:maximized', maximized: win.isMaximized() });
  });

  const emitEvent = (eventData) => {
    if (rv && !rv.webContents.isDestroyed()) {
      rv.webContents.send('browser:event', eventData);
    }
  };

  const sendToRenderer = (channel, data) => {
    if (rv && !rv.webContents.isDestroyed()) {
      rv.webContents.send(channel, data);
    }
  };

  const emitTelemetry = () => {
    emitEvent({ type: 'telemetry:metrics', metrics: getTelemetrySnapshot(ctx) });
  };

  const startMetricsLoop = () => {
    if (ctx.metricsTimer) return;
    emitTelemetry();
    const timer = setInterval(() => {
      if (!win || win.isDestroyed() || !win.isFocused() || win.isMinimized()) {
        stopMetricsLoop();
        return;
      }
      emitTelemetry();
    }, 5000);
    ctx.metricsTimer = timer;
    if (!isPrivate) metricsTimer = timer;
  };

  const stopMetricsLoop = () => {
    if (ctx.metricsTimer) {
      clearInterval(ctx.metricsTimer);
      ctx.metricsTimer = null;
      if (!isPrivate) metricsTimer = null;
    }
  };

  win.on('focus', () => {
    emitEvent({ type: 'window:focus-changed', focused: true, minimized: false });
    startMetricsLoop();
  });

  win.on('blur', () => {
    emitEvent({ type: 'window:focus-changed', focused: false, minimized: win.isMinimized() });
    stopMetricsLoop();
  });

  win.on('minimize', () => {
    emitEvent({ type: 'window:focus-changed', focused: false, minimized: true });
    stopMetricsLoop();
  });

  win.on('restore', () => {
    emitEvent({ type: 'window:focus-changed', focused: win.isFocused(), minimized: false });
    if (win.isFocused()) startMetricsLoop();
  });

  let powerListener = null;
  if (powerMonitor && typeof powerMonitor.on === 'function') {
    powerListener = () => emitEvent({ type: 'power:updated', ...getPowerAndEfficiencyState() });
    powerMonitor.on('on-battery', powerListener);
    powerMonitor.on('on-ac', powerListener);
  }

  let shieldTimer = null;
  const ctxShield = new AetherShield({
    session: ses,
    getTabDomainByWebContentsId: (wcId) => ctx.tabManager?.getDomainByWebContentsId(wcId) || '',
    onStatsChanged: (wcId) => {
      if (shieldTimer) return;
      shieldTimer = setTimeout(() => {
        shieldTimer = null;
        const activeTab = ctx.tabManager?.getActiveTab();
        emitEvent({
          type: 'shield:updated',
          shield: ctxShield.getSnapshot(),
          activeTabBlocked: activeTab?.view?.webContents
            ? ctxShield.getCountForWebContents(activeTab.view.webContents.id)
            : 0,
          tabUpdatedWcId: wcId || null
        });
      }, 80);
    }
  });
  ctxShield.configure({
    ...initialPrefs.shield,
    aggressive: Boolean(initialPrefs.security?.aggressiveBlocking)
  });
  ctx.shield = ctxShield;
  if (!isPrivate) shield = ctxShield;

  attachNetworkSecurityHooks(
    ses,
    () => ctx.shield,
    (wcId) => ctx.tabManager?.getDomainByWebContentsId(wcId) || ''
  );

  const ctxDownloadManager = new DownloadManager(emitEvent);
  ctxDownloadManager.attach(ses);
  ctx.downloadManager = ctxDownloadManager;
  if (!isPrivate) downloadManager = ctxDownloadManager;

  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (permission === 'media' && rv && webContents?.id === rv.webContents.id) {
      return true;
    }
    const permKey = mapElectronPermission(permission, details);
    if (!permKey) return false;
    const sec = prefsStore.getSecuritySettings();
    if (sec.alwaysAskPermissions) return false;
    if (isPrivate) {
      return ctx.ephemeralPermissions[requestingOrigin]?.[permKey] === 'allow';
    }
    const decision = prefsStore.getSitePermission(requestingOrigin, permKey);
    return decision === 'allow';
  });

  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (permission === 'media' && rv && webContents?.id === rv.webContents.id) {
      callback(true);
      return;
    }

    const permKey = mapElectronPermission(permission, details);
    if (!permKey) {
      callback(false);
      return;
    }

    const tab = ctx.tabManager?.getTabByWebContentsId(webContents?.id);
    const reqUrl = details?.requestingUrl || tab?.url || '';
    const origin = getOrigin(reqUrl);
    const domain = getHostname(reqUrl) || origin || 'Unknown site';
    if (!origin) {
      callback(false);
      return;
    }

    const sec = prefsStore.getSecuritySettings();
    const saved = isPrivate
      ? (ctx.ephemeralPermissions[origin]?.[permKey] || 'ask')
      : prefsStore.getSitePermission(origin, permKey);

    if (saved === 'block') {
      callback(false);
      return;
    }
    if (saved === 'allow' && !sec.alwaysAskPermissions) {
      callback(true);
      return;
    }

    const promptId = `perm-${Date.now()}-${promptSeq++}`;
    const timeout = setTimeout(() => {
      if (pendingPermissionPrompts.has(promptId)) {
        pendingPermissionPrompts.delete(promptId);
        callback(false);
        emitEvent({ type: 'permission:prompt-closed', promptId });
      }
    }, 30000);

    pendingPermissionPrompts.set(promptId, {
      callback,
      timeout,
      origin,
      permission: permKey,
      tabId: tab?.id || null,
      ctx
    });

    emitEvent({
      type: 'permission:prompt',
      prompt: {
        promptId,
        origin,
        domain,
        permission: permKey,
        label: permissionDisplayLabel(permKey),
        tabId: tab?.id || null
      }
    });
  });

  const ctxTabManager = new TabManager(
    win,
    emitEvent,
    (wc) => attachShortcuts(wc, ctx),
    isPrivate ? null : (wsPatch) => prefsStore.updatePublicPreferences(wsPatch),
    () => ctx.shield,
    prefsStore,
    { isPrivate, session: ses }
  );
  ctx.tabManager = ctxTabManager;
  if (!isPrivate) tabManager = ctxTabManager;

  if (isPrivate) {
    ctxTabManager.createTab('kutka://start', null, true, 'Core', true);
  } else {
    ctxTabManager.hydrateFromPreferences(initialPrefs);
  }

  const ctxJarvis = new JarvisService({
    getApiKey: () => prefsStore.getEffectiveApiKey('gemini'),
    getOpenRouterApiKey: () => prefsStore.getEffectiveApiKey('openrouter'),
    tabManager: ctxTabManager,
    sendToRenderer,
    isInternalUrl,
    canReadTab: (tab) => {
      if (!tab) return false;
      const domain = getHostname(tab.url);
      if (!domain) return true;
      return !prefsStore.isJarvisBlockedForDomain(domain);
    }
  });
  ctx.jarvisService = ctxJarvis;
  if (!isPrivate) jarvisService = ctxJarvis;

  rv.webContents.loadFile(
    path.join(__dirname, 'renderer', 'index.html'),
    isPrivate ? { query: { private: '1' } } : undefined
  );
  rv.webContents.once('did-finish-load', () => {
    win.show();
    if (win.isFocused()) startMetricsLoop();
  });

  win.on('closed', () => {
    stopMetricsLoop();
    if (shieldTimer) clearTimeout(shieldTimer);
    if (powerListener && powerMonitor && typeof powerMonitor.off === 'function') {
      powerMonitor.off('on-battery', powerListener);
      powerMonitor.off('on-ac', powerListener);
    }
    windowContexts.delete(rv.webContents.id);
    ctxTabManager.cleanupAll();
    if (isPrivate) {
      ses.clearStorageData().catch(() => {});
      ses.clearCache().catch(() => {});
    } else {
      mainWindow = null;
      rootView = null;
      tabManager = null;
      jarvisService = null;
      shield = null;
      downloadManager = null;
    }
  });

  if (!isPrivate) {
    if (sleeperTimer) clearInterval(sleeperTimer);
    sleeperTimer = setInterval(() => {
      for (const wctx of windowContexts.values()) {
        wctx.tabManager?.runAutoSleepCheck(false);
      }
    }, 30000);
  }

  return ctx;
}

function createMainWindow() {
  return createBrowserWindow({ isPrivate: false });
}

function registerIpc() {
  const handleTrusted = (channel, fn) => {
    ipcMain.handle(channel, (event, arg) => {
      const ctx = getContextForEvent(event);
      if (!ctx) {
        throw new Error(`Untrusted IPC sender on ${channel}`);
      }
      return fn(event, arg, ctx);
    });
  };

  handleTrusted('preferences:get', () => prefsStore.getPublicPreferences());

  handleTrusted('preferences:save', (_event, patch) => {
    const updated = prefsStore.updatePublicPreferences(patch);
    for (const ctx of windowContexts.values()) {
      if (ctx.win && !ctx.win.isDestroyed() && patch?.theme && !ctx.isPrivate) {
        ctx.win.setBackgroundColor(updated.theme === 'light' ? '#E5E7EB' : '#08090C');
      }
      if (ctx.rootView && !ctx.rootView.webContents.isDestroyed()) {
        ctx.rootView.webContents.send('browser:event', { type: 'preferences:updated', preferences: updated });
      }
    }
    return updated;
  });

  handleTrusted('jarvis:key-status', (_event, provider = 'gemini') => prefsStore.getApiKeyStatus(provider));

  handleTrusted('jarvis:save-key', (_event, payload) => {
    const apiKey = typeof payload === 'object' && payload !== null ? payload.apiKey : payload;
    const provider = typeof payload === 'object' && payload !== null ? (payload.provider || 'gemini') : 'gemini';
    prefsStore.setSavedApiKey(apiKey, provider);
    return prefsStore.getApiKeyStatus(provider);
  });

  handleTrusted('jarvis:clear-key', (_event, provider = 'gemini') => {
    prefsStore.clearSavedApiKey(provider);
    return prefsStore.getApiKeyStatus(provider);
  });

  handleTrusted('shield:get', (_e, _a, ctx) => ctx.shield ? ctx.shield.getSnapshot() : null);

  handleTrusted('shield:toggle-global', (_event, enabled, ctx) => {
    if (!ctx.shield) return null;
    const snap = ctx.shield.toggleGlobal(enabled);
    for (const wctx of windowContexts.values()) {
      if (wctx.shield && wctx.shield !== ctx.shield) wctx.shield.toggleGlobal(snap.enabled);
    }
    prefsStore.updatePublicPreferences({ shield: { enabled: snap.enabled, pausedDomains: snap.pausedDomains } });
    return snap;
  });

  handleTrusted('shield:toggle-domain', (_event, domain, ctx) => {
    if (!ctx.shield) return null;
    const snap = ctx.shield.toggleDomainPause(domain);
    for (const wctx of windowContexts.values()) {
      if (wctx.shield && wctx.shield !== ctx.shield) {
        wctx.shield.configure({ enabled: snap.enabled, pausedDomains: snap.pausedDomains });
      }
    }
    prefsStore.updatePublicPreferences({ shield: { enabled: snap.enabled, pausedDomains: snap.pausedDomains } });
    ctx.tabManager?.emitFullSync('tab:updated');
    return snap;
  });

  handleTrusted('downloads:get', (_e, _a, ctx) => ctx.downloadManager ? ctx.downloadManager.getList() : []);
  handleTrusted('downloads:open', (_event, id, ctx) => ctx.downloadManager ? ctx.downloadManager.openFile(id) : { ok: false });
  handleTrusted('downloads:show', (_event, id, ctx) => ctx.downloadManager ? ctx.downloadManager.showInFolder(id) : { ok: false });
  handleTrusted('downloads:cancel', (_event, id, ctx) => ctx.downloadManager ? ctx.downloadManager.cancel(id) : { ok: false });
  handleTrusted('downloads:clear', (_e, _a, ctx) => ctx.downloadManager ? ctx.downloadManager.clearCompleted() : []);

  handleTrusted('security:get', (_e, _a, ctx) => ({
    security: prefsStore.getSecuritySettings(),
    shield: ctx.shield ? ctx.shield.getSnapshot() : null
  }));

  handleTrusted('security:set-preset', (_event, preset) => {
    const sec = prefsStore.setSecurityPreset(preset);
    for (const ctx of windowContexts.values()) {
      ctx.shield?.setAggressive(sec.aggressiveBlocking);
    }
    return sec;
  });

  handleTrusted('security:update-custom', (_event, patch) => {
    const sec = prefsStore.updateCustomSecurity(patch);
    for (const ctx of windowContexts.values()) {
      ctx.shield?.setAggressive(sec.aggressiveBlocking);
    }
    return sec;
  });

  handleTrusted('security:set-site-permission', (_event, { origin, permission, decision } = {}, ctx) => {
    if (ctx.isPrivate) {
      if (!ctx.ephemeralPermissions[origin]) ctx.ephemeralPermissions[origin] = {};
      ctx.ephemeralPermissions[origin][permission] = decision;
      ctx.tabManager?.emitFullSync('tab:updated');
      return ctx.ephemeralPermissions[origin];
    }
    const updated = prefsStore.setSitePermission(origin, permission, decision);
    ctx.tabManager?.emitFullSync('tab:updated');
    return updated;
  });

  handleTrusted('security:clear-site-data', async (_event, origin, ctx) => {
    if (!origin || !isSafeWebUrl(origin)) return { ok: false, error: 'Invalid origin' };
    try {
      const targetSes = ctx.ses || session.defaultSession;
      await targetSes.clearStorageData({
        origin,
        storages: [
          'cookies',
          'filesystem',
          'indexdb',
          'localstorage',
          'shadercache',
          'websql',
          'serviceworkers',
          'cachestorage'
        ]
      });
      const cookies = await targetSes.cookies.get({ url: origin });
      for (const c of cookies) {
        await targetSes.cookies.remove(origin, c.name).catch(() => {});
      }
      return { ok: true, clearedCookies: cookies.length };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  handleTrusted('security:resolve-permission-prompt', (_event, { promptId, allow, remember = true } = {}, ctx) => {
    const pending = pendingPermissionPrompts.get(promptId);
    if (!pending) return { ok: false };
    clearTimeout(pending.timeout);
    pendingPermissionPrompts.delete(promptId);
    if (remember) {
      if (pending.ctx?.isPrivate) {
        if (!pending.ctx.ephemeralPermissions[pending.origin]) pending.ctx.ephemeralPermissions[pending.origin] = {};
        pending.ctx.ephemeralPermissions[pending.origin][pending.permission] = allow ? 'allow' : 'block';
      } else {
        prefsStore.setSitePermission(pending.origin, pending.permission, allow ? 'allow' : 'block');
      }
    }
    try {
      pending.callback(Boolean(allow));
    } catch {}
    (pending.ctx?.tabManager || ctx.tabManager)?.emitFullSync('tab:updated');
    return { ok: true };
  });

  handleTrusted('security:toggle-jarvis-block', (_event, { domain, blocked } = {}, ctx) => {
    const next = prefsStore.setJarvisDomainBlocked(domain, blocked);
    ctx.tabManager?.emitFullSync('tab:updated');
    return { domain, blocked: next };
  });

  handleTrusted('performance:get', (_e, _a, ctx) => getTelemetrySnapshot(ctx));

  handleTrusted('performance:update', (_event, patch, ctx) => {
    prefsStore.updatePerformanceSettings(patch);
    const snap = getTelemetrySnapshot(ctx);
    ctx.rootView?.webContents.send('browser:event', { type: 'power:updated', ...getPowerAndEfficiencyState() });
    ctx.rootView?.webContents.send('browser:event', { type: 'telemetry:metrics', metrics: snap });
    return snap;
  });

  handleTrusted('performance:sleep-inactive', (_event, forceAll = false, ctx) => {
    const slept = ctx.tabManager ? ctx.tabManager.runAutoSleepCheck(Boolean(forceAll)) : 0;
    const snap = getTelemetrySnapshot(ctx);
    ctx.rootView?.webContents.send('browser:event', { type: 'telemetry:metrics', metrics: snap });
    return { slept, metrics: snap };
  });

  // New Essentials & UX IPC handlers
  handleTrusted('bookmarks:get', () => prefsStore.getBookmarks());
  handleTrusted('bookmarks:add', (_e, payload) => prefsStore.addBookmark(payload));
  handleTrusted('bookmarks:create-folder', (_e, name) => prefsStore.createBookmarkFolder(name));
  handleTrusted('bookmarks:remove', (_e, payload) => prefsStore.removeBookmark(payload?.folderId, payload?.itemId));

  handleTrusted('bookmarks:export-html', async (_e, payload, ctx) => {
    const html = exportNetscapeBookmarksHtml(prefsStore.getBookmarks());
    if (payload && typeof payload.filePath === 'string' && payload.filePath.trim()) {
      fs.writeFileSync(payload.filePath, html, 'utf8');
      return { ok: true, canceled: false, filePath: payload.filePath };
    }
    const res = await dialog.showSaveDialog(ctx.win, {
      title: 'Export Bookmarks (HTML)',
      defaultPath: path.join(app.getPath('documents'), 'kutka-bookmarks.html'),
      filters: [{ name: 'HTML Files', extensions: ['html', 'htm'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(res.filePath, html, 'utf8');
    return { ok: true, canceled: false, filePath: res.filePath };
  });

  handleTrusted('bookmarks:import-html', async (_e, payload, ctx) => {
    let html = '';
    if (payload && typeof payload.htmlContent === 'string') {
      html = payload.htmlContent;
    } else if (payload && typeof payload.filePath === 'string' && fs.existsSync(payload.filePath)) {
      html = fs.readFileSync(payload.filePath, 'utf8');
    } else {
      const res = await dialog.showOpenDialog(ctx.win, {
        title: 'Import Bookmarks (HTML)',
        properties: ['openFile'],
        filters: [{ name: 'HTML Files', extensions: ['html', 'htm'] }]
      });
      if (res.canceled || !res.filePaths?.length) {
        return { ok: false, canceled: true, folders: prefsStore.getBookmarks() };
      }
      html = fs.readFileSync(res.filePaths[0], 'utf8');
    }
    const parsed = parseNetscapeBookmarksHtml(html);
    const folders = prefsStore.importBookmarkFolders(parsed);
    const importedCount = parsed.reduce((acc, f) => acc + f.items.length, 0);
    return { ok: true, canceled: false, importedCount, folders };
  });

  handleTrusted('history:get', (_e, query = '', ctx) => ctx.isPrivate ? [] : prefsStore.getHistory(query));
  handleTrusted('history:clear', (_e, _a, ctx) => ctx.isPrivate ? [] : prefsStore.clearHistory());

  handleTrusted('find:query', (_e, payload = {}, ctx) => ctx.tabManager?.findInPage(payload.text, payload));
  handleTrusted('find:stop', (_e, _a, ctx) => ctx.tabManager?.stopFindInPage());

  handleTrusted('zoom:adjust', (_e, delta, ctx) => ctx.tabManager?.adjustZoom(delta));
  handleTrusted('zoom:reset', (_e, _a, ctx) => ctx.tabManager?.resetZoom());

  handleTrusted('tab:reopen-closed', (_e, _a, ctx) => ctx.tabManager?.reopenClosedTab());
  handleTrusted('tab:toggle-pin', (_e, tabId, ctx) => ctx.tabManager?.toggleTabPin(tabId));
  handleTrusted('tab:toggle-mute', (_e, tabId, ctx) => ctx.tabManager?.toggleTabMute(tabId));
  handleTrusted('tab:set-folder', (_e, payload = {}, ctx) => ctx.tabManager?.setTabFolder(payload.tabId, payload.folderId));
  handleTrusted('folders:create', (_e, name, ctx) => ctx.tabManager?.createFolder(name));
  handleTrusted('folders:toggle-collapse', (_e, folderId, ctx) => ctx.tabManager?.toggleFolderCollapse(folderId));

  handleTrusted('window:new-private', () => {
    createBrowserWindow({ isPrivate: true });
    return { ok: true };
  });

  handleTrusted('peek:close', (_e, _a, ctx) => ctx.tabManager?.closePeekOverlay());
  handleTrusted('peek:open-in-tab', (_e, _a, ctx) => ctx.tabManager?.openPeekInTab());
  handleTrusted('peek:set-bounds', (_e, rect, ctx) => {
    ctx.tabManager?.setPeekBounds(rect);
    return { ok: true };
  });

  handleTrusted('updater:status', () => appUpdater ? appUpdater.getStatus() : null);
  handleTrusted('updater:check', () => appUpdater ? appUpdater.checkForUpdates(true) : null);
  handleTrusted('updater:install', () => appUpdater ? appUpdater.quitAndInstall() : { ok: false });

  ipcMain.on('viewport:set-bounds', (event, rect) => {
    const ctx = getContextForEvent(event);
    if (!ctx || !ctx.tabManager) return;
    ctx.tabManager.setViewportBounds(rect);
  });

  ipcMain.on('browser:dispatch', (event, { action, payload = {} } = {}) => {
    const ctx = getContextForEvent(event);
    if (!ctx || !ctx.win || !ctx.tabManager) return;
    const tm = ctx.tabManager;
    const win = ctx.win;
    const rv = ctx.rootView;

    switch (action) {
      case 'window-close':
        tm.persistNow();
        win.close();
        break;
      case 'window-minimize':
        win.minimize();
        break;
      case 'window-maximize':
        if (win.isMaximized()) win.unmaximize();
        else win.maximize();
        break;
      case 'renderer-ready':
        tm.emitFullSync('state:sync');
        if (ctx.shield) {
          const active = tm.getActiveTab();
          rv?.webContents.send('browser:event', {
            type: 'shield:updated',
            shield: ctx.shield.getSnapshot(),
            activeTabBlocked: active?.view?.webContents
              ? ctx.shield.getCountForWebContents(active.view.webContents.id)
              : 0
          });
        }
        rv?.webContents.send('browser:event', {
          type: 'telemetry:metrics',
          metrics: getTelemetrySnapshot(ctx)
        });
        if (ctx.downloadManager) {
          rv?.webContents.send('browser:event', {
            type: 'downloads:updated',
            downloads: ctx.downloadManager.getList()
          });
        }
        if (appUpdater) {
          rv?.webContents.send('browser:event', {
            type: 'updater:status',
            updater: appUpdater.getStatus()
          });
        }
        break;
      case 'switch-workspace':
        tm.switchWorkspace(payload.workspace);
        break;
      case 'new-tab':
        tm.createTab(payload.url || 'kutka://start', payload.tabId || null, true, payload.workspace || null);
        break;
      case 'close-tab':
        tm.closeTab(payload.tabId);
        break;
      case 'switch-tab':
        tm.switchTab(payload.tabId);
        break;
      case 'navigate':
        tm.navigate(payload.tabId, payload.url);
        break;
      case 'back':
        tm.goBack(payload.tabId);
        break;
      case 'forward':
        tm.goForward(payload.tabId);
        break;
      case 'reload':
        tm.reload(payload.tabId);
        break;
      case 'toggle-split':
        tm.toggleSplitScreen(payload.enabled);
        break;
      case 'focus-split-pane':
        tm.focusSplitPane(payload.pane);
        break;
      case 'assign-split-pane':
        tm.assignSplitPane(payload.pane, payload.tabId);
        break;
      case 'set-split-ratio':
        tm.setSplitRatio(payload.ratio);
        break;
      case 'ask-jarvis':
        if (ctx.jarvisService) {
          ctx.jarvisService.handlePrompt(payload);
        } else if (rv && !rv.webContents.isDestroyed()) {
          rv.webContents.send('jarvis:stream-error', {
            requestId: payload.requestId,
            error: 'Aevora engine is still initializing. Please try again in a moment.'
          });
        }
        break;
      case 'ask-jarvis-audio':
        if (ctx.jarvisService) {
          ctx.jarvisService.handleAudioPrompt(payload);
        } else if (rv && !rv.webContents.isDestroyed()) {
          rv.webContents.send('jarvis:stream-error', {
            requestId: payload.requestId,
            error: 'Aevora engine is still initializing. Please try again in a moment.'
          });
        }
        break;
      default:
        break;
    }
  });
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
});

app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
  event.preventDefault();
  callback(false);
  for (const ctx of windowContexts.values()) {
    const tab = ctx.tabManager?.getTabByWebContentsId(webContents?.id);
    if (tab) {
      tab.security = {
        state: 'warning',
        protocol: 'Certificate Error',
        host: getHostname(url) || url,
        origin: getOrigin(url),
        certIssuer: certificate?.issuerName || 'Untrusted Certificate',
        certValidTo: certificate?.validExpiry ? new Date(certificate.validExpiry * 1000).toUTCString() : 'Invalid',
        certError: error || 'ERR_CERT_INVALID'
      };
      ctx.tabManager?.emitFullSync('tab:updated');
      break;
    }
  }
});

app.whenReady().then(() => {
  prefsStore.init();
  appUpdater = new KutkaUpdater((updater) => {
    for (const ctx of windowContexts.values()) {
      if (ctx.rootView && !ctx.rootView.webContents.isDestroyed()) {
        ctx.rootView.webContents.send('browser:event', { type: 'updater:status', updater });
      }
    }
  });
  registerIpc();
  createMainWindow();
  appUpdater.init();
});

app.on('before-quit', () => {
  if (metricsTimer) clearInterval(metricsTimer);
  if (sleeperTimer) clearInterval(sleeperTimer);
  appUpdater?.dispose?.();
  for (const ctx of windowContexts.values()) {
    ctx.tabManager?.persistNow();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
