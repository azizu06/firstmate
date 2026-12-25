#!/usr/bin/env bash
# Read-only compatibility probe for one Firstmate T3 dispatch choice.
#
# Usage: fm-t3code-check.sh <config-dir> <claude|codex> <model|default> <effort|default> [<t3-project-id>]
# The config directory is explicit and supplies t3code-token and t3code-instances.
# A project id is required for the default model. An explicit model can be checked
# without any project. The probe checks dependencies, auth, environment identity,
# required tools, and catalog resolution. It never signs in or launches a task.
set -u

usage() {
  cat <<'EOF'
Usage: fm-t3code-check.sh <config-dir> <claude|codex> <model|default> <effort|default> [<t3-project-id>]
Check one dispatch choice using the named config directory and its T3 credential.
Supply the existing T3 project id when checking the project's default model.
Use a disposable config directory and server for upgrade rehearsals.
EOF
}

if [ "$#" -eq 1 ] && [ "$1" = --help ]; then
  usage
  exit 0
fi
if [ "$#" -lt 4 ] || [ "$#" -gt 5 ] || [ -z "$2" ] || [ -z "$3" ] || [ -z "$4" ]; then
  usage >&2
  exit 2
fi
if [ ! -d "$1" ]; then
  printf 'error: config directory does not exist: %s\n' "$1" >&2
  exit 2
fi
if [ "$3" = default ] && [ -z "${5:-}" ]; then
  printf 'error: the default model requires a T3 project id\n' >&2
  exit 2
fi

FM_CONFIG_OVERRIDE=$1
# shellcheck source=bin/fm-backend.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/fm-backend.sh"
fm_backend_validate_harness t3code "$2" || exit 1
fm_backend_t3code_tool_check || exit 1
status=$(fm_backend_t3code_mcp status) || exit $?
if ! version=$(printf '%s' "$status" | fm_backend_t3code_json_get serverVersion) ||
  ! environment=$(printf '%s' "$status" | fm_backend_t3code_json_get environmentId) ||
  ! access=$(printf '%s' "$status" | fm_backend_t3code_json_get access); then
  printf 'error: T3 status lacked a server version, environment id, or credential access mode\n' >&2
  exit 1
fi
if [ "$access" != full-access ]; then
  printf 'error: the T3 credential must record full-access; see docs/t3code-backend.md for sign-in\n' >&2
  exit 1
fi
selection=$(fm_backend_t3code_model_selection "$2" "$3" "$4" "${5:-}") || exit $?
printf 'T3 %s environment %s, recorded access %s\n%s selection: %s\n' "$version" "$environment" "$access" "$2" "$selection"
