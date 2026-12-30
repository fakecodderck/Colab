import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AcceleratorType,
  BridgeInfo,
  CellExecutionState,
  ColabStatePayload,
  GitHubDiscoveredFile,
  LogEntry,
  LogLevel,
  McpActivityEntry,
  McpScope,
  McpStatusPayload,
  McpTokenSummary,
  McpToolDefinition,
  NotebookRunState,
  RunHistoryEntry,
  RuntimeSession,
  RuntimeSpecs,
  TelemetryPoint,
} from './src/types.ts';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '');
}

let cachedColabRoot: string | null = null;

function getColabPaths() {
  if (!cachedColabRoot) {
    const root = path.join(os.tmpdir(), 'colabcontrol-runtime');
    fs.mkdirSync(root, { recursive: true, mode: 0o755 });
    cachedColabRoot = root;
  }
  const venvDir = path.join(cachedColabRoot, '.colab-venv');
  const toolsDir = path.join(cachedColabRoot, '.colab-tools');
  return {
    root: cachedColabRoot,
    venvDir,
    venvBin: path.join(venvDir, 'bin', 'colab'),
    venvPython: path.join(venvDir, 'bin', 'python'),
    toolsDir,
    uvBin: path.join(toolsDir, 'uv'),
    pythonInstallDir: path.join(toolsDir, 'python'),
    uvCacheDir: path.join(os.tmpdir(), 'colabcontrol-uv-cache'),
  };
}

function resolveColabBin(): string {
  const { venvBin } = getColabPaths();
  return fs.existsSync(venvBin) ? venvBin : 'colab';
}

function resolveColabPython(): string {
  const { venvPython } = getColabPaths();
  return fs.existsSync(venvPython) ? venvPython : 'python3';
}

// In-memory authorized_user credentials JSON for google-colab-cli (--auth=adc)
let cliCredentialsJson: string | null = null;
const pendingCliAuthFlows = new Map<string, { codeVerifier: string | null; createdAt: number }>();

function createEphemeralCredsFile(): string | null {
  if (!cliCredentialsJson) return null;
  const tmpPath = path.join(os.tmpdir(), `colabcontrol-adc-${crypto.randomBytes(12).toString('hex')}.json`);
  fs.writeFileSync(tmpPath, cliCredentialsJson, { mode: 0o600 });
  return tmpPath;
}

function removeFileSafe(filePath: string | null): void {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup errors
  }
}

async function execColabCli(
  args: string[],
  timeoutMs = 20000
): Promise<{ stdout: string; stderr: string }> {
  const bin = resolveColabBin();
  const tmpCreds = createEphemeralCredsFile();
  const fullArgs = tmpCreds ? ['--auth=adc', ...args] : args;
  const env: NodeJS.ProcessEnv = tmpCreds
    ? { ...process.env, GOOGLE_APPLICATION_CREDENTIALS: tmpCreds }
    : process.env;
  try {
    return await execFileAsync(bin, fullArgs, { timeout: timeoutMs, env });
  } finally {
    removeFileSafe(tmpCreds);
  }
}

function spawnColabCli(args: string[]): {
  child: ChildProcessWithoutNullStreams;
  cleanup: () => void;
} {
  const bin = resolveColabBin();
  const tmpCreds = createEphemeralCredsFile();
  const fullArgs = tmpCreds ? ['--auth=adc', ...args] : args;
  const env: NodeJS.ProcessEnv = tmpCreds
    ? { ...process.env, GOOGLE_APPLICATION_CREDENTIALS: tmpCreds }
    : process.env;
  const child = spawn(bin, fullArgs, { shell: false, env, stdio: 'pipe' });
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    removeFileSafe(tmpCreds);
  };
  child.once('close', cleanup);
  child.once('error', cleanup);
  return { child, cleanup };
}

const ACCELERATOR_SPECS: Record<AcceleratorType, RuntimeSpecs> = {
  CPU: {
    label: 'Standard CPU',
    vcpu: 2,
    ramGb: 12.7,
    vramGb: 0,
    diskGb: 107.7,
    acceleratorName: 'Intel Xeon 2 vCPU',
    cliFlag: '',
  },
  T4: {
    label: 'NVIDIA T4',
    vcpu: 2,
    ramGb: 12.7,
    vramGb: 15.0,
    diskGb: 78.2,
    acceleratorName: 'NVIDIA Tesla T4',
    cliFlag: '--gpu T4',
  },
  L4: {
    label: 'NVIDIA L4',
    vcpu: 12,
    ramGb: 53.0,
    vramGb: 22.5,
    diskGb: 112.6,
    acceleratorName: 'NVIDIA L4',
    cliFlag: '--gpu L4',
  },
  A100: {
    label: 'NVIDIA A100',
    vcpu: 12,
    ramGb: 83.5,
    vramGb: 40.0,
    diskGb: 235.7,
    acceleratorName: 'NVIDIA A100-SXM4',
    cliFlag: '--gpu A100',
  },
  H100: {
    label: 'NVIDIA H100',
    vcpu: 26,
    ramGb: 167.0,
    vramGb: 80.0,
    diskGb: 235.7,
    acceleratorName: 'NVIDIA H100-80GB',
    cliFlag: '--gpu H100',
  },
  TPU_V5E1: {
    label: 'TPU v5e-1',
    vcpu: 24,
    ramGb: 47.0,
    vramGb: 16.0,
    diskGb: 225.3,
    acceleratorName: 'Google TPU v5e-1',
    cliFlag: '--tpu V5E1',
  },
  TPU_V6E1: {
    label: 'TPU v6e-1',
    vcpu: 44,
    ramGb: 173.0,
    vramGb: 32.0,
    diskGb: 225.3,
    acceleratorName: 'Google TPU v6e-1',
    cliFlag: '--tpu V6E1',
  },
};

const VALID_ACCELERATORS = new Set<string>(Object.keys(ACCELERATOR_SPECS));
const SESSION_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/;
const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_ENV_VARS = 100;
const MAX_ENV_VAL_LENGTH = 16384;
const ALLOWED_GITHUB_HOSTS = new Set([
  'github.com',
  'www.github.com',
  'raw.githubusercontent.com',
]);
const MAX_NOTEBOOK_BYTES = 10 * 1024 * 1024; // 10 MB cap
const MAX_HISTORY_POINTS = 60;
const MAX_LOGS = 400;

// Real Python telemetry snippet executed on live Colab runtimes via `colab exec`
const TELEMETRY_PROBE_PY = `
import json, os, shutil, subprocess
def read_cpu():
    try:
        import psutil
        return round(psutil.cpu_percent(interval=0.2), 1)
    except Exception:
        load = os.getloadavg()[0]
        cores = os.cpu_count() or 1
        return round(min(100.0, (load / cores) * 100.0), 1)
def read_ram():
    try:
        import psutil
        vm = psutil.virtual_memory()
        return round((vm.total - vm.available) / (1024**3), 2), round(vm.total / (1024**3), 2)
    except Exception:
        info = {}
        with open('/proc/meminfo') as f:
            for line in f:
                k, v = line.split(':', 1)
                info[k.strip()] = int(v.strip().split()[0])
        total = info.get('MemTotal', 0) / (1024**2)
        avail = info.get('MemAvailable', info.get('MemFree', 0)) / (1024**2)
        return round(total - avail, 2), round(total, 2)
def read_gpu():
    try:
        out = subprocess.check_output(
            ['nvidia-smi', '--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'],
            stderr=subprocess.DEVNULL, text=True, timeout=3
        ).strip().splitlines()[0]
        parts = [float(x.strip()) for x in out.split(',')]
        return round(parts[0], 1), round(parts[1] / 1024.0, 2), round(parts[2] / 1024.0, 2)
    except Exception:
        return 0.0, 0.0, 0.0
ram_u, ram_t = read_ram()
gpu_p, vram_u, vram_t = read_gpu()
disk = shutil.disk_usage('/content' if os.path.exists('/content') else '/')
print(json.dumps({
    "cpuPercent": read_cpu(),
    "ramUsedGb": ram_u,
    "ramTotalGb": ram_t,
    "gpuPercent": gpu_p,
    "vramUsedGb": vram_u,
    "vramTotalGb": vram_t,
    "diskUsedGb": round(disk.used / (1024**3), 2),
    "diskTotalGb": round(disk.total / (1024**3), 2)
}))
`.trim();

interface ActiveExecutionHandle {
  abort: () => void;
}

const bridgeInfo: BridgeInfo = {
  mode: 'cli_missing',
  cliInstalled: false,
  cliVersion: null,
  authAccount: null,
  lastCommand: null,
  checkedAt: new Date().toISOString(),
};

const MAX_RUN_HISTORY = 100;
const runtimes = new Map<string, RuntimeSession>();
const syncedRuntimeEnvs = new Map<string, Record<string, string>>();
const syncedRuntimeConfigs = new Map<string, { inheritGlobalEnv: boolean }>();
const telemetryHistory = new Map<string, TelemetryPoint[]>();
const runs = new Map<string, NotebookRunState>();
const runHistory: RunHistoryEntry[] = [];
const activeExecutions = new Map<string, ActiveExecutionHandle>();
const logs: LogEntry[] = [];
const sseClients = new Set<Response>();
let pollingTelemetry = false;

function recordRunHistory(entry: RunHistoryEntry): void {
  const existingIdx = runHistory.findIndex((r) => r.runId === entry.runId);
  if (existingIdx >= 0) {
    runHistory[existingIdx] = { ...entry };
  } else {
    runHistory.unshift({ ...entry });
    if (runHistory.length > MAX_RUN_HISTORY) {
      runHistory.length = MAX_RUN_HISTORY;
    }
  }
  broadcastEvent('run_history', { ...entry });
}

function finalizeRunningHistoryForNotebook(
  notebookId: string,
  status: RunHistoryEntry['status'],
  exitCode: number | null = null,
  errorMessage: string | null = null
): void {
  const entry = runHistory.find((r) => r.notebookId === notebookId && r.status === 'running');
  if (!entry) return;
  entry.status = status;
  entry.endedAt = new Date().toISOString();
  entry.exitCode = exitCode;
  entry.errorMessage = errorMessage;
  broadcastEvent('run_history', { ...entry });
}

function appendLog(
  level: LogLevel,
  message: string,
  meta?: {
    runtimeId?: string | null;
    runtimeName?: string | null;
    notebookId?: string | null;
    notebookName?: string | null;
    cellIndex?: number | null;
  }
): LogEntry {
  const entry: LogEntry = {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    level,
    runtimeId: meta?.runtimeId ?? null,
    runtimeName: meta?.runtimeName ?? null,
    notebookId: meta?.notebookId ?? null,
    notebookName: meta?.notebookName ?? null,
    cellIndex: meta?.cellIndex ?? null,
    message,
  };
  logs.push(entry);
  if (logs.length > MAX_LOGS) {
    logs.splice(0, logs.length - MAX_LOGS);
  }
  broadcastEvent('log', entry);
  return entry;
}

function broadcastEvent(event: string, payload: unknown): void {
  const serialized = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(serialized);
    } catch {
      sseClients.delete(res);
    }
  }
}

function getFullState(): ColabStatePayload {
  const historyObj: Record<string, TelemetryPoint[]> = {};
  for (const [id, pts] of telemetryHistory.entries()) {
    historyObj[id] = pts;
  }
  const runsObj: Record<string, NotebookRunState> = {};
  for (const [id, run] of runs.entries()) {
    runsObj[id] = run;
  }
  return {
    bridge: { ...bridgeInfo },
    runtimes: Array.from(runtimes.values()),
    runs: runsObj,
    runHistory: runHistory.map((r) => ({ ...r })),
    telemetryHistory: historyObj,
    logs: [...logs],
  };
}

function buildCliFlags(accelerator: AcceleratorType): string[] {
  if (accelerator === 'CPU') return [];
  if (accelerator === 'TPU_V5E1') return ['--tpu', 'V5E1'];
  if (accelerator === 'TPU_V6E1') return ['--tpu', 'V6E1'];
  return ['--gpu', accelerator];
}

function buildCliCommandPreview(
  subcommand: string,
  sessionName: string,
  accelerator?: AcceleratorType
): string {
  if (subcommand === 'new' && accelerator) {
    const flags = buildCliFlags(accelerator).join(' ');
    return flags ? `colab new -s ${sessionName} ${flags}` : `colab new -s ${sessionName}`;
  }
  if (subcommand === 'stop') {
    return `colab stop -s ${sessionName}`;
  }
  if (subcommand === 'exec') {
    return `colab exec -s ${sessionName}`;
  }
  return `colab ${subcommand}`;
}

function detectAcceleratorFromLine(line: string): AcceleratorType {
  if (/H100/i.test(line)) return 'H100';
  if (/A100/i.test(line)) return 'A100';
  if (/\bL4\b/i.test(line)) return 'L4';
  if (/\bT4\b/i.test(line)) return 'T4';
  if (/v6e/i.test(line)) return 'TPU_V6E1';
  if (/v5e/i.test(line)) return 'TPU_V5E1';
  return 'CPU';
}

function extractCliError(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const stderr = typeof e.stderr === 'string' ? e.stderr.trim() : '';
    const stdout = typeof e.stdout === 'string' ? e.stdout.trim() : '';
    const raw = stderr || stdout || (typeof e.message === 'string' ? e.message : '');
    if (raw) {
      const cleanedLines = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('Command failed:'));
      if (cleanedLines.length > 0) {
        return cleanedLines.slice(-3).join(' ').slice(0, 400);
      }
      return raw.slice(0, 400);
    }
  }
  return fallback;
}

async function provisionColabRuntime(
  rawName: string,
  acc: AcceleratorType
): Promise<RuntimeSession> {
  const specs = ACCELERATOR_SPECS[acc];
  const cmdPreview = buildCliCommandPreview('new', rawName, acc);
  bridgeInfo.lastCommand = cmdPreview;

  const id = `cli-${rawName}`;
  const session: RuntimeSession = {
    id,
    name: rawName,
    accelerator: acc,
    mode: 'cli',
    status: 'provisioning',
    startedAt: new Date().toISOString(),
    activeNotebookId: null,
    activeNotebookName: null,
    specs,
    latestTelemetry: null,
  };

  runtimes.set(id, session);
  telemetryHistory.set(id, []);
  broadcastEvent('runtime', session);
  broadcastEvent('bridge', { ...bridgeInfo });
  appendLog('cli', `$ ${cmdPreview}`, { runtimeId: id, runtimeName: rawName });

  const args = ['new', '-s', rawName, ...buildCliFlags(acc)];
  try {
    const { stdout, stderr } = await execColabCli(args, 90000);
    if (stdout.trim()) {
      appendLog('stdout', stdout.trim(), { runtimeId: id, runtimeName: rawName });
    }
    if (stderr.trim()) {
      appendLog('warning', stderr.trim(), { runtimeId: id, runtimeName: rawName });
    }
    session.status = 'ready';
    broadcastEvent('runtime', session);
    appendLog('info', `Runtime "${rawName}" (${specs.label}) is ready.`, {
      runtimeId: id,
      runtimeName: rawName,
    });
    pollRealTelemetryForSession(session).catch(() => {});
    return session;
  } catch (err) {
    runtimes.delete(id);
    telemetryHistory.delete(id);
    session.status = 'stopped';
    broadcastEvent('runtime', session);
    const msg = extractCliError(err, 'Failed to provision runtime via colab CLI.');
    appendLog('error', msg, { runtimeId: id, runtimeName: rawName });
    throw new Error(msg);
  }
}

async function syncRealColabSessions(): Promise<RuntimeSession[]> {
  if (bridgeInfo.mode !== 'cli') {
    return Array.from(runtimes.values());
  }

  bridgeInfo.lastCommand = 'colab sessions';
  broadcastEvent('bridge', { ...bridgeInfo });

  try {
    const { stdout } = await execColabCli(['sessions'], 15000);
    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const discoveredNames = new Set<string>();
    for (const line of lines) {
      // Real `colab sessions` lines have the exact format:
      // "[name] endpoint | Hardware: X | Shape: Y | Variant: Z"
      // Status lines like "[colab] No active sessions found on server." do not include "| Hardware:"
      const sessionMatch = line.match(/^\[([^\]]+)\]\s+(\S+)\s+\|\s+Hardware:\s+/i);
      if (!sessionMatch) continue;
      const name = sessionMatch[1].trim();
      if (!name || name === '?' || !SESSION_NAME_REGEX.test(name)) continue;

      discoveredNames.add(name);
      const existing = Array.from(runtimes.values()).find((r) => r.name === name);
      if (!existing) {
        const acc = detectAcceleratorFromLine(line);
        const id = `cli-${name}`;
        const session: RuntimeSession = {
          id,
          name,
          accelerator: acc,
          mode: 'cli',
          status: 'ready',
          startedAt: new Date().toISOString(),
          activeNotebookId: null,
          activeNotebookName: null,
          specs: ACCELERATOR_SPECS[acc],
          latestTelemetry: null,
        };
        runtimes.set(id, session);
        telemetryHistory.set(id, []);
        broadcastEvent('runtime', session);
      } else if (existing.status === 'stopped') {
        existing.status = 'ready';
        broadcastEvent('runtime', existing);
      }
    }

    // Remove sessions no longer present in `colab sessions`
    for (const rt of Array.from(runtimes.values())) {
      if (rt.status !== 'provisioning' && !discoveredNames.has(rt.name)) {
        runtimes.delete(rt.id);
        telemetryHistory.delete(rt.id);
        broadcastEvent('runtime_deleted', { id: rt.id });
      }
    }
  } catch (err) {
    const msg = extractCliError(err, 'Failed to list sessions via colab CLI.');
    appendLog('warning', msg);
  }

  return Array.from(runtimes.values());
}

let cliInstallPromise: Promise<boolean> | null = null;

function getUvReleaseTriple(): string | null {
  if (process.platform === 'linux') {
    if (process.arch === 'x64') return 'x86_64-unknown-linux-gnu';
    if (process.arch === 'arm64') return 'aarch64-unknown-linux-gnu';
  } else if (process.platform === 'darwin') {
    if (process.arch === 'arm64') return 'aarch64-apple-darwin';
    if (process.arch === 'x64') return 'x86_64-apple-darwin';
  }
  return null;
}

async function ensureUvBinary(): Promise<string> {
  const { toolsDir, uvBin } = getColabPaths();
  const candidates = [
    uvBin,
    path.join(os.homedir(), '.local', 'bin', 'uv'),
    'uv',
  ];
  for (const candidate of candidates) {
    if (candidate !== 'uv' && !fs.existsSync(candidate)) continue;
    try {
      await execFileAsync(candidate, ['--version'], { timeout: 4000 });
      return candidate;
    } catch {
      // try next candidate
    }
  }

  const triple = getUvReleaseTriple();
  if (!triple) {
    throw new Error(`Unsupported platform/arch for uv auto-install (${process.platform}/${process.arch}).`);
  }

  fs.mkdirSync(toolsDir, { recursive: true, mode: 0o755 });
  const downloadUrl = `https://github.com/astral-sh/uv/releases/latest/download/uv-${triple}.tar.gz`;
  const archivePath = path.join(os.tmpdir(), `uv-${crypto.randomBytes(8).toString('hex')}.tar.gz`);

  try {
    const res = await fetch(downloadUrl, {
      signal: AbortSignal.timeout(45000),
      headers: { 'User-Agent': 'ColabControl-Server' },
    });
    if (!res.ok) {
      throw new Error(`Failed to download uv (HTTP ${res.status}).`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > 80 * 1024 * 1024) {
      throw new Error('Unexpected uv archive size.');
    }
    fs.writeFileSync(archivePath, buf, { mode: 0o600 });
    await execFileAsync('tar', ['-xzf', archivePath, '-C', toolsDir, '--strip-components=1'], {
      timeout: 30000,
    });
    fs.chmodSync(uvBin, 0o755);
    await execFileAsync(uvBin, ['--version'], { timeout: 4000 });
    return uvBin;
  } finally {
    removeFileSafe(archivePath);
  }
}

async function installOrRepairColabCli(): Promise<boolean> {
  if (cliInstallPromise) return cliInstallPromise;

  cliInstallPromise = (async () => {
    bridgeInfo.mode = 'cli_installing';
    bridgeInfo.cliInstalled = false;
    bridgeInfo.checkedAt = new Date().toISOString();
    broadcastEvent('bridge', { ...bridgeInfo });
    appendLog('info', 'Auto-installing google-colab-cli (Python 3.12)...');

    try {
      const { root, venvDir, venvPython, pythonInstallDir, uvCacheDir } = getColabPaths();
      fs.mkdirSync(pythonInstallDir, { recursive: true, mode: 0o755 });
      fs.mkdirSync(uvCacheDir, { recursive: true, mode: 0o755 });

      const uvBin = await ensureUvBinary();
      const uvEnv: NodeJS.ProcessEnv = {
        ...process.env,
        UV_PYTHON_INSTALL_DIR: pythonInstallDir,
        UV_CACHE_DIR: uvCacheDir,
        UV_CONCURRENT_DOWNLOADS: '2',
        UV_CONCURRENT_INSTALLS: '1',
      };

      await execFileAsync(uvBin, ['python', 'install', '3.12'], {
        cwd: root,
        env: uvEnv,
        timeout: 120000,
      });
      await execFileAsync(uvBin, ['venv', '--clear', '--python', '3.12', venvDir], {
        cwd: root,
        env: uvEnv,
        timeout: 45000,
      });
      await execFileAsync(
        uvBin,
        ['pip', 'install', '--python', venvPython, 'google-colab-cli'],
        {
          cwd: root,
          env: uvEnv,
          timeout: 120000,
        }
      );
      return true;
    } catch (err) {
      const msg = extractCliError(err, 'Failed to auto-install google-colab-cli.');
      appendLog('error', `Auto-install failed: ${msg}`);
      return false;
    } finally {
      cliInstallPromise = null;
    }
  })();

  return cliInstallPromise;
}

async function probeColabCli(autoInstall = true): Promise<BridgeInfo> {
  bridgeInfo.checkedAt = new Date().toISOString();
  let bin = resolveColabBin();
  const readVersion = async () =>
    execFileAsync(bin, ['version'], {
      timeout: 5000,
    });

  try {
    let verOut: string;
    try {
      ({ stdout: verOut } = await readVersion());
    } catch {
      if (!autoInstall) {
        bridgeInfo.cliInstalled = false;
        bridgeInfo.cliVersion = null;
        bridgeInfo.authAccount = null;
        bridgeInfo.mode = cliInstallPromise ? 'cli_installing' : 'cli_missing';
        return { ...bridgeInfo };
      }
      const installed = await installOrRepairColabCli();
      if (!installed) throw new Error('colab cli unavailable');
      bin = resolveColabBin();
      ({ stdout: verOut } = await readVersion());
    }

    const cleanedVersion = verOut.trim().replace(/^Version:\s*/i, '') || 'installed';
    bridgeInfo.cliInstalled = true;
    bridgeInfo.cliVersion = cleanedVersion;

    if (cliCredentialsJson) {
      bridgeInfo.mode = 'cli';
      await syncRealColabSessions();
      return { ...bridgeInfo };
    }

    // Check if host already has valid ADC credentials configured
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      try {
        await execFileAsync(bin, ['--auth=adc', 'sessions'], { timeout: 8000 });
        bridgeInfo.mode = 'cli';
        bridgeInfo.authAccount = bridgeInfo.authAccount || 'ADC Authenticated';
        await syncRealColabSessions();
        return { ...bridgeInfo };
      } catch {
        // fall through to unauthenticated
      }
    }

    bridgeInfo.mode = 'cli_unauthenticated';
    bridgeInfo.authAccount = null;
  } catch {
    bridgeInfo.cliInstalled = false;
    bridgeInfo.cliVersion = null;
    bridgeInfo.authAccount = null;
    bridgeInfo.mode = 'cli_missing';
  }
  return { ...bridgeInfo };
}

async function pollRealTelemetryForSession(session: RuntimeSession): Promise<void> {
  if (bridgeInfo.mode !== 'cli' || session.status === 'stopped' || session.status === 'provisioning') {
    return;
  }
  return new Promise((resolve) => {
    const { child } = spawnColabCli(['exec', '-s', session.name, '--timeout', '10']);
    let out = '';
    const killTimer = setTimeout(() => {
      child.kill('SIGTERM');
    }, 8000);

    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });

    child.on('close', (code) => {
      clearTimeout(killTimer);
      if (code === 0 && out.trim()) {
        const lines = out.trim().split(/\r?\n/);
        const lastLine = lines[lines.length - 1];
        try {
          const parsed = JSON.parse(lastLine) as Partial<TelemetryPoint>;
          if (typeof parsed.cpuPercent === 'number' && typeof parsed.ramUsedGb === 'number') {
            const point: TelemetryPoint = {
              timestamp: new Date().toISOString(),
              cpuPercent: parsed.cpuPercent,
              ramUsedGb: parsed.ramUsedGb,
              ramTotalGb: parsed.ramTotalGb ?? session.specs.ramGb,
              gpuPercent: parsed.gpuPercent ?? 0,
              vramUsedGb: parsed.vramUsedGb ?? 0,
              vramTotalGb: parsed.vramTotalGb ?? session.specs.vramGb,
              diskUsedGb: parsed.diskUsedGb ?? 0,
              diskTotalGb: parsed.diskTotalGb ?? session.specs.diskGb,
            };
            session.latestTelemetry = point;
            const hist = telemetryHistory.get(session.id) ?? [];
            hist.push(point);
            if (hist.length > MAX_HISTORY_POINTS) {
              hist.splice(0, hist.length - MAX_HISTORY_POINTS);
            }
            telemetryHistory.set(session.id, hist);
            broadcastEvent('telemetry', { runtimeId: session.id, point });
          }
        } catch {
          // ignore non-JSON probe output
        }
      }
      resolve();
    });

    child.on('error', () => {
      clearTimeout(killTimer);
      resolve();
    });

    child.stdin.write(TELEMETRY_PROBE_PY);
    child.stdin.end();
  });
}

// Real telemetry polling loop — runs ONLY when live google-colab-cli runtimes exist
setInterval(async () => {
  if (bridgeInfo.mode !== 'cli' || pollingTelemetry) return;
  const activeSessions = Array.from(runtimes.values()).filter(
    (r) => r.status === 'ready' || r.status === 'busy'
  );
  if (activeSessions.length === 0) return;

  pollingTelemetry = true;
  try {
    for (const session of activeSessions) {
      await pollRealTelemetryForSession(session);
    }
  } finally {
    pollingTelemetry = false;
  }
}, 5000);

function validateEnvMap(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Environment variables must be a key-value object.');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_ENV_VARS) {
    throw new Error(`Maximum of ${MAX_ENV_VARS} environment variables allowed per notebook.`);
  }
  const validated: Record<string, string> = {};
  for (const [key, val] of entries) {
    if (!ENV_KEY_REGEX.test(key)) {
      throw new Error(`Invalid environment variable name: "${key}".`);
    }
    if (typeof val !== 'string') {
      throw new Error(`Environment variable "${key}" must have a string value.`);
    }
    if (val.length > MAX_ENV_VAL_LENGTH) {
      throw new Error(`Environment variable "${key}" exceeds maximum length.`);
    }
    validated[key] = val;
  }
  return validated;
}

const PACKAGE_SPEC_REGEX = /^[A-Za-z0-9][A-Za-z0-9._\-\[\],<>=!~]{0,99}$/;

function validatePackageList(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error('Packages must be an array of package names.');
  }
  if (raw.length > 25) {
    throw new Error('Maximum of 25 packages allowed per notebook run.');
  }
  const validated: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const pkg = item.trim();
    if (!pkg) continue;
    if (!PACKAGE_SPEC_REGEX.test(pkg) || pkg.startsWith('-')) {
      throw new Error(`Invalid package specifier: "${pkg}".`);
    }
    if (!seen.has(pkg)) {
      seen.add(pkg);
      validated.push(pkg);
    }
  }
  return validated;
}

function validateAndParseGitHubUrl(rawUrl: string):
  | {
      kind: 'raw_file';
      rawUrl: string;
      blobUrl: string;
      fileName: string;
      repoLabel: string;
    }
  | {
      kind: 'repo';
      owner: string;
      repo: string;
      branch: string | null;
      subpath: string;
      repoLabel: string;
    } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Enter a valid HTTPS GitHub URL.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS GitHub URLs are supported.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credentials in URL are not allowed.');
  }
  if (!ALLOWED_GITHUB_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('URL must point to github.com or raw.githubusercontent.com.');
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);
  const GH_IDENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;

  const assertOwnerRepo = (o: string, r: string) => {
    if (!GH_IDENT.test(o) || !GH_IDENT.test(r) || o === '..' || r === '..') {
      throw new Error('Invalid GitHub repository owner or name.');
    }
  };

  if (host === 'raw.githubusercontent.com') {
    if (segments.length < 4) {
      throw new Error('Raw GitHub URL must point to a .ipynb file.');
    }
    const [owner, repo, branch, ...rest] = segments;
    assertOwnerRepo(owner, repo);
    const filePath = rest.join('/');
    if (!filePath.toLowerCase().endsWith('.ipynb')) {
      throw new Error('Only .ipynb notebook files can be imported.');
    }
    const fileName = rest[rest.length - 1];
    return {
      kind: 'raw_file',
      rawUrl: `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(branch)}/${rest.map(encodeURIComponent).join('/')}`,
      blobUrl: `https://github.com/${owner}/${repo}/blob/${branch}/${filePath}`,
      fileName: decodeURIComponent(fileName),
      repoLabel: `${owner}/${repo}`,
    };
  }

  if (segments.length < 2) {
    throw new Error('GitHub URL must include owner and repository name.');
  }
  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/, '');
  assertOwnerRepo(owner, repo);

  if (segments.length >= 5 && segments[2] === 'blob') {
    const branch = segments[3];
    const rest = segments.slice(4);
    const filePath = rest.join('/');
    if (!filePath.toLowerCase().endsWith('.ipynb')) {
      throw new Error('Target GitHub file must have a .ipynb extension.');
    }
    return {
      kind: 'raw_file',
      rawUrl: `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(branch)}/${rest.map(encodeURIComponent).join('/')}`,
      blobUrl: `https://github.com/${owner}/${repo}/blob/${branch}/${filePath}`,
      fileName: decodeURIComponent(rest[rest.length - 1]),
      repoLabel: `${owner}/${repo}`,
    };
  }

  if (segments.length >= 4 && segments[2] === 'tree') {
    const branch = segments[3];
    const subpath = segments.slice(4).join('/');
    return {
      kind: 'repo',
      owner,
      repo,
      branch,
      subpath,
      repoLabel: `${owner}/${repo}`,
    };
  }

  return {
    kind: 'repo',
    owner,
    repo,
    branch: null,
    subpath: '',
    repoLabel: `${owner}/${repo}`,
  };
}

