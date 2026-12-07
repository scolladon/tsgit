#!/bin/bash
# PreToolUse hook: validate kebab-case naming for new .ts files in src/ and test/
# Blocks file creation if naming convention is violated

set -euo pipefail

FILE_PATH=$(jq -r '.tool_input.file_path // empty')

if [[ -z "$FILE_PATH" ]]; then
  exit 0
fi

if [[ "$FILE_PATH" != *.ts ]]; then
  exit 0
fi

# Only validate src/ and test/ files
if [[ "$FILE_PATH" != */src/* ]] && [[ "$FILE_PATH" != */test/* ]]; then
  exit 0
fi

BASENAME=$(basename "$FILE_PATH")

# Dotted segments are allowed (a.properties.test.ts, index.node.ts), each in
# kebab case: lowercase letters, digits and hyphens, starting with a letter.
if [[ ! "${BASENAME%.ts}" =~ ^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$ ]]; then
  {
    echo "BLOCKED: File '$BASENAME' violates kebab-case naming convention."
    echo "Expected: lowercase letters, digits, and hyphens (e.g., 'read-object.ts')"
    echo "Got: '$BASENAME'"
  } >&2
  exit 2
fi
