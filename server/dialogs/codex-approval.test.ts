import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseInteractivePrompt } from "../prompt.ts";

test("keeps the exact command prefix in a wrapped Codex approval option", () => {
  // Codex 0.171.0 in a 55-column PTY: prose, path and key hint wrap independently.
  const screen = readFileSync(new URL("../fixtures/codex-wrapped-approval-0.171.0.txt", import.meta.url), "utf8");
  const approval = parseInteractivePrompt("codex", screen);
  expect(approval?.options.map(({ label }) => label)).toEqual([
    "Yes, proceed (y)",
    "Yes, and don't ask again for commands that start with `touch /var/tmp/fix-chat-agents-codex/outside-approvals/records/single-file-scope.txt` (p)",
    "No, and tell Codex what to do differently (esc)",
  ]);
});