async function fetchValidatedNotebookFromRawUrl(rawUrl: string): Promise<{
  rawJson: string;
  cellCount: number;
  codeCells: string[];
  sizeBytes: number;
}> {
  const parsed = validateAndParseGitHubUrl(rawUrl);
  if (parsed.kind !== 'raw_file') {
    throw new Error('Expected a direct .ipynb GitHub URL.');
  }

  const response = await fetch(parsed.rawUrl, {
    headers: {
      'User-Agent': 'ColabControl-Dashboard',
      Accept: 'application/json, text/plain',
    },
    redirect: 'error',
  });

  if (!response.ok) {
    throw new Error(`GitHub returned HTTP ${response.status} while fetching notebook.`);
  }

  const contentLength = Number(response.headers.get('content-length') ?? '0');
  if (contentLength > MAX_NOTEBOOK_BYTES) {
    throw new Error('Notebook exceeds the 10 MB import limit.');
  }

  const rawText = await response.text();
  const sizeBytes = Buffer.byteLength(rawText, 'utf8');
  if (sizeBytes > MAX_NOTEBOOK_BYTES) {
    throw new Error('Notebook exceeds the 10 MB import limit.');
  }

  let nb: { cells?: Array<{ cell_type?: string; source?: string | string[] }>; nbformat?: number };
  try {
    nb = JSON.parse(rawText);
  } catch {
    throw new Error('Fetched file is not valid .ipynb JSON.');
  }

  if (!nb || !Array.isArray(nb.cells)) {
    throw new Error('Invalid notebook format: missing cells array.');
  }

  const codeCells: string[] = [];
  for (const cell of nb.cells) {
    if (cell.cell_type === 'code') {
      const src = Array.isArray(cell.source) ? cell.source.join('') : String(cell.source ?? '');
      if (src.trim()) {
        codeCells.push(src);
      }
    }
  }

  return {
    rawJson: rawText,
    cellCount: nb.cells.length,
    codeCells,
    sizeBytes,
  };
}

