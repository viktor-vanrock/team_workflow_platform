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
check_pod_annotations() {
  awk -v digest="$digest" '
    function reset() { deployment=0; in_template=0; in_metadata=0; in_annotations=0; found_digest=0; found_vault=0; found_vault_template=0 }
    function finish() { if (deployment && found_digest && found_vault && found_vault_template) found=1 }
    /^---[[:space:]]*$/ { finish(); reset(); next }
    /^kind:[[:space:]]*Deployment[[:space:]]*$/ { deployment=1; next }
    deployment {
      line=$0
      sub(/[^ ].*$/, "", line)
      indent=length(line)
      if (in_template && indent <= template_indent && $0 !~ /^[[:space:]]*$/) { in_template=0; in_metadata=0; in_annotations=0 }
      if (in_metadata && indent <= metadata_indent && $0 !~ /^[[:space:]]*$/) { in_metadata=0; in_annotations=0 }
      if (in_annotations && indent <= annotations_indent && $0 !~ /^[[:space:]]*$/) in_annotations=0
      if (!in_template && $0 ~ /^[[:space:]]+template:[[:space:]]*$/) { in_template=1; template_indent=indent; next }
      if (in_template && !in_metadata && $0 ~ /^[[:space:]]+metadata:[[:space:]]*$/) { in_metadata=1; metadata_indent=indent; next }
      if (in_metadata && !in_annotations && $0 ~ /^[[:space:]]+annotations:[[:space:]]*$/) { in_annotations=1; annotations_indent=indent; next }
      if (in_annotations && index($0, "awp.sberdevices.ru/image-digest:") && index($0, digest)) found_digest=1
      if (in_annotations && index($0, "vault.hashicorp.com/agent-inject:") && index($0, "true")) found_vault=1
      if (in_annotations && index($0, "vault.hashicorp.com/agent-inject-template-database_url:")) found_vault_template=1
    }
    END { finish(); if (!found) { print "Deployment pod annotations must include image digest and Vault annotations" > "/dev/stderr"; exit 1 } }
  ' "$1"
}
helm lint "$check_dir/chart" -f envs/qa-api-advosd-dev.yaml --set-string "runtimeImageDigest=$digest"
helm template qa-api "$check_dir/chart" -f envs/qa-api-advosd-dev.yaml \
  --set-string "runtimeImageDigest=$digest" \
  --set-string "configMap.config.AWP_RUNTIME_IMAGE_DIGEST=$digest" \
  --set-string "podAnnotations.awp\\.sberdevices\\.ru/image-digest=$digest" > "$check_dir/qa-api.yaml"
check_pod_annotations "$check_dir/qa-api.yaml"
if grep -E 'agent-inject-(secret|template)-(deployment_config|qa_config|agent_config)|AWP_DEPLOYMENT_CONFIG|AWP_CORPORATE_(QA|AGENT)_CONFIG_PATH' "$check_dir/qa-api.yaml" >/dev/null; then
  echo "qa-api still injects a DB-backed configuration from Vault" >&2
  exit 1
fi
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
  --set-string "configMap.config.AWP_RUNTIME_IMAGE_DIGEST=$digest" \
  --set-string "podAnnotations.awp\\.sberdevices\\.ru/image-digest=$digest" > "$check_dir/worker.yaml"
check_pod_annotations "$check_dir/worker.yaml"
grep -F "AWP_RUNTIME_IMAGE_DIGEST: \"$digest\"" "$check_dir/worker.yaml" >/dev/null
if grep -F 'runtime_image_digest' "$check_dir/worker.yaml" >/dev/null; then
  echo "worker still reads the image digest from Vault" >&2
  exit 1
fi
