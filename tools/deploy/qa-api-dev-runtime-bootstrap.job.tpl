{{/* Copied only into the dev qa-api release. */}}
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ include "superchart.name" . }}-qa-runtime-bootstrap
  annotations:
    helm.sh/hook: pre-install,pre-upgrade
    helm.sh/hook-weight: "10"
    helm.sh/hook-delete-policy: before-hook-creation
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 600
  template:
    metadata:
      annotations:
        {{- toYaml .Values.qaApiBootstrapPodAnnotations | nindent 8 }}
    spec:
      restartPolicy: Never
      automountServiceAccountToken: {{ .Values.serviceAccount.automount }}
      serviceAccountName: {{ include "superchart.serviceAccountName" . }}
      imagePullSecrets:
        {{- toYaml .Values.imagePullSecrets | nindent 8 }}
      securityContext:
        {{- toYaml .Values.podSecurityContext | nindent 8 }}
      containers:
        - name: qa-runtime-bootstrap
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
          imagePullPolicy: {{ .Values.image.pullPolicy }}
          command: [node, /workspace/node_modules/tsx/dist/cli.mjs, --tsconfig, /workspace/tsconfig.base.json, /workspace/tools/deploy/dev-runtime-bootstrap.mts]
          securityContext:
            {{- toYaml .Values.securityContext | nindent 12 }}
          resources:
            {{- toYaml .Values.resources | nindent 12 }}
          env:
            - name: AWP_DEV_BOOTSTRAP_SSO_CIDRS
              value: {{ required "configMap.config.AWP_DEV_BOOTSTRAP_SSO_CIDRS" .Values.configMap.config.AWP_DEV_BOOTSTRAP_SSO_CIDRS | quote }}
            - name: AWP_RUNTIME_IMAGE_DIGEST
              value: {{ required "runtimeImageDigest" .Values.runtimeImageDigest | quote }}
            - name: AWP_ENVIRONMENT
              value: NON_PROD
            - name: AWP_SUPERADMIN_ENVIRONMENT
              value: dev
            - name: AWP_DEV_MATTERMOST_ENABLED
              value: {{ default "false" .Values.configMap.config.AWP_DEV_MATTERMOST_ENABLED | quote }}
            {{- if eq (default "" .Values.configMap.config.AWP_DEV_HERMES_MM_DM_PROBE_ENABLED) "true" }}
            - name: AWP_DEV_HERMES_MM_DM_PROBE_ENABLED
              value: "true"
            {{- end }}
            {{- if eq (default "" .Values.configMap.config.AWP_DEV_HERMES_MM_POLLING_ENABLED) "true" }}
            - name: AWP_DEV_HERMES_MM_POLLING_ENABLED
              value: "true"
            {{- end }}
            {{- if eq (default "" .Values.configMap.config.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED) "true" }}
            - name: AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED
              value: "true"
            {{- end }}
            {{- if eq (default "" .Values.configMap.config.AWP_DEV_HERMES_MM_AGENT_ENABLED) "true" }}
            - name: AWP_DEV_HERMES_MM_AGENT_ENABLED
              value: "true"
            {{- end }}
            {{- if eq (default "" .Values.configMap.config.AWP_DEV_MM_JIRA_CREATE_ENABLED) "true" }}
            - name: AWP_DEV_MM_JIRA_CREATE_ENABLED
              value: "true"
            {{- end }}
            {{- if eq (default "" .Values.configMap.config.AWP_DEV_MM_JIRA_ASSIGN_ENABLED) "true" }}
            - name: AWP_DEV_MM_JIRA_ASSIGN_ENABLED
              value: "true"
            {{- end }}
            {{- if eq (default "" .Values.configMap.config.AWP_DEV_HERMES_MM_CHAT_ENABLED) "true" }}
            - name: AWP_DEV_HERMES_MM_CHAT_ENABLED
              value: "true"
            {{- end }}
            - name: AWP_QA_WITHOUT_PROVIDERS_DEV
              value: "true"
            - name: AWP_DEV_BOOTSTRAP_VAULT_CIDRS
              value: {{ required "qaApiBootstrapVaultCidrs" .Values.qaApiBootstrapVaultCidrs | quote }}
            - name: AWP_WORKSPACE_CONFIG_PATH
              value: /vault/secrets/workspace_config
            - name: AWP_WORKSPACE_DATABASE_URL_FILE
              value: /vault/secrets/database_url
            - name: AWP_WORKSPACE_DATABASE_TLS
              value: disable
          volumeMounts:
            - name: tmp
              mountPath: /tmp
      volumes:
        - name: tmp
          emptyDir: {}
