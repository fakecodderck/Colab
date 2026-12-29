import { useState } from 'react';
import {
  Check,
  Copy,
  FolderOpen,
  Gauge,
  LogOut,
  Plus,
  RefreshCw,
  RotateCcw,
  Square,
  Terminal,
} from 'lucide-react';
import type { BridgeInfo, ColabUsageInfo, RuntimeSession } from '../types';
import { formatUptime } from '../lib/colabApi';

interface RuntimesViewProps {
  bridge: BridgeInfo;
  runtimes: RuntimeSession[];
  activeRuntimeId: string | null;
  usageInfo: ColabUsageInfo | null;
  onSelectRuntime: (id: string) => void;
  onOpenNewRuntime: () => void;
  onOpenCliAuth: () => void;
  onDisconnectCli: () => Promise<void>;
  onRequestStopRuntime: (rt: RuntimeSession) => void;
  onRestartKernel: (rt: RuntimeSession) => Promise<void>;
  onOpenRuntimeFiles: (rt: RuntimeSession) => void;
  onFetchUsage: () => Promise<void>;
  onProbeBridge: () => Promise<void>;
  onSyncSessions: () => Promise<void>;
}

export function RuntimesView({
  bridge,
  runtimes,
  activeRuntimeId,
  usageInfo,
  onSelectRuntime,
  onOpenNewRuntime,
  onOpenCliAuth,
  onDisconnectCli,
  onRequestStopRuntime,
  onRestartKernel,
  onOpenRuntimeFiles,
  onFetchUsage,
  onProbeBridge,
  onSyncSessions,
}: RuntimesViewProps) {
  const [probing, setProbing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [loadingUsage, setLoadingUsage] = useState(false);
  const [restartingId, setRestartingId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const handleProbe = async () => {
    setProbing(true);
    try {
      await onProbeBridge();
    } finally {
      setProbing(false);
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    try {
      await onSyncSessions();
    } finally {
      setSyncing(false);
    }
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    try {
      await onDisconnectCli();
    } finally {
      setDisconnecting(false);
    }
  };

  const handleUsage = async () => {
    setLoadingUsage(true);
    try {
      await onFetchUsage();
    } finally {
      setLoadingUsage(false);
    }
  };

  const handleRestart = async (rt: RuntimeSession) => {
    setRestartingId(rt.id);
    try {
      await onRestartKernel(rt);
    } finally {
      setRestartingId((cur) => (cur === rt.id ? null : cur));
    }
  };

  const handleCopyLastCmd = async () => {
    if (!bridge.lastCommand) return;
    try {
      await navigator.clipboard.writeText(bridge.lastCommand);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  const versionTag = bridge.cliVersion ? `v${bridge.cliVersion}` : '';
  const modeLabel =
    bridge.mode === 'cli'
      ? `google-colab-cli ${versionTag}`.trim()
      : bridge.mode === 'cli_unauthenticated'
        ? `google-colab-cli ${versionTag} · Not connected`.trim()
        : bridge.mode === 'cli_installing'
          ? 'Installing google-colab-cli...'
          : 'Not installed';

  return (
    <div className="space-y-4">
      {/* Compact CLI Bridge Status Strip */}
      <div className="flex flex-col items-stretch gap-3 rounded-lg border border-slate-800 bg-[#111827] px-3.5 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-4">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
          <span className="text-slate-400">Colab CLI</span>
          <span
            className={`font-mono font-medium ${
              bridge.mode === 'cli'
                ? 'text-emerald-400'
                : bridge.mode === 'cli_unauthenticated' || bridge.mode === 'cli_installing'
                  ? 'text-amber-400'
                  : 'text-red-400'
            }`}
          >
            {modeLabel}
          </span>
          {bridge.authAccount && (
            <>
              <span className="text-slate-600" aria-hidden="true">
                ·
              </span>
              <span className="break-all font-mono text-slate-300">{bridge.authAccount}</span>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {bridge.lastCommand && (
            <button
              type="button"
              onClick={handleCopyLastCmd}
              className="inline-flex max-w-full items-center gap-1.5 rounded border border-slate-800 bg-[#0B1120] px-2.5 py-1.5 font-mono text-[11px] text-slate-300 hover:border-slate-700 sm:max-w-[260px] sm:py-1"
              title="Copy last colab CLI command"
            >
              <span className="truncate">$ {bridge.lastCommand}</span>
              {copied ? (
                <Check className="h-3 w-3 shrink-0 text-emerald-400" />
              ) : (
                <Copy className="h-3 w-3 shrink-0 text-slate-500" />
              )}
            </button>
          )}
          {bridge.mode === 'cli' && (
            <>
              <button
                type="button"
                onClick={handleUsage}
                disabled={loadingUsage}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50 whitespace-nowrap shrink-0 sm:py-1.5"
              >
                <Gauge className={`h-3.5 w-3.5 ${loadingUsage ? 'animate-pulse text-amber-400' : ''}`} />
                <span>Compute Usage</span>
              </button>
              <button
                type="button"
                onClick={handleSync}
                disabled={syncing}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50 whitespace-nowrap shrink-0 sm:py-1.5"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
                <span>Sync Sessions</span>
              </button>
              <button
                type="button"
                onClick={handleDisconnect}
                disabled={disconnecting}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-700 disabled:opacity-50 whitespace-nowrap shrink-0 sm:py-1.5"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>Disconnect CLI</span>
              </button>
            </>
          )}
          <button
            type="button"
            onClick={handleProbe}
            disabled={probing || bridge.mode === 'cli_installing'}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50 whitespace-nowrap shrink-0 sm:py-1.5"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${probing || bridge.mode === 'cli_installing' ? 'animate-spin' : ''}`}
            />
            <span>{bridge.mode === 'cli_installing' ? 'Installing...' : 'Check CLI'}</span>
          </button>
          {bridge.mode === 'cli_unauthenticated' ? (
            <button
              type="button"
              onClick={onOpenCliAuth}
              className="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-3 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 whitespace-nowrap shrink-0 sm:py-1.5"
            >
              <Terminal className="h-3.5 w-3.5" />
              <span>Connect Colab CLI</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onOpenNewRuntime}
              disabled={bridge.mode !== 'cli'}
              className="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-3 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-40 whitespace-nowrap shrink-0 sm:py-1.5"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New Runtime</span>
            </button>
          )}
        </div>
      </div>

      {usageInfo && (
        <div className="overflow-x-auto rounded-lg border border-slate-800 bg-[#111827] px-3.5 py-2.5 font-mono text-xs text-slate-300 whitespace-pre-wrap sm:px-4">
          {usageInfo.raw}
        </div>
      )}

      {/* Runtimes List / Table */}
      <div className="overflow-hidden rounded-lg border border-slate-800 bg-[#111827]">
        {/* Mobile stacked rows */}
        <div className="divide-y divide-slate-800/80 md:hidden">
          {runtimes.length === 0 ? (
            <div className="px-4 py-10 text-center text-xs text-slate-500">
              {bridge.mode === 'cli'
                ? 'No active Colab sessions. Click New Runtime or Sync Sessions.'
                : bridge.mode === 'cli_unauthenticated'
                  ? 'Click Connect Colab CLI to sign in and manage live Colab runtimes.'
                  : bridge.mode === 'cli_installing'
                    ? 'Installing google-colab-cli on the server...'
                    : 'Click Check CLI to install google-colab-cli on the server.'}
            </div>
          ) : (
            runtimes.map((rt) => {
              const isSelected = rt.id === activeRuntimeId;
              const isStopped = rt.status === 'stopped';
              return (
                <div
                  key={rt.id}
                  className={`space-y-2.5 p-3.5 ${isSelected ? 'bg-slate-800/20' : ''}`}
                >
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="font-mono text-xs font-medium text-slate-100">
                          {rt.name}
                        </span>
                        {isSelected && !isStopped && (
                          <span className="text-[11px] font-medium text-amber-400">Default</span>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px] text-slate-400 tabular-nums">
                        <span>{rt.specs.label}</span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {rt.specs.vcpu} vCPU · {rt.specs.ramGb} GB
                          {rt.specs.vramGb > 0 ? ` · ${rt.specs.vramGb} GB VRAM` : ''}
                        </span>
                      </div>
                    </div>
                    <span
                      className={`shrink-0 text-[11px] capitalize ${
                        rt.status === 'ready'
                          ? 'text-emerald-400'
                          : rt.status === 'busy' || rt.status === 'provisioning'
                            ? 'text-amber-400'
                            : 'text-slate-500'
                      }`}
                    >
                      {rt.status}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-slate-400 tabular-nums">
                    <span className="truncate text-slate-300">
                      {rt.activeNotebookName ?? 'No active notebook'}
                    </span>
                    {!isStopped && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Up {formatUptime(rt.startedAt)}</span>
                      </>
                    )}
                  </div>

                  {!isStopped ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {!isSelected && (
                        <button
                          type="button"
                          onClick={() => onSelectRuntime(rt.id)}
                          className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:border-amber-500/60 hover:text-amber-300"
                        >
                          Use
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onOpenRuntimeFiles(rt)}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                        <span>Files</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRestart(rt)}
                        disabled={restartingId === rt.id}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                      >
                        <RotateCcw
                          className={`h-3.5 w-3.5 ${restartingId === rt.id ? 'animate-spin' : ''}`}
                        />
                        <span>Restart</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onRequestStopRuntime(rt)}
                        className="inline-flex items-center gap-1 rounded border border-red-900/70 bg-red-950/50 px-2.5 py-1.5 text-xs font-medium text-red-300 hover:bg-red-900/60"
                      >
                        <Square className="h-3 w-3 fill-current" />
                        <span>Stop</span>
                      </button>
                    </div>
                  ) : (
                    <div className="text-[11px] text-slate-600">Terminated</div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Desktop table */}
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-slate-800 text-xs font-medium text-slate-400">
                <th className="px-4 py-2.5">Session</th>
                <th className="px-4 py-2.5">Accelerator</th>
                <th className="px-4 py-2.5">Resources</th>
                <th className="px-4 py-2.5">Active Notebook</th>
                <th className="px-4 py-2.5">Uptime</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80 text-xs">
              {runtimes.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-slate-500">
                    {bridge.mode === 'cli'
                      ? 'No active Colab sessions. Click New Runtime or Sync Sessions.'
                      : bridge.mode === 'cli_unauthenticated'
                        ? 'Click Connect Colab CLI to sign in and manage live Colab runtimes.'
                        : bridge.mode === 'cli_installing'
                          ? 'Installing google-colab-cli on the server...'
                          : 'Click Check CLI to install google-colab-cli on the server.'}
                  </td>
                </tr>
              ) : (
                runtimes.map((rt) => {
                  const isSelected = rt.id === activeRuntimeId;
                  const isStopped = rt.status === 'stopped';
                  return (
                    <tr
                      key={rt.id}
                      className={`transition-colors hover:bg-slate-800/30 ${
                        isSelected ? 'bg-slate-800/20' : ''
                      }`}
                    >
                      <td className="px-4 py-2.5 font-mono font-medium text-slate-200 whitespace-nowrap">
                        {rt.name}
                        {isSelected && !isStopped && (
                          <span className="ml-2 font-sans text-[11px] text-amber-400">Default</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-slate-300 whitespace-nowrap">
                        {rt.specs.label}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-400 tabular-nums whitespace-nowrap">
                        {rt.specs.vcpu} vCPU · {rt.specs.ramGb} GB RAM
                        {rt.specs.vramGb > 0 ? ` · ${rt.specs.vramGb} GB VRAM` : ''}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-300">
                        <div className="max-w-[200px] truncate">
                          {rt.activeNotebookName ?? '—'}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-400 tabular-nums whitespace-nowrap">
                        {isStopped ? '—' : formatUptime(rt.startedAt)}
                      </td>
                      <td className="px-4 py-2.5 capitalize whitespace-nowrap">
                        <span
                          className={
                            rt.status === 'ready'
                              ? 'text-emerald-400'
                              : rt.status === 'busy' || rt.status === 'provisioning'
                                ? 'text-amber-400'
                                : 'text-slate-500'
                          }
                        >
                          {rt.status}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {!isStopped && !isSelected && (
                            <button
                              type="button"
                              onClick={() => onSelectRuntime(rt.id)}
                              className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 hover:border-amber-500/60 hover:text-amber-300"
                            >
                              Use
                            </button>
                          )}
                          {!isStopped && (
                            <>
                              <button
                                type="button"
                                onClick={() => onOpenRuntimeFiles(rt)}
                                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700"
                                title="Browse remote files (/content)"
                              >
                                <FolderOpen className="h-3 w-3" />
                                <span>Files</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleRestart(rt)}
                                disabled={restartingId === rt.id}
                                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                                title="Restart Python kernel"
                              >
                                <RotateCcw
                                  className={`h-3 w-3 ${restartingId === rt.id ? 'animate-spin' : ''}`}
                                />
                                <span>Restart</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => onRequestStopRuntime(rt)}
                                className="inline-flex items-center gap-1 rounded border border-red-900/70 bg-red-950/50 px-2.5 py-1 text-xs font-medium text-red-300 hover:bg-red-900/60"
                              >
                                <Square className="h-3 w-3 fill-current" />
                                <span>Stop</span>
                              </button>
                            </>
                          )}
                          {isStopped && <span className="text-slate-600">Terminated</span>}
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
    </div>
  );
}
