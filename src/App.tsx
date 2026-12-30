/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { FolderGit2, Globe, Menu, Plus, Terminal, X } from 'lucide-react';
import type { User } from 'firebase/auth';
import type {
  AcceleratorType,
  BridgeInfo,
  ColabStatePayload,
  ColabUsageInfo,
  EnvVarEntry,
  GitHubFetchedNotebook,
  LogEntry,
  McpActivityEntry,
  McpScope,
  McpStatusPayload,
  McpTokenSummary,
  NavSection,
  NotebookItem,
  NotebookRunConfig,
  NotebookRunState,
  RunHistoryEntry,
  RuntimeSession,
  TelemetryPoint,
} from './types';
import { googleSignIn, initAuth, logout } from './lib/auth';
import {
  deleteDriveNotebook,
  downloadDriveNotebookCells,
  DriveSessionExpiredError,
  findExistingDriveNotebook,
  listDriveNotebooks,
  saveNotebookToDrive,
} from './lib/drive';
import {
  clearMcpActivity,
  clearRunHistory,
  clearServerLogs,
  createMcpToken,
  createRuntime,
  disconnectColabCliAuth,
  fetchColabState,
  fetchColabUsage,
  fetchMcpStatus,
  probeColabBridge,
  restartRuntimeKernel,
  revokeMcpToken,
  runNotebookCell,
  startNotebookExecution,
  stopNotebookCell,
  stopNotebookExecution,
  stopRuntime,
  syncColabSessions,
  syncMcpWorkspaceState,
  updateMcpConfig,
} from './lib/colabApi';
import {
  DEFAULT_NOTEBOOK_CONFIG,
  loadActiveRuntimeId,
  loadGithubNotebooks,
  loadGlobalEnvs,
  loadNotebookConfigs,
  loadNotebookEnvs,
  loadRunHistory,
  mergeRunHistory,
  resolveEffectiveEnvMap,
  saveActiveRuntimeId,
  saveGithubNotebooks,
  saveGlobalEnvs,
  saveNotebookConfigs,
  saveNotebookEnvs,
  saveRunHistory,
} from './lib/storage';
import { Sidebar } from './components/Sidebar';
import { GitHubImportModal } from './components/GitHubImportModal';
import { NewRuntimeModal } from './components/NewRuntimeModal';
import { NotebookEnvModal } from './components/NotebookEnvModal';
import { RuntimeFilesModal } from './components/RuntimeFilesModal';
import { ColabCliAuthModal } from './components/ColabCliAuthModal';
import { ConfirmDialog } from './components/ConfirmDialog';
import { DashboardView } from './views/DashboardView';
import { NotebooksView } from './views/NotebooksView';
import { RunsView } from './views/RunsView';
import { RuntimesView } from './views/RuntimesView';
import { LogsView } from './views/LogsView';
import { McpView } from './views/McpView';

const SECTION_TITLES: Record<NavSection, string> = {
  dashboard: 'Dashboard',
  notebooks: 'Notebooks',
  runs: 'Recent Runs',
  runtimes: 'Runtimes',
  logs: 'Logs',
  mcp: 'MCP Server',
};

interface PendingConfirm {
  title: string;
  description: string;
  confirmLabel: string;
  variant: 'danger' | 'warning';
  action: () => Promise<void>;
}

interface ToastMessage {
  id: number;
  text: string;
  kind: 'info' | 'error';
}

interface EnvModalState {
  open: boolean;
  notebook: NotebookItem | null;
  initialTab: 'notebook' | 'global' | 'options';
}

