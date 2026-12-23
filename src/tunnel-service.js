import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';
import { DATA_DIR, getSettings, updateSettings } from './db.js';
import { logError, logInfo } from './logger.js';

const BIN_DIR = path.join(DATA_DIR, 'bin');
const CLOUDFLARED_EXE = path.join(
  BIN_DIR,
  process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'
);

const CLOUDFLARED_WIN_URL =
  'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function killProcSafe(proc) {
  if (!proc) return;
  try {
    proc.kill();
  } catch {
    // ignora
  }
}

class TunnelService {
  constructor() {
    this.proc = null;
    this.status = 'stopped'; // 'stopped' | 'downloading' | 'starting' | 'running' | 'error'
    this.publicBaseUrl = '';
    this.lastError = '';
    this.mode = 'quick'; // 'quick' | 'custom'
    this.provider = ''; // 'custom' | 'cloudflare' | 'localhost.run'

    process.on('exit', () => {
      this._killProcess();
    });
  }

  _findCloudflaredBinary() {
    if (fs.existsSync(CLOUDFLARED_EXE)) {
      return CLOUDFLARED_EXE;
    }
    try {
      const cmd = process.platform === 'win32' ? 'where cloudflared' : 'which cloudflared';
      const found = execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)[0];
      if (found && fs.existsSync(found)) {
        return found;
      }
    } catch {
      // não instalado globalmente
    }
    return null;
  }

  _findSshBinary() {
    try {
      const cmd = process.platform === 'win32' ? 'where ssh' : 'which ssh';
      const found = execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)[0];
      if (found && fs.existsSync(found)) {
        return found;
      }
    } catch {
      // não encontrado
    }
    return process.platform === 'win32' ? 'ssh.exe' : 'ssh';
  }

  async _ensureCloudflaredBinary() {
    const existing = this._findCloudflaredBinary();
    if (existing) return existing;

    if (process.platform !== 'win32') {
      throw new Error(
        'Instale o utilitário "cloudflared" no sistema para abrir o túnel HTTPS automático.'
      );
    }

    fs.mkdirSync(BIN_DIR, { recursive: true });
    this.status = 'downloading';
    logInfo('tunnel', 'Baixando binário oficial cloudflared pela primeira vez...');

    const response = await fetch(CLOUDFLARED_WIN_URL, {
      redirect: 'follow',
      signal: AbortSignal.timeout(90000)
    });

    if (!response.ok) {
      throw new Error(`Falha ao baixar conector Cloudflare (HTTP ${response.status}).`);
    }

    const arrayBuf = await response.arrayBuffer();
    const tmpFile = `${CLOUDFLARED_EXE}.tmp`;
    fs.writeFileSync(tmpFile, Buffer.from(arrayBuf));
    fs.renameSync(tmpFile, CLOUDFLARED_EXE);

    logInfo('tunnel', 'cloudflared salvo com sucesso', { path: CLOUDFLARED_EXE });
    return CLOUDFLARED_EXE;
  }

  async _verifyPublicEndpoint(baseUrl, token, attempts = 4, delayMs = 2000) {
    const targetUrl = `${baseUrl.replace(/\/+$/, '')}/mcp`;
    for (let i = 1; i <= attempts; i++) {
      try {
        const res = await fetch(targetUrl, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json'
          },
          signal: AbortSignal.timeout(5000)
        });
        if (res.ok) {
          const data = await res.json().catch(() => null);
          if (data?.ok) {
            return true;
          }
        }
      } catch {
        // DNS ainda propagando ou falha de rota
      }
      if (i < attempts) {
        await sleep(delayMs);
      }
    }
    return false;
  }

  async _startCloudflareQuick(localPort, token) {
    const binPath = await this._ensureCloudflaredBinary();
    this.status = 'starting';
    logInfo('tunnel', 'Iniciando Quick Tunnel HTTPS Cloudflare (HTTP/2)...');

    const { proc, url } = await new Promise((resolve, reject) => {
      let settled = false;
      let capturedUrl = '';
      let registered = false;
      let urlOnlyFallbackTimer = null;

      const finishOk = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (urlOnlyFallbackTimer) clearTimeout(urlOnlyFallbackTimer);
        resolve({ proc, url: capturedUrl });
      };

      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (urlOnlyFallbackTimer) clearTimeout(urlOnlyFallbackTimer);
        killProcSafe(proc);
        reject(err);
      };

      const timeout = setTimeout(() => {
        finishErr(new Error('Tempo esgotado aguardando URL HTTPS da Cloudflare.'));
      }, 18000);

      const proc = spawn(
        binPath,
        ['tunnel', '--url', `http://127.0.0.1:${localPort}`, '--protocol', 'http2', '--no-autoupdate'],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        }
      );

      const onChunk = (chunk) => {
        const text = chunk.toString('utf8');
        if (!capturedUrl) {
          const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
          if (match) {
            capturedUrl = match[0];
            urlOnlyFallbackTimer = setTimeout(() => {
              if (!settled && capturedUrl) finishOk();
            }, 6000);
          }
        }
        if (text.includes('Registered tunnel connection')) {
          registered = true;
        }
        if (capturedUrl && registered) {
          finishOk();
        }
      };

      proc.stdout?.on('data', onChunk);
      proc.stderr?.on('data', onChunk);
      proc.on('error', (err) => finishErr(err));
      proc.on('exit', (code) => {
        if (!settled) {
          finishErr(new Error(`Processo cloudflared encerrou prematuramente (código ${code}).`));
        }
      });
    });

    logInfo('tunnel', 'Validando DNS e rota pública do Quick Tunnel Cloudflare...', { url });
    const reachable = await this._verifyPublicEndpoint(url, token, 4, 2000);
    if (!reachable) {
      killProcSafe(proc);
      throw new Error(
        `O domínio temporário da Cloudflare (${url}) não respondeu no DNS público.`
      );
    }

    return { proc, url, provider: 'cloudflare' };
  }

  async _startLocalhostRun(localPort, token) {
    const sshBin = this._findSshBinary();
    const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
    this.status = 'starting';
    logInfo('tunnel', 'Iniciando túnel HTTPS gratuito via localhost.run (SSH)...');

    const { proc, url } = await new Promise((resolve, reject) => {
      let settled = false;

      const finishOk = (foundUrl) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve({ proc, url: foundUrl });
      };

      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        killProcSafe(proc);
        reject(err);
      };

      const timeout = setTimeout(() => {
        finishErr(new Error('Tempo esgotado aguardando URL HTTPS do localhost.run.'));
      }, 18000);

      const proc = spawn(
        sshBin,
        [
          '-T',
          '-o',
          'StrictHostKeyChecking=no',
          '-o',
          `UserKnownHostsFile=${nullDev}`,
          '-o',
          'BatchMode=yes',
          '-o',
          'ServerAliveInterval=30',
          '-o',
          'ServerAliveCountMax=3',
          '-o',
          'ConnectTimeout=10',
          '-R',
          `80:127.0.0.1:${localPort}`,
          'nokey@localhost.run'
        ],
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        }
      );

      const onChunk = (chunk) => {
        const text = chunk.toString('utf8');
        const match = text.match(/https:\/\/[a-z0-9.-]+\.lhr\.life/i);
        if (match) {
          finishOk(match[0]);
        }
      };

      proc.stdout?.on('data', onChunk);
      proc.stderr?.on('data', onChunk);
      proc.on('error', (err) => finishErr(err));
      proc.on('exit', (code) => {
        if (!settled) {
          finishErr(new Error(`Túnel localhost.run encerrou prematuramente (código ${code}).`));
        }
      });
    });

    logInfo('tunnel', 'Validando rota pública do túnel localhost.run...', { url });
    const reachable = await this._verifyPublicEndpoint(url, token, 4, 1500);
    if (!reachable) {
      killProcSafe(proc);
      throw new Error(`O túnel localhost.run (${url}) não respondeu na verificação HTTPS.`);
    }

    return { proc, url, provider: 'localhost.run' };
  }

  getStatus(localPort = 3847) {
    const settings = getSettings();
    const token = settings.mcpHttpToken;
    const baseClean = this.publicBaseUrl ? this.publicBaseUrl.replace(/\/+$/, '') : '';
    const localMcpUrl = `http://127.0.0.1:${localPort}/mcp?token=${token}`;
    const publicMcpCleanUrl = baseClean ? `${baseClean}/mcp` : '';
    const publicMcpUrl = baseClean ? `${baseClean}/mcp?token=${token}` : '';

    return {
      status: this.status,
      enabled: Boolean(settings.webTunnelEnabled),
      mode: this.mode,
      provider: this.provider,
      publicBaseUrl: this.publicBaseUrl,
      publicMcpCleanUrl,
      publicMcpUrl,
      authHeaderKey: 'Authorization',
      authHeaderValue: `Bearer ${token}`,
      localMcpUrl,
      token,
      customTunnelUrl: settings.customTunnelUrl || '',
      hasCustomToken: Boolean(settings.customTunnelToken),
      lastError: this.lastError
    };
  }

  async start(localPort = 3847) {
    if (this.status === 'running' || this.status === 'starting' || this.status === 'downloading') {
      return this.getStatus(localPort);
    }

    this._killProcess();
    this.lastError = '';
    const settings = getSettings();
    const token = settings.mcpHttpToken;
    const customToken = String(settings.customTunnelToken || '').trim();
    const customUrl = String(settings.customTunnelUrl || '').trim().replace(/\/+$/, '');

    try {
      if (customToken && customUrl) {
        const binPath = await this._ensureCloudflaredBinary();
        this.status = 'starting';
        this.mode = 'custom';
        this.provider = 'custom';
        logInfo('tunnel', 'Iniciando túnel fixo Cloudflare...');
        this.proc = spawn(binPath, ['tunnel', '--no-autoupdate', 'run', '--token', customToken], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });
        this.publicBaseUrl = customUrl.startsWith('http') ? customUrl : `https://${customUrl}`;
        this.status = 'running';
        updateSettings({ webTunnelEnabled: true });
        this._attachExitHandlers();
        return this.getStatus(localPort);
      }

      this.mode = 'quick';
      let result = null;
      let cfErr = null;

      try {
        result = await this._startCloudflareQuick(localPort, token);
      } catch (err) {
        cfErr = err;
        logInfo('tunnel', 'Cloudflare Quick Tunnel indisponível; tentando fallback localhost.run', {
          reason: err?.message || String(err)
        });
      }

      if (!result) {
        try {
          result = await this._startLocalhostRun(localPort, token);
        } catch (lhrErr) {
          throw new Error(
            `Cloudflare (${cfErr?.message || 'falhou'}) e fallback localhost.run (${lhrErr?.message || 'falhou'}).`
          );
        }
      }

      this.proc = result.proc;
      this.publicBaseUrl = result.url;
      this.provider = result.provider;
      this.status = 'running';
      logInfo('tunnel', 'Túnel HTTPS público verificado e ativo', {
        provider: this.provider,
        url: this.publicBaseUrl
      });

      this._attachExitHandlers();
      updateSettings({ webTunnelEnabled: true });
      return this.getStatus(localPort);
    } catch (err) {
      this._killProcess();
      this.status = 'error';
      this.provider = '';
      this.lastError = err?.message || 'Erro ao iniciar túnel HTTPS.';
      logError('tunnel', 'Falha ao iniciar túnel HTTPS', err);
      return this.getStatus(localPort);
    }
  }

  _attachExitHandlers() {
    const proc = this.proc;
    if (!proc) return;
    proc.on('exit', () => {
      if (this.proc === proc) {
        this.proc = null;
        this.status = 'stopped';
        this.publicBaseUrl = '';
        this.provider = '';
      }
    });
  }

  stop(persistSetting = true, localPort = 3847) {
    this._killProcess();
    this.status = 'stopped';
    this.publicBaseUrl = '';
    this.provider = '';
    this.lastError = '';
    if (persistSetting) {
      updateSettings({ webTunnelEnabled: false });
    }
    logInfo('tunnel', 'Túnel HTTPS encerrado');
    return this.getStatus(localPort);
  }

  _killProcess() {
    if (this.proc) {
      killProcSafe(this.proc);
      this.proc = null;
    }
  }
}

export const tunnelService = new TunnelService();
