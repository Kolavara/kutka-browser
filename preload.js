const { contextBridge, ipcRenderer } = require('electron');

const SEND_CHANNELS = new Set([
  'browser:dispatch',
  'viewport:set-bounds'
]);

const INVOKE_CHANNELS = new Set([
  'preferences:get',
  'preferences:save',
  'jarvis:key-status',
  'jarvis:save-key',
  'jarvis:clear-key',
  'shield:get',
  'shield:toggle-global',
  'shield:toggle-domain',
  'downloads:get',
  'downloads:open',
  'downloads:show',
  'downloads:cancel',
  'downloads:clear',
  'security:get',
  'security:set-preset',
  'security:update-custom',
  'security:set-site-permission',
  'security:clear-site-data',
  'security:resolve-permission-prompt',
  'security:toggle-jarvis-block',
  'performance:get',
  'performance:update',
  'performance:sleep-inactive',
  'bookmarks:get',
  'bookmarks:add',
  'bookmarks:create-folder',
  'bookmarks:remove',
  'bookmarks:export-html',
  'bookmarks:import-html',
  'history:get',
  'history:clear',
  'find:query',
  'find:stop',
  'zoom:adjust',
  'zoom:reset',
  'tab:reopen-closed',
  'tab:toggle-pin',
  'tab:toggle-mute',
  'tab:set-folder',
  'folders:create',
  'folders:toggle-collapse',
  'window:new-private',
  'peek:close',
  'peek:open-in-tab',
  'peek:set-bounds',
  'updater:status',
  'updater:check',
  'updater:install'
]);

const RECEIVE_CHANNELS = new Set([
  'browser:event',
  'jarvis:stream-chunk',
  'jarvis:stream-done',
  'jarvis:stream-error',
  'jarvis:action-chip',
  'jarvis:model-used'
]);

function safeSend(channel, payload) {
  if (!SEND_CHANNELS.has(channel)) {
    throw new Error(`Blocked send on disallowed IPC channel: ${channel}`);
  }
  ipcRenderer.send(channel, payload);
}

function safeInvoke(channel, payload) {
  if (!INVOKE_CHANNELS.has(channel)) {
    return Promise.reject(new Error(`Blocked invoke on disallowed IPC channel: ${channel}`));
  }
  return ipcRenderer.invoke(channel, payload);
}

