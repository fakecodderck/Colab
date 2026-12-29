import { useCallback, useEffect, useState } from 'react';
import { Folder, FileText, Loader2, RefreshCw, X } from 'lucide-react';
import type { RuntimeSession } from '../types';
import { fetchRuntimeFiles } from '../lib/colabApi';

interface RuntimeFilesModalProps {
  runtime: RuntimeSession | null;
  onClose: () => void;
}

export function RuntimeFilesModal({ runtime, onClose }: RuntimeFilesModalProps) {
  const [remotePath, setRemotePath] = useState('content');
  const [entries, setEntries] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadFiles = useCallback(
    async (targetPath: string) => {
      if (!runtime) return;
      setLoading(true);
      setError(null);
      try {
        const res = await fetchRuntimeFiles(runtime.id, targetPath);
        setRemotePath(res.path);
        setEntries(res.entries);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to list remote files.');
      } finally {
        setLoading(false);
      }
    },
    [runtime]
  );

  useEffect(() => {
    if (!runtime) return;
    loadFiles('content');
  }, [runtime, loadFiles]);

  if (!runtime) return null;

  const handleOpenDir = (entry: string) => {
    const clean = entry.replace(/\/$/, '');
    const next = remotePath ? `${remotePath}/${clean}` : clean;
    loadFiles(next);
  };

  const handleUpDir = () => {
    const parts = remotePath.split('/').filter(Boolean);
    if (parts.length <= 1) return;
    parts.pop();
    loadFiles(parts.join('/'));
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="runtime-files-title"
    >
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5">
        <div className="flex items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-2">
            <Folder className="h-4 w-4 shrink-0 text-amber-400" />
            <h2 id="runtime-files-title" className="truncate text-base font-semibold text-slate-100">
              Files · <span className="font-mono text-sm text-slate-300">{runtime.name}</span>
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            aria-label="Close modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={handleUpDir}
              disabled={loading || remotePath === 'content' || !remotePath.includes('/')}
              className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
            >
              Up
            </button>
            <span className="truncate font-mono text-xs text-slate-300">/{remotePath}</span>
          </div>
          <button
            type="button"
            onClick={() => loadFiles(remotePath)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>

        {error && (
          <div className="mt-3 rounded-md border border-red-900/60 bg-red-950/40 px-3 py-2 text-xs text-red-300">
            {error}
          </div>
        )}

        <div className="mt-3 max-h-72 overflow-y-auto rounded-md border border-slate-800 bg-[#0B1120] divide-y divide-slate-800/80">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Listing /{remotePath}...</span>
            </div>
          ) : entries.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-500">Directory is empty.</div>
          ) : (
            entries.map((entry) => {
              const isDir = entry.endsWith('/');
              return (
                <div
                  key={entry}
                  className="flex items-center justify-between px-3 py-2 font-mono text-xs text-slate-200"
                >
                  {isDir ? (
                    <button
                      type="button"
                      onClick={() => handleOpenDir(entry)}
                      className="flex items-center gap-2 text-amber-300 hover:text-amber-200"
                    >
                      <Folder className="h-3.5 w-3.5 shrink-0" />
                      <span>{entry}</span>
                    </button>
                  ) : (
                    <div className="flex items-center gap-2 text-slate-300">
                      <FileText className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                      <span>{entry}</span>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
