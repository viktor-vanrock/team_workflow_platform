#!/bin/sh
set -eu

case "${1:-}" in
  worker|qa-api) ;;
  *) echo "ERROR: unsupported Mattermost creation component" >&2; exit 1 ;;
esac

case "${AWP_DEV_MM_JIRA_CREATE_ENABLED:-false}" in
  false) create_args='--set-string configMap.config.AWP_DEV_MM_JIRA_CREATE_ENABLED=false' ;;
  true)
    if [ "${AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED:-false}" != "true" ] ||
       [ "${AWP_DEV_HERMES_MM_CHAT_ENABLED:-false}" != "true" ] ||
       [ "${AWP_DEV_HERMES_MM_AGENT_ENABLED:-true}" != "true" ]; then
      echo "ERROR: Mattermost creation requires the Hermes classifier, chat and agent" >&2
      exit 1
    fi
    create_args='--set-string configMap.config.AWP_DEV_MM_JIRA_CREATE_ENABLED=true --set-string configMap.config.AWP_DEV_HERMES_MM_AGENT_ENABLED=true'
    ;;
  *) echo "ERROR: Mattermost creation flag must be true or false" >&2; exit 1 ;;
esac

case "${AWP_DEV_MM_JIRA_ASSIGN_ENABLED:-false}" in
  false) assign_args='--set-string configMap.config.AWP_DEV_MM_JIRA_ASSIGN_ENABLED=false' ;;
  true)
    if [ "${AWP_DEV_MM_JIRA_CREATE_ENABLED:-false}" != "true" ]; then
      echo "ERROR: Mattermost assignment requires Jira creation" >&2
      exit 1
    fi
    assign_args='--set-string configMap.config.AWP_DEV_MM_JIRA_ASSIGN_ENABLED=true'
    ;;
  *) echo "ERROR: Mattermost assignment flag must be true or false" >&2; exit 1 ;;
esac

printf '%s %s\n' "$create_args" "$assign_args"
