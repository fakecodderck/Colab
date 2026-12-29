import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileText,
  Globe,
  HardDrive,
  KeyRound,
  Package,
  Plus,
  Search,
  Settings2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { EnvVarEntry, NotebookItem, NotebookRunConfig } from '../types';
import { DEFAULT_NOTEBOOK_CONFIG } from '../lib/storage';

type ModalTab = 'notebook' | 'global' | 'options';

interface NotebookEnvModalProps {
  open: boolean;
  initialTab?: ModalTab;
  notebook: NotebookItem | null;
  allNotebooks: NotebookItem[];
  notebookEnvs: Record<string, EnvVarEntry[]>;
  globalEnvs: EnvVarEntry[];
  notebookConfig: NotebookRunConfig;
  onClose: () => void;
  onSaveNotebook: (
    notebookId: string,
    entries: EnvVarEntry[],
    config: NotebookRunConfig,
    nextGlobalEnvs: EnvVarEntry[]
  ) => void;
  onSaveGlobalOnly: (nextGlobalEnvs: EnvVarEntry[]) => void;
}

const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const PACKAGE_SPEC_REGEX = /^[A-Za-z0-9][A-Za-z0-9._\-\[\],<>=!~]{0,99}$/;

const RUNTIME_PRESETS = [
  { value: '', label: 'Use active / Auto: CPU' },
  { value: 'auto:CPU', label: 'Auto: CPU' },
  { value: 'auto:T4', label: 'Auto: T4 GPU' },
  { value: 'auto:L4', label: 'Auto: L4 GPU' },
  { value: 'auto:A100', label: 'Auto: A100 GPU' },
  { value: 'auto:H100', label: 'Auto: H100 GPU' },
  { value: 'auto:TPU_V5E1', label: 'Auto: TPU v5e-1' },
];

function createEmptyRow(): EnvVarEntry {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    key: '',
    value: '',
  };
}

function parseDotEnvText(rawText: string): EnvVarEntry[] {
  const lines = rawText.split(/\r?\n/);
  const parsed: EnvVarEntry[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = cleaned.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    let value = cleaned.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (ENV_KEY_REGEX.test(key)) {
      parsed.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        key,
        value,
      });
    }
  }
  return parsed;
}

function validateEnvRows(rows: EnvVarEntry[], scopeLabel: string): EnvVarEntry[] {
  const cleaned: EnvVarEntry[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const k = row.key.trim();
    if (!k && !row.value) continue;
    if (!ENV_KEY_REGEX.test(k)) {
      throw new Error(
        `Invalid ${scopeLabel} key "${k || '(empty)'}". Use letters, numbers, and underscores.`
      );
    }
    if (seen.has(k)) {
      throw new Error(`Duplicate ${scopeLabel} variable "${k}".`);
    }
    seen.add(k);
    cleaned.push({ id: row.id, key: k, value: row.value });
  }
  return cleaned;
}

