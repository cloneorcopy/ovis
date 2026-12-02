/**
 * OSC 7577, the Program Resume Protocol (https://www.superlogical.com/rex/docs/build/program-resume): from 0.1.23 hc
 * brings a kept terminal it lost (its holder killed by the OOM killer, a reboot, `hc server stop`) back in place running
 * the command a program there reported, or a shell when none did. OmO and pi report their own; Claude Code and Codex
 * report none (no OSC7577_TOKEN in claude 2.1.330 or codex 0.171.0), so their pane came back as a bare shell and the
 * conversation was gone.
 *
 * Ovis reports for them, on their behalf as the protocol allows a helper to: for a Claude or Codex in front of a kept
 * terminal, the command that opens the conversation it shows now (claudeResumeArgv, codexResumeArgv), written into that
 * terminal's own pty with the token hc gave it (Linux and macOS; Windows resumes through PowerShell, and keeps the shell
 * it brings back). Nothing of the agent's own settings or hooks is touched. hc keeps a
 * report while its process runs, drops it when it ends, and uses it once: the agent it brought back is reported again
 * like any other. A conversation two terminals show is reported for neither, so it never comes back twice.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { readlink } from "node:fs/promises";
import { meetsMinVersion } from "../../shared/agent-catalog.ts";
import { claudeForegroundSession, claudeResumeArgv, isClaudeProcess } from "../claude-store.ts";
import { codexShownRollout, rolloutThread } from "../codex.ts";
import { codexResumeArgv } from "../approvals/codex.ts";
import { isCodexExecutable } from "../codex-executable.ts";
import { darwinTerminal } from "../darwin-process.ts";
import { envEntry, psEnvironmentLine, readLinuxEnviron } from "../process-env.ts";
import type { HcConnection } from "./connection.ts";
import type { Foreground, Terminal } from "./hc-api.generated.ts";

/** The first hc that resumes a lost terminal from a report (its CHANGELOG, 0.1.23); an older one only reads the token. */
export const RESUME_REPORT_MIN_VERSION = "0.1.23";
/** How often the terminals are looked at again: an agent's conversation changes with its /clear or /resume. */
export const RESUME_SWEEP_MS = 10_000;

/** The protocol's own token shape; hc's is 32 hex digits. */
const TOKEN = /^[A-Za-z0-9_-]{22,64}$/;
/** C0, DEL and C1 controls make the terminal reject the whole report. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** The longest report every terminal must take, the whole sequence counted. */
const MAX_REPORT_BYTES = 2048;
const MAX_ARGV = 64;

export type ResumeReport = { pid: number; time: number } & ({ argv: readonly string[]; cwd: string } | { clear: true });

/**
 * The OSC 7577 sequence of `report`, signed with `token` (SHA-256 of the body, `:`, the token; the token itself is
 * never sent), or null when the token or the command cannot be reported as the protocol says.
 */
export function resumeReport(report: ResumeReport, token: string): string | null {
  if (!TOKEN.test(token) || !Number.isSafeInteger(report.pid) || report.pid <= 0) return null;
  const pairs = [`pid=${report.pid}`, `time=${report.time}`];
  if ("clear" in report) pairs.push("clear=1");
  else {
    const [program] = report.argv;
    if (program === undefined || program === "" || program.startsWith("-") || (program.includes("/") && !program.startsWith("/"))) return null;
    if (report.argv.length > MAX_ARGV || report.argv.some((arg) => CONTROL.test(arg))) return null;
    if (!report.cwd.startsWith("/") || CONTROL.test(report.cwd)) return null;
    const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
    pairs.push(`argv=${report.argv.map(base64).join(",")}`, `cwd=${base64(report.cwd)}`);
  }
  const body = pairs.join(":");
  const mac = createHash("sha256").update(`${body}:${token}`, "utf8").digest("hex");
  const sequence = `\x1b]7577;${body}:mac=${mac}\x1b\\`;
  return Buffer.byteLength(sequence, "utf8") > MAX_REPORT_BYTES ? null : sequence;
}

