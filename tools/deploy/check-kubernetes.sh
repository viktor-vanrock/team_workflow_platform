#!/bin/sh
# Run from the repository root. The supplied chart is copied, never modified.
set -eu
chart=${1:?Usage: sh tools/deploy/check-kubernetes.sh /path/to/helm-template}
check_dir=$(mktemp -d)
trap 'rm -rf "$check_dir"' EXIT
mkdir "$check_dir/chart"
cp "$chart/Chart.yaml" "$chart/values.yaml" "$check_dir/chart/"
cp -R "$chart/templates" "$check_dir/chart/"
helm lint "$check_dir/chart" -f envs/prod/hermes.yaml
helm template hermes "$check_dir/chart" -f envs/prod/hermes.yaml >/dev/null
cp tools/deploy/hermes-dev-config.tpl "$check_dir/chart/templates/hermes-dev-config.yaml"
checksum=$(sh tools/deploy/hermes-config-checksum.sh envs/dev/hermes.yaml)
helm lint "$check_dir/chart" -f envs/dev/hermes.yaml \
  --set-string "podAnnotations.awp\\.sberdevices\\.ru/hermes-config-checksum=$checksum"
helm template hermes "$check_dir/chart" -f envs/dev/hermes.yaml \
  --set-string "podAnnotations.awp\\.sberdevices\\.ru/hermes-config-checksum=$checksum" > "$check_dir/hermes.yaml"
helm template hermes "$check_dir/chart" -f envs/dev/hermes.yaml -f envs/dev/hermes-mm-classifier.yaml \
  --set-string "podAnnotations.awp\\.sberdevices\\.ru/hermes-config-checksum=$checksum" > "$check_dir/hermes-classifier.yaml"
grep -E 'AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: *["\047]?true' "$check_dir/hermes-classifier.yaml" >/dev/null
grep -E 'AWP_ENVIRONMENT: *["\047]?NON_PROD' "$check_dir/hermes-classifier.yaml" >/dev/null
grep -E 'AWP_SUPERADMIN_ENVIRONMENT: *["\047]?dev' "$check_dir/hermes-classifier.yaml" >/dev/null
helm template hermes "$check_dir/chart" -f envs/dev/hermes.yaml -f envs/dev/hermes-mm-classifier.yaml \
  --set-string "configMap.config.AWP_DEV_HERMES_MM_CHAT_ENABLED=true" \
  --set-string "podAnnotations.awp\\.sberdevices\\.ru/hermes-config-checksum=$checksum" > "$check_dir/hermes-chat.yaml"
grep -E 'AWP_DEV_HERMES_MM_CHAT_ENABLED: *["\047]?true' "$check_dir/hermes-chat.yaml" >/dev/null
if grep -F 'AWP_DEV_HERMES_MM_CHAT_ENABLED' "$check_dir/hermes.yaml" >/dev/null; then
  echo 'Hermes chat must be disabled by default' >&2
  exit 1
