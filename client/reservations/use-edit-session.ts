import { useEffect, useMemo, useReducer } from "react";
import type { ScheduledJob } from "../../shared/rpc";
import { isDenied, type Denied } from "../common/access";
import { editSession, synced } from "./edit-session";
import { isChangeable } from "./reservation-actions";

export function useEditSession(answer: ScheduledJob[] | Denied | undefined) {
  const [stored, dispatch] = useReducer(editSession, null);
  const jobs = useMemo(
    () => (answer === undefined ? undefined : isDenied(answer) ? [] : answer.filter(isChangeable)),
    [answer],
  );
  const session = jobs ? synced(stored, jobs) : stored;
  useEffect(() => {
    if (session !== stored && jobs) dispatch({ type: "sync", jobs });
  }, [session, stored, jobs]);
  return [session, dispatch] as const;
}
