import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { codexResumeArgv } from "../approvals/codex.ts";
import { claudeResumeArgv } from "../claude-store.ts";
import type { Terminal } from "./hc-api.generated.ts";
import { agentResume, type FrontedTerminal, type ResumeProcesses, resumeReport, ResumeReports } from "./resume-report.ts";

const SESSION = "5f3c1a2e-8b44-4d0e-9a51-2c8e6f0b1d77";
const THREAD = "019a7c2e-1b2c-7d3e-8f40-5a6b7c8d9e0f";
const TOKEN = "c2f56357bb1e8066364893769045aa00";

/** the body and mac of a sequence, as a terminal checks it: SHA-256 of the body, ":" and the token */
function parsed(sequence: string): { pairs: Record<string, string>; signed: boolean } {
  const match = /^\x1b\]7577;(.*):mac=([0-9a-f]{64})\x1b\\$/.exec(sequence);
  if (!match) throw new Error(`not an OSC 7577 report: ${JSON.stringify(sequence)}`);
  const [, body, mac] = match;
  const pairs = Object.fromEntries(body!.split(":").map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
  return { pairs, signed: createHash("sha256").update(`${body}:${TOKEN}`).digest("hex") === mac };
}
const decoded = (list: string) => list.split(",").map((item) => Buffer.from(item, "base64").toString("utf8"));

describe("resumeReport", () => {
  it("reports the command and folder in base64, signed with the token, which it never sends", () => {
    const sequence = resumeReport({ pid: 4242, time: 1796217040, argv: ["claude", "--model", "opus", "--resume", SESSION], cwd: "/home/me/수정 project" }, TOKEN)!;
    const { pairs, signed } = parsed(sequence);
    expect(signed).toBe(true);
    expect(sequence).not.toContain(TOKEN);
    expect({ pid: pairs["pid"], time: pairs["time"], argv: decoded(pairs["argv"]!), cwd: decoded(pairs["cwd"]!) })
      .toEqual({ pid: "4242", time: "1796217040", argv: ["claude", "--model", "opus", "--resume", SESSION], cwd: ["/home/me/수정 project"] });
  });

  it("takes a report back with clear", () => {
    const { pairs, signed } = parsed(resumeReport({ pid: 4242, time: 1796217040, clear: true }, TOKEN)!);
    expect({ pairs, signed }).toEqual({ pairs: { pid: "4242", time: "1796217040", clear: "1" }, signed: true });
  });

  it("reports nothing a terminal would refuse", () => {
    const report = (argv: string[], cwd = "/w") => resumeReport({ pid: 1, time: 1, argv, cwd }, TOKEN);
    expect(report(["./claude"])).toBeNull();
    expect(report(["-x"])).toBeNull();
    expect(report(["claude", "line\nbreak"])).toBeNull();
    expect(report(["claude"], "relative")).toBeNull();
    expect(report(["claude", "x".repeat(2000)])).toBeNull();
    expect(resumeReport({ pid: 1, time: 1, argv: ["claude"], cwd: "/w" }, "short")).toBeNull();
  });
});