export default function App() {
  const [activeSection, setActiveSection] = useState<NavSection>('dashboard');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Google Auth & Drive Notebooks state
  const [user, setUser] = useState<User | null>(null);
  const [driveConnected, setDriveConnected] = useState(false);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [driveNotebooks, setDriveNotebooks] = useState<NotebookItem[]>([]);
  const [githubNotebooks, setGithubNotebooks] = useState<NotebookItem[]>(() =>
    loadGithubNotebooks()
  );
  const [notebookEnvs, setNotebookEnvs] = useState<Record<string, EnvVarEntry[]>>(() =>
    loadNotebookEnvs()
  );
  const [globalEnvs, setGlobalEnvs] = useState<EnvVarEntry[]>(() => loadGlobalEnvs());
  const [notebookConfigs, setNotebookConfigs] = useState<Record<string, NotebookRunConfig>>(() =>
    loadNotebookConfigs()
  );
  const [loadingDrive, setLoadingDrive] = useState(false);
  const [driveError, setDriveError] = useState<string | null>(null);

  // Colab CLI Bridge & Runtime telemetry state
  const [bridge, setBridge] = useState<BridgeInfo>({
    mode: 'cli_missing',
    cliInstalled: false,
    cliVersion: null,
    authAccount: null,
    lastCommand: null,
    checkedAt: new Date().toISOString(),
  });
  const [runtimes, setRuntimes] = useState<RuntimeSession[]>([]);
  const [activeRuntimeId, setActiveRuntimeId] = useState<string | null>(() =>
    loadActiveRuntimeId()
  );
  const [runs, setRuns] = useState<Record<string, NotebookRunState>>({});
  const [runHistory, setRunHistory] = useState<RunHistoryEntry[]>(() => loadRunHistory());
  const [telemetryHistory, setTelemetryHistory] = useState<Record<string, TelemetryPoint[]>>({});
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [logSourceFilter, setLogSourceFilter] = useState<string | null>(null);
  const [usageInfo, setUsageInfo] = useState<ColabUsageInfo | null>(null);
  const [mcpStatus, setMcpStatus] = useState<McpStatusPayload | null>(null);
  const [loadingMcp, setLoadingMcp] = useState(false);

  // Modals & Toasts
  const [githubModalOpen, setGithubModalOpen] = useState(false);
  const [runtimeModalOpen, setRuntimeModalOpen] = useState(false);
  const [cliAuthModalOpen, setCliAuthModalOpen] = useState(false);
  const [envModalState, setEnvModalState] = useState<EnvModalState>({
    open: false,
    notebook: null,
    initialTab: 'notebook',
  });
  const [filesModalRuntime, setFilesModalRuntime] = useState<RuntimeSession | null>(null);
  const [startingNotebookId, setStartingNotebookId] = useState<string | null>(null);
  const [startingCellKey, setStartingCellKey] = useState<string | null>(null);
  const [inspectedNotebookId, setInspectedNotebookId] = useState<string | null>(null);
  const [notebookCellsMap, setNotebookCellsMap] = useState<Record<string, string[]>>({});
  const [loadingCellsId, setLoadingCellsId] = useState<string | null>(null);
  const [cellsErrorMap, setCellsErrorMap] = useState<Record<string, string | null>>({});
  const [confirmState, setConfirmState] = useState<PendingConfirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);

  // Keep persisted browser state synchronized on every change
  useEffect(() => {
    saveNotebookEnvs(notebookEnvs);
  }, [notebookEnvs]);

  useEffect(() => {
    saveGlobalEnvs(globalEnvs);
  }, [globalEnvs]);

  useEffect(() => {
    saveNotebookConfigs(notebookConfigs);
  }, [notebookConfigs]);

  useEffect(() => {
    saveGithubNotebooks(githubNotebooks);
  }, [githubNotebooks]);

  useEffect(() => {
    saveActiveRuntimeId(activeRuntimeId);
  }, [activeRuntimeId]);

  useEffect(() => {
    saveRunHistory(runHistory);
  }, [runHistory]);

  // Sync env vars (kept strictly in server memory, never returned/logged), run configs, and
  // imported GitHub notebooks so MCP agents and ChatGPT can inspect and run them.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const globalMap: Record<string, string> = {};
      for (const entry of globalEnvs) {
        const k = entry.key.trim();
        if (k) globalMap[k] = entry.value;
      }
      const nbEnvMap: Record<string, Record<string, string>> = {};
      for (const [nbId, entries] of Object.entries(notebookEnvs)) {
        const map: Record<string, string> = {};
        for (const entry of entries) {
          const k = entry.key.trim();
          if (k) map[k] = entry.value;
        }
        if (Object.keys(map).length > 0) {
          nbEnvMap[nbId] = map;
        }
      }
      syncMcpWorkspaceState({
        globalEnvs: globalMap,
        notebookEnvs: nbEnvMap,
        notebookConfigs,
        githubNotebooks: githubNotebooks.map((nb) => ({
          id: nb.id,
          name: nb.name,
          githubUrl: nb.githubUrl,
          cellCount: nb.cellCount,
          sizeBytes: nb.sizeBytes,
          modifiedTime: nb.modifiedTime,
          webViewLink: nb.webViewLink,
          codeCells: nb.codeCells,
        })),
      }).catch(() => {
        // Ignore silent background sync errors when server is restarting
      });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [globalEnvs, notebookEnvs, notebookConfigs, githubNotebooks]);

  const showToast = useCallback((text: string, kind: 'info' | 'error' = 'info') => {
    const id = Date.now();
    setToast({ id, text, kind });
    setTimeout(() => {
      setToast((prev) => (prev?.id === id ? null : prev));
    }, 3600);
  }, []);

  const loadDriveFiles = useCallback(async () => {
    setLoadingDrive(true);
    setDriveError(null);
    try {
      const files = await listDriveNotebooks();
      setDriveNotebooks(files);
      setDriveConnected(true);
    } catch (err) {
      if (err instanceof DriveSessionExpiredError) {
        setDriveConnected(false);
        setDriveError(null);
      } else {
        const msg = err instanceof Error ? err.message : 'Failed to load Google Drive notebooks.';
        setDriveError(msg);
      }
    } finally {
      setLoadingDrive(false);
    }
  }, []);

  useEffect(() => {
    const unsub = initAuth(
      (authedUser, hasDriveSession) => {
        setUser(authedUser);
        setDriveConnected(hasDriveSession);
        if (hasDriveSession) {
          loadDriveFiles();
        }
      },
      () => {
        setUser(null);
        setDriveConnected(false);
        setDriveNotebooks([]);
      }
    );
    return () => unsub();
  }, [loadDriveFiles]);

  const applyColabState = useCallback((state: ColabStatePayload) => {
    setBridge(state.bridge);
    setRuntimes(state.runtimes);
    setRuns(state.runs);
    setRunHistory((prev) => mergeRunHistory(prev, state.runHistory ?? []));
    setTelemetryHistory(state.telemetryHistory);
    setLogs(state.logs);
    setActiveRuntimeId((prev) => {
      if (prev && state.runtimes.some((r) => r.id === prev && r.status !== 'stopped')) {
        return prev;
      }
      const firstActive = state.runtimes.find((r) => r.status !== 'stopped');
      return firstActive?.id ?? null;
    });
  }, []);

  useEffect(() => {
    let closed = false;

    fetchColabState()
      .then((state) => {
        if (!closed) applyColabState(state);
      })
      .catch(() => {
        // SSE will retry
      });

    setLoadingMcp(true);
    fetchMcpStatus()
      .then((status) => {
        if (!closed) setMcpStatus(status);
      })
      .catch(() => {
        // ignore until opened or refreshed
      })
      .finally(() => {
        if (!closed) setLoadingMcp(false);
      });

    const source = new EventSource('/api/colab/stream');

    source.addEventListener('init', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data) as ColabStatePayload;
        applyColabState(payload);
      } catch {
        // ignore
      }
    });

    source.addEventListener('bridge', (ev) => {
      try {
        const info = JSON.parse((ev as MessageEvent).data) as BridgeInfo;
        setBridge(info);
      } catch {
        // ignore
      }
    });

    source.addEventListener('runtime', (ev) => {
      try {
        const updated = JSON.parse((ev as MessageEvent).data) as RuntimeSession;
        setRuntimes((prev) => {
          const exists = prev.some((r) => r.id === updated.id);
          return exists
            ? prev.map((r) => (r.id === updated.id ? updated : r))
            : [updated, ...prev];
        });
        setActiveRuntimeId((prev) => {
          if (prev && prev !== updated.id) return prev;
          if (updated.status !== 'stopped') return updated.id;
          return null;
        });
      } catch {
        // ignore
      }
    });

    source.addEventListener('runtime_deleted', (ev) => {
      try {
        const { id } = JSON.parse((ev as MessageEvent).data) as { id: string };
        setRuntimes((prev) => {
          const remaining = prev.filter((r) => r.id !== id);
          setActiveRuntimeId((cur) => {
            if (cur && cur !== id) return cur;
            return remaining.find((r) => r.status !== 'stopped')?.id ?? null;
          });
          return remaining;
        });
        setTelemetryHistory((prev) => {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
      } catch {
        // ignore
      }
    });

    source.addEventListener('telemetry', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as {
          runtimeId: string;
          point: TelemetryPoint;
        };
        setRuntimes((prev) =>
          prev.map((r) =>
            r.id === data.runtimeId ? { ...r, latestTelemetry: data.point } : r
          )
        );
        setTelemetryHistory((prev) => {
          const list = [...(prev[data.runtimeId] ?? []), data.point];
          if (list.length > 60) list.splice(0, list.length - 60);
          return { ...prev, [data.runtimeId]: list };
        });
      } catch {
        // ignore
      }
    });

    source.addEventListener('run', (ev) => {
      try {
        const run = JSON.parse((ev as MessageEvent).data) as NotebookRunState;
        setRuns((prev) => ({ ...prev, [run.notebookId]: run }));
      } catch {
        // ignore
      }
    });

    source.addEventListener('run_history', (ev) => {
      try {
        const entry = JSON.parse((ev as MessageEvent).data) as RunHistoryEntry;
        setRunHistory((prev) => mergeRunHistory(prev, [entry]));
      } catch {
        // ignore
      }
    });

    source.addEventListener('runs_cleared', () => {
      setRunHistory((prev) => prev.filter((r) => r.status === 'running'));
    });

    source.addEventListener('log', (ev) => {
      try {
        const entry = JSON.parse((ev as MessageEvent).data) as LogEntry;
        setLogs((prev) => {
          if (prev.some((l) => l.id === entry.id)) return prev;
          const next = [...prev, entry];
          return next.length > 400 ? next.slice(next.length - 400) : next;
        });
      } catch {
        // ignore
      }
    });

    source.addEventListener('logs_cleared', () => {
      setLogs([]);
    });

    source.addEventListener('mcp_status', (ev) => {
      try {
        const nextStatus = JSON.parse((ev as MessageEvent).data) as McpStatusPayload;
        setMcpStatus(nextStatus);
      } catch {
        // ignore
      }
    });

    source.addEventListener('mcp_activity', (ev) => {
      try {
        const entry = JSON.parse((ev as MessageEvent).data) as McpActivityEntry;
        setMcpStatus((prev) => {
          if (!prev) return prev;
          if (prev.activity.some((a) => a.id === entry.id)) return prev;
          return {
            ...prev,
            activity: [entry, ...prev.activity].slice(0, 80),
          };
        });
      } catch {
        // ignore
      }
    });

    return () => {
      closed = true;
      source.close();
    };
  }, [applyColabState]);

  const handleSignIn = async () => {
    setIsLoggingIn(true);
    setDriveError(null);
    try {
      const result = await googleSignIn();
      if (result) {
        setUser(result.user);
        setDriveConnected(true);
        showToast(`Signed in as ${result.user.email || result.user.displayName}`);
        await loadDriveFiles();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google Sign-In failed.';
      showToast(msg, 'error');
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleSignOut = async () => {
    try {
      await logout();
      setUser(null);
      setDriveConnected(false);
      setDriveNotebooks([]);
      setDriveError(null);
      showToast('Signed out of Google account');
    } catch {
      showToast('Sign-out failed', 'error');
    }
  };

  const notebooks: NotebookItem[] = useMemo(
    () => [...githubNotebooks, ...driveNotebooks],
    [githubNotebooks, driveNotebooks]
  );

  const activeRuntime = useMemo(() => {
    const matched = runtimes.find((r) => r.id === activeRuntimeId && r.status !== 'stopped');
    if (matched) return matched;
    return runtimes.find((r) => r.status !== 'stopped') ?? null;
  }, [runtimes, activeRuntimeId]);

  const runningCount = useMemo(
    () => Object.values(runs).filter((r) => r.status === 'running').length,
    [runs]
  );

  const handleOpenNotebookEnv = (
    nb: NotebookItem,
    initialTab: 'notebook' | 'global' | 'options' = 'notebook'
  ) => {
    setEnvModalState({ open: true, notebook: nb, initialTab });
  };

  const handleOpenGlobalEnv = () => {
    setEnvModalState({ open: true, notebook: null, initialTab: 'global' });
  };

  const handleSaveNotebookEnvAndConfig = (
    notebookId: string,
    entries: EnvVarEntry[],
    config: NotebookRunConfig,
    nextGlobalEnvs: EnvVarEntry[]
  ) => {
    setNotebookEnvs((prev) => {
      const next = { ...prev };
      if (entries.length === 0) {
        delete next[notebookId];
      } else {
        next[notebookId] = entries;
      }
      saveNotebookEnvs(next);
      return next;
    });

    setNotebookConfigs((prev) => {
      const next = { ...prev, [notebookId]: config };
      saveNotebookConfigs(next);
      return next;
    });

    setGlobalEnvs(nextGlobalEnvs);
    saveGlobalEnvs(nextGlobalEnvs);

    const effCount = Object.keys(
      resolveEffectiveEnvMap(entries, nextGlobalEnvs, config.inheritGlobalEnv)
    ).length;
    showToast(
      effCount > 0
        ? `Saved config & ${effCount} active env var(s) (persisted)`
        : 'Saved notebook config (persisted)'
    );
  };

  const handleSaveGlobalOnly = (nextGlobalEnvs: EnvVarEntry[]) => {
    setGlobalEnvs(nextGlobalEnvs);
    saveGlobalEnvs(nextGlobalEnvs);
    showToast(
      nextGlobalEnvs.length > 0
        ? `Saved ${nextGlobalEnvs.length} global env var(s) (persisted)`
        : 'Cleared global environment variables'
    );
  };

  const handlePreferredRuntimeChange = (notebookId: string, runtimeChoice: string) => {
    setNotebookConfigs((prev) => {
      const current = prev[notebookId] ?? DEFAULT_NOTEBOOK_CONFIG;
      const next = {
        ...prev,
        [notebookId]: {
          ...current,
          preferredRuntime: runtimeChoice || undefined,
        },
      };
      saveNotebookConfigs(next);
      return next;
    });
  };

  const handleCreateRuntime = async (name: string, accelerator: AcceleratorType) => {
    const created = await createRuntime(name, accelerator);
    setActiveRuntimeId(created.id);
    showToast(`Provisioned runtime "${created.name}" (${created.specs.label})`);
  };

  const handleRequestStopRuntime = (rt: RuntimeSession) => {
    setConfirmState({
      title: `Stop & disconnect runtime "${rt.name}"?`,
      description: rt.activeNotebookName
        ? `This stops "${rt.activeNotebookName}", disconnects "${rt.name}" (${rt.specs.label}) on Google Colab, and deletes the runtime.`
        : `This disconnects "${rt.name}" (${rt.specs.label}) on Google Colab and deletes the runtime.`,
      confirmLabel: 'Stop & Disconnect',
      variant: 'danger',
      action: async () => {
        await stopRuntime(rt.id);
        setRuntimes((prev) => prev.filter((r) => r.id !== rt.id));
        showToast(`Disconnected and deleted runtime "${rt.name}"`);
      },
    });
  };

  const handleRestartKernel = async (rt: RuntimeSession) => {
    try {
      await restartRuntimeKernel(rt.id);
      showToast(`Restarted kernel for "${rt.name}"`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to restart kernel.';
      showToast(msg, 'error');
    }
  };

  const handleFetchUsage = async () => {
    try {
      const info = await fetchColabUsage();
      setUsageInfo(info);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to fetch Colab compute usage.';
      showToast(msg, 'error');
    }
  };

  const loadNotebookCells = useCallback(
    async (nb: NotebookItem, forceReload = false): Promise<string[] | null> => {
      if (!forceReload) {
        const cached = notebookCellsMap[nb.id] ?? nb.codeCells;
        if (cached && cached.length > 0) {
          if (!notebookCellsMap[nb.id]) {
            setNotebookCellsMap((prev) => ({ ...prev, [nb.id]: cached }));
          }
          return cached;
        }
      }
      if (nb.source === 'github') {
        const cells = nb.codeCells ?? [];
        setNotebookCellsMap((prev) => ({ ...prev, [nb.id]: cells }));
        return cells;
      }
      if (!driveConnected) {
        const msg = 'Reconnect Google Drive to detect notebook cells.';
        setCellsErrorMap((prev) => ({ ...prev, [nb.id]: msg }));
        showToast(msg, 'error');
        return null;
      }
      setLoadingCellsId(nb.id);
      setCellsErrorMap((prev) => ({ ...prev, [nb.id]: null }));
      try {
        const downloaded = await downloadDriveNotebookCells(nb.id);
        setNotebookCellsMap((prev) => ({ ...prev, [nb.id]: downloaded.codeCells }));
        setDriveNotebooks((prev) =>
          prev.map((item) =>
            item.id === nb.id
              ? { ...item, cellCount: downloaded.codeCells.length, codeCells: downloaded.codeCells }
              : item
          )
        );
        return downloaded.codeCells;
      } catch (err) {
        if (err instanceof DriveSessionExpiredError) {
          setDriveConnected(false);
        }
        const msg = err instanceof Error ? err.message : 'Failed to load notebook cells from Drive.';
        setCellsErrorMap((prev) => ({ ...prev, [nb.id]: msg }));
        showToast(msg, 'error');
        return null;
      } finally {
        setLoadingCellsId((prev) => (prev === nb.id ? null : prev));
      }
    },
    [driveConnected, notebookCellsMap, showToast]
  );

  const handleInspectNotebookCells = useCallback(
    (nb: NotebookItem, navigateToNotebooks = false) => {
      setInspectedNotebookId((prev) => {
        if (!navigateToNotebooks && prev === nb.id) return null;
        return nb.id;
      });
      if (navigateToNotebooks) {
        setActiveSection('notebooks');
      }
      void loadNotebookCells(nb, false);
    },
    [loadNotebookCells]
  );

  const handleStartNotebook = async (nb: NotebookItem, explicitRuntimeId?: string) => {
    if (bridge.mode === 'cli_unauthenticated') {
      setCliAuthModalOpen(true);
      return;
    }
    if (bridge.mode !== 'cli') {
      showToast('google-colab-cli is not installed on this server.', 'error');
      return;
    }

    const cfg = notebookConfigs[nb.id] ?? DEFAULT_NOTEBOOK_CONFIG;
    const savedPreferred = cfg.preferredRuntime;
    const preferredValid =
      savedPreferred &&
      (savedPreferred.startsWith('auto:') ||
        runtimes.some((r) => r.id === savedPreferred && r.status !== 'stopped'));

    const targetRuntimeId =
      explicitRuntimeId ??
      (preferredValid ? savedPreferred : undefined) ??
      activeRuntime?.id ??
      'auto:CPU';

    setStartingNotebookId(nb.id);

    try {
      const cells = await loadNotebookCells(nb, false);
      if (!cells || cells.length === 0) {
        if (cells !== null) {
          showToast('Notebook has no executable code cells.', 'error');
        }
        return;
      }

      setInspectedNotebookId(nb.id);

      const envMap = resolveEffectiveEnvMap(
        notebookEnvs[nb.id] ?? [],
        globalEnvs,
        cfg.inheritGlobalEnv !== false
      );

      if (targetRuntimeId.startsWith('auto:')) {
        showToast(`Provisioning Colab runtime for ${nb.name}...`);
      }

      const result = await startNotebookExecution({
        notebookId: nb.id,
        notebookName: nb.name,
        runtimeId: targetRuntimeId,
        cells,
        env: envMap,
        mountDrive: cfg.mountDrive,
        packages: cfg.packages,
      });
      if (result.runtime?.id) {
        setActiveRuntimeId(result.runtime.id);
      }
      showToast(`Started ${nb.name} (${cells.length} cells) on ${result.runtime?.name ?? 'Colab'}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to start notebook.';
      showToast(msg, 'error');
    } finally {
      setStartingNotebookId((prev) => (prev === nb.id ? null : prev));
    }
  };

  const handleRunNotebookCell = async (
    nb: NotebookItem,
    cellIndex: number,
    code: string,
    explicitRuntimeId?: string
  ) => {
    if (bridge.mode === 'cli_unauthenticated') {
      setCliAuthModalOpen(true);
      return;
    }
    if (bridge.mode !== 'cli') {
      showToast('google-colab-cli is not installed on this server.', 'error');
      return;
    }

    const cfg = notebookConfigs[nb.id] ?? DEFAULT_NOTEBOOK_CONFIG;
    const savedPreferred = cfg.preferredRuntime;
    const preferredValid =
      savedPreferred &&
      (savedPreferred.startsWith('auto:') ||
        runtimes.some((r) => r.id === savedPreferred && r.status !== 'stopped'));

    const targetRuntimeId =
      explicitRuntimeId ??
      (preferredValid ? savedPreferred : undefined) ??
      activeRuntime?.id ??
      'auto:CPU';

    const cellKey = `${nb.id}:${cellIndex}`;
    setStartingCellKey(cellKey);

    try {
      const envMap = resolveEffectiveEnvMap(
        notebookEnvs[nb.id] ?? [],
        globalEnvs,
        cfg.inheritGlobalEnv !== false
      );
      const totalCells =
        (notebookCellsMap[nb.id] ?? nb.codeCells)?.length ?? nb.cellCount ?? cellIndex;

      if (targetRuntimeId.startsWith('auto:')) {
        showToast(`Provisioning Colab runtime for Cell ${cellIndex}...`);
      }

      const result = await runNotebookCell({
        notebookId: nb.id,
        notebookName: nb.name,
        runtimeId: targetRuntimeId,
        cellIndex,
        totalCells,
        code,
        env: envMap,
      });
      if (result.runtime?.id) {
        setActiveRuntimeId(result.runtime.id);
      }
      showToast(`Running Cell ${cellIndex}/${totalCells} on ${result.runtime?.name ?? 'Colab'}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Failed to run Cell ${cellIndex}.`;
      showToast(msg, 'error');
    } finally {
      setStartingCellKey((prev) => (prev === cellKey ? null : prev));
    }
  };

  const handleStopNotebookCell = async (notebookId: string, cellIndex?: number) => {
    try {
      const res = await stopNotebookCell(notebookId, cellIndex);
      showToast(
        res.stoppedCell
          ? `Stopped Cell ${res.stoppedCell} (runtime kept active)`
          : 'Stopped running cell (runtime kept active)'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to stop cell.';
      showToast(msg, 'error');
    }
  };

  const handleStopNotebook = async (notebookId: string) => {
    try {
      const res = await stopNotebookExecution(notebookId);
      if (res.deletedRuntimeId) {
        setRuntimes((prev) => prev.filter((r) => r.id !== res.deletedRuntimeId));
      }
      showToast(
        res.deletedRuntimeId
          ? 'Stopped notebook and disconnected runtime'
          : 'Notebook execution stopped'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to stop notebook.';
      showToast(msg, 'error');
    }
  };

  const handleGitHubImportComplete = async (fetched: GitHubFetchedNotebook) => {
    if (user && driveConnected) {
      try {
        const existing = await findExistingDriveNotebook(fetched.fileName);
        if (existing) {
          setConfirmState({
            title: `Overwrite "${fetched.fileName}" in Google Drive?`,
            description: `A file named "${fetched.fileName}" already exists in your Google Drive. Confirm to replace its contents with the GitHub notebook.`,
            confirmLabel: 'Overwrite File',
            variant: 'warning',
            action: async () => {
              const saved = await saveNotebookToDrive(
                fetched.fileName,
                fetched.rawJson,
                existing.id
              );
              setDriveNotebooks((prev) => [
                { ...saved, cellCount: fetched.cellCount, codeCells: fetched.codeCells },
                ...prev.filter((f) => f.id !== saved.id),
              ]);
              showToast(`Updated "${saved.name}" in Google Drive`);
            },
          });
          return;
        }

        const saved = await saveNotebookToDrive(fetched.fileName, fetched.rawJson);
        setDriveNotebooks((prev) => [
          { ...saved, cellCount: fetched.cellCount, codeCells: fetched.codeCells },
          ...prev,
        ]);
        showToast(`Saved "${saved.name}" to Google Drive / Colab Notebooks`);
        return;
      } catch (err) {
        if (err instanceof DriveSessionExpiredError) {
          setDriveConnected(false);
        }
        throw err;
      }
    }

    const stableId = `gh:${fetched.blobUrl}`;
    const importedNb: NotebookItem = {
      id: stableId,
      name: fetched.fileName,
      source: 'github',
      modifiedTime: new Date().toISOString(),
      sizeBytes: fetched.sizeBytes,
      webViewLink: `https://colab.research.google.com/github/${fetched.blobUrl.replace(/^https:\/\/github\.com\//, '')}`,
      cellCount: fetched.cellCount,
      githubUrl: fetched.blobUrl,
      codeCells: fetched.codeCells,
    };
    setGithubNotebooks((prev) => {
      const next = [importedNb, ...prev.filter((item) => item.id !== stableId)];
      saveGithubNotebooks(next);
      return next;
    });
    showToast(`Imported "${importedNb.name}" (${fetched.cellCount} cells)`);
  };

  const handleRequestDeleteNotebook = (nb: NotebookItem) => {
    const isDrive = nb.source === 'drive';
    setConfirmState({
      title: isDrive ? `Delete "${nb.name}" from Google Drive?` : `Remove "${nb.name}"?`,
      description: isDrive
        ? `This permanently deletes "${nb.name}" from your Google Drive. This action cannot be undone.`
        : `Remove "${nb.name}" from your workspace list?`,
      confirmLabel: isDrive ? 'Delete from Drive' : 'Remove',
      variant: 'danger',
      action: async () => {
        if (runs[nb.id]?.status === 'running') {
          await stopNotebookExecution(nb.id);
        }
        if (isDrive) {
          try {
            await deleteDriveNotebook(nb.id);
          } catch (err) {
            if (err instanceof DriveSessionExpiredError) {
              setDriveConnected(false);
            }
            throw err;
          }
          setDriveNotebooks((prev) => prev.filter((item) => item.id !== nb.id));
          showToast(`Deleted "${nb.name}" from Google Drive`);
        } else {
          setGithubNotebooks((prev) => {
            const next = prev.filter((item) => item.id !== nb.id);
            saveGithubNotebooks(next);
            return next;
          });
          showToast(`Removed "${nb.name}"`);
        }
      },
    });
  };

  const executeConfirm = async () => {
    if (!confirmState) return;
    setConfirmBusy(true);
    try {
      await confirmState.action();
      setConfirmState(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Action failed.';
      showToast(msg, 'error');
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleClearLogs = async () => {
    try {
      await clearServerLogs();
      setLogs([]);
    } catch {
      showToast('Failed to clear logs', 'error');
    }
  };

  const handleClearRunHistory = async () => {
    try {
      await clearRunHistory();
      setRunHistory((prev) => {
        const next = prev.filter((r) => r.status === 'running');
        saveRunHistory(next);
        return next;
      });
      showToast('Cleared finished run history');
    } catch {
      showToast('Failed to clear run history', 'error');
    }
  };

  const handleViewRunLogs = (sourceName: string) => {
    setLogSourceFilter(sourceName);
    setActiveSection('logs');
  };

  const handleProbeBridge = async () => {
    const info = await probeColabBridge();
    setBridge(info);
    showToast(
      info.mode === 'cli'
        ? `Connected to google-colab-cli (${info.cliVersion})`
        : info.mode === 'cli_unauthenticated'
          ? `google-colab-cli ${info.cliVersion ?? ''} ready — click Connect Colab CLI`
          : info.mode === 'cli_installing'
            ? 'Installing google-colab-cli on server...'
            : 'google-colab-cli not installed on host'
    );
  };

  const handleCliConnected = async (nextBridge: BridgeInfo) => {
    setBridge(nextBridge);
    try {
      const state = await fetchColabState();
      applyColabState(state);
    } catch {
      // SSE updates state as well
    }
    showToast(
      nextBridge.authAccount
        ? `Connected Colab CLI as ${nextBridge.authAccount}`
        : 'Connected Colab CLI'
    );
  };

  const handleDisconnectCli = async () => {
    try {
      const res = await disconnectColabCliAuth();
      setBridge(res.bridge);
      setUsageInfo(null);
      showToast('Disconnected Colab CLI');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to disconnect Colab CLI.';
      showToast(msg, 'error');
    }
  };

  const handleSyncSessions = async () => {
    try {
      const res = await syncColabSessions();
      setRuntimes(res.runtimes);
      showToast(`Synced ${res.runtimes.length} Colab session(s)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to sync sessions.';
      showToast(msg, 'error');
    }
  };

  const handleToggleMcpEnabled = async (enabled: boolean) => {
    try {
      const next = await updateMcpConfig({ enabled });
      setMcpStatus(next);
      showToast(enabled ? 'MCP server enabled' : 'MCP server paused');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update MCP server.';
      showToast(msg, 'error');
    }
  };

  const handleToggleMcpTool = async (toolName: string, enabled: boolean) => {
    try {
      const next = await updateMcpConfig({ toolName, toolEnabled: enabled });
      setMcpStatus(next);
      showToast(`${toolName} ${enabled ? 'enabled' : 'disabled'}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update MCP tool.';
      showToast(msg, 'error');
    }
  };

  const handleCreateMcpToken = async (
    name: string,
    scopes: McpScope[]
  ): Promise<{ token: string; summary: McpTokenSummary } | null> => {
    try {
      const res = await createMcpToken({ name, scopes });
      setMcpStatus(res.status);
      showToast(`Created access key "${res.summary.name}"`);
      return { token: res.token, summary: res.summary };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create access key.';
      showToast(msg, 'error');
      return null;
    }
  };

  const handleRevokeMcpToken = async (tokenId: string) => {
    try {
      const next = await revokeMcpToken(tokenId);
      setMcpStatus(next);
      showToast('Access key revoked');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to revoke access key.';
      showToast(msg, 'error');
    }
  };

  const handleClearMcpActivity = async () => {
    try {
      const next = await clearMcpActivity();
      setMcpStatus(next);
      showToast('Cleared MCP activity log');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to clear MCP activity.';
      showToast(msg, 'error');
    }
  };

  return (
    <div className="min-h-screen bg-[#0B1120] text-slate-200">
      <Sidebar
        activeSection={activeSection}
        onSelectSection={setActiveSection}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        activeRuntime={activeRuntime}
        runningCount={runningCount}
        user={user}
        isLoggingIn={isLoggingIn}
        onSignIn={handleSignIn}
        onSignOut={handleSignOut}
      />

      {/* Main Content Wrapper */}
      <div className="flex min-h-screen min-w-0 flex-col lg:pl-60">
        {/* Minimal Top Header — NO navigation tabs */}
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-2.5 border-b border-slate-800/90 bg-[#0B1120]/95 px-3.5 backdrop-blur-sm sm:gap-4 sm:px-5 lg:px-6">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-slate-300 hover:bg-slate-800 hover:text-slate-100 lg:hidden"
              aria-label="Open navigation menu"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="flex items-center gap-2 min-w-0 text-sm">
              <span className="hidden text-slate-500 sm:inline">Workspace</span>
              <span className="hidden text-slate-700 sm:inline" aria-hidden="true">
                /
              </span>
              <h1 className="truncate font-semibold text-slate-100 whitespace-nowrap">
                {SECTION_TITLES[activeSection]}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {(activeSection === 'dashboard' || activeSection === 'notebooks') && (
              <>
                <button
                  type="button"
                  onClick={handleOpenGlobalEnv}
                  aria-label="Global Environment Variables"
                  title="Global Environment Variables"
                  className={`inline-flex h-9 sm:h-auto items-center gap-1.5 rounded-md border px-2.5 sm:px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    globalEnvs.length > 0
                      ? 'border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
                      : 'border-slate-700 bg-slate-800/80 text-slate-200 hover:bg-slate-800 hover:text-white'
                  }`}
                >
                  <Globe className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden sm:inline font-mono">
                    {globalEnvs.length > 0 ? `Global Env (${globalEnvs.length})` : 'Global Env'}
                  </span>
                  {globalEnvs.length > 0 && (
                    <span className="sm:hidden font-mono tabular-nums">{globalEnvs.length}</span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setGithubModalOpen(true)}
                  aria-label="Import GitHub Notebook"
                  title="Import GitHub Notebook"
                  className="inline-flex h-9 sm:h-auto items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800/80 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800 hover:text-white whitespace-nowrap shrink-0"
                >
                  <FolderGit2 className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden sm:inline">Import GitHub</span>
                </button>
              </>
            )}
            {(activeSection === 'dashboard' || activeSection === 'runtimes') &&
              (bridge.mode === 'cli_unauthenticated' ? (
                <button
                  type="button"
                  onClick={() => setCliAuthModalOpen(true)}
                  className="inline-flex h-9 sm:h-auto items-center gap-1.5 rounded-md bg-amber-500 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 whitespace-nowrap shrink-0"
                >
                  <Terminal className="h-3.5 w-3.5 shrink-0" />
                  <span className="sm:hidden">Connect</span>
                  <span className="hidden sm:inline">Connect Colab CLI</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setRuntimeModalOpen(true)}
                  disabled={bridge.mode !== 'cli'}
                  className="inline-flex h-9 sm:h-auto items-center gap-1.5 rounded-md bg-amber-500 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:opacity-40 whitespace-nowrap shrink-0"
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" />
                  <span className="sm:hidden">Runtime</span>
                  <span className="hidden sm:inline">New Runtime</span>
                </button>
              ))}
          </div>
        </header>

        {/* Active Section Viewport */}
        <main className="mx-auto w-full min-w-0 max-w-[1440px] flex-1 p-3.5 sm:p-5 lg:p-6">
          {activeSection === 'dashboard' && (
            <DashboardView
              bridgeMode={bridge.mode}
              activeRuntime={activeRuntime}
              runtimes={runtimes}
              onSelectRuntime={setActiveRuntimeId}
              telemetryPoints={activeRuntime ? telemetryHistory[activeRuntime.id] ?? [] : []}
              notebooks={notebooks}
              notebookEnvs={notebookEnvs}
              globalEnvs={globalEnvs}
              notebookConfigs={notebookConfigs}
              runs={runs}
              startingNotebookId={startingNotebookId}
              logs={logs}
              onStartNotebook={(nb) => handleStartNotebook(nb)}
              onStopNotebook={handleStopNotebook}
              onOpenNotebookEnv={(nb) => handleOpenNotebookEnv(nb)}
              onInspectCells={(nb) => handleInspectNotebookCells(nb, true)}
              onNavigate={setActiveSection}
              onOpenNewRuntime={() => setRuntimeModalOpen(true)}
              onOpenCliAuth={() => setCliAuthModalOpen(true)}
            />
          )}

          {activeSection === 'notebooks' && (
            <NotebooksView
              bridgeMode={bridge.mode}
              notebooks={notebooks}
              notebookEnvs={notebookEnvs}
              globalEnvs={globalEnvs}
              notebookConfigs={notebookConfigs}
              loading={loadingDrive}
              startingNotebookId={startingNotebookId}
              startingCellKey={startingCellKey}
              driveError={driveError}
              isSignedIn={Boolean(user)}
              driveConnected={driveConnected}
              isLoggingIn={isLoggingIn}
              runtimes={runtimes}
              activeRuntimeId={activeRuntime?.id ?? null}
              runs={runs}
              logs={logs}
              inspectedNotebookId={inspectedNotebookId}
              notebookCellsMap={notebookCellsMap}
              loadingCellsId={loadingCellsId}
              cellsErrorMap={cellsErrorMap}
              onSignIn={handleSignIn}
              onRefreshDrive={() => loadDriveFiles()}
              onOpenGitHubImport={() => setGithubModalOpen(true)}
              onOpenCliAuth={() => setCliAuthModalOpen(true)}
              onOpenNotebookEnv={(nb) => handleOpenNotebookEnv(nb)}
              onPreferredRuntimeChange={handlePreferredRuntimeChange}
              onStartNotebook={(nb, rtId) => handleStartNotebook(nb, rtId)}
              onStopNotebook={handleStopNotebook}
              onInspectCells={(nb) => handleInspectNotebookCells(nb, false)}
              onReloadCells={(nb) => {
                void loadNotebookCells(nb, true);
              }}
              onCloseCellRunner={() => setInspectedNotebookId(null)}
              onRunCell={handleRunNotebookCell}
              onStopCell={handleStopNotebookCell}
              onRequestDeleteNotebook={handleRequestDeleteNotebook}
              onViewLogs={handleViewRunLogs}
            />
          )}

          {activeSection === 'runs' && (
            <RunsView
              runHistory={runHistory}
              notebooks={notebooks}
              logs={logs}
              onReRunNotebook={(nb) => handleStartNotebook(nb)}
              onStopNotebook={handleStopNotebook}
              onViewLogs={handleViewRunLogs}
              onClearHistory={handleClearRunHistory}
            />
          )}

          {activeSection === 'runtimes' && (
            <RuntimesView
              bridge={bridge}
              runtimes={runtimes}
              activeRuntimeId={activeRuntime?.id ?? null}
              usageInfo={usageInfo}
              onSelectRuntime={setActiveRuntimeId}
              onOpenNewRuntime={() => setRuntimeModalOpen(true)}
              onOpenCliAuth={() => setCliAuthModalOpen(true)}
              onDisconnectCli={handleDisconnectCli}
              onRequestStopRuntime={handleRequestStopRuntime}
              onRestartKernel={handleRestartKernel}
              onOpenRuntimeFiles={setFilesModalRuntime}
              onFetchUsage={handleFetchUsage}
              onProbeBridge={handleProbeBridge}
              onSyncSessions={handleSyncSessions}
            />
          )}

          {activeSection === 'logs' && (
            <LogsView
              logs={logs}
              initialSourceFilter={logSourceFilter}
              onClearLogs={handleClearLogs}
            />
          )}

          {activeSection === 'mcp' && (
            <McpView
              status={mcpStatus}
              loading={loadingMcp}
              onToggleEnabled={handleToggleMcpEnabled}
              onToggleTool={handleToggleMcpTool}
              onCreateToken={handleCreateMcpToken}
              onRevokeToken={handleRevokeMcpToken}
              onClearActivity={handleClearMcpActivity}
              onNotify={showToast}
            />
          )}
        </main>
      </div>

      {/* Modals */}
      <GitHubImportModal
        open={githubModalOpen}
        isSignedIn={Boolean(user && driveConnected)}
        onClose={() => setGithubModalOpen(false)}
        onImportComplete={handleGitHubImportComplete}
      />

      <NewRuntimeModal
        open={runtimeModalOpen}
        onClose={() => setRuntimeModalOpen(false)}
        onCreate={handleCreateRuntime}
      />

      <ColabCliAuthModal
        open={cliAuthModalOpen}
        onClose={() => setCliAuthModalOpen(false)}
        onConnected={handleCliConnected}
      />

      <NotebookEnvModal
        open={envModalState.open}
        initialTab={envModalState.initialTab}
        notebook={envModalState.notebook}
        allNotebooks={notebooks}
        notebookEnvs={notebookEnvs}
        globalEnvs={globalEnvs}
        notebookConfig={
          envModalState.notebook
            ? notebookConfigs[envModalState.notebook.id] ?? DEFAULT_NOTEBOOK_CONFIG
            : DEFAULT_NOTEBOOK_CONFIG
        }
        onClose={() => setEnvModalState((prev) => ({ ...prev, open: false }))}
        onSaveNotebook={handleSaveNotebookEnvAndConfig}
        onSaveGlobalOnly={handleSaveGlobalOnly}
      />

      <RuntimeFilesModal
        runtime={filesModalRuntime}
        onClose={() => setFilesModalRuntime(null)}
      />

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.title ?? ''}
        description={confirmState?.description ?? ''}
        confirmLabel={confirmState?.confirmLabel ?? 'Confirm'}
        variant={confirmState?.variant ?? 'danger'}
        busy={confirmBusy}
        onConfirm={executeConfirm}
        onCancel={() => !confirmBusy && setConfirmState(null)}
      />

      {/* Unobtrusive Toast */}
      {toast && (
        <div className="fixed bottom-4 left-4 right-4 z-50 flex items-center justify-between gap-3 rounded-md border border-slate-700 bg-[#111827] px-4 py-2.5 text-xs text-slate-100 sm:left-auto sm:right-5 sm:max-w-sm">
          <span className={`min-w-0 break-words ${toast.kind === 'error' ? 'text-red-400' : 'text-slate-200'}`}>
            {toast.text}
          </span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="shrink-0 p-1 text-slate-500 hover:text-slate-200"
            aria-label="Dismiss notification"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
