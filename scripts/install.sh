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
  --ref <tag|branch>  Install a specific tag or branch (e.g. --ref v0.1.0)
  -y, --yes           Automatically approve the plugin permission fingerprint
  -h, --help          Show this help message

Examples:
  curl -fsSL https://raw.githubusercontent.com/yakwu/orca-feishu-bots/main/scripts/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/yakwu/orca-feishu-bots/v0.1.0/scripts/install.sh | bash -s -- --ref v0.1.0
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --ref)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        printf 'Error: --ref requires a non-empty value.\n' >&2
        exit 2
      fi
      REF="$2"
      shift 2
      ;;
    --ref=*)
      REF="${1#*=}"
      if [ -z "$REF" ]; then
        printf 'Error: --ref requires a non-empty value.\n' >&2
        exit 2
      fi
      shift
      ;;
    -y|--yes)
      AUTO_YES=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Error: unknown option: %s\n\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

TARGET="$REPO"
if [ -n "$REF" ]; then
  TARGET="${REPO}@${REF}"
fi

# 1. Check orca CLI availability
if ! command -v orca >/dev/null 2>&1; then
  printf 'Error: `orca` CLI not found in PATH.\n' >&2
  printf 'Please install Orca and ensure the `orca` command is available in your PATH, then re-run this script.\n' >&2
  exit 1
fi

# 2. Check bun availability (non-blocking)
if ! command -v bun >/dev/null 2>&1; then
  printf 'Note: `bun` was not found in PATH. Plugin installation will continue, but installing Bun (https://bun.sh) is recommended later for attaching the MCP bridge tools to your Orca Bot.\n\n'
fi

# Detect available JSON parser runtime (bun > node > python3)
JSON_RUNTIME=""
if command -v bun >/dev/null 2>&1; then
  JSON_RUNTIME="bun"
elif command -v node >/dev/null 2>&1; then
  JSON_RUNTIME="node"
elif command -v python3 >/dev/null 2>&1; then
  JSON_RUNTIME="python3"
else
  printf 'Error: one of `bun`, `node`, or `python3` is required to parse Orca JSON output.\n' >&2
  exit 1
fi