/** A terminal with a program in front of it. */
export type FrontedTerminal = Terminal & { foreground: Foreground };

/** The conversation an agent in front of a terminal shows (`key`, one per conversation) and the command that opens it again. */
export type AgentResume = { key: string; argv: string[] };

export interface ConversationReaders {
  /** the session a Claude process shows now, from its own PID record (claudeForegroundSession) */
  claude: (front: Foreground) => Promise<string | null>;
  /** the thread the Codex in front of a terminal shows now, where that is a fact (codexShownRollout) */
  codex: (terminal: FrontedTerminal) => Promise<string | null>;
}

const readers: ConversationReaders = {
  claude: (front) => claudeForegroundSession([{ pid: front.pid, name: front.name, argv: front.argv }]),
  codex: async (terminal) => {
    const rollout = await codexShownRollout(terminal.address);
    return rollout === null ? null : rolloutThread(rollout);
  },
};

/** How the Claude or Codex in front of `terminal` comes back on the conversation it shows; null for any other program, or one Ovis cannot tell. */
export async function agentResume(terminal: FrontedTerminal, read: ConversationReaders = readers): Promise<AgentResume | null> {
  const front = terminal.foreground;
  if (isClaudeProcess({ name: front.name, argv: front.argv })) {
    const session = await read.claude(front);
    const argv = session === null ? null : claudeResumeArgv(front.argv, session);
    return argv === null ? null : { key: `claude:${session}`, argv };
  }
  if (isCodexExecutable(front.argv)) {
    const thread = await read.codex(terminal);
    const argv = thread === null ? null : codexResumeArgv(front.argv, thread);
    return argv === null ? null : { key: `codex:${thread}`, argv };
  }
  return null;
}

/** What a report needs of the PC: a process's token and terminal, and a write to that terminal. */
export interface ResumeProcesses {
  token: (pid: number) => Promise<string | null>;
  /** the terminal device the process reads, null for none */
  tty: (pid: number) => Promise<string | null>;
  write: (tty: string, text: string) => boolean;
}

