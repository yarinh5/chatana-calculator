import { useEffect, useImperativeHandle, type Ref } from "react";
import { useBeforeUnload, useBlocker } from "react-router-dom";

export type DraftLeaveGuard = Ref<() => boolean>;

function warnBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = "";
}

// Mount only for the active editor. The top bar handles links, workspace changes
// and sign-out. History traversal and leaving the document bypass its handlers.
export function DraftExitGuard({
  message,
  leaveGuard,
}: {
  message: string;
  leaveGuard: DraftLeaveGuard;
}) {
  useImperativeHandle(leaveGuard, () => () => window.confirm(message), [message]);
  useBeforeUnload(warnBeforeUnload);
  const blocker = useBlocker(({ historyAction }) => historyAction === "POP");
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    if (window.confirm(message)) blocker.proceed();
    else blocker.reset();
  }, [blocker, message]);
  return null;
}
