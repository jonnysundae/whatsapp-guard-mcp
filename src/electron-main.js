import { app, BrowserWindow, ipcMain, Menu, nativeImage, Tray } from 'electron';
import updaterPkg from 'electron-updater';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installProcessLogHooks, logError, logInfo } from './logger.js';

installProcessLogHooks('electron-ui');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.WHATSAPP_GUARD_PORT || 3847);

let mainWindow = null;
let tray = null;
let serverChild = null;
let isQuitting = false;
let cachedSettings = { aiEnabled: true, closeToTray: true };

function startBackendWorker() {
  const serverScript = path.join(__dirname, 'main-server.js');
  logInfo('electron-ui', 'Iniciando processo isolado do motor WhatsApp/SQLite', { serverScript });

  serverChild = spawn(process.execPath, [serverScript], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      GUARDIAO_CHILD_MODE: '1'
    },
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true
  });

  serverChild.on('error', (err) => {
    logError('electron-ui', 'Falha ao iniciar processo do servidor', err);
  });

  serverChild.on('exit', (code) => {
    logInfo('electron-ui', 'Processo do servidor encerrado', { code });
    serverChild = null;
  });
}

function stopBackendWorker() {
  if (!serverChild) return;
  const child = serverChild;
  serverChild = null;
  try {
    child.stdin?.end();
  } catch {
    // ignora
  }
  setTimeout(() => {
    try {
      child.kill();
    } catch {
      // ignora
    }
  }, 600);
}

function waitForBackendReady(timeoutMs = 6000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      const req = http.get(`http://127.0.0.1:${PORT}/api/health`, (res) => {
        res.resume();
        if (res.statusCode === 200) {
          resolve(true);
        } else if (Date.now() - start < timeoutMs) {
          setTimeout(check, 70);
        } else {
          resolve(false);
        }
      });
      req.on('error', () => {
        if (Date.now() - start < timeoutMs) {
          setTimeout(check, 70);
        } else {
          resolve(false);
        }
      });
      req.setTimeout(500, () => {
        req.destroy();
      });
    };
    check();
  });
}

// Evita duas instâncias abertas ao mesmo tempo
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showOrCreateWindow();
  });

  app.whenReady().then(async () => {
    startBackendWorker();
    await waitForBackendReady(6000);
    createTray();
    await syncTrayFromBackend();
    setupSystemHandlers();
    setupAutoUpdater();
    if (!IS_AUTOSTART_LAUNCH) {
      createWindow();
    } else {
      logInfo('electron-ui', 'Iniciado via --autostart diretamente na bandeja do sistema (sem abrir Chromium)');
    }
  });
}

// ---------------------------------------------------------------------------
// INICIALIZAÇÃO AUTOMÁTICA COM O WINDOWS / SISTEMA + BANDEJA (SYSTEM TRAY)
// ---------------------------------------------------------------------------
const AUTOSTART_ARGS = ['--autostart'];
const IS_AUTOSTART_LAUNCH = process.argv.includes('--autostart');

function getAutoStartState() {
  if (!app.isPackaged) {
    return { supported: false, enabled: false };
  }
  try {
    const info = app.getLoginItemSettings({
      path: process.execPath,
      args: AUTOSTART_ARGS
    });
    return { supported: true, enabled: Boolean(info?.openAtLogin) };
  } catch {
    return { supported: false, enabled: false };
  }
}

function postBackendJson(pathname, payload) {
  return new Promise((resolve) => {
    const body = JSON.stringify(payload || {});
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: PORT,
        path: pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.setTimeout(3000, () => req.destroy());
    req.write(body);
    req.end();
  });
}

function destroyTray() {
  if (tray) {
    try {
      tray.destroy();
    } catch {
      // ignora
    }
    tray = null;
  }
}

function quitApplication() {
  if (isQuitting) return;
  isQuitting = true;
  destroyTray();
  stopBackendWorker();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.destroy();
  }
  app.quit();
}

