import { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Plug,
  Power,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import type { McpScope, McpStatusPayload, McpTokenSummary } from '../types';
import { formatRelativeTime, formatTimestamp } from '../lib/colabApi';

interface McpViewProps {
  status: McpStatusPayload | null;
  loading: boolean;
  onToggleEnabled: (enabled: boolean) => Promise<void>;
  onToggleTool: (toolName: string, enabled: boolean) => Promise<void>;
  onCreateToken: (
    name: string,
    scopes: McpScope[]
  ) => Promise<{ token: string; summary: McpTokenSummary } | null>;
  onRevokeToken: (tokenId: string) => Promise<void>;
  onClearActivity: () => Promise<void>;
  onNotify: (text: string, kind?: 'info' | 'error') => void;
}

type ClientSnippetTab =
  | 'chatgpt-url'
  | 'chatgpt-mcp'
  | 'chatgpt-gpt'
  | 'claude'
  | 'cursor'
  | 'generic'
  | 'curl';

const SCOPE_OPTIONS: Array<{ id: McpScope; label: string; hint: string }> = [
  { id: 'read', label: 'Read', hint: 'Status, runtimes, usage, logs, files, GitHub inspect' },
  { id: 'runtime', label: 'Runtime', hint: 'Create, stop, sync, and restart Colab runtimes' },
  { id: 'execute', label: 'Execute', hint: 'Run Python code, GitHub notebooks, stop jobs, clear logs' },
];

const SCOPE_TEXT_COLOR: Record<McpScope, string> = {
  read: 'text-sky-400',
  runtime: 'text-amber-400',
  execute: 'text-emerald-400',
};

export function McpView({
  status,
  loading,
  onToggleEnabled,
  onToggleTool,
  onCreateToken,
  onRevokeToken,
  onClearActivity,
  onNotify,
}: McpViewProps) {
  const [tokenName, setTokenName] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<McpScope[]>(['read', 'runtime', 'execute']);
  const [creating, setCreating] = useState(false);
  const [revealedToken, setRevealedToken] = useState<{ name: string; value: string } | null>(null);
  const [busyKeyId, setBusyKeyId] = useState<string | null>(null);
  const [busyToolName, setBusyToolName] = useState<string | null>(null);
  const [togglingServer, setTogglingServer] = useState(false);
  const [clearingActivity, setClearingActivity] = useState(false);
  const [expandedTool, setExpandedTool] = useState<string | null>(null);
  const [snippetTab, setSnippetTab] = useState<ClientSnippetTab>('chatgpt-mcp');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const originUrl = useMemo(() => {
    if (typeof window === 'undefined') return 'https://your-app-url';
    return window.location.origin;
  }, []);

  const endpointUrl = useMemo(
    () => `${originUrl}${status?.endpointPath || '/api/mcp'}`,
    [originUrl, status?.endpointPath]
  );

  const openApiUrl = useMemo(() => `${originUrl}/api/mcp/openapi.json`, [originUrl]);
  const oauthDiscoveryUrl = useMemo(
    () => `${originUrl}/.well-known/oauth-authorization-server`,
    [originUrl]
  );

  const activeSnippetToken = revealedToken?.value || '<YOUR_MCP_TOKEN>';
  const noAuthEndpointUrl = useMemo(
    () => `${endpointUrl}/key/${activeSnippetToken}`,
    [endpointUrl, activeSnippetToken]
  );

  const snippets: Record<ClientSnippetTab, string> = useMemo(
    () => ({
      'chatgpt-url': `ChatGPT Developer Mode (No Authentication — Key in URL)
────────────────────────────────────────────────────────
1. Generate an Access Key on the left (pick only the scopes you need).
2. Open ChatGPT → Settings → Connectors → Advanced → Enable Developer Mode.
3. Click "Create" (Add custom MCP server):
   • MCP Server URL:  ${noAuthEndpointUrl}
   • Authentication:  No authentication
4. Click Create — ChatGPT connects directly with no OAuth popup or redirect.

Security tip: Treat this URL like a password. Revoke the key anytime above
to immediately disable access. Also works as ?api_key=${activeSnippetToken}`,
      'chatgpt-mcp': `ChatGPT Developer Mode (MCP Connector — OAuth)
──────────────────────────────────────────────
1. Open ChatGPT → Settings → Connectors → Advanced → Enable Developer Mode.
2. Click "Create" (Add custom MCP server):
   • MCP Server URL:  ${endpointUrl}
   • Authentication:  OAuth
3. ChatGPT auto-discovers OAuth endpoints from:
   ${oauthDiscoveryUrl}
4. On the approval screen, paste an Access Key generated on the left
   (or your server's MCP_API_KEY) and click "Approve Connection" — your
   browser will redirect back to ChatGPT automatically.

Note: Use your public HTTPS deployment URL — ChatGPT cannot reach localhost.`,
      'chatgpt-gpt': `ChatGPT Custom GPT Action (OpenAPI 3.1 + Bearer Key)
───────────────────────────────────────────────────
1. Create a Custom GPT → Configure → Actions → "Create new action".
2. Click "Import from URL" and paste:
   ${openApiUrl}
3. Under Authentication, select:
   • Authentication Type:  API Key
   • Auth Type:            Bearer
   • API Key:              ${activeSnippetToken}
4. Save and test actions (e.g. get_bridge_status, list_runtimes, run_python_code).

Legacy plugin manifest: ${originUrl}/.well-known/ai-plugin.json`,
      claude: JSON.stringify(
        {
          mcpServers: {
            colabcontrol: {
              type: 'http',
              url: endpointUrl,
              headers: {
                Authorization: `Bearer ${activeSnippetToken}`,
              },
            },
          },
        },
        null,
        2
      ),
      cursor: JSON.stringify(
        {
          mcpServers: {
            colabcontrol: {
              url: endpointUrl,
              headers: {
                Authorization: `Bearer ${activeSnippetToken}`,
              },
            },
          },
        },
        null,
        2
      ),
      generic: JSON.stringify(
        {
          transport: 'streamable-http',
          endpoint: endpointUrl,
          openApiSchema: openApiUrl,
          oauthMetadata: oauthDiscoveryUrl,
          protocolVersions: status?.protocolVersions ?? ['2025-03-26', '2024-11-05'],
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${activeSnippetToken}`,
          },
        },
        null,
        2
      ),
      curl: `curl -sS -X POST "${endpointUrl}" \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${activeSnippetToken}" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'`,
    }),
    [
      endpointUrl,
      noAuthEndpointUrl,
      openApiUrl,
      oauthDiscoveryUrl,
      originUrl,
      activeSnippetToken,
      status?.protocolVersions,
    ]
  );

  const handleCopy = async (key: string, text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      onNotify(`Copied ${label}.`);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      onNotify('Clipboard write failed in this browser context.', 'error');
    }
  };

  const toggleScopeSelection = (scope: McpScope) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]
    );
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = tokenName.trim();
    if (!trimmed) {
      onNotify('Enter a label for the agent access key.', 'error');
      return;
    }
    if (selectedScopes.length === 0) {
      onNotify('Select at least one permission scope.', 'error');
      return;
    }
    setCreating(true);
    try {
      const created = await onCreateToken(trimmed, selectedScopes);
      if (created) {
        setRevealedToken({ name: created.summary.name, value: created.token });
        setTokenName('');
      }
    } finally {
      setCreating(false);
    }
  };

  const handleToggleServer = async () => {
    if (!status) return;
    setTogglingServer(true);
    try {
      await onToggleEnabled(!status.enabled);
    } finally {
      setTogglingServer(false);
    }
  };

  const handleToggleTool = async (toolName: string, currentEnabled: boolean) => {
    setBusyToolName(toolName);
    try {
      await onToggleTool(toolName, !currentEnabled);
    } finally {
      setBusyToolName(null);
    }
  };

  const handleRevoke = async (id: string) => {
    setBusyKeyId(id);
    try {
      await onRevokeToken(id);
    } finally {
      setBusyKeyId(null);
    }
  };

  const handleClearActivity = async () => {
    setClearingActivity(true);
    try {
      await onClearActivity();
    } finally {
      setClearingActivity(false);
    }
  };

  const enabledToolCount = status ? status.tools.filter((t) => t.enabled).length : 0;
  const totalToolCount = status?.tools.length ?? 0;

  return (
    <div className="space-y-6">
      {/* Summary Strip */}
      <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-3.5 sm:p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-xs font-medium text-slate-400">MCP Server</span>
            <button
              type="button"
              disabled={!status || togglingServer}
              onClick={handleToggleServer}
              className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 ${
                status?.enabled
                  ? 'border-slate-700 bg-slate-800 text-slate-200 hover:border-rose-500/50 hover:text-rose-300'
                  : 'border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
              }`}
            >
              <Power className="h-3 w-3" />
              <span>{status?.enabled ? 'Disable' : 'Enable'}</span>
            </button>
          </div>
          <div
            className={`mt-2 font-mono text-lg font-semibold sm:text-xl ${
              status?.enabled ? 'text-emerald-400' : 'text-slate-500'
            }`}
          >
            {loading && !status ? 'Loading...' : status?.enabled ? 'Active' : 'Paused'}
          </div>
          <p className="mt-1 truncate text-xs text-slate-400">Streamable HTTP JSON-RPC 2.0</p>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-3.5 sm:p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-xs font-medium text-slate-400">Endpoint URL</span>
            <button
              type="button"
              onClick={() => void handleCopy('endpoint', endpointUrl, 'MCP endpoint URL')}
              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-slate-300 hover:bg-slate-700 whitespace-nowrap shrink-0"
            >
              {copiedKey === 'endpoint' ? (
                <Check className="h-3 w-3 text-emerald-400" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              <span>Copy</span>
            </button>
          </div>
          <div className="mt-2 truncate font-mono text-sm font-medium text-slate-100" title={endpointUrl}>
            {status?.endpointPath ?? '/api/mcp'}
          </div>
          <p className="mt-1 truncate text-xs text-slate-400">OAuth, Bearer, or URL key</p>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-3.5 sm:p-4">
          <span className="truncate text-xs font-medium text-slate-400">Access Keys</span>
          <div className="mt-2 font-mono text-lg font-semibold text-slate-100 tabular-nums sm:text-xl">
            {status?.tokens.length ?? 0}
          </div>
          <p className="mt-1 truncate text-xs text-slate-400">
            {status?.envKeyConfigured ? 'Includes MCP_API_KEY env var' : 'In-memory SHA-256 hashes'}
          </p>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-3.5 sm:p-4">
          <span className="truncate text-xs font-medium text-slate-400">Agent Tool Calls</span>
          <div className="mt-2 font-mono text-lg font-semibold text-slate-100 tabular-nums sm:text-xl">
            {status?.totalCalls ?? 0}
          </div>
          <p className="mt-1 truncate text-xs text-slate-400 tabular-nums">
            {enabledToolCount} of {totalToolCount} tools enabled
          </p>
        </div>
      </div>

      {/* Access Keys + Connect AI Agents */}
      <div className="grid grid-cols-1 gap-4 sm:gap-6 xl:grid-cols-12">
        {/* Access Keys */}
        <section className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 sm:p-5 xl:col-span-7">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-amber-400" />
              <h2 className="text-sm font-semibold text-slate-100">Agent Access Keys</h2>
            </div>
            <span className="text-xs text-slate-500">Scoped Bearer auth</span>
          </div>

          <form onSubmit={handleCreateSubmit} className="mt-4 space-y-3">
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                type="text"
                value={tokenName}
                onChange={(e) => setTokenName(e.target.value)}
                placeholder="Key name (e.g. Claude Desktop, Cursor Agent)"
                maxLength={60}
                className="min-w-0 flex-1 rounded-md border border-slate-700 bg-[#0B1120] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-amber-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={creating}
                className="inline-flex items-center justify-center gap-1.5 rounded-md bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <KeyRound className="h-3.5 w-3.5" />
                <span>{creating ? 'Generating...' : 'Generate Key'}</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
              {SCOPE_OPTIONS.map((scope) => {
                const checked = selectedScopes.includes(scope.id);
                return (
                  <label
                    key={scope.id}
                    className="inline-flex cursor-pointer items-center gap-2 text-slate-300"
                    title={scope.hint}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleScopeSelection(scope.id)}
                      className="h-3.5 w-3.5 rounded border-slate-600 bg-[#0B1120] text-amber-500 focus:ring-amber-500"
                    />
                    <span className={`font-mono font-medium ${SCOPE_TEXT_COLOR[scope.id]}`}>
                      {scope.label}
                    </span>
                  </label>
                );
              })}
            </div>
          </form>

          {revealedToken && (
            <div className="mt-4 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-amber-300">
                  <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                  <span>Copy your new key for &ldquo;{revealedToken.name}&rdquo; — it will only be shown once.</span>
                </div>
                <button
                  type="button"
                  onClick={() => setRevealedToken(null)}
                  className="text-[11px] font-medium text-amber-200 hover:text-white whitespace-nowrap shrink-0"
                >
                  Dismiss
                </button>
              </div>
              <div className="mt-2 flex flex-col items-stretch gap-2 sm:flex-row sm:items-center">
                <code className="min-w-0 flex-1 overflow-x-auto rounded border border-amber-500/30 bg-[#0B1120] px-2.5 py-1.5 font-mono text-xs text-amber-200">
                  {revealedToken.value}
                </code>
                <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopy('revealed', revealedToken.value, 'new MCP access key')
                    }
                    className="inline-flex flex-1 items-center justify-center gap-1 rounded border border-amber-500/40 bg-amber-500/20 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/30 whitespace-nowrap shrink-0 sm:flex-initial"
                  >
                    {copiedKey === 'revealed' ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    <span>Copy Key</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopy(
                        'revealed-url',
                        `${endpointUrl}/key/${revealedToken.value}`,
                        'No-Auth MCP URL'
                      )
                    }
                    className="inline-flex flex-1 items-center justify-center gap-1 rounded border border-amber-500/40 bg-[#0B1120] px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-500/15 whitespace-nowrap shrink-0 sm:flex-initial"
                  >
                    {copiedKey === 'revealed-url' ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    <span>Copy URL</span>
                  </button>
                </div>
              </div>
              <p className="mt-2 text-[11px] text-amber-200/75">
                Use <span className="font-medium text-amber-200">Copy URL</span> when connecting with
                &ldquo;No authentication&rdquo; in ChatGPT. Treat that URL like a password.
              </p>
            </div>
          )}

          {/* Active Keys List / Table */}
          <div className="mt-4">
            {status && status.tokens.length > 0 ? (
              <>
                {/* Mobile stacked key rows */}
                <div className="divide-y divide-slate-800/80 md:hidden">
                  {status.tokens.map((tok) => (
                    <div key={tok.id} className="space-y-2 py-3 text-xs">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 font-medium text-slate-100">
                            <span className="truncate">{tok.name}</span>
                            {tok.source === 'oauth' && (
                              <span className="font-mono text-[10px] font-normal text-amber-400">
                                OAuth
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 font-mono text-[11px] text-slate-400">
                            {tok.prefix}
                          </div>
                        </div>
                        {tok.source === 'env' ? (
                          <span className="shrink-0 text-[11px] text-slate-500">Env var</span>
                        ) : (
                          <button
                            type="button"
                            disabled={busyKeyId === tok.id}
                            onClick={() => void handleRevoke(tok.id)}
                            className="inline-flex items-center gap-1 rounded border border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-300 transition-colors hover:border-rose-500/50 hover:text-rose-300 disabled:opacity-50 whitespace-nowrap shrink-0"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>Revoke</span>
                          </button>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-slate-400 tabular-nums">
                        <span>
                          {tok.scopes.map((s, idx) => (
                            <span key={s}>
                              {idx > 0 && <span className="text-slate-600">, </span>}
                              <span className={SCOPE_TEXT_COLOR[s]}>{s}</span>
                            </span>
                          ))}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{tok.callCount} calls</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-sans">
                          {tok.lastUsedAt ? formatRelativeTime(tok.lastUsedAt) : 'Never used'}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Desktop table */}
                <div className="hidden overflow-x-auto md:block">
                  <table className="w-full min-w-[540px] text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-800 text-slate-500">
                        <th className="py-2 pr-3 font-medium">Name</th>
                        <th className="py-2 pr-3 font-medium">Key Prefix</th>
                        <th className="py-2 pr-3 font-medium">Scopes</th>
                        <th className="py-2 pr-3 text-right font-medium">Calls</th>
                        <th className="py-2 pr-3 font-medium">Last Used</th>
                        <th className="py-2 text-right font-medium">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80">
                      {status.tokens.map((tok) => (
                        <tr key={tok.id} className="text-slate-300">
                          <td className="py-2.5 pr-3 font-medium text-slate-100">
                            <span>{tok.name}</span>
                            {tok.source === 'oauth' && (
                              <span className="ml-1.5 font-mono text-[10px] font-normal text-amber-400">
                                OAuth
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 pr-3 font-mono text-slate-400">{tok.prefix}</td>
                          <td className="py-2.5 pr-3 font-mono">
                            {tok.scopes.map((s, idx) => (
                              <span key={s}>
                                {idx > 0 && <span className="text-slate-600">, </span>}
                                <span className={SCOPE_TEXT_COLOR[s]}>{s}</span>
                              </span>
                            ))}
                          </td>
                          <td className="py-2.5 pr-3 text-right font-mono tabular-nums text-slate-300">
                            {tok.callCount}
                          </td>
                          <td className="py-2.5 pr-3 text-slate-400">
                            {tok.lastUsedAt ? formatRelativeTime(tok.lastUsedAt) : 'Never'}
                          </td>
                          <td className="py-2.5 text-right">
                            {tok.source === 'env' ? (
                              <span className="text-[11px] text-slate-500">Env var</span>
                            ) : (
                              <button
                                type="button"
                                disabled={busyKeyId === tok.id}
                                onClick={() => void handleRevoke(tok.id)}
                                className="inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-[11px] font-medium text-slate-300 transition-colors hover:border-rose-500/50 hover:text-rose-300 disabled:opacity-50 whitespace-nowrap shrink-0"
                              >
                                <Trash2 className="h-3 w-3" />
                                <span>Revoke</span>
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <div className="rounded-md border border-dashed border-slate-800 bg-[#0B1120] px-4 py-6 text-center text-xs text-slate-400">
                No access keys created yet. Generate a key above or set{' '}
                <code className="font-mono text-slate-300">MCP_API_KEY</code> on the server to let AI
                agents connect.
              </div>
            )}
          </div>
          <p className="mt-3 text-[11px] text-slate-500">
            Dashboard-created keys are stored in server memory and reset on server restart. For
            persistent credentials across redeploys, set <code className="font-mono">MCP_API_KEY</code>{' '}
            in your host environment.
          </p>
        </section>

        {/* Connect AI Agents Snippets */}
        <section className="flex min-w-0 flex-col rounded-lg border border-slate-800 bg-[#0F172A] p-4 sm:p-5 xl:col-span-5">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <Plug className="h-4 w-4 text-amber-400" />
              <h2 className="text-sm font-semibold text-slate-100">Connect AI Agents</h2>
            </div>
            <button
              type="button"
              onClick={() =>
                void handleCopy(`snippet-${snippetTab}`, snippets[snippetTab], 'client config')
              }
              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0"
            >
              {copiedKey === `snippet-${snippetTab}` ? (
                <Check className="h-3 w-3 text-emerald-400" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              <span>Copy Config</span>
            </button>
          </div>

          <div className="mt-3 flex flex-nowrap gap-1 overflow-x-auto border-b border-slate-800 pb-2 sm:flex-wrap">
            {(
              [
                { id: 'chatgpt-url', label: 'No Auth (URL Key)' },
                { id: 'chatgpt-mcp', label: 'ChatGPT (OAuth)' },
                { id: 'chatgpt-gpt', label: 'Custom GPT' },
                { id: 'claude', label: 'Claude Desktop' },
                { id: 'cursor', label: 'Cursor' },
                { id: 'generic', label: 'Generic HTTP' },
                { id: 'curl', label: 'cURL Test' },
              ] as Array<{ id: ClientSnippetTab; label: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSnippetTab(tab.id)}
                className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  snippetTab === tab.id
                    ? 'bg-slate-800 text-amber-400'
                    : 'text-slate-400 hover:bg-slate-800/50 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {(snippetTab === 'chatgpt-url' ||
            snippetTab === 'chatgpt-mcp' ||
            snippetTab === 'chatgpt-gpt') && (
            <div className="mt-3 space-y-1.5">
              <div className="flex items-center gap-2 rounded-md border border-slate-800 bg-[#0B1120] px-2.5 py-1.5">
                <span className="text-[11px] font-medium text-slate-400 whitespace-nowrap">
                  {snippetTab === 'chatgpt-url'
                    ? 'No-Auth URL:'
                    : snippetTab === 'chatgpt-mcp'
                      ? 'MCP URL:'
                      : 'OpenAPI URL:'}
                </span>
                <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-amber-300">
                  {snippetTab === 'chatgpt-url'
                    ? noAuthEndpointUrl
                    : snippetTab === 'chatgpt-mcp'
                      ? endpointUrl
                      : openApiUrl}
                </code>
                <button
                  type="button"
                  onClick={() =>
                    void handleCopy(
                      `quick-${snippetTab}`,
                      snippetTab === 'chatgpt-url'
                        ? noAuthEndpointUrl
                        : snippetTab === 'chatgpt-mcp'
                          ? endpointUrl
                          : openApiUrl,
                      snippetTab === 'chatgpt-url'
                        ? 'No-Auth MCP URL'
                        : snippetTab === 'chatgpt-mcp'
                          ? 'MCP Server URL'
                          : 'OpenAPI Schema URL'
                    )
                  }
                  className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0"
                >
                  {copiedKey === `quick-${snippetTab}` ? (
                    <Check className="h-3 w-3 text-emerald-400" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>Copy</span>
                </button>
              </div>
              {snippetTab === 'chatgpt-url' && (
                <p className="text-[11px] text-slate-400">
                  {revealedToken
                    ? 'Ready to paste into ChatGPT with Authentication set to "No authentication". Keep this URL private.'
                    : 'Generate an access key on the left to fill in the URL automatically.'}
                </p>
              )}
            </div>
          )}

          <pre className="mt-3 flex-1 overflow-x-auto rounded-md border border-slate-800 bg-[#0B1120] p-3 font-mono text-[11px] leading-relaxed text-slate-200">
            <code>{snippets[snippetTab]}</code>
          </pre>
          <p className="mt-3 text-[11px] text-slate-500">
            Also exposes read-only resources:{' '}
            <code className="font-mono text-slate-400">colabcontrol://status</code>,{' '}
            <code className="font-mono text-slate-400">runtimes</code>,{' '}
            <code className="font-mono text-slate-400">notebooks</code>,{' '}
            <code className="font-mono text-slate-400">runs</code>, and{' '}
            <code className="font-mono text-slate-400">logs</code>.
          </p>
        </section>
      </div>

      {/* Exposed Tools & Permissions */}
      <section className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Exposed MCP Tools & Permissions</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Disable individual tools globally or restrict agents using scoped access keys. Drive
              notebooks are available while Google Drive is connected; agents only see env key names,
              never plaintext secrets.
            </p>
          </div>
          <span className="font-mono text-xs text-slate-400 tabular-nums">
            {enabledToolCount}/{totalToolCount} enabled
          </span>
        </div>

        {/* Mobile stacked tool rows */}
        <div className="mt-2 divide-y divide-slate-800/80 md:hidden">
          {(status?.tools ?? []).map((tool) => {
            const isExpanded = expandedTool === tool.name;
            return (
              <div key={tool.name} className="space-y-2 py-3 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setExpandedTool(isExpanded ? null : tool.name)}
                    className="inline-flex min-w-0 items-center gap-1 text-left font-mono font-medium text-slate-100 hover:text-amber-300"
                  >
                    {isExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                    )}
                    <span className="truncate">{tool.name}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyToolName === tool.name}
                    onClick={() => void handleToggleTool(tool.name, tool.enabled)}
                    className={`rounded border px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 ${
                      tool.enabled
                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
                        : 'border-slate-700 bg-slate-800/60 text-slate-500 hover:text-slate-200'
                    }`}
                  >
                    {tool.enabled ? 'Enabled' : 'Disabled'}
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-4 text-slate-400">
                  <span className={`font-mono text-[11px] font-medium ${SCOPE_TEXT_COLOR[tool.scope]}`}>
                    {tool.scope}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{tool.description}</span>
                </div>
                {isExpanded && (
                  <pre className="mt-2 overflow-x-auto rounded border border-slate-800 bg-[#0B1120] p-2.5 font-mono text-[10px] leading-relaxed text-slate-400">
                    {JSON.stringify(tool.inputSchema, null, 2)}
                  </pre>
                )}
              </div>
            );
          })}
        </div>

        {/* Desktop table */}
        <div className="mt-3 hidden overflow-x-auto md:block">
          <table className="w-full min-w-[680px] text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-500">
                <th className="py-2 pr-3 font-medium">Tool</th>
                <th className="py-2 pr-3 font-medium">Scope</th>
                <th className="py-2 pr-3 font-medium">Description</th>
                <th className="py-2 text-right font-medium">State</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {(status?.tools ?? []).map((tool) => {
                const isExpanded = expandedTool === tool.name;
                return (
                  <tr key={tool.name} className="align-top text-slate-300">
                    <td className="py-2.5 pr-3">
                      <button
                        type="button"
                        onClick={() => setExpandedTool(isExpanded ? null : tool.name)}
                        className="inline-flex items-center gap-1 font-mono font-medium text-slate-100 hover:text-amber-300 whitespace-nowrap"
                      >
                        {isExpanded ? (
                          <ChevronDown className="h-3.5 w-3.5 text-slate-500" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 text-slate-500" />
                        )}
                        <span>{tool.name}</span>
                      </button>
                      {isExpanded && (
                        <pre className="mt-2 max-w-md overflow-x-auto rounded border border-slate-800 bg-[#0B1120] p-2 font-mono text-[10px] leading-relaxed text-slate-400">
                          {JSON.stringify(tool.inputSchema, null, 2)}
                        </pre>
                      )}
                    </td>
                    <td className={`py-2.5 pr-3 font-mono font-medium ${SCOPE_TEXT_COLOR[tool.scope]}`}>
                      {tool.scope}
                    </td>
                    <td className="py-2.5 pr-3 text-slate-400">{tool.description}</td>
                    <td className="py-2.5 text-right">
                      <button
                        type="button"
                        disabled={busyToolName === tool.name}
                        onClick={() => void handleToggleTool(tool.name, tool.enabled)}
                        className={`rounded border px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 ${
                          tool.enabled
                            ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
                            : 'border-slate-700 bg-slate-800/60 text-slate-500 hover:text-slate-200'
                        }`}
                      >
                        {tool.enabled ? 'Enabled' : 'Disabled'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Recent Agent Activity */}
      <section className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 sm:p-5">
        <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Recent Agent Activity</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Live audit log of authenticated MCP requests and tool invocations.
            </p>
          </div>
          <button
            type="button"
            disabled={!status || status.activity.length === 0 || clearingActivity}
            onClick={() => void handleClearActivity()}
            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-300 hover:bg-slate-700 disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>Clear</span>
          </button>
        </div>

        <div className="mt-3 max-h-72 overflow-y-auto overflow-x-auto rounded-md border border-slate-800 bg-[#0B1120]">
          {status && status.activity.length > 0 ? (
            <table className="w-full min-w-[680px] text-left text-xs">
              <thead className="sticky top-0 bg-[#0B1120]">
                <tr className="border-b border-slate-800 text-slate-500">
                  <th className="px-2.5 py-2 font-medium sm:px-3">Time</th>
                  <th className="px-2.5 py-2 font-medium sm:px-3">Key</th>
                  <th className="px-2.5 py-2 font-medium sm:px-3">Method / Tool</th>
                  <th className="px-2.5 py-2 text-right font-medium sm:px-3">Duration</th>
                  <th className="px-2.5 py-2 font-medium sm:px-3">Status</th>
                  <th className="px-2.5 py-2 font-medium sm:px-3">Summary</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 font-mono">
                {status.activity.map((entry) => (
                  <tr key={entry.id} className="text-slate-300">
                    <td className="px-2.5 py-2 text-slate-500 tabular-nums whitespace-nowrap sm:px-3">
                      {formatTimestamp(entry.timestamp)}
                    </td>
                    <td className="px-2.5 py-2 font-sans text-slate-200 whitespace-nowrap sm:px-3">
                      {entry.tokenName}
                    </td>
                    <td className="px-2.5 py-2 text-slate-100 whitespace-nowrap sm:px-3">
                      {entry.toolName ? `${entry.method} · ${entry.toolName}` : entry.method}
                    </td>
                    <td className="px-2.5 py-2 text-right text-slate-400 tabular-nums whitespace-nowrap sm:px-3">
                      {entry.durationMs}ms
                    </td>
                    <td
                      className={`px-2.5 py-2 font-medium whitespace-nowrap sm:px-3 ${
                        entry.status === 'ok'
                          ? 'text-emerald-400'
                          : entry.status === 'denied'
                            ? 'text-amber-400'
                            : 'text-rose-400'
                      }`}
                    >
                      {entry.status}
                    </td>
                    <td className="px-2.5 py-2 font-sans text-slate-400 sm:px-3">{entry.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="px-4 py-8 text-center text-xs text-slate-500">
              No MCP agent requests recorded yet.
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