fi
awk -v checksum="$checksum" '
  function reset() { deployment=0; in_template=0; in_metadata=0; in_annotations=0; found_checksum=0; found_vault=0; found_hermes_token=0; found_model_token=0; found_mount=0; found_configmap=0; found_readonly=0 }
  function finish() { if (deployment && found_checksum && found_vault && found_hermes_token && found_model_token && found_mount && found_configmap && found_readonly) found=1 }
  /^---[[:space:]]*$/ { finish(); reset(); next }
  /^kind:[[:space:]]*Deployment[[:space:]]*$/ { deployment=1; next }
  deployment {
    line=$0; sub(/[^ ].*$/, "", line); indent=length(line)
    if (in_template && indent <= template_indent && $0 !~ /^[[:space:]]*$/) { in_template=0; in_metadata=0; in_annotations=0 }
    if (in_metadata && indent <= metadata_indent && $0 !~ /^[[:space:]]*$/) { in_metadata=0; in_annotations=0 }
    if (in_annotations && indent <= annotations_indent && $0 !~ /^[[:space:]]*$/) in_annotations=0
    if (!in_template && $0 ~ /^[[:space:]]+template:[[:space:]]*$/) { in_template=1; template_indent=indent; next }
    if (in_template && !in_metadata && $0 ~ /^[[:space:]]+metadata:[[:space:]]*$/) { in_metadata=1; metadata_indent=indent; next }
    if (in_metadata && !in_annotations && $0 ~ /^[[:space:]]+annotations:[[:space:]]*$/) { in_annotations=1; annotations_indent=indent; next }
    if (in_annotations && index($0, "awp.sberdevices.ru/hermes-config-checksum:") && index($0, checksum)) found_checksum=1
    if (in_annotations && index($0, "vault.hashicorp.com/agent-inject:") && index($0, "true")) found_vault=1
    if (in_annotations && index($0, "vault.hashicorp.com/agent-inject-template-hermes_token:")) found_hermes_token=1
    if (in_annotations && index($0, "vault.hashicorp.com/agent-inject-template-model_token:")) found_model_token=1
    if (in_template && $0 ~ /mountPath: *["\047]?\/etc\/awp\/hermes/) found_mount=1
    if (in_template && $0 ~ /name: *["\047]?hermes-dev-config/) found_configmap=1
    if (in_template && $0 ~ /readOnly: *true/) found_readonly=1
  }
  END { finish(); if (!found) { print "Hermes Deployment is missing config mount, checksum, or Vault annotations" > "/dev/stderr"; exit 1 } }
' "$check_dir/hermes.yaml"
grep -E 'AWP_HERMES_CONFIG_PATH: *["\047]?/etc/awp/hermes/config.json' "$check_dir/hermes.yaml" >/dev/null
if grep -E 'agent-inject-(secret|template)-config:' "$check_dir/hermes.yaml" >/dev/null; then
  echo "Hermes still injects CONFIG from Vault" >&2
  exit 1
fi
awk '
  /^---[[:space:]]*$/ { configmap=0; named=0; reading=0; next }
  /^kind:[[:space:]]*ConfigMap[[:space:]]*$/ { configmap=1; next }
  configmap && /^  name: *["\047]?hermes-dev-config["\047]?[[:space:]]*$/ { named=1; next }
  named && /^  config.json: \|-$/ { reading=1; next }
  reading && /^    / { if (lines++) printf "\n"; printf "%s", substr($0, 5); next }
  reading { reading=0 }
  END { if (!lines) exit 1 }
' "$check_dir/hermes.yaml" > "$check_dir/hermes-config.json"
rendered_checksum=$(sha256sum "$check_dir/hermes-config.json" | cut -d ' ' -f 1)
[ "$rendered_checksum" = "$checksum" ] || { echo "Hermes ConfigMap checksum mismatch" >&2; exit 1; }
sed 's/"modelTimeoutMs": 20000/"modelTimeoutMs": 19999/' envs/dev/hermes.yaml > "$check_dir/hermes-changed.yaml"
changed_checksum=$(sh tools/deploy/hermes-config-checksum.sh "$check_dir/hermes-changed.yaml")
[ "$changed_checksum" != "$checksum" ] || { echo "Hermes CONFIG change did not change checksum" >&2; exit 1; }
helm template hermes "$check_dir/chart" -f "$check_dir/hermes-changed.yaml" \
  --set-string "podAnnotations.awp\\.sberdevices\\.ru/hermes-config-checksum=$changed_checksum" > "$check_dir/hermes-changed-rendered.yaml"
grep -F "$changed_checksum" "$check_dir/hermes-changed-rendered.yaml" >/dev/null
rm "$check_dir/chart/templates/hermes-dev-config.yaml"
cp infra/deploy/workspace-bootstrap.job.tpl "$check_dir/chart/templates/workspace-bootstrap.yaml"
for values in envs/dev/workspace.yaml envs/prod/workspace.yaml; do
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
helm lint "$check_dir/chart" -f envs/dev/qa-api.yaml --set-string "runtimeImageDigest=$digest"
helm template qa-api "$check_dir/chart" -f envs/dev/qa-api.yaml \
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
for flags in true:false false:true false:false; do
  mm_enabled=${flags%:*}
  probe_enabled=${flags#*:}
  helm template qa-api "$check_dir/chart" -f envs/dev/qa-api.yaml \
    --show-only templates/qa-api-dev-runtime-bootstrap.yaml \
    --set-string "runtimeImageDigest=$digest" \
    --set-string "configMap.config.AWP_DEV_MATTERMOST_ENABLED=$mm_enabled" \
    --set-string "configMap.config.AWP_DEV_HERMES_MM_DM_PROBE_ENABLED=$probe_enabled" > "$check_dir/qa-api-bootstrap-flags.yaml"
  grep -A 1 -F -- '- name: AWP_DEV_MATTERMOST_ENABLED' "$check_dir/qa-api-bootstrap-flags.yaml" | grep -F "value: \"$mm_enabled\"" >/dev/null
  if [ "$probe_enabled" = true ]; then
    grep -A 1 -F -- '- name: AWP_DEV_HERMES_MM_DM_PROBE_ENABLED' "$check_dir/qa-api-bootstrap-flags.yaml" | grep -F 'value: "true"' >/dev/null
  elif grep -F -- '- name: AWP_DEV_HERMES_MM_DM_PROBE_ENABLED' "$check_dir/qa-api-bootstrap-flags.yaml" >/dev/null; then
    echo 'DM probe flag must be omitted when disabled' >&2
    exit 1
  fi
done
for classifier_enabled in true false; do
  helm template qa-api "$check_dir/chart" -f envs/dev/qa-api.yaml \
    --show-only templates/qa-api-dev-runtime-bootstrap.yaml \
    --set-string "runtimeImageDigest=$digest" \
    --set-string "configMap.config.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED=$classifier_enabled" > "$check_dir/qa-api-bootstrap-classifier.yaml"
  if [ "$classifier_enabled" = true ]; then
    grep -A 1 -F -- '- name: AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED' "$check_dir/qa-api-bootstrap-classifier.yaml" | grep -F 'value: "true"' >/dev/null
  elif grep -F -- '- name: AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED' "$check_dir/qa-api-bootstrap-classifier.yaml" >/dev/null; then
    echo 'Hermes classifier flag must be omitted when disabled' >&2
    exit 1
  fi
done
for chat_enabled in true false; do
  helm template qa-api "$check_dir/chart" -f envs/dev/qa-api.yaml \
    --show-only templates/qa-api-dev-runtime-bootstrap.yaml \
    --set-string "runtimeImageDigest=$digest" \
    --set-string "configMap.config.AWP_DEV_HERMES_MM_CHAT_ENABLED=$chat_enabled" > "$check_dir/qa-api-bootstrap-chat.yaml"
  if [ "$chat_enabled" = true ]; then
    grep -A 1 -F -- '- name: AWP_DEV_HERMES_MM_CHAT_ENABLED' "$check_dir/qa-api-bootstrap-chat.yaml" | grep -F 'value: "true"' >/dev/null
  elif grep -F -- '- name: AWP_DEV_HERMES_MM_CHAT_ENABLED' "$check_dir/qa-api-bootstrap-chat.yaml" >/dev/null; then
    echo 'Hermes chat flag must be omitted when disabled' >&2
    exit 1
  fi
done
for flag in AWP_DEV_HERMES_MM_AGENT_ENABLED AWP_DEV_MM_JIRA_CREATE_ENABLED AWP_DEV_MM_JIRA_ASSIGN_ENABLED; do
  if grep -F -- "- name: $flag" "$check_dir/qa-api.yaml" >/dev/null; then
    echo "$flag must be omitted from bootstrap by default" >&2
    exit 1
  fi
  for enabled in true false; do
    helm template qa-api "$check_dir/chart" -f envs/dev/qa-api.yaml \
      --show-only templates/qa-api-dev-runtime-bootstrap.yaml \
      --set-string "runtimeImageDigest=$digest" \
      --set-string "configMap.config.$flag=$enabled" > "$check_dir/qa-api-bootstrap-create-flags.yaml"
    if [ "$enabled" = true ]; then
      grep -A 1 -F -- "- name: $flag" "$check_dir/qa-api-bootstrap-create-flags.yaml" | grep -F 'value: "true"' >/dev/null
    elif grep -F -- "- name: $flag" "$check_dir/qa-api-bootstrap-create-flags.yaml" >/dev/null; then
      echo "$flag must be omitted from bootstrap when disabled" >&2
      exit 1
    fi
  done
done
grep -F 'name: AWP_WORKSPACE_CONFIG_PATH' "$check_dir/qa-api.yaml" >/dev/null
grep -F 'AWP_DEV_BOOTSTRAP_SSO_CIDRS' "$check_dir/qa-api.yaml" >/dev/null
grep -F "AWP_RUNTIME_IMAGE_DIGEST: \"$digest\"" "$check_dir/qa-api.yaml" >/dev/null
grep -F "value: \"$digest\"" "$check_dir/qa-api.yaml" >/dev/null
if grep -F 'runtime_image_digest' "$check_dir/qa-api.yaml" >/dev/null; then
  echo "qa-api still reads the image digest from Vault" >&2
  exit 1
fi
rm "$check_dir/chart/templates/qa-api-dev-runtime-bootstrap.yaml"
helm template worker "$check_dir/chart" -f envs/dev/worker.yaml \
  --set-string "configMap.config.AWP_RUNTIME_IMAGE_DIGEST=$digest" \
  --set-string "podAnnotations.awp\\.sberdevices\\.ru/image-digest=$digest" > "$check_dir/worker.yaml"
check_pod_annotations "$check_dir/worker.yaml"
helm template worker "$check_dir/chart" -f envs/dev/worker.yaml -f envs/dev/worker-hermes-classifier.yaml \
  --set-string "configMap.config.AWP_RUNTIME_IMAGE_DIGEST=$digest" \
  --set-string "podAnnotations.awp\\.sberdevices\\.ru/image-digest=$digest" > "$check_dir/worker-hermes.yaml"
grep -E 'AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: *["\047]?true' "$check_dir/worker-hermes.yaml" >/dev/null
grep -E 'AWP_HERMES_TOKEN_PATH: *["\047]?/vault/secrets/hermes_token' "$check_dir/worker-hermes.yaml" >/dev/null
grep -F 'vault.hashicorp.com/agent-inject-template-hermes_token:' "$check_dir/worker-hermes.yaml" >/dev/null
helm template worker "$check_dir/chart" -f envs/dev/worker.yaml -f envs/dev/worker-hermes-classifier.yaml \
  --set-string "configMap.config.AWP_DEV_HERMES_MM_CHAT_ENABLED=true" \
  --set-string "configMap.config.AWP_RUNTIME_IMAGE_DIGEST=$digest" \
  --set-string "podAnnotations.awp\\.sberdevices\\.ru/image-digest=$digest" > "$check_dir/worker-chat.yaml"
grep -E 'AWP_DEV_HERMES_MM_CHAT_ENABLED: *["\047]?true' "$check_dir/worker-chat.yaml" >/dev/null
for enabled in true false; do
  helm template worker "$check_dir/chart" -f envs/dev/worker.yaml \
    --set-string "configMap.config.AWP_DEV_MM_JIRA_ASSIGN_ENABLED=$enabled" \
    --set-string "configMap.config.AWP_RUNTIME_IMAGE_DIGEST=$digest" \
    --set-string "podAnnotations.awp\\.sberdevices\\.ru/image-digest=$digest" > "$check_dir/worker-assign.yaml"
  grep -E "AWP_DEV_MM_JIRA_ASSIGN_ENABLED: *[\"\047]?$enabled" "$check_dir/worker-assign.yaml" >/dev/null
done
if grep -F 'AWP_DEV_MM_JIRA_ASSIGN_ENABLED' "$check_dir/worker.yaml" >/dev/null; then
  echo 'worker Jira assignment must be disabled by default' >&2
  exit 1
fi
helm template worker "$check_dir/chart" -f envs/dev/worker.yaml \
  --set-string "configMap.config.AWP_DEV_JIRA_STATUS_REFRESH_ENABLED=true" \
  --set-string "configMap.config.AWP_RUNTIME_IMAGE_DIGEST=$digest" \
  --set-string "podAnnotations.awp\\.sberdevices\\.ru/image-digest=$digest" > "$check_dir/worker-jira-refresh.yaml"
grep -E 'AWP_DEV_JIRA_STATUS_REFRESH_ENABLED: *["\047]?true' "$check_dir/worker-jira-refresh.yaml" >/dev/null
if grep -F 'AWP_DEV_JIRA_STATUS_REFRESH_ENABLED' "$check_dir/worker.yaml" >/dev/null; then
  echo 'Jira status refresh must be disabled by default' >&2
  exit 1
fi
if grep -F 'AWP_DEV_HERMES_MM_CHAT_ENABLED' "$check_dir/worker.yaml" >/dev/null; then
  echo 'worker chat must be disabled by default' >&2
  exit 1
fi
grep -F "AWP_RUNTIME_IMAGE_DIGEST: \"$digest\"" "$check_dir/worker.yaml" >/dev/null
if grep -F 'runtime_image_digest' "$check_dir/worker.yaml" >/dev/null; then
  echo "worker still reads the image digest from Vault" >&2
  exit 1
fi

# The worker consumes the qa-api publication and must not render a publication hook or Vault config.
if grep -E 'agent-inject-(secret|template)-(deployment_config|runtime_bootstrap|corporate_vault_config|workspace_config|identity_issuer|identity_audience)|AWP_DEPLOYMENT_CONFIG|RUNTIME_BOOTSTRAP_CONFIG|CORPORATE_VAULT_CONFIG|name: .*runtime-bootstrap' "$check_dir/worker.yaml" >/dev/null; then
  echo "worker still renders a bootstrap hook or Vault-backed configuration" >&2
  grep -nE 'agent-inject-(secret|template)-(deployment_config|runtime_bootstrap|corporate_vault_config|workspace_config|identity_issuer|identity_audience)|AWP_DEPLOYMENT_CONFIG|RUNTIME_BOOTSTRAP_CONFIG|CORPORATE_VAULT_CONFIG|name: .*runtime-bootstrap' "$check_dir/worker.yaml" | sed -E 's/:.*/: matching line withheld/' >&2
  grep -oE 'agent-inject-(secret|template)-(deployment_config|runtime_bootstrap|corporate_vault_config|workspace_config|identity_issuer|identity_audience)|AWP_DEPLOYMENT_CONFIG|RUNTIME_BOOTSTRAP_CONFIG|CORPORATE_VAULT_CONFIG' "$check_dir/worker.yaml" | sort -u >&2 || true
  if grep -E 'name: .*runtime-bootstrap' "$check_dir/worker.yaml" >/dev/null; then
    echo "worker rendered a resource or container name containing runtime-bootstrap" >&2
    grep -oE 'name:[[:space:]]*"?[a-zA-Z0-9._-]*runtime-bootstrap[a-zA-Z0-9._-]*' "$check_dir/worker.yaml" | sort -u >&2 || true
  fi
  exit 1
fi
grep -E 'AWP_ENVIRONMENT: *["\047]?NON_PROD' "$check_dir/worker.yaml" >/dev/null
grep -E 'AWP_SUPERADMIN_ENVIRONMENT: *["\047]?dev' "$check_dir/worker.yaml" >/dev/null
grep -E 'AWP_DEV_WORKER_CONFIG_SOURCE: *["\047]?DB' "$check_dir/worker.yaml" >/dev/null