describe("claudeResumeArgv", () => {
  it("keeps how Ovis started it and opens the session it shows now instead of the one it started with", () => {
    expect(claudeResumeArgv(["claude", "--settings", "/state/hooks.json", "--model", "opus", "--permission-mode", "plan", "--session-id", "0b0b0b0b-0000-4000-8000-000000000000", "--", "first prompt"], SESSION))
      .toEqual(["claude", "--settings", "/state/hooks.json", "--model", "opus", "--permission-mode", "plan", "--resume", SESSION]);
    expect(claudeResumeArgv(["/home/me/.local/bin/claude", "-r", "old", "--fork-session", "--continue", "--mcp-config", "/a.json", "/b.json", "--verbose"], SESSION))
      .toEqual(["/home/me/.local/bin/claude", "--mcp-config", "/a.json", "/b.json", "--verbose", "--resume", SESSION]);
    expect(claudeResumeArgv(["/usr/bin/node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js", "--resume=old"], SESSION))
      .toEqual(["/usr/bin/node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js", "--resume", SESSION]);
  });

  it("starts a program whose path changes with its version, or its title, by name", () => {
    expect(claudeResumeArgv(["/home/me/.local/share/claude/versions/2.1.330"], SESSION)).toEqual(["claude", "--resume", SESSION]);
    expect(claudeResumeArgv(["Claude"], SESSION)).toEqual(["claude", "--resume", SESSION]);
  });

  it("brings back no subcommand, print run, background job or unsaved session", () => {
    for (const argv of [["claude", "attach", "0123abcd"], ["claude", "-p", "hi"], ["claude", "--bg"], ["claude", "--no-session-persistence"], ["claude", "mcp", "list"], ["claude", "-w"], ["claude", "-cd"]]) {
      expect(claudeResumeArgv(argv, SESSION), argv.join(" ")).toBeNull();
    }
    expect(claudeResumeArgv(["claude"], "not-a-session")).toBeNull();
  });
});

describe("codexResumeArgv", () => {
  it("resumes the thread on the plain TUI with the launch's flags, without the server that ended with the terminal", () => {
    expect(codexResumeArgv(["codex", "--remote", "unix:///tmp/ovis-codex-x/app.sock", "-m", "gpt-6", "-c", "model_reasoning_effort=high", "--", "first prompt"], THREAD))
      .toEqual(["codex", "resume", "-m", "gpt-6", "-c", "model_reasoning_effort=high", THREAD]);
    expect(codexResumeArgv(["/usr/bin/node", "/usr/lib/node_modules/@openai/codex/bin/codex.js", "resume", "--last", "--model=gpt-6"], THREAD))
      .toEqual(["codex", "resume", "--model", "gpt-6", THREAD]);
    expect(codexResumeArgv(["codex", "resume", "0b0b0b0b-0000-4000-8000-000000000000", "-s", "read-only"], THREAD.toUpperCase()))
      .toEqual(["codex", "resume", "-s", "read-only", THREAD]);
  });

  it("brings back no other subcommand, flag it does not know or prompt it was started with", () => {
    for (const argv of [["codex", "exec", "hi"], ["codex", "--yolo"], ["codex", "hello"], ["codex", "-m"], ["echo", "codex"]]) {
      expect(codexResumeArgv(argv, THREAD), argv.join(" ")).toBeNull();
    }
    expect(codexResumeArgv(["codex"], "last")).toBeNull();
  });
});

function terminal(address: string, pid: number, front: { pid: number; argv: string[] }, more: Partial<Terminal> = {}): Terminal {
  return { address, argv: ["/bin/bash"], cols: 80, rows: 24, created_ms: 0, cwd: "/w", labels: {}, screen: "exact", state: "live", keep: true, pid, foreground: { ...front, cwd: "/w/project", name: front.argv[0]! }, ...more };
}

describe("agentResume", () => {
  const claudeFront = terminal("t1", 10, { pid: 11, argv: ["claude", "--model", "opus"] }) as FrontedTerminal;
  const codexFront = terminal("t2", 20, { pid: 21, argv: ["codex", "-m", "gpt-6"] }) as FrontedTerminal;
  const read = { claude: async () => SESSION, codex: async () => THREAD };

  it("opens the conversation each agent shows now", async () => {
    expect(await agentResume(claudeFront, read)).toEqual({ key: `claude:${SESSION}`, argv: ["claude", "--model", "opus", "--resume", SESSION] });
    expect(await agentResume(codexFront, read)).toEqual({ key: `codex:${THREAD}`, argv: ["codex", "resume", "-m", "gpt-6", THREAD] });
  });

  it("reports nothing for a conversation it cannot tell, or another program", async () => {
    expect(await agentResume(claudeFront, { ...read, claude: async () => null })).toBeNull();
    expect(await agentResume(terminal("t3", 30, { pid: 31, argv: ["omo"] }) as FrontedTerminal, read)).toBeNull();
  });
});