function safeOn(channel, callback) {
  if (!RECEIVE_CHANNELS.has(channel)) {
    throw new Error(`Blocked listener on disallowed IPC channel: ${channel}`);
  }
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, data) => callback(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const browserAPI = Object.freeze({
  dispatch(action, payload = {}) {
    safeSend('browser:dispatch', { action, payload });
  },
  setViewportBounds(rect) {
    safeSend('viewport:set-bounds', rect);
  },
  onBrowserEvent(callback) {
    return safeOn('browser:event', callback);
  },
  onJarvisChunk(callback) {
    return safeOn('jarvis:stream-chunk', callback);
  },
  onJarvisDone(callback) {
    return safeOn('jarvis:stream-done', callback);
  },
  onJarvisError(callback) {
    return safeOn('jarvis:stream-error', callback);
  },
  onJarvisAction(callback) {
    return safeOn('jarvis:action-chip', callback);
  },
  onJarvisModelUsed(callback) {
    return safeOn('jarvis:model-used', callback);
  },
  getPreferences() {
    return safeInvoke('preferences:get');
  },
  savePreferences(prefs) {
    return safeInvoke('preferences:save', prefs);
  },
  getApiKeyStatus(provider = 'gemini') {
    return safeInvoke('jarvis:key-status', provider);
  },
  saveApiKey(apiKey, provider = 'gemini') {
    return safeInvoke('jarvis:save-key', { apiKey, provider });
  },
  clearApiKey(provider = 'gemini') {
    return safeInvoke('jarvis:clear-key', provider);
  },
  getShieldState() {
    return safeInvoke('shield:get');
  },
  toggleShieldGlobal(enabled) {
    return safeInvoke('shield:toggle-global', enabled);
  },
  toggleShieldDomain(domain) {
    return safeInvoke('shield:toggle-domain', domain);
  },
  getDownloads() {
    return safeInvoke('downloads:get');
  },
  openDownload(id) {
    return safeInvoke('downloads:open', id);
  },
  showDownloadInFolder(id) {
    return safeInvoke('downloads:show', id);
  },
  cancelDownload(id) {
    return safeInvoke('downloads:cancel', id);
  },
  clearCompletedDownloads() {
    return safeInvoke('downloads:clear');
  },
  getSecurityState() {
    return safeInvoke('security:get');
  },
  setSecurityPreset(preset) {
    return safeInvoke('security:set-preset', preset);
  },
  updateCustomSecurity(patch) {
    return safeInvoke('security:update-custom', patch);
  },
  setSitePermission(origin, permission, decision) {
    return safeInvoke('security:set-site-permission', { origin, permission, decision });
  },
  clearSiteData(origin) {
    return safeInvoke('security:clear-site-data', origin);
  },
  resolvePermissionPrompt(promptId, allow, remember = true) {
    return safeInvoke('security:resolve-permission-prompt', { promptId, allow, remember });
  },
  toggleJarvisBlockDomain(domain, blocked) {
    return safeInvoke('security:toggle-jarvis-block', { domain, blocked });
  },
  getPerformanceState() {
    return safeInvoke('performance:get');
  },
  updatePerformanceSettings(patch) {
    return safeInvoke('performance:update', patch);
  },
  sleepInactiveTabs(forceAll = false) {
    return safeInvoke('performance:sleep-inactive', forceAll);
  },
  getBookmarks() {
    return safeInvoke('bookmarks:get');
  },
  addBookmark(payload) {
    return safeInvoke('bookmarks:add', payload);
  },
  createBookmarkFolder(name) {
    return safeInvoke('bookmarks:create-folder', name);
  },
  removeBookmark(folderId, itemId) {
    return safeInvoke('bookmarks:remove', { folderId, itemId });
  },
  exportBookmarksHtml(payload) {
    return safeInvoke('bookmarks:export-html', payload);
  },
  importBookmarksHtml(payload) {
    return safeInvoke('bookmarks:import-html', payload);
  },
  getHistory(query = '') {
    return safeInvoke('history:get', query);
  },
  clearHistory() {
    return safeInvoke('history:clear');
  },
  findInPage(text, options = {}) {
    return safeInvoke('find:query', { text, ...options });
  },
  stopFindInPage() {
    return safeInvoke('find:stop');
  },
  adjustZoom(delta) {
    return safeInvoke('zoom:adjust', delta);
  },
  resetZoom() {
    return safeInvoke('zoom:reset');
  },
  reopenClosedTab() {
    return safeInvoke('tab:reopen-closed');
  },
  toggleTabPin(tabId) {
    return safeInvoke('tab:toggle-pin', tabId);
  },
  toggleTabMute(tabId) {
    return safeInvoke('tab:toggle-mute', tabId);
  },
  setTabFolder(tabId, folderId) {
    return safeInvoke('tab:set-folder', { tabId, folderId });
  },
  createTabFolder(name) {
    return safeInvoke('folders:create', name);
  },
  toggleTabFolderCollapse(folderId) {
    return safeInvoke('folders:toggle-collapse', folderId);
  },
  openPrivateWindow() {
    return safeInvoke('window:new-private');
  },
  closePeek() {
    return safeInvoke('peek:close');
  },
  openPeekInTab() {
    return safeInvoke('peek:open-in-tab');
  },
  setPeekBounds(rect) {
    return safeInvoke('peek:set-bounds', rect);
  },
  getUpdaterStatus() {
    return safeInvoke('updater:status');
  },
  checkForUpdates() {
    return safeInvoke('updater:check');
  },
  installUpdateNow() {
    return safeInvoke('updater:install');
  }
});

contextBridge.exposeInMainWorld('browserAPI', browserAPI);