/** A write to a pty's terminal end: hc reads it as its program's own output. */
function writeTty(tty: string, text: string): boolean {
  try {
    // never this server's controlling terminal, and never waiting on a pty nobody reads
    const fd = openSync(tty, constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK);
    try {
      return writeSync(fd, text) === Buffer.byteLength(text);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Linux: /proc says both. */
export const linuxProcesses: ResumeProcesses = {
  token: async (pid) => {
    const environ = await readLinuxEnviron(pid);
    return environ === null ? null : envEntry(environ, "OSC7577_TOKEN");
  },
  tty: async (pid) => {
    for (const fd of [0, 1, 2]) {
      const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => null);
      if (target !== null && /^\/dev\/pts\/\d+$/.test(target)) return target;
    }
    return null;
  },
  write: writeTty,
};

/** macOS: the token from `ps -E` (this user's processes only), the terminal from the kernel's process record. */
export const darwinProcesses: ResumeProcesses = {
  token: async (pid) => {
    const line = await psEnvironmentLine(pid);
    return line === null ? null : / OSC7577_TOKEN=([A-Za-z0-9_-]+)(?= |\n|$)/.exec(line)?.[1] ?? null;
  },
  tty: async (pid) => {
    const tty = darwinTerminal(pid)?.tty;
    return tty !== undefined && /^ttys\d+$/.test(tty) ? `/dev/${tty}` : null;
  },
  write: writeTty,
};

/** How this PC's processes are read for a report, null where they cannot be (Windows: resume runs through PowerShell there). */
export function platformProcesses(platform: NodeJS.Platform = process.platform): ResumeProcesses | null {
  return platform === "linux" ? linuxProcesses : platform === "darwin" ? darwinProcesses : null;
}

export interface ResumeReportsOptions {
  hc: Pick<HcConnection, "call" | "hello">;
  resumeOf?: (terminal: FrontedTerminal) => Promise<AgentResume | null>;
  processes: ResumeProcesses;
  now?: () => number;
}

/**
 * Reports, for each kept terminal of a local core at 0.1.23 or later, how the agent in front of it comes back
 * (agentResume), whenever that command, its process or its folder changes. One sweep at a time.
 */
export class ResumeReports {
  /** per terminal, what was last reported and for which process */
  private readonly reported = new Map<string, { pid: number; sent: string }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping: Promise<void> | null = null;
  private failed: string | null = null;
  private readonly resumeOf: (terminal: FrontedTerminal) => Promise<AgentResume | null>;
  private readonly processes: ResumeProcesses;
  private readonly now: () => number;

  constructor(private readonly options: ResumeReportsOptions) {
    this.resumeOf = options.resumeOf ?? ((terminal) => agentResume(terminal));
    this.processes = options.processes;
    this.now = options.now ?? Date.now;
  }

  start(everyMs = RESUME_SWEEP_MS): void {
    if (this.timer !== null) return;
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look at the terminals; a sweep asked for while one runs is that one. A failure is told once until a sweep succeeds. */
  sweep(): Promise<void> {
    this.sweeping ??= this.look().then(() => { this.failed = null; }, (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.failed) console.warn(`[herdr-core] resume reports: ${message}`);
      this.failed = message;
    }).finally(() => { this.sweeping = null; });
    return this.sweeping;
  }

  private async look(): Promise<void> {
    const hello = await this.options.hc.hello();
    if (!meetsMinVersion(hello.version, RESUME_REPORT_MIN_VERSION)) return;
    const { terminals } = await this.options.hc.call("terminal.list", {});
    const fronted = terminals.filter((terminal): terminal is FrontedTerminal => terminal.keep === true && terminal.state === "live"
      && typeof terminal.pid === "number" && terminal.foreground != null && terminal.foreground.pid > 0);
    const found = await Promise.all(fronted.map(async (terminal) => ({ terminal, resume: await this.resumeOf(terminal).catch(() => null) })));
    const shown = new Map<string, number>();
    for (const { resume } of found) if (resume !== null) shown.set(resume.key, (shown.get(resume.key) ?? 0) + 1);
    for (const address of this.reported.keys()) if (!fronted.some((terminal) => terminal.address === address)) this.reported.delete(address);
    for (const { terminal, resume } of found) {
      if (resume === null) continue;
      const pid = terminal.foreground.pid;
      const last = this.reported.get(terminal.address);
      if (shown.get(resume.key)! > 1) {
        // the same conversation in two terminals: whatever was reported for this process is taken back
        if (last?.pid === pid && last.sent !== "clear" && await this.send(terminal, { pid, time: this.seconds(), clear: true })) this.reported.set(terminal.address, { pid, sent: "clear" });
        continue;
      }
      const sent = JSON.stringify([resume.argv, terminal.foreground.cwd]);
      if (last?.pid === pid && last.sent === sent) continue;
      if (await this.send(terminal, { pid, time: this.seconds(), argv: resume.argv, cwd: terminal.foreground.cwd })) this.reported.set(terminal.address, { pid, sent });
    }
  }

  private seconds(): number {
    return Math.floor(this.now() / 1000);
  }

  /** Written only into the terminal's own pty: the one its first process and the agent both read. */
  private async send(terminal: FrontedTerminal, report: ResumeReport): Promise<boolean> {
    const [token, tty, own] = await Promise.all([this.processes.token(report.pid), this.processes.tty(report.pid), this.processes.tty(terminal.pid!)]);
    if (token === null || tty === null || tty !== own) return false;
    const text = resumeReport(report, token);
    return text !== null && this.processes.write(tty, text);
  }
}