describe("ResumeReports", () => {
  function setup(version: string, listed: Terminal[]) {
    let terminals = listed;
    const writes: { tty: string; pid: string; argv?: string[]; clear?: string }[] = [];
    const ttys = new Map<number, string>([[10, "/dev/pts/1"], [11, "/dev/pts/1"], [12, "/dev/pts/1"], [20, "/dev/pts/2"], [21, "/dev/pts/2"], [30, "/dev/pts/3"], [31, "/dev/pts/9"]]);
    const processes: ResumeProcesses = {
      token: async () => TOKEN,
      tty: async (pid) => ttys.get(pid) ?? null,
      write: (tty, text) => {
        const { pairs, signed } = parsed(text);
        expect(signed).toBe(true);
        writes.push({ tty, pid: pairs["pid"]!, ...(pairs["argv"] ? { argv: decoded(pairs["argv"]) } : {}), ...(pairs["clear"] ? { clear: pairs["clear"] } : {}) });
        return true;
      },
    };
    let sessions: Record<string, string> = {};
    const reports = new ResumeReports({
      hc: { hello: async () => ({ version, core: { id: "c", name: "pc" }, methods: [], features: [] }), call: (async () => ({ terminals })) as never },
      resumeOf: async (found) => sessions[found.address] ? { key: sessions[found.address]!, argv: ["claude", "--resume", sessions[found.address]!] } : null,
      processes,
      now: () => 1796217040_000,
    });
    return { reports, writes, show: (next: Record<string, string>) => { sessions = next; }, list: (next: Terminal[]) => { terminals = next; } };
  }
  const t1 = terminal("t1", 10, { pid: 11, argv: ["claude"] });
  const t2 = terminal("t2", 20, { pid: 21, argv: ["claude"] });

  it("reports into the agent's own terminal once, and again when its conversation or process changes", async () => {
    const { reports, writes, show, list } = setup("0.1.23", [t1]);
    show({ t1: "a" });
    await reports.sweep();
    await reports.sweep();
    expect(writes).toEqual([{ tty: "/dev/pts/1", pid: "11", argv: ["claude", "--resume", "a"] }]);
    show({ t1: "b" });
    await reports.sweep();
    // hc brought it back: the new process is reported again, as hc uses a report once
    list([terminal("t1", 10, { pid: 12, argv: ["claude"] })]);
    await reports.sweep();
    expect(writes.slice(1)).toEqual([{ tty: "/dev/pts/1", pid: "11", argv: ["claude", "--resume", "b"] }, { tty: "/dev/pts/1", pid: "12", argv: ["claude", "--resume", "b"] }]);
  });

  it("reports nothing to a core older than 0.1.23, a terminal not kept, or a process on another terminal", async () => {
    for (const [version, listed] of [["0.1.22", [t1]], ["0.1.23", [{ ...t1, keep: false }]], ["0.1.23", [terminal("t3", 30, { pid: 31, argv: ["claude"] })]]] as const) {
      const { reports, writes, show } = setup(version, [...listed]);
      show({ t1: "a", t3: "a" });
      await reports.sweep();
      expect(writes, version).toEqual([]);
    }
  });

  it("never brings one conversation back in two terminals: a report already made is taken back", async () => {
    const { reports, writes, show, list } = setup("0.1.23", [t1]);
    show({ t1: "a", t2: "a" });
    await reports.sweep();
    list([t1, t2]);
    await reports.sweep();
    await reports.sweep();
    expect(writes).toEqual([{ tty: "/dev/pts/1", pid: "11", argv: ["claude", "--resume", "a"] }, { tty: "/dev/pts/1", pid: "11", clear: "1" }]);
  });
});
