# opencode-shell-sandbox

Controls how the agent's shell commands run: an environment whitelist, the shell
executable, `PATH` prepending, and an optional
[bubblewrap](https://github.com/containers/bubblewrap) sandbox.

It hooks the shell `create.before` event, so it works **without changing
`config.shell`** and without any external script: it sets the shell and, when
the sandbox is enabled, rewrites the command to run inside `bwrap`.

## Install

```jsonc
{
  "plugins": [
    {
      "package": "github:archqua/opencode-shell-sandbox",
      "options": {
        "envAllow": ["CUSTOM_VAR"],
        "pathPrepend": ["~/.local/bin", "~/.nvm/versions/node/*/bin"],
        "sandbox": {
          "mounts": [
            { "path": "~/work", "mode": "rw" },
            { "path": "~/.gitconfig", "mode": "ro" }
          ]
        }
      }
    }
  ]
}
```

Also loadable from a local directory (`"./plugins/shell-sandbox"`).

## Options

| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `shell` | `string` | `/bin/bash` | Shell executable used to run commands. |
| `envAllow` | `string[]` | `[]` | **Added** to the built-in allow-list. `NAME` or `PREFIX_*`. |
| `envDeny` | `string[]` | `[]` | Removed from the merged allow-list. |
| `pathPrepend` | `string[]` | `[]` | Directories prepended to `PATH` (`~` and globs supported). |
| `sandbox` | `false` \| `"disable"` \| object | enabled | See below. |
| `debug` | `string` | — | Log hook events to this file. |

Default allow-list: `PATH HOME USER LOGNAME SHELL PWD OLDPWD TERM TMPDIR LANG TZ`,
`NO_COLOR COLORTERM PAGER`,
`GIT_PAGER GH_PAGER GIT_TERMINAL_PROMPT GIT_EDITOR GIT_SEQUENCE_EDITOR`,
`DEBIAN_FRONTEND CARGO_TERM_PROGRESS_WHEN`,
`PIP_NO_INPUT PIP_PROGRESS_BAR OPENCODE_TERMINAL`, `LC_* XDG_*`.

## Sandbox

The sandbox is **on by default**. Disable it with `"sandbox": false` (or the
string `"disable"`). Pass an object to override defaults:

| Field | Default | Meaning |
| --- | --- | --- |
| `mounts` | `[]` | Extra mounts. `mode`: `"ro"` (read-only bind), `"rw"` (read-write bind), `"dir"` (empty directory). |
| `tmpfs` | `["/tmp", "/run"]` | tmpfs mounts. |
| `unshare` | `["pid", "ipc"]` | Namespaces to unshare. Do **not** add `"net"` unless you want to cut network access. |

Always mounted: `/usr /bin /sbin /lib /lib64 /etc` (read-only), `/dev`, `/proc`,
and an empty `$HOME` (with the subpaths you bind). `XDG_RUNTIME_DIR` is
recreated empty so tools that require it do not fail; bind it via `mounts` to
expose host sockets (e.g. an SSH agent).

## Reload

Plugin options are read once at `setup`. After editing them, reload:

```bash
opencode reload
```

## License

BSD-3-Clause