parse_json_field() {
  local json_file="$1"
  local mode="$2"
  local target_arg="${3:-}"

  if [ "$JSON_RUNTIME" = "bun" ] || [ "$JSON_RUNTIME" = "node" ]; then
    "$JSON_RUNTIME" -e '
      const fs = require("fs");
      const [file, mode, target] = process.argv.slice(1);
      let raw = "";
      try { raw = fs.readFileSync(file, "utf8"); } catch {}
      let data = null;
      try { data = JSON.parse(raw); } catch {}

      const err = data && typeof data === "object" ? (data.error || {}) : {};
      const errData = err && typeof err.data === "object" && err.data ? err.data : {};

      function findFingerprint() {
        const direct = [
          errData.fingerprint,
          errData.approvalFingerprint,
          err.fingerprint,
          err.approvalFingerprint,
          data && data.approval && data.approval.fingerprint,
          data && data.fingerprint,
        ].find((v) => typeof v === "string" && v.trim());
        if (direct) return direct.trim();

        const texts = [
          errData.approveCommand,
          errData.command,
          err.approveCommand,
          err.command,
          err.message,
          data && data.message,
          raw,
        ].filter((v) => typeof v === "string");
        for (const t of texts) {
          const m = t.match(/--approve\s+([A-Za-z0-9._:-]+)/);
          if (m && m[1]) return m[1];
        }
        return "";
      }

      if (mode === "error_code") {
        process.stdout.write(typeof err.code === "string" ? err.code : "");
      } else if (mode === "error_message") {
        const msg = err.message || (data && data.message) || "";
        process.stdout.write(typeof msg === "string" ? msg : "");
      } else if (mode === "fingerprint") {
        process.stdout.write(findFingerprint());
      } else if (mode === "approve_cmd") {
        const cmd = [
          errData.approveCommand,
          errData.command,
          err.approveCommand,
          err.command,
        ].find((v) => typeof v === "string" && v.includes("--approve"));
        if (cmd) {
          process.stdout.write(cmd.trim());
        } else {
          const fp = findFingerprint();
          if (fp) {
            process.stdout.write(`orca plugin install ${target} --approve ${fp} --json`);
          }
        }
      } else if (mode === "summary") {
        const plugin = errData.plugin || (data && data.plugin) || {};
        const grants = errData.grants || err.grants || plugin.grants || (data && data.grants) || {};
        const caps = Array.isArray(grants.capabilities)
          ? grants.capabilities
          : Array.isArray(errData.capabilities)
            ? errData.capabilities
            : [];
        const contribs = Array.isArray(grants.contributions)
          ? grants.contributions
          : Array.isArray(errData.contributions)
            ? errData.contributions
            : [];
        const lines = [];
        const name = plugin.name || errData.name || "Feishu Bots";
        const version = plugin.version || errData.version || "";
        const publisher = errData.publisher || plugin.publisher || "";
        const repo = errData.repository || plugin.repository || "";
        lines.push(`Plugin: ${name}${version ? ` (${version})` : ""}`);
        if (publisher) lines.push(`Publisher: ${publisher}`);
        if (repo) lines.push(`Repository: ${repo}`);
        if (grants.execution) {
          lines.push(`Execution: ${grants.execution}${grants.executionDescription ? ` — ${grants.executionDescription}` : ""}`);
        }
        if (caps.length > 0) {
          lines.push("Capabilities:");
          for (const c of caps) {
            if (typeof c === "string") {
              lines.push(`  - ${c}`);
            } else if (c && c.kind) {
              lines.push(`  - ${c.kind}${c.description ? `: ${c.description}` : ""}`);
            }
          }
        }
        if (contribs.length > 0) {
          lines.push("Contributions:");
          for (const c of contribs) {
            if (typeof c === "string") {
              lines.push(`  - ${c}`);
            } else if (c && c.kind) {
              lines.push(`  - ${c.kind}${c.name ? `: ${c.name}` : ""}`);
            }
          }
        }
        const fp = findFingerprint();
        if (fp) lines.push(`Approval fingerprint: ${fp}`);
        process.stdout.write(lines.join("\n"));
      }
    ' "$json_file" "$mode" "$target_arg"
  else
    python3 -c '
import json, re, sys

file_path, mode, target = sys.argv[1], sys.argv[2], sys.argv[3]
raw = ""
try:
    with open(file_path, "r", encoding="utf-8") as f:
        raw = f.read()
except Exception:
    pass

data = None
try:
    data = json.loads(raw)
except Exception:
    pass

err = data.get("error", {}) if isinstance(data, dict) else {}
if not isinstance(err, dict):
    err = {}
err_data = err.get("data", {}) if isinstance(err.get("data"), dict) else {}

def find_fingerprint():
    for v in (
        err_data.get("fingerprint"),
        err_data.get("approvalFingerprint"),
        err.get("fingerprint"),
        err.get("approvalFingerprint"),
        (data.get("approval") or {}).get("fingerprint") if isinstance(data, dict) and isinstance(data.get("approval"), dict) else None,
        data.get("fingerprint") if isinstance(data, dict) else None,
    ):
        if isinstance(v, str) and v.strip():
            return v.strip()
    for t in (
        err_data.get("approveCommand"),
        err_data.get("command"),
        err.get("approveCommand"),
        err.get("command"),
        err.get("message"),
        data.get("message") if isinstance(data, dict) else None,
        raw,
    ):
        if isinstance(t, str):
            m = re.search(r"--approve\s+([A-Za-z0-9._:-]+)", t)
            if m:
                return m.group(1)
    return ""

if mode == "error_code":
    sys.stdout.write(err.get("code", "") if isinstance(err.get("code"), str) else "")
elif mode == "error_message":
    msg = err.get("message") or (data.get("message") if isinstance(data, dict) else "") or ""
    sys.stdout.write(msg if isinstance(msg, str) else "")
elif mode == "fingerprint":
    sys.stdout.write(find_fingerprint())
elif mode == "approve_cmd":
    cmd = None
    for v in (
        err_data.get("approveCommand"),
        err_data.get("command"),
        err.get("approveCommand"),
        err.get("command"),
    ):
        if isinstance(v, str) and "--approve" in v:
            cmd = v.strip()
            break
    if cmd:
        sys.stdout.write(cmd)
    else:
        fp = find_fingerprint()
        if fp:
            sys.stdout.write(f"orca plugin install {target} --approve {fp} --json")
elif mode == "summary":
    plugin = err_data.get("plugin") if isinstance(err_data.get("plugin"), dict) else {}
    if not plugin and isinstance(data, dict) and isinstance(data.get("plugin"), dict):
        plugin = data["plugin"]
    grants = err_data.get("grants") or err.get("grants") or plugin.get("grants") or (data.get("grants") if isinstance(data, dict) else {}) or {}
    if not isinstance(grants, dict):
        grants = {}
    caps = grants.get("capabilities") if isinstance(grants.get("capabilities"), list) else (err_data.get("capabilities") if isinstance(err_data.get("capabilities"), list) else [])
    contribs = grants.get("contributions") if isinstance(grants.get("contributions"), list) else (err_data.get("contributions") if isinstance(err_data.get("contributions"), list) else [])
    lines = []
    name = plugin.get("name") or err_data.get("name") or "Feishu Bots"
    version = plugin.get("version") or err_data.get("version") or ""
    publisher = err_data.get("publisher") or plugin.get("publisher") or ""
    repo = err_data.get("repository") or plugin.get("repository") or ""
    lines.append(f"Plugin: {name}" + (f" ({version})" if version else ""))
    if publisher:
        lines.append(f"Publisher: {publisher}")
    if repo:
        lines.append(f"Repository: {repo}")
    if grants.get("execution"):
        exec_kind = grants["execution"]
        desc = grants.get("executionDescription") or ""
        lines.append(f"Execution: {exec_kind}" + (f" — {desc}" if desc else ""))
    if caps:
        lines.append("Capabilities:")
        for c in caps:
            if isinstance(c, str):
                lines.append(f"  - {c}")
            elif isinstance(c, dict) and c.get("kind"):
                cap_kind = c["kind"]
                desc = c.get("description") or ""
                lines.append(f"  - {cap_kind}" + (f": {desc}" if desc else ""))
    if contribs:
        lines.append("Contributions:")
        for c in contribs:
            if isinstance(c, str):
                lines.append(f"  - {c}")
            elif isinstance(c, dict) and c.get("kind"):
                contrib_kind = c["kind"]
                cname = c.get("name") or ""
                lines.append(f"  - {contrib_kind}" + (f": {cname}" if cname else ""))
    fp = find_fingerprint()
    if fp:
        lines.append(f"Approval fingerprint: {fp}")
    sys.stdout.write("\n".join(lines))
' "$json_file" "$mode" "$target_arg"
  fi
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

if [ "$INSTALL_EXIT" -eq 0 ]; then
  print_next_steps
  exit 0
fi

JSON_FILE="$TMP_DIR/stdout.json"
if [ ! -s "$JSON_FILE" ] && [ -s "$TMP_DIR/stderr.log" ]; then
  JSON_FILE="$TMP_DIR/stderr.log"
fi

ERROR_CODE="$(parse_json_field "$JSON_FILE" "error_code" "$TARGET")"

if [ "$INSTALL_EXIT" -eq 3 ] && { [ "$ERROR_CODE" = "approval_required" ] || [ "$ERROR_CODE" = "approval_stale" ]; }; then
  SUMMARY="$(parse_json_field "$JSON_FILE" "summary" "$TARGET")"
  FINGERPRINT="$(parse_json_field "$JSON_FILE" "fingerprint" "$TARGET")"
  APPROVE_CMD="$(parse_json_field "$JSON_FILE" "approve_cmd" "$TARGET")"

  printf '\nOrca requires your approval before installing this plugin:\n\n'
  if [ -n "$SUMMARY" ]; then
    printf '%s\n\n' "$SUMMARY"
  fi
  if [ -n "$APPROVE_CMD" ]; then
    printf 'Approval command:\n  %s\n\n' "$APPROVE_CMD"
  fi

  if [ -z "$FINGERPRINT" ]; then
    printf 'Error: could not extract approval fingerprint from Orca output.\n' >&2
    cat "$JSON_FILE" >&2
    exit 3
  fi

  if [ "$AUTO_YES" -eq 1 ]; then
    printf 'Approving plugin automatically (--yes)...\n'
  elif [ -t 0 ]; then
    printf 'Approve these permissions and complete installation? [y/N] '
    IFS= read -r REPLY || REPLY=""
    case "$REPLY" in
      [Yy]|[Yy][Ee][Ss]) ;;
      *)
        printf 'Installation cancelled. To approve manually later, run:\n  %s\n' "$APPROVE_CMD"
        exit 1
        ;;
    esac
  elif [ -t 1 ] && (exec </dev/tty) 2>/dev/null; then
    printf 'Approve these permissions and complete installation? [y/N] '
    IFS= read -r REPLY </dev/tty || REPLY=""
    case "$REPLY" in
      [Yy]|[Yy][Ee][Ss]) ;;
      *)
        printf 'Installation cancelled. To approve manually later, run:\n  %s\n' "$APPROVE_CMD"
        exit 1
        ;;
    esac
  else
    printf 'Non-interactive shell detected and --yes was not specified.\n'
    printf 'Review the permissions above and run the following command manually to approve installation:\n  %s\n' "$APPROVE_CMD"
    exit 3
  fi

  set +e
  orca plugin install "$TARGET" --approve "$FINGERPRINT" --json >"$TMP_DIR/approve_stdout.json" 2>"$TMP_DIR/approve_stderr.log"
  APPROVE_EXIT=$?
  set -e

  if [ "$APPROVE_EXIT" -eq 0 ]; then
    print_next_steps
    exit 0
  fi

  APPROVE_JSON="$TMP_DIR/approve_stdout.json"
  if [ ! -s "$APPROVE_JSON" ] && [ -s "$TMP_DIR/approve_stderr.log" ]; then
    APPROVE_JSON="$TMP_DIR/approve_stderr.log"
  fi
  APPROVE_MSG="$(parse_json_field "$APPROVE_JSON" "error_message" "$TARGET")"
  printf 'Error: plugin approval/installation failed (exit %s).\n' "$APPROVE_EXIT" >&2
  if [ -n "$APPROVE_MSG" ]; then
    printf '%s\n' "$APPROVE_MSG" >&2
  else
    cat "$APPROVE_JSON" >&2
  fi
  exit "$APPROVE_EXIT"
fi

ERROR_MSG="$(parse_json_field "$JSON_FILE" "error_message" "$TARGET")"
printf 'Error: `orca plugin install %s` failed (exit %s).\n' "$TARGET" "$INSTALL_EXIT" >&2
if [ -n "$ERROR_MSG" ]; then
  printf '%s\n' "$ERROR_MSG" >&2
else
  cat "$JSON_FILE" >&2
fi
exit "$INSTALL_EXIT"
