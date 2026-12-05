#!/usr/bin/env bash
# Runs every PR-blocking gate from this folder's README, in parallel.
# Keep this gate list in sync with the CI steps in ci.yml. Mutation
# testing is nightly only, so it is deliberately not here.
#
# The gate commands below are opaque strings that run_gates.sh evaluates
# at runtime; shellcheck sees them out of context here.
# shellcheck disable=SC2016,SC2027,SC2086,SC2154

# Requires node_modules. Run npm ci once first if it is missing.

set -u -o pipefail

log_dir="$(mktemp -d)"
trap 'rm -rf "$log_dir"' EXIT

names=()
cmds=()
add() {
	names+=("$1")
	cmds+=("$2")
}
add "format" "npm --prefix browser/glue run format:check"
add "types" "npm --prefix browser/glue run typecheck"
add "lint" "npm --prefix browser/glue run lint"
add "tests+coverage" "npm --prefix browser/glue test"
add "dependency-hygiene" "npm --prefix browser/glue run knip"
add "lockfile" "npm --prefix browser/glue run lint:lockfile"
add "dependency-graph" "npm --prefix browser/glue run lint:graph"

add "spell-check" "typos"
add "markdown-lint" "git ls-files -z --cached --others --exclude-standard -- '*.md' | xargs -0 -r markdownlint-cli2 --no-globs --"
add "link-check" "lychee --no-progress ."
add "secret-scan" "gitleaks detect --no-git --redact"
add "bidi-hygiene" "rc=0; grep -rPn \"[\\x{202A}-\\x{202E}\\x{2066}-\\x{2069}\\x{200B}-\\x{200F}\\x{2060}-\\x{2064}\\x{FEFF}\\x{00AD}\\x{180E}]\" --include='*.ts' --include='*.tsx' --include='*.js' --include='*.cjs' --include='*.mjs' --include='*.json' --include='*.md' --exclude-dir=node_modules --exclude-dir=coverage --exclude-dir=.git --exclude-dir=stryker-tmp --exclude-dir=mutants . || rc=\$?; test \"\$rc\" -eq 1"
add "duplication" "jscpd"
add "advisories" "osv-scanner scan -r ."
add "license-check" "./gates license-check"
add "shell-lint" 'git ls-files -z -- "*.sh" | xargs -0 -r shellcheck --'
add "shell-format" 'git ls-files -z -- "*.sh" | xargs -0 -r shfmt -d --'
add "workflow-yaml-lint" "yamllint ./.github/workflows/*.yml $(find . -mindepth 2 -maxdepth 2 \( -name 'ci.yml' -o -name 'mutation.yml' \) -not -path './.github/*' | tr '\n' ' ')"
add "workflow-lint" "actionlint ./.github/workflows/*.yml $(find . -mindepth 2 -maxdepth 2 \( -name 'ci.yml' -o -name 'mutation.yml' \) -not -path './.github/*' | tr '\n' ' ')"
for i in "${!names[@]}"; do
	name="${names[$i]}"
	cmd="${cmds[$i]}"
	(
		if eval "$cmd" >"$log_dir/$name.log" 2>&1; then
			echo "PASS  $name" >"$log_dir/$name.status"
		else
			echo "FAIL  $name" >"$log_dir/$name.status"
			printf '%s\n' "--- $name output ---" >>"$log_dir/failures.log"
			cat "$log_dir/$name.log" >>"$log_dir/failures.log"
		fi
	) &
done
wait

cat "$log_dir"/*.status 2>/dev/null
if [ -f "$log_dir/failures.log" ]; then
	echo "=== failing gate output ==="
	cat "$log_dir/failures.log"
	exit 1
fi
echo "all gates pass"