async function startServer(): Promise<void> {
  const initColabCliBridge = () => {
    probeColabCli(false)
      .then((initialInfo) => {
        broadcastEvent('bridge', initialInfo);
        if (initialInfo.mode === 'cli') {
          appendLog('info', `Connected to google-colab-cli (${initialInfo.cliVersion}).`);
          return;
        }
        if (initialInfo.mode === 'cli_unauthenticated') {
          appendLog(
            'info',
            `google-colab-cli v${initialInfo.cliVersion ?? ''} detected. Click Connect Colab CLI on Runtimes to sign in.`
          );
          return;
        }
        bridgeInfo.mode = 'cli_installing';
        broadcastEvent('bridge', { ...bridgeInfo });
        return probeColabCli(true).then((info) => {
          broadcastEvent('bridge', info);
          if (info.mode === 'cli') {
            appendLog('info', `Connected to google-colab-cli (${info.cliVersion}).`);
          } else if (info.mode === 'cli_unauthenticated') {
            appendLog(
              'info',
              `google-colab-cli v${info.cliVersion ?? ''} installed. Click Connect Colab CLI on Runtimes to sign in.`
            );
          }
        });
      })
      .catch(() => {
        // errors already logged inside probeColabCli / installOrRepairColabCli
      });
  };

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '12mb' }));
  app.use(express.urlencoded({ extended: false }));

  app.get('/healthz', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // In-memory Drive session store backed by HttpOnly; Secure; SameSite=None; Partitioned cookie
  interface DriveSessionRecord {
    accessToken: string;
    email: string | null;
    expiresAt: number;
  }

  const DRIVE_COOKIE_NAME = 'colabcontrol_sid';
  const DRIVE_FILE_ID_REGEX = /^[a-zA-Z0-9_-]{5,128}$/;
  const DRIVE_API = 'https://www.googleapis.com/drive/v3';
  const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
  const driveSessions = new Map<string, DriveSessionRecord>();

  function parseCookies(req: Request): Record<string, string> {
    const header = req.headers.cookie;
    if (!header) return {};
    const out: Record<string, string> = {};
    for (const part of header.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const key = part.slice(0, eq).trim();
      const val = part.slice(eq + 1).trim();
      out[key] = decodeURIComponent(val);
    }
    return out;
  }

  function setSessionCookie(res: Response, sid: string, maxAgeSec: number): void {
    res.setHeader(
      'Set-Cookie',
      `${DRIVE_COOKIE_NAME}=${encodeURIComponent(sid)}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=${maxAgeSec}`
    );
  }

  function clearSessionCookie(res: Response): void {
    res.setHeader(
      'Set-Cookie',
      `${DRIVE_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0`
    );
  }

  function verifySameOriginOrHeader(req: Request): boolean {
    if (req.headers['x-requested-with'] === 'ColabControl') {
      return true;
    }
    const origin = req.headers.origin;
    const host = (req.headers['x-forwarded-host'] as string | undefined) || req.headers.host;
    if (origin && host) {
      try {
        return new URL(origin).host === host.split(',')[0].trim();
      } catch {
        return false;
      }
    }
    return false;
  }

  function resolveDriveToken(req: Request): string | null {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) return token;
    }
    const cookies = parseCookies(req);
    const sid = cookies[DRIVE_COOKIE_NAME];
    if (!sid) return null;
    const record = driveSessions.get(sid);
    if (!record) return null;
    if (Date.now() >= record.expiresAt) {
      driveSessions.delete(sid);
      return null;
    }
    return record.accessToken;
  }

  async function parseGoogleDriveError(response: globalThis.Response): Promise<string> {
    try {
      const body = (await response.json()) as { error?: { message?: string } };
      if (body?.error?.message) return body.error.message;
    } catch {
      // ignore
    }
    return `Google Drive API returned HTTP ${response.status}`;
  }

  // Establish persistent HttpOnly session for Google Drive token (verified with Google tokeninfo)
  app.post('/api/auth/session', async (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }

    const accessToken =
      typeof req.body?.accessToken === 'string' ? req.body.accessToken.trim() : '';
    if (!accessToken) {
      res.status(400).json({ error: 'Access token is required.' });
      return;
    }

    try {
      const infoRes = await fetch('https://oauth2.googleapis.com/tokeninfo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ access_token: accessToken }).toString(),
      });
      if (!infoRes.ok) {
        res.status(401).json({ error: 'Invalid or expired Google access token.' });
        return;
      }
      const info = (await infoRes.json()) as { expires_in?: string; email?: string };
      const expiresIn = Math.max(60, Math.min(3600, Number(info.expires_in ?? '3500') || 3500));

      // Rotate any previous session cookie for this browser
      const prevSid = parseCookies(req)[DRIVE_COOKIE_NAME];
      if (prevSid) driveSessions.delete(prevSid);

      const sid = crypto.randomBytes(32).toString('hex');
      driveSessions.set(sid, {
        accessToken,
        email: info.email ?? null,
        expiresAt: Date.now() + expiresIn * 1000,
      });

      setSessionCookie(res, sid, expiresIn);
      res.json({ ok: true, email: info.email ?? null, expiresIn });
    } catch {
      res.status(502).json({ error: 'Unable to verify Google access token.' });
    }
  });

  app.get('/api/auth/session', (req: Request, res: Response) => {
    const cookies = parseCookies(req);
    const sid = cookies[DRIVE_COOKIE_NAME];
    if (!sid) {
      res.json({ active: false });
      return;
    }
    const record = driveSessions.get(sid);
    if (!record || Date.now() >= record.expiresAt) {
      if (record) driveSessions.delete(sid);
      clearSessionCookie(res);
      res.json({ active: false });
      return;
    }
    res.json({
      active: true,
      email: record.email,
      expiresAt: new Date(record.expiresAt).toISOString(),
    });
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }
    const sid = parseCookies(req)[DRIVE_COOKIE_NAME];
    if (sid) driveSessions.delete(sid);
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  // Google Drive Proxy Endpoints (uses in-memory Bearer token OR HttpOnly session cookie)
  app.get('/api/drive/notebooks', async (req: Request, res: Response) => {
    const token = resolveDriveToken(req);
    if (!token) {
      res.status(401).json({ code: 'DRIVE_TOKEN_EXPIRED', error: 'Google Drive session expired.' });
      return;
    }

    const query = encodeURIComponent(
      "(name contains '.ipynb' or mimeType = 'application/vnd.google.colaboratory') and trashed = false"
    );
    const fields = encodeURIComponent('files(id,name,modifiedTime,size,webViewLink,mimeType)');
    const driveRes = await fetch(
      `${DRIVE_API}/files?q=${query}&orderBy=modifiedTime%20desc&pageSize=100&fields=${fields}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );

    if (driveRes.status === 401) {
      const sid = parseCookies(req)[DRIVE_COOKIE_NAME];
      if (sid) driveSessions.delete(sid);
      clearSessionCookie(res);
      res.status(401).json({ code: 'DRIVE_TOKEN_EXPIRED', error: 'Google Drive token expired.' });
      return;
    }
    if (!driveRes.ok) {
      res.status(driveRes.status).json({ error: await parseGoogleDriveError(driveRes) });
      return;
    }

    const data = (await driveRes.json()) as {
      files?: Array<{
        id: string;
        name: string;
        modifiedTime?: string;
        size?: string;
      }>;
    };

    res.json({
      files: (data.files ?? []).map((f) => ({
        id: f.id,
        name: f.name,
        source: 'drive',
        modifiedTime: f.modifiedTime || new Date().toISOString(),
        sizeBytes: Number(f.size ?? 0),
        webViewLink: `https://colab.research.google.com/drive/${encodeURIComponent(f.id)}`,
      })),
    });
  });

  app.get('/api/drive/notebooks/:id/cells', async (req: Request, res: Response) => {
    const token = resolveDriveToken(req);
    if (!token) {
      res.status(401).json({ code: 'DRIVE_TOKEN_EXPIRED', error: 'Google Drive session expired.' });
      return;
    }
    const fileId = req.params.id;
    if (!DRIVE_FILE_ID_REGEX.test(fileId)) {
      res.status(400).json({ error: 'Invalid Drive file ID.' });
      return;
    }

    const driveRes = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (driveRes.status === 401) {
      res.status(401).json({ code: 'DRIVE_TOKEN_EXPIRED', error: 'Google Drive token expired.' });
      return;
    }
    if (!driveRes.ok) {
      res.status(driveRes.status).json({ error: await parseGoogleDriveError(driveRes) });
      return;
    }

    try {
      const text = await driveRes.text();
      const parsed = JSON.parse(text) as {
        cells?: Array<{ cell_type?: string; source?: string | string[] }>;
      };
      const cells = Array.isArray(parsed?.cells) ? parsed.cells : [];
      const codeCells: string[] = [];
      for (const cell of cells) {
        if (cell.cell_type === 'code') {
          const src = Array.isArray(cell.source) ? cell.source.join('') : String(cell.source ?? '');
          if (src.trim()) codeCells.push(src);
        }
      }
      res.json({ cellCount: cells.length, codeCells });
    } catch {
      res.status(400).json({ error: 'Unable to parse notebook JSON from Google Drive.' });
    }
  });

  app.get('/api/drive/notebooks/check', async (req: Request, res: Response) => {
    const token = resolveDriveToken(req);
    if (!token) {
      res.status(401).json({ code: 'DRIVE_TOKEN_EXPIRED', error: 'Google Drive session expired.' });
      return;
    }
    const fileName = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    if (!fileName) {
      res.status(400).json({ error: 'File name is required.' });
      return;
    }

    const escaped = fileName.replace(/'/g, "\\'");
    const q = encodeURIComponent(`name = '${escaped}' and trashed = false`);
    const driveRes = await fetch(`${DRIVE_API}/files?q=${q}&fields=files(id,name)&pageSize=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (driveRes.status === 401) {
      res.status(401).json({ code: 'DRIVE_TOKEN_EXPIRED', error: 'Google Drive token expired.' });
      return;
    }
    if (!driveRes.ok) {
      res.json({ existing: null });
      return;
    }
    const data = (await driveRes.json()) as { files?: Array<{ id: string; name: string }> };
    res.json({ existing: data.files?.[0] ?? null });
  });

  app.post('/api/drive/notebooks/save', async (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }
    const token = resolveDriveToken(req);
    if (!token) {
      res.status(401).json({ code: 'DRIVE_TOKEN_EXPIRED', error: 'Google Drive session expired.' });
      return;
    }

    const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName.trim() : '';
    const rawJson = typeof req.body?.rawJson === 'string' ? req.body.rawJson : '';
    const overwriteFileId =
      typeof req.body?.overwriteFileId === 'string' ? req.body.overwriteFileId.trim() : undefined;

    if (!fileName || !rawJson) {
      res.status(400).json({ error: 'fileName and rawJson are required.' });
      return;
    }
    if (overwriteFileId && !DRIVE_FILE_ID_REGEX.test(overwriteFileId)) {
      res.status(400).json({ error: 'Invalid overwriteFileId.' });
      return;
    }

    const safeName = fileName.endsWith('.ipynb') ? fileName : `${fileName}.ipynb`;

    if (overwriteFileId) {
      const updateRes = await fetch(
        `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(overwriteFileId)}?uploadType=media&fields=id,name,modifiedTime,size`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/x-ipynb+json',
          },
          body: rawJson,
        }
      );
      if (!updateRes.ok) {
        res.status(updateRes.status).json({ error: await parseGoogleDriveError(updateRes) });
        return;
      }
      const updated = (await updateRes.json()) as {
        id: string;
        name: string;
        modifiedTime?: string;
        size?: string;
      };
      res.json({
        id: updated.id,
        name: updated.name,
        source: 'drive',
        modifiedTime: updated.modifiedTime || new Date().toISOString(),
        sizeBytes: Number(updated.size ?? Buffer.byteLength(rawJson, 'utf8')),
        webViewLink: `https://colab.research.google.com/drive/${encodeURIComponent(updated.id)}`,
      });
      return;
    }

    // Find or create "Colab Notebooks" folder
    let folderId: string | null = null;
    const folderQuery = encodeURIComponent(
      "name = 'Colab Notebooks' and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
    );
    const searchRes = await fetch(
      `${DRIVE_API}/files?q=${folderQuery}&fields=files(id)&pageSize=1`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (searchRes.ok) {
      const found = (await searchRes.json()) as { files?: Array<{ id: string }> };
      folderId = found.files?.[0]?.id ?? null;
    }
    if (!folderId) {
      const createFolderRes = await fetch(`${DRIVE_API}/files?fields=id`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Colab Notebooks',
          mimeType: 'application/vnd.google-apps.folder',
        }),
      });
      if (!createFolderRes.ok) {
        res
          .status(createFolderRes.status)
          .json({ error: await parseGoogleDriveError(createFolderRes) });
        return;
      }
      const createdFolder = (await createFolderRes.json()) as { id: string };
      folderId = createdFolder.id;
    }

    const boundary = `colabcontrol_${crypto.randomBytes(8).toString('hex')}`;
    const metadata = {
      name: safeName,
      mimeType: 'application/x-ipynb+json',
      parents: [folderId],
    };
    const multipartBody = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(metadata),
      `--${boundary}`,
      'Content-Type: application/x-ipynb+json',
      '',
      rawJson,
      `--${boundary}--`,
    ].join('\r\n');

    const uploadRes = await fetch(
      `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,name,modifiedTime,size`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body: multipartBody,
      }
    );
    if (!uploadRes.ok) {
      res.status(uploadRes.status).json({ error: await parseGoogleDriveError(uploadRes) });
      return;
    }
    const created = (await uploadRes.json()) as {
      id: string;
      name: string;
      modifiedTime?: string;
      size?: string;
    };
    res.json({
      id: created.id,
      name: created.name,
      source: 'drive',
      modifiedTime: created.modifiedTime || new Date().toISOString(),
      sizeBytes: Number(created.size ?? Buffer.byteLength(rawJson, 'utf8')),
      webViewLink: `https://colab.research.google.com/drive/${encodeURIComponent(created.id)}`,
    });
  });

  app.delete('/api/drive/notebooks/:id', async (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }
    const token = resolveDriveToken(req);
    if (!token) {
      res.status(401).json({ code: 'DRIVE_TOKEN_EXPIRED', error: 'Google Drive session expired.' });
      return;
    }
    const fileId = req.params.id;
    if (!DRIVE_FILE_ID_REGEX.test(fileId)) {
      res.status(400).json({ error: 'Invalid Drive file ID.' });
      return;
    }

    const driveRes = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (driveRes.status === 401) {
      res.status(401).json({ code: 'DRIVE_TOKEN_EXPIRED', error: 'Google Drive token expired.' });
      return;
    }
    if (!driveRes.ok && driveRes.status !== 204) {
      res.status(driveRes.status).json({ error: await parseGoogleDriveError(driveRes) });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/colab/state', (_req: Request, res: Response) => {
    res.json(getFullState());
  });

  app.post('/api/colab/probe', async (_req: Request, res: Response) => {
    const info = await probeColabCli(true);
    broadcastEvent('bridge', info);
    res.json(info);
  });

  // In-app Google Colab CLI OAuth2 Flow (uses official google-colab-cli bundled oauth_config.json)
  app.post('/api/colab/auth/start', async (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }
    if (!bridgeInfo.cliInstalled) {
      const info = await probeColabCli(true);
      broadcastEvent('bridge', info);
      if (!info.cliInstalled) {
        res.status(503).json({ error: 'google-colab-cli could not be installed on this server.' });
        return;
      }
    }

    // Prune stale flows older than 10 minutes
    const now = Date.now();
    for (const [k, v] of pendingCliAuthFlows.entries()) {
      if (now - v.createdAt > 10 * 60 * 1000) pendingCliAuthFlows.delete(k);
    }

    const pyScript = `
import json
from importlib import resources
from google_auth_oauthlib.flow import InstalledAppFlow
from colab_cli.auth import PUBLIC_SCOPES, REMOTE_REDIRECT_URI

cfg = json.loads(resources.files("colab_cli").joinpath("oauth_config.json").read_text())
flow = InstalledAppFlow.from_client_config(cfg, PUBLIC_SCOPES)
flow.redirect_uri = REMOTE_REDIRECT_URI
auth_url, _ = flow.authorization_url(prompt="consent", token_usage="remote")
print(json.dumps({"authUrl": auth_url, "codeVerifier": getattr(flow, "code_verifier", None)}))
`.trim();

    try {
      const { stdout } = await execFileAsync(resolveColabPython(), ['-c', pyScript], {
        timeout: 15000,
      });
      const parsed = JSON.parse(stdout.trim()) as {
        authUrl: string;
        codeVerifier: string | null;
      };
      const flowId = crypto.randomBytes(16).toString('hex');
      pendingCliAuthFlows.set(flowId, {
        codeVerifier: parsed.codeVerifier ?? null,
        createdAt: Date.now(),
      });
      res.json({ flowId, authUrl: parsed.authUrl });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to start Colab CLI login.';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/colab/auth/complete', async (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }

    const flowId = typeof req.body?.flowId === 'string' ? req.body.flowId.trim() : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';

    if (!flowId || !code) {
      res.status(400).json({ error: 'Authorization code is required.' });
      return;
    }
    if (code.length > 512) {
      res.status(400).json({ error: 'Authorization code is too long.' });
      return;
    }

    const pending = pendingCliAuthFlows.get(flowId);
    if (!pending) {
      res.status(400).json({ error: 'Auth session expired. Click Connect Colab CLI again.' });
      return;
    }
    pendingCliAuthFlows.delete(flowId);

    const pyScript = `
import json, sys
from importlib import resources
from google_auth_oauthlib.flow import InstalledAppFlow
from colab_cli.auth import PUBLIC_SCOPES, REMOTE_REDIRECT_URI

payload = json.loads(sys.stdin.read())
cfg = json.loads(resources.files("colab_cli").joinpath("oauth_config.json").read_text())
flow = InstalledAppFlow.from_client_config(cfg, PUBLIC_SCOPES)
flow.redirect_uri = REMOTE_REDIRECT_URI
if payload.get("codeVerifier"):
    flow.code_verifier = payload["codeVerifier"]
flow.fetch_token(code=payload["code"])
creds = flow.credentials
info = json.loads(creds.to_json())
info["type"] = "authorized_user"
print(json.dumps({"credentials": info, "accessToken": creds.token}))
`.trim();

    try {
      const resultText = await new Promise<string>((resolve, reject) => {
        const child = spawn(resolveColabPython(), ['-c', pyScript], { shell: false });
        let out = '';
        let errOut = '';
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
          reject(new Error('Timed out exchanging authorization code.'));
        }, 20000);
        child.stdout.on('data', (d: Buffer) => {
          out += d.toString('utf8');
        });
        child.stderr.on('data', (d: Buffer) => {
          errOut += d.toString('utf8');
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on('close', (exitCode) => {
          clearTimeout(timer);
          if (exitCode !== 0) {
            reject(new Error('Invalid or expired authorization code. Please try again.'));
          } else {
            resolve(out.trim());
          }
        });
        child.stdin.write(
          JSON.stringify({ code, codeVerifier: pending.codeVerifier })
        );
        child.stdin.end();
      });

      const parsed = JSON.parse(resultText) as {
        credentials: Record<string, unknown>;
        accessToken?: string;
      };

      let accountEmail = 'Authenticated';
      if (parsed.accessToken) {
        try {
          const uRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { Authorization: `Bearer ${parsed.accessToken}` },
          });
          if (uRes.ok) {
            const uJson = (await uRes.json()) as { email?: string };
            if (uJson.email) accountEmail = uJson.email;
          }
        } catch {
          // keep default account label
        }
      }

      cliCredentialsJson = JSON.stringify(parsed.credentials);
      bridgeInfo.mode = 'cli';
      bridgeInfo.authAccount = accountEmail;
      bridgeInfo.checkedAt = new Date().toISOString();
      broadcastEvent('bridge', { ...bridgeInfo });
      appendLog('info', `Authenticated google-colab-cli as ${accountEmail}.`);

      await syncRealColabSessions();
      res.json({ ok: true, bridge: { ...bridgeInfo } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to complete Colab CLI login.';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/colab/auth/disconnect', (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }
    cliCredentialsJson = null;
    bridgeInfo.mode = bridgeInfo.cliInstalled ? 'cli_unauthenticated' : 'cli_missing';
    bridgeInfo.authAccount = null;
    bridgeInfo.checkedAt = new Date().toISOString();
    broadcastEvent('bridge', { ...bridgeInfo });
    appendLog('info', 'Disconnected google-colab-cli session.');
    res.json({ ok: true, bridge: { ...bridgeInfo } });
  });

  app.post('/api/colab/sessions/sync', async (_req: Request, res: Response) => {
    if (bridgeInfo.mode !== 'cli') {
      res.status(503).json({
        error:
          bridgeInfo.mode === 'cli_unauthenticated'
            ? 'google-colab-cli is not connected. Click Connect Colab CLI to sign in.'
            : 'google-colab-cli is not installed on this server.',
      });
      return;
    }
    const list = await syncRealColabSessions();
    res.json({ runtimes: list });
  });

  // Live SSE Stream
  app.get('/api/colab/stream', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    sseClients.add(res);
    res.write(`event: init\ndata: ${JSON.stringify(getFullState())}\n\n`);

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  // Provision Real Runtime via google-colab-cli (`colab new`)
  app.post('/api/colab/runtimes', async (req: Request, res: Response) => {
    if (bridgeInfo.mode !== 'cli') {
      const msg =
        bridgeInfo.mode === 'cli_unauthenticated'
          ? 'google-colab-cli is not connected. Click Connect Colab CLI to sign in.'
          : 'google-colab-cli is not installed on this server.';
      appendLog('error', msg);
      res.status(503).json({ error: msg });
      return;
    }

    const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const accelerator = typeof req.body?.accelerator === 'string' ? req.body.accelerator.trim() : 'T4';

    if (!SESSION_NAME_REGEX.test(rawName)) {
      res.status(400).json({
        error: 'Session name must be 1–40 characters (letters, numbers, hyphens, underscores).',
      });
      return;
    }
    if (!VALID_ACCELERATORS.has(accelerator)) {
      res.status(400).json({ error: 'Unsupported accelerator tier.' });
      return;
    }

    for (const existing of runtimes.values()) {
      if (existing.name.toLowerCase() === rawName.toLowerCase() && existing.status !== 'stopped') {
        res.status(409).json({ error: `Active session "${rawName}" already exists.` });
        return;
      }
    }

    const acc = accelerator as AcceleratorType;
    try {
      const session = await provisionColabRuntime(rawName, acc);
      res.status(201).json(session);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to provision runtime via colab CLI.';
      res.status(502).json({ error: msg });
    }
  });

  async function disconnectAndDeleteRuntime(session: RuntimeSession): Promise<void> {
    if (session.activeNotebookId) {
      const handle = activeExecutions.get(session.activeNotebookId);
      handle?.abort();
      activeExecutions.delete(session.activeNotebookId);
      const run = runs.get(session.activeNotebookId);
      if (run && run.status === 'running') {
        run.status = 'idle';
        broadcastEvent('run', run);
        finalizeRunningHistoryForNotebook(session.activeNotebookId, 'idle');
      }
    }

    const cmdPreview = buildCliCommandPreview('stop', session.name);
    bridgeInfo.lastCommand = cmdPreview;
    broadcastEvent('bridge', { ...bridgeInfo });
    appendLog('cli', `$ ${cmdPreview}`, { runtimeId: session.id, runtimeName: session.name });

    try {
      const { stdout } = await execColabCli(['stop', '-s', session.name], 25000);
      if (stdout.trim()) {
        appendLog('stdout', stdout.trim(), { runtimeId: session.id, runtimeName: session.name });
      }
    } catch (err) {
      const msg = extractCliError(err, 'colab stop returned an error');
      if (!/not found/i.test(msg)) {
        appendLog('error', msg, { runtimeId: session.id, runtimeName: session.name });
        throw new Error(msg);
      }
    }

    runtimes.delete(session.id);
    syncedRuntimeEnvs.delete(session.id);
    syncedRuntimeConfigs.delete(session.id);
    telemetryHistory.delete(session.id);
    broadcastEvent('runtime_deleted', { id: session.id });
    appendLog('warning', `Disconnected and deleted runtime "${session.name}".`, {
      runtimeId: session.id,
      runtimeName: session.name,
    });
  }

  // Terminate, Disconnect & Delete Runtime via google-colab-cli (`colab stop`)
  app.delete('/api/colab/runtimes/:id', async (req: Request, res: Response) => {
    const id = req.params.id;
    const session = runtimes.get(id);
    if (!session) {
      res.status(404).json({ error: 'Runtime not found.' });
      return;
    }

    try {
      await disconnectAndDeleteRuntime(session);
      res.json({ ok: true, deletedId: id });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'colab stop returned an error';
      res.status(502).json({ error: msg });
    }
  });

  // Account Compute-Unit Usage via google-colab-cli (`colab usage`)
  app.get('/api/colab/usage', async (_req: Request, res: Response) => {
    if (bridgeInfo.mode !== 'cli') {
      res.status(503).json({ error: 'Colab CLI is not connected.' });
      return;
    }
    try {
      const { stdout } = await execColabCli(['usage'], 15000);
      res.json({ raw: stdout.trim(), fetchedAt: new Date().toISOString() });
    } catch (err) {
      const msg = extractCliError(err, 'Failed to fetch Colab compute-unit usage.');
      res.status(502).json({ error: msg });
    }
  });

  // Restart Kernel on Live Runtime (`colab restart-kernel`)
  app.post('/api/colab/runtimes/:id/restart-kernel', async (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }
    const id = req.params.id;
    const session = runtimes.get(id);
    if (!session || session.status === 'stopped') {
      res.status(404).json({ error: 'Active runtime not found.' });
      return;
    }
    const cmdPreview = `colab restart-kernel -s ${session.name}`;
    bridgeInfo.lastCommand = cmdPreview;
    broadcastEvent('bridge', { ...bridgeInfo });
    appendLog('cli', `$ ${cmdPreview}`, { runtimeId: session.id, runtimeName: session.name });

    try {
      const { stdout } = await execColabCli(['restart-kernel', '-s', session.name], 25000);
      if (stdout.trim()) {
        appendLog('stdout', stdout.trim(), { runtimeId: session.id, runtimeName: session.name });
      }
      if (session.activeNotebookId) {
        const handle = activeExecutions.get(session.activeNotebookId);
        handle?.abort();
        activeExecutions.delete(session.activeNotebookId);
        const run = runs.get(session.activeNotebookId);
        if (run && run.status === 'running') {
          run.status = 'idle';
          broadcastEvent('run', run);
          finalizeRunningHistoryForNotebook(session.activeNotebookId, 'idle');
        }
        session.activeNotebookId = null;
        session.activeNotebookName = null;
      }
      session.status = 'ready';
      broadcastEvent('runtime', session);
      appendLog('info', `Restarted kernel for runtime "${session.name}".`, {
        runtimeId: session.id,
        runtimeName: session.name,
      });
      res.json({ ok: true, runtime: session });
    } catch (err) {
      const msg = extractCliError(err, 'Failed to restart kernel.');
      appendLog('error', msg, { runtimeId: session.id, runtimeName: session.name });
      res.status(502).json({ error: msg });
    }
  });

  // List Files in Runtime (`colab ls`)
  app.get('/api/colab/runtimes/:id/files', async (req: Request, res: Response) => {
    const id = req.params.id;
    const session = runtimes.get(id);
    if (!session || session.status === 'stopped') {
      res.status(404).json({ error: 'Active runtime not found.' });
      return;
    }
    const rawPath = typeof req.query.path === 'string' ? req.query.path.trim() : 'content';
    const safePath = rawPath.replace(/^\/+/, '') || 'content';
    if (!/^[A-Za-z0-9._\-\/]{1,120}$/.test(safePath) || safePath.includes('..')) {
      res.status(400).json({ error: 'Invalid remote path.' });
      return;
    }
    try {
      const { stdout } = await execColabCli(['ls', '-s', session.name, safePath], 20000);
      const entries = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('[colab]'));
      res.json({ path: safePath, entries });
    } catch (err) {
      const msg = extractCliError(err, 'Failed to list runtime files.');
      res.status(502).json({ error: msg });
    }
  });

  // Start Whole Notebook Execution via google-colab-cli (`colab exec`) with Per-Notebook Env
  app.post('/api/colab/notebooks/start', async (req: Request, res: Response) => {
    if (bridgeInfo.mode !== 'cli') {
      res.status(503).json({
        error:
          bridgeInfo.mode === 'cli_unauthenticated'
            ? 'google-colab-cli is not connected. Click Connect Colab CLI to sign in.'
            : 'google-colab-cli is not installed on this server.',
      });
      return;
    }

    const notebookId = typeof req.body?.notebookId === 'string' ? req.body.notebookId.trim() : '';
    const notebookName = typeof req.body?.notebookName === 'string' ? req.body.notebookName.trim() : '';
    const runtimeId = typeof req.body?.runtimeId === 'string' ? req.body.runtimeId.trim() : '';
    const mountDrive = req.body?.mountDrive === true;
    const rawCells: string[] = Array.isArray(req.body?.cells)
      ? req.body.cells.filter((c: unknown): c is string => typeof c === 'string')
      : [];

    if (!notebookId || !notebookName) {
      res.status(400).json({ error: 'notebookId and notebookName are required.' });
      return;
    }

    let envVars: Record<string, string>;
    let packages: string[];
    try {
      envVars = validateEnvMap(req.body?.env);
      packages = validatePackageList(req.body?.packages);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid notebook options.' });
      return;
    }

    if (rawCells.length === 0) {
      res.status(400).json({ error: 'Notebook contains no executable code cells.' });
      return;
    }

    let session: RuntimeSession | undefined;
    if (!runtimeId || runtimeId.startsWith('auto:')) {
      const requestedAcc = runtimeId.startsWith('auto:') ? runtimeId.slice(5) : 'CPU';
      const acc: AcceleratorType = VALID_ACCELERATORS.has(requestedAcc)
        ? (requestedAcc as AcceleratorType)
        : 'CPU';
      const autoName = `colab-${acc.toLowerCase().replace(/[^a-z0-9]/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
      try {
        session = await provisionColabRuntime(autoName, acc);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to provision Colab runtime.';
        res.status(502).json({ error: msg });
        return;
      }
    } else {
      session = runtimes.get(runtimeId);
    }

    if (!session || session.status === 'stopped') {
      res.status(400).json({ error: 'Select an active Colab runtime before starting a notebook.' });
      return;
    }
    if (session.status === 'provisioning') {
      res.status(409).json({ error: `Runtime "${session.name}" is still provisioning.` });
      return;
    }
    if (session.status === 'busy' && session.activeNotebookId !== notebookId) {
      res.status(409).json({
        error: `Runtime "${session.name}" is currently running "${session.activeNotebookName}".`,
      });
      return;
    }

    const cells = rawCells.slice(0, 200);
    const startedAt = new Date().toISOString();
    const initialCellStates: Record<number, CellExecutionState> = {};
    for (let i = 1; i <= cells.length; i++) {
      initialCellStates[i] = {
        index: i,
        status: i === 1 ? 'running' : 'queued',
        startedAt: i === 1 ? startedAt : null,
        endedAt: null,
        exitCode: null,
        errorMessage: null,
      };
    }

    const runState: NotebookRunState = {
      notebookId,
      notebookName,
      runtimeId: session.id,
      status: 'running',
      mode: 'all',
      startedAt,
      currentCell: 1,
      totalCells: cells.length,
      runningCellIndex: 1,
      cellStates: initialCellStates,
    };

    const envKeys = Object.keys(envVars);
    const historyEntry: RunHistoryEntry = {
      runId: crypto.randomUUID(),
      notebookId,
      notebookName,
      runtimeId: session.id,
      runtimeName: session.name,
      accelerator: session.accelerator,
      status: 'running',
      startedAt,
      endedAt: null,
      currentCell: 1,
      totalCells: cells.length,
      envKeys,
      packages,
      mountDrive,
      exitCode: null,
      errorMessage: null,
    };

    runs.set(notebookId, runState);
    session.status = 'busy';
    session.activeNotebookId = notebookId;
    session.activeNotebookName = notebookName;

    const cmdPreview = buildCliCommandPreview('exec', session.name);
    bridgeInfo.lastCommand = `${cmdPreview} -f ${notebookName}`;

    broadcastEvent('bridge', { ...bridgeInfo });
    broadcastEvent('runtime', session);
    broadcastEvent('run', runState);
    recordRunHistory(historyEntry);

    appendLog('cli', `$ ${cmdPreview} -f "${notebookName}" (${cells.length} code cells)`, {
      runtimeId: session.id,
      runtimeName: session.name,
      notebookId,
      notebookName,
    });

    if (envKeys.length > 0) {
      // Log key names ONLY — never log secret env values
      appendLog('info', `Injected ${envKeys.length} env var(s): ${envKeys.join(', ')}`, {
        runtimeId: session.id,
        runtimeName: session.name,
        notebookId,
        notebookName,
      });
    }

    // Bridge google.colab.userdata.get() to os.environ populated by `colab exec --env`
    const hasUserdataShimCell = envKeys.length > 0;
    const userdataShimCode = [
      'import os as _cc_os',
      'try:',
      '    import google.colab.userdata as _cc_ud',
      "    _cc_orig_get = getattr(_cc_ud, '_cc_orig_get', _cc_ud.get)",
      '    _cc_ud._cc_orig_get = _cc_orig_get',
      '    def _cc_userdata_get(key):',
      '        if key in _cc_os.environ:',
      '            return _cc_os.environ[key]',
      "        if hasattr(_cc_ud, 'SecretNotFoundError'):",
      '            raise _cc_ud.SecretNotFoundError(key)',
      '        return _cc_orig_get(key)',
      '    _cc_ud.get = _cc_userdata_get',
      'except Exception:',
      '    pass',
    ].join('\n');

    const nbCellsToRun = hasUserdataShimCell ? [userdataShimCode, ...cells] : cells;

    // Write temporary .ipynb so colab exec runs each cell individually on the remote Jupyter kernel
    const tmpNbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colabcontrol-nb-'));
    fs.chmodSync(tmpNbDir, 0o700);
    const tmpNbPath = path.join(tmpNbDir, 'notebook.ipynb');
    const nbPayload = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: {
          display_name: 'Python 3',
          language: 'python',
          name: 'python3',
        },
        language_info: {
          name: 'python',
        },
      },
      cells: nbCellsToRun.map((source, idx) => ({
        cell_type: 'code',
        id: `cell-${idx + 1}`,
        execution_count: null,
        metadata: {},
        outputs: [],
        source,
      })),
    };
    fs.writeFileSync(tmpNbPath, JSON.stringify(nbPayload), { mode: 0o600 });

    const cleanupTmpNbDir = () => {
      try {
        fs.rmSync(tmpNbDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    };

    let aborted = false;
    let activeChild: ChildProcessWithoutNullStreams | null = null;
    const activeSession = session;

    activeExecutions.set(notebookId, {
      abort: () => {
        aborted = true;
        activeChild?.kill('SIGTERM');
      },
    });

    const runCliStep = (args: string[], label: string): Promise<{ code: number | null; sessionLost: boolean }> =>
      new Promise((resolve, reject) => {
        if (aborted) {
          resolve({ code: null, sessionLost: false });
          return;
        }
        let stepLost = false;
        const { child } = spawnColabCli(args);
        activeChild = child;

        child.stdout.on('data', (chunk: Buffer) => {
          const lines = stripAnsi(chunk.toString('utf8'))
            .split(/\n/)
            .map((l) => l.trimEnd())
            .filter((l) => l.trim().length > 0);
          for (const rawLine of lines) {
            let line = rawLine;
            if (line.includes('Saving notebook with outputs to') || line.includes("Parsing notebook '")) {
              continue;
            }
            if (
              (line.includes("[colab] Session '") && line.includes('not found.')) ||
              line.includes('appears to be lost')
            ) {
              stepLost = true;
            }
            const cellMatch = line.match(/\[colab\] Executing cell (\d+)\/(\d+)(.*)/);
            if (cellMatch) {
              const execIdx = Number(cellMatch[1]);
              if (hasUserdataShimCell && label === 'colab exec') {
                if (execIdx === 1) {
                  continue;
                }
                const userIdx = Math.max(1, execIdx - 1);
                const nowIso = new Date().toISOString();
                if (runState.cellStates) {
                  for (let k = 1; k < userIdx; k++) {
                    if (runState.cellStates[k]?.status === 'running' || runState.cellStates[k]?.status === 'queued') {
                      runState.cellStates[k] = {
                        ...runState.cellStates[k],
                        status: 'completed',
                        endedAt: runState.cellStates[k].endedAt ?? nowIso,
                        exitCode: 0,
                      };
                    }
                  }
                  runState.cellStates[userIdx] = {
                    ...(runState.cellStates[userIdx] ?? {
                      index: userIdx,
                      endedAt: null,
                      exitCode: null,
                      errorMessage: null,
                    }),
                    index: userIdx,
                    status: 'running',
                    startedAt: nowIso,
                    endedAt: null,
                    exitCode: null,
                    errorMessage: null,
                  };
                }
                runState.currentCell = userIdx;
                runState.runningCellIndex = userIdx;
                historyEntry.currentCell = userIdx;
                broadcastEvent('run', runState);
                recordRunHistory(historyEntry);
                line = `[colab] Executing cell ${userIdx}/${cells.length}${cellMatch[3] ?? ''}`;
              } else {
                const nowIso = new Date().toISOString();
                if (runState.cellStates) {
                  for (let k = 1; k < execIdx; k++) {
                    if (runState.cellStates[k]?.status === 'running' || runState.cellStates[k]?.status === 'queued') {
                      runState.cellStates[k] = {
                        ...runState.cellStates[k],
                        status: 'completed',
                        endedAt: runState.cellStates[k].endedAt ?? nowIso,
                        exitCode: 0,
                      };
                    }
                  }
                  runState.cellStates[execIdx] = {
                    ...(runState.cellStates[execIdx] ?? {
                      index: execIdx,
                      endedAt: null,
                      exitCode: null,
                      errorMessage: null,
                    }),
                    index: execIdx,
                    status: 'running',
                    startedAt: nowIso,
                    endedAt: null,
                    exitCode: null,
                    errorMessage: null,
                  };
                }
                runState.currentCell = execIdx;
                runState.runningCellIndex = execIdx;
                historyEntry.currentCell = execIdx;
                broadcastEvent('run', runState);
                recordRunHistory(historyEntry);
              }
            }
            appendLog('stdout', line, {
              runtimeId: activeSession.id,
              runtimeName: activeSession.name,
              notebookId,
              notebookName,
              cellIndex: label === 'colab exec' ? runState.currentCell : null,
            });
          }
        });

        child.stderr.on('data', (chunk: Buffer) => {
          const lines = stripAnsi(chunk.toString('utf8'))
            .split(/\n/)
            .map((l) => l.trimEnd())
            .filter((l) => l.trim().length > 0);
          for (const line of lines) {
            appendLog('error', line, {
              runtimeId: activeSession.id,
              runtimeName: activeSession.name,
              notebookId,
              notebookName,
              cellIndex: label === 'colab exec' ? runState.currentCell : null,
            });
          }
        });

        child.on('error', (err) => {
          reject(new Error(`${label}: ${err.message}`));
        });

        child.on('close', (code) => {
          if (activeChild === child) activeChild = null;
          resolve({ code, sessionLost: stepLost });
        });
      });

    (async () => {
      try {
        if (mountDrive && !aborted) {
          appendLog('cli', `$ colab drivemount -s ${activeSession.name} /content/drive`, {
            runtimeId: activeSession.id,
            runtimeName: activeSession.name,
            notebookId,
            notebookName,
          });
          const mountRes = await runCliStep(['drivemount', '-s', activeSession.name, '/content/drive'], 'drivemount');
          if (mountRes.sessionLost) {
            cleanupTmpNbDir();
            activeExecutions.delete(notebookId);
            runtimes.delete(activeSession.id);
            telemetryHistory.delete(activeSession.id);
            broadcastEvent('runtime_deleted', { id: activeSession.id });
            if (!aborted) {
              runState.status = 'error';
              broadcastEvent('run', runState);
              historyEntry.status = 'error';
              historyEntry.endedAt = new Date().toISOString();
              historyEntry.errorMessage = 'Runtime session was lost during Drive mount.';
              recordRunHistory(historyEntry);
            }
            return;
          }
        }

        if (packages.length > 0 && !aborted) {
          appendLog('cli', `$ colab install -s ${activeSession.name} ${packages.join(' ')}`, {
            runtimeId: activeSession.id,
            runtimeName: activeSession.name,
            notebookId,
            notebookName,
          });
          const installRes = await runCliStep(
            ['install', '-s', activeSession.name, ...packages],
            'pip install'
          );
          if (installRes.sessionLost) {
            cleanupTmpNbDir();
            activeExecutions.delete(notebookId);
            runtimes.delete(activeSession.id);
            telemetryHistory.delete(activeSession.id);
            broadcastEvent('runtime_deleted', { id: activeSession.id });
            if (!aborted) {
              runState.status = 'error';
              broadcastEvent('run', runState);
              historyEntry.status = 'error';
              historyEntry.endedAt = new Date().toISOString();
              historyEntry.errorMessage = 'Runtime session was lost during package install.';
              recordRunHistory(historyEntry);
            }
            return;
          }
          if (!aborted && installRes.code !== 0) {
            throw new Error(`Package installation failed with exit code ${installRes.code ?? 'unknown'}.`);
          }
        }

        if (aborted) {
          cleanupTmpNbDir();
          activeExecutions.delete(notebookId);
          return;
        }

        const execArgs = ['exec', '-s', activeSession.name, '-f', tmpNbPath, '--timeout', '0'];
        for (const k of envKeys) {
          execArgs.push('--env', `${k}=${envVars[k]}`);
        }

        const execRes = await runCliStep(execArgs, 'colab exec');
        cleanupTmpNbDir();
        activeExecutions.delete(notebookId);

        if (execRes.sessionLost) {
          runtimes.delete(activeSession.id);
          telemetryHistory.delete(activeSession.id);
          broadcastEvent('runtime_deleted', { id: activeSession.id });
        } else if (activeSession.activeNotebookId === notebookId && runtimes.has(activeSession.id)) {
          activeSession.activeNotebookId = null;
          activeSession.activeNotebookName = null;
          if (activeSession.status !== 'stopped') {
            activeSession.status = 'ready';
          }
          broadcastEvent('runtime', activeSession);
        }

        if (aborted) return;
        const finishedAt = new Date().toISOString();
        runState.status = execRes.code === 0 ? 'completed' : 'error';
        runState.runningCellIndex = null;
        if (runState.cellStates) {
          if (execRes.code === 0) {
            for (let k = 1; k <= cells.length; k++) {
              runState.cellStates[k] = {
                ...(runState.cellStates[k] ?? { index: k, startedAt: finishedAt, errorMessage: null }),
                index: k,
                status: 'completed',
                endedAt: runState.cellStates[k]?.endedAt ?? finishedAt,
                exitCode: 0,
                errorMessage: null,
              };
            }
            runState.currentCell = cells.length;
          } else {
            const failedIdx = Math.max(1, Math.min(cells.length, runState.currentCell || 1));
            for (let k = 1; k < failedIdx; k++) {
              if (runState.cellStates[k]?.status === 'running' || runState.cellStates[k]?.status === 'queued') {
                runState.cellStates[k] = {
                  ...runState.cellStates[k],
                  status: 'completed',
                  endedAt: runState.cellStates[k].endedAt ?? finishedAt,
                  exitCode: 0,
                };
              }
            }
            runState.cellStates[failedIdx] = {
              ...(runState.cellStates[failedIdx] ?? { index: failedIdx, startedAt: finishedAt }),
              index: failedIdx,
              status: 'error',
              endedAt: finishedAt,
              exitCode: execRes.code,
              errorMessage: `Exited with code ${execRes.code ?? 'unknown'}`,
            };
            for (let k = failedIdx + 1; k <= cells.length; k++) {
              if (runState.cellStates[k]?.status === 'queued') {
                runState.cellStates[k] = { ...runState.cellStates[k], status: 'idle' };
              }
            }
          }
        }
        broadcastEvent('run', runState);
        historyEntry.status = runState.status;
        historyEntry.currentCell = runState.currentCell;
        historyEntry.endedAt = finishedAt;
        historyEntry.exitCode = execRes.code;
        historyEntry.errorMessage =
          execRes.code === 0 ? null : `Exited with code ${execRes.code ?? 'unknown'}`;
        recordRunHistory(historyEntry);
        appendLog(
          execRes.code === 0 ? 'info' : 'error',
          execRes.code === 0
            ? `Finished "${notebookName}" (exit code 0).`
            : `Notebook "${notebookName}" exited with code ${execRes.code ?? 'unknown'}.`,
          {
            runtimeId: activeSession.id,
            runtimeName: activeSession.name,
            notebookId,
            notebookName,
            cellIndex: execRes.code === 0 ? null : runState.currentCell,
          }
        );
      } catch (err) {
        cleanupTmpNbDir();
        activeExecutions.delete(notebookId);
        if (activeSession.activeNotebookId === notebookId && runtimes.has(activeSession.id)) {
          activeSession.activeNotebookId = null;
          activeSession.activeNotebookName = null;
          if (activeSession.status !== 'stopped') activeSession.status = 'ready';
          broadcastEvent('runtime', activeSession);
        }
        if (!aborted) {
          const msg = err instanceof Error ? err.message : 'Notebook execution failed.';
          const endedAt = new Date().toISOString();
          runState.status = 'error';
          runState.runningCellIndex = null;
          if (runState.cellStates) {
            const idx = Math.max(1, Math.min(cells.length, runState.currentCell || 1));
            runState.cellStates[idx] = {
              ...(runState.cellStates[idx] ?? { index: idx, startedAt: endedAt }),
              index: idx,
              status: 'error',
              endedAt,
              exitCode: 1,
              errorMessage: msg,
            };
          }
          broadcastEvent('run', runState);
          historyEntry.status = 'error';
          historyEntry.endedAt = endedAt;
          historyEntry.errorMessage = msg;
          recordRunHistory(historyEntry);
          appendLog('error', msg, {
            runtimeId: activeSession.id,
            runtimeName: activeSession.name,
            notebookId,
            notebookName,
            cellIndex: runState.currentCell,
          });
        }
      }
    })();

    res.json({ ok: true, run: runState, runtime: activeSession });
  });

  // Run a single particular cell on a live Colab runtime (keeps kernel state across cell runs)
  app.post('/api/colab/notebooks/cell/run', async (req: Request, res: Response) => {
    if (bridgeInfo.mode !== 'cli') {
      res.status(503).json({
        error:
          bridgeInfo.mode === 'cli_unauthenticated'
            ? 'google-colab-cli is not connected. Click Connect Colab CLI to sign in.'
            : 'google-colab-cli is not installed on this server.',
      });
      return;
    }

    const notebookId = typeof req.body?.notebookId === 'string' ? req.body.notebookId.trim() : '';
    const notebookName = typeof req.body?.notebookName === 'string' ? req.body.notebookName.trim() : '';
    const runtimeId = typeof req.body?.runtimeId === 'string' ? req.body.runtimeId.trim() : '';
    const cellIndex = Number(req.body?.cellIndex);
    const totalCells = Math.max(1, Math.min(200, Number(req.body?.totalCells) || cellIndex || 1));
    const code = typeof req.body?.code === 'string' ? req.body.code : '';

    if (!notebookId || !notebookName) {
      res.status(400).json({ error: 'notebookId and notebookName are required.' });
      return;
    }
    if (!Number.isInteger(cellIndex) || cellIndex < 1 || cellIndex > 200) {
      res.status(400).json({ error: 'Valid cellIndex (1–200) is required.' });
      return;
    }
    if (!code.trim()) {
      res.status(400).json({ error: `Cell ${cellIndex} is empty.` });
      return;
    }

    let envVars: Record<string, string>;
    try {
      envVars = validateEnvMap(req.body?.env);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid environment variables.' });
      return;
    }

    if (activeExecutions.has(notebookId)) {
      res.status(409).json({
        error: `Notebook "${notebookName}" already has a cell running. Stop it first before starting Cell ${cellIndex}.`,
      });
      return;
    }

    let session: RuntimeSession | undefined;
    if (!runtimeId || runtimeId.startsWith('auto:')) {
      const requestedAcc = runtimeId.startsWith('auto:') ? runtimeId.slice(5) : 'CPU';
      const acc: AcceleratorType = VALID_ACCELERATORS.has(requestedAcc)
        ? (requestedAcc as AcceleratorType)
        : 'CPU';
      const autoName = `colab-${acc.toLowerCase().replace(/[^a-z0-9]/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
      try {
        session = await provisionColabRuntime(autoName, acc);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to provision Colab runtime.';
        res.status(502).json({ error: msg });
        return;
      }
    } else {
      session = runtimes.get(runtimeId);
    }

    if (!session || session.status === 'stopped') {
      res.status(400).json({ error: 'Select an active Colab runtime before running a cell.' });
      return;
    }
    if (session.status === 'provisioning') {
      res.status(409).json({ error: `Runtime "${session.name}" is still provisioning.` });
      return;
    }
    if (session.status === 'busy' && session.activeNotebookId !== notebookId) {
      res.status(409).json({
        error: `Runtime "${session.name}" is currently running "${session.activeNotebookName}".`,
      });
      return;
    }

    const startedAt = new Date().toISOString();
    const existingRun = runs.get(notebookId);
    const cellStates: Record<number, CellExecutionState> = {
      ...(existingRun?.cellStates ?? {}),
      [cellIndex]: {
        index: cellIndex,
        status: 'running',
        startedAt,
        endedAt: null,
        exitCode: null,
        errorMessage: null,
      },
    };

    const runState: NotebookRunState = {
      notebookId,
      notebookName,
      runtimeId: session.id,
      status: 'running',
      mode: 'cell',
      startedAt,
      currentCell: cellIndex,
      totalCells: Math.max(totalCells, existingRun?.totalCells ?? 0, cellIndex),
      runningCellIndex: cellIndex,
      cellStates,
    };

    const envKeys = Object.keys(envVars);
    const historyEntry: RunHistoryEntry = {
      runId: crypto.randomUUID(),
      notebookId,
      notebookName: `${notebookName} (Cell ${cellIndex}/${runState.totalCells})`,
      runtimeId: session.id,
      runtimeName: session.name,
      accelerator: session.accelerator,
      status: 'running',
      startedAt,
      endedAt: null,
      currentCell: cellIndex,
      totalCells: runState.totalCells,
      envKeys,
      packages: [],
      mountDrive: false,
      exitCode: null,
      errorMessage: null,
    };

    runs.set(notebookId, runState);
    session.status = 'busy';
    session.activeNotebookId = notebookId;
    session.activeNotebookName = `${notebookName} · Cell ${cellIndex}`;

    const cmdPreview = buildCliCommandPreview('exec', session.name);
    bridgeInfo.lastCommand = `${cmdPreview} (cell ${cellIndex}/${runState.totalCells})`;

    broadcastEvent('bridge', { ...bridgeInfo });
    broadcastEvent('runtime', session);
    broadcastEvent('run', runState);
    recordRunHistory(historyEntry);

    appendLog('cli', `$ ${cmdPreview} — Cell ${cellIndex}/${runState.totalCells} of "${notebookName}"`, {
      runtimeId: session.id,
      runtimeName: session.name,
      notebookId,
      notebookName,
      cellIndex,
    });

    const hasUserdataShimCell = envKeys.length > 0;
    const userdataShimCode = [
      'import os as _cc_os',
      'try:',
      '    import google.colab.userdata as _cc_ud',
      "    _cc_orig_get = getattr(_cc_ud, '_cc_orig_get', _cc_ud.get)",
      '    _cc_ud._cc_orig_get = _cc_orig_get',
      '    def _cc_userdata_get(key):',
      '        if key in _cc_os.environ:',
      '            return _cc_os.environ[key]',
      "        if hasattr(_cc_ud, 'SecretNotFoundError'):",
      '            raise _cc_ud.SecretNotFoundError(key)',
      '        return _cc_orig_get(key)',
      '    _cc_ud.get = _cc_userdata_get',
      'except Exception:',
      '    pass',
    ].join('\n');

    const nbCellsToRun = hasUserdataShimCell ? [userdataShimCode, code] : [code];
    const tmpNbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colabcontrol-cell-'));
    fs.chmodSync(tmpNbDir, 0o700);
    const tmpNbPath = path.join(tmpNbDir, 'cell.ipynb');
    const nbPayload = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
        language_info: { name: 'python' },
      },
      cells: nbCellsToRun.map((source, idx) => ({
        cell_type: 'code',
        id: `cell-${idx + 1}`,
        execution_count: null,
        metadata: {},
        outputs: [],
        source,
      })),
    };
    fs.writeFileSync(tmpNbPath, JSON.stringify(nbPayload), { mode: 0o600 });

    const cleanupTmpNbDir = () => {
      try {
        fs.rmSync(tmpNbDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    };

    let aborted = false;
    const execArgs = ['exec', '-s', session.name, '-f', tmpNbPath, '--timeout', '0'];
    for (const k of envKeys) {
      execArgs.push('--env', `${k}=${envVars[k]}`);
    }

    const activeSession = session;
    const { child } = spawnColabCli(execArgs);

    activeExecutions.set(notebookId, {
      abort: () => {
        aborted = true;
        child.kill('SIGINT');
        setTimeout(() => {
          if (!child.killed) {
            child.kill('SIGTERM');
          }
        }, 600);
      },
    });

    let sessionLost = false;
    child.stdout.on('data', (chunk: Buffer) => {
      const lines = stripAnsi(chunk.toString('utf8'))
        .split(/\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.trim().length > 0);
      for (const rawLine of lines) {
        if (
          rawLine.includes('Saving notebook with outputs to') ||
          rawLine.includes("Parsing notebook '") ||
          /\[colab\] Executing cell \d+\/\d+/.test(rawLine)
        ) {
          continue;
        }
        if (
          (rawLine.includes("[colab] Session '") && rawLine.includes('not found.')) ||
          rawLine.includes('appears to be lost')
        ) {
          sessionLost = true;
        }
        appendLog('stdout', rawLine, {
          runtimeId: activeSession.id,
          runtimeName: activeSession.name,
          notebookId,
          notebookName,
          cellIndex,
        });
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const lines = stripAnsi(chunk.toString('utf8'))
        .split(/\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.trim().length > 0);
      for (const line of lines) {
        appendLog('error', line, {
          runtimeId: activeSession.id,
          runtimeName: activeSession.name,
          notebookId,
          notebookName,
          cellIndex,
        });
      }
    });

    child.on('error', (err) => {
      cleanupTmpNbDir();
      activeExecutions.delete(notebookId);
      if (activeSession.activeNotebookId === notebookId && runtimes.has(activeSession.id)) {
        activeSession.activeNotebookId = null;
        activeSession.activeNotebookName = null;
        if (activeSession.status !== 'stopped') activeSession.status = 'ready';
        broadcastEvent('runtime', activeSession);
      }
      if (!aborted) {
        const endedAt = new Date().toISOString();
        runState.status = 'error';
        runState.runningCellIndex = null;
        if (runState.cellStates) {
          runState.cellStates[cellIndex] = {
            index: cellIndex,
            status: 'error',
            startedAt,
            endedAt,
            exitCode: 1,
            errorMessage: err.message,
          };
        }
        broadcastEvent('run', runState);
        historyEntry.status = 'error';
        historyEntry.endedAt = endedAt;
        historyEntry.errorMessage = err.message;
        recordRunHistory(historyEntry);
        appendLog('error', `Cell ${cellIndex} error: ${err.message}`, {
          runtimeId: activeSession.id,
          runtimeName: activeSession.name,
          notebookId,
          notebookName,
          cellIndex,
        });
      }
    });

    child.on('close', (code) => {
      cleanupTmpNbDir();
      activeExecutions.delete(notebookId);
      if (sessionLost) {
        runtimes.delete(activeSession.id);
        telemetryHistory.delete(activeSession.id);
        broadcastEvent('runtime_deleted', { id: activeSession.id });
      } else if (activeSession.activeNotebookId === notebookId && runtimes.has(activeSession.id)) {
        activeSession.activeNotebookId = null;
        activeSession.activeNotebookName = null;
        if (activeSession.status !== 'stopped') activeSession.status = 'ready';
        broadcastEvent('runtime', activeSession);
      }
      if (aborted) return;
      const endedAt = new Date().toISOString();
      const succeeded = code === 0;
      runState.status = succeeded ? 'completed' : 'error';
      runState.runningCellIndex = null;
      if (runState.cellStates) {
        runState.cellStates[cellIndex] = {
          index: cellIndex,
          status: succeeded ? 'completed' : 'error',
          startedAt,
          endedAt,
          exitCode: code,
          errorMessage: succeeded ? null : `Exited with code ${code ?? 'unknown'}`,
        };
      }
      broadcastEvent('run', runState);
      historyEntry.status = runState.status;
      historyEntry.endedAt = endedAt;
      historyEntry.exitCode = code;
      historyEntry.errorMessage = succeeded ? null : `Exited with code ${code ?? 'unknown'}`;
      recordRunHistory(historyEntry);
      appendLog(
        succeeded ? 'info' : 'error',
        succeeded
          ? `Finished Cell ${cellIndex}/${runState.totalCells} of "${notebookName}" (exit code 0).`
          : `Cell ${cellIndex}/${runState.totalCells} of "${notebookName}" exited with code ${code ?? 'unknown'}.`,
        {
          runtimeId: activeSession.id,
          runtimeName: activeSession.name,
          notebookId,
          notebookName,
          cellIndex,
        }
      );
    });

    res.json({ ok: true, run: runState, runtime: activeSession });
  });

  // Stop only the currently running cell/execution while keeping the Colab runtime connected
  app.post('/api/colab/notebooks/cell/stop', (req: Request, res: Response) => {
    const notebookId = typeof req.body?.notebookId === 'string' ? req.body.notebookId.trim() : '';
    const requestedCell = Number(req.body?.cellIndex);
    if (!notebookId) {
      res.status(400).json({ error: 'notebookId is required.' });
      return;
    }

    const handle = activeExecutions.get(notebookId);
    handle?.abort();
    activeExecutions.delete(notebookId);

    const run = runs.get(notebookId);
    const session = run ? runtimes.get(run.runtimeId) : undefined;
    const targetCell =
      Number.isInteger(requestedCell) && requestedCell > 0
        ? requestedCell
        : (run?.runningCellIndex ?? run?.currentCell ?? null);

    if (run) {
      const endedAt = new Date().toISOString();
      run.status = 'idle';
      run.runningCellIndex = null;
      if (run.cellStates) {
        if (targetCell && run.cellStates[targetCell]) {
          run.cellStates[targetCell] = {
            ...run.cellStates[targetCell],
            status: 'stopped',
            endedAt,
          };
        }
        for (const key of Object.keys(run.cellStates)) {
          const idx = Number(key);
          if (run.cellStates[idx]?.status === 'queued') {
            run.cellStates[idx] = { ...run.cellStates[idx], status: 'idle' };
          }
        }
      }
      broadcastEvent('run', run);
      finalizeRunningHistoryForNotebook(notebookId, 'idle');
      appendLog(
        'warning',
        targetCell
          ? `Stopped Cell ${targetCell} of "${run.notebookName}" (runtime kept active).`
          : `Stopped active cell of "${run.notebookName}" (runtime kept active).`,
        {
          runtimeId: run.runtimeId,
          runtimeName: session?.name ?? null,
          notebookId: run.notebookId,
          notebookName: run.notebookName,
          cellIndex: targetCell,
        }
      );
    }

    if (session && session.activeNotebookId === notebookId && session.status !== 'stopped') {
      session.activeNotebookId = null;
      session.activeNotebookName = null;
      session.status = 'ready';
      broadcastEvent('runtime', session);
    }

    res.json({ ok: true, stoppedCell: targetCell, run: run ?? null });
  });

  // Stop Notebook Execution & Disconnect/Delete its Runtime
  app.post('/api/colab/notebooks/stop', async (req: Request, res: Response) => {
    const notebookId = typeof req.body?.notebookId === 'string' ? req.body.notebookId.trim() : '';
    if (!notebookId) {
      res.status(400).json({ error: 'notebookId is required.' });
      return;
    }

    const handle = activeExecutions.get(notebookId);
    handle?.abort();
    activeExecutions.delete(notebookId);

    const run = runs.get(notebookId);
    const session = run ? runtimes.get(run.runtimeId) : undefined;
    if (run) {
      const endedAt = new Date().toISOString();
      const activeIdx = run.runningCellIndex ?? run.currentCell ?? null;
      run.status = 'idle';
      run.runningCellIndex = null;
      if (run.cellStates) {
        if (activeIdx && run.cellStates[activeIdx]?.status === 'running') {
          run.cellStates[activeIdx] = {
            ...run.cellStates[activeIdx],
            status: 'stopped',
            endedAt,
          };
        }
        for (const key of Object.keys(run.cellStates)) {
          const idx = Number(key);
          if (run.cellStates[idx]?.status === 'queued') {
            run.cellStates[idx] = { ...run.cellStates[idx], status: 'idle' };
          }
        }
      }
      broadcastEvent('run', run);
      finalizeRunningHistoryForNotebook(notebookId, 'idle');
      appendLog('warning', `Stopped execution of "${run.notebookName}".`, {
        runtimeId: run.runtimeId,
        runtimeName: session?.name ?? null,
        notebookId: run.notebookId,
        notebookName: run.notebookName,
        cellIndex: activeIdx,
      });
    }

    if (session) {
      try {
        await disconnectAndDeleteRuntime(session);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to disconnect runtime.';
        res.status(502).json({ error: msg });
        return;
      }
    }

    res.json({ ok: true, deletedRuntimeId: session?.id ?? null });
  });

  // Clear finished run history
  app.delete('/api/colab/runs', (_req: Request, res: Response) => {
    for (let i = runHistory.length - 1; i >= 0; i--) {
      if (runHistory[i].status !== 'running') {
        runHistory.splice(i, 1);
      }
    }
    broadcastEvent('runs_cleared', { timestamp: new Date().toISOString() });
    res.json({ ok: true });
  });

  // Clear Logs
  app.delete('/api/colab/logs', (_req: Request, res: Response) => {
    logs.length = 0;
    broadcastEvent('logs_cleared', { timestamp: new Date().toISOString() });
    res.json({ ok: true });
  });

  // GitHub Inspect
  app.post('/api/github/inspect', async (req: Request, res: Response) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!rawUrl) {
      res.status(400).json({ error: 'Paste a GitHub notebook or repository URL.' });
      return;
    }

    try {
      const target = validateAndParseGitHubUrl(rawUrl);
      if (target.kind === 'raw_file') {
        res.json({
          kind: 'file',
          repoLabel: target.repoLabel,
          files: [
            {
              name: target.fileName,
              path: target.fileName,
              rawUrl: target.rawUrl,
              blobUrl: target.blobUrl,
            },
          ],
        });
        return;
      }

      let branch = target.branch;
      if (!branch) {
        const repoRes = await fetch(
          `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`,
          {
            headers: {
              'User-Agent': 'ColabControl-Dashboard',
              Accept: 'application/vnd.github+json',
            },
            redirect: 'error',
          }
        );
        if (!repoRes.ok) {
          throw new Error(`Could not access GitHub repository (HTTP ${repoRes.status}).`);
        }
        const repoJson = (await repoRes.json()) as { default_branch?: string };
        branch = repoJson.default_branch || 'main';
      }

      const treeRes = await fetch(
        `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
        {
          headers: {
            'User-Agent': 'ColabControl-Dashboard',
            Accept: 'application/vnd.github+json',
          },
          redirect: 'error',
        }
      );

      if (!treeRes.ok) {
        throw new Error(`Could not list repository files (HTTP ${treeRes.status}).`);
      }

      const treeJson = (await treeRes.json()) as {
        tree?: Array<{ path?: string; type?: string; size?: number }>;
      };

      const prefix = target.subpath ? `${target.subpath.replace(/\/+$/, '')}/` : '';
      const files: GitHubDiscoveredFile[] = (treeJson.tree ?? [])
        .filter((item) => {
          if (item.type !== 'blob' || !item.path) return false;
          if (!item.path.toLowerCase().endsWith('.ipynb')) return false;
          if (prefix && !item.path.startsWith(prefix)) return false;
          return true;
        })
        .slice(0, 60)
        .map((item) => {
          const itemPath = item.path!;
          const encodedPath = itemPath.split('/').map(encodeURIComponent).join('/');
          return {
            name: itemPath.split('/').pop() || itemPath,
            path: itemPath,
            rawUrl: `https://raw.githubusercontent.com/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/${encodeURIComponent(branch!)}/${encodedPath}`,
            blobUrl: `https://github.com/${target.owner}/${target.repo}/blob/${branch}/${itemPath}`,
            size: item.size,
          };
        });

      res.json({
        kind: 'repo',
        repoLabel: `${target.repoLabel} (${branch})`,
        files,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to inspect GitHub URL.';
      res.status(400).json({ error: msg });
    }
  });

  // GitHub Fetch validated .ipynb payload
  app.post('/api/github/fetch', async (req: Request, res: Response) => {
    const rawUrl = typeof req.body?.rawUrl === 'string' ? req.body.rawUrl.trim() : '';
    if (!rawUrl) {
      res.status(400).json({ error: 'rawUrl is required.' });
      return;
    }

    try {
      const parsed = validateAndParseGitHubUrl(rawUrl);
      if (parsed.kind !== 'raw_file') {
        res.status(400).json({ error: 'Provide a direct .ipynb GitHub URL.' });
        return;
      }

      const fetched = await fetchValidatedNotebookFromRawUrl(parsed.rawUrl);
      appendLog('info', `Fetched "${parsed.fileName}" from GitHub (${fetched.cellCount} cells).`);

      res.json({
        fileName: parsed.fileName,
        rawUrl: parsed.rawUrl,
        blobUrl: parsed.blobUrl,
        cellCount: fetched.cellCount,
        codeCells: fetched.codeCells,
        sizeBytes: fetched.sizeBytes,
        rawJson: fetched.rawJson,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to fetch notebook from GitHub.';
      res.status(400).json({ error: msg });
    }
  });

  // =========================================================================
  // Model Context Protocol (MCP) Server — Streamable HTTP (JSON-RPC 2.0)
  // =========================================================================
  const MCP_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];
  const MCP_VALID_SCOPES: McpScope[] = ['read', 'runtime', 'execute'];
  const MAX_MCP_ACTIVITY = 150;
  const MAX_MCP_CODE_BYTES = 128 * 1024;
  const MAX_MCP_OUTPUT_BYTES = 24 * 1024;

  interface StoredMcpToken {
    id: string;
    name: string;
    prefix: string;
    hash: Buffer;
    scopes: McpScope[];
    createdAt: string;
    lastUsedAt: string | null;
    callCount: number;
    source: 'dashboard' | 'oauth';
    expiresAt: number | null;
  }

  interface StoredOAuthClient {
    clientId: string;
    clientSecretHash: Buffer | null;
    clientName: string;
    redirectUris: string[];
    tokenEndpointAuthMethod: 'none' | 'client_secret_post';
    createdAt: number;
  }

  interface StoredOAuthCode {
    codeHash: Buffer;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    scopes: McpScope[];
    clientName: string;
    expiresAt: number;
  }

  const MAX_OAUTH_CLIENTS = 100;
  const MAX_OAUTH_CODES = 200;
  const OAUTH_CODE_TTL_MS = 5 * 60 * 1000;
  const OAUTH_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
  const oauthClients = new Map<string, StoredOAuthClient>();
  const oauthCodes = new Map<string, StoredOAuthCode>();

  let mcpEnabled = true;
  let mcpTotalCalls = 0;
  const mcpDisabledTools = new Set<string>();
  const mcpTokens = new Map<string, StoredMcpToken>();
  const mcpActivity: McpActivityEntry[] = [];
  let envTokenCallCount = 0;
  let envTokenLastUsedAt: string | null = null;
  const mcpSessions = new Map<string, { createdAt: string; tokenId: string }>();

  interface SyncedNotebookConfig {
    inheritGlobalEnv: boolean;
    mountDrive: boolean;
    packages: string[];
    preferredRuntime?: string;
  }

  interface SyncedGithubNotebook {
    id: string;
    name: string;
    githubUrl?: string;
    cellCount?: number;
    sizeBytes: number;
    modifiedTime: string;
    webViewLink: string;
    codeCells?: string[];
  }

  const MAX_SYNCED_GITHUB_NOTEBOOKS = 100;
  const MAX_SYNCED_CELLS_PER_NB = 200;
  const MAX_SYNCED_CELL_BYTES = 512 * 1024;

  // In-memory workspace state synced from the dashboard so MCP agents / ChatGPT can inspect & manage
  // notebooks and env vars. Secret env VALUES are never returned in API/MCP responses or logged.
  let syncedGlobalEnvs = new Map<string, string>();
  const syncedNotebookEnvs = new Map<string, Record<string, string>>();
  const syncedNotebookConfigs = new Map<string, SyncedNotebookConfig>();
  let syncedGithubNotebooks: SyncedGithubNotebook[] = [];

  function resolveLatestDriveSession(): { sid: string; token: string; email: string | null } | null {
    const now = Date.now();
    let bestSid: string | null = null;
    let bestRecord: DriveSessionRecord | null = null;
    for (const [sid, record] of driveSessions.entries()) {
      if (now >= record.expiresAt) {
        driveSessions.delete(sid);
        continue;
      }
      if (!bestRecord || record.expiresAt > bestRecord.expiresAt) {
        bestSid = sid;
        bestRecord = record;
      }
    }
    if (!bestSid || !bestRecord) return null;
    return { sid: bestSid, token: bestRecord.accessToken, email: bestRecord.email };
  }

  interface DriveNotebookSummary {
    id: string;
    name: string;
    source: 'drive';
    modifiedTime: string;
    sizeBytes: number;
    webViewLink: string;
  }

  async function fetchDriveNotebooksList(session: {
    sid: string;
    token: string;
  }): Promise<DriveNotebookSummary[]> {
    const query = encodeURIComponent(
      "(name contains '.ipynb' or mimeType = 'application/vnd.google.colaboratory') and trashed = false"
    );
    const fields = encodeURIComponent('files(id,name,modifiedTime,size,webViewLink,mimeType)');
    const driveRes = await fetch(
      `${DRIVE_API}/files?q=${query}&orderBy=modifiedTime%20desc&pageSize=100&fields=${fields}`,
      { headers: { Authorization: `Bearer ${session.token}` } }
    );
    if (driveRes.status === 401) {
      driveSessions.delete(session.sid);
      throw new Error('Google Drive session expired. Reconnect Google Drive in ColabControl.');
    }
    if (!driveRes.ok) {
      throw new Error(await parseGoogleDriveError(driveRes));
    }
    const data = (await driveRes.json()) as {
      files?: Array<{
        id: string;
        name: string;
        modifiedTime?: string;
        size?: string;
      }>;
    };
    return (data.files ?? []).map((f) => ({
      id: f.id,
      name: f.name,
      source: 'drive' as const,
      modifiedTime: f.modifiedTime || new Date().toISOString(),
      sizeBytes: Number(f.size ?? 0),
      webViewLink: `https://colab.research.google.com/drive/${encodeURIComponent(f.id)}`,
    }));
  }

  async function fetchDriveNotebookCodeCells(
    session: { sid: string; token: string },
    fileId: string
  ): Promise<{ cellCount: number; codeCells: string[] }> {
    if (!DRIVE_FILE_ID_REGEX.test(fileId)) {
      throw new Error('Invalid Google Drive file ID.');
    }
    const driveRes = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    if (driveRes.status === 401) {
      driveSessions.delete(session.sid);
      throw new Error('Google Drive session expired. Reconnect Google Drive in ColabControl.');
    }
    if (!driveRes.ok) {
      throw new Error(await parseGoogleDriveError(driveRes));
    }
    const text = await driveRes.text();
    let parsed: { cells?: Array<{ cell_type?: string; source?: string | string[] }> };
    try {
      parsed = JSON.parse(text) as {
        cells?: Array<{ cell_type?: string; source?: string | string[] }>;
      };
    } catch {
      throw new Error('Unable to parse notebook JSON from Google Drive.');
    }
    const cells = Array.isArray(parsed?.cells) ? parsed.cells : [];
    const codeCells: string[] = [];
    for (const cell of cells) {
      if (cell.cell_type === 'code') {
        const src = Array.isArray(cell.source) ? cell.source.join('') : String(cell.source ?? '');
        if (src.trim()) codeCells.push(src);
      }
    }
    return { cellCount: cells.length, codeCells };
  }

  function findNotebookMatch<T extends { id: string; name: string }>(
    list: T[],
    query: string
  ): T | undefined {
    const trimmed = query.trim();
    if (!trimmed) return undefined;
    const exactId = list.find((n) => n.id === trimmed);
    if (exactId) return exactId;
    const lower = trimmed.toLowerCase();
    const lowerNoExt = lower.endsWith('.ipynb') ? lower.slice(0, -6) : lower;
    const exactName = list.find((n) => {
      const nl = n.name.toLowerCase();
      return nl === lower || (nl.endsWith('.ipynb') ? nl.slice(0, -6) : nl) === lowerNoExt;
    });
    if (exactName) return exactName;
    return list.find((n) => n.name.toLowerCase().includes(lowerNoExt));
  }

  function getNotebookConfigOrDefault(notebookId: string): SyncedNotebookConfig {
    const existing = syncedNotebookConfigs.get(notebookId);
    if (existing) {
      return {
        inheritGlobalEnv: existing.inheritGlobalEnv,
        mountDrive: existing.mountDrive,
        packages: [...existing.packages],
        preferredRuntime: existing.preferredRuntime,
      };
    }
    return { inheritGlobalEnv: true, mountDrive: false, packages: [] };
  }

  function toJupyterSourceLines(text: string): string[] {
    if (!text) return [];
    const normalized = text.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    return lines.map((line, i) => (i < lines.length - 1 ? `${line}\n` : line));
  }

  interface NormalizedNotebookCell {
    cell_type: 'code' | 'markdown';
    source: string;
  }

  const MAX_DRIVE_NB_CELLS = 200;
  const MAX_DRIVE_NB_BYTES = 2 * 1024 * 1024;

  function normalizeNotebookCellsInput(
    rawCells: unknown,
    rawCode: unknown,
    defaultEmptyCell = true
  ): NormalizedNotebookCell[] {
    const out: NormalizedNotebookCell[] = [];
    if (Array.isArray(rawCells)) {
      if (rawCells.length > MAX_DRIVE_NB_CELLS) {
        throw new Error(`Maximum of ${MAX_DRIVE_NB_CELLS} cells allowed per notebook.`);
      }
      for (const item of rawCells) {
        if (typeof item === 'string') {
          out.push({ cell_type: 'code', source: item });
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          const cellType = rec.cell_type === 'markdown' ? 'markdown' : 'code';
          const source =
            typeof rec.source === 'string'
              ? rec.source
              : Array.isArray(rec.source)
                ? rec.source.filter((s): s is string => typeof s === 'string').join('')
                : '';
          out.push({ cell_type: cellType, source });
        } else {
          throw new Error('Each cell must be a code string or { cell_type, source } object.');
        }
      }
    } else if (rawCells !== undefined && rawCells !== null) {
      throw new Error('cells must be an array of code strings or { cell_type, source } objects.');
    } else if (typeof rawCode === 'string') {
      out.push({ cell_type: 'code', source: rawCode });
    }
    if (out.length === 0 && defaultEmptyCell) {
      out.push({ cell_type: 'code', source: '' });
    }
    const approxBytes = out.reduce((sum, c) => sum + Buffer.byteLength(c.source, 'utf8'), 0);
    if (approxBytes > MAX_DRIVE_NB_BYTES) {
      throw new Error('Notebook content exceeds the 2 MB size limit.');
    }
    return out;
  }

  function buildIpynbJson(cells: NormalizedNotebookCell[]): string {
    const payload = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: {
          display_name: 'Python 3',
          language: 'python',
          name: 'python3',
        },
        language_info: {
          name: 'python',
          file_extension: '.py',
          mimetype: 'text/x-python',
        },
      },
      cells: cells.map((cell, idx) => ({
        cell_type: cell.cell_type,
        id: `cc-cell-${idx + 1}-${crypto.randomBytes(3).toString('hex')}`,
        metadata: {},
        ...(cell.cell_type === 'code' ? { execution_count: null, outputs: [] } : {}),
        source: toJupyterSourceLines(cell.source),
      })),
    };
    return JSON.stringify(payload, null, 2);
  }

  function sanitizeDriveNotebookName(rawName: string): string {
    const cleaned = rawName
      .trim()
      .replace(/[\\/]+/g, '_')
      .replace(/[\u0000-\u001f\u007f]+/g, '')
      .slice(0, 120);
    if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned === '.ipynb') {
      throw new Error('Provide a valid notebook filename (e.g. "analysis.ipynb").');
    }
    return cleaned.toLowerCase().endsWith('.ipynb') ? cleaned : `${cleaned}.ipynb`;
  }

  async function saveNotebookToDriveWithSession(
    session: { sid: string; token: string },
    opts: { fileName: string; rawJson: string; overwriteFileId?: string }
  ): Promise<DriveNotebookSummary> {
    const safeName = sanitizeDriveNotebookName(opts.fileName);
    if (opts.overwriteFileId) {
      if (!DRIVE_FILE_ID_REGEX.test(opts.overwriteFileId)) {
        throw new Error('Invalid Google Drive file ID.');
      }
      const updateRes = await fetch(
        `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(opts.overwriteFileId)}?uploadType=media&fields=id,name,modifiedTime,size`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${session.token}`,
            'Content-Type': 'application/x-ipynb+json',
          },
          body: opts.rawJson,
        }
      );
      if (updateRes.status === 401) {
        driveSessions.delete(session.sid);
        throw new Error('Google Drive session expired. Reconnect Google Drive in ColabControl.');
      }
      if (!updateRes.ok) {
        throw new Error(await parseGoogleDriveError(updateRes));
      }
      const updated = (await updateRes.json()) as {
        id: string;
        name: string;
        modifiedTime?: string;
        size?: string;
      };
      return {
        id: updated.id,
        name: updated.name,
        source: 'drive',
        modifiedTime: updated.modifiedTime || new Date().toISOString(),
        sizeBytes: Number(updated.size ?? Buffer.byteLength(opts.rawJson, 'utf8')),
        webViewLink: `https://colab.research.google.com/drive/${encodeURIComponent(updated.id)}`,
      };
    }

    // Find or create "Colab Notebooks" folder
    let folderId: string | null = null;
    const folderQuery = encodeURIComponent(
      "name = 'Colab Notebooks' and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
    );
    const searchRes = await fetch(
      `${DRIVE_API}/files?q=${folderQuery}&fields=files(id)&pageSize=1`,
      { headers: { Authorization: `Bearer ${session.token}` } }
    );
    if (searchRes.status === 401) {
      driveSessions.delete(session.sid);
      throw new Error('Google Drive session expired. Reconnect Google Drive in ColabControl.');
    }
    if (searchRes.ok) {
      const found = (await searchRes.json()) as { files?: Array<{ id: string }> };
      folderId = found.files?.[0]?.id ?? null;
    }
    if (!folderId) {
      const createFolderRes = await fetch(`${DRIVE_API}/files?fields=id`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Colab Notebooks',
          mimeType: 'application/vnd.google-apps.folder',
        }),
      });
      if (createFolderRes.status === 401) {
        driveSessions.delete(session.sid);
        throw new Error('Google Drive session expired. Reconnect Google Drive in ColabControl.');
      }
      if (!createFolderRes.ok) {
        throw new Error(await parseGoogleDriveError(createFolderRes));
      }
      const createdFolder = (await createFolderRes.json()) as { id: string };
      folderId = createdFolder.id;
    }

    const boundary = `colabcontrol_${crypto.randomBytes(8).toString('hex')}`;
    const metadata = {
      name: safeName,
      mimeType: 'application/x-ipynb+json',
      parents: [folderId],
    };
    const multipartBody = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(metadata),
      `--${boundary}`,
      'Content-Type: application/x-ipynb+json',
      '',
      opts.rawJson,
      `--${boundary}--`,
    ].join('\r\n');

    const uploadRes = await fetch(
      `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,name,modifiedTime,size`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.token}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body: multipartBody,
      }
    );
    if (uploadRes.status === 401) {
      driveSessions.delete(session.sid);
      throw new Error('Google Drive session expired. Reconnect Google Drive in ColabControl.');
    }
    if (!uploadRes.ok) {
      throw new Error(await parseGoogleDriveError(uploadRes));
    }
    const created = (await uploadRes.json()) as {
      id: string;
      name: string;
      modifiedTime?: string;
      size?: string;
    };
    return {
      id: created.id,
      name: created.name,
      source: 'drive',
      modifiedTime: created.modifiedTime || new Date().toISOString(),
      sizeBytes: Number(created.size ?? Buffer.byteLength(opts.rawJson, 'utf8')),
      webViewLink: `https://colab.research.google.com/drive/${encodeURIComponent(created.id)}`,
    };
  }

  async function fetchDriveNotebookAllCells(
    session: { sid: string; token: string },
    fileId: string
  ): Promise<NormalizedNotebookCell[]> {
    if (!DRIVE_FILE_ID_REGEX.test(fileId)) {
      throw new Error('Invalid Google Drive file ID.');
    }
    const driveRes = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    if (driveRes.status === 401) {
      driveSessions.delete(session.sid);
      throw new Error('Google Drive session expired. Reconnect Google Drive in ColabControl.');
    }
    if (!driveRes.ok) {
      throw new Error(await parseGoogleDriveError(driveRes));
    }
    const text = await driveRes.text();
    let parsed: { cells?: Array<{ cell_type?: string; source?: string | string[] }> };
    try {
      parsed = JSON.parse(text) as {
        cells?: Array<{ cell_type?: string; source?: string | string[] }>;
      };
    } catch {
      throw new Error('Unable to parse notebook JSON from Google Drive.');
    }
    const rawCells = Array.isArray(parsed?.cells) ? parsed.cells : [];
    const out: NormalizedNotebookCell[] = [];
    for (const cell of rawCells) {
      const cellType = cell.cell_type === 'markdown' ? 'markdown' : 'code';
      if (cell.cell_type !== 'code' && cell.cell_type !== 'markdown') continue;
      const src = Array.isArray(cell.source) ? cell.source.join('') : String(cell.source ?? '');
      out.push({ cell_type: cellType, source: src });
    }
    return out;
  }

  function resolveEffectiveNotebookEnv(
    notebookId?: string,
    overrideEnv?: Record<string, string>,
    inheritGlobalOverride?: boolean,
    runtimeId?: string
  ): {
    env: Record<string, string>;
    globalKeys: string[];
    runtimeKeys: string[];
    notebookKeys: string[];
    overrideKeys: string[];
    effectiveKeys: string[];
    config: SyncedNotebookConfig;
  } {
    const config = notebookId
      ? getNotebookConfigOrDefault(notebookId)
      : { inheritGlobalEnv: true, mountDrive: false, packages: [] };
    const rtConfig = runtimeId ? syncedRuntimeConfigs.get(runtimeId) : undefined;
    const shouldInherit =
      inheritGlobalOverride ??
      (config.inheritGlobalEnv && (rtConfig ? rtConfig.inheritGlobalEnv : true));
    const env: Record<string, string> = {};
    const globalKeys = Array.from(syncedGlobalEnvs.keys());
    if (shouldInherit) {
      for (const [k, v] of syncedGlobalEnvs.entries()) {
        env[k] = v;
      }
    }
    const rtMap = runtimeId ? syncedRuntimeEnvs.get(runtimeId) : undefined;
    const runtimeKeys = rtMap ? Object.keys(rtMap) : [];
    if (rtMap) {
      for (const [k, v] of Object.entries(rtMap)) {
        env[k] = v;
      }
    }
    const nbMap = notebookId ? syncedNotebookEnvs.get(notebookId) : undefined;
    const notebookKeys = nbMap ? Object.keys(nbMap) : [];
    if (nbMap) {
      for (const [k, v] of Object.entries(nbMap)) {
        env[k] = v;
      }
    }
    const overrideKeys = overrideEnv ? Object.keys(overrideEnv) : [];
    if (overrideEnv) {
      for (const [k, v] of Object.entries(overrideEnv)) {
        env[k] = v;
      }
    }
    return {
      env,
      globalKeys,
      runtimeKeys,
      notebookKeys,
      overrideKeys,
      effectiveKeys: Object.keys(env),
      config,
    };
  }

  function buildNotebookEnvKeysOnly(notebookId: string) {
    const resolved = resolveEffectiveNotebookEnv(notebookId);
    return {
      notebookId,
      notebookEnvKeys: resolved.notebookKeys,
      notebookEnvCount: resolved.notebookKeys.length,
      globalEnvKeys: resolved.globalKeys,
      globalEnvCount: resolved.globalKeys.length,
      effectiveEnvKeys: resolved.effectiveKeys,
      effectiveEnvCount: resolved.effectiveKeys.length,
      inheritGlobalEnv: resolved.config.inheritGlobalEnv,
      mountDrive: resolved.config.mountDrive,
      packages: resolved.config.packages,
      preferredRuntime: resolved.config.preferredRuntime ?? null,
    };
  }

  function resolveRuntimeForExecution(
    runtimeArg?: string,
    preferredRuntime?: string
  ): RuntimeSession {
    const trimmed = typeof runtimeArg === 'string' ? runtimeArg.trim() : '';
    if (trimmed) {
      const found = findActiveRuntime(trimmed);
      if (!found) {
        throw new Error(
          `Active runtime "${trimmed}" not found. Call list_runtimes or create_runtime first.`
        );
      }
      if (found.status === 'busy') {
        throw new Error(`Runtime "${found.name}" is currently busy.`);
      }
      return found;
    }
    if (preferredRuntime) {
      const pref = findActiveRuntime(preferredRuntime);
      if (pref && pref.status === 'ready') return pref;
    }
    for (const rt of runtimes.values()) {
      if (rt.status === 'ready') return rt;
    }
    const anyActive = Array.from(runtimes.values()).some((rt) => rt.status !== 'stopped');
    throw new Error(
      anyActive
        ? 'All active runtimes are currently busy. Wait for a job to finish or create another runtime.'
        : 'No active Colab runtime found. Call create_runtime first.'
    );
  }

  async function resolveNotebookTarget(args: Record<string, unknown>): Promise<{
    id: string;
    name: string;
    source: 'drive' | 'github';
    codeCells: string[];
    totalCellCount: number;
    webViewLink: string;
    githubUrl?: string;
  }> {
    const notebookIdArg = typeof args.notebookId === 'string' ? args.notebookId.trim() : '';
    const nameArg = typeof args.name === 'string' ? args.name.trim() : '';
    const urlArg = typeof args.url === 'string' ? args.url.trim() : '';

    if (urlArg) {
      const parsed = validateAndParseGitHubUrl(urlArg);
      if (parsed.kind !== 'raw_file') {
        throw new Error('Provide a direct GitHub .ipynb file URL.');
      }
      const fetched = await fetchValidatedNotebookFromRawUrl(parsed.rawUrl);
      const matchedGh = syncedGithubNotebooks.find((n) => n.githubUrl === urlArg);
      return {
        id: matchedGh?.id ?? `github-${sha256Buffer(urlArg).toString('hex').slice(0, 12)}`,
        name: parsed.fileName,
        source: 'github',
        codeCells: fetched.codeCells,
        totalCellCount: fetched.cellCount,
        webViewLink: urlArg,
        githubUrl: urlArg,
      };
    }

    const query = notebookIdArg || nameArg;
    if (!query) {
      throw new Error('Provide notebookId, name, or url.');
    }

    // 1. Check synced GitHub notebooks first if ID matches directly
    const directGh = syncedGithubNotebooks.find((n) => n.id === query);
    if (directGh) {
      let codeCells = directGh.codeCells ?? [];
      let totalCellCount = directGh.cellCount ?? codeCells.length;
      if (codeCells.length === 0 && directGh.githubUrl) {
        const parsed = validateAndParseGitHubUrl(directGh.githubUrl);
        if (parsed.kind === 'raw_file') {
          const fetched = await fetchValidatedNotebookFromRawUrl(parsed.rawUrl);
          codeCells = fetched.codeCells;
          totalCellCount = fetched.cellCount;
        }
      }
      return {
        id: directGh.id,
        name: directGh.name,
        source: 'github',
        codeCells,
        totalCellCount,
        webViewLink: directGh.webViewLink,
        githubUrl: directGh.githubUrl,
      };
    }

    // 2. Check Google Drive
    const driveSession = resolveLatestDriveSession();
    if (driveSession) {
      if (notebookIdArg && DRIVE_FILE_ID_REGEX.test(notebookIdArg)) {
        const fetched = await fetchDriveNotebookCodeCells(driveSession, notebookIdArg);
        let resolvedName = `${notebookIdArg}.ipynb`;
        let webViewLink = `https://colab.research.google.com/drive/${encodeURIComponent(notebookIdArg)}`;
        try {
          const driveList = await fetchDriveNotebooksList(driveSession);
          const meta = driveList.find((d) => d.id === notebookIdArg);
          if (meta) {
            resolvedName = meta.name;
            webViewLink = meta.webViewLink;
          }
        } catch {
          // keep fallback metadata
        }
        return {
          id: notebookIdArg,
          name: resolvedName,
          source: 'drive',
          codeCells: fetched.codeCells,
          totalCellCount: fetched.cellCount,
          webViewLink,
        };
      }

      const driveList = await fetchDriveNotebooksList(driveSession);
      const matchedDrive = findNotebookMatch(driveList, query);
      if (matchedDrive) {
        const fetched = await fetchDriveNotebookCodeCells(driveSession, matchedDrive.id);
        return {
          id: matchedDrive.id,
          name: matchedDrive.name,
          source: 'drive',
          codeCells: fetched.codeCells,
          totalCellCount: fetched.cellCount,
          webViewLink: matchedDrive.webViewLink,
        };
      }
    }

    // 3. Fallback to synced GitHub notebooks by name/substring
    const matchedGh = findNotebookMatch(syncedGithubNotebooks, query);
    if (matchedGh) {
      let codeCells = matchedGh.codeCells ?? [];
      let totalCellCount = matchedGh.cellCount ?? codeCells.length;
      if (codeCells.length === 0 && matchedGh.githubUrl) {
        const parsed = validateAndParseGitHubUrl(matchedGh.githubUrl);
        if (parsed.kind === 'raw_file') {
          const fetched = await fetchValidatedNotebookFromRawUrl(parsed.rawUrl);
          codeCells = fetched.codeCells;
          totalCellCount = fetched.cellCount;
        }
      }
      return {
        id: matchedGh.id,
        name: matchedGh.name,
        source: 'github',
        codeCells,
        totalCellCount,
        webViewLink: matchedGh.webViewLink,
        githubUrl: matchedGh.githubUrl,
      };
    }

    if (!driveSession) {
      throw new Error(
        `Notebook "${query}" not found in synced GitHub notebooks, and Google Drive is not currently connected. Sign in to Google Drive in ColabControl to access Drive notebooks.`
      );
    }
    throw new Error(`Notebook "${query}" not found in Google Drive or synced GitHub notebooks.`);
  }

  function validateRemoveKeys(raw: unknown): string[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) {
      throw new Error('removeKeys must be an array of environment variable names.');
    }
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (!ENV_KEY_REGEX.test(trimmed)) {
        throw new Error(`Invalid environment variable name: "${trimmed}".`);
      }
      out.push(trimmed);
    }
    return out;
  }

  async function resolveNotebookIdForEnv(args: Record<string, unknown>): Promise<{
    notebookId: string;
    notebookName: string | null;
  }> {
    const idArg = typeof args.notebookId === 'string' ? args.notebookId.trim() : '';
    const nameArg = typeof args.name === 'string' ? args.name.trim() : '';
    if (!idArg && !nameArg) {
      throw new Error('Provide notebookId or name.');
    }
    if (idArg) {
      const gh = syncedGithubNotebooks.find((n) => n.id === idArg);
      if (gh) return { notebookId: gh.id, notebookName: gh.name };
      const driveSession = resolveLatestDriveSession();
      if (driveSession) {
        try {
          const driveList = await fetchDriveNotebooksList(driveSession);
          const match = driveList.find((d) => d.id === idArg);
          if (match) return { notebookId: match.id, notebookName: match.name };
        } catch {
          // Allow direct ID even if Drive list call fails temporarily
        }
      }
      return { notebookId: idArg, notebookName: nameArg || null };
    }

    const driveSession = resolveLatestDriveSession();
    if (driveSession) {
      const driveList = await fetchDriveNotebooksList(driveSession);
      const match = findNotebookMatch(driveList, nameArg);
      if (match) return { notebookId: match.id, notebookName: match.name };
    }
    const ghMatch = findNotebookMatch(syncedGithubNotebooks, nameArg);
    if (ghMatch) return { notebookId: ghMatch.id, notebookName: ghMatch.name };

    if (!driveSession) {
      throw new Error(
        `Notebook "${nameArg}" not found. Connect Google Drive in ColabControl or pass notebookId directly.`
      );
    }
    throw new Error(`Notebook "${nameArg}" not found in Google Drive or synced GitHub notebooks.`);
  }

  interface McpToolSpec {
    name: string;
    description: string;
    scope: McpScope;
    inputSchema: Record<string, unknown>;
    handler: (args: Record<string, unknown>) => Promise<unknown>;
  }

  function sha256Buffer(value: string): Buffer {
    return crypto.createHash('sha256').update(value, 'utf8').digest();
  }

  function safeHashEquals(a: Buffer, b: Buffer): boolean {
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  function truncateOutput(text: string, maxBytes = MAX_MCP_OUTPUT_BYTES): string {
    const clean = stripAnsi(text);
    const buf = Buffer.from(clean, 'utf8');
    if (buf.length <= maxBytes) return clean;
    return `${buf.subarray(0, maxBytes).toString('utf8')}\n...[truncated]`;
  }

  function findActiveRuntime(runtimeOrName: string): RuntimeSession | undefined {
    const trimmed = runtimeOrName.trim();
    if (!trimmed) return undefined;
    const direct = runtimes.get(trimmed);
    if (direct && direct.status !== 'stopped') return direct;
    const byCliId = runtimes.get(`cli-${trimmed}`);
    if (byCliId && byCliId.status !== 'stopped') return byCliId;
    for (const rt of runtimes.values()) {
      if (rt.name === trimmed && rt.status !== 'stopped') return rt;
    }
    return undefined;
  }

  function assertBridgeReady(): void {
    if (bridgeInfo.mode !== 'cli') {
      throw new Error(
        bridgeInfo.mode === 'cli_unauthenticated'
          ? 'google-colab-cli is not connected. Sign in via Connect Colab CLI first.'
          : 'google-colab-cli is not available on this server.'
      );
    }
  }

  async function runTempNotebookViaCli(
    session: RuntimeSession,
    cells: string[],
    opts: {
      timeoutSeconds: number;
      notebookId: string;
      notebookName: string;
      cellIndex?: number | null;
      env?: Record<string, string>;
    }
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; durationMs: number }> {
    const envVars = opts.env ? validateEnvMap(opts.env) : {};
    const envKeys = Object.keys(envVars);
    if (envKeys.length > 0) {
      // Log key names ONLY — never log secret env values
      appendLog('info', `Injected ${envKeys.length} env var(s): ${envKeys.join(', ')}`, {
        runtimeId: session.id,
        runtimeName: session.name,
        notebookId: opts.notebookId,
        notebookName: opts.notebookName,
      });
    }

    // Bridge google.colab.userdata.get() to os.environ populated by `colab exec --env`
    const userdataShimCode = [
      'import os as _cc_os',
      'try:',
      '    import google.colab.userdata as _cc_ud',
      "    _cc_orig_get = getattr(_cc_ud, '_cc_orig_get', _cc_ud.get)",
      '    _cc_ud._cc_orig_get = _cc_orig_get',
      '    def _cc_userdata_get(key):',
      '        if key in _cc_os.environ:',
      '            return _cc_os.environ[key]',
      "        if hasattr(_cc_ud, 'SecretNotFoundError'):",
      '            raise _cc_ud.SecretNotFoundError(key)',
      '        return _cc_orig_get(key)',
      '    _cc_ud.get = _cc_userdata_get',
      'except Exception:',
      '    pass',
    ].join('\n');

    const cellsToRun = envKeys.length > 0 ? [userdataShimCode, ...cells] : cells;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colabcontrol-mcp-'));
    fs.chmodSync(tmpDir, 0o700);
    const tmpNbPath = path.join(tmpDir, 'mcp_exec.ipynb');
    const nbPayload = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
        language_info: { name: 'python' },
      },
      cells: cellsToRun.map((source, idx) => ({
        cell_type: 'code',
        id: `mcp-cell-${idx + 1}`,
        execution_count: null,
        metadata: {},
        outputs: [],
        source,
      })),
    };
    fs.writeFileSync(tmpNbPath, JSON.stringify(nbPayload), { mode: 0o600 });

    const execArgs = [
      'exec',
      '-s',
      session.name,
      '-f',
      tmpNbPath,
      '--timeout',
      String(opts.timeoutSeconds),
    ];
    for (const k of envKeys) {
      execArgs.push('--env', `${k}=${envVars[k]}`);
    }

    const startMs = Date.now();
    const { child, cleanup } = spawnColabCli(execArgs);

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const killTimer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGINT');
      setTimeout(() => {
        if (!child.killed) child.kill('SIGTERM');
      }, 600);
    }, (opts.timeoutSeconds + 5) * 1000);

    activeExecutions.set(opts.notebookId, {
      abort: () => {
        child.kill('SIGINT');
        setTimeout(() => {
          if (!child.killed) child.kill('SIGTERM');
        }, 600);
      },
    });

    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (Buffer.byteLength(stdout, 'utf8') < MAX_MCP_OUTPUT_BYTES * 2) {
        stdout += text;
      }
      const lines = stripAnsi(text)
        .split(/\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.trim().length > 0);
      for (const rawLine of lines) {
        if (
          rawLine.includes('Saving notebook with outputs to') ||
          rawLine.includes("Parsing notebook '")
        ) {
          continue;
        }
        appendLog('stdout', rawLine, {
          runtimeId: session.id,
          runtimeName: session.name,
          notebookId: opts.notebookId,
          notebookName: opts.notebookName,
          cellIndex: opts.cellIndex ?? null,
        });
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (Buffer.byteLength(stderr, 'utf8') < MAX_MCP_OUTPUT_BYTES * 2) {
        stderr += text;
      }
      const lines = stripAnsi(text)
        .split(/\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.trim().length > 0);
      for (const rawLine of lines) {
        appendLog('error', rawLine, {
          runtimeId: session.id,
          runtimeName: session.name,
          notebookId: opts.notebookId,
          notebookName: opts.notebookName,
          cellIndex: opts.cellIndex ?? null,
        });
      }
    });

    return await new Promise((resolve) => {
      const finish = (code: number | null) => {
        clearTimeout(killTimer);
        activeExecutions.delete(opts.notebookId);
        cleanup();
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup errors
        }
        resolve({
          exitCode: code,
          stdout: truncateOutput(stdout),
          stderr: truncateOutput(stderr),
          timedOut,
          durationMs: Date.now() - startMs,
        });
      };

      child.once('error', (err) => {
        stderr += `\n${err.message}`;
        finish(1);
      });
      child.once('close', (code) => {
        finish(code);
      });
    });
  }

  const MCP_TOOLS: McpToolSpec[] = [
    {
      name: 'get_bridge_status',
      description: 'Return ColabControl CLI bridge connection state, version, account, and active counts.',
      scope: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => ({
        bridge: { ...bridgeInfo },
        activeRuntimes: Array.from(runtimes.values()).filter((r) => r.status !== 'stopped').length,
        runningNotebooks: Array.from(runs.values()).filter((r) => r.status === 'running').length,
      }),
    },
    {
      name: 'list_runtimes',
      description: 'List active Google Colab runtimes managed by ColabControl with hardware specs and latest telemetry.',
      scope: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => ({
        runtimes: Array.from(runtimes.values()).map((rt) => {
          const rtEnvKeys = Object.keys(syncedRuntimeEnvs.get(rt.id) ?? {});
          const rtCfg = syncedRuntimeConfigs.get(rt.id);
          return {
            id: rt.id,
            name: rt.name,
            accelerator: rt.accelerator,
            status: rt.status,
            startedAt: rt.startedAt,
            activeNotebookId: rt.activeNotebookId,
            activeNotebookName: rt.activeNotebookName,
            specs: rt.specs,
            latestTelemetry: rt.latestTelemetry,
            envKeys: rtEnvKeys,
            inheritGlobalEnv: rtCfg ? rtCfg.inheritGlobalEnv : true,
          };
        }),
      }),
    },
    {
      name: 'sync_sessions',
      description: 'Refresh live Google Colab runtime sessions directly from google-colab-cli.',
      scope: 'runtime',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        assertBridgeReady();
        const synced = await syncRealColabSessions();
        return { count: synced.length, runtimes: synced };
      },
    },
    {
      name: 'get_usage',
      description: 'Fetch Google Colab compute-unit usage and quota output from google-colab-cli.',
      scope: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        assertBridgeReady();
        const { stdout } = await execColabCli(['usage'], 15000);
        return { raw: stripAnsi(stdout).trim(), fetchedAt: new Date().toISOString() };
      },
    },
    {
      name: 'list_runtime_files',
      description: 'List files inside a remote Colab runtime directory via colab ls.',
      scope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          runtime: { type: 'string', description: 'Runtime ID or session name.' },
          path: { type: 'string', description: 'Remote path relative to root (default: content).' },
        },
        required: ['runtime'],
        additionalProperties: false,
      },
      handler: async (args) => {
        assertBridgeReady();
        const session = findActiveRuntime(typeof args.runtime === 'string' ? args.runtime : '');
        if (!session) throw new Error('Active runtime not found.');
        const rawPath = typeof args.path === 'string' ? args.path.trim() : 'content';
        const safePath = rawPath.replace(/^\/+/, '') || 'content';
        if (!/^[A-Za-z0-9._\-\/]{1,120}$/.test(safePath) || safePath.includes('..')) {
          throw new Error('Invalid remote path.');
        }
        const { stdout } = await execColabCli(['ls', '-s', session.name, safePath], 20000);
        const entries = stripAnsi(stdout)
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith('[colab]'));
        return { runtime: session.name, path: safePath, entries };
      },
    },
    {
      name: 'get_run_history',
      description: 'Return recent notebook and code execution history (env variable keys only, never secret values).',
      scope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Max entries to return (1-100, default: 20).' },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
        return { runs: runHistory.slice(0, limit) };
      },
    },
    {
      name: 'get_logs',
      description: 'Retrieve recent execution and CLI logs with optional level or notebook filter.',
      scope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          level: {
            type: 'string',
            enum: ['info', 'stdout', 'warning', 'error', 'cli'],
            description: 'Optional log level filter.',
          },
          runtime: { type: 'string', description: 'Optional runtime name filter.' },
          notebookName: { type: 'string', description: 'Optional notebook name filter.' },
          limit: { type: 'number', description: 'Max log lines to return (1-200, default: 50).' },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const limit = Math.min(200, Math.max(1, Number(args.limit) || 50));
        const level = typeof args.level === 'string' ? args.level : null;
        const runtime = typeof args.runtime === 'string' ? args.runtime.trim() : null;
        const notebookName = typeof args.notebookName === 'string' ? args.notebookName.trim() : null;
        const filtered = logs.filter((entry) => {
          if (level && entry.level !== level) return false;
          if (runtime && entry.runtimeName !== runtime) return false;
          if (notebookName && entry.notebookName !== notebookName) return false;
          return true;
        });
        return { logs: filtered.slice(-limit) };
      },
    },
    {
      name: 'inspect_github_notebook',
      description: 'Inspect a GitHub .ipynb URL or repository URL to list notebook files or preview code cell count.',
      scope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'GitHub file or repository URL.' },
        },
        required: ['url'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        if (!url) throw new Error('url is required.');
        const target = validateAndParseGitHubUrl(url);
        if (target.kind === 'raw_file') {
          const fetched = await fetchValidatedNotebookFromRawUrl(target.rawUrl);
          return {
            kind: 'file',
            fileName: target.fileName,
            rawUrl: target.rawUrl,
            blobUrl: target.blobUrl,
            cellCount: fetched.cellCount,
            sizeBytes: fetched.sizeBytes,
            codeCellPreviews: fetched.codeCells.slice(0, 20).map((c, idx) => ({
              index: idx + 1,
              preview: c.slice(0, 240),
            })),
          };
        }
        let branch = target.branch;
        if (!branch) {
          const repoRes = await fetch(
            `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`,
            {
              headers: { 'User-Agent': 'ColabControl-MCP', Accept: 'application/vnd.github+json' },
              redirect: 'error',
            }
          );
          if (!repoRes.ok) throw new Error(`Could not access GitHub repository (HTTP ${repoRes.status}).`);
          const repoJson = (await repoRes.json()) as { default_branch?: string };
          branch = repoJson.default_branch || 'main';
        }
        const treeRes = await fetch(
          `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
          {
            headers: { 'User-Agent': 'ColabControl-MCP', Accept: 'application/vnd.github+json' },
            redirect: 'error',
          }
        );
        if (!treeRes.ok) throw new Error(`Could not list repository files (HTTP ${treeRes.status}).`);
        const treeJson = (await treeRes.json()) as {
          tree?: Array<{ path?: string; type?: string; size?: number }>;
        };
        const prefix = target.subpath ? `${target.subpath.replace(/\/+$/, '')}/` : '';
        const files = (treeJson.tree ?? [])
          .filter(
            (item) =>
              item.type === 'blob' &&
              item.path &&
              item.path.toLowerCase().endsWith('.ipynb') &&
              (!prefix || item.path.startsWith(prefix))
          )
          .slice(0, 40)
          .map((item) => {
            const itemPath = item.path!;
            const encodedPath = itemPath.split('/').map(encodeURIComponent).join('/');
            return {
              name: itemPath.split('/').pop() || itemPath,
              path: itemPath,
              rawUrl: `https://raw.githubusercontent.com/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/${encodeURIComponent(branch!)}/${encodedPath}`,
              size: item.size,
            };
          });
        return { kind: 'repo', repoLabel: `${target.repoLabel} (${branch})`, files };
      },
    },
    {
      name: 'create_runtime',
      description:
        'Provision a new Google Colab runtime session (CPU, T4, L4, A100, H100, TPU_V5E1, or TPU_V6E1) and optionally attach runtime-scoped environment variables that are automatically injected on every run against this runtime (values are never logged or echoed back).',
      scope: 'runtime',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Unique runtime name (letters, digits, dashes, underscores; max 40 chars).',
          },
          accelerator: {
            type: 'string',
            enum: Object.keys(ACCELERATOR_SPECS),
            description: 'Compute accelerator (default: CPU).',
          },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description:
              'Optional runtime-scoped environment variables to inject into all runs on this runtime (never returned or logged).',
          },
          inheritGlobalEnv: {
            type: 'boolean',
            description: 'Whether runs on this runtime inherit global env vars (default: true).',
          },
        },
        required: ['name'],
        additionalProperties: false,
      },
      handler: async (args) => {
        assertBridgeReady();
        const rawName = typeof args.name === 'string' ? args.name.trim() : '';
        if (!SESSION_NAME_REGEX.test(rawName)) {
          throw new Error('Runtime name must start with alphanumeric and be 1-40 chars (letters, digits, _, -).');
        }
        const accRaw = typeof args.accelerator === 'string' ? args.accelerator.trim().toUpperCase() : 'CPU';
        if (!(accRaw in ACCELERATOR_SPECS)) {
          throw new Error(`Unsupported accelerator: ${accRaw}`);
        }
        if (runtimes.has(`cli-${rawName}`)) {
          throw new Error(`Runtime "${rawName}" already exists.`);
        }
        const validatedEnv = validateEnvMap(args.env);
        const inheritGlobalEnv =
          typeof args.inheritGlobalEnv === 'boolean' ? args.inheritGlobalEnv : true;

        const session = await provisionColabRuntime(rawName, accRaw as AcceleratorType);
        const envKeys = Object.keys(validatedEnv);
        if (envKeys.length > 0) {
          syncedRuntimeEnvs.set(session.id, validatedEnv);
          appendLog(
            'info',
            `MCP attached ${envKeys.length} runtime env var(s) to ${session.name}: ${envKeys.join(', ')}`,
            { runtimeId: session.id, runtimeName: session.name }
          );
        }
        syncedRuntimeConfigs.set(session.id, { inheritGlobalEnv });
        const resolved = resolveEffectiveNotebookEnv(undefined, undefined, undefined, session.id);
        return {
          ...session,
          envKeys,
          effectiveEnvKeys: resolved.effectiveKeys,
          inheritGlobalEnv,
        };
      },
    },
    {
      name: 'set_runtime_env',
      description:
        'Add, update, or remove runtime-scoped environment variables on an active Colab runtime. Every run executed on this runtime automatically inherits them. Secret values are never logged or returned.',
      scope: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          runtime: { type: 'string', description: 'Runtime ID or session name.' },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Key-value map of environment variables to add or overwrite on this runtime.',
          },
          removeKeys: {
            type: 'array',
            items: { type: 'string' },
            description: 'Runtime env var key names to remove.',
          },
          inheritGlobalEnv: {
            type: 'boolean',
            description: 'Whether runs on this runtime inherit global env vars.',
          },
        },
        required: ['runtime'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const session = findActiveRuntime(typeof args.runtime === 'string' ? args.runtime : '');
        if (!session) throw new Error('Active runtime not found.');
        const updates = validateEnvMap(args.env);
        const removeKeys = validateRemoveKeys(args.removeKeys);

        const nextEnv: Record<string, string> = { ...(syncedRuntimeEnvs.get(session.id) ?? {}) };
        for (const k of removeKeys) {
          delete nextEnv[k];
        }
        for (const [k, v] of Object.entries(updates)) {
          nextEnv[k] = v;
        }
        if (Object.keys(nextEnv).length > MAX_ENV_VARS) {
          throw new Error(`Maximum of ${MAX_ENV_VARS} environment variables allowed per runtime.`);
        }
        if (Object.keys(nextEnv).length > 0) {
          syncedRuntimeEnvs.set(session.id, nextEnv);
        } else {
          syncedRuntimeEnvs.delete(session.id);
        }

        const prevCfg = syncedRuntimeConfigs.get(session.id) ?? { inheritGlobalEnv: true };
        const inheritGlobalEnv =
          typeof args.inheritGlobalEnv === 'boolean'
            ? args.inheritGlobalEnv
            : prevCfg.inheritGlobalEnv;
        syncedRuntimeConfigs.set(session.id, { inheritGlobalEnv });

        const updatedKeys = Object.keys(updates);
        appendLog(
          'info',
          `MCP updated runtime env for ${session.name} (set: ${updatedKeys.length ? updatedKeys.join(', ') : 'none'}, removed: ${removeKeys.length})`,
          { runtimeId: session.id, runtimeName: session.name }
        );
        const resolved = resolveEffectiveNotebookEnv(undefined, undefined, undefined, session.id);
        return {
          ok: true,
          runtimeId: session.id,
          runtimeName: session.name,
          updatedKeys,
          removedKeys: removeKeys,
          envKeys: resolved.runtimeKeys,
          effectiveEnvKeys: resolved.effectiveKeys,
          inheritGlobalEnv,
        };
      },
    },
    {
      name: 'stop_runtime',
      description: 'Disconnect and delete an active Google Colab runtime session.',
      scope: 'runtime',
      inputSchema: {
        type: 'object',
        properties: {
          runtime: { type: 'string', description: 'Runtime ID or session name.' },
        },
        required: ['runtime'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const session = findActiveRuntime(typeof args.runtime === 'string' ? args.runtime : '');
        if (!session) throw new Error('Active runtime not found.');
        await disconnectAndDeleteRuntime(session);
        return { ok: true, deletedId: session.id, name: session.name };
      },
    },
    {
      name: 'restart_kernel',
      description: 'Restart the Python kernel on a live Google Colab runtime without deleting the VM.',
      scope: 'runtime',
      inputSchema: {
        type: 'object',
        properties: {
          runtime: { type: 'string', description: 'Runtime ID or session name.' },
        },
        required: ['runtime'],
        additionalProperties: false,
      },
      handler: async (args) => {
        assertBridgeReady();
        const session = findActiveRuntime(typeof args.runtime === 'string' ? args.runtime : '');
        if (!session) throw new Error('Active runtime not found.');
        const { stdout } = await execColabCli(['restart-kernel', '-s', session.name], 25000);
        if (session.activeNotebookId) {
          const handle = activeExecutions.get(session.activeNotebookId);
          handle?.abort();
          activeExecutions.delete(session.activeNotebookId);
          const run = runs.get(session.activeNotebookId);
          if (run && run.status === 'running') {
            run.status = 'idle';
            run.runningCellIndex = null;
            broadcastEvent('run', run);
            finalizeRunningHistoryForNotebook(session.activeNotebookId, 'idle');
          }
          session.activeNotebookId = null;
          session.activeNotebookName = null;
        }
        session.status = 'ready';
        broadcastEvent('runtime', session);
        appendLog('info', `MCP restarted kernel on "${session.name}".`, {
          runtimeId: session.id,
          runtimeName: session.name,
        });
        return { ok: true, runtime: session.name, output: stripAnsi(stdout).trim() };
      },
    },
    {
      name: 'list_notebooks',
      description:
        'List all available notebooks from Google Drive (when connected) and synced GitHub imports, including configured environment variable key names (never secret values).',
      scope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          source: {
            type: 'string',
            enum: ['all', 'drive', 'github'],
            description: 'Optional filter: all (default), drive, or github.',
          },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const sourceFilter =
          args.source === 'drive' || args.source === 'github' ? args.source : 'all';
        const driveSession = resolveLatestDriveSession();
        let driveError: string | null = null;
        let driveList: DriveNotebookSummary[] = [];

        if (sourceFilter !== 'github') {
          if (driveSession) {
            try {
              driveList = await fetchDriveNotebooksList(driveSession);
            } catch (err) {
              driveError = err instanceof Error ? err.message : 'Unable to list Drive notebooks.';
            }
          }
        }

        const driveItems = driveList.map((nb) => {
          const envInfo = buildNotebookEnvKeysOnly(nb.id);
          return {
            id: nb.id,
            name: nb.name,
            source: nb.source,
            modifiedTime: nb.modifiedTime,
            sizeBytes: nb.sizeBytes,
            webViewLink: nb.webViewLink,
            envKeys: envInfo.notebookEnvKeys,
            effectiveEnvCount: envInfo.effectiveEnvCount,
            config: {
              inheritGlobalEnv: envInfo.inheritGlobalEnv,
              mountDrive: envInfo.mountDrive,
              packages: envInfo.packages,
              preferredRuntime: envInfo.preferredRuntime,
            },
          };
        });

        const githubItems =
          sourceFilter === 'drive'
            ? []
            : syncedGithubNotebooks.map((nb) => {
                const envInfo = buildNotebookEnvKeysOnly(nb.id);
                return {
                  id: nb.id,
                  name: nb.name,
                  source: 'github' as const,
                  githubUrl: nb.githubUrl ?? null,
                  cellCount: nb.cellCount ?? nb.codeCells?.length ?? null,
                  modifiedTime: nb.modifiedTime,
                  sizeBytes: nb.sizeBytes,
                  webViewLink: nb.webViewLink,
                  envKeys: envInfo.notebookEnvKeys,
                  effectiveEnvCount: envInfo.effectiveEnvCount,
                  config: {
                    inheritGlobalEnv: envInfo.inheritGlobalEnv,
                    mountDrive: envInfo.mountDrive,
                    packages: envInfo.packages,
                    preferredRuntime: envInfo.preferredRuntime,
                  },
                };
              });

        return {
          driveConnected: Boolean(driveSession) && !driveError,
          driveAccount: driveSession?.email ?? null,
          driveError,
          globalEnvKeys: Array.from(syncedGlobalEnvs.keys()),
          globalEnvCount: syncedGlobalEnvs.size,
          notebooks: [...driveItems, ...githubItems],
          count: driveItems.length + githubItems.length,
        };
      },
    },
    {
      name: 'get_notebook_cells',
      description:
        'Read a Google Drive or synced GitHub notebook by notebookId, name, or GitHub URL and return its code cell count, previews (or full code), and configured env key names.',
      scope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          notebookId: { type: 'string', description: 'Google Drive file ID or synced GitHub notebook ID.' },
          name: { type: 'string', description: 'Notebook filename (or partial match).' },
          url: { type: 'string', description: 'Direct GitHub .ipynb URL.' },
          includeCode: {
            type: 'boolean',
            description: 'When true, return full code of each cell (default: true, truncated safely).',
          },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const target = await resolveNotebookTarget(args);
        const includeCode = args.includeCode !== false;
        const envInfo = buildNotebookEnvKeysOnly(target.id);
        return {
          id: target.id,
          name: target.name,
          source: target.source,
          webViewLink: target.webViewLink,
          totalCellCount: target.totalCellCount,
          codeCellCount: target.codeCells.length,
          envKeys: envInfo.notebookEnvKeys,
          effectiveEnvKeys: envInfo.effectiveEnvKeys,
          config: {
            inheritGlobalEnv: envInfo.inheritGlobalEnv,
            mountDrive: envInfo.mountDrive,
            packages: envInfo.packages,
            preferredRuntime: envInfo.preferredRuntime,
          },
          cells: target.codeCells.map((code, idx) => ({
            cellIndex: idx + 1,
            lineCount: code.split('\n').length,
            preview: code.slice(0, 200),
            ...(includeCode ? { code: truncateOutput(code, 16 * 1024) } : {}),
          })),
        };
      },
    },
    {
      name: 'get_notebook_env',
      description:
        'Inspect global and per-notebook environment variable KEY NAMES and run settings (inheritGlobalEnv, mountDrive, packages). Never returns plaintext secret values.',
      scope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          notebookId: { type: 'string', description: 'Optional Drive file ID or GitHub notebook ID.' },
          name: { type: 'string', description: 'Optional notebook filename (or partial match).' },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const hasTarget =
          (typeof args.notebookId === 'string' && args.notebookId.trim().length > 0) ||
          (typeof args.name === 'string' && args.name.trim().length > 0);
        if (!hasTarget) {
          const notebooksWithEnv = Array.from(
            new Set([...syncedNotebookEnvs.keys(), ...syncedNotebookConfigs.keys()])
          ).map((id) => buildNotebookEnvKeysOnly(id));
          return {
            globalEnvKeys: Array.from(syncedGlobalEnvs.keys()),
            globalEnvCount: syncedGlobalEnvs.size,
            notebooks: notebooksWithEnv,
            note: 'For security, only environment variable key names are exposed — never plaintext secret values.',
          };
        }
        const resolved = await resolveNotebookIdForEnv(args);
        return {
          notebookName: resolved.notebookName,
          ...buildNotebookEnvKeysOnly(resolved.notebookId),
          note: 'For security, only environment variable key names are exposed — never plaintext secret values.',
        };
      },
    },
    {
      name: 'set_notebook_env',
      description:
        'Set, update, or remove environment variables and run config (inheritGlobalEnv, mountDrive, packages, preferredRuntime) for a Drive or GitHub notebook. Secret values are stored server-side for execution and never echoed back.',
      scope: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          notebookId: { type: 'string', description: 'Google Drive file ID or GitHub notebook ID.' },
          name: { type: 'string', description: 'Notebook filename (or partial match).' },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Key-value map of environment variables to add or overwrite.',
          },
          removeKeys: {
            type: 'array',
            items: { type: 'string' },
            description: 'Environment variable key names to remove from this notebook.',
          },
          inheritGlobalEnv: {
            type: 'boolean',
            description: 'Whether this notebook inherits global environment variables.',
          },
          mountDrive: {
            type: 'boolean',
            description: 'Whether to mount Google Drive before running this notebook.',
          },
          packages: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of pip packages to install before running.',
          },
          preferredRuntime: {
            type: 'string',
            description: 'Optional preferred runtime session name or ID.',
          },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const resolved = await resolveNotebookIdForEnv(args);
        const nbId = resolved.notebookId;
        const updates = validateEnvMap(args.env);
        const removeKeys = validateRemoveKeys(args.removeKeys);

        const nextEnv: Record<string, string> = { ...(syncedNotebookEnvs.get(nbId) ?? {}) };
        for (const k of removeKeys) {
          delete nextEnv[k];
        }
        for (const [k, v] of Object.entries(updates)) {
          nextEnv[k] = v;
        }
        if (Object.keys(nextEnv).length > MAX_ENV_VARS) {
          throw new Error(`Maximum of ${MAX_ENV_VARS} environment variables allowed per notebook.`);
        }
        if (Object.keys(nextEnv).length > 0) {
          syncedNotebookEnvs.set(nbId, nextEnv);
        } else {
          syncedNotebookEnvs.delete(nbId);
        }

        const cfg = getNotebookConfigOrDefault(nbId);
        let cfgChanged = false;
        if (typeof args.inheritGlobalEnv === 'boolean') {
          cfg.inheritGlobalEnv = args.inheritGlobalEnv;
          cfgChanged = true;
        }
        if (typeof args.mountDrive === 'boolean') {
          cfg.mountDrive = args.mountDrive;
          cfgChanged = true;
        }
        if (args.packages !== undefined) {
          cfg.packages = validatePackageList(args.packages);
          cfgChanged = true;
        }
        if (typeof args.preferredRuntime === 'string') {
          cfg.preferredRuntime = args.preferredRuntime.trim() || undefined;
          cfgChanged = true;
        }
        if (cfgChanged) {
          syncedNotebookConfigs.set(nbId, cfg);
        }

        const updatedKeys = Object.keys(updates);
        appendLog(
          'info',
          `MCP updated notebook config/env for ${resolved.notebookName ?? nbId} (set: ${updatedKeys.length ? updatedKeys.join(', ') : 'none'}, removed: ${removeKeys.length})`,
          { notebookId: nbId, notebookName: resolved.notebookName ?? nbId }
        );

        return {
          ok: true,
          notebookName: resolved.notebookName,
          updatedKeys,
          removedKeys: removeKeys,
          ...buildNotebookEnvKeysOnly(nbId),
        };
      },
    },
    {
      name: 'set_global_env',
      description:
        'Add, update, or remove global environment variables inherited by notebooks. Secret values are stored server-side for execution and never echoed back.',
      scope: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Key-value map of global environment variables to add or overwrite.',
          },
          removeKeys: {
            type: 'array',
            items: { type: 'string' },
            description: 'Global environment variable key names to remove.',
          },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const updates = validateEnvMap(args.env);
        const removeKeys = validateRemoveKeys(args.removeKeys);
        const next = new Map(syncedGlobalEnvs);
        for (const k of removeKeys) {
          next.delete(k);
        }
        for (const [k, v] of Object.entries(updates)) {
          next.set(k, v);
        }
        if (next.size > MAX_ENV_VARS) {
          throw new Error(`Maximum of ${MAX_ENV_VARS} global environment variables allowed.`);
        }
        syncedGlobalEnvs = next;
        const updatedKeys = Object.keys(updates);
        appendLog(
          'info',
          `MCP updated global env (set: ${updatedKeys.length ? updatedKeys.join(', ') : 'none'}, removed: ${removeKeys.length})`
        );
        return {
          ok: true,
          updatedKeys,
          removedKeys: removeKeys,
          globalEnvKeys: Array.from(syncedGlobalEnvs.keys()),
          globalEnvCount: syncedGlobalEnvs.size,
        };
      },
    },
    {
      name: 'create_drive_notebook',
      description:
        'Create a new .ipynb notebook directly in Google Drive (Colab Notebooks folder) with code/markdown cells and optional per-notebook environment variables and run config. Secret env values are never returned or logged.',
      scope: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Notebook filename (e.g. "train_model.ipynb"; .ipynb appended if omitted).',
          },
          cells: {
            type: 'array',
            description:
              'Ordered list of cells: either Python code strings or objects with { cell_type: "code" | "markdown", source: string }.',
            items: {
              anyOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    cell_type: { type: 'string', enum: ['code', 'markdown'] },
                    source: { type: 'string' },
                  },
                  required: ['source'],
                  additionalProperties: false,
                },
              ],
            },
          },
          code: {
            type: 'string',
            description: 'Shortcut to create a notebook with a single Python code cell (ignored if cells is provided).',
          },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional per-notebook environment variables to save immediately (never echoed back).',
          },
          inheritGlobalEnv: {
            type: 'boolean',
            description: 'Whether this notebook inherits global env vars (default: true).',
          },
          mountDrive: {
            type: 'boolean',
            description: 'Whether to mount Google Drive when running this notebook (default: false).',
          },
          packages: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional pip packages to install before running.',
          },
          preferredRuntime: {
            type: 'string',
            description: 'Optional preferred runtime ID or session name.',
          },
          overwrite: {
            type: 'boolean',
            description: 'If true and a notebook with the same name already exists in Drive, overwrite it.',
          },
        },
        required: ['name'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const driveSession = resolveLatestDriveSession();
        if (!driveSession) {
          throw new Error(
            'Google Drive is not connected. Sign in to Google Drive in the ColabControl dashboard first.'
          );
        }
        const rawName = typeof args.name === 'string' ? args.name : '';
        const safeName = sanitizeDriveNotebookName(rawName);
        const cells = normalizeNotebookCellsInput(args.cells, args.code, true);
        const rawJson = buildIpynbJson(cells);
        const initialEnv = validateEnvMap(args.env);
        const packages = args.packages !== undefined ? validatePackageList(args.packages) : [];
        const overwrite = args.overwrite === true;

        let overwriteFileId: string | undefined;
        if (overwrite) {
          const existingList = await fetchDriveNotebooksList(driveSession);
          const match = existingList.find((n) => n.name.toLowerCase() === safeName.toLowerCase());
          if (match) overwriteFileId = match.id;
        }

        const saved = await saveNotebookToDriveWithSession(driveSession, {
          fileName: safeName,
          rawJson,
          overwriteFileId,
        });

        const envKeys = Object.keys(initialEnv);
        if (envKeys.length > 0) {
          syncedNotebookEnvs.set(saved.id, initialEnv);
        }
        if (
          typeof args.inheritGlobalEnv === 'boolean' ||
          typeof args.mountDrive === 'boolean' ||
          args.packages !== undefined ||
          typeof args.preferredRuntime === 'string'
        ) {
          syncedNotebookConfigs.set(saved.id, {
            inheritGlobalEnv: args.inheritGlobalEnv !== false,
            mountDrive: args.mountDrive === true,
            packages,
            preferredRuntime:
              typeof args.preferredRuntime === 'string' && args.preferredRuntime.trim()
                ? args.preferredRuntime.trim()
                : undefined,
          });
        }

        appendLog(
          'info',
          `MCP ${overwriteFileId ? 'updated' : 'created'} Drive notebook "${saved.name}" (${cells.length} cell(s)${envKeys.length ? `, env keys: ${envKeys.join(', ')}` : ''})`,
          { notebookId: saved.id, notebookName: saved.name }
        );

        const codeCellCount = cells.filter((c) => c.cell_type === 'code').length;
        const envInfo = buildNotebookEnvKeysOnly(saved.id);
        return {
          ok: true,
          id: saved.id,
          name: saved.name,
          source: 'drive',
          webViewLink: saved.webViewLink,
          modifiedTime: saved.modifiedTime,
          sizeBytes: saved.sizeBytes,
          overwritten: Boolean(overwriteFileId),
          totalCellCount: cells.length,
          codeCellCount,
          envKeys: envInfo.notebookEnvKeys,
          effectiveEnvKeys: envInfo.effectiveEnvKeys,
          config: {
            inheritGlobalEnv: envInfo.inheritGlobalEnv,
            mountDrive: envInfo.mountDrive,
            packages: envInfo.packages,
            preferredRuntime: envInfo.preferredRuntime,
          },
        };
      },
    },
    {
      name: 'update_drive_notebook',
      description:
        'Update an existing Google Drive notebook by appending or replacing code/markdown cells, and optionally update its env vars and run config.',
      scope: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          notebookId: { type: 'string', description: 'Google Drive file ID.' },
          name: { type: 'string', description: 'Google Drive notebook filename (or partial match).' },
          mode: {
            type: 'string',
            enum: ['append', 'replace'],
            description: 'append (default) adds new cells at the end; replace overwrites all cells.',
          },
          cells: {
            type: 'array',
            description:
              'Cells to append or replace with: Python code strings or { cell_type: "code" | "markdown", source: string }.',
            items: {
              anyOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    cell_type: { type: 'string', enum: ['code', 'markdown'] },
                    source: { type: 'string' },
                  },
                  required: ['source'],
                  additionalProperties: false,
                },
              ],
            },
          },
          code: {
            type: 'string',
            description: 'Shortcut for a single Python code cell (ignored if cells is provided).',
          },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional env vars to merge into this notebook (never echoed back).',
          },
          removeKeys: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional env var key names to remove from this notebook.',
          },
          inheritGlobalEnv: { type: 'boolean' },
          mountDrive: { type: 'boolean' },
          packages: { type: 'array', items: { type: 'string' } },
          preferredRuntime: { type: 'string' },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const driveSession = resolveLatestDriveSession();
        if (!driveSession) {
          throw new Error(
            'Google Drive is not connected. Sign in to Google Drive in the ColabControl dashboard first.'
          );
        }
        const resolved = await resolveNotebookIdForEnv(args);
        if (!DRIVE_FILE_ID_REGEX.test(resolved.notebookId)) {
          throw new Error('Only Google Drive notebooks can be updated with update_drive_notebook.');
        }

        const mode = args.mode === 'replace' ? 'replace' : 'append';
        const incomingCells = normalizeNotebookCellsInput(args.cells, args.code, false);
        const existingCells =
          mode === 'append' ? await fetchDriveNotebookAllCells(driveSession, resolved.notebookId) : [];
        const finalCells =
          mode === 'append' ? [...existingCells, ...incomingCells] : incomingCells;
        if (finalCells.length === 0) {
          throw new Error('Provide at least one cell or code snippet to update the notebook.');
        }
        if (finalCells.length > MAX_DRIVE_NB_CELLS) {
          throw new Error(`Notebook would exceed the ${MAX_DRIVE_NB_CELLS} cell limit.`);
        }

        const rawJson = buildIpynbJson(finalCells);
        const saved = await saveNotebookToDriveWithSession(driveSession, {
          fileName: resolved.notebookName ?? `${resolved.notebookId}.ipynb`,
          rawJson,
          overwriteFileId: resolved.notebookId,
        });

        // Apply optional env & config updates in the same call
        const updates = validateEnvMap(args.env);
        const removeKeys = validateRemoveKeys(args.removeKeys);
        if (Object.keys(updates).length > 0 || removeKeys.length > 0) {
          const nextEnv: Record<string, string> = { ...(syncedNotebookEnvs.get(saved.id) ?? {}) };
          for (const k of removeKeys) delete nextEnv[k];
          for (const [k, v] of Object.entries(updates)) nextEnv[k] = v;
          if (Object.keys(nextEnv).length > MAX_ENV_VARS) {
            throw new Error(`Maximum of ${MAX_ENV_VARS} environment variables allowed per notebook.`);
          }
          if (Object.keys(nextEnv).length > 0) {
            syncedNotebookEnvs.set(saved.id, nextEnv);
          } else {
            syncedNotebookEnvs.delete(saved.id);
          }
        }

        const cfg = getNotebookConfigOrDefault(saved.id);
        let cfgChanged = false;
        if (typeof args.inheritGlobalEnv === 'boolean') {
          cfg.inheritGlobalEnv = args.inheritGlobalEnv;
          cfgChanged = true;
        }
        if (typeof args.mountDrive === 'boolean') {
          cfg.mountDrive = args.mountDrive;
          cfgChanged = true;
        }
        if (args.packages !== undefined) {
          cfg.packages = validatePackageList(args.packages);
          cfgChanged = true;
        }
        if (typeof args.preferredRuntime === 'string') {
          cfg.preferredRuntime = args.preferredRuntime.trim() || undefined;
          cfgChanged = true;
        }
        if (cfgChanged) {
          syncedNotebookConfigs.set(saved.id, cfg);
        }

        appendLog(
          'info',
          `MCP updated Drive notebook "${saved.name}" (${mode}: ${incomingCells.length} cell(s), total: ${finalCells.length})`,
          { notebookId: saved.id, notebookName: saved.name }
        );

        const codeCellCount = finalCells.filter((c) => c.cell_type === 'code').length;
        const envInfo = buildNotebookEnvKeysOnly(saved.id);
        return {
          ok: true,
          id: saved.id,
          name: saved.name,
          source: 'drive',
          mode,
          webViewLink: saved.webViewLink,
          modifiedTime: saved.modifiedTime,
          sizeBytes: saved.sizeBytes,
          totalCellCount: finalCells.length,
          codeCellCount,
          envKeys: envInfo.notebookEnvKeys,
          effectiveEnvKeys: envInfo.effectiveEnvKeys,
          config: {
            inheritGlobalEnv: envInfo.inheritGlobalEnv,
            mountDrive: envInfo.mountDrive,
            packages: envInfo.packages,
            preferredRuntime: envInfo.preferredRuntime,
          },
        };
      },
    },
    {
      name: 'run_drive_notebook',
      description:
        'Fetch a Google Drive notebook (by notebookId or name), automatically inject its configured global + notebook environment variables (via os.environ and google.colab.userdata.get), and execute all cells or a single 1-indexed cellIndex on a Colab runtime.',
      scope: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          notebookId: { type: 'string', description: 'Google Drive file ID.' },
          name: { type: 'string', description: 'Google Drive notebook filename (or partial match).' },
          runtime: {
            type: 'string',
            description: 'Optional runtime ID or session name. Defaults to preferredRuntime or first ready runtime.',
          },
          cellIndex: {
            type: 'number',
            description: 'Optional 1-indexed code cell to execute. Omit to run all code cells.',
          },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional extra env vars to inject for this run only (never logged or returned).',
          },
          timeoutSeconds: {
            type: 'number',
            description: 'Execution timeout in seconds (10-300, default: 120).',
          },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        assertBridgeReady();
        const driveSession = resolveLatestDriveSession();
        if (!driveSession) {
          throw new Error(
            'Google Drive is not connected. Sign in to Google Drive in the ColabControl dashboard first.'
          );
        }
        const target = await resolveNotebookTarget({
          notebookId: args.notebookId,
          name: args.name,
        });
        if (target.source !== 'drive') {
          throw new Error(`"${target.name}" is a GitHub notebook; use run_github_notebook or run_notebook_cell.`);
        }
        if (target.codeCells.length === 0) {
          throw new Error(`Notebook "${target.name}" contains no executable code cells.`);
        }

        const overrideEnv = validateEnvMap(args.env);
        const nbCfg = getNotebookConfigOrDefault(target.id);
        const session = resolveRuntimeForExecution(
          typeof args.runtime === 'string' ? args.runtime : undefined,
          nbCfg.preferredRuntime
        );
        const resolvedEnv = resolveEffectiveNotebookEnv(
          target.id,
          overrideEnv,
          undefined,
          session.id
        );

        let singleCellIndex: number | null = null;
        let cellsToExecute = target.codeCells;
        if (args.cellIndex !== undefined && args.cellIndex !== null) {
          const parsedCell = Number(args.cellIndex);
          if (!Number.isInteger(parsedCell) || parsedCell < 1 || parsedCell > target.codeCells.length) {
            throw new Error(
              `cellIndex must be an integer between 1 and ${target.codeCells.length}.`
            );
          }
          singleCellIndex = parsedCell;
          cellsToExecute = [target.codeCells[parsedCell - 1]];
        }

        const timeoutSeconds = Math.min(300, Math.max(10, Number(args.timeoutSeconds) || 120));
        const startedAt = new Date().toISOString();
        const cellStates: Record<number, CellExecutionState> = {};
        for (let i = 1; i <= target.codeCells.length; i += 1) {
          cellStates[i] = {
            index: i,
            status: singleCellIndex && i !== singleCellIndex ? 'idle' : 'queued',
            startedAt: null,
            endedAt: null,
            exitCode: null,
            errorMessage: null,
          };
        }
        const runState: NotebookRunState = {
          notebookId: target.id,
          notebookName: target.name,
          runtimeId: session.id,
          status: 'running',
          mode: singleCellIndex ? 'cell' : 'all',
          startedAt,
          currentCell: singleCellIndex ?? 1,
          totalCells: target.codeCells.length,
          runningCellIndex: singleCellIndex ?? 1,
          cellStates,
        };
        runs.set(target.id, runState);
        broadcastEvent('run', runState);

        session.status = 'busy';
        session.activeNotebookId = target.id;
        session.activeNotebookName = target.name;
        broadcastEvent('runtime', session);

        appendLog(
          'cli',
          `$ colab exec -s ${session.name} (${target.name}${singleCellIndex ? ` cell ${singleCellIndex}` : ''}, MCP run_drive_notebook)`,
          {
            runtimeId: session.id,
            runtimeName: session.name,
            notebookId: target.id,
            notebookName: target.name,
            cellIndex: singleCellIndex,
          }
        );

        recordRunHistory({
          runId: `run-${crypto.randomBytes(6).toString('hex')}`,
          notebookId: target.id,
          notebookName: target.name,
          runtimeId: session.id,
          runtimeName: session.name,
          accelerator: session.accelerator,
          status: 'running',
          startedAt,
          endedAt: null,
          currentCell: singleCellIndex ?? 1,
          totalCells: target.codeCells.length,
          envKeys: resolvedEnv.effectiveKeys,
          packages: resolvedEnv.config.packages,
          mountDrive: resolvedEnv.config.mountDrive,
          exitCode: null,
          errorMessage: null,
        });

        try {
          const result = await runTempNotebookViaCli(session, cellsToExecute, {
            timeoutSeconds,
            notebookId: target.id,
            notebookName: target.name,
            cellIndex: singleCellIndex,
            env: resolvedEnv.env,
          });
          const ok = result.exitCode === 0 && !result.timedOut;
          runState.status = ok ? 'completed' : 'error';
          runState.runningCellIndex = null;
          if (singleCellIndex && runState.cellStates?.[singleCellIndex]) {
            runState.cellStates[singleCellIndex] = {
              ...runState.cellStates[singleCellIndex],
              status: ok ? 'completed' : 'error',
              endedAt: new Date().toISOString(),
              exitCode: result.exitCode,
              errorMessage: result.timedOut ? `Timed out after ${timeoutSeconds}s` : null,
            };
          }
          broadcastEvent('run', runState);
          finalizeRunningHistoryForNotebook(
            target.id,
            ok ? 'completed' : 'error',
            result.exitCode,
            result.timedOut ? `Timed out after ${timeoutSeconds}s` : null
          );
          return {
            runtime: session.name,
            notebookId: target.id,
            notebookName: target.name,
            cellIndex: singleCellIndex,
            cellCount: target.codeCells.length,
            envKeysInjected: resolvedEnv.effectiveKeys,
            ...result,
          };
        } finally {
          const currentSession = runtimes.get(session.id);
          if (
            currentSession &&
            currentSession.activeNotebookId === target.id &&
            currentSession.status !== 'stopped'
          ) {
            currentSession.activeNotebookId = null;
            currentSession.activeNotebookName = null;
            currentSession.status = 'ready';
            broadcastEvent('runtime', currentSession);
          }
        }
      },
    },
    {
      name: 'run_notebook_cell',
      description:
        'Execute a single 1-indexed code cell from a Google Drive or synced GitHub notebook with automatic global + per-notebook environment variable injection.',
      scope: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          notebookId: { type: 'string', description: 'Google Drive file ID or synced GitHub notebook ID.' },
          name: { type: 'string', description: 'Notebook filename (or partial match).' },
          url: { type: 'string', description: 'Optional direct GitHub .ipynb URL.' },
          cellIndex: { type: 'number', description: '1-indexed code cell number to run.' },
          runtime: {
            type: 'string',
            description: 'Optional runtime ID or session name. Defaults to preferredRuntime or first ready runtime.',
          },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional extra env vars to inject for this run only (never logged or returned).',
          },
          timeoutSeconds: {
            type: 'number',
            description: 'Execution timeout in seconds (5-300, default: 90).',
          },
        },
        required: ['cellIndex'],
        additionalProperties: false,
      },
      handler: async (args) => {
        assertBridgeReady();
        const target = await resolveNotebookTarget(args);
        if (target.codeCells.length === 0) {
          throw new Error(`Notebook "${target.name}" contains no executable code cells.`);
        }
        const cellIndex = Number(args.cellIndex);
        if (!Number.isInteger(cellIndex) || cellIndex < 1 || cellIndex > target.codeCells.length) {
          throw new Error(`cellIndex must be an integer between 1 and ${target.codeCells.length}.`);
        }

        const overrideEnv = validateEnvMap(args.env);
        const nbCfg = getNotebookConfigOrDefault(target.id);
        const session = resolveRuntimeForExecution(
          typeof args.runtime === 'string' ? args.runtime : undefined,
          nbCfg.preferredRuntime
        );
        const resolvedEnv = resolveEffectiveNotebookEnv(
          target.id,
          overrideEnv,
          undefined,
          session.id
        );
        const timeoutSeconds = Math.min(300, Math.max(5, Number(args.timeoutSeconds) || 90));
        const startedAt = new Date().toISOString();

        session.status = 'busy';
        session.activeNotebookId = target.id;
        session.activeNotebookName = target.name;
        broadcastEvent('runtime', session);

        appendLog(
          'cli',
          `$ colab exec -s ${session.name} (${target.name} cell #${cellIndex}, MCP run_notebook_cell)`,
          {
            runtimeId: session.id,
            runtimeName: session.name,
            notebookId: target.id,
            notebookName: target.name,
            cellIndex,
          }
        );

        recordRunHistory({
          runId: `run-${crypto.randomBytes(6).toString('hex')}`,
          notebookId: target.id,
          notebookName: target.name,
          runtimeId: session.id,
          runtimeName: session.name,
          accelerator: session.accelerator,
          status: 'running',
          startedAt,
          endedAt: null,
          currentCell: cellIndex,
          totalCells: target.codeCells.length,
          envKeys: resolvedEnv.effectiveKeys,
          packages: resolvedEnv.config.packages,
          mountDrive: resolvedEnv.config.mountDrive,
          exitCode: null,
          errorMessage: null,
        });

        try {
          const result = await runTempNotebookViaCli(session, [target.codeCells[cellIndex - 1]], {
            timeoutSeconds,
            notebookId: target.id,
            notebookName: target.name,
            cellIndex,
            env: resolvedEnv.env,
          });
          const ok = result.exitCode === 0 && !result.timedOut;
          finalizeRunningHistoryForNotebook(
            target.id,
            ok ? 'completed' : 'error',
            result.exitCode,
            result.timedOut ? `Timed out after ${timeoutSeconds}s` : null
          );
          return {
            runtime: session.name,
            notebookId: target.id,
            notebookName: target.name,
            source: target.source,
            cellIndex,
            totalCodeCells: target.codeCells.length,
            envKeysInjected: resolvedEnv.effectiveKeys,
            ...result,
          };
        } finally {
          const currentSession = runtimes.get(session.id);
          if (
            currentSession &&
            currentSession.activeNotebookId === target.id &&
            currentSession.status !== 'stopped'
          ) {
            currentSession.activeNotebookId = null;
            currentSession.activeNotebookName = null;
            currentSession.status = 'ready';
            broadcastEvent('runtime', currentSession);
          }
        }
      },
    },
    {
      name: 'run_python_code',
      description:
        'Execute Python code on an active Google Colab runtime and return stdout, stderr, and exit code. Optionally pass notebookId to inherit its configured env vars, and/or env overrides.',
      scope: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          runtime: { type: 'string', description: 'Runtime ID or session name.' },
          code: { type: 'string', description: 'Python code to execute.' },
          notebookId: {
            type: 'string',
            description: 'Optional notebook ID whose configured env vars should be injected.',
          },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional extra env vars to inject for this run only (never logged or returned).',
          },
          timeoutSeconds: {
            type: 'number',
            description: 'Execution timeout in seconds (5-300, default: 60).',
          },
        },
        required: ['runtime', 'code'],
        additionalProperties: false,
      },
      handler: async (args) => {
        assertBridgeReady();
        const session = findActiveRuntime(typeof args.runtime === 'string' ? args.runtime : '');
        if (!session) throw new Error('Active runtime not found.');
        if (session.status === 'busy') {
          throw new Error(`Runtime "${session.name}" is currently busy.`);
        }
        const code = typeof args.code === 'string' ? args.code : '';
        if (!code.trim()) throw new Error('code must be a non-empty string.');
        if (Buffer.byteLength(code, 'utf8') > MAX_MCP_CODE_BYTES) {
          throw new Error('code exceeds the 128 KB MCP execution limit.');
        }
        const contextNotebookId =
          typeof args.notebookId === 'string' && args.notebookId.trim()
            ? args.notebookId.trim()
            : undefined;
        const overrideEnv = validateEnvMap(args.env);
        const resolvedEnv = resolveEffectiveNotebookEnv(
          contextNotebookId,
          overrideEnv,
          undefined,
          session.id
        );

        const timeoutSeconds = Math.min(300, Math.max(5, Number(args.timeoutSeconds) || 60));
        const runNotebookId = `mcp-${crypto.randomBytes(6).toString('hex')}`;
        const runNotebookName = `mcp-snippet-${session.name}.py`;
        const startedAt = new Date().toISOString();

        session.status = 'busy';
        session.activeNotebookId = runNotebookId;
        session.activeNotebookName = runNotebookName;
        broadcastEvent('runtime', session);

        appendLog('cli', `$ colab exec -s ${session.name} (MCP run_python_code)`, {
          runtimeId: session.id,
          runtimeName: session.name,
          notebookId: runNotebookId,
          notebookName: runNotebookName,
        });

        recordRunHistory({
          runId: `run-${crypto.randomBytes(6).toString('hex')}`,
          notebookId: runNotebookId,
          notebookName: runNotebookName,
          runtimeId: session.id,
          runtimeName: session.name,
          accelerator: session.accelerator,
          status: 'running',
          startedAt,
          endedAt: null,
          currentCell: 1,
          totalCells: 1,
          envKeys: resolvedEnv.effectiveKeys,
          packages: [],
          mountDrive: false,
          exitCode: null,
          errorMessage: null,
        });

        try {
          const result = await runTempNotebookViaCli(session, [code], {
            timeoutSeconds,
            notebookId: runNotebookId,
            notebookName: runNotebookName,
            cellIndex: 1,
            env: resolvedEnv.env,
          });
          finalizeRunningHistoryForNotebook(
            runNotebookId,
            result.exitCode === 0 && !result.timedOut ? 'completed' : 'error',
            result.exitCode,
            result.timedOut ? `Timed out after ${timeoutSeconds}s` : null
          );
          return {
            runtime: session.name,
            notebookId: runNotebookId,
            envKeysInjected: resolvedEnv.effectiveKeys,
            ...result,
          };
        } finally {
          const currentSession = runtimes.get(session.id);
          if (
            currentSession &&
            currentSession.activeNotebookId === runNotebookId &&
            currentSession.status !== 'stopped'
          ) {
            currentSession.activeNotebookId = null;
            currentSession.activeNotebookName = null;
            currentSession.status = 'ready';
            broadcastEvent('runtime', currentSession);
          }
        }
      },
    },
    {
      name: 'run_github_notebook',
      description:
        'Fetch a validated .ipynb notebook from GitHub and execute its code cells on an active Colab runtime with automatic global + per-notebook env var injection.',
      scope: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          runtime: { type: 'string', description: 'Runtime ID or session name.' },
          url: { type: 'string', description: 'Direct GitHub .ipynb URL.' },
          notebookId: {
            type: 'string',
            description: 'Optional synced GitHub notebook ID to inherit configured env vars.',
          },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional extra env vars to inject for this run only (never logged or returned).',
          },
          timeoutSeconds: {
            type: 'number',
            description: 'Execution timeout in seconds (10-300, default: 120).',
          },
        },
        required: ['runtime', 'url'],
        additionalProperties: false,
      },
      handler: async (args) => {
        assertBridgeReady();
        const session = findActiveRuntime(typeof args.runtime === 'string' ? args.runtime : '');
        if (!session) throw new Error('Active runtime not found.');
        if (session.status === 'busy') {
          throw new Error(`Runtime "${session.name}" is currently busy.`);
        }
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        const parsed = validateAndParseGitHubUrl(url);
        if (parsed.kind !== 'raw_file') {
          throw new Error('Provide a direct GitHub .ipynb file URL.');
        }
        const fetched = await fetchValidatedNotebookFromRawUrl(parsed.rawUrl);
        if (fetched.codeCells.length === 0) {
          throw new Error('Notebook contains no executable code cells.');
        }
        const matchedGh = syncedGithubNotebooks.find((n) => n.githubUrl === url);
        const contextNotebookId =
          typeof args.notebookId === 'string' && args.notebookId.trim()
            ? args.notebookId.trim()
            : matchedGh?.id;
        const overrideEnv = validateEnvMap(args.env);
        const resolvedEnv = resolveEffectiveNotebookEnv(
          contextNotebookId,
          overrideEnv,
          undefined,
          session.id
        );

        const timeoutSeconds = Math.min(300, Math.max(10, Number(args.timeoutSeconds) || 120));
        const notebookId = contextNotebookId ?? `mcp-nb-${crypto.randomBytes(6).toString('hex')}`;
        const startedAt = new Date().toISOString();
        const cellStates: Record<number, CellExecutionState> = {};
        for (let i = 1; i <= fetched.codeCells.length; i += 1) {
          cellStates[i] = {
            index: i,
            status: 'queued',
            startedAt: null,
            endedAt: null,
            exitCode: null,
            errorMessage: null,
          };
        }
        const runState: NotebookRunState = {
          notebookId,
          notebookName: parsed.fileName,
          runtimeId: session.id,
          status: 'running',
          mode: 'all',
          startedAt,
          currentCell: 1,
          totalCells: fetched.codeCells.length,
          runningCellIndex: 1,
          cellStates,
        };
        runs.set(notebookId, runState);
        broadcastEvent('run', runState);

        session.status = 'busy';
        session.activeNotebookId = notebookId;
        session.activeNotebookName = parsed.fileName;
        broadcastEvent('runtime', session);

        recordRunHistory({
          runId: `run-${crypto.randomBytes(6).toString('hex')}`,
          notebookId,
          notebookName: parsed.fileName,
          runtimeId: session.id,
          runtimeName: session.name,
          accelerator: session.accelerator,
          status: 'running',
          startedAt,
          endedAt: null,
          currentCell: 1,
          totalCells: fetched.codeCells.length,
          envKeys: resolvedEnv.effectiveKeys,
          packages: resolvedEnv.config.packages,
          mountDrive: resolvedEnv.config.mountDrive,
          exitCode: null,
          errorMessage: null,
        });

        try {
          const result = await runTempNotebookViaCli(session, fetched.codeCells, {
            timeoutSeconds,
            notebookId,
            notebookName: parsed.fileName,
            env: resolvedEnv.env,
          });
          const ok = result.exitCode === 0 && !result.timedOut;
          runState.status = ok ? 'completed' : 'error';
          runState.runningCellIndex = null;
          broadcastEvent('run', runState);
          finalizeRunningHistoryForNotebook(
            notebookId,
            ok ? 'completed' : 'error',
            result.exitCode,
            result.timedOut ? `Timed out after ${timeoutSeconds}s` : null
          );
          return {
            runtime: session.name,
            notebookId,
            fileName: parsed.fileName,
            cellCount: fetched.codeCells.length,
            envKeysInjected: resolvedEnv.effectiveKeys,
            ...result,
          };
        } finally {
          const currentSession = runtimes.get(session.id);
          if (
            currentSession &&
            currentSession.activeNotebookId === notebookId &&
            currentSession.status !== 'stopped'
          ) {
            currentSession.activeNotebookId = null;
            currentSession.activeNotebookName = null;
            currentSession.status = 'ready';
            broadcastEvent('runtime', currentSession);
          }
        }
      },
    },
    {
      name: 'stop_notebook_cell',
      description: 'Interrupt the currently executing cell of a notebook while keeping its Colab runtime alive.',
      scope: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          notebookId: { type: 'string', description: 'Notebook ID of the running execution.' },
        },
        required: ['notebookId'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const notebookId = typeof args.notebookId === 'string' ? args.notebookId.trim() : '';
        if (!notebookId) throw new Error('notebookId is required.');
        const handle = activeExecutions.get(notebookId);
        handle?.abort();
        activeExecutions.delete(notebookId);
        const run = runs.get(notebookId);
        const session = run ? runtimes.get(run.runtimeId) : undefined;
        if (run) {
          const endedAt = new Date().toISOString();
          const targetCell = run.runningCellIndex ?? run.currentCell ?? null;
          run.status = 'idle';
          run.runningCellIndex = null;
          if (run.cellStates && targetCell && run.cellStates[targetCell]) {
            run.cellStates[targetCell] = {
              ...run.cellStates[targetCell],
              status: 'stopped',
              endedAt,
            };
          }
          broadcastEvent('run', run);
          finalizeRunningHistoryForNotebook(notebookId, 'idle');
        }
        if (session && session.activeNotebookId === notebookId && session.status !== 'stopped') {
          session.activeNotebookId = null;
          session.activeNotebookName = null;
          session.status = 'ready';
          broadcastEvent('runtime', session);
        }
        return { ok: true, notebookId, aborted: Boolean(handle) };
      },
    },
    {
      name: 'stop_notebook',
      description: 'Stop a running notebook execution and disconnect/delete its Colab runtime.',
      scope: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          notebookId: { type: 'string', description: 'Notebook ID of the running execution.' },
        },
        required: ['notebookId'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const notebookId = typeof args.notebookId === 'string' ? args.notebookId.trim() : '';
        if (!notebookId) throw new Error('notebookId is required.');
        const handle = activeExecutions.get(notebookId);
        handle?.abort();
        activeExecutions.delete(notebookId);
        const run = runs.get(notebookId);
        const session = run ? runtimes.get(run.runtimeId) : undefined;
        if (run) {
          run.status = 'idle';
          run.runningCellIndex = null;
          broadcastEvent('run', run);
          finalizeRunningHistoryForNotebook(notebookId, 'idle');
        }
        let deletedRuntimeId: string | null = null;
        if (session && session.status !== 'stopped') {
          deletedRuntimeId = session.id;
          await disconnectAndDeleteRuntime(session);
        }
        return { ok: true, notebookId, deletedRuntimeId };
      },
    },
    {
      name: 'clear_logs',
      description: 'Clear the in-memory ColabControl execution log buffer.',
      scope: 'execute',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        logs.length = 0;
        broadcastEvent('logs_cleared', { ok: true });
        return { ok: true };
      },
    },
  ];

  const MCP_RESOURCES = [
    {
      uri: 'colabcontrol://status',
      name: 'Bridge Status',
      description: 'Live google-colab-cli connection status and runtime summary.',
      mimeType: 'application/json',
    },
    {
      uri: 'colabcontrol://runtimes',
      name: 'Active Runtimes',
      description: 'Current Google Colab runtime sessions and hardware specifications.',
      mimeType: 'application/json',
    },
    {
      uri: 'colabcontrol://runs',
      name: 'Recent Runs',
      description: 'Recent notebook execution history (without secret env values).',
      mimeType: 'application/json',
    },
    {
      uri: 'colabcontrol://notebooks',
      name: 'Notebooks & Env Keys',
      description:
        'Available Google Drive and synced GitHub notebooks plus configured environment variable key names (never secret values).',
      mimeType: 'application/json',
    },
    {
      uri: 'colabcontrol://logs',
      name: 'Execution Logs',
      description: 'Latest 100 execution and CLI log entries.',
      mimeType: 'application/json',
    },
  ];

  function getMcpToolSummaries(): McpToolDefinition[] {
    return MCP_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      scope: t.scope,
      enabled: !mcpDisabledTools.has(t.name),
      inputSchema: t.inputSchema,
    }));
  }

  function getMcpTokenSummaries(): McpTokenSummary[] {
    const list: McpTokenSummary[] = [];
    const envKey = (process.env.MCP_API_KEY || '').trim();
    if (envKey) {
      list.push({
        id: 'env-mcp-api-key',
        name: 'MCP_API_KEY (Environment)',
        prefix: `${envKey.slice(0, Math.min(8, envKey.length))}...`,
        scopes: ['read', 'runtime', 'execute'],
        createdAt: new Date(0).toISOString(),
        lastUsedAt: envTokenLastUsedAt,
        callCount: envTokenCallCount,
        source: 'env',
      });
    }
    for (const tok of mcpTokens.values()) {
      if (tok.expiresAt && Date.now() >= tok.expiresAt) {
        mcpTokens.delete(tok.id);
        continue;
      }
      list.push({
        id: tok.id,
        name: tok.name,
        prefix: tok.prefix,
        scopes: [...tok.scopes],
        createdAt: tok.createdAt,
        lastUsedAt: tok.lastUsedAt,
        callCount: tok.callCount,
        source: tok.source,
        expiresAt: tok.expiresAt ? new Date(tok.expiresAt).toISOString() : null,
      });
    }
    return list.sort((a, b) => (b.createdAt > a.createdAt ? 1 : -1));
  }

  function getMcpStatusPayload(): McpStatusPayload {
    return {
      enabled: mcpEnabled,
      endpointPath: '/api/mcp',
      protocolVersions: MCP_PROTOCOL_VERSIONS,
      envKeyConfigured: Boolean((process.env.MCP_API_KEY || '').trim()),
      tools: getMcpToolSummaries(),
      tokens: getMcpTokenSummaries(),
      activity: mcpActivity.slice(0, 80),
      totalCalls: mcpTotalCalls,
    };
  }

  function recordMcpActivity(entry: Omit<McpActivityEntry, 'id' | 'timestamp'>): void {
    const item: McpActivityEntry = {
      id: `mcp-${crypto.randomBytes(6).toString('hex')}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    mcpActivity.unshift(item);
    if (mcpActivity.length > MAX_MCP_ACTIVITY) {
      mcpActivity.length = MAX_MCP_ACTIVITY;
    }
    broadcastEvent('mcp_activity', item);
  }

  interface AuthenticatedMcpCaller {
    id: string;
    name: string;
    scopes: McpScope[];
    isEnv: boolean;
  }

  function verifyRawMcpToken(rawToken: string): AuthenticatedMcpCaller | null {
    const trimmed = rawToken.trim();
    if (!trimmed) return null;
    const candidateHash = sha256Buffer(trimmed);

    const envKey = (process.env.MCP_API_KEY || '').trim();
    if (envKey && safeHashEquals(candidateHash, sha256Buffer(envKey))) {
      return {
        id: 'env-mcp-api-key',
        name: 'MCP_API_KEY (Env)',
        scopes: ['read', 'runtime', 'execute'],
        isEnv: true,
      };
    }

    for (const stored of mcpTokens.values()) {
      if (stored.expiresAt && Date.now() >= stored.expiresAt) {
        mcpTokens.delete(stored.id);
        continue;
      }
      if (safeHashEquals(candidateHash, stored.hash)) {
        return {
          id: stored.id,
          name: stored.name,
          scopes: stored.scopes,
          isEnv: false,
        };
      }
    }
    return null;
  }

  function authenticateMcpRequest(
    req: Request,
    pathApiKey?: string
  ): AuthenticatedMcpCaller | null {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return verifyRawMcpToken(authHeader.slice(7));
    }
    if (typeof pathApiKey === 'string' && pathApiKey.trim()) {
      return verifyRawMcpToken(pathApiKey);
    }
    const queryKey =
      typeof req.query.api_key === 'string'
        ? req.query.api_key
        : typeof req.query.key === 'string'
          ? req.query.key
          : '';
    if (queryKey.trim()) {
      return verifyRawMcpToken(queryKey);
    }
    return null;
  }

  function setNoCacheReferrerHeaders(res: Response): void {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
  }

  function setOAuthConsentSecurityHeaders(res: Response, redirectUri: string): void {
    let formAction = "'self'";
    try {
      const redirectOrigin = new URL(redirectUri).origin;
      if (redirectOrigin && redirectOrigin !== 'null') {
        formAction = `'self' ${redirectOrigin}`;
      }
    } catch {
      // Keep locked to 'self'
    }
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'`
    );
    setNoCacheReferrerHeaders(res);
  }

  const SAFE_HOST_REGEX = /^[a-zA-Z0-9.-]+(?::[0-9]{1,5})?$/;

  function resolvePublicOrigin(req: Request): string {
    const rawEnvUrl = (process.env.APP_URL || '').trim();
    if (rawEnvUrl && !rawEnvUrl.includes('MY_APP_URL')) {
      try {
        const parsed = new URL(rawEnvUrl);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          return parsed.origin;
        }
      } catch {
        // fallback to validated request headers
      }
    }
    const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const proto = xfProto === 'https' || xfProto === 'http' ? xfProto : req.protocol === 'https' ? 'https' : 'http';
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000')
      .split(',')[0]
      .trim();
    const safeHost = SAFE_HOST_REGEX.test(rawHost) ? rawHost : 'localhost:3000';
    return `${proto}://${safeHost}`;
  }

  function escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isAllowedOAuthRedirectUri(uri: string): boolean {
    try {
      const parsed = new URL(uri);
      if (parsed.username || parsed.password || parsed.hash) return false;
      const host = parsed.hostname.toLowerCase();
      if (
        parsed.protocol === 'http:' &&
        (host === 'localhost' || host === '127.0.0.1')
      ) {
        return true;
      }
      if (parsed.protocol !== 'https:') return false;
      if (
        host === 'chatgpt.com' ||
        host.endsWith('.chatgpt.com') ||
        host === 'chat.openai.com' ||
        host === 'platform.openai.com' ||
        host.endsWith('.openai.com') ||
        host === 'oauth.pstmn.io'
      ) {
        return true;
      }
      // Allow HTTPS loopback/custom callback URIs registered via DCR (no private IP targets)
      if (
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        host === '169.254.169.254'
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function parseRequestedScopes(raw: string): McpScope[] {
    const parts = raw
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const valid = Array.from(
      new Set(parts.filter((s): s is McpScope => MCP_VALID_SCOPES.includes(s as McpScope)))
    );
    return valid.length > 0 ? valid : ['read', 'runtime', 'execute'];
  }

  function renderOAuthConsentPage(opts: {
    clientId: string;
    clientName: string;
    redirectUri: string;
    codeChallenge: string;
    state: string;
    scopes: McpScope[];
    error?: string;
  }): string {
    const scopeList = opts.scopes
      .map((s) => `<li style="margin:4px 0;color:#cbd5e1;font-family:monospace;">${escapeHtml(s)}</li>`)
      .join('');
    const errBlock = opts.error
      ? `<div style="margin:14px 0;padding:10px 12px;border:1px solid rgba(244,63,94,.45);background:rgba(244,63,94,.12);color:#fda4af;border-radius:6px;font-size:13px;">${escapeHtml(opts.error)}</div>`
      : '';
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize ${escapeHtml(opts.clientName)} — ColabControl</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0B1120;color:#e2e8f0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:24px;">
  <div style="width:100%;max-width:440px;background:#0F172A;border:1px solid #1e293b;border-radius:10px;padding:24px;">
    <div style="font-size:12px;font-weight:600;color:#f59e0b;letter-spacing:.04em;text-transform:uppercase;">ColabControl MCP Authorization</div>
    <h1 style="margin:8px 0 6px;font-size:20px;font-weight:600;color:#f8fafc;">Connect ${escapeHtml(opts.clientName)}</h1>
    <p style="margin:0 0 14px;font-size:13px;color:#94a3b8;line-height:1.5;">
      Enter an existing ColabControl MCP access key (or <code style="color:#cbd5e1;">MCP_API_KEY</code>) to approve access for the scopes below. The granted token inherits at most your key's scopes.
    </p>
    <div style="padding:10px 12px;border:1px solid #1e293b;background:#0B1120;border-radius:6px;font-size:12px;color:#94a3b8;">
      <div>Requested scopes:</div>
      <ul style="margin:6px 0 0;padding-left:18px;">${scopeList}</ul>
    </div>
    ${errBlock}
    <form method="POST" action="/oauth/authorize" style="margin-top:16px;">
      <input type="hidden" name="client_id" value="${escapeHtml(opts.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(opts.redirectUri)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(opts.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="S256" />
      <input type="hidden" name="state" value="${escapeHtml(opts.state)}" />
      <input type="hidden" name="scope" value="${escapeHtml(opts.scopes.join(' '))}" />
      <label for="access_key" style="display:block;font-size:12px;font-weight:500;color:#cbd5e1;margin-bottom:6px;">ColabControl Access Key</label>
      <input id="access_key" name="access_key" type="password" required autocomplete="off" placeholder="cc_mcp_..." style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:6px;border:1px solid #334155;background:#0B1120;color:#f8fafc;font-family:monospace;font-size:13px;" />
      <button type="submit" style="margin-top:14px;width:100%;padding:10px 14px;border:0;border-radius:6px;background:#f59e0b;color:#020617;font-weight:600;font-size:13px;cursor:pointer;">Approve Connection</button>
    </form>
    <p style="margin:14px 0 0;font-size:11px;color:#64748b;word-break:break-all;">Callback: ${escapeHtml(opts.redirectUri)}</p>
  </div>
</body>
</html>`;
  }

  function buildBearerChallengeHeader(req: Request): string {
    const origin = resolvePublicOrigin(req);
    return `Bearer realm="ColabControl MCP", resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
  }

  function markCallerUsed(caller: AuthenticatedMcpCaller): void {
    const now = new Date().toISOString();
    mcpTotalCalls += 1;
    if (caller.isEnv) {
      envTokenCallCount += 1;
      envTokenLastUsedAt = now;
      return;
    }
    const stored = mcpTokens.get(caller.id);
    if (stored) {
      stored.callCount += 1;
      stored.lastUsedAt = now;
    }
  }

  // Dashboard MCP Management Endpoints
  app.get('/api/mcp/status', (_req: Request, res: Response) => {
    res.json(getMcpStatusPayload());
  });

  app.patch('/api/mcp/config', (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }
    if (typeof req.body?.enabled === 'boolean') {
      mcpEnabled = req.body.enabled;
    }
    if (typeof req.body?.toolName === 'string' && typeof req.body?.toolEnabled === 'boolean') {
      const exists = MCP_TOOLS.some((t) => t.name === req.body.toolName);
      if (!exists) {
        res.status(404).json({ error: `Unknown MCP tool "${req.body.toolName}".` });
        return;
      }
      if (req.body.toolEnabled) {
        mcpDisabledTools.delete(req.body.toolName);
      } else {
        mcpDisabledTools.add(req.body.toolName);
      }
    }
    const status = getMcpStatusPayload();
    broadcastEvent('mcp_status', status);
    res.json(status);
  });

  app.post('/api/mcp/tokens', (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 60) {
      res.status(400).json({ error: 'Token name is required (max 60 characters).' });
      return;
    }
    const rawScopes: unknown[] = Array.isArray(req.body?.scopes) ? req.body.scopes : ['read'];
    const scopes: McpScope[] = Array.from(
      new Set(
        rawScopes.filter(
          (s): s is McpScope =>
            typeof s === 'string' && MCP_VALID_SCOPES.includes(s as McpScope)
        )
      )
    );
    if (scopes.length === 0) {
      res.status(400).json({ error: 'Select at least one permission scope.' });
      return;
    }
    const id = `tok-${crypto.randomBytes(8).toString('hex')}`;
    const plaintext = `cc_mcp_${crypto.randomBytes(24).toString('base64url')}`;
    const prefix = `${plaintext.slice(0, 12)}...${plaintext.slice(-4)}`;
    const stored: StoredMcpToken = {
      id,
      name,
      prefix,
      hash: sha256Buffer(plaintext),
      scopes,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      callCount: 0,
      source: 'dashboard',
      expiresAt: null,
    };
    mcpTokens.set(id, stored);
    const status = getMcpStatusPayload();
    broadcastEvent('mcp_status', status);
    const summary: McpTokenSummary = {
      id: stored.id,
      name: stored.name,
      prefix: stored.prefix,
      scopes: [...stored.scopes],
      createdAt: stored.createdAt,
      lastUsedAt: null,
      callCount: 0,
      source: 'dashboard',
    };
    res.status(201).json({ token: plaintext, summary, status });
  });

  app.delete('/api/mcp/tokens/:id', (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }
    const tokenId = req.params.id;
    if (!mcpTokens.has(tokenId)) {
      res.status(404).json({ error: 'MCP token not found.' });
      return;
    }
    mcpTokens.delete(tokenId);
    const status = getMcpStatusPayload();
    broadcastEvent('mcp_status', status);
    res.json(status);
  });

  app.delete('/api/mcp/activity', (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }
    mcpActivity.length = 0;
    const status = getMcpStatusPayload();
    broadcastEvent('mcp_status', status);
    res.json(status);
  });

  // Same-origin dashboard sync for env vars, run configs, and imported GitHub notebooks.
  // Secret env values stay strictly in memory for runtime injection and are NEVER returned or logged.
  app.post('/api/mcp/sync', (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }
    try {
      const body = req.body as Record<string, unknown> | undefined;
      if (body && body.globalEnvs !== undefined) {
        const validatedGlobal = validateEnvMap(body.globalEnvs);
        syncedGlobalEnvs = new Map(Object.entries(validatedGlobal));
      }
      if (body && body.notebookEnvs !== undefined) {
        if (
          body.notebookEnvs === null ||
          typeof body.notebookEnvs !== 'object' ||
          Array.isArray(body.notebookEnvs)
        ) {
          throw new Error('notebookEnvs must be an object keyed by notebook ID.');
        }
        const entries = Object.entries(body.notebookEnvs as Record<string, unknown>);
        if (entries.length > 200) {
          throw new Error('Maximum of 200 notebook env configs may be synced.');
        }
        const nextMap = new Map<string, Record<string, string>>();
        for (const [nbId, rawEnv] of entries) {
          const cleanId = nbId.trim();
          if (!cleanId || cleanId.length > 160) continue;
          const validated = validateEnvMap(rawEnv);
          if (Object.keys(validated).length > 0) {
            nextMap.set(cleanId, validated);
          }
        }
        syncedNotebookEnvs.clear();
        for (const [k, v] of nextMap.entries()) {
          syncedNotebookEnvs.set(k, v);
        }
      }
      if (body && body.notebookConfigs !== undefined) {
        if (
          body.notebookConfigs === null ||
          typeof body.notebookConfigs !== 'object' ||
          Array.isArray(body.notebookConfigs)
        ) {
          throw new Error('notebookConfigs must be an object keyed by notebook ID.');
        }
        const nextConfigs = new Map<string, SyncedNotebookConfig>();
        for (const [nbId, rawCfg] of Object.entries(
          body.notebookConfigs as Record<string, unknown>
        ).slice(0, 200)) {
          const cleanId = nbId.trim();
          if (!cleanId || cleanId.length > 160 || !rawCfg || typeof rawCfg !== 'object') continue;
          const rec = rawCfg as Record<string, unknown>;
          nextConfigs.set(cleanId, {
            inheritGlobalEnv: rec.inheritGlobalEnv !== false,
            mountDrive: rec.mountDrive === true,
            packages: validatePackageList(rec.packages),
            preferredRuntime:
              typeof rec.preferredRuntime === 'string' && rec.preferredRuntime.trim()
                ? rec.preferredRuntime.trim().slice(0, 128)
                : undefined,
          });
        }
        syncedNotebookConfigs.clear();
        for (const [k, v] of nextConfigs.entries()) {
          syncedNotebookConfigs.set(k, v);
        }
      }
      if (body && body.githubNotebooks !== undefined) {
        if (!Array.isArray(body.githubNotebooks)) {
          throw new Error('githubNotebooks must be an array.');
        }
        const cleaned: SyncedGithubNotebook[] = [];
        for (const rawNb of body.githubNotebooks.slice(0, MAX_SYNCED_GITHUB_NOTEBOOKS)) {
          if (!rawNb || typeof rawNb !== 'object') continue;
          const rec = rawNb as Record<string, unknown>;
          const id = typeof rec.id === 'string' ? rec.id.trim().slice(0, 160) : '';
          const name = typeof rec.name === 'string' ? rec.name.trim().slice(0, 200) : '';
          if (!id || !name) continue;
          let codeCells: string[] | undefined;
          if (Array.isArray(rec.codeCells)) {
            const cellsOut: string[] = [];
            let totalBytes = 0;
            for (const c of rec.codeCells.slice(0, MAX_SYNCED_CELLS_PER_NB)) {
              if (typeof c !== 'string') continue;
              const bytes = Buffer.byteLength(c, 'utf8');
              if (totalBytes + bytes > MAX_SYNCED_CELL_BYTES) break;
              totalBytes += bytes;
              cellsOut.push(c);
            }
            if (cellsOut.length > 0) codeCells = cellsOut;
          }
          cleaned.push({
            id,
            name,
            githubUrl: typeof rec.githubUrl === 'string' ? rec.githubUrl.trim() : undefined,
            cellCount: typeof rec.cellCount === 'number' ? rec.cellCount : codeCells?.length,
            sizeBytes: typeof rec.sizeBytes === 'number' ? rec.sizeBytes : 0,
            modifiedTime:
              typeof rec.modifiedTime === 'string' ? rec.modifiedTime : new Date().toISOString(),
            webViewLink: typeof rec.webViewLink === 'string' ? rec.webViewLink : '',
            codeCells,
          });
        }
        syncedGithubNotebooks = cleaned;
      }

      const notebookEnvKeys: Record<string, string[]> = {};
      for (const [nbId, map] of syncedNotebookEnvs.entries()) {
        notebookEnvKeys[nbId] = Object.keys(map);
      }
      res.json({
        ok: true,
        globalEnvKeys: Array.from(syncedGlobalEnvs.keys()),
        notebookEnvKeys,
        syncedGithubCount: syncedGithubNotebooks.length,
        driveConnected: Boolean(resolveLatestDriveSession()),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid sync payload.';
      res.status(400).json({ error: msg });
    }
  });

  app.get('/api/mcp/env-summary', (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Forbidden request origin.' });
      return;
    }
    const notebookEnvKeys: Record<string, string[]> = {};
    for (const [nbId, map] of syncedNotebookEnvs.entries()) {
      notebookEnvKeys[nbId] = Object.keys(map);
    }
    res.json({
      globalEnvKeys: Array.from(syncedGlobalEnvs.keys()),
      notebookEnvKeys,
      syncedGithubCount: syncedGithubNotebooks.length,
      driveConnected: Boolean(resolveLatestDriveSession()),
    });
  });

  // Streamable HTTP MCP Endpoint (No wildcard CORS on authenticated endpoint)
  const handleMcpGet = (req: Request, res: Response, pathApiKey?: string): void => {
    if (pathApiKey) setNoCacheReferrerHeaders(res);
    const caller = authenticateMcpRequest(req, pathApiKey);
    if (!caller) {
      if (!pathApiKey) {
        res.setHeader('WWW-Authenticate', buildBearerChallengeHeader(req));
      }
      res.status(401).json({
        error: pathApiKey
          ? 'Unauthorized: invalid or expired MCP access key in URL.'
          : 'Valid Bearer token required.',
      });
      return;
    }
    res.setHeader('Allow', 'POST, DELETE');
    res.status(405).json({
      error: 'Use POST with JSON-RPC 2.0 messages for Streamable HTTP MCP transport.',
    });
  };

  const handleMcpDelete = (req: Request, res: Response, pathApiKey?: string): void => {
    if (pathApiKey) setNoCacheReferrerHeaders(res);
    const caller = authenticateMcpRequest(req, pathApiKey);
    if (!caller) {
      if (!pathApiKey) {
        res.setHeader('WWW-Authenticate', buildBearerChallengeHeader(req));
      }
      res.status(401).json({
        error: pathApiKey
          ? 'Unauthorized: invalid or expired MCP access key in URL.'
          : 'Valid Bearer token required.',
      });
      return;
    }
    const sid = req.headers['mcp-session-id'];
    if (typeof sid === 'string') {
      mcpSessions.delete(sid);
    }
    res.status(200).json({ ok: true });
  };

  app.get('/api/mcp', (req: Request, res: Response) => handleMcpGet(req, res));
  app.get('/api/mcp/key/:apiKey', (req: Request, res: Response) =>
    handleMcpGet(req, res, String(req.params.apiKey || ''))
  );

  app.delete('/api/mcp', (req: Request, res: Response) => handleMcpDelete(req, res));
  app.delete('/api/mcp/key/:apiKey', (req: Request, res: Response) =>
    handleMcpDelete(req, res, String(req.params.apiKey || ''))
  );

  // =========================================================================
  // ChatGPT Developer Mode OAuth 2.1 (PKCE + DCR) & Custom GPT OpenAPI 3.1
  // =========================================================================
  app.get(
    ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/api/mcp'],
    (req: Request, res: Response) => {
      const origin = resolvePublicOrigin(req);
      res.json({
        resource: `${origin}/api/mcp`,
        authorization_servers: [origin],
        scopes_supported: MCP_VALID_SCOPES,
        bearer_methods_supported: ['header'],
        resource_documentation: origin,
      });
    }
  );

  app.get('/.well-known/oauth-authorization-server', (req: Request, res: Response) => {
    const origin = resolvePublicOrigin(req);
    res.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/api/oauth/token`,
      registration_endpoint: `${origin}/api/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      scopes_supported: MCP_VALID_SCOPES,
    });
  });

  app.get('/.well-known/ai-plugin.json', (req: Request, res: Response) => {
    const origin = resolvePublicOrigin(req);
    res.json({
      schema_version: 'v1',
      name_for_human: 'ColabControl',
      name_for_model: 'colabcontrol',
      description_for_human: 'Manage Google Colab runtimes, GitHub notebooks, logs, and Python execution.',
      description_for_model:
        'Control Google Colab runtimes via google-colab-cli: check status, list/create/stop runtimes, restart kernels, inspect GitHub notebooks, execute Python code, and read logs.',
      auth: {
        type: 'user_http',
        authorization_type: 'bearer',
      },
      api: {
        type: 'openapi',
        url: `${origin}/api/mcp/openapi.json`,
      },
      contact_email: 'noreply@example.com',
      legal_info_url: origin,
    });
  });

  app.post('/api/oauth/register', (req: Request, res: Response) => {
    const rawRedirects = Array.isArray(req.body?.redirect_uris) ? req.body.redirect_uris : [];
    const redirectUris = rawRedirects
      .filter((u: unknown): u is string => typeof u === 'string' && isAllowedOAuthRedirectUri(u))
      .slice(0, 10);
    if (redirectUris.length === 0) {
      res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'At least one valid HTTPS (or localhost) redirect_uri is required.' });
      return;
    }
    if (oauthClients.size >= MAX_OAUTH_CLIENTS) {
      const oldestKey = oauthClients.keys().next().value;
      if (oldestKey) oauthClients.delete(oldestKey);
    }
    const clientName =
      typeof req.body?.client_name === 'string' && req.body.client_name.trim()
        ? req.body.client_name.trim().slice(0, 60)
        : 'ChatGPT MCP Client';
    const authMethod =
      req.body?.token_endpoint_auth_method === 'client_secret_post'
        ? 'client_secret_post'
        : 'none';
    const clientId = `cc_client_${crypto.randomBytes(12).toString('base64url')}`;
    const clientSecret =
      authMethod === 'client_secret_post'
        ? `cc_secret_${crypto.randomBytes(24).toString('base64url')}`
        : null;

    oauthClients.set(clientId, {
      clientId,
      clientSecretHash: clientSecret ? sha256Buffer(clientSecret) : null,
      clientName,
      redirectUris,
      tokenEndpointAuthMethod: authMethod,
      createdAt: Date.now(),
    });

    const response: Record<string, unknown> = {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: authMethod,
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };
    if (clientSecret) {
      response.client_secret = clientSecret;
      response.client_secret_expires_at = 0;
    }
    res.status(201).json(response);
  });

  app.get('/oauth/authorize', (req: Request, res: Response) => {
    const responseType = typeof req.query.response_type === 'string' ? req.query.response_type : '';
    const clientId = typeof req.query.client_id === 'string' ? req.query.client_id.trim() : '';
    const redirectUri = typeof req.query.redirect_uri === 'string' ? req.query.redirect_uri.trim() : '';
    const codeChallenge = typeof req.query.code_challenge === 'string' ? req.query.code_challenge.trim() : '';
    const codeChallengeMethod =
      typeof req.query.code_challenge_method === 'string' ? req.query.code_challenge_method.trim() : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const scopeStr = typeof req.query.scope === 'string' ? req.query.scope : '';

    if (responseType !== 'code') {
      res.status(400).type('text/plain').send('Unsupported response_type. Expected "code".');
      return;
    }
    if (!codeChallenge || codeChallengeMethod !== 'S256') {
      res.status(400).type('text/plain').send('PKCE S256 code_challenge is required.');
      return;
    }
    const client = oauthClients.get(clientId);
    const validRedirect = client
      ? client.redirectUris.includes(redirectUri)
      : isAllowedOAuthRedirectUri(redirectUri);
    if (!validRedirect) {
      res.status(400).type('text/plain').send('Invalid or unregistered redirect_uri.');
      return;
    }
    const scopes = parseRequestedScopes(scopeStr);
    setOAuthConsentSecurityHeaders(res, redirectUri);
    res.status(200).type('html').send(
      renderOAuthConsentPage({
        clientId,
        clientName: client?.clientName || 'External MCP Client',
        redirectUri,
        codeChallenge,
        state,
        scopes,
      })
    );
  });

  app.post('/oauth/authorize', (req: Request, res: Response) => {
    const clientId = typeof req.body?.client_id === 'string' ? req.body.client_id.trim() : '';
    const redirectUri = typeof req.body?.redirect_uri === 'string' ? req.body.redirect_uri.trim() : '';
    const codeChallenge = typeof req.body?.code_challenge === 'string' ? req.body.code_challenge.trim() : '';
    const codeChallengeMethod =
      typeof req.body?.code_challenge_method === 'string' ? req.body.code_challenge_method.trim() : '';
    const state = typeof req.body?.state === 'string' ? req.body.state : '';
    const scopeStr = typeof req.body?.scope === 'string' ? req.body.scope : '';
    const accessKey = typeof req.body?.access_key === 'string' ? req.body.access_key : '';

    if (!codeChallenge || codeChallengeMethod !== 'S256') {
      res.status(400).type('text/plain').send('PKCE S256 code_challenge is required.');
      return;
    }
    const client = oauthClients.get(clientId);
    const validRedirect = client
      ? client.redirectUris.includes(redirectUri)
      : isAllowedOAuthRedirectUri(redirectUri);
    if (!validRedirect) {
      res.status(400).type('text/plain').send('Invalid or unregistered redirect_uri.');
      return;
    }

    const requestedScopes = parseRequestedScopes(scopeStr);
    const verified = verifyRawMcpToken(accessKey);
    if (!verified) {
      setOAuthConsentSecurityHeaders(res, redirectUri);
      res.status(401).type('html').send(
        renderOAuthConsentPage({
          clientId,
          clientName: client?.clientName || 'External MCP Client',
          redirectUri,
          codeChallenge,
          state,
          scopes: requestedScopes,
          error: 'Invalid or expired ColabControl access key. Generate one in MCP Server settings first.',
        })
      );
      return;
    }

    const grantedScopes = requestedScopes.filter((s) => verified.scopes.includes(s));
    if (grantedScopes.length === 0) {
      setOAuthConsentSecurityHeaders(res, redirectUri);
      res.status(403).type('html').send(
        renderOAuthConsentPage({
          clientId,
          clientName: client?.clientName || 'External MCP Client',
          redirectUri,
          codeChallenge,
          state,
          scopes: requestedScopes,
          error: 'The provided access key does not include any of the requested scopes.',
        })
      );
      return;
    }

    // Prune expired codes
    for (const [k, v] of oauthCodes.entries()) {
      if (Date.now() >= v.expiresAt) oauthCodes.delete(k);
    }
    if (oauthCodes.size >= MAX_OAUTH_CODES) {
      const oldest = oauthCodes.keys().next().value;
      if (oldest) oauthCodes.delete(oldest);
    }

    const rawCode = `cc_code_${crypto.randomBytes(24).toString('base64url')}`;
    const codeKey = crypto.randomBytes(8).toString('hex');
    oauthCodes.set(codeKey, {
      codeHash: sha256Buffer(rawCode),
      clientId,
      redirectUri,
      codeChallenge,
      scopes: grantedScopes,
      clientName: client?.clientName || 'ChatGPT MCP Client',
      expiresAt: Date.now() + OAUTH_CODE_TTL_MS,
    });

    const redirectTarget = new URL(redirectUri);
    redirectTarget.searchParams.set('code', rawCode);
    if (state) redirectTarget.searchParams.set('state', state);
    setNoCacheReferrerHeaders(res);
    res.redirect(302, redirectTarget.toString());
  });

  app.post('/api/oauth/token', (req: Request, res: Response) => {
    const grantType = typeof req.body?.grant_type === 'string' ? req.body.grant_type : '';
    if (grantType !== 'authorization_code') {
      res.status(400).json({ error: 'unsupported_grant_type' });
      return;
    }
    const rawCode = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const redirectUri = typeof req.body?.redirect_uri === 'string' ? req.body.redirect_uri.trim() : '';
    const clientId = typeof req.body?.client_id === 'string' ? req.body.client_id.trim() : '';
    const clientSecret = typeof req.body?.client_secret === 'string' ? req.body.client_secret : '';
    const codeVerifier = typeof req.body?.code_verifier === 'string' ? req.body.code_verifier.trim() : '';

    if (!rawCode || !codeVerifier) {
      res.status(400).json({ error: 'invalid_request', error_description: 'code and code_verifier are required.' });
      return;
    }

    const candidateHash = sha256Buffer(rawCode);
    let matchedKey: string | null = null;
    let matchedCode: StoredOAuthCode | null = null;
    for (const [k, record] of oauthCodes.entries()) {
      if (Date.now() >= record.expiresAt) {
        oauthCodes.delete(k);
        continue;
      }
      if (safeHashEquals(candidateHash, record.codeHash)) {
        matchedKey = k;
        matchedCode = record;
        break;
      }
    }

    if (!matchedKey || !matchedCode) {
      res.status(400).json({ error: 'invalid_grant', error_description: 'Authorization code is invalid or expired.' });
      return;
    }
    // Single-use code: consume immediately
    oauthCodes.delete(matchedKey);

    if (matchedCode.clientId !== clientId || matchedCode.redirectUri !== redirectUri) {
      res.status(400).json({ error: 'invalid_grant', error_description: 'client_id or redirect_uri mismatch.' });
      return;
    }

    const client = oauthClients.get(clientId);
    if (client?.clientSecretHash) {
      if (!clientSecret || !safeHashEquals(sha256Buffer(clientSecret), client.clientSecretHash)) {
        res.status(401).json({ error: 'invalid_client' });
        return;
      }
    }

    const expectedChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier, 'ascii')
      .digest('base64url');
    if (
      expectedChallenge.length !== matchedCode.codeChallenge.length ||
      !crypto.timingSafeEqual(
        Buffer.from(expectedChallenge, 'utf8'),
        Buffer.from(matchedCode.codeChallenge, 'utf8')
      )
    ) {
      res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed.' });
      return;
    }

    const id = `tok-${crypto.randomBytes(8).toString('hex')}`;
    const accessToken = `cc_oauth_${crypto.randomBytes(24).toString('base64url')}`;
    const prefix = `${accessToken.slice(0, 14)}...${accessToken.slice(-4)}`;
    const stored: StoredMcpToken = {
      id,
      name: `${matchedCode.clientName} (OAuth)`,
      prefix,
      hash: sha256Buffer(accessToken),
      scopes: [...matchedCode.scopes],
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      callCount: 0,
      source: 'oauth',
      expiresAt: Date.now() + OAUTH_TOKEN_TTL_MS,
    };
    mcpTokens.set(id, stored);
    broadcastEvent('mcp_status', getMcpStatusPayload());

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.floor(OAUTH_TOKEN_TTL_MS / 1000),
      scope: matchedCode.scopes.join(' '),
    });
  });

  // OpenAPI 3.1 Schema for ChatGPT Custom GPT Actions (public metadata — zero secrets)
  app.get('/api/mcp/openapi.json', (req: Request, res: Response) => {
    const origin = resolvePublicOrigin(req);
    const paths: Record<string, unknown> = {};
    for (const tool of MCP_TOOLS) {
      if (mcpDisabledTools.has(tool.name)) continue;
      paths[`/api/mcp/tools/${tool.name}`] = {
        post: {
          operationId: tool.name,
          summary: `${tool.name} (${tool.scope} scope)`,
          description: tool.description,
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: tool.inputSchema,
              },
            },
          },
          responses: {
            '200': {
              description: 'Tool executed successfully.',
              content: {
                'application/json': {
                  schema: { type: 'object', additionalProperties: true },
                },
              },
            },
            '401': { description: 'Missing or invalid Bearer access key.' },
            '403': { description: 'Access key lacks the required permission scope or tool is disabled.' },
            '503': { description: 'MCP server is currently paused.' },
          },
        },
      };
    }

    res.json({
      openapi: '3.1.0',
      info: {
        title: 'ColabControl API',
        description:
          'Manage Google Colab runtimes, Google Drive & GitHub notebooks, environment variable keys, logs, and Python execution via ChatGPT Custom GPT Actions.',
        version: '1.0.0',
      },
      servers: [{ url: origin }],
      security: [{ BearerAuth: [] }],
      components: {
        securitySchemes: {
          BearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'MCP Access Key',
          },
        },
      },
      paths,
    });
  });

  // Authenticated REST Tool Bridge for ChatGPT Custom GPT Actions
  app.post('/api/mcp/tools/:name', async (req: Request, res: Response) => {
    const caller = authenticateMcpRequest(req);
    if (!caller) {
      res.setHeader('WWW-Authenticate', buildBearerChallengeHeader(req));
      res.status(401).json({ error: 'Unauthorized: provide a valid Bearer MCP access token.' });
      return;
    }
    if (!mcpEnabled) {
      res.status(503).json({ error: 'ColabControl MCP server is currently disabled.' });
      return;
    }

    const startMs = Date.now();
    const toolName = String(req.params.name || '').trim();
    const tool = MCP_TOOLS.find((t) => t.name === toolName);
    if (!tool) {
      res.status(404).json({ error: `Unknown tool "${toolName}".` });
      return;
    }
    if (mcpDisabledTools.has(tool.name)) {
      recordMcpActivity({
        tokenName: caller.name,
        method: 'rest/tool',
        toolName: tool.name,
        status: 'denied',
        durationMs: Date.now() - startMs,
        summary: `Blocked: tool "${tool.name}" is disabled`,
      });
      res.status(403).json({ error: `Tool "${tool.name}" is disabled in ColabControl.` });
      return;
    }
    if (!caller.scopes.includes(tool.scope)) {
      recordMcpActivity({
        tokenName: caller.name,
        method: 'rest/tool',
        toolName: tool.name,
        status: 'denied',
        durationMs: Date.now() - startMs,
        summary: `Denied: token lacks "${tool.scope}" scope`,
      });
      res.status(403).json({
        error: `Permission denied: "${tool.name}" requires the "${tool.scope}" scope.`,
      });
      return;
    }

    const toolArgs =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    markCallerUsed(caller);
    try {
      const output = await tool.handler(toolArgs);
      const durationMs = Date.now() - startMs;
      recordMcpActivity({
        tokenName: caller.name,
        method: 'rest/tool',
        toolName: tool.name,
        status: 'ok',
        durationMs,
        summary: `Completed in ${durationMs}ms (OpenAPI)`,
      });
      broadcastEvent('mcp_status', getMcpStatusPayload());
      res.json(output);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Tool execution failed.';
      recordMcpActivity({
        tokenName: caller.name,
        method: 'rest/tool',
        toolName: tool.name,
        status: 'error',
        durationMs: Date.now() - startMs,
        summary: message.slice(0, 140),
      });
      broadcastEvent('mcp_status', getMcpStatusPayload());
      res.status(400).json({ error: message });
    }
  });

  const handleMcpPost = async (req: Request, res: Response, pathApiKey?: string): Promise<void> => {
    if (pathApiKey) setNoCacheReferrerHeaders(res);
    const caller = authenticateMcpRequest(req, pathApiKey);
    if (!caller) {
      if (!pathApiKey) {
        res.setHeader('WWW-Authenticate', buildBearerChallengeHeader(req));
      }
      res.status(401).json({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32001,
          message: pathApiKey
            ? 'Unauthorized: invalid or expired MCP access key in URL.'
            : 'Unauthorized: provide a valid Bearer MCP access token.',
        },
      });
      return;
    }
    if (!mcpEnabled) {
      res.status(503).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32002, message: 'ColabControl MCP server is currently disabled.' },
      });
      return;
    }

    const handleSingleMessage = async (
      msg: unknown
    ): Promise<{ response: Record<string, unknown> | null; newSessionId?: string }> => {
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        return {
          response: {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid JSON-RPC request object.' },
          },
        };
      }
      const rpc = msg as {
        jsonrpc?: string;
        id?: string | number | null;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
        return {
          response: {
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            error: { code: -32600, message: 'Invalid JSON-RPC 2.0 message.' },
          },
        };
      }

      const isNotification = rpc.id === undefined;
      const startMs = Date.now();
      const params =
        rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params)
          ? rpc.params
          : {};

      if (rpc.method === 'notifications/initialized' || rpc.method === 'notifications/cancelled') {
        return { response: null };
      }

      if (rpc.method === 'ping') {
        return { response: { jsonrpc: '2.0', id: rpc.id ?? null, result: {} } };
      }

      if (rpc.method === 'initialize') {
        const requestedVersion =
          typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(requestedVersion)
          ? requestedVersion
          : MCP_PROTOCOL_VERSIONS[0];
        const sessionId = `mcp-sess-${crypto.randomBytes(12).toString('hex')}`;
        mcpSessions.set(sessionId, { createdAt: new Date().toISOString(), tokenId: caller.id });
        markCallerUsed(caller);
        recordMcpActivity({
          tokenName: caller.name,
          method: 'initialize',
          toolName: null,
          status: 'ok',
          durationMs: Date.now() - startMs,
          summary: `Connected via MCP ${protocolVersion}`,
        });
        broadcastEvent('mcp_status', getMcpStatusPayload());
        return {
          newSessionId: sessionId,
          response: {
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            result: {
              protocolVersion,
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
              },
              serverInfo: {
                name: 'colabcontrol-mcp',
                version: '1.0.0',
              },
            },
          },
        };
      }

      if (rpc.method === 'tools/list') {
        markCallerUsed(caller);
        const tools = MCP_TOOLS.filter((t) => !mcpDisabledTools.has(t.name)).map((t) => ({
          name: t.name,
          description: `[scope: ${t.scope}] ${t.description}`,
          inputSchema: t.inputSchema,
        }));
        recordMcpActivity({
          tokenName: caller.name,
          method: 'tools/list',
          toolName: null,
          status: 'ok',
          durationMs: Date.now() - startMs,
          summary: `Listed ${tools.length} enabled tool(s)`,
        });
        return {
          response: isNotification ? null : { jsonrpc: '2.0', id: rpc.id ?? null, result: { tools } },
        };
      }

      if (rpc.method === 'tools/call') {
        const toolName = typeof params.name === 'string' ? params.name.trim() : '';
        const toolArgs =
          params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        const tool = MCP_TOOLS.find((t) => t.name === toolName);
        if (!tool) {
          recordMcpActivity({
            tokenName: caller.name,
            method: 'tools/call',
            toolName: toolName || '(missing)',
            status: 'error',
            durationMs: Date.now() - startMs,
            summary: `Unknown tool "${toolName}"`,
          });
          return {
            response: isNotification
              ? null
              : {
                  jsonrpc: '2.0',
                  id: rpc.id ?? null,
                  error: { code: -32602, message: `Unknown tool "${toolName}".` },
                },
          };
        }
        if (mcpDisabledTools.has(tool.name)) {
          recordMcpActivity({
            tokenName: caller.name,
            method: 'tools/call',
            toolName: tool.name,
            status: 'denied',
            durationMs: Date.now() - startMs,
            summary: `Blocked: tool "${tool.name}" is disabled`,
          });
          return {
            response: isNotification
              ? null
              : {
                  jsonrpc: '2.0',
                  id: rpc.id ?? null,
                  result: {
                    isError: true,
                    content: [{ type: 'text', text: `Tool "${tool.name}" is disabled in ColabControl.` }],
                  },
                },
          };
        }
        if (!caller.scopes.includes(tool.scope)) {
          recordMcpActivity({
            tokenName: caller.name,
            method: 'tools/call',
            toolName: tool.name,
            status: 'denied',
            durationMs: Date.now() - startMs,
            summary: `Denied: token lacks "${tool.scope}" scope`,
          });
          return {
            response: isNotification
              ? null
              : {
                  jsonrpc: '2.0',
                  id: rpc.id ?? null,
                  result: {
                    isError: true,
                    content: [
                      {
                        type: 'text',
                        text: `Permission denied: "${tool.name}" requires the "${tool.scope}" scope.`,
                      },
                    ],
                  },
                },
          };
        }

        markCallerUsed(caller);
        try {
          const output = await tool.handler(toolArgs);
          const durationMs = Date.now() - startMs;
          recordMcpActivity({
            tokenName: caller.name,
            method: 'tools/call',
            toolName: tool.name,
            status: 'ok',
            durationMs,
            summary: `Completed in ${durationMs}ms`,
          });
          broadcastEvent('mcp_status', getMcpStatusPayload());
          return {
            response: isNotification
              ? null
              : {
                  jsonrpc: '2.0',
                  id: rpc.id ?? null,
                  result: {
                    content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
                    isError: false,
                  },
                },
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Tool execution failed.';
          recordMcpActivity({
            tokenName: caller.name,
            method: 'tools/call',
            toolName: tool.name,
            status: 'error',
            durationMs: Date.now() - startMs,
            summary: message.slice(0, 140),
          });
          broadcastEvent('mcp_status', getMcpStatusPayload());
          return {
            response: isNotification
              ? null
              : {
                  jsonrpc: '2.0',
                  id: rpc.id ?? null,
                  result: {
                    isError: true,
                    content: [{ type: 'text', text: message }],
                  },
                },
          };
        }
      }

      if (rpc.method === 'resources/list') {
        markCallerUsed(caller);
        return {
          response: isNotification
            ? null
            : { jsonrpc: '2.0', id: rpc.id ?? null, result: { resources: MCP_RESOURCES } },
        };
      }

      if (rpc.method === 'resources/read') {
        const uri = typeof params.uri === 'string' ? params.uri.trim() : '';
        if (!caller.scopes.includes('read')) {
          recordMcpActivity({
            tokenName: caller.name,
            method: 'resources/read',
            toolName: uri,
            status: 'denied',
            durationMs: Date.now() - startMs,
            summary: 'Denied: token lacks "read" scope',
          });
          return {
            response: isNotification
              ? null
              : {
                  jsonrpc: '2.0',
                  id: rpc.id ?? null,
                  error: { code: -32003, message: 'Permission denied: requires "read" scope.' },
                },
          };
        }
        markCallerUsed(caller);
        let payload: unknown;
        if (uri === 'colabcontrol://status') {
          payload = {
            bridge: { ...bridgeInfo },
            activeRuntimes: Array.from(runtimes.values()).filter((r) => r.status !== 'stopped').length,
          };
        } else if (uri === 'colabcontrol://runtimes') {
          payload = Array.from(runtimes.values());
        } else if (uri === 'colabcontrol://runs') {
          payload = runHistory.slice(0, 50);
        } else if (uri === 'colabcontrol://notebooks') {
          const driveSession = resolveLatestDriveSession();
          let driveList: DriveNotebookSummary[] = [];
          let driveError: string | null = null;
          if (driveSession) {
            try {
              driveList = await fetchDriveNotebooksList(driveSession);
            } catch (err) {
              driveError = err instanceof Error ? err.message : 'Unable to list Drive notebooks.';
            }
          }
          payload = {
            driveConnected: Boolean(driveSession) && !driveError,
            driveAccount: driveSession?.email ?? null,
            driveError,
            globalEnvKeys: Array.from(syncedGlobalEnvs.keys()),
            notebooks: [
              ...driveList.map((nb) => ({
                ...nb,
                envKeys: Object.keys(syncedNotebookEnvs.get(nb.id) ?? {}),
              })),
              ...syncedGithubNotebooks.map((nb) => ({
                id: nb.id,
                name: nb.name,
                source: 'github',
                githubUrl: nb.githubUrl ?? null,
                cellCount: nb.cellCount ?? nb.codeCells?.length ?? null,
                modifiedTime: nb.modifiedTime,
                sizeBytes: nb.sizeBytes,
                webViewLink: nb.webViewLink,
                envKeys: Object.keys(syncedNotebookEnvs.get(nb.id) ?? {}),
              })),
            ],
          };
        } else if (uri === 'colabcontrol://logs') {
          payload = logs.slice(-100);
        } else {
          return {
            response: isNotification
              ? null
              : {
                  jsonrpc: '2.0',
                  id: rpc.id ?? null,
                  error: { code: -32002, message: `Unknown resource URI: ${uri}` },
                },
          };
        }
        recordMcpActivity({
          tokenName: caller.name,
          method: 'resources/read',
          toolName: uri,
          status: 'ok',
          durationMs: Date.now() - startMs,
          summary: `Read ${uri}`,
        });
        return {
          response: isNotification
            ? null
            : {
                jsonrpc: '2.0',
                id: rpc.id ?? null,
                result: {
                  contents: [
                    {
                      uri,
                      mimeType: 'application/json',
                      text: JSON.stringify(payload, null, 2),
                    },
                  ],
                },
              },
        };
      }

      return {
        response: isNotification
          ? null
          : {
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              error: { code: -32601, message: `Method not found: ${rpc.method}` },
            },
      };
    };

    try {
      if (Array.isArray(req.body)) {
        const responses: Record<string, unknown>[] = [];
        for (const item of req.body) {
          const outcome = await handleSingleMessage(item);
          if (outcome.newSessionId) {
            res.setHeader('Mcp-Session-Id', outcome.newSessionId);
          }
          if (outcome.response) responses.push(outcome.response);
        }
        if (responses.length === 0) {
          res.status(202).end();
          return;
        }
        res.status(200).json(responses);
        return;
      }

      const outcome = await handleSingleMessage(req.body);
      if (outcome.newSessionId) {
        res.setHeader('Mcp-Session-Id', outcome.newSessionId);
      }
      if (!outcome.response) {
        res.status(202).end();
        return;
      }
      res.status(200).json(outcome.response);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Internal MCP server error.';
      res.status(500).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: msg },
      });
    }
  };

  app.post('/api/mcp', async (req: Request, res: Response) => {
    await handleMcpPost(req, res);
  });

  app.post('/api/mcp/key/:apiKey', async (req: Request, res: Response) => {
    await handleMcpPost(req, res, String(req.params.apiKey || ''));
  });

  // Return JSON 404 for unknown API routes before SPA fallback
  app.all('/api/*', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Serve built production bundle when NODE_ENV=production or whenever dist/index.html exists outside `npm run dev`
  const distPath = path.resolve(__dirname, 'dist');
  const indexHtmlPath = path.join(distPath, 'index.html');
  const hasDistBuild = fs.existsSync(indexHtmlPath);
  const isDevLifecycle = process.env.npm_lifecycle_event === 'dev';
  const isProdMode =
    process.env.NODE_ENV === 'production' || (!isDevLifecycle && hasDistBuild);

  if (!isProdMode) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distPath, { index: 'index.html' }));
    app.get('/assets/*', (_req: Request, res: Response) => {
      res.status(404).type('text/plain').send('Asset not found');
    });
    app.get('*', (_req: Request, res: Response) => {
      if (!fs.existsSync(indexHtmlPath)) {
        res
          .status(503)
          .type('text/plain')
          .send('Production build missing (dist/index.html). Run "npm run build" first.');
        return;
      }
      res.sendFile(indexHtmlPath);
    });
  }

  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(
      `ColabControl server listening on http://0.0.0.0:${port} (mode=${isProdMode ? 'production' : 'development'}, dist=${hasDistBuild})`
    );
    initColabCliBridge();
  });
}

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception in ColabControl server:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection in ColabControl server:', reason);
});

startServer().catch((err) => {
  console.error('Failed to start ColabControl server:', err);
  process.exit(1);
});
