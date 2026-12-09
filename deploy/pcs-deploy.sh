#!/usr/bin/env bash
# Deploys one commit on the server. The CI deploy key may run only this script: its line in
# ~deploy/.ssh/authorized_keys is
#   command="/usr/local/bin/pcs-deploy",restrict ssh-ed25519 AAAA... pcs-ci-deploy
# Install or update it with: sudo install -m 755 deploy/pcs-deploy.sh /usr/local/bin/pcs-deploy
#
# Input:  SSH_ORIGINAL_COMMAND="deploy <40-char commit sha> <github user>"
#         stdin: a token that can read the images on ghcr.io (the workflow's GITHUB_TOKEN)
# Effect: check out that commit (for compose.prod.yml), pull its images, run migrations, restart.
set -euo pipefail

APP_DIR=${APP_DIR:-/opt/pcs}
REGISTRY=ghcr.io/princekk122/parking-citation-system

read -r action sha user extra <<< "${SSH_ORIGINAL_COMMAND:-}"
if [[ "${action:-}" != deploy || ! "${sha:-}" =~ ^[0-9a-f]{40}$ \
  || ! "${user:-}" =~ ^[A-Za-z0-9-]{1,39}$ || -n "${extra:-}" ]]; then
  echo "usage: deploy <commit sha> <github user>" >&2
  exit 2
fi

cd "$APP_DIR"
# One deploy at a time.
exec 9> /tmp/pcs-deploy.lock
flock 9

git fetch --quiet origin
git checkout --quiet --detach "$sha"

# Point compose at this commit's images; everything else in .env.prod is left alone.
set_env() {
  if grep -q "^$1=" .env.prod; then sed -i "s|^$1=.*|$1=$2|" .env.prod; else echo "$1=$2" >> .env.prod; fi
}
set_env IMAGE_REGISTRY "$REGISTRY"
set_env IMAGE_TAG "$sha"

docker login ghcr.io --username "$user" --password-stdin > /dev/null
trap 'docker logout ghcr.io > /dev/null 2>&1 || true' EXIT

compose=(docker compose -f compose.prod.yml --env-file .env.prod)
"${compose[@]}" pull --quiet
# The migrate service runs first; the API and worker wait for it to succeed.
"${compose[@]}" up -d --wait --no-build --remove-orphans
docker image prune -f > /dev/null
echo "deployed $sha"
