import { useState } from "react";
import { api } from "../lib/api.ts";
import { Button, Field } from "../ui.tsx";

export function Login({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post("/api/auth/login", { password });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid min-h-full place-items-center p-4">
      <div className="grid w-full max-w-[760px] overflow-hidden rounded-xl border border-line bg-panel md:grid-cols-[1.1fr_1fr]">
        <div className="on-sign flex flex-col justify-between gap-10 bg-sign p-8 text-white">
          <div>
            <p className="text-[13px] text-white/70">景区与文旅项目</p>
            <div className="mt-1 flex items-baseline gap-2.5">
              <h1 className="m-0 text-[32px] leading-tight font-bold tracking-wide">舆情监测</h1>
              <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[12px] text-white/85">v{__APP_VERSION__}</span>
            </div>
          </div>
          <p className="max-w-[22em] text-[14px] leading-relaxed text-white/85">按项目定时采集新闻、微博、短视频里的相关内容，AI 逐条研判好评、中评、差评，差评和高风险内容第一时间看到。</p>
        </div>
        <form onSubmit={submit} className="flex flex-col justify-center gap-5 p-8">
          <h2 className="text-lg font-semibold">登录后台</h2>
          <Field label="管理密码" error={error}>
            <input type="password" className="field" autoFocus autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <Button type="submit" variant="primary" busy={busy} disabled={!password}>
            登录
          </Button>
          <p className="text-[13px] text-ink-3">密码在服务器的 .env 里由 ADMIN_PASSWORD 设置。</p>
        </form>
      </div>
    </div>
  );
}
