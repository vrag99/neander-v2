// The device's execution environment: Pi's NodeExecutionEnv with two fences (decision 0003 item 6, SYSTEM §1).
//  1. Shell commands run under macOS Seatbelt (`sandbox-exec`). The profile denies outbound network except loopback,
//     writes outside the workspace and temp, and reads of ~/.ssh and the daemon's home (law 8: the journal and keys
//     are unwritable and unreadable from the sandbox).
//  2. File tools run in the daemon process, not in the sandbox, so every path they touch is resolved and must stay
//     inside the workspace (symlinks included).
// Network: "(allow network* (local ip …))" together with the unix-socket rule let internet traffic through on macOS 27
// (found in M0's smoke run), so loopback is allowed by remote address, bind and inbound only. Binding to 0.0.0.0 is
// denied, which some dev servers do by default (an M1 item).
// The profile is allow-default with denies: enough for M0. A deny-default profile is the target (open question in
// SYSTEM §11: "Seatbelt network-deny is shippable for a Next.js starter").
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  err,
  ExecutionError,
  FileError,
  type BinaryReader,
  type DirReader,
  type FileChange,
  type FileInfo,
  type FileWatcher,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLineReader,
  type WatchTarget,
} from "@earendil-works/pi-durable/env";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export const SEATBELT_PROFILE = `(version 1)
(allow default)
(deny network*)
(allow network* (remote ip "localhost:*"))
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
(allow network* (remote unix-socket))
(deny file-write*)
(allow file-write*
  (subpath (param "WORKSPACE"))
  (subpath (param "TMP"))
  (subpath "/private/tmp")
  (subpath "/private/var/folders")
  (literal "/dev/null")
  (literal "/dev/tty")
  (literal "/dev/dtracehelper")
  (regex #"^/dev/fd/"))
(deny file-read* file-write*
  (subpath (param "SSH"))
  (subpath (param "NEANDER_STATE"))
  (subpath (param "NEANDER_CHATS")))
`;

/** Real path of `path`, or of its nearest existing ancestor joined with the rest (for files not created yet). */
function realish(path: string): string {
  let existing = path;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    rest.unshift(existing.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    existing = parent;
  }
  return resolve(realpathSync(existing), ...rest);
}

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

export type SandboxOptions = { workspace: string; neanderHome: string; home?: string };

export class SeatbeltExecutionEnv extends NodeExecutionEnv {
  readonly workspace: string;
  private readonly params: Record<string, string>;

  constructor(options: SandboxOptions) {
    const workspace = realpathSync(options.workspace);
    super({ cwd: workspace });
    this.workspace = workspace;
    const home = options.home ?? homedir();
    this.params = {
      WORKSPACE: workspace,
      TMP: realish(tmpdir()),
      SSH: realish(resolve(home, ".ssh")),
      NEANDER_STATE: realish(resolve(options.neanderHome, "state")),
      NEANDER_CHATS: realish(resolve(options.neanderHome, "chats")),
    };
  }

  /** argv that runs `command` under Seatbelt. Parameters go in as -D values, never spliced into the profile. */
  sandboxArgv(command: string | readonly string[]): string[] {
    const defs = Object.entries(this.params).flatMap(([key, value]) => ["-D", `${key}=${value}`]);
    const inner = typeof command === "string" ? ["/bin/bash", "-c", command] : [...command];
    return [SANDBOX_EXEC, "-p", SEATBELT_PROFILE, ...defs, ...inner];
  }

  override exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
    if (typeof command !== "string" && command.length === 0) {
      return Promise.resolve(err(new ExecutionError("spawn_error", "Empty argv: no program to run")));
    }
    if (options?.cwd !== undefined && !this.allowed(options.cwd)) {
      return Promise.resolve(err(new ExecutionError("spawn_error", `cwd outside the workspace: ${options.cwd}`)));
    }
    return super.exec(this.sandboxArgv(command), options, context);
  }

  private allowed(path: string): boolean {
    try {
      return inside(this.workspace, realish(resolve(this.workspace, path)));
    } catch {
      return false;
    }
  }

  private guard<T>(path: string, run: () => Promise<Result<T, FileError>>): Promise<Result<T, FileError>> {
    if (this.allowed(path)) return run();
    return Promise.resolve(err(new FileError("permission_denied", `Outside the workspace: ${path}`, path)));
  }

  override readTextFile(path: string, context: Context) {
    return this.guard(path, () => super.readTextFile(path, context));
  }
  override readTextLines(path: string, options: { maxLines?: number } | undefined, context: Context) {
    return this.guard(path, () => super.readTextLines(path, options, context));
  }
  override openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
    return this.guard(path, () => super.openTextLineReader(path, context));
  }
  override readBinaryFile(path: string, context: Context) {
    return this.guard(path, () => super.readBinaryFile(path, context));
  }
  override openBinaryReader(path: string, options: { noFollow?: boolean } | undefined, context: Context): Promise<Result<BinaryReader, FileError>> {
    return this.guard(path, () => super.openBinaryReader(path, options, context));
  }
  override writeFile(path: string, content: string | Uint8Array, context: Context) {
    return this.guard(path, () => super.writeFile(path, content, context));
  }
  override appendFile(path: string, content: string | Uint8Array, context: Context) {
    return this.guard(path, () => super.appendFile(path, content, context));
  }
  override truncateFile(path: string, size: number, context: Context) {
    return this.guard(path, () => super.truncateFile(path, size, context));
  }
  override flushFile(path: string, context: Context) {
    return this.guard(path, () => super.flushFile(path, context));
  }
  override renameFile(sourcePath: string, destinationPath: string, context: Context) {
    return this.guard(sourcePath, () => this.guard(destinationPath, () => super.renameFile(sourcePath, destinationPath, context)));
  }
  override fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    return this.guard(path, () => super.fileInfo(path, context));
  }
  override listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    return this.guard(path, () => super.listDir(path, context));
  }
  override openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    return this.guard(path, () => super.openDirReader(path, context));
  }
  override canonicalPath(path: string, context: Context) {
    return this.guard(path, () => super.canonicalPath(path, context));
  }
  override exists(path: string, context: Context) {
    return this.guard(path, () => super.exists(path, context));
  }
  override createDir(path: string, options: { recursive?: boolean } | undefined, context: Context) {
    return this.guard(path, () => super.createDir(path, options, context));
  }
  override remove(path: string, options: { recursive?: boolean; force?: boolean } | undefined, context: Context) {
    return this.guard(path, () => super.remove(path, options, context));
  }
  override watch(targets: readonly WatchTarget[], onChange: (change: FileChange) => void, context: Context): Promise<Result<FileWatcher, FileError>> {
    const outside = targets.find((target) => !this.allowed((target as { path: string }).path));
    if (outside) return Promise.resolve(err(new FileError("permission_denied", "Outside the workspace", (outside as { path: string }).path)));
    return super.watch(targets, onChange, context);
  }
}
