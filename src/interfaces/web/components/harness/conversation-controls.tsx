"use client";

import { useRef, useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { conversations, type Conversation, type ConversationCatalog } from "@/lib/harness-api";

export function ConversationControls({ catalog, current, onSelect, onCreated }: {
  catalog: ConversationCatalog | null;
  current: Conversation;
  onSelect: (session: Conversation) => void;
  onCreated: (session: Conversation) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState("");
  const [agents, setAgents] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !title.trim() || !agents.length) return;
    setPending(true);
    setError("");
    try {
      const session = await conversations.create(title.trim(), agents);
      dialog.current?.close();
      onCreated(session);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex min-w-0 items-center gap-1">
      <select
        aria-label="切换会话"
        value={current.id}
        disabled={!catalog}
        className="h-7 w-24 truncate rounded-sm border border-border bg-background px-1 text-[11px] sm:w-40"
        onChange={(event) => {
          const next = catalog?.sessions.find((session) => session.id === event.target.value);
          if (next) onSelect(next);
        }}
      >
        {(catalog?.sessions ?? [current]).map((session) => (
          <option value={session.id} key={session.id}>{session.title}</option>
        ))}
      </select>
      <Button type="button" variant="outline" size="icon-sm" aria-label="新建会话" title="新建会话"
        disabled={!catalog?.presets.length}
        onClick={() => {
          setTitle("");
          setAgents([]);
          setError("");
          dialog.current?.showModal();
        }}>
        <Plus className="size-3.5" />
      </Button>
      <dialog ref={dialog} aria-labelledby="create-conversation-title"
        onCancel={(event) => { if (pending) event.preventDefault(); }}
        className="fixed inset-0 m-auto max-h-[85dvh] w-[min(92vw,30rem)] overflow-auto border border-border bg-card p-5 text-foreground backdrop:bg-black/65">
        <form className="space-y-4" onSubmit={(event) => void create(event)}>
          <h2 id="create-conversation-title" className="text-sm font-semibold">新建会话</h2>
          <label className="block space-y-1 text-xs">
            <span>会话名称</span>
            <Input required maxLength={80} value={title} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <fieldset className="space-y-1.5">
            <legend className="mb-1.5 text-xs">Agent 预设（至少一名）</legend>
            {catalog?.presets.map((preset) => (
              <label key={preset.id}
                className="flex cursor-pointer items-start gap-2 border border-border px-2.5 py-2 text-xs">
                <input type="checkbox" className="mt-0.5 accent-primary" checked={agents.includes(preset.id)}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setAgents((selected) => checked ? [...selected, preset.id] : selected.filter((id) => id !== preset.id));
                  }} />
                <span className="min-w-0 wrap-anywhere">
                  <span className="font-semibold">{preset.id}</span>
                  <span className="ml-2 text-muted-foreground">{preset.profile} / {preset.model}</span>
                  <span className="mt-0.5 block text-[11px] text-muted-foreground">
                    {preset.network ? "配置允许联网" : "离线"} · {preset.tools.length ? preset.tools.join("、") : "无工具"}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
          {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={pending}
              onClick={() => dialog.current?.close()}>取消</Button>
            <Button type="submit" size="sm" disabled={pending || !title.trim() || !agents.length}>
              {pending ? "创建中…" : "创建会话"}
            </Button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
