#!/bin/sh
set -eu

case "${1:-}" in
  worker|qa-api) ;;
  *) echo "ERROR: unsupported Mattermost creation component" >&2; exit 1 ;;
esac

case "${AWP_DEV_MM_JIRA_CREATE_ENABLED:-false}" in
  false) printf '%s\n' '--set-string configMap.config.AWP_DEV_MM_JIRA_CREATE_ENABLED=false' ;;
  true)
    if [ "${AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED:-false}" != "true" ] ||
       [ "${AWP_DEV_HERMES_MM_CHAT_ENABLED:-false}" != "true" ] ||
       [ "${AWP_DEV_HERMES_MM_AGENT_ENABLED:-true}" != "true" ]; then
      echo "ERROR: Mattermost creation requires the Hermes classifier, chat and agent" >&2
      exit 1
    fi
    printf '%s\n' '--set-string configMap.config.AWP_DEV_MM_JIRA_CREATE_ENABLED=true --set-string configMap.config.AWP_DEV_HERMES_MM_AGENT_ENABLED=true'
    ;;
  *) echo "ERROR: Mattermost creation flag must be true or false" >&2; exit 1 ;;
esac
