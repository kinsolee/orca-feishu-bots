#!/usr/bin/env bash
set -euo pipefail

REPO="yakwu/orca-feishu-bots"
REF=""
AUTO_YES=0

usage() {
  cat <<'EOF'
Usage: install.sh [OPTIONS]

Install the Orca Feishu Bots plugin (yakwu/orca-feishu-bots) via the Orca CLI.

Options:
  --ref <tag|branch>  Install a specific tag or branch (e.g. --ref v0.1.3)
  -y, --yes           Automatically approve the plugin permission fingerprint
  -h, --help          Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --ref) [ "$#" -ge 2 ] && [ -n "$2" ] || { printf 'Error: --ref requires a non-empty value.\n' >&2; exit 2; }; REF="$2"; shift 2 ;;
    --ref=*) REF="${1#*=}"; [ -n "$REF" ] || { printf 'Error: --ref requires a non-empty value.\n' >&2; exit 2; }; shift ;;
    -y|--yes) AUTO_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'Error: unknown option: %s\n\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

TARGET="$REPO${REF:+@$REF}"

if ! command -v orca >/dev/null 2>&1; then
  printf 'Error: `orca` CLI not found in PATH. Please install Orca and re-run.\n' >&2
  exit 1
fi
if ! command -v bun >/dev/null 2>&1; then
  printf 'Note: `bun` not found in PATH. Continuing, but Bun (https://bun.sh) is recommended for MCP tools.\n\n'
fi

JSON_RUNTIME=""
for rt in bun node python3; do
  if command -v "$rt" >/dev/null 2>&1; then JSON_RUNTIME="$rt"; break; fi
done
[ -n "$JSON_RUNTIME" ] || { printf 'Error: one of `bun`, `node`, or `python3` is required to parse Orca JSON output.\n' >&2; exit 1; }

# Extracts error_code, error_message, fingerprint, approve_cmd, summary into $2/* in one pass.
inspect_orca_json() {
  local json_file="$1" out_dir="$2" target="$3"
  if [ "$JSON_RUNTIME" = "bun" ] || [ "$JSON_RUNTIME" = "node" ]; then
    "$JSON_RUNTIME" -e '
      const fs = require("fs"), path = require("path");
      const [file, outDir, target] = process.argv.slice(1);
      const raw = (() => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } })();
      const data = (() => { try { return JSON.parse(raw); } catch { return null; } })();
      const err = data && typeof data === "object" && data.error && typeof data.error === "object" ? data.error : {};
      const ed = err.data && typeof err.data === "object" ? err.data : {};
      const firstStr = (xs) => xs.find((v) => typeof v === "string" && v.trim())?.trim() || "";
      let fp = firstStr([ed.fingerprint, ed.approvalFingerprint, err.fingerprint, err.approvalFingerprint, data?.approval?.fingerprint, data?.fingerprint]);
      if (!fp) {
        for (const t of [ed.approveCommand, ed.command, err.approveCommand, err.command, err.message, data?.message, raw]) {
          const m = typeof t === "string" && t.match(/--approve\s+([A-Za-z0-9._:-]+)/);
          if (m?.[1]) { fp = m[1]; break; }
        }
      }
      const cmd = [ed.approveCommand, ed.command, err.approveCommand, err.command].find((v) => typeof v === "string" && v.includes("--approve"))?.trim()
        || (fp ? `orca plugin install ${target} --approve ${fp} --json` : "");
      const plugin = ed.plugin || data?.plugin || {};
      const grants = ed.grants || err.grants || plugin.grants || data?.grants || {};
      const list = (a, b) => (Array.isArray(a) ? a : Array.isArray(b) ? b : []);
      const lines = [`Plugin: ${plugin.name || ed.name || "Feishu Bots"}${plugin.version || ed.version ? ` (${plugin.version || ed.version})` : ""}`];
      if (ed.publisher || plugin.publisher) lines.push(`Publisher: ${ed.publisher || plugin.publisher}`);
      if (ed.repository || plugin.repository) lines.push(`Repository: ${ed.repository || plugin.repository}`);
      if (grants.execution) lines.push(`Execution: ${grants.execution}${grants.executionDescription ? ` — ${grants.executionDescription}` : ""}`);
      for (const [label, items, sub] of [["Capabilities", list(grants.capabilities, ed.capabilities), "description"], ["Contributions", list(grants.contributions, ed.contributions), "name"]]) {
        if (!items.length) continue;
        lines.push(`${label}:`);
        for (const c of items) lines.push(typeof c === "string" ? `  - ${c}` : c?.kind ? `  - ${c.kind}${c[sub] ? `: ${c[sub]}` : ""}` : "");
      }
      if (fp) lines.push(`Approval fingerprint: ${fp}`);
      const w = (k, v) => fs.writeFileSync(path.join(outDir, k), typeof v === "string" ? v : "");
      w("error_code", err.code); w("error_message", err.message || data?.message); w("fingerprint", fp); w("approve_cmd", cmd); w("summary", lines.filter(Boolean).join("\n"));
    ' "$json_file" "$out_dir" "$target"
  else
    python3 - "$json_file" "$out_dir" "$target" <<'PY'
