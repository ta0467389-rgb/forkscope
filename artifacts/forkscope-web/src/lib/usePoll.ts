import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";

type LoadResult = "ok" | "error" | "skipped";

export function usePoll<T>(path: string, ms = 5000, onAuthFail?: () => void) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cb = useRef(onAuthFail);
  const inFlight = useRef(false);
  const authFailed = useRef(false);
  cb.current = onAuthFail;

  const load = useCallback(async (): Promise<LoadResult> => {
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return "skipped";
    if (inFlight.current) return "skipped";
    inFlight.current = true;
    try {
      const r = await api.get<T>(path);
      setData(r.data);
      setError(null);
      return "ok";
    } catch (e: any) {
      if (e?.response?.status === 401 && !authFailed.current) {
        authFailed.current = true;
        cb.current?.();
      }
      setError(e?.response?.data?.detail || e?.message || "Temporary connection error");
      return "error";
    } finally {
      inFlight.current = false;
    }
  }, [path]);

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    let failures = 0;

    const poll = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      const result = await load();
      if (stopped || document.visibilityState !== "visible") return;
      if (result === "error") failures = Math.min(failures + 1, 6);
      else if (result === "ok") failures = 0;
      const delay = result === "error" ? Math.min(ms * 2 ** failures, 60_000) : ms;
      timer = window.setTimeout(() => void poll(), delay);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        if (timer !== undefined) window.clearTimeout(timer);
        timer = undefined;
        return;
      }
      if (timer !== undefined) window.clearTimeout(timer);
      failures = 0;
      void poll();
    };

    void poll();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [load, ms]);

  return { data, error, reload: load };
}
