import { useMemo, useState } from 'react';
import { Play, Search, Square, Terminal, Trash2 } from 'lucide-react';
import type { LogEntry, NotebookItem, NotebookRunStatus, RunHistoryEntry } from '../types';
import { formatRelativeTime, formatTimestamp } from '../lib/colabApi';
import { LogConsoleBox } from '../components/LogConsoleBox';

interface RunsViewProps {
  runHistory: RunHistoryEntry[];
  notebooks: NotebookItem[];
  logs: LogEntry[];
  onReRunNotebook: (nb: NotebookItem) => void;
  onStopNotebook: (notebookId: string) => void;
  onViewLogs: (sourceName: string) => void;
  onClearHistory: () => void;
}

type RunFilter = 'all' | NotebookRunStatus;

function formatRunDuration(startedAt: string, endedAt: string | null): string {
  const start = new Date(startedAt).getTime();
  const end = endedAt ? new Date(endedAt).getTime() : Date.now();
  const diffSec = Math.max(0, Math.floor((end - start) / 1000));
  const hrs = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  return `${secs}s`;
}

export function RunsView({
  runHistory,
  notebooks,
  logs,
  onReRunNotebook,
  onStopNotebook,
  onViewLogs,
  onClearHistory,
}: RunsViewProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<RunFilter>('all');
  const [inspectedLogSource, setInspectedLogSource] = useState<string | null>(null);

  const notebookById = useMemo(() => {
    const map = new Map<string, NotebookItem>();
    for (const nb of notebooks) {
      map.set(nb.id, nb);
    }
    return map;
  }, [notebooks]);

  const filteredRuns = useMemo(() => {
    const q = search.trim().toLowerCase();
    return runHistory.filter((entry) => {
      if (statusFilter !== 'all' && entry.status !== statusFilter) return false;
      if (
        q &&
        !entry.notebookName.toLowerCase().includes(q) &&
        !entry.runtimeName.toLowerCase().includes(q) &&
        !entry.accelerator.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [runHistory, search, statusFilter]);

  const hasClearable = runHistory.some((r) => r.status !== 'running');

  return (
    <div className="space-y-4">
      {/* Filter Toolbar */}
      <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex flex-col items-stretch gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
          <div className="relative flex-1 sm:flex-initial">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter runs..."
              className="w-full rounded-md border border-slate-800 bg-[#111827] py-2 pl-8 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-500 focus:outline-none sm:w-60 sm:py-1.5"
            />
          </div>

          <div className="flex max-w-full items-center overflow-x-auto rounded-md border border-slate-800 bg-[#111827] p-0.5">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'running', label: 'Running' },
                { id: 'completed', label: 'Completed' },
                { id: 'idle', label: 'Stopped' },
                { id: 'error', label: 'Error' },
              ] as Array<{ id: RunFilter; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setStatusFilter(opt.id)}
                className={`rounded px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 sm:py-1 ${
                  statusFilter === opt.id
                    ? 'bg-slate-800 text-slate-100'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <button
          type="button"
          onClick={onClearHistory}
          disabled={!hasClearable}
          className="inline-flex items-center gap-1.5 self-start rounded-md border border-slate-800 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-40 whitespace-nowrap shrink-0 sm:self-auto sm:py-1.5"
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>Clear History</span>
        </button>
      </div>

      {/* Recent Runs List / Table */}
      <div className="overflow-hidden rounded-lg border border-slate-800 bg-[#111827]">
        {/* Mobile stacked rows */}
        <div className="divide-y divide-slate-800/80 md:hidden">
          {filteredRuns.length === 0 ? (
            <div className="px-4 py-10 text-center text-xs text-slate-500">
              {runHistory.length === 0
                ? 'No notebook runs recorded yet. Start a notebook to track its runs here.'
                : 'No runs match the current filter.'}
            </div>
          ) : (
            filteredRuns.map((entry) => {
              const nb = notebookById.get(entry.notebookId);
              const isRunning = entry.status === 'running';
              const configSummary = [
                entry.envKeys.length > 0 ? `${entry.envKeys.length} env` : null,
                entry.packages.length > 0 ? `${entry.packages.length} pkg` : null,
                entry.mountDrive ? 'Drive' : null,
              ]
                .filter(Boolean)
                .join(' · ');

              return (
                <div key={entry.runId} className="space-y-2.5 p-3.5">
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="min-w-0">
                      <div className="truncate font-mono text-xs font-medium text-slate-100">
                        {entry.notebookName}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px] text-slate-400 tabular-nums">
                        <span>
                          {entry.runtimeName} ({entry.accelerator})
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {entry.currentCell}/{entry.totalCells} cells
                        </span>
                        {configSummary && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{configSummary}</span>
                          </>
                        )}
                      </div>
                    </div>
                    <div className="shrink-0 text-[11px]">
                      {isRunning ? (
                        <span className="font-mono text-emerald-400">Running</span>
                      ) : entry.status === 'completed' ? (
                        <span className="text-slate-200">Completed</span>
                      ) : entry.status === 'error' ? (
                        <span className="text-red-400">
                          Error{entry.exitCode !== null ? ` (${entry.exitCode})` : ''}
                        </span>
                      ) : (
                        <span className="text-amber-400">Stopped</span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                      {formatRelativeTime(entry.startedAt)} ·{' '}
                      {formatRunDuration(entry.startedAt, entry.endedAt)}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          setInspectedLogSource((prev) =>
                            prev === entry.notebookName ? null : entry.notebookName
                          )
                        }
                        className={`inline-flex items-center gap-1 rounded border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                          inspectedLogSource === entry.notebookName
                            ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                            : 'border-slate-700 bg-[#0B1120] text-slate-300 hover:border-slate-600 hover:text-slate-100'
                        }`}
                      >
                        <Terminal className="h-3.5 w-3.5" />
                        <span>Logs</span>
                      </button>
                      {isRunning ? (
                        <button
                          type="button"
                          onClick={() => onStopNotebook(entry.notebookId)}
                          className="inline-flex items-center gap-1 rounded border border-red-900/70 bg-red-950/50 px-2.5 py-1.5 text-xs font-medium text-red-300 hover:bg-red-900/60"
                        >
                          <Square className="h-3 w-3 fill-current" />
                          <span>Stop</span>
                        </button>
                      ) : (
                        nb && (
                          <button
                            type="button"
                            onClick={() => onReRunNotebook(nb)}
                            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-100 hover:border-amber-500/60 hover:text-amber-300"
                          >
                            <Play className="h-3 w-3 fill-current" />
                            <span>Re-run</span>
                          </button>
                        )
                      )}
                    </div>
                  </div>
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
                <th className="px-4 py-2.5">Notebook</th>
                <th className="px-4 py-2.5">Runtime</th>
                <th className="px-4 py-2.5">Cells</th>
                <th className="px-4 py-2.5">Config</th>
                <th className="px-4 py-2.5">Started</th>
                <th className="px-4 py-2.5">Duration</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80 text-xs">
              {filteredRuns.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center text-slate-500">
                    {runHistory.length === 0
                      ? 'No notebook runs recorded yet. Start a notebook to track its runs here.'
                      : 'No runs match the current filter.'}
                  </td>
                </tr>
              ) : (
                filteredRuns.map((entry) => {
                  const nb = notebookById.get(entry.notebookId);
                  const isRunning = entry.status === 'running';
                  return (
                    <tr key={entry.runId} className="transition-colors hover:bg-slate-800/30">
                      <td className="px-4 py-2.5 font-mono font-medium text-slate-200">
                        <div className="max-w-xs truncate">{entry.notebookName}</div>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-300 whitespace-nowrap">
                        {entry.runtimeName}{' '}
                        <span className="text-slate-500">({entry.accelerator})</span>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-300 tabular-nums whitespace-nowrap">
                        {entry.currentCell}/{entry.totalCells}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                        {[
                          entry.envKeys.length > 0 ? `${entry.envKeys.length} env` : null,
                          entry.packages.length > 0 ? `${entry.packages.length} pkg` : null,
                          entry.mountDrive ? 'Drive' : null,
                        ]
                          .filter(Boolean)
                          .join(' · ') || '—'}
                      </td>
                      <td
                        className="px-4 py-2.5 font-mono text-slate-400 tabular-nums whitespace-nowrap"
                        title={new Date(entry.startedAt).toLocaleString()}
                      >
                        {formatRelativeTime(entry.startedAt)} · {formatTimestamp(entry.startedAt)}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-400 tabular-nums whitespace-nowrap">
                        {formatRunDuration(entry.startedAt, entry.endedAt)}
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        {isRunning ? (
                          <span className="font-mono text-emerald-400">Running</span>
                        ) : entry.status === 'completed' ? (
                          <span className="text-slate-200">Completed</span>
                        ) : entry.status === 'error' ? (
                          <span
                            className="text-red-400"
                            title={entry.errorMessage ?? undefined}
                          >
                            Error{entry.exitCode !== null ? ` (${entry.exitCode})` : ''}
                          </span>
                        ) : (
                          <span className="text-amber-400">Stopped</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              setInspectedLogSource((prev) =>
                                prev === entry.notebookName ? null : entry.notebookName
                              )
                            }
                            className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-medium transition-colors ${
                              inspectedLogSource === entry.notebookName
                                ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                                : 'border-slate-700 bg-[#0B1120] text-slate-300 hover:border-slate-600 hover:text-slate-100'
                            }`}
                          >
                            <Terminal className="h-3 w-3" />
                            <span>Logs</span>
                          </button>
                          {isRunning ? (
                            <button
                              type="button"
                              onClick={() => onStopNotebook(entry.notebookId)}
                              className="inline-flex items-center gap-1 rounded border border-red-900/70 bg-red-950/50 px-2.5 py-1 text-xs font-medium text-red-300 hover:bg-red-900/60"
                            >
                              <Square className="h-3 w-3 fill-current" />
                              <span>Stop</span>
                            </button>
                          ) : (
                            nb && (
                              <button
                                type="button"
                                onClick={() => onReRunNotebook(nb)}
                                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-100 hover:border-amber-500/60 hover:text-amber-300"
                              >
                                <Play className="h-3 w-3 fill-current" />
                                <span>Re-run</span>
                              </button>
                            )
                          )}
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

      {/* Inline Bounded Log Component Box for Selected Run */}
      {inspectedLogSource && (
        <LogConsoleBox
          logs={logs}
          title={`Run Logs · ${inspectedLogSource}`}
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
