#!/usr/bin/env bash

# Publish the packaged adapter tarball to the release hosting service. Runs in
# the tag-triggered release workflow (`id-token: write`); the service trusts only
# that workflow on refs/tags/<tag>. Re-running the failed job is the retry path.
#
# Usage: scripts/publish-release.sh <version-tag>
# Requires the GitHub Actions OIDC environment.

set -euo pipefail

readonly RELEASE_TAG_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
readonly PRODUCT="pi-acp"
readonly BINARY="pi-acp"
readonly TARGET="x86_64-unknown-linux-gnu"
readonly RUNTIME_PROFILE="sprite-v1"
readonly OIDC_AUDIENCE="releases.atrium.cloud"
readonly PUBLISH_BASE_URL="https://releases.atrium.cloud"
readonly DIST_DIR="dist"
readonly ALREADY_PUBLISHED_MESSAGE="this product version is already published"

log() { printf 'publish-release: %s\n' "$*" >&2; }
fail() { printf 'publish-release: error: %s\n' "$*" >&2; exit 1; }

# Tokens and presigned URLs reach curl as config lines on stdin, never as argv.
request() {
    curl --fail-with-body --silent --show-error --config - "$@"
}

mint_token() {
    local response curl_status=0
    response="$(
        printf 'url = "%s&audience=%s"\nheader = "Authorization: bearer %s"\n' \
            "$ACTIONS_ID_TOKEN_REQUEST_URL" "$OIDC_AUDIENCE" "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
            | request
    )" || curl_status=$?
    # Only an HTTP-error body (curl exit 22) is safe to print; any other failure
    # may leave a truncated, unmasked token in $response.
    if [[ "$curl_status" -eq 22 ]]; then
        fail "OIDC token request was rejected: $response"
    elif [[ "$curl_status" -ne 0 ]]; then
        fail "OIDC token request failed (curl exit $curl_status)"
    fi
    jq --exit-status --raw-output '.value' <<<"$response" || fail "OIDC token response was not understood"
}

[[ "$#" -eq 1 ]] || fail "usage: scripts/publish-release.sh <version-tag>"
version_tag="$1"
[[ "$version_tag" =~ $RELEASE_TAG_RE ]] \
    || fail "version tag must be a canonical vMAJOR.MINOR.PATCH tag, got: $version_tag"
[[ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" && -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]] \
    || fail "GitHub OIDC environment is missing; the job needs 'id-token: write' permission"
command -v jq >/dev/null 2>&1 || fail "jq is required"

archive="${BINARY}-${version_tag}-${TARGET}.tar.gz"
file="${DIST_DIR}/${archive}"
# The tarball is named from package.json, so a missing file means the tag and the package version disagree.
[[ -f "$file" ]] || fail "archive not found: $file"
byte_size="$(wc -c <"$file" | tr -d '[:space:]')"
sha256="$(sha256sum "$file")"
sha256="${sha256%% *}"

body="$(
    jq --null-input --compact-output \
        --arg product "$PRODUCT" --arg version "$version_tag" --arg runtime_profile "$RUNTIME_PROFILE" \
        --arg binary "$BINARY" --arg target "$TARGET" --arg archive "$archive" \
        --arg sha256 "$sha256" --argjson byte_size "$byte_size" \
        '{product: $product, version: $version, runtime_profile: $runtime_profile,
          artifacts: [{binary: $binary, target: $target, archive: $archive, byte_size: $byte_size, sha256: $sha256}]}'
)"

log "initiating publication of $PRODUCT $version_tag"
token="$(mint_token)"
printf '::add-mask::%s\n' "$token"
initiate_status=0
response="$(
    printf 'url = "%s/v1/publishes"\nheader = "Authorization: Bearer %s"\n' "$PUBLISH_BASE_URL" "$token" \
        | request --request POST --header 'Content-Type: application/json' --data "$body"
)" || initiate_status=$?
if [[ "$initiate_status" -ne 0 ]]; then
    # A rerun after a committed publication is refused with this message; the release already exists.
    if jq --exit-status --arg message "$ALREADY_PUBLISHED_MESSAGE" '.error.message? == $message' \
        <<<"$response" >/dev/null 2>&1; then
        log "$PRODUCT $version_tag is already published; nothing to do"
        exit 0
    fi
    fail "publish initiation was rejected: $response"
fi

# Never echo the initiation response: its presigned upload URL is a bearer credential.
publish_id="$(jq --exit-status --raw-output '.publish_id' <<<"$response")" \
    || fail "publish initiation response is missing publish_id"
state="$(jq --exit-status --raw-output '.state' <<<"$response")" \
    || fail "publish initiation response is missing state"

if [[ "$state" == "pending" ]]; then
    jq --exit-status --arg archive "$archive" '.uploads | length == 1 and .[0].archive == $archive' <<<"$response" >/dev/null \
        || fail "publish initiation response does not carry exactly one upload for $archive"
    # The presigned PUT is bound to the declared size and checksum; send the issued headers exactly.
    upload_config="$(
        jq --exit-status --raw-output \
            '.uploads[0] | (.headers | to_entries[] | "header = \"\(.key): \(.value)\""), "url = \"\(.url)\""' \
            <<<"$response"
    )" || fail "upload entry for $archive is malformed"
    [[ "$upload_config" == header* ]] || fail "upload entry for $archive carries no headers"
    log "uploading $archive"
    upload_response="$(
        printf '%s\n' "$upload_config" | request --request PUT --data-binary "@$file"
    )" || fail "upload failed for $archive: $upload_response"
elif [[ "$state" == "published" ]]; then
    log "publication $publish_id is already published; skipping the upload"
else
    fail "unexpected publication state: $state"
fi

# The upload may outlive the first token, so mint a fresh one for finalization.
token="$(mint_token)"
printf '::add-mask::%s\n' "$token"
log "finalizing publication $publish_id"
finalize="$(
    printf 'url = "%s/v1/publishes/%s/finalize"\nheader = "Authorization: Bearer %s"\n' \
        "$PUBLISH_BASE_URL" "$publish_id" "$token" \
        | request --request POST
)" || fail "publication finalization failed: $finalize"

jq --exit-status --raw-output \
    '"published \(.product) \(.version): release_id=\(.release_id) advanced_latest=\(.advanced_latest)"' \
    <<<"$finalize" >&2 || fail "finalization response was not understood: $finalize"
