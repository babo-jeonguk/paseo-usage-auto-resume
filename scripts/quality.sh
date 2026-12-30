#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tools="$PWD/.cache/quality"
case "${1:-}" in
  install|setup)
    python3 -m pip install --disable-pip-version-check --upgrade --target "$tools" \
      pre-commit==4.7.0 pre-commit-hooks==6.0.0 typos==1.53.0 zizmor==1.33.1
    if [[ "$1" == setup ]]; then
      git config --local core.hooksPath .githooks
    fi
    ;;
  run)
    shift
    if [[ ! -x "$tools/bin/pre-commit" ]]; then
      echo "Run npm run setup:hooks to install the quality tools." >&2
      exit 1
    fi
    export PATH="$tools/bin:$PWD/node_modules/.bin:$PATH"
    export PYTHONPATH="$tools"
    if [[ ${1:-} == --all-files ]]; then
      git ls-files -z --cached --others --exclude-standard | xargs -0 pre-commit run --files
    else
      exec pre-commit run "$@"
    fi
    ;;
  *) echo "usage: quality.sh setup|install|run [pre-commit options]" >&2; exit 2 ;;
esac
