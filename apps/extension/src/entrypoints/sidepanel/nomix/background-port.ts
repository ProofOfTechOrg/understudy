import { useCallback, useEffect, useRef, useState } from "react";
import type { Browser } from "wxt/browser";
import type { PanelMsg, StateMsg, SwMsg } from "../../../messaging";

const RECONNECT_DELAY_MS = 500;

/**
 * The background worker's state, and a way to message it. Chrome stops the
 * worker when it is idle, so the port reconnects.
 *
 * `App.tsx` holds the same connection inline: moving it into a shared hook
 * changes the Understudy bundle, which a deploy compares with the published one.
 */
export function useBackgroundPort(): {
  state: StateMsg | null;
  send: (message: PanelMsg) => void;
} {
  const [state, setState] = useState<StateMsg | null>(null);
  const portRef = useRef<Browser.runtime.Port | null>(null);

  useEffect(() => {
    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    const connect = (): void => {
      if (disposed) return;
      const port = browser.runtime.connect({ name: "panel" });
      portRef.current = port;
      port.onMessage.addListener((raw) => {
        const message = raw as SwMsg;
        setState((previous) => {
          if (message.type === "state") return message;
          return previous === null
            ? previous
            : { ...previous, logs: [...previous.logs, message.entry] };
        });
      });
      port.onDisconnect.addListener(() => {
        if (portRef.current === port) portRef.current = null;
        if (!disposed) reconnectTimer = setTimeout(connect, RECONNECT_DELAY_MS);
      });
      port.postMessage({ type: "getState" } satisfies PanelMsg);
    };

    connect();
    return () => {
      disposed = true;
      clearTimeout(reconnectTimer);
      portRef.current?.disconnect();
      portRef.current = null;
    };
  }, []);

  const send = useCallback((message: PanelMsg): void => {
    try {
      portRef.current?.postMessage(message);
    } catch (cause) {
      console.warn("failed to send panel message", cause);
    }
  }, []);

  return { state, send };
}