import json, os, re, sys

f, out, target = sys.argv[1:4]
raw = open(f, encoding="utf-8").read() if os.path.exists(f) else ""
try:
    data = json.loads(raw)
except Exception:
    data = {}
d = data if isinstance(data, dict) else {}
err = d.get("error") if isinstance(d.get("error"), dict) else {}
ed = err.get("data") if isinstance(err.get("data"), dict) else {}
approval = d.get("approval") if isinstance(d.get("approval"), dict) else {}

fp = next(
    (
        v.strip()
        for v in (
            ed.get("fingerprint"),
            ed.get("approvalFingerprint"),
            err.get("fingerprint"),
            err.get("approvalFingerprint"),
            approval.get("fingerprint"),
            d.get("fingerprint"),
        )
        if isinstance(v, str) and v.strip()
    ),
    "",
)
if not fp:
    for t in (
        ed.get("approveCommand"),
        ed.get("command"),
        err.get("approveCommand"),
        err.get("command"),
        err.get("message"),
        d.get("message"),
        raw,
    ):
        m = re.search(r"--approve\s+([A-Za-z0-9._:-]+)", t) if isinstance(t, str) else None
        if m:
            fp = m.group(1)
            break

cmd = next(
    (
        v.strip()
        for v in (
            ed.get("approveCommand"),
            ed.get("command"),
            err.get("approveCommand"),
            err.get("command"),
        )
        if isinstance(v, str) and "--approve" in v
    ),
    f"orca plugin install {target} --approve {fp} --json" if fp else "",
)
pl = ed.get("plugin") if isinstance(ed.get("plugin"), dict) else (d.get("plugin") if isinstance(d.get("plugin"), dict) else {})
gr = next((x for x in (ed.get("grants"), err.get("grants"), pl.get("grants"), d.get("grants")) if isinstance(x, dict)), {})

name = pl.get("name") or ed.get("name") or "Feishu Bots"
ver = pl.get("version") or ed.get("version")
lines = [f"Plugin: {name}" + (f" ({ver})" if ver else "")]
pub = ed.get("publisher") or pl.get("publisher")
if pub:
    lines.append(f"Publisher: {pub}")
repo = ed.get("repository") or pl.get("repository")
if repo:
    lines.append(f"Repository: {repo}")
if gr.get("execution"):
    desc = gr.get("executionDescription")
    lines.append(f"Execution: {gr['execution']}" + (f" — {desc}" if desc else ""))
for lbl, items, sub in (
    ("Capabilities", gr.get("capabilities") or ed.get("capabilities"), "description"),
    ("Contributions", gr.get("contributions") or ed.get("contributions"), "name"),
):
    if isinstance(items, list) and items:
        lines.append(f"{lbl}:")
        for c in items:
            if isinstance(c, str):
                lines.append(f"  - {c}")
            elif isinstance(c, dict) and c.get("kind"):
                sub_val = c.get(sub)
                lines.append(f"  - {c['kind']}" + (f": {sub_val}" if sub_val else ""))
if fp:
    lines.append(f"Approval fingerprint: {fp}")

for k, v in (
    ("error_code", err.get("code")),
    ("error_message", err.get("message") or d.get("message")),
    ("fingerprint", fp),
    ("approve_cmd", cmd),
    ("summary", "\n".join(lines)),
):
    with open(os.path.join(out, k), "w", encoding="utf-8") as fh:
        fh.write(v if isinstance(v, str) else "")
PY
  fi
}

