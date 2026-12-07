import { useState } from "react";
import { toast } from "sonner";
import { OctagonX } from "lucide-react";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { api, errMsg } from "../lib/api";

export const KillSwitch = ({ killed, onDone }: { killed: boolean; onDone: () => void }) => {
  const [open, setOpen] = useState(false);

  const kill = async () => {
    try {
      await api.post("/kill");
      toast.error("Kill switch engaged. Execution stopped.");
      setOpen(false);
      onDone();
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  return (
    <>
      <Button
        data-testid="kill-switch-button"
        onClick={() => setOpen(true)}
        className="rounded-none bg-red-600 hover:bg-red-500 text-white font-display text-xs tracking-widest h-10 px-5 transition-colors"
      >
        <OctagonX className="h-4 w-4 mr-2" />
        {killed ? "KILLED" : "KILL"}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="rounded-none border-red-600/60 bg-zinc-950" data-testid="kill-switch-dialog">
          <DialogHeader>
            <DialogTitle className="font-display">Engage kill switch?</DialogTitle>
            <DialogDescription>
              Stops all execution immediately and forces observe mode. Scanning continues. Releasing it does not re-arm live.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" data-testid="kill-switch-cancel" onClick={() => setOpen(false)}>Cancel</Button>
            <Button data-testid="kill-switch-confirm" onClick={kill} className="rounded-none bg-red-600 hover:bg-red-500 text-white">
              Kill now
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
};
