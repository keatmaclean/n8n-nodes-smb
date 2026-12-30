# n8n-nodes-smb

n8n community node for SMB/CIFS shares. It wraps the `smbclient` binary and takes its
connection settings from an **n8n credential**, so the password is stored encrypted with
`N8N_ENCRYPTION_KEY` and is only decrypted inside this node. Workflow editors cannot read
it from a Code node the way they can read environment variables.

## Operations

Modelled on the File Manager node (`n8n-nodes-filemanager`), minus compress / extract /
change-permissions / append.

| Operation | What it does | smbclient commands |
|---|---|---|
| List | Directory contents, optional recursion, type filter, limit | `ls`, `recurse ON` |
| Search | Recursive find by glob or regex, on name or relative path | `ls` (filtered in the node) |
| Exists | `{ exists, type }` | `ls` |
| Metadata | name, path, type, size, attributes, modified; optional raw `allinfo` | `ls`, `allinfo` |
| Read | Download as binary or UTF-8 text, with a size cap (default 100 MB) | `get` |
| Write | Upload binary or text; overwrite and create-parents flags | `put`, `mkdir` |
| Create | Directory (idempotent, with parents) or new file (never overwrites) | `mkdir`, `put` |
| Copy | File or whole directory tree; server-side with automatic fallback | `scopy`, else `get` + `put` |
| Move | Same share; optional overwrite of a *file*; creates parents | `rename`, `del`, `mkdir` |
| Rename | New name in the same directory; never overwrites | `rename` |
| Remove | File, empty directory, or recursive tree; optional ignore-if-missing | `del`, `rmdir` |

## Requirements

- A self-hosted n8n with `smbclient` installed on the machine or container that runs n8n.
  Community nodes run in the main n8n process, not in a task runner.
  - Alpine: `apk add samba-client`
  - Debian / Ubuntu: `apt-get install smbclient`
- Node.js >= 20. SMB1 is intentionally not supported.

## Installation

In n8n, go to **Settings > Community Nodes > Install** and enter `n8n-nodes-smb`.

Or install it manually into n8n's community nodes folder:

```bash
cd ~/.n8n/nodes
npm install n8n-nodes-smb
```

Then restart n8n. For Docker or Kubernetes, `smbclient` must be inside the n8n image. If you
see "smbclient was not found", it is missing from the image, not from the node.

If your image has `apk` (for example one you build from `node:alpine`), add:

```dockerfile
USER root
RUN apk add --no-cache samba-client
USER node
```

The current official `n8nio/n8n` image has **no package manager**, so `apk add` fails there.
Copy `smbclient` in from a normal Alpine stage instead (keep the Alpine version equal to the
one in your n8n image; check `/etc/os-release`). This was tested on `n8nio/n8n:2.15.1`:

```dockerfile
FROM alpine:3.22 AS smbclient-builder
RUN apk info | sort > /before.txt \
 && apk add --no-cache samba-client \
 && apk info | sort > /after.txt \
 && mkdir /staged \
 && for p in $(comm -13 /before.txt /after.txt); do apk info -qL "$p"; done \
      | sed 's#^#/#' | grep '^/usr/' | sort -u > /files.txt \
 && tar -cf - -T /files.txt | tar -xf - -C /staged

FROM n8nio/n8n:2.15.1
USER root
RUN --mount=from=smbclient-builder,source=/staged,target=/staged \
    cd /staged && \
    for f in $(find usr \( -type f -o -type l \)); do \
      if [ ! -e "/$f" ] && [ ! -L "/$f" ]; then \
        mkdir -p "/$(dirname "$f")" && cp -a "$f" "/$f"; \
      fi; \
    done
RUN mkdir -p /etc/samba && : > /etc/samba/smb.conf
USER node
```

## Options

Click **Add option** under **Options** at the bottom of the node to turn on either of these. Both
are off by default and apply to every operation.

### Include Input Fields

When it is on, each output item keeps the fields and binary data of the incoming item, with the
SMB result added.

- If an SMB result field has the same name as an input field (for example `path`), the SMB value
  is used.
- Operations that return several rows (List, Search) copy the incoming fields onto every row.
- If an operation returns nothing for an item (an empty folder, a search with no match), the
  incoming item is still passed on, so no item is lost.
- With Continue On Fail on, an item that failed keeps its incoming fields and gets an `error` field.
- For Read, an incoming binary field is kept unless the downloaded file uses the same field name.

### Leading Slash on Output Paths

When it is on, paths in the output start with `/`, for example `/reports/a.csv` instead of
`reports/a.csv`, and
the top level of the credential's base path is shown as `/`. It applies to `path`, `parentPath`,
`source` and `destination`. It only changes how results are shown; paths you type in are accepted
with or without a leading slash either way.

