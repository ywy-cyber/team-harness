"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Settings2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { conversationApi, type AgentSettings, type AgentSettingsPatch } from "@/lib/harness-api";

export function AgentSettingsControl({sessionId, participants}: {sessionId: string; participants?: string[]}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const [saving, setSaving] = useState(false);
  const agent = participants?.includes(selected) ? selected : participants?.[0];

  function close() {
    dialog.current?.close();
  }

  return (
    <>
      <Button type="button" variant="outline" size="icon-sm" aria-label="成员设置" title="成员设置"
        disabled={!participants?.length} onClick={() => {
          setSelected("");
          setOpen(true);
          dialog.current?.showModal();
        }}>
        <Settings2 className="size-3.5" aria-hidden="true" />
      </Button>
      <dialog ref={dialog} aria-labelledby="agent-settings-title" onClose={() => setOpen(false)}
        onCancel={(event) => { if (saving) event.preventDefault(); }}
        className="fixed inset-0 m-auto max-h-[85dvh] w-[min(92vw,34rem)] overflow-auto border border-border bg-card p-5 text-foreground backdrop:bg-black/65">
        <div className="mb-4 flex items-center justify-between gap-3">
          <h2 id="agent-settings-title" className="text-sm font-semibold">会话成员设置</h2>
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={close}>关闭</Button>
        </div>
        {open && (agent ? (
          <>
            <label className="mb-4 flex items-center gap-3 text-xs">
              <span>当前成员</span>
              <select value={agent} disabled={saving}
                className="min-w-0 flex-1 rounded-sm border border-border bg-background px-2 py-1.5"
                onChange={(event) => setSelected(event.target.value)}>
                {participants?.map((member) => <option key={member} value={member}>{member}</option>)}
              </select>
            </label>
            <AgentSettingsEditor key={agent} agent={agent} sessionId={sessionId} onSaving={setSaving} />
          </>
        ) : <p role="status" className="text-xs text-muted-foreground">会话暂无成员。</p>)}
      </dialog>
    </>
  );
}

function AgentSettingsEditor({agent, sessionId, onSaving}: {
  agent: string;
  sessionId: string;
  onSaving: (saving: boolean) => void;
}) {
  const api = useMemo(() => conversationApi(sessionId), [sessionId]);
  const [settings, setSettings] = useState<AgentSettings | null>(null);
  const [patch, setPatch] = useState<AgentSettingsPatch>({});
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const dirty = patch.tools !== undefined || patch.agents_md !== undefined;

  useEffect(() => {
    const request = new AbortController();
    void api.agentSettings(agent, request.signal).then((result) => {
      if (!request.signal.aborted) setSettings(result);
    }).catch((reason: unknown) => {
      if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => request.abort();
  }, [agent, api, reload]);

  function change(update: AgentSettingsPatch) {
    setPatch((draft) => ({...draft, ...update}));
    setSaved(false);
    setError("");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!dirty || saving) return;
    setSaving(true);
    onSaving(true);
    setError("");
    try {
      setSettings(await api.updateAgentSettings(agent, patch));
      setPatch({});
      setSaved(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
      onSaving(false);
    }
  }

  if (!settings) return error ? (
    <div className="space-y-2">
      <p role="alert" className="text-xs text-rose-300">{error}</p>
      <Button type="button" variant="outline" size="sm" onClick={() => {
        setError("");
        setReload((attempt) => attempt + 1);
      }}>重新加载</Button>
    </div>
  ) : <p role="status" className="text-xs text-muted-foreground">正在加载成员设置…</p>;

  const tools = patch.tools === null ? settings.defaults.tools : patch.tools ?? settings.tools;
  const agentsMd = patch.agents_md === null ? settings.defaults.agents_md : patch.agents_md ?? settings.agents_md;

  return (
    <form className="space-y-4" onSubmit={(event) => void save(event)} aria-busy={saving}>
      <p className="wrap-anywhere text-xs text-muted-foreground">
        Harness 固有信道始终启用，不受下方设置影响。
        {settings.core_tools?.length ? ` ${settings.core_tools.join("、")}` : ""}
      </p>
      <fieldset disabled={saving} className="min-w-0 space-y-2">
        <legend className="text-xs font-semibold">可选工具</legend>
        <div className="grid max-h-44 gap-1.5 overflow-auto sm:grid-cols-2">
          {settings.available_tools.map((tool) => (
            <label key={tool} className="flex items-start gap-2 border border-border px-2 py-1.5 text-xs">
              <input type="checkbox" className="mt-0.5 accent-primary" checked={tools.includes(tool)}
                onChange={(event) => {
                  change({tools: event.target.checked ? [...tools, tool] : tools.filter((value) => value !== tool)});
                }} />
              <span className="min-w-0 wrap-anywhere">
                {tool}
                {settings.defaults.tools.includes(tool) && <span className="ml-1 text-muted-foreground">默认</span>}
              </span>
            </label>
          ))}
        </div>
        {settings.available_tools.length === 0 && <p className="text-xs text-muted-foreground">无可选工具。</p>}
        <Button type="button" variant="outline" size="sm" disabled={patch.tools === null}
          onClick={() => change({tools: null})}>恢复默认工具</Button>
      </fieldset>
      <label className="block space-y-2 text-xs">
        <span className="font-semibold">AGENTS.md</span>
        <textarea value={agentsMd} disabled={saving} rows={7} spellCheck={false}
          className="w-full resize-y rounded-sm border border-border bg-background p-2 text-xs focus-visible:outline-2 focus-visible:outline-ring"
          onChange={(event) => change({agents_md: event.target.value})} />
      </label>
      <Button type="button" variant="outline" size="sm" disabled={saving || patch.agents_md === null}
        onClick={() => change({agents_md: null})}>恢复默认 AGENTS.md</Button>
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
      <div className="flex items-center justify-end gap-3">
        <span role="status" className="text-xs text-muted-foreground">
          {saved ? "已保存" : dirty ? "有未保存的修改" : ""}
        </span>
        <Button type="submit" size="sm" disabled={saving || !dirty}>{saving ? "保存中…" : "保存设置"}</Button>
      </div>
    </form>
  );
}
