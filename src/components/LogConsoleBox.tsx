import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowRight,
  Check,
  Copy,
  Download,
  Search,
  Terminal,
  Trash2,
  WrapText,
  X,
} from 'lucide-react';
import type { LogEntry, LogLevel } from '../types';
import { formatTimestamp } from '../lib/colabApi';

export type LogBoxHeight = 'compact' | 'medium' | 'tall';

interface LogConsoleBoxProps {
  logs: LogEntry[];
  title?: string;
  sourceFilter?: string;
  onSourceFilterChange?: (source: string) => void;
  defaultHeight?: LogBoxHeight;
  showSizeToggle?: boolean;
  showSourceSelect?: boolean;
  showToolbar?: boolean;
  onClearLogs?: () => void;
  onOpenFullView?: () => void;
  onClose?: () => void;
  className?: string;
}

const LEVEL_FILTERS: Array<{ id: 'all' | LogLevel; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'cli', label: 'CLI' },
  { id: 'stdout', label: 'Stdout' },
  { id: 'info', label: 'Info' },
  { id: 'warning', label: 'Warn' },
  { id: 'error', label: 'Error' },
];

const HEIGHT_CLASSES: Record<LogBoxHeight, string> = {
  compact: 'h-[260px]',
  medium: 'h-[380px]',
  tall: 'h-[520px]',
};

const LEVEL_STYLES: Record<LogLevel, string> = {
  error: 'text-red-400',
  warning: 'text-amber-400',
  cli: 'text-sky-400',
  stdout: 'text-emerald-400',
  info: 'text-slate-400',
};

