apiVersion: v1
kind: ConfigMap
metadata:
  name: hermes-dev-config
data:
  config.json: |-
{{ required "hermesConfig is required" .Values.hermesConfig | indent 4 }}
