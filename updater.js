const { app } = require('electron');

class KutkaUpdater {
  constructor(onStatusChange) {
    this.onStatusChange = typeof onStatusChange === 'function' ? onStatusChange : () => {};
    this.autoUpdater = null;
    this._startupTimer = null;
    this._periodicTimer = null;
    this._manualCheck = false;
    this.state = {
      status: 'idle',
      version: app?.getVersion ? app.getVersion() : '1.0.0',
      availableVersion: null,
      percent: 0,
      isPortable: Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
      isPackaged: Boolean(app?.isPackaged),
      error: null,
      lastCheckedAt: null
    };
  }

  getStatus() {
    return { ...this.state };
  }

  _updateState(patch = {}) {
    this.state = { ...this.state, ...patch };
    this.onStatusChange(this.getStatus());
  }

  init() {
    if (!app?.isPackaged) {
      this._updateState({ status: 'dev', isPackaged: false });
      return;
    }
    if (this.state.isPortable) {
      this._updateState({ status: 'portable', isPackaged: true });
    }

    try {
      const { autoUpdater } = require('electron-updater');
      this.autoUpdater = autoUpdater;
      this.autoUpdater.autoDownload = !this.state.isPortable;
      this.autoUpdater.autoInstallOnAppQuit = !this.state.isPortable;
      this.autoUpdater.allowPrerelease = false;

      this.autoUpdater.on('checking-for-update', () => {
        this._updateState({ status: 'checking', error: null, lastCheckedAt: Date.now() });
      });

      this.autoUpdater.on('update-available', (info) => {
        this._updateState({
          status: this.state.isPortable ? 'available' : 'downloading',
          availableVersion: info?.version || null,
          percent: 0,
          error: null
        });
      });

      this.autoUpdater.on('update-not-available', () => {
        this._updateState({
          status: this.state.isPortable ? 'portable' : 'up-to-date',
          availableVersion: null,
          percent: 0,
          error: null,
          lastCheckedAt: Date.now()
        });
        this._manualCheck = false;
      });

      this.autoUpdater.on('download-progress', (prog) => {
        const pct = Math.max(0, Math.min(100, Math.round(Number(prog?.percent) || 0)));
        this._updateState({
          status: 'downloading',
          percent: pct,
          error: null
        });
      });

      this.autoUpdater.on('update-downloaded', (info) => {
        this._updateState({
          status: 'downloaded',
          availableVersion: info?.version || this.state.availableVersion,
          percent: 100,
          error: null
        });
        this._manualCheck = false;
      });

      this.autoUpdater.on('error', (err) => {
        const raw = err?.message || String(err || 'Update check failed');
        // Avoid alarming users on startup when offline or no GitHub Release is published yet
        if (!this._manualCheck && /ENOTFOUND|ECONNREFUSED|ERR_NAME_NOT_RESOLVED|404|Cannot find latest\.yml/i.test(raw)) {
          this._updateState({ status: 'idle', error: null });
          return;
        }
        this._updateState({
          status: 'error',
          error: /404|Cannot find latest\.yml/i.test(raw)
            ? 'No published update feed found yet on GitHub Releases.'
            : raw
        });
        this._manualCheck = false;
      });

      // Silent startup check + 6-hour periodic check for installed NSIS builds
      if (!this.state.isPortable) {
        this._startupTimer = setTimeout(() => {
          this.checkForUpdates(false);
        }, 4500);
        this._periodicTimer = setInterval(() => {
          this.checkForUpdates(false);
        }, 6 * 60 * 60 * 1000);
      }
    } catch (err) {
      this._updateState({ status: 'error', error: err?.message || String(err) });
    }
  }

  async checkForUpdates(manual = true) {
    this._manualCheck = Boolean(manual);
    if (!app?.isPackaged) {
      this._updateState({
        status: 'dev',
        lastCheckedAt: Date.now(),
        error: null
      });
      return this.getStatus();
    }
    if (!this.autoUpdater) {
      return this.getStatus();
    }
    try {
      this._updateState({ status: 'checking', error: null, lastCheckedAt: Date.now() });
      await this.autoUpdater.checkForUpdates();
    } catch (err) {
      const raw = err?.message || String(err || 'Update check failed');
      if (this._manualCheck) {
        this._updateState({ status: 'error', error: raw });
      }
    }
    return this.getStatus();
  }

  quitAndInstall() {
    if (!this.autoUpdater || this.state.status !== 'downloaded') {
      return { ok: false, reason: 'No downloaded update ready.' };
    }
    setImmediate(() => {
      try {
        this.autoUpdater.quitAndInstall(false, true);
      } catch (err) {
        this._updateState({ status: 'error', error: err?.message || String(err) });
      }
    });
    return { ok: true };
  }

  dispose() {
    if (this._startupTimer) clearTimeout(this._startupTimer);
    if (this._periodicTimer) clearInterval(this._periodicTimer);
    this._startupTimer = null;
    this._periodicTimer = null;
  }
}

module.exports = { KutkaUpdater };
