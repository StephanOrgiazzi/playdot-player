import { useCallback, useEffect, useRef, useState } from "react";
import { AudioBridgeController, readAudioBridgeStatus } from "@integrations/mpv/audioBridge";
import { playerCommand, runPlayerCommand } from "./playerCommand";

export function useAudioBridge(hasMedia: boolean) {
  const [controller] = useState(() => new AudioBridgeController());
  const [enabled, setEnabled] = useState(false);
  const [isSwitching, setIsSwitching] = useState(false);
  const [error, setError] = useState("");
  const toggling = useRef(false);
  const polling = useRef(false);

  const toggle = useCallback((): void => {
    if (toggling.current || (!hasMedia && !controller.enabled)) return;
    toggling.current = true;
    setIsSwitching(true);
    runPlayerCommand(
      playerCommand("Failed to toggle Dolby Surround", async () => {
        try {
          if (controller.enabled) await controller.disable();
          else await controller.enable();
          setError("");
        } finally {
          setEnabled(controller.enabled);
          toggling.current = false;
          setIsSwitching(false);
        }
      }),
      setError,
    );
  }, [controller, hasMedia]);

  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => {
      if (toggling.current || polling.current) return;
      polling.current = true;
      runPlayerCommand(
        playerCommand("The projector audio mirror stopped", async () => {
          try {
            const status = await readAudioBridgeStatus();
            if (!status.enabled) {
              await controller.disable();
              setEnabled(controller.enabled);
              setError(status.error ?? "The projector audio mirror stopped.");
            }
          } finally {
            polling.current = false;
          }
        }),
        setError,
      );
    }, 2000);
    return () => window.clearInterval(timer);
  }, [controller, enabled]);

  useEffect(
    () => () => {
      runPlayerCommand(
        playerCommand("Failed to stop the projector audio mirror", () => controller.disable()),
        () => undefined,
      );
    },
    [controller],
  );

  return { enabled, isSwitching, error, toggle };
}