## Credential

| Field | Notes |
|---|---|
| Host, Share, Username, Password | Required (password may be empty for guest shares) |
| Domain / Workgroup | Passed with `-W` |
| Base Path | Every operation is confined below this folder; `..` is rejected |
| Port | Default 445 |
| Minimum SMB Protocol | SMB 2.0+, SMB 3.0+, or SMB 3.1.1 only |
| Require Encryption | Fails the connection unless the server supports SMB3 encryption |
| Command Timeout | Seconds per smbclient call (default 120) |
| Parallel Sessions | 1 to 8 (default 1). See [Performance](#performance) |

Use one credential per share, ideally with a least-privilege service account and a base
path. This node can overwrite and delete files. Credentials are validated before use (no `%`
in usernames, no odd characters in host, share or domain).

The **Test** button on the credential lists the base path.

## Performance

Every `smbclient` call opens a new connection (connect, negotiate, log in), which dominates
the time when many small directories are listed one by one. To avoid that, **List** with
several input items lists up to 50 directories per `smbclient` session instead of one session
per item. A directory that is missing or unreadable only fails its own item (see Continue On
Fail).

Over a slow link most of the remaining time is network round trips, so the credential has a
**Parallel Sessions** setting (default 1, maximum 8). With 4, a List over many items runs four
sessions at once, which improves performance further. Higher values put more simultaneous
logins on the file server, so raise it only if the server and its account policies allow that.

Other operations (Read, Write, Move, Copy and so on) run one or more sessions per item and are
not batched.

## How secrets and commands are handled

- smbclient is started with `execFile` (no shell). The password is passed in the child's
  `PASSWD` environment variable, never on the command line, and the child receives only
  `PATH`, `HOME`, `TMPDIR`, `TZ`, `LANG`, `USER` and `PASSWD`, so n8n's own secrets are not inherited.
- smbclient parses its `-c` string itself (it splits on `;` and expands `*`/`?`), so every
  path is validated first. `" ; * ? < > | :`, control characters and `..` are rejected, and
  commands can only be built from a fixed verb allowlist with every argument quoted.
- Errors are mapped to short messages. smbclient's raw output is never shown unless you set
  `N8N_SMB_DEBUG=true` (the password is still redacted).
- Temp files live in a per-execution `0700` directory under the system temp dir and are
  removed afterwards.

## Behaviour and limitations

- Names containing `;` or `"` cannot be addressed (smbclient cannot represent them in `-c`).
  `*`, `?`, `<`, `>`, `|` and `:` are rejected so a name can never act as a wildcard or an
  NTFS stream.
- Modified times have one-second precision and are interpreted in the n8n process time zone
  (`TZ`). smbclient does not print a zone.
- Move and Rename work within one share. Cross-share is Copy + Remove.
- Move with Overwrite deletes the destination file and then renames; it is not atomic.
- Recursive Remove is not atomic; a failure part-way leaves a partly deleted tree.
- Directory Copy runs roughly one smbclient session per file. Fine for tens or hundreds of
  files; slow for tens of thousands.
- Read and Write hold the content in memory on the n8n side (binary data buffers), in
  addition to the temp file. Use the size cap.
- No Kerberos (`-k`) yet.
- Copy with Overwrite replaces existing files by downloading and re-uploading them, because
  the server-side copy (`scopy`) cannot replace a file.
- With a password set, the user name is passed to `smbclient` as `--user=<name>`, so a wrong
  password fails instead of falling back to an anonymous guest session. Guest shares use an
  empty password.
- Output paths use `/` and are relative to the credential's base path.
- The node is not `usableAsTool`, so AI agents cannot call it. To allow that, add
  `usableAsTool: true` to `Smb.node.ts` and set `N8N_COMMUNITY_PACKAGES_ALLOW_TOOL_USAGE=true`.

## Development

```bash
npm install
npm run build      # compiles to dist/ and copies the icon
npm test           # 136 tests, no network or SMB server needed
```

`n8n-workflow` is both a dev and a peer dependency. Install the version that matches the n8n
you run (`npm install -D n8n-workflow@<n8n-workflow version>`) so the build type-checks
against the API you actually use.

The tests cover:

- path validation and command construction, including injection attempts
- parsers for `ls`, recursive `ls` (both header styles), statuses and `allinfo`
- every operation against an in-memory SMB server, including failure paths (missing
  parents, collisions, non-empty directories, old smbclient without `scopy`, servers that
  refuse `scopy`, case-only renames, copy-into-self, batched listing)
- the real process wrapper against a stand-in `smbclient` script: argv contents, environment
  passing and isolation, password redaction, timeouts, missing binary, and error mapping
- the node's parameter plumbing and description

## License

[MIT](LICENSE)
