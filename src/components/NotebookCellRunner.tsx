import { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Loader2,
  Play,
  RefreshCw,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import type {
  BridgeInfo,
  CellRunStatus,
  LogEntry,
  NotebookItem,
  NotebookRunState,
  RuntimeSession,
} from '../types';
import { LogConsoleBox } from './LogConsoleBox';

interface NotebookCellRunnerProps {
  notebook: NotebookItem;
  cells: string[] | null;
  loadingCells: boolean;
  cellsError: string | null;
  bridgeMode: BridgeInfo['mode'];
  runtimes: RuntimeSession[];
  selectedRuntimeId: string;
  runState?: NotebookRunState;
  startingCellKey: string | null;
  logs: LogEntry[];
  onRefreshCells: () => void;
  onRuntimeChange: (runtimeId: string) => void;
  onRunAll: () => void;
  onStopAndDisconnect: () => void;
  onRunCell: (cellIndex: number, code: string) => void;
  onStopCell: (cellIndex: number) => void;
  onOpenCliAuth: () => void;
  onOpenFullLogs: (notebookName: string) => void;
  onClose: () => void;
}

const AUTO_RUNTIME_OPTIONS = [
  { value: 'auto:CPU', label: 'Auto: CPU' },
  { value: 'auto:T4', label: 'Auto: T4 GPU' },
  { value: 'auto:L4', label: 'Auto: L4 GPU' },
  { value: 'auto:A100', label: 'Auto: A100 GPU' },
  { value: 'auto:H100', label: 'Auto: H100 GPU' },
  { value: 'auto:TPU_V5E1', label: 'Auto: TPU v5e-1' },
];

function extractCellSummary(code: string): string {
  const lines = code
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '(empty cell)';
  const first = lines[0];
  return first.length > 72 ? `${first.slice(0, 72)}…` : first;
}

function getCellStatusLabel(status: CellRunStatus): { text: string; className: string } {
  switch (status) {
    case 'running':
      return { text: 'Running', className: 'text-emerald-400' };
    case 'queued':
      return { text: 'Queued', className: 'text-amber-400' };
    case 'completed':
      return { text: 'Done', className: 'text-slate-300' };
    case 'stopped':
      return { text: 'Stopped', className: 'text-amber-400' };
    case 'error':
      return { text: 'Error', className: 'text-red-400' };
    default:
      return { text: 'Idle', className: 'text-slate-500' };
  }
}

export function NotebookCellRunner({
  notebook,
  cells,
  loadingCells,
  cellsError,
  bridgeMode,
  runtimes,
  selectedRuntimeId,
  runState,
  startingCellKey,
  logs,
  onRefreshCells,
  onRuntimeChange,
  onRunAll,
  onStopAndDisconnect,
  onRunCell,
  onStopCell,
  onOpenCliAuth,
  onOpenFullLogs,
  onClose,
}: NotebookCellRunnerProps) {
  const [selectedCellIndex, setSelectedCellIndex] = useState<number | null>(null);
  const [logScope, setLogScope] = useState<'cell' | 'all'>('all');
  const [expandedCells, setExpandedCells] = useState<Record<number, boolean>>({});

  // When notebook changes, reset selection cleanly
  useEffect(() => {
    setSelectedCellIndex(null);
    setLogScope('all');
    setExpandedCells({});
  }, [notebook.id]);

  // Auto-focus currently executing cell when a run starts
  useEffect(() => {
    if (runState?.status === 'running' && runState.runningCellIndex) {
      setSelectedCellIndex(runState.runningCellIndex);
    }
  }, [runState?.status, runState?.runningCellIndex]);

  const availableRuntimes = useMemo(
    () => runtimes.filter((r) => r.status !== 'stopped'),
    [runtimes]
  );

  const totalCells = cells?.length ?? notebook.cellCount ?? runState?.totalCells ?? 0;
  const isNotebookRunning = runState?.status === 'running';
  const runningCellIndex = isNotebookRunning
    ? (runState?.runningCellIndex ?? runState?.currentCell ?? null)
    : null;

  const notebookLogs = useMemo(
    () =>
      logs.filter(
        (entry) => entry.notebookId === notebook.id || entry.notebookName === notebook.name
      ),
    [logs, notebook.id, notebook.name]
  );

  const logCountsByCell = useMemo(() => {
    const counts: Record<number, number> = {};
    for (const entry of notebookLogs) {
      if (entry.cellIndex) {
        counts[entry.cellIndex] = (counts[entry.cellIndex] ?? 0) + 1;
      }
    }
    return counts;
  }, [notebookLogs]);

  const visibleLogs = useMemo(() => {
    if (logScope === 'cell' && selectedCellIndex !== null) {
      return notebookLogs.filter((entry) => entry.cellIndex === selectedCellIndex);
    }
    return notebookLogs;
  }, [notebookLogs, logScope, selectedCellIndex]);

  const completedCount = useMemo(() => {
    if (!runState?.cellStates) return 0;
    return Object.values(runState.cellStates).filter((c) => c.status === 'completed').length;
  }, [runState?.cellStates]);

  const toggleExpand = (idx: number) => {
    setExpandedCells((prev) => ({ ...prev, [idx]: !prev[idx] }));
  };

  const handleSelectCellLogs = (idx: number) => {
    setSelectedCellIndex(idx);
    setLogScope('cell');
  };

  const handleTriggerRunCell = (idx: number, code: string) => {
    if (bridgeMode === 'cli_unauthenticated') {
      onOpenCliAuth();
      return;
    }
    setSelectedCellIndex(idx);
    setLogScope('cell');
    onRunCell(idx, code);
  };

  return (
    <section
      className="overflow-hidden rounded-lg border border-slate-800 bg-[#111827]"
      aria-label={`Cell inspector for ${notebook.name}`}
    >
      {/* Header Bar */}
      <div className="flex flex-col items-stretch gap-3 border-b border-slate-800 px-3.5 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Code2 className="h-4 w-4 shrink-0 text-amber-400" />
          <h2 className="truncate font-mono text-sm font-semibold text-slate-100">
            {notebook.name}
          </h2>
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs text-slate-400 tabular-nums">
            <span>
              {loadingCells ? 'Detecting cells...' : `${totalCells} code ${totalCells === 1 ? 'cell' : 'cells'} detected`}
            </span>
            {completedCount > 0 && totalCells > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-slate-300">
                  {completedCount}/{totalCells} done
                </span>
              </>
            )}
            {runningCellIndex !== null && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-emerald-400">Running Cell {runningCellIndex}</span>
              </>
            )}
          </div>
        </div>

        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:shrink-0">
          <select
            value={selectedRuntimeId}
            disabled={isNotebookRunning || bridgeMode !== 'cli'}
            onChange={(e) => onRuntimeChange(e.target.value)}
            className="min-w-0 flex-1 max-w-full rounded-md border border-slate-700 bg-[#0B1120] px-2.5 py-1.5 font-mono text-[11px] text-slate-200 focus:border-amber-500 focus:outline-none disabled:opacity-50 sm:flex-initial"
            aria-label="Select runtime for cell execution"
          >
            {bridgeMode !== 'cli' ? (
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

          <button
            type="button"
            onClick={onRefreshCells}
            disabled={loadingCells}
            className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-[#0B1120] px-2.5 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-slate-700 hover:text-slate-100 disabled:opacity-50 whitespace-nowrap shrink-0"
            title="Reload cells from notebook"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingCells ? 'animate-spin' : ''}`} />
            <span>Reload</span>
          </button>

          {isNotebookRunning ? (
            <>
              <button
                type="button"
                onClick={() => onStopCell(runningCellIndex ?? 1)}
                className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-300 transition-colors hover:bg-amber-500/20 whitespace-nowrap shrink-0"
                title="Stop running cell and keep runtime active"
              >
                <Square className="h-3 w-3 fill-current" />
                <span>Stop Cell</span>
              </button>
              <button
                type="button"
                onClick={onStopAndDisconnect}
                className="inline-flex items-center gap-1.5 rounded-md border border-red-900/70 bg-red-950/50 px-3 py-1.5 text-xs font-medium text-red-300 transition-colors hover:bg-red-900/60 whitespace-nowrap shrink-0"
                title="Stop execution and disconnect/delete runtime"
              >
                <Square className="h-3 w-3 fill-current" />
                <span>Stop Runtime</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => {
                if (bridgeMode === 'cli_unauthenticated') {
                  onOpenCliAuth();
                  return;
                }
                setLogScope('all');
                onRunAll();
              }}
              disabled={
                loadingCells ||
                totalCells === 0 ||
                bridgeMode === 'cli_missing' ||
                bridgeMode === 'cli_installing'
              }
              className="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Play className="h-3 w-3 fill-current" />
              <span>Run All ({totalCells})</span>
            </button>
          )}

          <button
            type="button"
            onClick={onClose}
            className="rounded p-1.5 text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
            aria-label="Close cell runner"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Main Split: Cell List (Left) + Bounded Per-Cell Log Console (Right) */}
      <div className="grid grid-cols-1 divide-y divide-slate-800 lg:grid-cols-12 lg:divide-x lg:divide-y-0">
        {/* Cells Column */}
        <div className="flex flex-col lg:col-span-7">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 bg-[#0E1525] px-3.5 py-2 text-xs text-slate-400 sm:px-4">
            <span>Notebook Cells</span>
            <span className="hidden font-mono text-[11px] text-slate-500 sm:inline">
              Click any cell to run, stop, or inspect its output
            </span>
          </div>

          <div className="max-h-[430px] overflow-y-auto divide-y divide-slate-800/80">
            {loadingCells ? (
              <div className="flex items-center justify-center gap-2 py-12 text-xs text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin text-amber-400" />
                <span>Reading notebook cells...</span>
              </div>
            ) : cellsError ? (
              <div className="px-4 py-8 text-center text-xs text-red-400">{cellsError}</div>
            ) : !cells || cells.length === 0 ? (
              <div className="px-4 py-10 text-center text-xs text-slate-500">
                No executable Python code cells detected in this notebook.
              </div>
            ) : (
              cells.map((code, i) => {
                const cellIdx = i + 1;
                const cellState = runState?.cellStates?.[cellIdx];
                const isThisRunning = runningCellIndex === cellIdx;
                const status: CellRunStatus = isThisRunning
                  ? 'running'
                  : (cellState?.status ?? 'idle');
                const statusMeta = getCellStatusLabel(status);
                const isStartingThis = startingCellKey === `${notebook.id}:${cellIdx}`;
                const isSelected = selectedCellIndex === cellIdx && logScope === 'cell';
                const isExpanded = Boolean(expandedCells[cellIdx]);
                const lineCount = code.split(/\r?\n/).length;
                const cellLogCount = logCountsByCell[cellIdx] ?? 0;

                return (
                  <div
                    key={cellIdx}
                    className={`px-3.5 py-2.5 transition-colors sm:px-4 ${
                      isSelected ? 'bg-slate-800/45' : 'hover:bg-slate-800/20'
                    }`}
                  >
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                      <button
                        type="button"
                        onClick={() => toggleExpand(cellIdx)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        {isExpanded ? (
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                        )}
                        <span className="font-mono text-xs font-semibold text-slate-200 tabular-nums whitespace-nowrap shrink-0">
                          Cell {cellIdx}
                        </span>
                        <span className="truncate font-mono text-[11px] text-slate-400">
                          {extractCellSummary(code)}
                        </span>
                      </button>

                      <div className="flex flex-wrap items-center justify-end gap-2 pl-5 sm:shrink-0 sm:pl-0">
                        <span
                          className={`mr-auto font-mono text-[11px] tabular-nums whitespace-nowrap sm:mr-0 ${statusMeta.className}`}
                        >
                          {isStartingThis ? 'Starting...' : statusMeta.text}
                        </span>

                        <button
                          type="button"
                          onClick={() => handleSelectCellLogs(cellIdx)}
                          className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                            isSelected
                              ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                              : 'border-slate-800 bg-[#0B1120] text-slate-300 hover:border-slate-700 hover:text-slate-100'
                          }`}
                          title={`Show logs for Cell ${cellIdx}`}
                        >
                          <Terminal className="h-3 w-3" />
                          <span className="font-mono tabular-nums">
                            {cellLogCount > 0 ? `Log (${cellLogCount})` : 'Log'}
                          </span>
                        </button>

                        {isThisRunning ? (
                          <button
                            type="button"
                            onClick={() => onStopCell(cellIdx)}
                            className="inline-flex items-center gap-1 rounded border border-red-900/70 bg-red-950/50 px-2.5 py-1 text-[11px] font-medium text-red-300 transition-colors hover:bg-red-900/60 whitespace-nowrap shrink-0"
                            title={`Stop Cell ${cellIdx} (keeps runtime active)`}
                          >
                            <Square className="h-3 w-3 fill-current" />
                            <span>Stop</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleTriggerRunCell(cellIdx, code)}
                            disabled={
                              isStartingThis ||
                              isNotebookRunning ||
                              bridgeMode === 'cli_missing' ||
                              bridgeMode === 'cli_installing'
                            }
                            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-100 transition-colors hover:border-amber-500/60 hover:text-amber-300 disabled:opacity-40 whitespace-nowrap shrink-0"
                            title={`Run Cell ${cellIdx}`}
                          >
                            {isStartingThis ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Play className="h-3 w-3 fill-current" />
                            )}
                            <span>Run</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="mt-2.5 ml-0 overflow-x-auto rounded-md border border-slate-800/90 bg-[#080D18] p-3 sm:ml-5">
                        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] text-slate-500">
                          <span>
                            Cell {cellIdx} of {totalCells} · {lineCount}{' '}
                            {lineCount === 1 ? 'line' : 'lines'}
                          </span>
                          {cellState?.errorMessage && (
                            <span className="text-red-400">{cellState.errorMessage}</span>
                          )}
                        </div>
                        <pre className="max-h-56 overflow-y-auto font-mono text-[11px] leading-relaxed text-slate-200 whitespace-pre">
                          {code}
                        </pre>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Right Column: Scoped Cell / Notebook Log Box */}
        <div className="flex min-w-0 flex-col lg:col-span-5">
          <div className="flex items-center justify-between border-b border-slate-800/80 bg-[#0E1525] px-3.5 py-1.5 sm:px-4">
            <div className="flex max-w-full items-center gap-1 overflow-x-auto rounded-md border border-slate-800 bg-[#0B1120] p-0.5">
              <button
                type="button"
                onClick={() => setLogScope('all')}
                className={`rounded px-2.5 py-0.5 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                  logScope === 'all'
                    ? 'bg-slate-800 text-slate-100'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                All Notebook Logs ({notebookLogs.length})
              </button>
              <button
                type="button"
                disabled={selectedCellIndex === null}
                onClick={() => setLogScope('cell')}
                className={`rounded px-2.5 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-40 whitespace-nowrap shrink-0 ${
                  logScope === 'cell' && selectedCellIndex !== null
                    ? 'bg-slate-800 text-amber-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {selectedCellIndex !== null ? `Cell ${selectedCellIndex} Log` : 'Select a Cell'}
              </button>
            </div>
          </div>

          <LogConsoleBox
            logs={visibleLogs}
            title={
              logScope === 'cell' && selectedCellIndex !== null
                ? `Cell ${selectedCellIndex} Output`
                : 'Notebook Output'
            }
            defaultHeight="medium"
            showSizeToggle={false}
            showSourceSelect={false}
            showToolbar={false}
            onOpenFullView={() => onOpenFullLogs(notebook.name)}
            className="rounded-none border-0"
          />
        </div>
      </div>
    </section>
  );
}
