import { useState } from "react";
import { toast } from "sonner";
import { api, errMsg } from "../lib/api";
import type { Candidate } from "../types";
import { Button } from "./ui/button";

type Props = {
  candidateId: string;
  onAuthFail: () => void;
  onCandidate: (candidate: Candidate) => void;
  testId: string;
  title?: string;
};

export function CandidateExecutionButton({
  candidateId,
  onAuthFail,
  onCandidate,
  testId,
  title,
}: Props) {
  const [loading, setLoading] = useState(false);
  const loadCandidate = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (loading) return;
    setLoading(true);
    try {
      const { data } = await api.get<Candidate>(`/candidates/${encodeURIComponent(candidateId)}`);
      onCandidate(data);
    } catch (error) {
      const message = errMsg(error);
      if (/401|unauthorized/i.test(message)) onAuthFail();
      toast.error(message || "Could not open this route for execution review.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <Button
      type="button"
      size="sm"
      data-testid={testId}
      title={title}
      disabled={loading}
      onClick={(event) => void loadCandidate(event)}
      className="h-7 rounded-none bg-[#00E599] px-2 text-[10px] text-zinc-950 hover:bg-[#00ffaa]"
    >
      {loading ? "Loading…" : "Execute"}
    </Button>
  );
}
