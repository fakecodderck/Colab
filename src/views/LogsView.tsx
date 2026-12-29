import { useEffect, useMemo, useState } from 'react';
import { Layers } from 'lucide-react';
import type { LogEntry } from '../types';
import { formatTimestamp } from '../lib/colabApi';
import { LogConsoleBox } from '../components/LogConsoleBox';

interface LogsViewProps {
  logs: LogEntry[];
  initialSourceFilter?: string | null;
  onClearLogs: () => void;
}

interface SourceSummary {
  name: string;
  count: number;
  errorCount: number;
  lastTimestamp: string;
}

export function LogsView({ logs, initialSourceFilter, onClearLogs }: LogsViewProps) {
  const [sourceFilter, setSourceFilter] = useState<string>(initialSourceFilter || 'all');

  useEffect(() => {
    if (initialSourceFilter) {
      setSourceFilter(initialSourceFilter);
    }
  }, [initialSourceFilter]);

  const stats = useMemo(() => {
    let cli = 0;
    let warnings = 0;
    let errors = 0;
    for (const entry of logs) {
      if (entry.level === 'cli') cli += 1;
      else if (entry.level === 'warning') warnings += 1;
      else if (entry.level === 'error') errors += 1;
    }
    return {
      total: logs.length,
      cli,
      warnings,
      errors,
    };
  }, [logs]);

  const sourceSummaries = useMemo<SourceSummary[]>(() => {
    const map = new Map<string, SourceSummary>();
    for (const entry of logs) {
      const name = entry.notebookName || entry.runtimeName || 'system';
      const existing = map.get(name);
      if (existing) {
        existing.count += 1;
        if (entry.level === 'error') existing.errorCount += 1;
        existing.lastTimestamp = entry.timestamp;
      } else {
        map.set(name, {
          name,
          count: 1,
          errorCount: entry.level === 'error' ? 1 : 0,
          lastTimestamp: entry.timestamp,
        });
      }
    }
    return Array.from(map.values()).sort((a, b) =>
      b.lastTimestamp.localeCompare(a.lastTimestamp)
    );
  }, [logs]);

  const latestTimestamp = logs.length > 0 ? formatTimestamp(logs[logs.length - 1].timestamp) : '—';

  return (
    <div className="space-y-5">
      {/* Compact Log Metrics Strip */}
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <div className="rounded-lg border border-slate-800 bg-[#111827] px-3.5 py-3 sm:px-4 sm:py-3.5">
          <div className="truncate text-xs text-slate-400">Buffered Lines</div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-100 tabular-nums sm:text-2xl">
            {stats.total}
          </div>
          <div className="mt-1 truncate font-mono text-[11px] text-slate-500 tabular-nums">
            Last event {latestTimestamp}
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] px-3.5 py-3 sm:px-4 sm:py-3.5">
          <div className="truncate text-xs text-slate-400">CLI Commands</div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-sky-400 tabular-nums sm:text-2xl">
            {stats.cli}
          </div>
          <div className="mt-1 truncate font-mono text-[11px] text-slate-500">
            google-colab-cli calls
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] px-3.5 py-3 sm:px-4 sm:py-3.5">
          <div className="truncate text-xs text-slate-400">Warnings</div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-amber-400 tabular-nums sm:text-2xl">
            {stats.warnings}
          </div>
          <div className="mt-1 truncate font-mono text-[11px] text-slate-500">
            Runtime & stop notices
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] px-3.5 py-3 sm:px-4 sm:py-3.5">
          <div className="truncate text-xs text-slate-400">Errors</div>
          <div
            className={`mt-1.5 font-mono text-xl font-semibold tabular-nums sm:text-2xl ${
              stats.errors > 0 ? 'text-red-400' : 'text-slate-100'
            }`}
          >
            {stats.errors}
          </div>
          <div className="mt-1 truncate font-mono text-[11px] text-slate-500">
            {stats.errors === 0 ? 'No errors captured' : 'Stderr & tracebacks'}
          </div>
        </div>
      </div>

      {/* Main Split: Bounded Log Component Box + Sources Filter Panel */}
      <div className="grid grid-cols-1 items-start gap-4 sm:gap-5 xl:grid-cols-12">
        <div className="min-w-0 xl:col-span-8">
          <LogConsoleBox
            logs={logs}
            title="Live Log Console"
            sourceFilter={sourceFilter}
            onSourceFilterChange={setSourceFilter}
            defaultHeight="medium"
            showSizeToggle
            showSourceSelect
            showToolbar
            onClearLogs={onClearLogs}
          />
        </div>

        <aside className="overflow-hidden rounded-lg border border-slate-800 bg-[#111827] xl:col-span-4">
          <div className="flex items-center justify-between border-b border-slate-800 px-3.5 py-3 sm:px-4">
            <div className="flex items-center gap-2">
              <Layers className="h-4 w-4 text-slate-400" />
              <h2 className="text-sm font-semibold text-slate-100">Sources</h2>
            </div>
            <span className="font-mono text-[11px] text-slate-500 tabular-nums">
              {sourceSummaries.length} active
            </span>
          </div>

          <div className="max-h-[320px] divide-y divide-slate-800/80 overflow-y-auto xl:max-h-[500px]">
            <button
              type="button"
              onClick={() => setSourceFilter('all')}
              className={`flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-xs transition-colors ${
                sourceFilter === 'all'
                  ? 'bg-slate-800/70 text-amber-300'
                  : 'text-slate-300 hover:bg-slate-800/35'
              }`}
            >
              <span className="font-medium">All sources</span>
              <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                {logs.length} lines
              </span>
            </button>

            {sourceSummaries.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-slate-500">
                Sources appear here once notebooks or runtimes emit logs.
              </div>
            ) : (
              sourceSummaries.map((src) => {
                const isSelected = sourceFilter === src.name;
                return (
                  <button
                    key={src.name}
                    type="button"
                    onClick={() => setSourceFilter(src.name)}
                    className={`flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-xs transition-colors ${
                      isSelected
                        ? 'bg-slate-800/70 text-amber-300'
                        : 'text-slate-300 hover:bg-slate-800/35'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate font-mono font-medium">{src.name}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-slate-500 tabular-nums">
                        <span>{formatTimestamp(src.lastTimestamp)}</span>
                        {src.errorCount > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-red-400">{src.errorCount} err</span>
                          </>
                        )}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-slate-400 tabular-nums">
                      {src.count}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
