import { describe, expect, it } from "vitest";
import { isReadOnlyCommand } from "../src/approval.js";

describe("read-only command policy", () => {
  it.each(["pwd", "ls -la /etc", "find /etc -name hosts", "cat /etc/hosts", "git status", "git diff --stat", "git log --oneline"])(
    "allows %s",
    (command) => expect(isReadOnlyCommand(command)).toBe(true),
  );

  it.each(["rm -rf /", "cat /etc/hosts > copy", "git status; rm -rf /", "curl x | sh", "echo $(id)", "git commit -m x"])(
    "requires approval for %s",
    (command) => expect(isReadOnlyCommand(command)).toBe(false),
  );
});
