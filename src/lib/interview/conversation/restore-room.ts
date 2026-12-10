/**
 * Whether a room restored from the back/forward cache should rebuild its
 * adapter.
 *
 * A restore reuses the component's state, so an adapter whose teardown already
 * ran is unusable and has to be replaced. Two restores must not rebuild:
 *
 * - a finished room: the adapter was closed by the completion path, and a new
 *   one would only hit the completed-session gate and turn a normal ended view
 *   into a connection failure;
 * - a realtime room the candidate never joined: rebuilding would open the start
 *   gate and begin the interview (and activate the session) without a Join
 *   action.
 */
export function shouldRebuildOnRestore(input: {
  persisted: boolean;
  status: string;
  isPresetRealtime: boolean;
  joinRequested: boolean;
}): boolean {
  if (!input.persisted) return false;
  if (input.status === "done") return false;
  if (input.isPresetRealtime && !input.joinRequested) return false;
  return true;
}