export function LogConsoleBox({
  logs,
  title = 'Execution Logs',
  sourceFilter: controlledSource,
  onSourceFilterChange,
  defaultHeight = 'medium',
  showSizeToggle = true,
  showSourceSelect = true,
  showToolbar = true,
  onClearLogs,
  onOpenFullView,
  onClose,
  className = '',
}: LogConsoleBoxProps) {
  const [search, setSearch] = useState('');
  const [levelFilter, setLevelFilter] = useState<'all' | LogLevel>('all');
  const [internalSource, setInternalSource] = useState<string>('all');
  const [boxHeight, setBoxHeight] = useState<LogBoxHeight>(defaultHeight);
  const [autoScroll, setAutoScroll] = useState(true);
  const [wrapLines, setWrapLines] = useState(true);
  const [copied, setCopied] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const activeSource = controlledSource !== undefined ? controlledSource : internalSource;
  const setActiveSource = (next: string) => {
    if (onSourceFilterChange) {
      onSourceFilterChange(next);
    } else {
      setInternalSource(next);
    }
  };

  const sources = useMemo(() => {
    const set = new Set<string>();
    for (const entry of logs) {
      if (entry.notebookName) set.add(entry.notebookName);
      if (entry.runtimeName) set.add(entry.runtimeName);
    }
    return Array.from(set).sort();
  }, [logs]);

  const filteredLogs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return logs.filter((entry) => {
      if (levelFilter !== 'all' && entry.level !== levelFilter) return false;
      if (
        activeSource !== 'all' &&
        entry.notebookName !== activeSource &&
        entry.runtimeName !== activeSource
      ) {
        return false;
      }
      if (
        q &&
        !entry.message.toLowerCase().includes(q) &&
        !(entry.notebookName?.toLowerCase().includes(q) ?? false) &&
        !(entry.runtimeName?.toLowerCase().includes(q) ?? false)
      ) {
        return false;
      }
      return true;
    });
  }, [logs, search, levelFilter, activeSource]);

  const errorCount = useMemo(
    () => filteredLogs.filter((entry) => entry.level === 'error').length,
    [filteredLogs]
  );

  const scrollToBottom = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  };

  useEffect(() => {
    if (autoScroll) {
      scrollToBottom();
    }
  }, [filteredLogs.length, autoScroll]);

  const buildPlainLogText = () =>
    filteredLogs
      .map((entry) => {
        const ctx = entry.notebookName || entry.runtimeName || 'system';
        return `${entry.timestamp} [${entry.level.toUpperCase()}] (${ctx}) ${entry.message}`;
      })
      .join('\n');

  const handleCopy = async () => {
    if (filteredLogs.length === 0) return;
    try {
      await navigator.clipboard.writeText(buildPlainLogText());
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleExport = () => {
    if (filteredLogs.length === 0) return;
    const blob = new Blob([buildPlainLogText() + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `colabcontrol-logs-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.log`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <section
      className={`flex flex-col overflow-hidden rounded-lg border border-slate-800 bg-[#111827] ${className}`}
      aria-label={title}
    >
      {/* Box Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-3 py-2.5 sm:gap-2.5 sm:px-4 sm:py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <Terminal className="h-4 w-4 shrink-0 text-amber-400" />
          <h2 className="truncate text-sm font-semibold text-slate-100">{title}</h2>
          <div className="hidden items-center gap-1.5 font-mono text-[11px] text-slate-400 tabular-nums sm:flex">
            <span>
              {filteredLogs.length === logs.length
                ? `${logs.length} lines`
                : `${filteredLogs.length} / ${logs.length} lines`}
            </span>
            {errorCount > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-red-400">{errorCount} errors</span>
              </>
            )}
            {activeSource !== 'all' && (
              <>
                <span aria-hidden="true">·</span>
                <span className="max-w-[160px] truncate text-amber-300">{activeSource}</span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {showSizeToggle && (
            <div
              className="hidden items-center rounded-md border border-slate-800 bg-[#0B1120] p-0.5 sm:flex"
              role="group"
              aria-label="Log box height"
            >
              {(
                [
                  { id: 'compact', label: 'S' },
                  { id: 'medium', label: 'M' },
                  { id: 'tall', label: 'L' },
                ] as Array<{ id: LogBoxHeight; label: string }>
              ).map((size) => (
                <button
                  key={size.id}
                  type="button"
                  onClick={() => setBoxHeight(size.id)}
                  className={`rounded px-2 py-0.5 font-mono text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                    boxHeight === size.id
                      ? 'bg-slate-800 text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                  title={`Set box height: ${size.id}`}
                >
                  {size.label}
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            onClick={() => setWrapLines((prev) => !prev)}
            className={`rounded-md border p-1.5 transition-colors ${
              wrapLines
                ? 'border-slate-700 bg-slate-800 text-slate-100'
                : 'border-slate-800 bg-transparent text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
            }`}
            title={wrapLines ? 'Disable line wrap' : 'Enable line wrap'}
            aria-label="Toggle line wrap"
          >
            <WrapText className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={handleCopy}
            disabled={filteredLogs.length === 0}
            className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-[#0B1120] px-2.5 py-1 text-xs font-medium text-slate-300 transition-colors hover:border-slate-700 hover:text-slate-100 disabled:opacity-40 whitespace-nowrap shrink-0"
            title="Copy visible logs"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>

          {showToolbar && (
            <button
              type="button"
              onClick={handleExport}
              disabled={filteredLogs.length === 0}
              className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-[#0B1120] px-2.5 py-1 text-xs font-medium text-slate-300 transition-colors hover:border-slate-700 hover:text-slate-100 disabled:opacity-40 whitespace-nowrap shrink-0"
              title="Download visible logs"
            >
              <Download className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Export</span>
            </button>
          )}

          {onClearLogs && (
            <button
              type="button"
              onClick={onClearLogs}
              disabled={logs.length === 0}
              className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-[#0B1120] px-2.5 py-1 text-xs font-medium text-slate-300 transition-colors hover:border-red-900/70 hover:text-red-300 disabled:opacity-40 whitespace-nowrap shrink-0"
              title="Clear all logs"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Clear</span>
            </button>
          )}

          {onOpenFullView && (
            <button
              type="button"
              onClick={onOpenFullView}
              className="inline-flex items-center gap-1 pl-1 text-xs font-medium text-slate-400 transition-colors hover:text-amber-300 whitespace-nowrap shrink-0"
            >
              <span>All logs</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          )}

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1 text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
              aria-label="Close log box"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Integrated Compact Filter Bar */}
      {showToolbar && (
        <div className="flex flex-col items-stretch gap-2 border-b border-slate-800/80 bg-[#0E1525] px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-4">
          <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            <div className="relative w-full sm:w-auto">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter output..."
                className="w-full rounded-md border border-slate-800 bg-[#0B1120] py-1.5 pl-8 pr-2.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-500 focus:outline-none sm:w-52 sm:py-1"
              />
            </div>

            <div className="flex max-w-full items-center self-start overflow-x-auto rounded-md border border-slate-800 bg-[#0B1120] p-0.5">
              {LEVEL_FILTERS.map((lvl) => (
                <button
                  key={lvl.id}
                  type="button"
                  onClick={() => setLevelFilter(lvl.id)}
                  className={`rounded px-2 py-1 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 sm:py-0.5 ${
                    levelFilter === lvl.id
                      ? 'bg-slate-800 text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {lvl.label}
                </button>
              ))}
            </div>

            {showSourceSelect && (
              <select
                value={activeSource}
                onChange={(e) => setActiveSource(e.target.value)}
                className="w-full rounded-md border border-slate-800 bg-[#0B1120] px-2.5 py-1.5 font-mono text-[11px] text-slate-200 focus:border-amber-500 focus:outline-none sm:w-auto sm:max-w-[180px] sm:py-1"
                aria-label="Filter by source"
              >
                <option value="all">All sources</option>
                {sources.map((src) => (
                  <option key={src} value={src}>
                    {src}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="flex items-center gap-2.5">
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-400 select-none">
              <input
                type="checkbox"
                checked={autoScroll}
                onChange={(e) => setAutoScroll(e.target.checked)}
                className="rounded border-slate-700 bg-slate-900 accent-amber-500"
              />
              <span>Auto-scroll</span>
            </label>
            {!autoScroll && filteredLogs.length > 0 && (
              <button
                type="button"
                onClick={scrollToBottom}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-400 hover:text-amber-300 whitespace-nowrap shrink-0"
              >
                <ArrowDown className="h-3 w-3" />
                <span>Latest</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Bounded Scrollable Console Viewport */}
      <div
        ref={scrollContainerRef}
        className={`${HEIGHT_CLASSES[boxHeight]} overflow-y-auto overflow-x-auto bg-[#080D18] px-2.5 py-2.5 font-mono text-[11px] leading-relaxed sm:px-3.5 sm:py-3 sm:text-[11.5px]`}
      >
        {filteredLogs.length === 0 ? (
          <div className="flex h-full items-center justify-center px-3 text-center text-xs text-slate-500">
            {logs.length === 0
              ? 'No logs recorded yet. Start a notebook or runtime to view live output.'
              : 'No log entries match the active filter.'}
          </div>
        ) : (
          <div className="space-y-1 sm:space-y-0.5">
            {filteredLogs.map((entry, idx) => (
              <div
                key={entry.id}
                className="flex flex-wrap items-start gap-x-2 gap-y-0.5 rounded px-1.5 py-0.5 transition-colors hover:bg-slate-900/80 sm:flex-nowrap sm:gap-2.5"
              >
                <span className="hidden w-6 shrink-0 select-none text-right text-[10.5px] text-slate-600 tabular-nums sm:inline-block">
                  {idx + 1}
                </span>
                <span className="shrink-0 text-slate-500 tabular-nums">
                  {formatTimestamp(entry.timestamp)}
                </span>
                <span className={`shrink-0 uppercase sm:w-12 ${LEVEL_STYLES[entry.level]}`}>
                  {entry.level}
                </span>
                <span
                  className="hidden w-36 shrink-0 truncate text-slate-500 md:inline"
                  title={
                    entry.cellIndex
                      ? `${entry.notebookName || entry.runtimeName || 'system'} · Cell ${entry.cellIndex}`
                      : entry.notebookName || entry.runtimeName || 'system'
                  }
                >
                  {entry.cellIndex
                    ? `Cell ${entry.cellIndex} · ${entry.notebookName || entry.runtimeName || 'system'}`
                    : entry.notebookName || entry.runtimeName || 'system'}
                </span>
                <span
                  className={`w-full min-w-0 text-slate-200 sm:w-auto sm:flex-1 ${
                    wrapLines ? 'break-words whitespace-pre-wrap' : 'whitespace-pre'
                  }`}
                >
                  {entry.message}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
