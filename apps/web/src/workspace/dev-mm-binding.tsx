import { useEffect, useMemo, useState } from "react";

import { Alert, Box, Button, Stack, TextField, Typography } from "@awp/platform-ui";

import { PilotBrowserClient, type PilotSession } from "../routes/pilot/pilot-client.ts";

export function readDevMmBindingFragment(fragment: string): string | null {
  const match = /^#token=([A-Za-z0-9_-]{43})$/u.exec(fragment);
  return match?.[1] ?? null;
}

export function DevMmBindingPage() {
  const client = useMemo(() => new PilotBrowserClient(), []);
  const [token, setToken] = useState(() => readDevMmBindingFragment(window.location.hash));
  const [session, setSession] = useState<PilotSession>();
  const [code, setCode] = useState("");
  const [loginUrl, setLoginUrl] = useState("");
  const [message, setMessage] = useState("");
  const [done, setDone] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    try {
      setSession(await client.session());
      setMessage("");
    } catch {
      setMessage("Не удалось проверить вход. Попробуйте ещё раз.");
    }
  };

  useEffect(() => {
    window.history.replaceState(null, "", window.location.pathname);
    let active = true;
    void client.session().then(
      (next) => { if (active) setSession(next); },
      () => { if (active) setMessage("Не удалось проверить вход. Попробуйте ещё раз."); },
    );
    return () => { active = false; };
  }, [client]);

  const login = async () => {
    try {
      setLoginUrl(await client.beginLogin("/access"));
      setMessage("");
    } catch {
      setMessage("Не удалось начать вход. Попробуйте ещё раз.");
    }
  };

  const submit = async () => {
    if (!token || !session || !/^[0-9]{8}$/u.test(code) || busy) return;
    setBusy(true);
    try {
      const response = await fetch("/api/v1/dev/mm-binding/consume", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken },
        body: JSON.stringify({ token, code }),
      });
      const result: unknown = response.ok ? await response.json() : null;
      if (!result || typeof result !== "object" || !("status" in result) || result.status !== "OK") {
        setMessage("Не удалось выполнить привязку. Проверьте код или запросите новую ссылку.");
        return;
      }
      setToken(null);
      setCode("");
      setDone(true);
      setMessage("");
    } catch {
      setMessage("Не удалось выполнить привязку. Проверьте доступность AWP.");
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    if (!session || busy || !window.confirm("Отвязать аккаунт Mattermost от текущего аккаунта AWP?")) return;
    setBusy(true);
    try {
      const response = await fetch("/api/v1/dev/mm-binding/revoke", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken },
        body: "{}",
      });
      const result: unknown = response.ok ? await response.json() : null;
      if (!result || typeof result !== "object" || !("status" in result) || result.status !== "OK") {
        setMessage("Не удалось отозвать привязку.");
        return;
      }
      setDone(false);
      setRevoked(true);
      setMessage("");
    } catch {
      setMessage("Не удалось отозвать привязку. Проверьте доступность AWP.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Box sx={{ maxWidth: 560, mx: "auto", p: 4 }}>
      <Stack spacing={2}>
        <Typography variant="h5">Привязка Mattermost к AWP</Typography>
        {done ? (
          <Alert severity="success">Аккаунт привязан. Привязка не выдаёт права в AWP.</Alert>
        ) : !token ? (
          <Alert severity="warning">Ссылка недействительна. Запросите новую в Mattermost.</Alert>
        ) : !session ? (
          <>
            <Typography>Войдите в нужный аккаунт AWP в отдельной вкладке, затем вернитесь сюда.</Typography>
            <Button onClick={() => void login()}>Подготовить вход</Button>
            {loginUrl && <a href={loginUrl} target="_blank" rel="noopener noreferrer">Открыть вход в AWP</a>}
            <Button onClick={() => void refresh()}>Я вошёл в AWP</Button>
          </>
        ) : (
          <>
            <Typography>Проверьте, что вошли в нужный аккаунт AWP. Введите код из личного сообщения бота.</Typography>
            <a href="/access" target="_blank" rel="noopener noreferrer">Проверить аккаунт AWP</a>
            <TextField label="Код" value={code} onChange={(event) => setCode(event.target.value)} slotProps={{ htmlInput: { maxLength: 8, inputMode: "numeric", autoComplete: "off" } }} />
            <Button disabled={busy || !/^[0-9]{8}$/u.test(code)} onClick={() => void submit()}>Привязать</Button>
          </>
        )}
        {message && <Alert severity="error">{message}</Alert>}
        {revoked && <Alert severity="success">Привязка отозвана.</Alert>}
        {session && <Button disabled={busy} onClick={() => void revoke()}>Отвязать Mattermost</Button>}
      </Stack>
    </Box>
  );
}
