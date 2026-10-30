import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Button } from "../ui/Button";

interface InnoUpdateStatus {
  status: string;
  version?: string | null;
  stagedPath?: string | null;
  message?: string | null;
}

interface InnoUpdateNotificationProps {
  onError: (message: string) => void;
}

export function InnoUpdateNotification({ onError }: InnoUpdateNotificationProps) {
  const [status, setStatus] = useState<InnoUpdateStatus | null>(null);
  const [postponed, setPostponed] = useState(false);
  const [handoffRequested, setHandoffRequested] = useState(false);
  const handoffRef = useRef(false);

  const requestHandoff = useCallback(async () => {
    if (handoffRef.current) return;
    handoffRef.current = true;
    setHandoffRequested(true);
    try {
      await invoke("request_inno_update_installation");
    } catch (error: unknown) {
      handoffRef.current = false;
      setHandoffRequested(false);
      onError(typeof error === "string" ? error : "The update is ready, but installation handoff is not available yet.");
    }
  }, [onError]);

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const current = await invoke<InnoUpdateStatus>("get_inno_update_status");
        if (active) setStatus(current);
      } catch (error) {
        console.warn("Unable to read Inno update status.", error);
      }
    };
    void refresh();
    let unlisten: (() => void) | undefined;
    void listen<InnoUpdateStatus>("inno-update-status", (event) => {
      if (active) setStatus(event.payload);
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    }).catch((error) => console.warn("Unable to listen for Inno update status.", error));
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const ready = status?.status === "staged" && Boolean(status.version) && Boolean(status.stagedPath);
  const visible = ready && !postponed;

  if (!visible) return null;

  return (
    <aside className="inno-update-notification" role="status" aria-live="polite">
      <div className="inno-update-notification-copy">
        <strong>A new Fable Launcher update is ready!</strong>
        <span>Version {status.version} has been downloaded and verified.</span>
        <span className="inno-update-countdown">
          {handoffRequested ? "Starting update..." : "Review the update and choose Update when ready."}
        </span>
      </div>
      <div className="inno-update-notification-actions">
        <Button type="button" onClick={() => void requestHandoff()} disabled={handoffRequested}>Update</Button>
        <Button
          type="button"
          variant="secondary"
          disabled={handoffRequested}
          onClick={() => {
            setPostponed(true);
            setHandoffRequested(false);
            handoffRef.current = false;
          }}
        >
          Later
        </Button>
      </div>
    </aside>
  );
}