async function toggleAiFromTray() {
  const nextVal = !cachedSettings.aiEnabled;
  const res = await postBackendJson('/api/settings', { aiEnabled: nextVal });
  if (res?.settings) {
    cachedSettings.aiEnabled = Boolean(res.settings.aiEnabled);
    cachedSettings.closeToTray = res.settings.closeToTray !== false;
  } else {
    cachedSettings.aiEnabled = nextVal;
  }
  rebuildTrayMenu();
}

function rebuildTrayMenu() {
  if (!tray) return;
  const aiActive = cachedSettings.aiEnabled !== false;
  tray.setToolTip(
    aiActive
      ? 'Guardião WhatsApp — Acesso da IA ativo'
      : 'Guardião WhatsApp — Acesso da IA pausado'
  );
  const menu = Menu.buildFromTemplate([
    {
      label: 'Abrir Guardião',
      click: () => showOrCreateWindow()
    },
    {
      label: aiActive ? 'Pausar acesso da IA' : 'Retomar acesso da IA',
      click: () => {
        toggleAiFromTray().catch(() => {});
      }
    },
    { type: 'separator' },
    {
      label: 'Sair e encerrar',
      click: () => quitApplication()
    }
  ]);
  tray.setContextMenu(menu);
}

async function syncTrayFromBackend() {
  const state = await fetchBackendState();
  if (state?.settings) {
    cachedSettings = {
      aiEnabled: state.settings.aiEnabled !== false,
      closeToTray: state.settings.closeToTray !== false
    };
  }
  rebuildTrayMenu();
}

function createTray() {
  if (tray) return;
  const iconPath = path.join(__dirname, '..', 'public', 'icon.png');
  const trayIcon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  tray = new Tray(trayIcon);
  tray.on('click', () => showOrCreateWindow());
  tray.on('double-click', () => showOrCreateWindow());
  rebuildTrayMenu();
}

function showOrCreateWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  createWindow();
}

function setupSystemHandlers() {
  ipcMain.handle('system:get-autostart', () => getAutoStartState());
  ipcMain.handle('system:set-autostart', (_event, enabled) => {
    if (!app.isPackaged) {
      return { supported: false, enabled: false };
    }
    try {
      app.setLoginItemSettings({
        openAtLogin: Boolean(enabled),
        path: process.execPath,
        args: AUTOSTART_ARGS
      });
      logInfo('electron-ui', 'Preferência de inicialização com o sistema atualizada', {
        openAtLogin: Boolean(enabled)
      });
      return getAutoStartState();
    } catch (err) {
      logError('electron-ui', 'Falha ao configurar inicialização automática', err);
      return getAutoStartState();
    }
  });
  ipcMain.handle('system:sync-tray', async () => {
    await syncTrayFromBackend();
    return cachedSettings;
  });
}

// ---------------------------------------------------------------------------
// ATUALIZAÇÃO AUTOMÁTICA (GitHub Releases via electron-updater)
// Baixa em segundo plano; instala ao clicar em "Reiniciar e atualizar" ou ao fechar o app.
// A sessão do WhatsApp (wa_auth) e o banco ficam em %LOCALAPPDATA% e NÃO são tocados.
// ---------------------------------------------------------------------------
const { autoUpdater } = updaterPkg;
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
let updaterState = { status: 'idle', currentVersion: app.getVersion(), version: null, percent: 0, error: null };

function setUpdaterState(patch) {
  updaterState = { ...updaterState, ...patch, currentVersion: app.getVersion() };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('updater:state', updaterState);
  }
}

