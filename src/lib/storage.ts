import type { EnvVarEntry, NotebookItem, NotebookRunConfig, RunHistoryEntry } from '../types';

const KEYS = {
  notebookEnvs: 'colabcontrol.notebookEnvs.v1',
  globalEnvs: 'colabcontrol.globalEnvs.v1',
  notebookConfigs: 'colabcontrol.notebookConfigs.v1',
  githubNotebooks: 'colabcontrol.githubNotebooks.v1',
  activeRuntimeId: 'colabcontrol.activeRuntimeId.v1',
  runHistory: 'colabcontrol.runHistory.v1',
} as const;

const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export const DEFAULT_NOTEBOOK_CONFIG: NotebookRunConfig = {
  inheritGlobalEnv: true,
  mountDrive: false,
  packages: [],
};

function sanitizeEnvEntries(raw: unknown): EnvVarEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: EnvVarEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const key = typeof rec.key === 'string' ? rec.key.trim() : '';
    const value = typeof rec.value === 'string' ? rec.value : '';
    if (!key || !ENV_KEY_REGEX.test(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({
      id:
        typeof rec.id === 'string' && rec.id.trim()
          ? rec.id
          : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      key,
      value,
    });
  }
  return out;
}

function safeReadJson<T>(storageKey: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function safeWriteJson(storageKey: string, value: unknown): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(value));
  } catch {
    // Ignore quota/private-mode storage errors gracefully
  }
}

export function loadNotebookEnvs(): Record<string, EnvVarEntry[]> {
  const raw = safeReadJson<Record<string, unknown>>(KEYS.notebookEnvs, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, EnvVarEntry[]> = {};
  for (const [nbId, list] of Object.entries(raw)) {
    const cleaned = sanitizeEnvEntries(list);
    if (cleaned.length > 0) {
      result[nbId] = cleaned;
    }
  }
  return result;
}

export function saveNotebookEnvs(envs: Record<string, EnvVarEntry[]>): void {
  safeWriteJson(KEYS.notebookEnvs, envs);
}

export function loadGlobalEnvs(): EnvVarEntry[] {
  const raw = safeReadJson<unknown>(KEYS.globalEnvs, []);
  return sanitizeEnvEntries(raw);
}

export function saveGlobalEnvs(envs: EnvVarEntry[]): void {
  safeWriteJson(KEYS.globalEnvs, sanitizeEnvEntries(envs));
}

export function loadNotebookConfigs(): Record<string, NotebookRunConfig> {
  const raw = safeReadJson<Record<string, unknown>>(KEYS.notebookConfigs, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, NotebookRunConfig> = {};
  for (const [nbId, val] of Object.entries(raw)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    const packages = Array.isArray(rec.packages)
      ? rec.packages.filter((p): p is string => typeof p === 'string' && Boolean(p.trim()))
      : [];
    const preferredRuntime =
      typeof rec.preferredRuntime === 'string' && rec.preferredRuntime.trim()
        ? rec.preferredRuntime.trim()
        : undefined;
    result[nbId] = {
      inheritGlobalEnv: rec.inheritGlobalEnv !== false,
      mountDrive: rec.mountDrive === true,
      packages,
      preferredRuntime,
    };
  }
  return result;
}

export function saveNotebookConfigs(configs: Record<string, NotebookRunConfig>): void {
  safeWriteJson(KEYS.notebookConfigs, configs);
}

export function loadGithubNotebooks(): NotebookItem[] {
  const raw = safeReadJson<unknown>(KEYS.githubNotebooks, []);
  if (!Array.isArray(raw)) return [];
  const out: NotebookItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || typeof rec.name !== 'string') continue;
    out.push({
      id: rec.id,
      name: rec.name,
      source: 'github',
      modifiedTime: typeof rec.modifiedTime === 'string' ? rec.modifiedTime : new Date().toISOString(),
      sizeBytes: typeof rec.sizeBytes === 'number' ? rec.sizeBytes : 0,
      webViewLink: typeof rec.webViewLink === 'string' ? rec.webViewLink : '',
      cellCount: typeof rec.cellCount === 'number' ? rec.cellCount : undefined,
      githubUrl: typeof rec.githubUrl === 'string' ? rec.githubUrl : undefined,
      codeCells: Array.isArray(rec.codeCells)
        ? rec.codeCells.filter((c): c is string => typeof c === 'string')
        : undefined,
    });
  }
  return out;
}

