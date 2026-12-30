import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type Ref,
} from "react";
import { useBeforeUnload, useBlocker } from "react-router-dom";

export type DraftLeaveGuard = Ref<() => boolean>;

// Keep the blocker registered while the editor is open. Registering it on the
// first keystroke leaves a gap before React Router installs its history handler.
export function DraftExitGuard({
  message,
  leaveGuard,
}: {
  message: string | null;
  leaveGuard: DraftLeaveGuard;
}) {
  const warning = useRef(message);
  useLayoutEffect(() => {
    warning.current = message;
  }, [message]);
  useImperativeHandle(
    leaveGuard,
    () => () => !warning.current || window.confirm(warning.current),
    [],
  );
  useBeforeUnload(
    useCallback((event: BeforeUnloadEvent) => {
      if (!warning.current) return;
      event.preventDefault();
      event.returnValue = "";
    }, []),
  );
  const blocker = useBlocker(({ historyAction }) => historyAction === "POP" && !!warning.current);
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    if (!message || window.confirm(message)) blocker.proceed();
    else blocker.reset();
  }, [blocker, message]);
  return null;
}
