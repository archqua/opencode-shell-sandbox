// opencode-shell-sandbox
//
// Controls how the agent's shell commands run: environment whitelisting, the
// shell executable, PATH prepending, and an optional bubblewrap sandbox.
//
// Everything is driven by plugin options (no external script, no
// `config.shell` change needed — the plugin sets `event.shell` itself).
//
// Options (all optional):
//   shell         Shell executable for commands. Default "/bin/bash".
//   envAllow      ADDED to the built-in default allow-list. Supports "NAME"
//                 and "PREFIX_*".
//   envDeny       Removed from the merged allow-list.
//   pathPrepend   Directories prepended to PATH (supports "~" and globs).
//   sandbox       ON by default. Disable with false or "disable". Set an object
//                 to override defaults: { mounts, tmpfs, unshare, runtimeDir }.
//   debug         Path to a log file for hook events (optional).
//
// Sandbox mount modes: "ro" (read-only bind), "rw" (read-write bind),
// "dir" (empty directory inside the sandbox).

import { Plugin } from "@opencode/plugin"
import { appendFileSync, existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"

interface Mount {
  path: string
  mode: "ro" | "rw" | "dir"
}

interface SandboxOptions {
  mounts?: Mount[]
  tmpfs?: string[]
  unshare?: string[]
}

type Sandbox = false | "disable" | "none" | "off" | SandboxOptions

interface Options {
  shell?: string
  envAllow?: string[]
  envDeny?: string[]
  pathPrepend?: string[]
  sandbox?: Sandbox
  debug?: string
}

const HOME = homedir()

const DEFAULT_ENV = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "OLDPWD", "TERM", "TMPDIR", "LANG", "TZ",
  "NO_COLOR", "COLORTERM", "PAGER",
  "GIT_PAGER", "GH_PAGER", "GIT_TERMINAL_PROMPT", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR",
  "DEBIAN_FRONTEND", "CARGO_TERM_PROGRESS_WHEN",
  "PIP_NO_INPUT", "PIP_PROGRESS_BAR", "OPENCODE_TERMINAL",
  "LC_*", "XDG_*",
]

const DEFAULT_TMPFS = ["/tmp", "/run"]
const DEFAULT_UNSHARE = ["pid", "ipc"]

function expandHome(p: string): string {
  if (p === "~") return HOME
  if (p.startsWith("~/")) return HOME + p.slice(1)
  return p
}

/** Expand "~" and "*" segments against the filesystem; drop non-existent. */
function globExpand(pattern: string): string[] {
  const p = expandHome(pattern)
  if (!p.includes("*")) return existsSync(p) ? [p] : []
  const abs = p.startsWith("/")
  const segs = p.split("/").filter(Boolean)
  let cur = [abs ? "/" : "."]
  for (const seg of segs) {
    const next: string[] = []
    for (const base of cur) {
      if (seg === "*") {
        let entries: string[] = []
        try {
          entries = readdirSync(base)
        } catch {
          entries = []
        }
        for (const e of entries) next.push(base === "/" ? "/" + e : base + "/" + e)
      } else {
        next.push(base === "/" ? "/" + seg : base + "/" + seg)
      }
    }
    cur = next
  }
  return cur.filter((x) => existsSync(x))
}

function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

export default Plugin.define({
  id: "shell-sandbox",
  setup(ctx) {
    const opts = (ctx.options ?? {}) as Options
    const shell = opts.shell || "/bin/bash"
    const debug = opts.debug

    const deny = new Set(opts.envDeny ?? [])
    const exact = new Set<string>()
    const prefixes: string[] = []
    for (const name of [...DEFAULT_ENV, ...(opts.envAllow ?? [])]) {
      if (deny.has(name)) continue
      if (name.endsWith("*")) prefixes.push(name.slice(0, -1))
      else exact.add(name)
    }

    const pathPrepend = (opts.pathPrepend ?? []).flatMap(globExpand)

    const sandboxOpt = opts.sandbox
    const sandboxOff =
      sandboxOpt === false ||
      sandboxOpt === "disable" ||
      sandboxOpt === "none" ||
      sandboxOpt === "off"
    const sb: SandboxOptions = sandboxOpt && typeof sandboxOpt === "object" ? sandboxOpt : {}
    const mounts = sb.mounts ?? []
    const tmpfs = sb.tmpfs ?? DEFAULT_TMPFS
    const unshare = sb.unshare ?? DEFAULT_UNSHARE

    function log(msg: string) {
      if (!debug) return
      try {
        appendFileSync(debug, `[${new Date().toISOString()}] ${msg}\n`)
      } catch {}
    }

    /** Build the bwrap argv (without the leading "exec bwrap"). */
    function bwrapArgs(cwd: string, command: string, env: Record<string, string | undefined>): string[] {
      const a: string[] = []
      const roTry = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc"]
      for (const d of roTry) a.push("--ro-bind-try", d, d)
      a.push("--dev-bind", "/dev", "/dev", "--proc", "/proc")
      for (const t of tmpfs) a.push("--tmpfs", expandHome(t))

      // Empty $HOME; concrete subpaths are bound below.
      a.push("--dir", HOME)

      // Make XDG_RUNTIME_DIR valid (the tmpfs above wiped it) unless bound.
      const runtime = env.XDG_RUNTIME_DIR
      if (runtime && runtime.startsWith("/") && !mounts.some((m) => expandHome(m.path) === runtime)) {
        a.push("--dir", runtime)
      }

      const madeDirs = new Set<string>()
      const ensureDirs = (target: string) => {
        // Create ancestor directories under HOME so bind targets exist.
        if (!target.startsWith(HOME + "/")) return
        const parts = target.slice(HOME.length + 1).split("/")
        parts.pop() // drop the leaf
        let acc = HOME
        for (const part of parts) {
          acc += "/" + part
          if (!madeDirs.has(acc)) {
            a.push("--dir", acc)
            madeDirs.add(acc)
          }
        }
      }

      for (const m of mounts) {
        const target = expandHome(m.path)
        if (m.mode === "dir") {
          a.push("--dir", target)
          continue
        }
        // Skip sources that do not exist (bwrap would abort the whole sandbox).
        if (!existsSync(target)) continue
        ensureDirs(target)
        a.push(m.mode === "ro" ? "--ro-bind" : "--bind", target, target)
      }

      for (const ns of unshare) a.push("--unshare-" + ns)
      if (cwd && cwd.startsWith("/")) a.push("--chdir", cwd)
      a.push("--die-with-parent")
      a.push("--", shell, "-c", command)
      return a
    }

    ctx.shell.hook("create.before", (event) => {
      // 1. Whitelist the environment in place.
      for (const key of Object.keys(event.env)) {
        const ok = exact.has(key) || prefixes.some((pre) => key.startsWith(pre))
        if (!ok) delete event.env[key]
      }

      // 2. Prepend PATH directories.
      if (pathPrepend.length > 0) {
        const cur = event.env.PATH ?? ""
        event.env.PATH = [...pathPrepend, ...(cur ? [cur] : [])].join(":")
      }

      // 3. Configured shell.
      event.shell = shell

      // 4. Sandbox the command (unless disabled).
      if (!sandboxOff && event.command) {
        const args = bwrapArgs(event.cwd, event.command, event.env)
        event.command = "exec bwrap " + args.map(shellQuote).join(" ")
      }

      log(`shell=${shell} sandbox=${!sandboxOff} cwd=${event.cwd} cmd=${JSON.stringify(event.command)}`)
    })
  },
})