function serializeDotEnv(entries: EnvVarEntry[]): string {
  return entries
    .filter((e) => e.key.trim())
    .map((e) => {
      const needsQuotes = /[\s#"']/.test(e.value);
      const val = needsQuotes ? JSON.stringify(e.value) : e.value;
      return `${e.key.trim()}=${val}`;
    })
    .join('\n');
}

export function NotebookEnvModal({
  open,
  initialTab = 'notebook',
  notebook,
  allNotebooks,
  notebookEnvs,
  globalEnvs,
  notebookConfig,
  onClose,
  onSaveNotebook,
  onSaveGlobalOnly,
}: NotebookEnvModalProps) {
  const [activeTab, setActiveTab] = useState<ModalTab>(initialTab);
  const [nbRows, setNbRows] = useState<EnvVarEntry[]>([]);
  const [globalRows, setGlobalRows] = useState<EnvVarEntry[]>([]);
  const [inheritGlobalEnv, setInheritGlobalEnv] = useState(true);
  const [mountDrive, setMountDrive] = useState(false);
  const [preferredRuntime, setPreferredRuntime] = useState('');
  const [packagesInput, setPackagesInput] = useState('');
  const [revealedIds, setRevealedIds] = useState<Set<string>>(new Set());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [pasteMode, setPasteMode] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const effectiveTab: ModalTab = notebook ? initialTab : 'global';
    setActiveTab(effectiveTab);

    const initialNb = notebook ? notebookEnvs[notebook.id] ?? [] : [];
    setNbRows(initialNb.length > 0 ? initialNb.map((e) => ({ ...e })) : [createEmptyRow()]);
    setGlobalRows(globalEnvs.length > 0 ? globalEnvs.map((e) => ({ ...e })) : [createEmptyRow()]);

    const cfg = notebook ? notebookConfig ?? DEFAULT_NOTEBOOK_CONFIG : DEFAULT_NOTEBOOK_CONFIG;
    setInheritGlobalEnv(cfg.inheritGlobalEnv !== false);
    setMountDrive(cfg.mountDrive === true);
    setPreferredRuntime(cfg.preferredRuntime ?? '');
    setPackagesInput((cfg.packages ?? []).join(' '));

    setRevealedIds(new Set());
    setCopiedId(null);
    setSearchQuery('');
    setPasteMode(false);
    setPasteText('');
    setError(null);
  }, [open, initialTab, notebook, notebookEnvs, globalEnvs, notebookConfig]);

  const cloneSources = useMemo(() => {
    if (!notebook) return [];
    return allNotebooks.filter(
      (other) => other.id !== notebook.id && (notebookEnvs[other.id]?.length ?? 0) > 0
    );
  }, [allNotebooks, notebook, notebookEnvs]);

  const globalKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const r of globalRows) {
      if (r.key.trim()) set.add(r.key.trim());
    }
    return set;
  }, [globalRows]);

  const nbKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const r of nbRows) {
      if (r.key.trim()) set.add(r.key.trim());
    }
    return set;
  }, [nbRows]);

  if (!open) return null;

  const isGlobalTab = activeTab === 'global';
  const currentRows = isGlobalTab ? globalRows : nbRows;
  const setCurrentRows = isGlobalTab ? setGlobalRows : setNbRows;

  const filteredRows = searchQuery.trim()
    ? currentRows.filter((r) =>
        r.key.toLowerCase().includes(searchQuery.trim().toLowerCase())
      )
    : currentRows;

  const updateRow = (id: string, field: 'key' | 'value', val: string) => {
    setCurrentRows((prev) => prev.map((r) => (r.id === id ? { ...r, [field]: val } : r)));
    setError(null);
  };

  const removeRow = (id: string) => {
    setCurrentRows((prev) => {
      const next = prev.filter((r) => r.id !== id);
      return next.length > 0 ? next : [createEmptyRow()];
    });
    setError(null);
  };

  const toggleReveal = (id: string) => {
    setRevealedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleCopyValue = async (row: EnvVarEntry) => {
    try {
      await navigator.clipboard.writeText(row.value);
      setCopiedId(row.id);
      setTimeout(() => setCopiedId((cur) => (cur === row.id ? null : cur)), 1400);
    } catch {
      // ignore clipboard errors
    }
  };

  const mergeParsedEntries = (parsed: EnvVarEntry[]) => {
    if (parsed.length === 0) {
      setError('No valid KEY=VALUE lines found.');
      return;
    }
    setCurrentRows((prev) => {
      const byKey = new Map<string, EnvVarEntry>();
      for (const r of prev) {
        if (r.key.trim()) byKey.set(r.key.trim(), r);
      }
      for (const p of parsed) {
        byKey.set(p.key, p);
      }
      return Array.from(byKey.values());
    });
    setPasteMode(false);
    setPasteText('');
    setError(null);
  };

  const handleParseDotEnv = () => {
    mergeParsedEntries(parseDotEnvText(pasteText));
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 256 * 1024) {
      setError('.env file is too large (max 256 KB).');
      return;
    }
    const text = await file.text();
    mergeParsedEntries(parseDotEnvText(text));
  };

  const handleExportDotEnv = () => {
    const text = serializeDotEnv(currentRows);
    if (!text) return;
    const blob = new Blob([text + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const baseName = isGlobalTab
      ? 'global'
      : (notebook?.name ?? 'notebook').replace(/\.ipynb$/i, '');
    a.download = `${baseName}.env`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleCloneFromNotebook = (sourceNotebookId: string) => {
    if (!sourceNotebookId) return;
    const sourceEntries = notebookEnvs[sourceNotebookId] ?? [];
    if (sourceEntries.length === 0) return;
    const cloned = sourceEntries.map((e) => ({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      key: e.key,
      value: e.value,
    }));
    mergeParsedEntries(cloned);
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const cleanedGlobal = validateEnvRows(globalRows, 'global env');
      if (!notebook) {
        onSaveGlobalOnly(cleanedGlobal);
        onClose();
        return;
      }

      const cleanedNotebook = validateEnvRows(nbRows, 'notebook env');
      const rawPackages = packagesInput
        .split(/[\s,]+/)
        .map((p) => p.trim())
        .filter(Boolean);
      const uniquePackages: string[] = [];
      const pkgSeen = new Set<string>();
      for (const pkg of rawPackages) {
        if (!PACKAGE_SPEC_REGEX.test(pkg) || pkg.startsWith('-')) {
          throw new Error(`Invalid package name "${pkg}".`);
        }
        if (!pkgSeen.has(pkg)) {
          pkgSeen.add(pkg);
          uniquePackages.push(pkg);
        }
      }

      onSaveNotebook(
        notebook.id,
        cleanedNotebook,
        {
          inheritGlobalEnv,
          mountDrive,
          packages: uniquePackages,
          preferredRuntime: preferredRuntime || undefined,
        },
        cleanedGlobal
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid configuration.');
    }
  };

  const activeNotebookCount = nbRows.filter((r) => r.key.trim()).length;
  const activeGlobalCount = globalRows.filter((r) => r.key.trim()).length;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="notebook-env-title"
    >
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5">
        <div className="flex items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-2">
            {notebook ? (
              <KeyRound className="h-4 w-4 shrink-0 text-amber-400" />
            ) : (
              <Globe className="h-4 w-4 shrink-0 text-amber-400" />
            )}
            <h2 id="notebook-env-title" className="truncate text-base font-semibold text-slate-100">
              {notebook ? (
                <>
                  Env &amp; Config ·{' '}
                  <span className="font-mono text-sm text-slate-300">{notebook.name}</span>
                </>
              ) : (
                'Global Env Vault'
              )}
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

        {/* Navigation Tabs */}
        {notebook && (
          <div className="mt-4 flex items-center gap-1 border-b border-slate-800 pb-2">
            <button
              type="button"
              onClick={() => {
                setActiveTab('notebook');
                setPasteMode(false);
                setError(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                activeTab === 'notebook'
                  ? 'bg-slate-800 text-amber-400'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <KeyRound className="h-3.5 w-3.5" />
              <span>Notebook Env ({activeNotebookCount})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('global');
                setPasteMode(false);
                setError(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                activeTab === 'global'
                  ? 'bg-slate-800 text-amber-400'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Globe className="h-3.5 w-3.5" />
              <span>Global Env ({activeGlobalCount})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('options');
                setPasteMode(false);
                setError(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                activeTab === 'options'
                  ? 'bg-slate-800 text-amber-400'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Settings2 className="h-3.5 w-3.5" />
              <span>Run Options</span>
            </button>
          </div>
        )}

        <form onSubmit={handleSave} className="mt-4 space-y-3">
          {activeTab === 'options' && notebook ? (
            <div className="space-y-4">
              <div className="rounded-md border border-slate-800 bg-[#0B1120] p-3.5 space-y-3">
                <div>
                  <label
                    htmlFor="preferred-runtime-select"
                    className="block text-xs font-medium text-slate-200"
                  >
                    Default Accelerator / Runtime
                  </label>
                  <select
                    id="preferred-runtime-select"
                    value={preferredRuntime}
                    onChange={(e) => setPreferredRuntime(e.target.value)}
                    className="mt-1.5 w-full rounded-md border border-slate-700 bg-[#111827] px-3 py-2 font-mono text-xs text-slate-100 focus:border-amber-500 focus:outline-none"
                  >
                    {RUNTIME_PRESETS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="pip-packages-input"
                    className="flex items-center gap-1.5 text-xs font-medium text-slate-200"
                  >
                    <Package className="h-3.5 w-3.5 text-amber-400" />
                    <span>Pre-install pip packages (colab install)</span>
                  </label>
                  <input
                    id="pip-packages-input"
                    type="text"
                    value={packagesInput}
                    onChange={(e) => setPackagesInput(e.target.value)}
                    placeholder="transformers accelerate bitsandbytes"
                    spellCheck={false}
                    className="mt-1.5 w-full rounded-md border border-slate-700 bg-[#111827] px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-amber-500 focus:outline-none"
                  />
                </div>

                <label className="flex cursor-pointer items-center justify-between gap-3 rounded-md border border-slate-800 bg-[#111827] px-3 py-2.5">
                  <div className="flex items-center gap-2.5">
                    <HardDrive className="h-4 w-4 text-slate-400" />
                    <span className="text-xs font-medium text-slate-200">
                      Mount Google Drive (/content/drive) before running
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={mountDrive}
                    onChange={(e) => setMountDrive(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-700 bg-slate-900 accent-amber-500"
                  />
                </label>

                <label className="flex cursor-pointer items-center justify-between gap-3 rounded-md border border-slate-800 bg-[#111827] px-3 py-2.5">
                  <div className="flex items-center gap-2.5">
                    <Globe className="h-4 w-4 text-slate-400" />
                    <span className="text-xs font-medium text-slate-200">
                      Inherit Global Env variables ({activeGlobalCount})
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={inheritGlobalEnv}
                    onChange={(e) => setInheritGlobalEnv(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-700 bg-slate-900 accent-amber-500"
                  />
                </label>
              </div>
            </div>
          ) : (
            <>
              {/* Env Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {notebook && activeTab === 'notebook' && (
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-slate-800 bg-[#0B1120] px-2.5 py-1 text-xs text-slate-300">
                      <input
                        type="checkbox"
                        checked={inheritGlobalEnv}
                        onChange={(e) => setInheritGlobalEnv(e.target.checked)}
                        className="rounded border-slate-700 bg-slate-900 accent-amber-500"
                      />
                      <span>Inherit Global ({activeGlobalCount})</span>
                    </label>
                  )}

                  {currentRows.length > 3 && !pasteMode && (
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Filter keys..."
                        className="w-36 rounded border border-slate-700 bg-[#0B1120] py-1 pl-7 pr-2 font-mono text-[11px] text-slate-100 placeholder:text-slate-600 focus:border-amber-500 focus:outline-none"
                      />
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {!isGlobalTab && cloneSources.length > 0 && (
                    <select
                      defaultValue=""
                      onChange={(e) => {
                        handleCloneFromNotebook(e.target.value);
                        e.target.value = '';
                      }}
                      className="max-w-[140px] rounded border border-slate-700 bg-slate-800/80 px-2 py-1 text-xs text-slate-200 focus:border-amber-500 focus:outline-none"
                      title="Copy variables from another notebook"
                    >
                      <option value="">Copy from...</option>
                      {cloneSources.map((src) => (
                        <option key={src.id} value={src.id}>
                          {src.name} ({notebookEnvs[src.id]?.length ?? 0})
                        </option>
                      ))}
                    </select>
                  )}

                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".env,.txt,text/plain"
                    onChange={handleFileUpload}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800/80 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0"
                    title="Import from .env file"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    <span>Load .env</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleExportDotEnv}
                    disabled={currentRows.every((r) => !r.key.trim())}
                    className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800/80 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap shrink-0"
                    title="Download as .env file"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>Export</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setPasteMode((v) => !v);
                      setError(null);
                    }}
                    className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800/80 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0"
                  >
                    <FileText className="h-3.5 w-3.5" />
                    <span>{pasteMode ? 'Back to rows' : 'Paste .env'}</span>
                  </button>
                </div>
              </div>

              {pasteMode ? (
                <div className="space-y-2">
                  <textarea
                    value={pasteText}
                    onChange={(e) => setPasteText(e.target.value)}
                    rows={7}
                    placeholder={'HF_TOKEN=hf_...\nWANDB_API_KEY=...\nOPENAI_API_KEY=...'}
                    className="w-full rounded-md border border-slate-700 bg-[#0B1120] p-3 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-amber-500 focus:outline-none"
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={handleParseDotEnv}
                      className="rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
                    >
                      Parse &amp; Merge
                    </button>
                  </div>
                </div>
              ) : (
                <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                  {filteredRows.map((row) => {
                    const revealed = revealedIds.has(row.id);
                    const keyTrimmed = row.key.trim();
                    const overridesGlobal =
                      !isGlobalTab &&
                      inheritGlobalEnv &&
                      Boolean(keyTrimmed) &&
                      globalKeySet.has(keyTrimmed);

                    return (
                      <div key={row.id} className="flex items-center gap-2">
                        <div className="relative w-44 shrink-0">
                          <input
                            type="text"
                            value={row.key}
                            onChange={(e) => updateRow(row.id, 'key', e.target.value)}
                            placeholder="KEY_NAME"
                            spellCheck={false}
                            autoComplete="off"
                            className={`w-full rounded-md border bg-[#0B1120] px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-amber-500 focus:outline-none ${
                              overridesGlobal ? 'border-amber-500/50' : 'border-slate-700'
                            }`}
                            title={
                              overridesGlobal
                                ? 'Overrides Global Env variable of the same name'
                                : undefined
                            }
                          />
                        </div>
                        <div className="relative min-w-0 flex-1">
                          <input
                            type={revealed ? 'text' : 'password'}
                            value={row.value}
                            onChange={(e) => updateRow(row.id, 'value', e.target.value)}
                            placeholder="value"
                            spellCheck={false}
                            autoComplete="off"
                            className="w-full rounded-md border border-slate-700 bg-[#0B1120] py-1.5 pl-2.5 pr-14 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-amber-500 focus:outline-none"
                          />
                          <div className="absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleCopyValue(row)}
                              className="text-slate-500 hover:text-slate-300"
                              aria-label="Copy value"
                              title="Copy value"
                            >
                              {copiedId === row.id ? (
                                <Check className="h-3.5 w-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="h-3.5 w-3.5" />
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => toggleReveal(row.id)}
                              className="text-slate-500 hover:text-slate-300"
                              aria-label={revealed ? 'Hide value' : 'Show value'}
                            >
                              {revealed ? (
                                <EyeOff className="h-3.5 w-3.5" />
                              ) : (
                                <Eye className="h-3.5 w-3.5" />
                              )}
                            </button>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => removeRow(row.id)}
                          className="rounded p-1.5 text-slate-500 hover:bg-slate-800 hover:text-red-400 shrink-0"
                          aria-label="Remove variable"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}

                  {/* Show inherited global keys preview when on Notebook Env tab */}
                  {!isGlobalTab && inheritGlobalEnv && activeGlobalCount > 0 && (
                    <div className="mt-2 rounded-md border border-slate-800/90 bg-[#0B1120] px-3 py-2 text-[11px] text-slate-400">
                      <span className="text-slate-500">Inherited Global Keys: </span>
                      <span className="font-mono text-slate-300">
                        {globalRows
                          .filter((g) => g.key.trim())
                          .map((g) => {
                            const k = g.key.trim();
                            return nbKeySet.has(k) ? `${k} (overridden)` : k;
                          })
                          .join(', ')}
                      </span>
                    </div>
                  )}

                  <div className="flex items-center justify-between pt-1">
                    <button
                      type="button"
                      onClick={() => setCurrentRows((prev) => [...prev, createEmptyRow()])}
                      className="inline-flex items-center gap-1.5 rounded-md border border-dashed border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-400 hover:border-slate-600 hover:text-slate-200"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Add variable</span>
                    </button>

                    {currentRows.some((r) => r.key.trim() || r.value) && (
                      <button
                        type="button"
                        onClick={() => setCurrentRows([createEmptyRow()])}
                        className="text-xs text-slate-500 hover:text-red-400"
                      >
                        Clear all
                      </button>
                    )}
                  </div>
                </div>
              )}
            </>
          )}

          {error && (
            <div className="rounded-md border border-red-900/60 bg-red-950/40 px-3 py-2 text-xs text-red-300">
              {error}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 border-t border-slate-800 pt-4">
            <span className="text-[11px] text-slate-500">
              Saved across refreshes · Works with os.environ &amp; userdata.get()
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-md border border-slate-700 px-3.5 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 whitespace-nowrap shrink-0"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-md bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 whitespace-nowrap shrink-0"
              >
                {notebook ? 'Save & Persist' : 'Save Global Env'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
