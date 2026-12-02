/**
 * Back-forward cache policy for the realtime planner page.
 *
 * A finished generation must start fresh when restored (its confirmation is
 * stale client state), but an unfinished planner keeps its typed draft and
 * in-flight generation intact.
 */
export function shouldReloadRestoredPlanner(input: {
  persisted: boolean;
  finished: boolean;
}): boolean {
  return input.persisted && input.finished;
}
