#!/bin/sh
# Run from the repository root. The supplied chart is copied, never modified.
set -eu
chart=${1:?Usage: sh tools/deploy/check-kubernetes.sh /path/to/helm-template}
check_dir=$(mktemp -d)
trap 'rm -rf "$check_dir"' EXIT
mkdir "$check_dir/chart"
cp "$chart/Chart.yaml" "$chart/values.yaml" "$check_dir/chart/"
cp -R "$chart/templates" "$check_dir/chart/"
for values in envs/hermes-advosd-dev.yaml envs/hermes-advosp-prod.yaml; do
  helm lint "$check_dir/chart" -f "$values"
  helm template hermes "$check_dir/chart" -f "$values" >/dev/null
done
cp infra/deploy/workspace-bootstrap.job.tpl "$check_dir/chart/templates/workspace-bootstrap.yaml"
for values in envs/workspace-advosd-dev.yaml envs/workspace-advosp-prod.yaml; do
  helm lint "$check_dir/chart" -f "$values"
  helm template workspace "$check_dir/chart" -f "$values" \
    --set-string ingress.route.host=awp.example.internal >/dev/null
done
rm "$check_dir/chart/templates/workspace-bootstrap.yaml"
cp tools/deploy/qa-api-dev-runtime-bootstrap.job.tpl "$check_dir/chart/templates/qa-api-dev-runtime-bootstrap.yaml"
digest=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
helm lint "$check_dir/chart" -f envs/qa-api-advosd-dev.yaml --set-string "runtimeImageDigest=$digest"
helm template qa-api "$check_dir/chart" -f envs/qa-api-advosd-dev.yaml \
  --set-string "runtimeImageDigest=$digest" \
  --set-string "configMap.config.AWP_RUNTIME_IMAGE_DIGEST=$digest" > "$check_dir/qa-api.yaml"
grep -F 'helm.sh/hook: pre-install,pre-upgrade' "$check_dir/qa-api.yaml" >/dev/null
grep -F 'name: qa-runtime-bootstrap' "$check_dir/qa-api.yaml" >/dev/null
grep -F 'name: AWP_QA_WITHOUT_PROVIDERS_DEV' "$check_dir/qa-api.yaml" >/dev/null
grep -F 'name: AWP_WORKSPACE_CONFIG_PATH' "$check_dir/qa-api.yaml" >/dev/null
grep -F 'AWP_DEV_BOOTSTRAP_SSO_CIDRS' "$check_dir/qa-api.yaml" >/dev/null
grep -F "AWP_RUNTIME_IMAGE_DIGEST: \"$digest\"" "$check_dir/qa-api.yaml" >/dev/null
grep -F "value: \"$digest\"" "$check_dir/qa-api.yaml" >/dev/null
if grep -F 'runtime_image_digest' "$check_dir/qa-api.yaml" >/dev/null; then
  echo "qa-api still reads the image digest from Vault" >&2
  exit 1
fi
rm "$check_dir/chart/templates/qa-api-dev-runtime-bootstrap.yaml"
helm template worker "$check_dir/chart" -f envs/worker-advosd-dev.yaml \
  --set-string "configMap.config.AWP_RUNTIME_IMAGE_DIGEST=$digest" > "$check_dir/worker.yaml"
grep -F "AWP_RUNTIME_IMAGE_DIGEST: \"$digest\"" "$check_dir/worker.yaml" >/dev/null
if grep -F 'runtime_image_digest' "$check_dir/worker.yaml" >/dev/null; then
  echo "worker still reads the image digest from Vault" >&2
  exit 1
fi