function fetchBackendState() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/api/state`, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (raw += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw));
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(2000, () => req.destroy());
  });
}

// Não reinicia no meio de um envio ("digitando...") para não cortar uma mensagem pela metade
async function waitUntilNotSending(maxWaitMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const state = await fetchBackendState();
    const busy = Array.isArray(state?.outbox) && state.outbox.some((m) => m.status === 'sending_typing');
    if (!busy) return;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function installDownloadedUpdate() {
  if (updaterState.status !== 'downloaded') return { ok: false, error: 'Nenhuma atualização pronta.' };
  setUpdaterState({ status: 'installing' });
  await waitUntilNotSending();
  isQuitting = true;
  destroyTray();
  stopBackendWorker();
  // Aguarda o motor liberar os arquivos antes de o instalador substituir o programa
  await new Promise((r) => setTimeout(r, 1500));
  autoUpdater.quitAndInstall(true, true);
  return { ok: true };
}

function setupAutoUpdater() {
  ipcMain.handle('updater:get-state', () => updaterState);
  ipcMain.handle('updater:install-now', () => installDownloadedUpdate());
  ipcMain.handle('updater:check-now', async () => {
    if (!app.isPackaged) return updaterState;
    try {
      await autoUpdater.checkForUpdates();
    } catch (err) {
      setUpdaterState({ status: 'error', error: err?.message || String(err) });
    }
    return updaterState;
  });

  if (!app.isPackaged) {
    setUpdaterState({ status: 'dev' });
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = {
    info: (m) => logInfo('updater', String(m)),
    warn: (m) => logInfo('updater', `WARN ${m}`),
    error: (m) => logError('updater', String(m)),
    debug: () => {}
  };

  autoUpdater.on('checking-for-update', () => setUpdaterState({ status: 'checking', error: null }));
  autoUpdater.on('update-not-available', () => setUpdaterState({ status: 'up-to-date' }));
  autoUpdater.on('update-available', (info) =>
    setUpdaterState({ status: 'downloading', version: info?.version || null, percent: 0 })
  );
  autoUpdater.on('download-progress', (p) =>
    setUpdaterState({ status: 'downloading', percent: Math.round(p?.percent || 0) })
  );
  autoUpdater.on('update-downloaded', (info) => {
    logInfo('updater', 'Atualização baixada e pronta', { version: info?.version });
    setUpdaterState({ status: 'downloaded', version: info?.version || updaterState.version, percent: 100 });
  });
  autoUpdater.on('error', (err) => {
    logError('updater', 'Falha ao verificar/baixar atualização', err);
    setUpdaterState({ status: 'error', error: err?.message || String(err) });
  });

  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 8000);
  setInterval(check, UPDATE_CHECK_INTERVAL_MS);
}

function createWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }

  const iconPath = path.join(__dirname, '..', 'public', 'icon.png');

  mainWindow = new BrowserWindow({
    width: 980,
    height: 670,
    minWidth: 840,
    minHeight: 580,
    show: true,
    title: 'Guardião WhatsApp',
    icon: iconPath,
    autoHideMenuBar: true,
    backgroundColor: '#f6f7f9',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#ffffff',
      symbolColor: '#374151',
      height: 44
    },
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs')
    }
  });

  mainWindow.loadURL(`http://127.0.0.1:${PORT}`);
  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow?.webContents.send('updater:state', updaterState);
  });

  // Ao minimizar, esconde imediatamente e destrói a BrowserWindow fora do callback nativo WndProc
  // (destruir de forma síncrona dentro de 'minimize'/'close' causa crash 0xc000041d no Windows/Electron 35)
  const destroyWindowDeferred = (win) => {
    if (!win || win.isDestroyed()) return;
    try {
      win.hide();
    } catch {
      // ignora
    }
    setTimeout(() => {
      try {
        if (win && !win.isDestroyed()) {
          win.destroy();
        }
      } catch {
        // ignora
      }
    }, 80);
  };

  mainWindow.on('minimize', (event) => {
    event.preventDefault();
    destroyWindowDeferred(mainWindow);
  });

  // No botão [X]: se closeToTray estiver ativo (padrão), destrói a janela e mantém na bandeja; senão encerra tudo
  mainWindow.on('close', (event) => {
    if (!isQuitting && cachedSettings.closeToTray !== false) {
      event.preventDefault();
      destroyWindowDeferred(mainWindow);
      return;
    }
    if (!isQuitting) {
      event.preventDefault();
      setTimeout(() => quitApplication(), 20);
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.on('before-quit', () => {
  if (!isQuitting) {
    isQuitting = true;
    destroyTray();
    stopBackendWorker();
  }
});

// Mantém o processo vivo na bandeja quando a janela é destruída; só encerra quando isQuitting === true
app.on('window-all-closed', () => {
  if (isQuitting) {
    destroyTray();
    stopBackendWorker();
    app.quit();
  }
});