pick_json() { [ -s "$1" ] && printf '%s' "$1" || printf '%s' "$2"; }

confirm_approval() {
  local approve_cmd="$1" reply=""
  if [ "$AUTO_YES" -eq 1 ]; then printf 'Approving plugin automatically (--yes)...\n'; return 0; fi
  if [ -t 0 ]; then
    printf 'Approve these permissions and complete installation? [y/N] '
    IFS= read -r reply || reply=""
  elif [ -t 1 ] && (exec </dev/tty) 2>/dev/null; then
    printf 'Approve these permissions and complete installation? [y/N] '
    IFS= read -r reply </dev/tty || reply=""
  else
    printf 'Non-interactive shell detected and --yes was not specified.\nRun manually to approve:\n  %s\n' "$approve_cmd"
    exit 3
  fi
  case "$reply" in
    [Yy]|[Yy][Ee][Ss]) return 0 ;;
    *) printf 'Installation cancelled. To approve manually later, run:\n  %s\n' "$approve_cmd"; exit 1 ;;
  esac
}

print_next_steps() {
  cat <<'EOF'

Installation complete! Next steps:
  1. Open the "Feishu Bots" panel in Orca's right sidebar to add a bot manually or create one with one-click OAuth.
  2. Open the panel's "接入向导" (Setup Guide) to copy the `bun` MCP tool command and Webhook Automation command for your target Orca Bot.
EOF
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

printf 'Installing %s via Orca CLI...\n' "$TARGET"
set +e
orca plugin install "$TARGET" --json >"$TMP_DIR/stdout.json" 2>"$TMP_DIR/stderr.log"
INSTALL_EXIT=$?
set -e
[ "$INSTALL_EXIT" -eq 0 ] && { print_next_steps; exit 0; }

JSON_FILE="$(pick_json "$TMP_DIR/stdout.json" "$TMP_DIR/stderr.log")"
inspect_orca_json "$JSON_FILE" "$TMP_DIR" "$TARGET"
ERROR_CODE="$(cat "$TMP_DIR/error_code")"

if [ "$INSTALL_EXIT" -eq 3 ] && { [ "$ERROR_CODE" = "approval_required" ] || [ "$ERROR_CODE" = "approval_stale" ]; }; then
  SUMMARY="$(cat "$TMP_DIR/summary")"
  FINGERPRINT="$(cat "$TMP_DIR/fingerprint")"
  APPROVE_CMD="$(cat "$TMP_DIR/approve_cmd")"

  printf '\nOrca requires your approval before installing this plugin:\n\n'
  [ -n "$SUMMARY" ] && printf '%s\n\n' "$SUMMARY"
  [ -n "$APPROVE_CMD" ] && printf 'Approval command:\n  %s\n\n' "$APPROVE_CMD"
  [ -n "$FINGERPRINT" ] || { printf 'Error: could not extract approval fingerprint from Orca output.\n' >&2; cat "$JSON_FILE" >&2; exit 3; }

  confirm_approval "$APPROVE_CMD"

  set +e
  orca plugin install "$TARGET" --approve "$FINGERPRINT" --json >"$TMP_DIR/approve_stdout.json" 2>"$TMP_DIR/approve_stderr.log"
  APPROVE_EXIT=$?
  set -e
  [ "$APPROVE_EXIT" -eq 0 ] && { print_next_steps; exit 0; }

  APPROVE_JSON="$(pick_json "$TMP_DIR/approve_stdout.json" "$TMP_DIR/approve_stderr.log")"
  inspect_orca_json "$APPROVE_JSON" "$TMP_DIR" "$TARGET"
  APPROVE_MSG="$(cat "$TMP_DIR/error_message")"
  printf 'Error: plugin approval/installation failed (exit %s).\n' "$APPROVE_EXIT" >&2
  [ -n "$APPROVE_MSG" ] && printf '%s\n' "$APPROVE_MSG" >&2 || cat "$APPROVE_JSON" >&2
  exit "$APPROVE_EXIT"
fi

ERROR_MSG="$(cat "$TMP_DIR/error_message")"
printf 'Error: `orca plugin install %s` failed (exit %s).\n' "$TARGET" "$INSTALL_EXIT" >&2
[ -n "$ERROR_MSG" ] && printf '%s\n' "$ERROR_MSG" >&2 || cat "$JSON_FILE" >&2
exit "$INSTALL_EXIT"
