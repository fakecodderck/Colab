import { useMemo, useState } from 'react';
import {
  Code2,
  ExternalLink,
  FolderGit2,
  KeyRound,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import type {
  BridgeInfo,
  EnvVarEntry,
  LogEntry,
  NotebookItem,
  NotebookRunConfig,
  NotebookRunState,
  RuntimeSession,
} from '../types';
import { formatBytes, formatRelativeTime } from '../lib/colabApi';
import { DEFAULT_NOTEBOOK_CONFIG, resolveEffectiveEnvMap } from '../lib/storage';
import { GoogleSignInButton } from '../components/GoogleSignInButton';
import { LogConsoleBox } from '../components/LogConsoleBox';
import { NotebookCellRunner } from '../components/NotebookCellRunner';

interface NotebooksViewProps {
  bridgeMode: BridgeInfo['mode'];
  notebooks: NotebookItem[];
  notebookEnvs: Record<string, EnvVarEntry[]>;
  globalEnvs: EnvVarEntry[];
  notebookConfigs: Record<string, NotebookRunConfig>;
  loading: boolean;
  startingNotebookId: string | null;
  startingCellKey: string | null;
  driveError: string | null;
  isSignedIn: boolean;
  driveConnected: boolean;
  isLoggingIn: boolean;
  runtimes: RuntimeSession[];
  activeRuntimeId: string | null;
  runs: Record<string, NotebookRunState>;
  logs: LogEntry[];
  inspectedNotebookId: string | null;
  notebookCellsMap: Record<string, string[]>;
  loadingCellsId: string | null;
  cellsErrorMap: Record<string, string | null>;
  onSignIn: () => void;
  onRefreshDrive: () => void;
  onOpenGitHubImport: () => void;
  onOpenCliAuth: () => void;
  onOpenNotebookEnv: (nb: NotebookItem) => void;
  onPreferredRuntimeChange: (notebookId: string, runtimeId: string) => void;
  onStartNotebook: (nb: NotebookItem, runtimeId: string) => void;
  onStopNotebook: (notebookId: string) => void;
  onInspectCells: (nb: NotebookItem) => void;
  onReloadCells: (nb: NotebookItem) => void;
  onCloseCellRunner: () => void;
  onRunCell: (nb: NotebookItem, cellIndex: number, code: string, runtimeId?: string) => void;
  onStopCell: (notebookId: string, cellIndex?: number) => void;
  onRequestDeleteNotebook: (nb: NotebookItem) => void;
  onViewLogs: (sourceName: string) => void;
}

type StatusFilter = 'all' | 'running' | 'idle';

const AUTO_RUNTIME_OPTIONS = [
  { value: 'auto:CPU', label: 'Auto: CPU' },
  { value: 'auto:T4', label: 'Auto: T4 GPU' },
  { value: 'auto:L4', label: 'Auto: L4 GPU' },
  { value: 'auto:A100', label: 'Auto: A100 GPU' },
  { value: 'auto:H100', label: 'Auto: H100 GPU' },
  { value: 'auto:TPU_V5E1', label: 'Auto: TPU v5e-1' },
];

export function NotebooksView({
  bridgeMode,
  notebooks,
  notebookEnvs,
  globalEnvs,
  notebookConfigs,
  loading,
  startingNotebookId,
  startingCellKey,
  driveError,
  isSignedIn,
  driveConnected,
  isLoggingIn,
  runtimes,
  activeRuntimeId,
  runs,
  logs,
  inspectedNotebookId,
  notebookCellsMap,
  loadingCellsId,
  cellsErrorMap,
  onSignIn,
  onRefreshDrive,
  onOpenGitHubImport,
  onOpenCliAuth,
  onOpenNotebookEnv,
  onPreferredRuntimeChange,
  onStartNotebook,
  onStopNotebook,
  onInspectCells,
  onReloadCells,
  onCloseCellRunner,
  onRunCell,
  onStopCell,
  onRequestDeleteNotebook,
  onViewLogs,
}: NotebooksViewProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [inspectedLogSource, setInspectedLogSource] = useState<string | null>(null);

  const inspectedNotebook = useMemo(
    () => (inspectedNotebookId ? notebooks.find((n) => n.id === inspectedNotebookId) ?? null : null),
    [inspectedNotebookId, notebooks]
  );

  const availableRuntimes = useMemo(
    () => runtimes.filter((r) => r.status !== 'stopped'),
    [runtimes]
  );

  const filteredNotebooks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return notebooks.filter((nb) => {
      if (q && !nb.name.toLowerCase().includes(q)) return false;
      const isRunning = runs[nb.id]?.status === 'running';
      if (statusFilter === 'running' && !isRunning) return false;
      if (statusFilter === 'idle' && isRunning) return false;
      return true;
    });
  }, [notebooks, search, statusFilter, runs]);

  const getRuntimeForRow = (nbId: string): string => {
    const chosen = notebookConfigs[nbId]?.preferredRuntime;
    if (chosen && (chosen.startsWith('auto:') || availableRuntimes.some((r) => r.id === chosen))) {
      return chosen;
    }
    if (activeRuntimeId && availableRuntimes.some((r) => r.id === activeRuntimeId)) {
      return activeRuntimeId;
    }
    if (availableRuntimes.length > 0) {
      return availableRuntimes[0].id;
    }
    return bridgeMode === 'cli' ? 'auto:CPU' : '';
  };

  return (
    <div className="space-y-4">
      {!isSignedIn && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#111827] px-4 py-3">
          <span className="text-xs text-slate-300">
            Sign in with Google to load your Drive notebooks and save GitHub imports to Drive.
          </span>
          <GoogleSignInButton
            onClick={onSignIn}
            disabled={isLoggingIn}
            label={isLoggingIn ? 'Signing in...' : 'Sign in with Google'}
          />
        </div>
      )}

      {isSignedIn && !driveConnected && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-[#111827] px-4 py-3">
          <span className="text-xs text-slate-300">
            Google Drive access expired. Reconnect to sync your notebooks.
          </span>
          <button
            type="button"
            onClick={onSignIn}
            disabled={isLoggingIn}
            className="rounded-md bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {isLoggingIn ? 'Reconnecting...' : 'Reconnect Drive'}
          </button>
        </div>
      )}

      {driveError && (
        <div className="rounded-lg border border-red-900/60 bg-red-950/35 px-4 py-2.5 text-xs text-red-300">
          {driveError}
        </div>
      )}

      {/* Search & Filter Toolbar */}
      <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex flex-col items-stretch gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
          <div className="relative flex-1 sm:flex-initial">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter notebooks..."
              className="w-full rounded-md border border-slate-800 bg-[#111827] py-2 pl-8 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-500 focus:outline-none sm:w-64 sm:py-1.5"
            />
          </div>

          <div className="flex max-w-full items-center self-start overflow-x-auto rounded-md border border-slate-800 bg-[#111827] p-0.5">
            {(['all', 'running', 'idle'] as StatusFilter[]).map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => setStatusFilter(key)}
                className={`rounded px-2.5 py-1.5 text-xs font-medium capitalize transition-colors whitespace-nowrap shrink-0 sm:py-1 ${
                  statusFilter === key
                    ? 'bg-slate-800 text-slate-100'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {key}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          {isSignedIn && driveConnected && (
            <button
              type="button"
              onClick={onRefreshDrive}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-800 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-50 whitespace-nowrap shrink-0 sm:py-1.5"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Sync Drive</span>
            </button>
          )}
          <button
            type="button"
            onClick={onOpenGitHubImport}
            className="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-3 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 whitespace-nowrap shrink-0 sm:py-1.5"
          >
            <FolderGit2 className="h-3.5 w-3.5" />
            <span>Import GitHub</span>
          </button>
        </div>
      </div>

      {/* High-density Notebooks List / Table */}
      <div className="overflow-hidden rounded-lg border border-slate-800 bg-[#111827]">
        {/* Mobile stacked rows */}
        <div className="divide-y divide-slate-800/80 md:hidden">
          {loading && notebooks.length === 0 ? (
            Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="space-y-2.5 p-3.5">
                <div className="h-4 w-2/3 animate-pulse rounded bg-slate-800/70" />
                <div className="h-3 w-1/2 animate-pulse rounded bg-slate-800/50" />
              </div>
            ))
          ) : filteredNotebooks.length === 0 ? (
            <div className="px-4 py-10 text-center text-xs text-slate-500">
              {notebooks.length === 0
                ? 'No notebooks found. Sign in with Google Drive or import from GitHub.'
                : 'No notebooks match the current filter.'}
            </div>
          ) : (
            filteredNotebooks.map((nb) => {
              const run = runs[nb.id];
              const isRunning = run?.status === 'running';
              const isStarting = startingNotebookId === nb.id;
              const assignedRt = getRuntimeForRow(nb.id);
              const cfg = notebookConfigs[nb.id] ?? DEFAULT_NOTEBOOK_CONFIG;
              const effectiveEnvCount = Object.keys(
                resolveEffectiveEnvMap(
                  notebookEnvs[nb.id] ?? [],
                  globalEnvs,
                  cfg.inheritGlobalEnv !== false
                )
              ).length;
              const hasRunExtras = cfg.mountDrive || cfg.packages.length > 0;
              const cellTotal = notebookCellsMap[nb.id]?.length ?? nb.cellCount;

              return (
                <div key={nb.id} className="space-y-3 p-3.5">
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="min-w-0">
                      <div className="truncate font-mono text-xs font-medium text-slate-100">
                        {nb.name}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px] text-slate-400 tabular-nums">
                        <span className="capitalize">{nb.source}</span>
                        <span aria-hidden="true">·</span>
                        <span>{formatRelativeTime(nb.modifiedTime)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{formatBytes(nb.sizeBytes)}</span>
                      </div>
                    </div>
                    <div className="shrink-0 text-right text-[11px]">
                      {isStarting ? (
                        <span className="font-mono text-amber-400">Starting...</span>
                      ) : isRunning ? (
                        <span className="font-mono text-emerald-400 tabular-nums">
                          {run.currentCell}/{run.totalCells}
                        </span>
                      ) : run?.status === 'completed' ? (
                        <span className="text-slate-300">Completed</span>
                      ) : run?.status === 'error' ? (
                        <span className="text-red-400">Error</span>
                      ) : (
                        <span className="text-slate-500">Idle</span>
                      )}
                    </div>
                  </div>

                  <select
                    value={assignedRt}
                    disabled={isRunning || isStarting || bridgeMode !== 'cli'}
                    onChange={(e) => onPreferredRuntimeChange(nb.id, e.target.value)}
                    aria-label={`Runtime for ${nb.name}`}
                    className="w-full rounded border border-slate-700 bg-[#0B1120] px-2.5 py-2 font-mono text-[11px] text-slate-200 focus:border-amber-500 focus:outline-none disabled:opacity-50"
                  >
                    {bridgeMode === 'cli_installing' ? (
                      <option value="">Installing CLI...</option>
                    ) : bridgeMode !== 'cli' ? (
                      <option value="">CLI disconnected</option>
                    ) : (
                      <>
                        {availableRuntimes.map((rt) => (
                          <option key={rt.id} value={rt.id}>
                            {rt.name} ({rt.accelerator})
                          </option>
                        ))}
                        {AUTO_RUNTIME_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </>
                    )}
                  </select>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onInspectCells(nb)}
                      className={`inline-flex items-center gap-1 rounded border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                        inspectedNotebookId === nb.id
                          ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                          : 'border-slate-700 bg-[#0B1120] text-slate-300 hover:border-slate-600 hover:text-slate-100'
                      }`}
                    >
                      <Code2 className="h-3.5 w-3.5" />
                      <span className="font-mono text-[11px] tabular-nums">
                        {cellTotal ? `Cells (${cellTotal})` : 'Cells'}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenNotebookEnv(nb)}
                      className={`inline-flex items-center gap-1 rounded border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                        effectiveEnvCount > 0 || hasRunExtras
                          ? 'border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
                          : 'border-slate-700 bg-[#0B1120] text-slate-300 hover:border-slate-600 hover:text-slate-100'
                      }`}
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      <span className="font-mono text-[11px] tabular-nums">
                        {effectiveEnvCount > 0 ? `Env (${effectiveEnvCount})` : 'Env'}
                      </span>
                    </button>
                    {isRunning ? (
                      <button
                        type="button"
                        onClick={() => onStopNotebook(nb.id)}
                        className="inline-flex items-center gap-1 rounded border border-red-900/70 bg-red-950/50 px-2.5 py-1.5 text-xs font-medium text-red-300 hover:bg-red-900/60"
                      >
                        <Square className="h-3 w-3 fill-current" />
                        <span>Stop</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          if (bridgeMode === 'cli_unauthenticated') {
                            onOpenCliAuth();
                            return;
                          }
                          onStartNotebook(nb, assignedRt || 'auto:CPU');
                        }}
                        disabled={
                          isStarting ||
                          bridgeMode === 'cli_missing' ||
                          bridgeMode === 'cli_installing'
                        }
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-100 hover:border-amber-500/60 hover:text-amber-300 disabled:opacity-40"
                      >
                        {isStarting ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Play className="h-3 w-3 fill-current" />
                        )}
                        <span>{isStarting ? 'Starting' : 'Start'}</span>
                      </button>
                    )}
                    <div className="ml-auto flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          setInspectedLogSource((prev) => (prev === nb.name ? null : nb.name))
                        }
                        className={`rounded p-2 transition-colors ${
                          inspectedLogSource === nb.name
                            ? 'bg-amber-500/15 text-amber-300'
                            : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
                        }`}
                        aria-label={`Inspect logs for ${nb.name}`}
                      >
                        <Terminal className="h-4 w-4" />
                      </button>
                      <a
                        href={nb.webViewLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="rounded p-2 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
                        aria-label={`Open ${nb.name} in Google Colab`}
                      >
                        <ExternalLink className="h-4 w-4" />
                      </a>
                      <button
                        type="button"
                        onClick={() => onRequestDeleteNotebook(nb)}
                        className="rounded p-2 text-slate-500 hover:bg-slate-800 hover:text-red-400"
                        aria-label={`Delete ${nb.name}`}
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Desktop high-density table */}
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-slate-800 text-xs font-medium text-slate-400">
                <th className="px-4 py-2.5">Notebook</th>
                <th className="px-4 py-2.5">Source</th>
                <th className="px-4 py-2.5">Modified</th>
                <th className="px-4 py-2.5 text-right">Size</th>
                <th className="px-4 py-2.5">Runtime</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80 text-xs">
              {loading && notebooks.length === 0 ? (
                Array.from({ length: 4 }).map((_, i) => (
                  <tr key={i}>
                    <td colSpan={7} className="px-4 py-3">
                      <div className="h-4 w-full animate-pulse rounded bg-slate-800/70" />
                    </td>
                  </tr>
                ))
              ) : filteredNotebooks.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-slate-500">
                    {notebooks.length === 0
                      ? 'No notebooks found. Sign in with Google Drive or import from GitHub.'
                      : 'No notebooks match the current filter.'}
                  </td>
                </tr>
              ) : (
                filteredNotebooks.map((nb) => {
                  const run = runs[nb.id];
                  const isRunning = run?.status === 'running';
                  const isStarting = startingNotebookId === nb.id;
                  const assignedRt = getRuntimeForRow(nb.id);
                  const cfg = notebookConfigs[nb.id] ?? DEFAULT_NOTEBOOK_CONFIG;
                  const effectiveEnvCount = Object.keys(
                    resolveEffectiveEnvMap(
                      notebookEnvs[nb.id] ?? [],
                      globalEnvs,
                      cfg.inheritGlobalEnv !== false
                    )
                  ).length;
                  const hasRunExtras = cfg.mountDrive || cfg.packages.length > 0;

                  return (
                    <tr key={nb.id} className="transition-colors hover:bg-slate-800/30">
                      <td className="px-4 py-2.5 font-mono font-medium text-slate-200">
                        <div className="max-w-xs truncate">{nb.name}</div>
                      </td>
                      <td className="px-4 py-2.5 text-slate-400 capitalize whitespace-nowrap">
                        {nb.source}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-400 tabular-nums whitespace-nowrap">
                        {formatRelativeTime(nb.modifiedTime)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-slate-400 tabular-nums whitespace-nowrap">
                        {formatBytes(nb.sizeBytes)}
                      </td>
                      <td className="px-4 py-2.5">
                        <select
                          value={assignedRt}
                          disabled={isRunning || isStarting || bridgeMode !== 'cli'}
                          onChange={(e) => onPreferredRuntimeChange(nb.id, e.target.value)}
                          className="rounded border border-slate-700 bg-[#0B1120] px-2 py-1 font-mono text-[11px] text-slate-200 focus:border-amber-500 focus:outline-none disabled:opacity-50"
                        >
                          {bridgeMode === 'cli_installing' ? (
                            <option value="">Installing CLI...</option>
                          ) : bridgeMode !== 'cli' ? (
                            <option value="">CLI disconnected</option>
                          ) : (
                            <>
                              {availableRuntimes.map((rt) => (
                                <option key={rt.id} value={rt.id}>
                                  {rt.name} ({rt.accelerator})
                                </option>
                              ))}
                              {AUTO_RUNTIME_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </>
                          )}
                        </select>
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        {isStarting ? (
                          <span className="font-mono text-amber-400">Starting...</span>
                        ) : isRunning ? (
                          <span className="font-mono text-emerald-400 tabular-nums">
                            Running · {run.currentCell}/{run.totalCells}
                          </span>
                        ) : run?.status === 'completed' ? (
                          <span className="text-slate-300">Completed</span>
                        ) : run?.status === 'error' ? (
                          <span className="text-red-400">Error</span>
                        ) : (
                          <span className="text-slate-500">Idle</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => onInspectCells(nb)}
                            className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-medium transition-colors ${
                              inspectedNotebookId === nb.id
                                ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                                : 'border-slate-700 bg-[#0B1120] text-slate-300 hover:border-slate-600 hover:text-slate-100'
                            }`}
                            title="Detect cells, run or stop individual cells, and view per-cell logs"
                          >
                            <Code2 className="h-3 w-3" />
                            <span className="font-mono text-[11px] tabular-nums">
                              {(notebookCellsMap[nb.id]?.length ?? nb.cellCount)
                                ? `Cells (${notebookCellsMap[nb.id]?.length ?? nb.cellCount})`
                                : 'Cells'}
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onOpenNotebookEnv(nb)}
                            className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-medium transition-colors ${
                              effectiveEnvCount > 0 || hasRunExtras
                                ? 'border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
                                : 'border-slate-700 bg-[#0B1120] text-slate-300 hover:border-slate-600 hover:text-slate-100'
                            }`}
                            title="Configure environment variables & run options"
                          >
                            <KeyRound className="h-3 w-3" />
                            <span className="font-mono text-[11px] tabular-nums">
                              {effectiveEnvCount > 0 ? `Env (${effectiveEnvCount})` : 'Env'}
                            </span>
                          </button>
                          {isRunning ? (
                            <button
                              type="button"
                              onClick={() => onStopNotebook(nb.id)}
                              className="inline-flex items-center gap-1 rounded border border-red-900/70 bg-red-950/50 px-2.5 py-1 text-xs font-medium text-red-300 hover:bg-red-900/60"
                            >
                              <Square className="h-3 w-3 fill-current" />
                              <span>Stop</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                if (bridgeMode === 'cli_unauthenticated') {
                                  onOpenCliAuth();
                                  return;
                                }
                                onStartNotebook(nb, assignedRt || 'auto:CPU');
                              }}
                              disabled={
                                isStarting ||
                                bridgeMode === 'cli_missing' ||
                                bridgeMode === 'cli_installing'
                              }
                              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-100 hover:border-amber-500/60 hover:text-amber-300 disabled:opacity-40"
                            >
                              {isStarting ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Play className="h-3 w-3 fill-current" />
                              )}
                              <span>{isStarting ? 'Starting' : 'Start'}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              setInspectedLogSource((prev) => (prev === nb.name ? null : nb.name))
                            }
                            title="Toggle live log box for this notebook"
                            className={`rounded p-1.5 transition-colors ${
                              inspectedLogSource === nb.name
                                ? 'bg-amber-500/15 text-amber-300'
                                : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
                            }`}
                            aria-label={`Inspect logs for ${nb.name}`}
                          >
                            <Terminal className="h-3.5 w-3.5" />
                          </button>
                          <a
                            href={nb.webViewLink}
                            target="_blank"
                            rel="noopener noreferrer"
                            title="Open in Colab"
                            className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
                            aria-label={`Open ${nb.name} in Google Colab`}
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </a>
                          <button
                            type="button"
                            onClick={() => onRequestDeleteNotebook(nb)}
                            title="Delete notebook"
                            className="rounded p-1.5 text-slate-500 hover:bg-slate-800 hover:text-red-400"
                            aria-label={`Delete ${nb.name}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Interactive Cell Runner & Per-Cell Log Component Box */}
      {inspectedNotebook && (
        <NotebookCellRunner
          notebook={inspectedNotebook}
          cells={notebookCellsMap[inspectedNotebook.id] ?? inspectedNotebook.codeCells ?? null}
          loadingCells={loadingCellsId === inspectedNotebook.id}
          cellsError={cellsErrorMap[inspectedNotebook.id] ?? null}
          bridgeMode={bridgeMode}
          runtimes={runtimes}
          selectedRuntimeId={getRuntimeForRow(inspectedNotebook.id)}
          runState={runs[inspectedNotebook.id]}
          startingCellKey={startingCellKey}
          logs={logs}
          onRefreshCells={() => onReloadCells(inspectedNotebook)}
          onRuntimeChange={(rtId) => onPreferredRuntimeChange(inspectedNotebook.id, rtId)}
          onRunAll={() =>
            onStartNotebook(inspectedNotebook, getRuntimeForRow(inspectedNotebook.id) || 'auto:CPU')
          }
          onStopAndDisconnect={() => onStopNotebook(inspectedNotebook.id)}
          onRunCell={(cellIdx, code) =>
            onRunCell(
              inspectedNotebook,
              cellIdx,
              code,
              getRuntimeForRow(inspectedNotebook.id) || 'auto:CPU'
            )
          }
          onStopCell={(cellIdx) => onStopCell(inspectedNotebook.id, cellIdx)}
          onOpenCliAuth={onOpenCliAuth}
          onOpenFullLogs={onViewLogs}
          onClose={onCloseCellRunner}
        />
      )}

      {/* Inline Bounded Log Component Box */}
      {inspectedLogSource && (
        <LogConsoleBox
          logs={logs}
          title={`Notebook Logs · ${inspectedLogSource}`}
          sourceFilter={inspectedLogSource}
          onSourceFilterChange={(next) =>
            setInspectedLogSource(next === 'all' ? null : next)
          }
          defaultHeight="compact"
          showSizeToggle
          showSourceSelect={false}
          showToolbar
          onOpenFullView={() => onViewLogs(inspectedLogSource)}
          onClose={() => setInspectedLogSource(null)}
        />
      )}
    </div>
  );
}
