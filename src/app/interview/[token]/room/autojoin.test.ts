import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Regression guard for the one-click join (BLOCKING review finding). The
 * waiting room's "Join now" navigates to the room page with ?autojoin=1 and the
 * room page MUST read that flag from searchParams and forward it to the shared
 * InterviewRoom, where it releases the realtime start gate. If the page ignores
 * searchParams the flag is silently dropped and join degrades to two clicks.
 * Next does not
 * expose the page's searchParams to a plain unit import, so the wiring is
 * asserted at the source boundary on both ends of the contract.
 */
const ROOM_PAGE = "src/app/interview/[token]/room/page.tsx";
const WAITING_ROOM = "src/components/interview/WaitingRoom.tsx";

describe("one-click join (?autojoin=1)", () => {
  it("waiting room navigates to the room page with the autojoin flag", () => {
    const source = readFileSync(WAITING_ROOM, "utf8");
    expect(source).toMatch(/autojoin=1/);
    expect(source).toMatch(/\/interview\/\$\{token\}\/room\?autojoin=1/);
  });

  it("room page forwards autojoin and the room gates its realtime start on it", () => {
    const source = readFileSync(ROOM_PAGE, "utf8");
    // Request-time URL data: awaited, not read from the client.
    expect(source).toContain("await props.searchParams");
    expect(source).toMatch(/autojoin\s*===\s*"1"/);
    // The flag reaches the shared room component as the autoJoin prop.
    expect(source).toMatch(/<InterviewRoom[^>]*autoJoin=/s);

    const room = readFileSync(
      "src/components/interview/InterviewRoom.tsx",
      "utf8",
    );
    // The shared view receives the flag; there is no runtime component branch.
    expect(room).toMatch(/<InterviewRoomView[^>]*autoJoin={autoJoin}/s);
    expect(room).not.toMatch(/RealtimeInterview/);
    // autoJoin initializes the join decision that releases the start gate...
    expect(room).toMatch(
      /useState\(\s*!isPresetRealtime \|\| autoJoin,?\s*\)/s,
    );
    expect(room).toMatch(/if \(joinRequested\) gate\.release\(\);/);
    // A restored page (back/forward cache) rebuilds the adapter instead of
    // reusing one the cleanup already disposed, but never opens an unjoined
    // realtime room or replaces a finished room's adapter.
    expect(room).toMatch(/addEventListener\("pageshow", onPageShow\)/);
    expect(room).toMatch(/shouldRebuildOnRestore\(/);
    // Both runtimes can recover from a dead room.
    expect(room).toMatch(/Rejoin interview/);
    // ...and every adapter start waits on that gate, so the flag decides when
    // the realtime connection begins instead of being dropped at the page.
    expect(room).toMatch(
      /await gate\.wait\(\);\s*await adapter\.start\(input\);/s,
    );

    // Reading searchParams opts the page into dynamic rendering; it must stay
    // a request-time (non-instant) page.
    expect(source).toMatch(/export const instant = false;/);
  });
});