export function saveGithubNotebooks(notebooks: NotebookItem[]): void {
  safeWriteJson(KEYS.githubNotebooks, notebooks);
}

export function loadActiveRuntimeId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(KEYS.activeRuntimeId);
  } catch {
    return null;
  }
}

export function saveActiveRuntimeId(id: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (id) {
      window.localStorage.setItem(KEYS.activeRuntimeId, id);
    } else {
      window.localStorage.removeItem(KEYS.activeRuntimeId);
    }
  } catch {
    // ignore
  }
}

export function resolveEffectiveEnvMap(
  notebookEntries: EnvVarEntry[],
  globalEntries: EnvVarEntry[],
  inheritGlobal: boolean
): Record<string, string> {
  const envMap: Record<string, string> = {};
  if (inheritGlobal) {
    for (const entry of globalEntries) {
      const k = entry.key.trim();
      if (k) envMap[k] = entry.value;
    }
  }
  for (const entry of notebookEntries) {
    const k = entry.key.trim();
    if (k) envMap[k] = entry.value;
  }
  return envMap;
}

const MAX_STORED_RUNS = 100;

export function loadRunHistory(): RunHistoryEntry[] {
  const raw = safeReadJson<unknown>(KEYS.runHistory, []);
  if (!Array.isArray(raw)) return [];
  const out: RunHistoryEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.runId !== 'string' || typeof rec.notebookName !== 'string') continue;
    out.push({
      runId: rec.runId,
      notebookId: typeof rec.notebookId === 'string' ? rec.notebookId : '',
      notebookName: rec.notebookName,
      runtimeId: typeof rec.runtimeId === 'string' ? rec.runtimeId : '',
      runtimeName: typeof rec.runtimeName === 'string' ? rec.runtimeName : 'colab',
      accelerator: (typeof rec.accelerator === 'string' ? rec.accelerator : 'CPU') as RunHistoryEntry['accelerator'],
      status: (typeof rec.status === 'string' ? rec.status : 'idle') as RunHistoryEntry['status'],
      startedAt: typeof rec.startedAt === 'string' ? rec.startedAt : new Date().toISOString(),
      endedAt: typeof rec.endedAt === 'string' ? rec.endedAt : null,
      currentCell: typeof rec.currentCell === 'number' ? rec.currentCell : 0,
      totalCells: typeof rec.totalCells === 'number' ? rec.totalCells : 0,
      envKeys: Array.isArray(rec.envKeys)
        ? rec.envKeys.filter((k): k is string => typeof k === 'string')
        : [],
      packages: Array.isArray(rec.packages)
        ? rec.packages.filter((p): p is string => typeof p === 'string')
        : [],
      mountDrive: rec.mountDrive === true,
      exitCode: typeof rec.exitCode === 'number' ? rec.exitCode : null,
      errorMessage: typeof rec.errorMessage === 'string' ? rec.errorMessage : null,
    });
  }
  return out.slice(0, MAX_STORED_RUNS);
}

export function saveRunHistory(entries: RunHistoryEntry[]): void {
  safeWriteJson(KEYS.runHistory, entries.slice(0, MAX_STORED_RUNS));
}

export function mergeRunHistory(
  localEntries: RunHistoryEntry[],
  serverEntries: RunHistoryEntry[]
): RunHistoryEntry[] {
  const byId = new Map<string, RunHistoryEntry>();
  for (const item of localEntries) {
    byId.set(item.runId, item);
  }
  for (const item of serverEntries) {
    byId.set(item.runId, item);
  }
  const serverIds = new Set(serverEntries.map((s) => s.runId));
  // If a locally cached entry was still marked "running" from a previous server instance, mark it stopped
  const normalized = Array.from(byId.values()).map((entry) => {
    if (entry.status === 'running' && !serverIds.has(entry.runId)) {
      return {
        ...entry,
        status: 'idle' as const,
        endedAt: entry.endedAt ?? new Date().toISOString(),
      };
    }
    return entry;
  });
  normalized.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
  return normalized.slice(0, MAX_STORED_RUNS);
}
