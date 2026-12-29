#!/bin/sh
set -u

namespace=d-rndml-infra
hosts=${DIAG_HOSTS:-llm-router-dev.apps.advosd.sberdevices.ru}

mask_sensitive_lines() {
  awk '
    {
      check = $0
      gsub(/detail=DENY_SECRET_(UNAVAILABLE|POLICY)([^A-Z0-9_]|$)/, "detail=SAFE ", check)
      if (tolower(check) ~ /bearer|token|password|postgres(ql)?:\/\/|cookie|authorization|header|database_url|session_keys|secret|api[_-]?key|private[_-]?key/ || $0 ~ /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/ || $0 ~ /[[:alnum:]_.%+-]+@[[:alnum:].-]+/) {
        print "[REDACTED sensitive line]"
      } else {
        print
      }
    }
  '
}

worker_logs() {
  mask_sensitive_lines | awk '
    function timeprefix() {
      if (match($0, /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z/)) return substr($0, RSTART, RLENGTH) " "
      return ""
    }
    function field(kind, value) {
      if (kind == "reason") {
        if (!match($0, /reasonCode[[:space:]]*=[[:space:]]*[[:alnum:]_.-]+|"reasonCode"[[:space:]]*:[[:space:]]*"[[:alnum:]_.-]+"/)) return ""
      } else {
        if (!match($0, /code[[:space:]]*=[[:space:]]*[[:alnum:]_.-]+|"code"[[:space:]]*:[[:space:]]*"[[:alnum:]_.-]+"/)) return ""
      }
      value = substr($0, RSTART, RLENGTH)
      sub(/^.*[=:][[:space:]]*"?/, "", value)
      sub(/"$/, "", value)
      return value
    }
    function top(label, counts, copy, name, best, position) {
      for (name in counts) copy[name] = counts[name]
      for (position = 0; position < 10; position++) {
        best = ""
        for (name in copy)
          if (best == "" || copy[name] > copy[best] || (copy[name] == copy[best] && name < best)) best = name
        if (best == "") break
        printf "%s %s count=%d\n", label, best, copy[best]
        delete copy[best]
      }
    }
    function createField(line, name, value) {
      if (!match(line, "(^| )" name "=[A-Za-z0-9_]+")) return "UNKNOWN"
      value = substr(line, RSTART, RLENGTH)
      sub(/^.*=/, "", value)
      return value
    }
    function countCreate(line, stage, category, detail, sent, response, suffix, key) {
      stage = createField(line, "stage")
      category = createField(line, "category")
      detail = createField(line, "detail")
      sent = createField(line, "post_sent")
      response = createField(line, "responseReceived")
      suffix = createField(line, "draftSuffix")
      key = "stage=" stage " category=" category " detail=" detail " post_sent=" sent " responseReceived=" response
      createCounts[key]++
      if (sent == "true" && suffix != "UNKNOWN" && !(suffix in createDrafts)) {
        createDrafts[suffix] = 1
        print line
      }
    }
    BEGIN {
      leaseField = "( leaseRemainingMs=(unknown|0|[1-9][0-9]*000))?"
      httpFields = "(leaseRemainingMs=(unknown|0|[1-9][0-9]*000) )?responseReceived=(true|false) httpStatus=(0|[1-5][0-9][0-9]) bodyBytes=[0-9]+( elapsedMs=(0|[1-9][0-9]*00))? reauthAfterResponse=(allowed|denied|not_reached) parsed=(ok|fail) hasId=(true|false)( detail=(DENY_GUARD_DEPLOYMENT_STALE|DENY_GUARD_ONBOARDING_VERSION|DENY_GUARD_FENCE|DENY_BINDING_CHAIN|DENY_NETWORK_POLICY|DENY_SECRET_UNAVAILABLE|DENY_SECRET_POLICY|DENY_TIMEOUT|DENY_TLS|DENY_OTHER))?"
      split("PILOT_CONTEXT_REQUIRED PILOT_ACCESS_REVOKED PILOT_EFFECT_FENCED PILOT_WINDOW_CLOSED PILOT_PIN_CONFLICT PILOT_COHORT_DENIED PILOT_PURPOSE_DENIED PILOT_COMMAND_ADMISSION_CONFLICT PROJECT_EFFECT_SCOPE_DENIED PROJECT_EFFECTS_SUSPENDED PROJECT_EFFECT_ONBOARDING_VERSION_CONFLICT CORPORATE_JIRA_BINDING_REQUIRED CORPORATE_JIRA_CONFIGURATION_CONFLICT CORPORATE_JIRA_LEASE_REQUIRED COMMAND_EXECUTION_FENCE_REJECTED COMMAND_CONFIRMATION_STATE_CONFLICT COMMAND_OUTBOX_STATE_CONFLICT COMMAND_DELIVERY_STATE_CONFLICT JIRA_EFFECT_FENCE_REJECTED JIRA_EFFECT_LEASE_CONFLICT JIRA_EFFECT_STATE_CONFLICT JIRA_EFFECT_AMBIGUOUS JIRA_EFFECT_FAILED_FINAL JIRA_EFFECT_EXTERNAL_ID_CONFLICT JIRA_EFFECT_EXTERNAL_OBSERVATION_CONFLICT JIRA_EFFECT_CONFIRMATION_CONFLICT JIRA_DRAFT_CREATE_AMBIGUOUS DENIED CONFIRMED UNEXPECTED_FAILURE STARTUP_FAILED DEFERRED OTHER", reasonList, " ")
      for (position in reasonList) reasons[reasonList[position]] = 1
      split("DEPLOYMENT_RUNTIME_STOPPED DEPLOYMENT_STARTUP_REQUIRED DEPLOYMENT_PEER_MISSING DEPLOYMENT_LEASE_EXPIRED DEPLOYMENT_DIGEST_MISMATCH DEPLOYMENT_REVISION_STALE DEPLOYMENT_SCOPE_DENIED DEPLOYMENT_INPUT_UNAVAILABLE DEPLOYMENT_NETWORK_DENIED DEPLOYMENT_REGISTRATION_LIMIT CORPORATE_WORKER_GUARD_UNINITIALIZED CORPORATE_WORKER_COMMAND_CONTEXT_INVALID CORPORATE_WORKER_COMMAND_CONTEXT_NESTED JIRA_EFFECT_IDENTITY_CONFLICT JIRA_EFFECT_NOT_FOUND JIRA_EFFECT_LOOKUP_CONFLICT JIRA_EFFECT_CLAIM_INVALID JIRA_EFFECT_LEASE_INVALID JIRA_EFFECT_MARKER_IDENTITY_MISMATCH JIRA_REQUEST_SCOPE_MISMATCH JIRA_REQUEST_OBSERVATION_ID_MISMATCH OTHER_ERROR OTHER_TYPE_ERROR OTHER_RANGE_ERROR OTHER_SYNTAX_ERROR", extraReasons, " ")
      for (position in extraReasons) reasons[extraReasons[position]] = 1
      split("JIRA_CREATED POST_ID_RECEIVED POST_ID_RECORDED RECORD_CREATED_FAILED READ_BACK_STARTED READ_BACK_SUCCEEDED READ_BACK_FAILED MATERIALIZATION_STARTED MATERIALIZATION_SUCCEEDED MATERIALIZATION_FAILED LEASE_EXPIRED FENCE_REJECTED REPORT_INVALID BINDING_INVALID CONFIGURATION_INVALID CONFIGURATION_CHANGED PROVIDER_UNAVAILABLE FAILED REQUEST_INVALID INITIATOR_DENIED TARGET_INVALID PROVIDER_AUTHORITY_DENIED PROVIDER_DEADLINE PROVIDER_FAILED JIRA_EFFECT_AMBIGUOUS JIRA_EFFECT_MANUAL_REVIEW_REQUIRED QA_JIRA_VALIDATION_EVIDENCE_PENDING QA_DRAFT_DEFINITION_OUTDATED QA_DRAFT_CREATE_IDENTITY_CONFLICT IDEMPOTENCY_KEY_CONFLICT QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED HTTP_409", codeList, " ")
      for (position in codeList) codes[codeList[position]] = 1
      codes["POST_FAILED"] = 1
      codes["CREATE_FAILED"] = 1
      split("CORPORATE_WORKER_DEV_FENCE_SCOPE_DENIED CORPORATE_WORKER_DEV_FENCE_RUNTIME_DENIED CORPORATE_WORKER_DEV_FENCE_DEPLOYMENT_DENIED CORPORATE_WORKER_DEV_FENCE_COHORT_NOT_FOUND CORPORATE_WORKER_DEV_FENCE_COHORT_PROOF_INVALID CORPORATE_WORKER_DEV_FENCE_COHORT_EXPIRED CORPORATE_WORKER_DEV_FENCE_COHORT_CONTENT_MISMATCH CORPORATE_WORKER_DEV_FENCE_ONBOARDING_NOT_ACTIVE CORPORATE_WORKER_DEV_FENCE_ONBOARDING_PIN_MISMATCH CORPORATE_WORKER_DEV_FENCE_MEMBER_DENIED CORPORATE_WORKER_DEV_FENCE_MULTIPLE_HEADS CORPORATE_WORKER_DEV_FENCE_PROOF_INVALID CORPORATE_WORKER_DEV_FENCE_STALE_DEPLOYMENT_REF CORPORATE_WORKER_DEV_FENCE_STALE_COHORT_REF CORPORATE_WORKER_DEV_FENCE_CONTENT_MISMATCH CORPORATE_WORKER_DEV_FENCE_SERVICE_DENIED CORPORATE_WORKER_DEV_REVISION_UNAVAILABLE CORPORATE_WORKER_DEV_DEPLOYMENT_NOT_FOUND CORPORATE_WORKER_DEV_DEPLOYMENT_AMBIGUOUS CORPORATE_WORKER_DEV_DEPLOYMENT_INVALID CORPORATE_WORKER_DEV_JIRA_BINDING_INVALID CORPORATE_WORKER_DEV_DIGEST_INVALID CORPORATE_WORKER_DEV_DATABASE_INVALID CORPORATE_WORKER_DEV_STARTUP_FAILED CORPORATE_WORKER_DEV_ENVIRONMENT_DENIED DEV_PILOT_FENCE_STALE_DEPLOYMENT_REF DEV_PILOT_FENCE_STALE_COHORT_REF", startupList, " ")
      for (position in startupList) startupMessages[startupList[position]] = 1
    }
    {
      lines++
      if ($0 == "[REDACTED sensitive line]") {
        redacted++
        messages["OTHER"]++
        next
      }
      timestamp = "unknown"
      if ($1 ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]([.][0-9]+)?Z$/) timestamp = $1
      reason = field("reason")
      if (reason != "") reasonCounts[reason in reasons ? reason : "OTHER"]++
      code = field("code")
      if (code != "" && $0 !~ /DEV_MM_NOTIFY|DEV_MM_POLL/) codeCounts[code in codes ? code : "OTHER"]++
      startupMessage = ""
      if (match($0, /CORPORATE_WORKER_DEV_[A-Z_]+|DEV_PILOT_FENCE_[A-Z_]+/)) {
        value = substr($0, RSTART, RLENGTH)
        if (value in startupMessages) startupMessage = value
      }
      message = "OTHER"
      if ($0 ~ /(^|[^[:alnum:]_.])CORPORATE_JIRA_COMMAND_DEFERRED([^[:alnum:]_.]|$)/) message = "CORPORATE_JIRA_COMMAND_DEFERRED"
      else if ($0 ~ /(^|[^[:alnum:]_.])CORPORATE_JIRA_AUTHORITATIVE_READ_DEFERRED([^[:alnum:]_.]|$)/) message = "CORPORATE_JIRA_AUTHORITATIVE_READ_DEFERRED"
      else if ($0 ~ /(^|[^[:alnum:]_.])CORPORATE_NOTIFICATION_PROJECTION_DEFERRED([^[:alnum:]_.]|$)/) message = "CORPORATE_NOTIFICATION_PROJECTION_DEFERRED"
      else if ($0 ~ /(^|[^[:alnum:]_.])worker\.contribution\.deferred([^[:alnum:]_.]|$)/) message = "worker.contribution.deferred"
      else if ($0 ~ /(^|[^[:alnum:]_.])DEV_JIRA_CREATE([^[:alnum:]_.]|$)/) message = "DEV_JIRA_CREATE"
      else if ($0 ~ /(^|[^[:alnum:]_.])DEV_JIRA_HTTP([^[:alnum:]_.]|$)/) message = "DEV_JIRA_HTTP"
      else if ($0 ~ /(^|[^[:alnum:]_.])DEV_JIRA_MAINTENANCE([^[:alnum:]_.]|$)/) message = "DEV_JIRA_MAINTENANCE"
      else if ($0 ~ /(^|[^[:alnum:]_.])DEV_JIRA_PROBE_REJECTED([^[:alnum:]_.]|$)/) message = "DEV_JIRA_PROBE_REJECTED"
      else if ($0 ~ /(^|[^[:alnum:]_.])DEV_JIRA_PROBE([^[:alnum:]_.]|$)/) message = "DEV_JIRA_PROBE"
      else if ($0 ~ /(^|[^[:alnum:]_.])QA_CONFIRM_REJECTED([^[:alnum:]_.]|$)/) message = "QA_CONFIRM_REJECTED"
      else if (startupMessage != "") message = startupMessage
      else if ($0 ~ /(^|[^[:alnum:]_.])framework\.error([^[:alnum:]_.]|$)/) message = "framework.error"
      else if ($0 ~ /(^|[^[:alnum:]_.])framework\.warn([^[:alnum:]_.]|$)/) message = "framework.warn"
      else if ($0 ~ /(^|[^[:alnum:]_.])framework\.log([^[:alnum:]_.]|$)/) message = "framework.log"
      else if ($0 ~ /(^|[^[:alnum:]_.])framework\.debug([^[:alnum:]_.]|$)/) message = "framework.debug"
      else if ($0 ~ /(^|[^[:alnum:]_.])operation\.completed([^[:alnum:]_.]|$)/) message = "operation.completed"
      else if ($0 ~ /(^|[^[:alnum:]_.])runtime\.started([^[:alnum:]_.]|$)/) message = "runtime.started"
      else if ($0 ~ /(^|[^[:alnum:]_.])runtime\.startup\.failed([^[:alnum:]_.]|$)/) message = "runtime.startup.failed"
      else if (index($0, "worker.startup.step=")) message = "worker.startup.step"
      else if ($0 ~ /(^|[[:space:]])source=DB([[:space:]]|$)/) message = "source=DB"
      else if (code == "JIRA_EFFECT_AMBIGUOUS" || code == "JIRA_EFFECT_MANUAL_REVIEW_REQUIRED") message = code
      messages[message]++
      if (message == "CORPORATE_JIRA_COMMAND_DEFERRED" || message == "CORPORATE_JIRA_AUTHORITATIVE_READ_DEFERRED" || message == "CORPORATE_NOTIFICATION_PROJECTION_DEFERRED" || message == "worker.contribution.deferred") {
        deferred[message]++
        last[message] = timestamp
        if (message == "CORPORATE_JIRA_COMMAND_DEFERRED" && match($0, /CORPORATE_JIRA_COMMAND_DEFERRED reasonCode=(OTHER|OTHER_ERROR|OTHER_TYPE_ERROR|OTHER_RANGE_ERROR|OTHER_SYNTAX_ERROR) detail=(UNKNOWN|CONNECTOR_BOUNDARY_DENIED|NETWORK_POLICY_INVALID|NETWORK_POLICY_DENIED|CREDENTIAL_UNAVAILABLE|DIALECT_UNSUPPORTED|TLS|DENY_GUARD_DEPLOYMENT_STALE|DENY_GUARD_ONBOARDING_VERSION|DENY_GUARD_FENCE|DENY_BINDING_CHAIN|DENY_NETWORK_POLICY|DENY_SECRET_UNAVAILABLE|DENY_SECRET_POLICY|DENY_TIMEOUT|DENY_TLS|DENY_OTHER) errorClass=(OTHER|Error|TypeError|RangeError|SyntaxError|NetworkRequestError|JiraTransportError)([^0-9a-zA-Z_]|$)/)) {
          value = substr($0, RSTART, RLENGTH); sub(/[^0-9a-zA-Z_]$/, "", value); print value
        }
      } else if (message == "source=DB") {
        print "source=DB"
      } else if (message == "JIRA_EFFECT_AMBIGUOUS" || message == "JIRA_EFFECT_MANUAL_REVIEW_REQUIRED") {
        if (match($0, /draftSuffix=[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]([^0-9a-zA-Z]|$)/)) {
          value = substr($0, RSTART, RLENGTH); sub(/[^0-9a-zA-Z]$/, "", value); print "code=" message " " value
        } else print "code=" message
      } else if (startupMessage != "") {
        print startupMessage
      } else if (match($0, /DEV_MM_NAMED stage=(CLASSIFICATION|INITIAL|MATCH|RECHECK) state=(INVALID|UNSUPPORTED|SOURCE_MISMATCH|OK|DENIED|UNAVAILABLE|TOO_MANY|CHANGED|NOT_FOUND|ANSWER|OPTIONS)([^[:alnum:]_]|$)/) || match($0, /DEV_MM_THREAD_REPLIES stage=(READ|VERIFY) state=(OK|NO_CHANNEL|EMPTY|DENIED|UNAVAILABLE) posts=[0-9]+ accepted=[0-9]+([^[:alnum:]_]|$)/) || match($0, /DEV_MM_THREAD_CONTEXT stage=PREPARE candidates=[0-9]+ accepted=[0-9]+ private=[0-9]+ choice=(NONE|SELECTED|UNAVAILABLE)([^[:alnum:]_]|$)/) || match($0, /DEV_MM_THREAD_CONTEXT stage=MODEL users=[0-9]+ bots=[0-9]+([^[:alnum:]_]|$)/) || match($0, /DEV_MM_THREAD_RESULT state=(ANSWER|DENIED) source=(MATCH|CHOICE|MISSING)([^[:alnum:]_]|$)/) || match($0, /DEV_MM_THREAD_EXEC reason=(CLASSIFICATION_INVALID|PERSON_MISSING|NAMED_RESULT|NAMED_UNAVAILABLE|ACTION_UNSUPPORTED|TASK_READER_MISSING|INITIAL_DENIED|INITIAL_UNAVAILABLE|PERSON_NOT_FOUND|PERSON_AMBIGUOUS|PERSON_UNVERIFIED|RECHECK_DENIED|RECHECK_CHANGED|KEYS_RESULT|LIST_RESULT|MULTIPLE_KEYS|TASK_NOT_FOUND|TASK_AMBIGUOUS|TASK_RESULT|TASK_READ_FAILED) state=(ANSWER|DENIED)([^[:alnum:]_]|$)/)) {
        line = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", line); print timeprefix() line
      } else if (match($0, /DEV_MM_THREAD_ACTION action=(INDEPENDENT|COUNT|LIST|STATUSES|KEYS|STATUS|DESCRIPTION|CHAT|CLARIFY|UNAVAILABLE)([^[:alnum:]_]|$)/)) {
        line = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", line); print timeprefix() line
      } else if (match($0, /DEV_MM_AGENT_CONTEXT scope=(THREAD|DIRECT) users=[0-9]+ bots=[0-9]+ reads=[0-9]+([^[:alnum:]_]|$)/)) {
        print substr($0, RSTART, RLENGTH)
      } else if (match($0, /DEV_MM_AGENT(_FLOW)? stage=(ANSWER|DIRECT|MODEL|JIRA|RECHECK|CONTEXT) code=(OK|ANSWER|TOOL|OTHER|TIMEOUT|CONFIG_UNAVAILABLE|CONTEXT_CHANGED|CONTEXT_UNAVAILABLE|ACCESS_DENIED|JIRA_CHANGED|EVIDENCE_INVALID|EVIDENCE_LIMIT|INPUT_INVALID|CONTEXT_LIMIT|STEP_LIMIT|MODEL_INVALID|TOOL_INVALID|TOOL_RESULT_INVALID|REMOTE_INPUT_INVALID|REMOTE_RESPONSE_INVALID|JIRA_INPUT_INVALID|JIRA_RESPONSE_INVALID|JIRA_UNAVAILABLE|JIRA_ISSUE_TOO_LARGE|POLICY_MISSING|HERMES_RESPONSE_INVALID)([^[:alnum:]_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", value); print value
      } else if (match($0, /DEV_MM_HERMES stage=(CLASSIFIER|CHAT|THREAD_ROOT|THREAD_PLAN) code=(DISABLED|GENERAL|UNKNOWN|OTHER_INTENT|OK|CLARIFY|UNAVAILABLE|TIMEOUT|POLICY_MISSING|RESPONSE_INVALID|FAILED)([^[:alnum:]_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", value); print value
      } else if (match($0, /DEV_MM_CONTEXT stage=(PUBLIC_ROOT|DIRECT|DIRECT_PLAN|DIRECT_DELIVERY) code=(NO_THREAD|ROOT_UNAVAILABLE|READY|NOT_DELIVERED|PICKED|CONTEXT_UNAVAILABLE|WAIT|CONSUMED|DENIED|INDEPENDENT|COUNT|LIST|STATUSES|KEYS|STATUS|DESCRIPTION|CLARIFY|UNAVAILABLE|DELIVERED|RATE_LIMITED|HTTP_ERROR|TIMEOUT|OTHER|AMBIGUOUS)([^[:alnum:]_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", value); print value
      } else if (match($0, /DEV_MM_DELIVERY stage=(DIRECT|DM|THREAD) httpStatus=[4-5][0-9][0-9]([^[:alnum:]_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", value); print value
      } else if (match($0, /DEV_MM_POLL_LOOP state=(STARTED|DISABLED|STOPPED) code=(OK|FLAG_DISABLED|SCOPE_DENIED|POLICY_MISSING|MAPPING_MISSING|ANCHOR_MISSING|STARTUP_FAILED)([^[:alnum:]_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", value); print value
      } else if (match($0, /DEV_MM_POLL state=(PICKED|DELIVERED|SKIPPED|FAILED|STOPPED) code=(OK|INPUT_UNAVAILABLE|ANCHOR_MISSING|RATE_LIMITED|HTTP_ERROR|TIMEOUT|NETWORK_ERROR|AUTH_DENIED|LEASE_LOST|RESPONSE_INVALID|OTHER) httpStatus=(0|[1-5][0-9][0-9])([^[:alnum:]_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", value); print value
      } else if (match($0, /DEV_MM_NOTIFY_LOOP state=(STARTED|DISABLED) code=(OK|FLAG_DISABLED|SCOPE_DENIED|MM_BINDING_MISSING)([^[:alnum:]_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", value); print value
      } else if (match($0, /code=MATTERMOST_DELIVERY_AMBIGUOUS([^[:alnum:]_]|$)/)) {
        print "code=MATTERMOST_DELIVERY_AMBIGUOUS"
      } else if (match($0, /DEV_MM_NOTIFY stage=(INTENT_CREATED|INTENT_SKIPPED|PICKED|POST_SENT|POST_FAILED|DELIVERED) code=(OK|STARTED|EXPIRED|EVENT_INVALID|HTTP_401|HTTP_403|HTTP_429|HTTP_OTHER|TIMEOUT|NETWORK_ERROR|RATE_LIMITED|GUARD_DENIED|AUTH_DENIED|RESPONSE_INVALID|OTHER) httpStatus=(0|[1-5][0-9][0-9]) draftSuffix=([0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]|--------)([^[:alnum:]_-]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_-]$/, "", value); print value
      } else if (match($0, /DEV_MM_DM_PROBE code=(SUCCESS|HTTP_DENIED|RATE_LIMITED|HTTP_ERROR|TIMEOUT|FAILED) httpStatus=(0|[1-5][0-9][0-9])([^0-9a-zA-Z_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^0-9a-zA-Z_]$/, "", value); print value
      } else if (match($0, /DEV_JIRA_MAINTENANCE code=(REPORT_INVALID|BINDING_INVALID|CONFIGURATION_INVALID|CONFIGURATION_CHANGED|PROVIDER_UNAVAILABLE|FAILED)([^A-Z0-9_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^A-Z0-9_]$/, "", value); print value
      } else if (match($0, "DEV_JIRA_HTTP step=(CREATE|SEARCH|READ) " httpFields "([^0-9a-zA-Z_]|$)")) {
        value = substr($0, RSTART, RLENGTH); sub(/[^0-9a-zA-Z_]$/, "", value); print value
      } else if (match($0, "DEV_JIRA_CREATE code=CREATE_FAILED stage=(PRE_POST_CHECK|POST|POST_PARSE|POST_RECORD|SCOPE_OR_SUBEFFECT|READ_BACK|OTHER) category=(TIMEOUT|NETWORK|HTTP|PARSE|POLICY|FORMAT|OTHER)( status=[3-5][0-9][0-9])? detail=(UNKNOWN|CONNECTOR_BOUNDARY_DENIED|NETWORK_POLICY_INVALID|NETWORK_POLICY_DENIED|CREDENTIAL_UNAVAILABLE|DIALECT_UNSUPPORTED|TLS|DENY_GUARD_DEPLOYMENT_STALE|DENY_GUARD_ONBOARDING_VERSION|DENY_GUARD_FENCE|DENY_BINDING_CHAIN|DENY_NETWORK_POLICY|DENY_SECRET_UNAVAILABLE|DENY_SECRET_POLICY|DENY_TIMEOUT|DENY_TLS|DENY_OTHER) errorClass=(OTHER|Error|TypeError|RangeError|SyntaxError|NetworkRequestError|JiraTransportError)( post_sent=(true|false))? " httpFields "( draftSuffix=[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f])?([^0-9a-zA-Z_]|$)")) {
        value = substr($0, RSTART, RLENGTH); sub(/[^0-9a-zA-Z_]$/, "", value); countCreate(value)
      } else if (match($0, /DEV_JIRA_CREATE code=CREATE_FAILED stage=(PRE_POST_CHECK|POST|POST_PARSE|POST_RECORD|SCOPE_OR_SUBEFFECT|READ_BACK|OTHER) category=(TIMEOUT|NETWORK|HTTP|PARSE|POLICY|FORMAT|OTHER)( status=[3-5][0-9][0-9])?( detail=(UNKNOWN|CONNECTOR_BOUNDARY_DENIED|NETWORK_POLICY_INVALID|NETWORK_POLICY_DENIED|CREDENTIAL_UNAVAILABLE|DIALECT_UNSUPPORTED|TLS|DENY_GUARD_DEPLOYMENT_STALE|DENY_GUARD_ONBOARDING_VERSION|DENY_GUARD_FENCE|DENY_BINDING_CHAIN|DENY_NETWORK_POLICY|DENY_SECRET_UNAVAILABLE|DENY_SECRET_POLICY|DENY_TIMEOUT|DENY_TLS|DENY_OTHER) errorClass=(OTHER|Error|TypeError|RangeError|SyntaxError|NetworkRequestError|JiraTransportError)( post_sent=(true|false))?)?([^0-9a-zA-Z_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^0-9a-zA-Z_]$/, "", value); countCreate(value)
      } else if (match($0, /DEV_JIRA_CREATE code=POST_FAILED category=(TIMEOUT|NETWORK|HTTP|RESPONSE_PARSE|POLICY|FORMAT|OTHER)( status=[3-5][0-9][0-9])?([^0-9a-zA-Z_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^0-9a-zA-Z_]$/, "", value); print value
      } else if (match($0, "DEV_JIRA_CREATE code=(JIRA_CREATED|POST_ID_RECEIVED|POST_ID_RECORDED|RECORD_CREATED_FAILED|READ_BACK_STARTED|READ_BACK_SUCCEEDED|READ_BACK_FAILED|MATERIALIZATION_STARTED|MATERIALIZATION_SUCCEEDED|MATERIALIZATION_FAILED|LEASE_EXPIRED|FENCE_REJECTED) draftSuffix=[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]( post_sent=(true|false))?" leaseField "([^0-9a-zA-Z]|$)")) {
        value = substr($0, RSTART, RLENGTH); sub(/[^0-9a-zA-Z]$/, "", value); print value
      } else if (match($0, /DEV_JIRA_PROBE_REJECTED code=(REQUEST_INVALID|INITIATOR_DENIED|REPORT_INVALID|TARGET_INVALID|BINDING_INVALID|CONFIGURATION_INVALID|PROVIDER_AUTHORITY_DENIED|PROVIDER_DEADLINE|PROVIDER_FAILED|PROVIDER_UNAVAILABLE)([^A-Z0-9_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^A-Z0-9_]$/, "", value); print value
      } else if (match($0, /DEV_JIRA_PROBE operation=request\.(create|read) status=(AVAILABLE|DEGRADED|UNAVAILABLE)([^A-Z0-9_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^A-Z0-9_]$/, "", value); print value
      } else if (match($0, /QA_CONFIRM_REJECTED code=(QA_JIRA_VALIDATION_EVIDENCE_PENDING|QA_DRAFT_DEFINITION_OUTDATED|QA_DRAFT_CREATE_IDENTITY_CONFLICT|IDEMPOTENCY_KEY_CONFLICT|QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED|HTTP_409) correlationId=[0-9a-fA-F-]+/)) {
        value = substr($0, RSTART, RLENGTH); correlation = value; sub(/^.*correlationId=/, "", correlation)
        if (length(correlation) >= 16 && length(correlation) <= 64) print value
      } else if (match($0, /framework\.error([^[:alnum:]_.]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_.]$/, "", value); print value
      } else if (match($0, /worker\.startup\.step=(database_connect|deployment|binding|vault_config)([^[:alnum:]_]|$)/)) {
        value = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", value); print value
      }
    }
    END {
      if (!lines) print "[no log lines or logs unavailable]"
      if (redacted) printf "[redacted %d sensitive lines]\n", redacted
      for (key in createCounts) printf "DEV_JIRA_CREATE code=CREATE_FAILED %s count=%d\n", key, createCounts[key]
      for (message in deferred) printf "%s count=%d last=%s\n", message, deferred[message], last[message]
      print "--- worker frequency (top 10 per category) ---"
      top("message", messages)
      top("code", codeCounts)
      top("reasonCode", reasonCounts)
    }
  '
}

safe_logs() {
  mask_sensitive_lines | awk '
    function timeprefix() {
      if (match($0, /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z/)) return substr($0, RSTART, RLENGTH) " "
      return ""
    }
    {
      if ($0 == "[REDACTED sensitive line]") {
        print
      } else if (match($0, /DEV_MM_THREAD_ATTEMPT attempt=[12] outcome=(MODEL_ERROR|SOURCE_MATCH|SOURCE_MISMATCH|ACCEPTED)([^[:alnum:]_]|$)/) || match($0, /DEV_MM_THREAD_ATTEMPT attempt=[12] outcome=INVALID reason=(NOT_OBJECT|EXTRA_FIELD|ACTION_INVALID|CHAT_FIELDS|ANSWER_INVALID|ANSWER_UNEXPECTED|TASK_KEY_INVALID|TASK_KEY_NOT_IN_CONTEXT|CLASSIFICATION_INVALID|RESPONSE_INVALID|OTHER)([^[:alnum:]_]|$)/) || match($0, /DEV_MM_THREAD_CLASSIFICATION attempt=[12] shape=NOT_OBJECT([^[:alnum:]_]|$)/) || match($0, /DEV_MM_THREAD_CLASSIFICATION attempt=[12] shape=OBJECT intent=(ASSIGNED_PERSON|ASSIGNED_LOGIN|ASSIGNED_SELF|LIST_TASKS|SEARCH_TASKS|MINE|STATUS|TASK_DETAILS|ASSIGNEE|GENERAL|UNKNOWN|OTHER) fields=[0-9]+ extra=[01] operation=(COUNT|LIST|STATUSES|MISSING|OTHER) name=(MISSING|TYPE|LENGTH|VALID|INVALID) login=(MISSING|TYPE|VALID|INVALID) scope=(MISSING|VALID|INVALID) statuses=(MISSING|ARRAY|TYPE)([^[:alnum:]_]|$)/)) {
        line = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", line); print timeprefix() line
      } else if (match($0, /DEV_MM_THREAD_FORMAT source=(PLAN|MODEL) reason=(NOT_OBJECT|EXTRA_FIELD|ACTION_INVALID|CHAT_FIELDS|ANSWER_INVALID|ANSWER_UNEXPECTED|TASK_KEY_INVALID|TASK_KEY_NOT_IN_CONTEXT|CLASSIFICATION_INVALID|RESPONSE_INVALID|OTHER)([^[:alnum:]_]|$)/)) {
        line = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", line); print timeprefix() line
      } else if (match($0, /DEV_MM_HERMES_MODEL stage=(CLASSIFIER|THREAD|DIRECT|AGENT) code=(MODEL_UNAVAILABLE|MODEL_TIMEOUT|MODEL_HTTP_ERROR|MODEL_FORMAT_ERROR|MODEL_NETWORK_ERROR|MODEL_POLICY_DENIED|MODEL_UNKNOWN|CHAT_DISABLED) httpStatus=(0|[4-5][0-9][0-9])([^[:alnum:]_]|$)/)) {
        line = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", line); print timeprefix() line
      } else if (match($0, /DEV_MM_POLL_LOOP state=(STARTED|DISABLED|STOPPED) code=(OK|FLAG_DISABLED|SCOPE_DENIED|POLICY_MISSING|MAPPING_MISSING|ANCHOR_MISSING|STARTUP_FAILED)([^[:alnum:]_]|$)/)) {
        line = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", line); print line
      } else if (match($0, /DEV_MM_POLL state=(PICKED|DELIVERED|SKIPPED|FAILED|STOPPED) code=(OK|INPUT_UNAVAILABLE|ANCHOR_MISSING|RATE_LIMITED|HTTP_ERROR|TIMEOUT|NETWORK_ERROR|AUTH_DENIED|LEASE_LOST|RESPONSE_INVALID|OTHER) httpStatus=(0|[1-5][0-9][0-9])([^[:alnum:]_]|$)/)) {
        line = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", line); print line
      } else if (match($0, /DEV_RUNTIME_BOOTSTRAP_STEP step=(JIRA_NETWORK|JIRA_CONFIGURATION|JIRA_BINDING|MATTERMOST_EVIDENCE|MATTERMOST_CONFIGURATION|GITLAB_CONFIGURATION|JIRA_NETWORK_DEADLINE|DEPLOYMENT_POLICY_REFS|QA_POLICIES|RUNTIME_BUNDLE|PINS_CONFIGURATION|VAULT_CONFIGURATION) code=(NETWORK_DEADLINE_(GENERATOR|VALIDITY_INVALID|VALIDITY_TOO_SOON|IDENTITY|HEAD_MISMATCH|PREV_MISSING|PREV_REF|PREV_HASH|PREV_PUBLISHER|PREV_VALIDITY|SCOPE|CURRENT_HASH|CURRENT_PUBLISHER|CURRENT_VALIDITY|VALIDATOR|REPOSITORY|REPOSITORY_ROW_VERSION|ROW_VERSION_INVALID|DATABASE)|DEV_JIRA_NETWORK_POLICY_CONFLICT|DEV_JIRA_NETWORK_POLICY_INVALID|DEV_JIRA_NETWORK_IDENTITY_CONFLICT|DEV_JIRA_VAULT_CIDR_INVALID|DEV_JIRA_BINDING_(CONFLICT|ENVIRONMENT_DENIED|IDENTITY_REQUIRED|NETWORK_REQUIRED|PROJECT_REQUIRED|REFERENCE_CONFLICT)|DEV_JIRA_PUBLICATION_(CONFLICT|ENVIRONMENT_DENIED|IDENTITY_REQUIRED|NETWORK_REQUIRED|NOT_READY|PROJECT_REQUIRED)|DEV_MATTERMOST_MEMBERSHIP_(CONFLICT|IDENTITY_REQUIRED|PROJECT_REQUIRED|SCOPE_DENIED)|DEV_MATTERMOST_PUBLICATION_(ALIAS_INVALID|CONFLICT|EVIDENCE_INVALID|IDENTITY_REQUIRED|NETWORK_INVALID|PROJECT_REQUIRED|SCOPE_DENIED)|DEV_GITLAB_PUBLICATION_(CONFLICT|IDENTITY_REQUIRED|PROJECT_REQUIRED)|DEV_QA_POLICY_ENVIRONMENT_DENIED|DEV_QA_POLICY_IDENTITY_REQUIRED|DEV_QA_POLICY_PROJECT_REQUIRED|DEV_QA_POLICY_NETWORK_REQUIRED|DEV_QA_POLICY_CONFLICT|DEV_RUNTIME_BOOTSTRAP_CONFLICT|DEV_RUNTIME_BOOTSTRAP_IDENTITY_POLICY_CONFLICT|DEV_RUNTIME_BOOTSTRAP_IDENTITY_POLICY_MISMATCH|DEV_RUNTIME_BOOTSTRAP_SCOPE_INVALID|DEV_RUNTIME_BOOTSTRAP_INVALID|DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED|DEV_RUNTIME_BOOTSTRAP_QA_IDENTITY_CONFLICT|RUNTIME_CONFIGURATION_CONFLICT|PILOT_VERSION_CONFLICT|PILOT_IMMUTABLE_CONFLICT|23505|23503|40001|40P01|OTHER) errorClass=(Error|TypeError|RangeError|SyntaxError|OTHER)([^[:alnum:]_]|$)/)) {
        line = substr($0, RSTART, RLENGTH)
        sub(/[^[:alnum:]_]$/, "", line)
        print line
      } else if (match($0, /QA_CONFIRM_REJECTED code=(QA_JIRA_VALIDATION_EVIDENCE_PENDING|QA_DRAFT_DEFINITION_OUTDATED|QA_DRAFT_CREATE_IDENTITY_CONFLICT|IDEMPOTENCY_KEY_CONFLICT|QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED|HTTP_409) correlationId=[0-9a-fA-F-]+/)) {
        line = substr($0, RSTART, RLENGTH)
        correlation = line
        sub(/^.*correlationId=/, "", correlation)
        if (length(correlation) >= 16 && length(correlation) <= 64) print line
      } else if (match($0, /DEV_MM_DM_PROBE code=(SUCCESS|HTTP_DENIED|RATE_LIMITED|HTTP_ERROR|TIMEOUT|FAILED) httpStatus=(0|[1-5][0-9][0-9])([^0-9a-zA-Z_]|$)/)) {
        line = substr($0, RSTART, RLENGTH); sub(/[^0-9a-zA-Z_]$/, "", line); print line
      } else if (match($0, /providers: mattermost=(CONFIGURED|NOT_CONFIGURED)([^[:alnum:]_]|$)/)) {
        line = substr($0, RSTART, RLENGTH); sub(/[^[:alnum:]_]$/, "", line); print line
      } else if (match($0, /DEV_JIRA_MAINTENANCE code=(REPORT_INVALID|BINDING_INVALID|CONFIGURATION_INVALID|CONFIGURATION_CHANGED|PROVIDER_UNAVAILABLE|FAILED)/)) {
        print substr($0, RSTART, RLENGTH)
      } else if (match($0, /DEV_JIRA_CREATE code=(JIRA_CREATED|POST_ID_RECEIVED|POST_ID_RECORDED|RECORD_CREATED_FAILED|READ_BACK_STARTED|READ_BACK_SUCCEEDED|READ_BACK_FAILED|MATERIALIZATION_STARTED|MATERIALIZATION_SUCCEEDED|MATERIALIZATION_FAILED|LEASE_EXPIRED|FENCE_REJECTED) draftSuffix=[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]( post_sent=(true|false))?/)) {
        print substr($0, RSTART, RLENGTH)
      } else if (match($0, /DEV_JIRA_PROBE_REJECTED code=(REQUEST_INVALID|INITIATOR_DENIED|REPORT_INVALID|TARGET_INVALID|BINDING_INVALID|CONFIGURATION_INVALID|PROVIDER_AUTHORITY_DENIED|PROVIDER_DEADLINE|PROVIDER_FAILED|PROVIDER_UNAVAILABLE)/)) {
        print substr($0, RSTART, RLENGTH)
      } else if (match($0, /DEV_JIRA_PROBE operation=request\.(create|read) status=(AVAILABLE|DEGRADED|UNAVAILABLE)/)) {
        print substr($0, RSTART, RLENGTH)
      } else if (match($0, /(CORPORATE_WORKER_DEV_FENCE_(MULTIPLE_HEADS|PROOF_INVALID|STALE_DEPLOYMENT_REF|STALE_COHORT_REF|CONTENT_MISMATCH)|DEV_PILOT_FENCE_(MULTIPLE_HEADS|PROOF_INVALID|STALE_DEPLOYMENT_REF|STALE_COHORT_REF|CONTENT_MISMATCH)|CORPORATE_WORKER_DEV_[A-Z_]+|DEV_PILOT_[A-Z_]+|worker\.startup\.step=[a-z_]+|framework\.error)( step=[a-z_]+ errorClass=[A-Za-z]+)?/)) {
        print substr($0, RSTART, RLENGTH)
      } else if (match($0, /"reasonCode"[[:space:]]*:[[:space:]]*"[A-Z0-9_]+"/)) {
        print substr($0, RSTART, RLENGTH)
      } else if (match($0, /"status"[[:space:]]*:[[:space:]]*"(STARTED|UP|READY|FAILED)"/)) {
        print substr($0, RSTART, RLENGTH)
      } else {
        hidden++
      }
    }
    END { if (hidden) printf "[filtered %d other log lines]\n", hidden }
  '
}

echo '=== Pods ==='
oc -n "$namespace" get pods -o wide || true
echo '=== Recent events (without message text) ==='
oc -n "$namespace" get events --sort-by=.lastTimestamp -o 'custom-columns=LAST:.lastTimestamp,TYPE:.type,REASON:.reason,OBJECT:.involvedObject.name' | tail -n 100 || true

pods=$(oc -n "$namespace" get pods -o name 2>/dev/null | grep -E '^pod/(workspace|qa-api|hermes|worker)-' | sed 's|^pod/||' || true)
hermes_pod=
workspace_pod=
qa_pod=
worker_pod=
for pod in $pods; do
  phase=$(oc -n "$namespace" get pod "$pod" -o 'jsonpath={.status.phase}' 2>/dev/null || true)
  if [ "$phase" = Running ]; then
    case "$pod" in
      hermes-*) [ -n "$hermes_pod" ] || hermes_pod=$pod ;;
      workspace-*) [ -n "$workspace_pod" ] || workspace_pod=$pod ;;
      qa-api-*) [ -n "$qa_pod" ] || qa_pod=$pod ;;
      worker-*) [ -n "$worker_pod" ] || worker_pod=$pod ;;
    esac
  fi
  echo "=== $pod: $phase ==="
  if [ "$phase" != Running ]; then
    echo '--- describe (safe fields only) ---'
    oc -n "$namespace" describe pod "$pod" 2>&1 | awk '/^(Name|Namespace|Status|Reason|Start Time|Controlled By):/ { print } /^  (Type|Reason|Message):/ && $0 !~ /Message:/ { print }' || true
  fi
  containers=$(oc -n "$namespace" get pod "$pod" -o 'jsonpath={.spec.containers[*].name}' 2>/dev/null || true)
  case "$pod" in
    worker-*)
      for container in $containers; do
        for log_kind in current previous; do
          echo "--- $pod / $container: $log_kind (last 60m) ---"
          previous=
          [ "$log_kind" = previous ] && previous=--previous
          oc -n "$namespace" logs "$pod" -c "$container" $previous --since=60m --tail=-1 --timestamps=true 2>/dev/null | worker_logs || true
        done
      done
      continue
      ;;
  esac
  for container in $containers; do
    echo "--- $pod / $container: current ---"
    oc -n "$namespace" logs "$pod" -c "$container" --tail=200 --timestamps=true 2>&1 | safe_logs || true
    echo "--- $pod / $container: previous ---"
    oc -n "$namespace" logs "$pod" -c "$container" --previous --tail=200 --timestamps=true 2>&1 | safe_logs || true
  done
  for container in $containers; do
    for log_kind in current previous; do
      echo "--- $pod / $container: last 50 matching $log_kind log lines ---"
      previous=
      [ "$log_kind" = previous ] && previous=--previous
      oc -n "$namespace" logs "$pod" -c "$container" $previous --tail=200 --timestamps=true 2>&1 \
        | safe_logs \
        | grep -Ei 'STARTED|mode|source=DB|WITHOUT_PROVIDERS|providers: mattermost=|ERROR|INVALID|reasonCode|httpStatus|CORPORATE_WORKER_DEV_|worker\.startup\.step|DEV_PILOT_|DEV_MM_POLL|DEV_MM_DM_PROBE|DEV_JIRA_PROBE|DEV_JIRA_CREATE|DEV_JIRA_HTTP|DEV_JIRA_MAINTENANCE|DEV_RUNTIME_BOOTSTRAP_STEP|QA_CONFIRM_REJECTED|framework\.error' \
        | tail -n 50 || true
    done
  done
done

if [ "${DIAG_HERMES_MODEL_PROBE:-false}" = true ]; then
  echo '=== Hermes model probe (synthetic input only) ==='
  if [ -z "$hermes_pod" ]; then
    echo 'DEV_HERMES_MODEL_PROBE state=POD_NOT_FOUND'
  elif probe_output=$(oc -n "$namespace" exec "$hermes_pod" -c hermes -- node --import tsx --input-type=module -e '
const { loadHermesServiceConfig } = await import("file:///workspace/packages/runtime-composition/src/hermes/service-config.ts");
const { modelFailure } = await import("file:///workspace/packages/runtime-composition/src/hermes/failure.ts");
try {
  const { jsonModel, devMmAgentModel, modelTimeoutMs, devMmClassifierEnabled } = loadHermesServiceConfig();
  if (!jsonModel || !devMmClassifierEnabled) {
    console.log("DEV_HERMES_MODEL_PROBE state=DISABLED");
  } else {
    const instruction = "Read the current user question and any earlier turns. Return one JSON object with answer set to just the name that the user gave for themselves. Do not use a name absent from the input.";
    const rootMessage = "Привет, я Саша";
    const message = "Как меня зовут?";
    const cases = [
      ["SINGLE", { message: `${rootMessage}. ${message}` }],
      ["STRUCTURED", { rootMessage, message, dialogue: [{ role: "USER", message: rootMessage }, { role: "BOT", message: "Привет" }] }],
      ["TRANSCRIPT", { message: `История:\nПользователь: ${rootMessage}\nБот: Привет\n\nТекущий вопрос пользователя: ${message}` }],
    ];
    for (const [label, input] of cases) {
      const signal = AbortSignal.timeout(modelTimeoutMs);
      try {
        const result = await jsonModel(instruction, input, signal);
        const state = typeof result?.answer === "string" && /^Саша[.!]?$/iu.test(result.answer.trim()) ? "OK" : "WRONG_ANSWER";
        console.log(`DEV_HERMES_MODEL_PROBE case=${label} state=${state} httpStatus=0`);
      } catch (error) {
        const failure = modelFailure(error, signal.aborted);
        console.log(`DEV_HERMES_MODEL_PROBE case=${label} state=${failure.reasonCode} httpStatus=${failure.httpStatus ?? 0}`);
      }
    }
    if (devMmAgentModel) {
      const { probeDevMmAgentModel } = await import("file:///workspace/packages/runtime-composition/src/hermes/dev-mm-agent-probe.ts");
      for (const result of await probeDevMmAgentModel(devMmAgentModel, modelTimeoutMs))
        console.log(`DEV_HERMES_AGENT_PROBE case=${result.case} state=${result.state} httpStatus=${result.httpStatus}`);
    } else console.log("DEV_HERMES_AGENT_PROBE state=DISABLED");
  }
} catch {
  console.log("DEV_HERMES_MODEL_PROBE state=CONFIG_UNAVAILABLE");
}
' 2>/dev/null); then
    printf '%s\n' "$probe_output" | awk '
      /^DEV_HERMES_MODEL_PROBE state=(DISABLED|CONFIG_UNAVAILABLE)$/ ||
      /^DEV_HERMES_AGENT_PROBE state=DISABLED$/ ||
      /^DEV_HERMES_AGENT_PROBE case=(CHAT|TOOL_CALL|TOOL_RESULT) state=(OK|WRONG_ANSWER|MODEL_TIMEOUT|MODEL_HTTP_ERROR|MODEL_NETWORK_ERROR|MODEL_FORMAT_ERROR|MODEL_POLICY_DENIED|MODEL_UNAVAILABLE|SERVICE_UNAVAILABLE) httpStatus=(0|[45][0-9][0-9])$/ ||
      /^DEV_HERMES_MODEL_PROBE case=(SINGLE|STRUCTURED|TRANSCRIPT) state=(OK|WRONG_ANSWER|MODEL_TIMEOUT|MODEL_HTTP_ERROR|MODEL_NETWORK_ERROR|MODEL_FORMAT_ERROR|MODEL_POLICY_DENIED|MODEL_UNAVAILABLE|SERVICE_UNAVAILABLE) httpStatus=(0|[45][0-9][0-9])$/ { print; found=1 }
      END { if (!found) print "DEV_HERMES_MODEL_PROBE state=RESULT_UNAVAILABLE" }
    '
  else
    echo 'DEV_HERMES_MODEL_PROBE state=EXEC_UNAVAILABLE'
  fi
  echo '=== Hermes model HTTP diagnostics (synthetic input only) ==='
  if [ -z "$hermes_pod" ]; then
    echo 'DEV_HERMES_HTTP_PROBE state=POD_NOT_FOUND'
  elif http_probe=$(oc -n "$namespace" exec -i "$hermes_pod" -c hermes -- node --import tsx --input-type=module - < tools/deploy/diag-hermes-model.mjs 2>/dev/null); then
    printf '%s\n' "$http_probe" | awk '
      /^DEV_HERMES_HTTP_PROBE state=(DISABLED|CONFIG_UNAVAILABLE)$/ ||
      /^DEV_HERMES_HTTP_ERROR case=PLAIN body="/ ||
      /^DEV_MODEL_PROBE_TRACE id=[0-9a-f-]+ started=[0-9TZ:.-]+$/ ||
      /^DEV_HERMES_AGENT_COMPARE case=(PREVIOUS|CURRENT) httpStatus=(0|[2-5][0-9][0-9]) signature=(NO_HEALTHY_UPSTREAM|ENVOY_CONNECT_FAILURE|OPENSHIFT_UNAVAILABLE|ENVOY_TIMEOUT|SERVICE_UNAVAILABLE|OTHER|NO_RESPONSE) proxy=(ENVOY|HAPROXY|NGINX|UVICORN|OTHER)$/ ||
      /^DEV_HERMES_HTTP_PROBE case=(PLAIN|JSON|TOOLS) httpStatus=(0|[2-5][0-9][0-9]) category=(NONE|UNCLASSIFIED|NO_DEPLOYMENT|MODEL_OR_ROUTE|RATE_LIMIT|TIMEOUT|AUTH|NETWORK|REQUEST_FORMAT|UPSTREAM|CONTEXT_LIMIT|POLICY|FORMAT|UNKNOWN)(,(NO_DEPLOYMENT|MODEL_OR_ROUTE|RATE_LIMIT|TIMEOUT|AUTH|NETWORK|REQUEST_FORMAT|UPSTREAM|CONTEXT_LIMIT))*$/ { print; found=1 }
      END { if (!found) print "DEV_HERMES_HTTP_PROBE state=RESULT_UNAVAILABLE" }
    '
  else
    echo 'DEV_HERMES_HTTP_PROBE state=EXEC_UNAVAILABLE'
  fi
else
  echo 'DEV_HERMES_MODEL_PROBE state=SKIPPED_FLAG'
fi

echo '=== Model router diagnostics (last 60m, aggregate only) ==='
router_pods=$(oc -n "$namespace" get pods -o name 2>/dev/null | grep -E '^pod/litellm-router-[a-z0-9-]+$' | sed 's|^pod/||' || true)
if [ -z "$router_pods" ]; then
  echo 'DEV_LLM_ROUTER_LOGS state=POD_NOT_FOUND'
fi
for pod in $router_pods; do
  containers=$(oc -n "$namespace" get pod "$pod" -o 'jsonpath={.spec.containers[*].name}' 2>/dev/null || true)
  if [ -z "$containers" ]; then
    echo 'DEV_LLM_ROUTER_LOGS state=CONTAINERS_UNAVAILABLE'
    continue
  fi
  for container in $containers; do
    if router_logs=$(oc -n "$namespace" logs "$pod" -c "$container" --since=60m --tail=2000 2>/dev/null); then
      printf '%s\n' "$router_logs" | awk '
        NF {
          line = tolower($0)
          lines++
          if (line ~ /(^|[^0-9])500([^0-9]|$)|internalservererror|internal_server_error/) counts["HTTP_500_OR_INTERNAL"]++
          if (line ~ /(^|[^0-9])502([^0-9]|$)|bad.gateway/) counts["HTTP_502"]++
          if (line ~ /(^|[^0-9])503([^0-9]|$)|service.unavailable/) counts["HTTP_503"]++
          if (line ~ /(^|[^0-9])504([^0-9]|$)|gateway.timeout/) counts["HTTP_504"]++
          if (line ~ /no (available |healthy )?(deployments?|models?|backends?)|no healthy upstream/) counts["NO_DEPLOYMENT"]++
          if (line ~ /context.{0,25}(length|window|limit)|maximum context|too many tokens/) counts["CONTEXT_LIMIT"]++
          if (line ~ /invalid.{0,20}(parameter|argument|request)|badrequesterror|bad_request|unsupported.{0,20}(parameter|field|format)|response_format/) counts["REQUEST_OR_FORMAT"]++
          if (line ~ /ratelimit|rate.limit|too many requests|resource.exhausted/) counts["RATE_LIMIT"]++
          if (line ~ /timeout|timed out|deadline.exceeded/) counts["TIMEOUT"]++
          if (line ~ /authenticationerror|permissiondeniederror|unauthorized|forbidden/) counts["AUTH_OR_PERMISSION"]++
          if (line ~ /model.{0,20}(not found|unknown|invalid)|notfounderror|no deployment/) counts["MODEL_OR_ROUTE"]++
          if (line ~ /connectionerror|connection error|connecterror|connection refused|dns|name resolution/) counts["NETWORK"]++
          if (line ~ /typeerror|attributeerror|keyerror|valueerror|jsondecodeerror/) counts["APPLICATION_EXCEPTION"]++
          if (line ~ /traceback|exception|(^|[^a-z])error([^a-z]|$)/) counts["ERROR_OR_EXCEPTION"]++
        }
        END {
          printf "DEV_LLM_ROUTER_LOGS state=OK lines=%d\n", lines
          for (code in counts) printf "DEV_LLM_ROUTER_ERROR category=%s lines=%d\n", code, counts[code]
        }
      '
    else
      echo 'DEV_LLM_ROUTER_LOGS state=LOGS_UNAVAILABLE'
    fi
  done
done

echo '=== Model service recent diagnostics (last 5m, aggregate only) ==='
model_trace_id=$(printf '%s\n' "${http_probe:-}" | sed -n 's/^DEV_MODEL_PROBE_TRACE id=\([0-9a-f-]*\) started=.*/\1/p' | head -1)
case "$model_trace_id" in
  ????????-????-????-????-????????????) ;;
  *) model_trace_id= ;;
esac
model_log_summary() {
  source_label=$1
  model_pod=$2
  model_namespace=${3:-$namespace}
  model_containers=$(oc -n "$model_namespace" get pod "$model_pod" -o 'jsonpath={.spec.containers[*].name}' 2>/dev/null || true)
  if [ -z "$model_containers" ]; then
    printf 'DEV_MODEL_LOG_SUMMARY source=%s state=CONTAINERS_UNAVAILABLE\n' "$source_label"
    return
  fi
  for model_container in $model_containers; do
    if model_logs=$(oc -n "$model_namespace" logs "$model_pod" -c "$model_container" --timestamps --since=5m --tail=2000 2>/dev/null); then
      printf '%s\n' "$model_logs" | awk -v source="$source_label" -f tools/deploy/diag-model-log-summary.awk
      if [ -n "$model_trace_id" ]; then
        printf '%s\n' "$model_logs" | awk -v source="$source_label" -v trace="$model_trace_id" -f tools/deploy/diag-model-trace.awk
      else
        printf 'DEV_MODEL_TRACE_RESULT source=%s state=TRACE_UNAVAILABLE\n' "$source_label"
      fi
    else
      printf 'DEV_MODEL_LOG_SUMMARY source=%s state=LOGS_UNAVAILABLE\n' "$source_label"
    fi
  done
}
if [ -z "$router_pods" ]; then
  echo 'DEV_MODEL_LOG_SUMMARY source=ROUTER state=POD_NOT_FOUND'
else
  for pod in $router_pods; do model_log_summary ROUTER "$pod"; done
fi
sglang_pods=$(oc -n "$namespace" get pods -o name 2>/dev/null | grep -Ei '^pod/[a-z0-9-]*sglang[a-z0-9-]*$' | sed 's|^pod/||' || true)
if [ -z "$sglang_pods" ]; then
  echo 'DEV_MODEL_LOG_SUMMARY source=SGLANG state=POD_NOT_FOUND_IN_NAMESPACE'
else
  for pod in $sglang_pods; do
    phase=$(oc -n "$namespace" get pod "$pod" -o 'jsonpath={.status.phase}' 2>/dev/null || true)
    case "$phase" in Running|Pending|Succeeded|Failed|Unknown) ;; *) phase=UNAVAILABLE ;; esac
    printf 'DEV_MODEL_POD source=SGLANG phase=%s\n' "$phase"
    model_log_summary SGLANG "$pod"
  done
fi

echo '=== Model provider discovery in accessible project ==='
inspect_model_routes() {
  route_namespace=$1
  route_label=$2
  if ! model_routes=$(oc -n "$route_namespace" get routes -o 'custom-columns=HOST:.spec.host,SERVICE:.spec.to.name' --no-headers 2>/dev/null); then
    printf 'DEV_MODEL_ROUTE namespace=%s state=LIST_UNAVAILABLE\n' "$route_label"
    return
  fi
  route_services=$(printf '%s\n' "$model_routes" | awk '
    $1 == "llm-router-dev.apps.advosd.sberdevices.ru" && $2 ~ /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/ { print $2 }
  ' | sort -u)
  if [ -z "$route_services" ]; then
    printf 'DEV_MODEL_ROUTE namespace=%s state=NOT_FOUND\n' "$route_label"
    return
  fi
  for route_service in $route_services; do
    printf 'DEV_MODEL_ROUTE namespace=%s service=%s\n' "$route_label" "$route_service"
    if ! route_endpoints=$(oc -n "$route_namespace" get endpoints "$route_service" -o 'jsonpath={range .subsets[*].addresses[*]}{.targetRef.kind}{" "}{.targetRef.name}{" READY\n"}{end}{range .subsets[*].notReadyAddresses[*]}{.targetRef.kind}{" "}{.targetRef.name}{" NOT_READY\n"}{end}' 2>/dev/null); then
      printf 'DEV_MODEL_ROUTE_ENDPOINTS namespace=%s service=%s state=UNAVAILABLE\n' "$route_label" "$route_service"
      continue
    fi
    route_pods=$(printf '%s\n' "$route_endpoints" | awk '$1 == "Pod" && $2 ~ /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/ && ($3 == "READY" || $3 == "NOT_READY") { print $2, $3 }' | sort -u)
    if [ -z "$route_pods" ]; then
      printf 'DEV_MODEL_ROUTE_ENDPOINTS namespace=%s service=%s state=NO_POD_TARGETS\n' "$route_label" "$route_service"
      continue
    fi
    for route_pod in $(printf '%s\n' "$route_pods" | awk '{print $1}' | sort -u); do
      route_ready=$(printf '%s\n' "$route_pods" | awk -v pod="$route_pod" '$1 == pod { print $2; exit }')
      printf 'DEV_MODEL_ROUTE_POD namespace=%s pod=%s endpoint=%s\n' "$route_label" "$route_pod" "$route_ready"
      model_log_summary ROUTE_TARGET "$route_pod" "$route_namespace"
    done
  done
}
inspect_model_routes "$namespace" INFRA
provider_namespace=d-rndml-aiportal
inspect_model_routes "$provider_namespace" AI_PORTAL
if provider_pods=$(oc -n "$provider_namespace" get pods -o name 2>/dev/null); then
  provider_matches=$(printf '%s\n' "$provider_pods" | grep -Ei '^pod/[a-z0-9-]*(sglang|deepseek)[a-z0-9-]*$' | sed 's|^pod/||' || true)
  if [ -z "$provider_matches" ]; then
    echo 'DEV_MODEL_PROVIDER_DISCOVERY namespace=AI_PORTAL state=NO_NAME_MATCH'
  else
    for provider_pod in $provider_matches; do
      echo 'DEV_MODEL_PROVIDER_DISCOVERY namespace=AI_PORTAL state=NAME_MATCH'
      model_log_summary SGLANG_CANDIDATE "$provider_pod" "$provider_namespace"
    done
  fi
else
  echo 'DEV_MODEL_PROVIDER_DISCOVERY namespace=AI_PORTAL state=LIST_UNAVAILABLE'
fi

echo '=== Mesh sidecar indicators ==='
mesh_sidecars() {
  label=$1
  pod=$2
  main_container=$3
  if [ -z "$pod" ] || ! containers=$(oc -n "$namespace" get pod "$pod" -o 'jsonpath={.spec.containers[*].name}' 2>/dev/null) || [ -z "$containers" ]; then
    printf 'DEV_HERMES_MESH pod=%s sidecar=UNAVAILABLE\n' "$label"
    return
  fi
  sidecar=NOT_SEEN
  for container in $containers; do
    case "$container" in
      istio-proxy|linkerd-proxy) sidecar=KNOWN ;;
      "$main_container") ;;
      *) [ "$sidecar" = KNOWN ] || sidecar=OTHER ;;
    esac
  done
  printf 'DEV_HERMES_MESH pod=%s sidecar=%s\n' "$label" "$sidecar"
}
mesh_sidecars WORKER "$worker_pod" worker
mesh_sidecars HERMES "$hermes_pod" hermes

echo '=== Exec permissions ==='
if [ "$(oc -n "$namespace" auth can-i create pods/exec 2>/dev/null || true)" != yes ]; then
  echo 'Нет подтверждённого права create pods/exec у service account; exec пропущен.'
  echo 'DEV_WORKER_HERMES state=EXEC_UNAVAILABLE'
  echo 'DEV_WORKER_HERMES_ADDRESSES state=EXEC_UNAVAILABLE'
  echo 'DEV_WORKER_HERMES_TLS state=EXEC_UNAVAILABLE'
  echo 'DEV_WORKER_HERMES_VAULT state=EXEC_UNAVAILABLE'
  exit 0
fi

echo '=== Worker to Hermes ==='
if [ -n "$worker_pod" ]; then
  hermes_probe=$(oc -n "$namespace" exec "$worker_pod" -c worker -- node -e '
const dns = require("node:dns");
const net = require("node:net");
let finished = false;
const timer = setTimeout(() => done("DEV_WORKER_HERMES dns=TIMEOUT tcp=NOT_CHECKED"), 5000);
function done(result) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  console.log(result);
  process.exit(0);
}
dns.lookup("hermes", (error, address) => {
  if (error || !address) return done("DEV_WORKER_HERMES dns=FAILED tcp=NOT_CHECKED");
  clearTimeout(timer);
  const socket = net.createConnection({ host: address, port: 3020 });
  socket.setTimeout(5000);
  socket.once("connect", () => { socket.destroy(); done("DEV_WORKER_HERMES dns=OK tcp=OK"); });
  socket.once("timeout", () => { socket.destroy(); done("DEV_WORKER_HERMES dns=OK tcp=TIMEOUT"); });
  socket.once("error", () => done("DEV_WORKER_HERMES dns=OK tcp=FAILED"));
});
' 2>/dev/null || true)
  case "$hermes_probe" in
    'DEV_WORKER_HERMES dns=OK tcp=OK'|'DEV_WORKER_HERMES dns=OK tcp=FAILED'|'DEV_WORKER_HERMES dns=OK tcp=TIMEOUT'|'DEV_WORKER_HERMES dns=FAILED tcp=NOT_CHECKED'|'DEV_WORKER_HERMES dns=TIMEOUT tcp=NOT_CHECKED')
      printf '%s\n' "$hermes_probe" ;;
    *) echo 'DEV_WORKER_HERMES state=EXEC_UNAVAILABLE' ;;
  esac
else
  echo 'DEV_WORKER_HERMES state=WORKER_UNAVAILABLE'
fi

echo '=== Worker Hermes DNS addresses ==='
if [ -n "$worker_pod" ]; then
  hermes_addresses=$(oc -n "$namespace" exec "$worker_pod" -c worker -- node -e '
const dns = require("node:dns");
const net = require("node:net");
const timer = setTimeout(() => { console.log("DEV_WORKER_HERMES_ADDRESSES state=TIMEOUT"); process.exit(0); }, 5000);
dns.lookup("hermes", { all: true, verbatim: true }, (error, answers) => {
  clearTimeout(timer);
  if (error || !answers || !answers.length || answers.length > 16) return console.log("DEV_WORKER_HERMES_ADDRESSES state=FAILED");
  if (answers.some(({ address }) => net.isIP(address) !== 4)) return console.log("DEV_WORKER_HERMES_ADDRESSES state=IPV6_PRESENT");
  console.log(`DEV_WORKER_HERMES_ADDRESSES ipv4=${[...new Set(answers.map(({ address }) => address))].join(",")}`);
});
' 2>/dev/null || true)
  printf '%s\n' "$hermes_addresses" | awk '
    /^DEV_WORKER_HERMES_ADDRESSES state=(FAILED|TIMEOUT|IPV6_PRESENT)$/ { print; valid=1; next }
    /^DEV_WORKER_HERMES_ADDRESSES ipv4=[0-9.,]+$/ {
      count=split(substr($0, 34), addresses, ","); ok=(count >= 1 && count <= 16)
      for (i=1; i<=count; i++) {
        if (split(addresses[i], octets, ".") != 4) ok=0
        for (j=1; j<=4; j++) if (octets[j] !~ /^[0-9]+$/ || length(octets[j]) > 3 || octets[j]+0 > 255) ok=0
      }
      if (ok) { result=$0; valid=1 }
      next
    }
    { invalid=1 }
    END { if (invalid || !valid || NR != 1) print "DEV_WORKER_HERMES_ADDRESSES state=EXEC_UNAVAILABLE"; else if (result) print result }
  '
else
  echo 'DEV_WORKER_HERMES_ADDRESSES state=WORKER_UNAVAILABLE'
fi

echo '=== Worker to Hermes TLS ==='
if [ -n "$worker_pod" ]; then
  tls_probe=$(oc -n "$namespace" exec "$worker_pod" -c worker -- node -e '
const tls = require("node:tls");
let finished = false;
let socket;
const timer = setTimeout(() => done("TIMEOUT"), 5000);
function done(state) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  if (socket) socket.destroy();
  console.log(`DEV_WORKER_HERMES_TLS state=${state}`);
}
try {
  socket = tls.connect({ host: "hermes", port: 3020, servername: "hermes", rejectUnauthorized: true });
  socket.once("secureConnect", () => done(socket.authorized ? "OK" : "FAILED"));
  socket.once("error", () => done("FAILED"));
} catch { done("FAILED"); }
' 2>/dev/null || true)
  case "$tls_probe" in
    'DEV_WORKER_HERMES_TLS state=OK'|'DEV_WORKER_HERMES_TLS state=FAILED'|'DEV_WORKER_HERMES_TLS state=TIMEOUT')
      printf '%s\n' "$tls_probe" ;;
    *) echo 'DEV_WORKER_HERMES_TLS state=EXEC_UNAVAILABLE' ;;
  esac
else
  echo 'DEV_WORKER_HERMES_TLS state=WORKER_UNAVAILABLE'
fi

echo '=== Worker Hermes Vault capability ==='
if [ "${AWP_DIAG_HERMES_VAULT:-}" != true ]; then
  echo 'DEV_WORKER_HERMES_VAULT state=DISABLED'
elif [ -z "$worker_pod" ]; then
  echo 'DEV_WORKER_HERMES_VAULT state=WORKER_UNAVAILABLE'
else
  worker_vault_config=$(oc -n "$namespace" get pod "$worker_pod" -o 'jsonpath={.spec.initContainers[?(@.name=="vault-agent-init")].env[?(@.name=="VAULT_CONFIG")].value}' 2>/dev/null || true)
  if [ -z "$worker_vault_config" ]; then
    worker_vault_config=$(oc -n "$namespace" get pod "$worker_pod" -o 'jsonpath={.spec.initContainers[?(@.name=="vault-agent")].env[?(@.name=="VAULT_CONFIG")].value}' 2>/dev/null || true)
  fi
  vault_probe=$(printf '%s' "$worker_vault_config" | oc -n "$namespace" exec -i "$worker_pod" -c worker -- node -e '
const fs = require("node:fs/promises");
async function main() {
  if (process.env.AWP_ENVIRONMENT !== "NON_PROD" || process.env.AWP_SUPERADMIN_ENVIRONMENT !== "dev") return "ENV_DENIED";
  let encoded = "";
  for await (const chunk of process.stdin) {
    encoded += chunk;
    if (encoded.length > 131072) return "CONFIG_UNAVAILABLE";
  }
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return "CONFIG_UNAVAILABLE";
  let config;
  try { config = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")); } catch { return "CONFIG_UNAVAILABLE"; }
  const method = config?.auto_auth?.method;
  const tokenPath = method?.config?.token_path || "/var/run/secrets/kubernetes.io/serviceaccount/token";
  const namespace = config?.vault?.namespace;
  if (method?.type !== "kubernetes" || method?.mount_path?.replace(/\/$/, "") !== "auth/advosd" ||
      method?.config?.role !== "d-rndml" || config?.vault?.address?.replace(/\/$/, "") !== "https://vault.dev.sberdevices.ru" ||
      tokenPath !== "/var/run/secrets/kubernetes.io/serviceaccount/token" ||
      (namespace !== undefined && (typeof namespace !== "string" || !/^[A-Za-z0-9_/-]{0,256}$/.test(namespace)))) return "CONFIG_UNAVAILABLE";
  const jwt = (await fs.readFile(tokenPath, "utf8")).trim();
  const headers = { "content-type": "application/json", ...(namespace ? { "x-vault-namespace": namespace } : {}) };
  const login = await fetch("https://vault.dev.sberdevices.ru/v1/auth/advosd/login", {
    method: "POST", headers, body: JSON.stringify({ role: "d-rndml", jwt }), signal: AbortSignal.timeout(8000), redirect: "error"
  });
  if (!login.ok) { await login.body?.cancel(); return "LOGIN_DENIED"; }
  const auth = await login.json();
  const token = auth?.auth?.client_token;
  if (typeof token !== "string" || !token) return "CHECK_UNAVAILABLE";
  const response = await fetch("https://vault.dev.sberdevices.ru/v1/sys/capabilities-self", {
    method: "POST", headers: { ...headers, "x-vault-token": token },
    body: JSON.stringify({ path: "rndml/data/team-workflow-platform/hermes" }), signal: AbortSignal.timeout(8000), redirect: "error"
  });
  if (!response.ok) { await response.body?.cancel(); return "CHECK_UNAVAILABLE"; }
  const result = await response.json();
  if (!Array.isArray(result?.capabilities) || !result.capabilities.every((item) => typeof item === "string")) return "CHECK_UNAVAILABLE";
  return result.capabilities.includes("read") || result.capabilities.includes("root") ? "ALLOWED" : "DENIED";
}
main().then((state) => console.log(`DEV_WORKER_HERMES_VAULT state=${state}`), () => console.log("DEV_WORKER_HERMES_VAULT state=CHECK_UNAVAILABLE"));
' 2>/dev/null || true)
  case "$vault_probe" in
    'DEV_WORKER_HERMES_VAULT state=ALLOWED'|'DEV_WORKER_HERMES_VAULT state=DENIED'|'DEV_WORKER_HERMES_VAULT state=LOGIN_DENIED'|'DEV_WORKER_HERMES_VAULT state=CONFIG_UNAVAILABLE'|'DEV_WORKER_HERMES_VAULT state=ENV_DENIED'|'DEV_WORKER_HERMES_VAULT state=CHECK_UNAVAILABLE')
      printf '%s\n' "$vault_probe" ;;
    *) echo 'DEV_WORKER_HERMES_VAULT state=EXEC_UNAVAILABLE' ;;
  esac
fi

echo '=== Workspace schema ==='
if [ -n "$workspace_pod" ]; then
  schema_result=$(oc -n "$namespace" exec "$workspace_pod" -- node --import tsx -e '
async function main() {
  const { existsSync } = await import("node:fs");
  const { createWorkspaceInstallationDataSource } = await import("/workspace/packages/runtime-composition/src/bootstrap/workspace-installation.ts");
  const source = createWorkspaceInstallationDataSource(process.env, 5000);
  try {
    await source.initialize();
    const rows = await source.query("SELECT version FROM platform_schema_versions WHERE namespace = $1", ["core"]);
    const version = rows.length === 1 ? Number(rows[0].version) : NaN;
    const code = existsSync("/workspace/apps/api/src/workspace/dev-mm-binding.controller.ts") ? "PRESENT" : "ABSENT";
    if (!Number.isSafeInteger(version) || version < 0 || version > 999999) throw new Error();
    console.log(`DEV_WORKSPACE_SCHEMA core=${version} bindingCode=${code}`);
  } finally {
    if (source.isInitialized) await source.destroy();
  }
}
main().catch(() => { console.log("DEV_WORKSPACE_SCHEMA state=UNAVAILABLE"); process.exitCode = 1; });
' 2>/dev/null || true)
  case "$schema_result" in
    'DEV_WORKSPACE_SCHEMA core='*' bindingCode=PRESENT'|'DEV_WORKSPACE_SCHEMA core='*' bindingCode=ABSENT')
      printf '%s\n' "$schema_result" | awk '/^DEV_WORKSPACE_SCHEMA core=[0-9]+ bindingCode=(PRESENT|ABSENT)$/ { print; found=1 } END { if (!found) print "DEV_WORKSPACE_SCHEMA state=UNAVAILABLE" }' ;;
    *) echo 'DEV_WORKSPACE_SCHEMA state=UNAVAILABLE' ;;
  esac
else
  echo 'DEV_WORKSPACE_SCHEMA state=UNAVAILABLE'
fi

echo '=== Jira recovery summary ==='
if [ -n "$workspace_pod" ]; then
  jira_summary=$(oc -n "$namespace" exec "$workspace_pod" -- node --import tsx -e '
async function main() {
  if (process.env.AWP_ENVIRONMENT !== "NON_PROD" || process.env.AWP_SUPERADMIN_ENVIRONMENT !== "dev") throw new Error();
  const { createWorkspaceInstallationDataSource } = await import("/workspace/packages/runtime-composition/src/bootstrap/workspace-installation.ts");
  const { devQaWorkspaceId, devQaProjectId } = await import("/workspace/packages/runtime-composition/src/pilot/dev-qa-config.ts");
  const source = createWorkspaceInstallationDataSource(process.env, 5000);
  try {
    await source.initialize();
    const rows = await source.transaction(async (manager) => {
      await manager.query("SET TRANSACTION READ ONLY");
      return await manager.query(`SELECT
        COUNT(DISTINCT c.id) FILTER (WHERE c.state = $3) AS dispatched,
        COUNT(DISTINCT c.id) FILTER (WHERE c.state = $3 AND e.id IS NULL) AS dispatched_no_effect,
        COUNT(DISTINCT c.id) FILTER (WHERE c.state = $3 AND e.invocation_started_at IS NOT NULL) AS dispatched_invocation_marked,
        COUNT(DISTINCT c.id) FILTER (WHERE e.state = $4) AS ambiguous,
        COUNT(DISTINCT c.id) FILTER (WHERE e.state = $5 AND e.invocation_started_at IS NOT NULL AND e.lease_until <= clock_timestamp()) AS manual_review,
        COUNT(DISTINCT c.id) FILTER (WHERE e.state = $4 AND e.external_entity_id IS NOT NULL) AS ambiguous_external_id,
        COUNT(DISTINCT c.id) FILTER (WHERE c.state = $8) AS queued,
        COUNT(DISTINCT c.id) FILTER (WHERE c.state = $8 AND EXISTS (SELECT 1 FROM command_outbox o WHERE o.command_id = c.id AND o.workspace_id = c.workspace_id AND o.project_id = c.project_id AND ((o.state = $9 AND o.available_at <= clock_timestamp()) OR (o.state = $10 AND o.lease_until <= clock_timestamp()) OR (o.state = $11 AND o.next_republish_at <= clock_timestamp())))) AS queued_due,
        COUNT(DISTINCT c.id) FILTER (WHERE c.state = $8 AND e.id IS NULL) AS queued_no_effect,
        COUNT(DISTINCT c.id) FILTER (WHERE c.state = $8 AND NULLIF(c.payload #>> $12, $13) IS NOT NULL) AS queued_command_marked,
        COUNT(DISTINCT c.id) FILTER (WHERE c.state = $8 AND e.invocation_started_at IS NOT NULL) AS queued_jira_marked,
        COUNT(DISTINCT c.id) FILTER (WHERE c.state = $8 AND e.state = $4) AS queued_ambiguous
        FROM connector_commands c LEFT JOIN jira_effect_reconciliations e ON e.command_id = c.id
        WHERE c.workspace_id = $1 AND c.project_id = $2 AND c.operation = $6 AND c.capability_key = $7`,
        [devQaWorkspaceId, devQaProjectId, "DISPATCHED", "AMBIGUOUS", "EFFECT_IN_PROGRESS", "request.create", "operational-work-item", "QUEUED", "READY", "LEASED", "ENQUEUED", ["metadata", "effectInvocationStartedAt"], ""]);
    });
    const keys = ["dispatched", "dispatched_no_effect", "dispatched_invocation_marked", "ambiguous", "manual_review", "ambiguous_external_id"];
    const queueKeys = ["queued", "queued_due", "queued_no_effect", "queued_command_marked", "queued_jira_marked", "queued_ambiguous"];
    if (rows.length !== 1 || [...keys, ...queueKeys].some((key) => !/^[0-9]{1,12}$/.test(String(rows[0][key])))) throw new Error();
    console.log("DEV_JIRA_RECOVERY " + keys.map((key) => `${key}=${rows[0][key]}`).join(" "));
    console.log("DEV_JIRA_QUEUE " + queueKeys.map((key) => `${key}=${rows[0][key]}`).join(" "));
  } finally {
    if (source.isInitialized) await source.destroy();
  }
}
main().catch(() => { console.log("DEV_JIRA_RECOVERY state=UNAVAILABLE"); process.exitCode = 1; });
' 2>/dev/null || true)
  printf '%s\n' "$jira_summary" | awk '/^DEV_JIRA_RECOVERY dispatched=[0-9]+ dispatched_no_effect=[0-9]+ dispatched_invocation_marked=[0-9]+ ambiguous=[0-9]+ manual_review=[0-9]+ ambiguous_external_id=[0-9]+$/ { print; found=1 } END { if (!found) print "DEV_JIRA_RECOVERY state=UNAVAILABLE" }'
  printf '%s\n' "$jira_summary" | awk '/^DEV_JIRA_QUEUE queued=[0-9]+ queued_due=[0-9]+ queued_no_effect=[0-9]+ queued_command_marked=[0-9]+ queued_jira_marked=[0-9]+ queued_ambiguous=[0-9]+$/ { print; found=1 } END { if (!found) print "DEV_JIRA_QUEUE state=UNAVAILABLE" }'
else
  echo 'DEV_JIRA_RECOVERY state=UNAVAILABLE'
  echo 'DEV_JIRA_QUEUE state=UNAVAILABLE'
fi

echo '=== Jira search preflight ==='
if [ -n "$worker_pod" ]; then
  jira_preflight=$(oc -n "$namespace" exec "$worker_pod" -- node --import tsx -e '
async function main() {
  let stage = "ENV_DENIED";
  const root = "/workspace/packages/runtime-composition/src";
  const runtime = await import(`${root}/index.ts`);
  if (!runtime.devJiraOnlyWorker({ component: "worker", env: process.env }) || process.env.AWP_DEV_WORKER_CONFIG_SOURCE !== "DB") {
    console.log("DEV_JIRA_SEARCH_PREFLIGHT code=ENV_DENIED"); return;
  }
  stage = "DATABASE_UNAVAILABLE";
  const source = runtime.createWorkspaceInstallationDataSource(process.env, 5000);
  try {
    await source.initialize();
    stage = "DEPLOYMENT_UNAVAILABLE";
    const options = { component: "worker", env: process.env };
    const deployment = await runtime.loadDevQaDeployment(source, { workspaceId: runtime.devQaWorkspaceId, projectId: runtime.devQaProjectId }, process.env.AWP_RUNTIME_IMAGE_DIGEST || "", process.env, "worker");
    if (deployment.workspaceId !== runtime.devQaWorkspaceId || deployment.projectIds.length !== 1 || deployment.projectIds[0] !== runtime.devQaProjectId) throw new Error();
    const approved = await new runtime.PublishedDeploymentReferences(source, deployment, 5000, options).load(deployment, AbortSignal.timeout(5000));
    stage = "POLICY_DENIED";
    const network = approved.publications.filter((item) => item.kind === "NETWORK_POLICY" && item.ref.id === deployment.networkPolicyRef.id);
    if (network.length !== 1) throw new Error();
    const transport = new runtime.PinnedNetworkTransport({ ...network[0].document, ref: network[0].ref });
    const endpoint = transport.policy.endpoints.find((item) => item.origin === "https://tasks.sberdevices.ru");
    const route = endpoint?.routes.find((item) => item.match === "EXACT" && item.path === "/rest/api/2/search" && item.methods.includes("GET") && ["jql", "fields", "maxResults", "startAt"].every((key) => item.queryKeys.includes(key)));
    if (!route) throw new Error();
    stage = "BINDING_DENIED";
    const config = await runtime.generateDevCorporateVaultConfig(source, deployment, process.env, "worker");
    const connectors = config.connectors.filter((entry) => entry.grant.binding.provider === "JIRA");
    if (connectors.length !== 1) throw new Error();
    const entry = connectors[0];
    if (!entry.grant.binding.routes.some((item) => item.method === "GET" && item.path === "/rest/api/2/search" && item.match === "EXACT" && item.purpose === "CONNECTOR_READ")) throw new Error();
    const mappings = entry.credentials.filter((item) => item.credential.mapping.use.purpose === "CONNECTOR_READ" && item.credential.mapping.field === "JIRA_TOKEN");
    if (mappings.length !== 1) throw new Error();
    stage = "AUTHORITY_DENIED";
    const { TypeOrmCorporateConnectorAuthority } = await import(`${root}/pilot/connector-authority.ts`);
    const authority = new TypeOrmCorporateConnectorAuthority(source, [entry.grant]);
    if (!(await authority.authorize(entry.grant.binding, "CONNECTOR_READ", AbortSignal.timeout(5000)))) throw new Error();
    stage = "SECRET_POLICY_DENIED";
    const { PublishedVaultSecretAuthorization } = await import(`${root}/security/published-vault-authorization.ts`);
    const selected = mappings[0];
    const secret = new PublishedVaultSecretAuthorization(source, deployment.secretResolverPolicyRef, [{ mapping: selected.credential.mapping, approvedMappingHash: selected.approvedMappingHash }], async (_use, signal) => await authority.authorize(entry.grant.binding, "CONNECTOR_READ", signal), 1000, options);
    if (!(await secret.authorize(selected.credential.mapping.use, selected.credential.mapping, AbortSignal.timeout(5000)))) throw new Error();
    stage = "OK";
  } finally {
    if (source.isInitialized) await source.destroy();
    console.log(`DEV_JIRA_SEARCH_PREFLIGHT code=${stage}`);
  }
}
main().catch(() => { if (process.env.AWP_ENVIRONMENT !== "NON_PROD" || process.env.AWP_SUPERADMIN_ENVIRONMENT !== "dev") console.log("DEV_JIRA_SEARCH_PREFLIGHT code=ENV_DENIED"); });
' 2>/dev/null || true)
  printf '%s\n' "$jira_preflight" | awk '/^DEV_JIRA_SEARCH_PREFLIGHT code=(OK|ENV_DENIED|DATABASE_UNAVAILABLE|DEPLOYMENT_UNAVAILABLE|POLICY_DENIED|BINDING_DENIED|AUTHORITY_DENIED|SECRET_POLICY_DENIED)$/ { print; found=1 } END { if (!found) print "DEV_JIRA_SEARCH_PREFLIGHT code=UNAVAILABLE" }'
else
  echo 'DEV_JIRA_SEARCH_PREFLIGHT code=UNAVAILABLE'
fi

echo '=== Jira read-only search ==='
if [ "${AWP_DIAG_JIRA_SEARCH:-}" = true ] && [ -n "$worker_pod" ]; then
  jira_search=$(oc -n "$namespace" exec -i "$worker_pod" -- node --import tsx --input-type=module - --run < tools/deploy/diag-jira-search.mjs 2>/dev/null || true)
  printf '%s\n' "$jira_search" | awk '/^DEV_JIRA_SEARCH found=[0-9]+ multiple=[0-9]+ unconfirmed=[0-9]+$/ || /^DEV_JIRA_SEARCH state=UNAVAILABLE stage=(IMPORT|ENVIRONMENT|DATABASE_CONFIG|DATABASE_CONNECT|DEPLOYMENT|PUBLICATIONS|RUNTIME_CONFIG|NETWORK_CONFIG|CONNECTOR_CONFIG|QUEUE_READ|LOOKUP)$/ { print; found=1 } END { if (!found) print "DEV_JIRA_SEARCH state=UNAVAILABLE" }'
else
  echo 'DEV_JIRA_SEARCH state=DISABLED'
fi

for pod in "$hermes_pod" "$qa_pod"; do
  [ -n "$pod" ] || continue
  echo "=== $pod: /vault/secrets filenames ==="
  if names=$(oc -n "$namespace" exec "$pod" -- ls -1 /vault/secrets 2>/dev/null); then
    printf '%s\n' "$names" | awk '/^[a-zA-Z0-9._-]+$/ { print }' || true
  else
    echo 'Список файлов недоступен (exec или каталог).'
  fi
done

echo '=== QA API Vault ==='
if [ -n "$qa_pod" ]; then
  vault_config=$(oc -n "$namespace" get pod "$qa_pod" -o 'jsonpath={.spec.initContainers[?(@.name=="vault-agent-init")].env[?(@.name=="VAULT_CONFIG")].value}' 2>/dev/null || true)
  if [ -z "$vault_config" ]; then
    vault_config=$(oc -n "$namespace" get pod "$qa_pod" -o 'jsonpath={.spec.initContainers[?(@.name=="vault-agent")].env[?(@.name=="VAULT_CONFIG")].value}' 2>/dev/null || true)
  fi
  printf '%s' "$vault_config" | oc -n "$namespace" exec -i "$qa_pod" -- node -e '
const fs = require("node:fs/promises");
const dns = require("node:dns/promises");
async function main() {
  for (const host of ["tasks.sberdevices.ru", "git.sberdevices.ru", "mm.sberdevices.ru"]) {
    try {
      const addresses = await dns.lookup(host, { all: true });
      console.log("QA_API_DNS", host, addresses.map(item => item.address).join(","));
    } catch { console.log("QA_API_DNS_UNAVAILABLE", host); }
  }
  let encoded = "";
  for await (const chunk of process.stdin) {
    encoded += chunk;
    if (encoded.length > 131072) throw new Error();
  }
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) { console.log("VAULT_AGENT_CONFIG_UNAVAILABLE"); return; }
  const config = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  const method = config?.auto_auth?.method;
  const type = method?.type;
  const mount = method?.mount_path;
  const role = method?.config?.role;
  const tokenPath = method?.config?.token_path;
  const address = config?.vault?.address;
  const show = (name, value) => console.log(name, typeof value === "string" && /^[A-Za-z0-9._:/-]{1,512}$/.test(value) ? value : "UNAVAILABLE");
  show("VAULT_AGENT_AUTH_TYPE", type);
  show("VAULT_AGENT_MOUNT_PATH", mount);
  show("VAULT_AGENT_ROLE", role);
  show("VAULT_AGENT_TOKEN_PATH", tokenPath);
  show("VAULT_AGENT_ADDRESS", address);
  let origin;
  try { origin = new URL(address); } catch { console.log("VAULT_AGENT_CONFIG_INVALID"); return; }
  if (type !== "kubernetes" || typeof mount !== "string" || !/^auth\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?$/.test(mount) ||
      typeof role !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(role) ||
      origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash ||
      (tokenPath !== undefined && tokenPath !== "" && (typeof tokenPath !== "string" || !/^\/var\/run\/secrets\/[A-Za-z0-9_./-]+$/.test(tokenPath) || tokenPath.split("/").includes("..")))) {
    console.log("VAULT_AGENT_CONFIG_INVALID"); return;
  }
  const namespace = config?.vault?.namespace;
  if (namespace !== undefined && (typeof namespace !== "string" || !/^[A-Za-z0-9_/-]{0,256}$/.test(namespace))) {
    console.log("VAULT_AGENT_CONFIG_INVALID"); return;
  }
  const jwt = (await fs.readFile(tokenPath || "/var/run/secrets/kubernetes.io/serviceaccount/token", "utf8")).trim();
  const headers = { "content-type": "application/json", ...(namespace ? { "x-vault-namespace": namespace } : {}) };
  const login = await fetch(`${origin.origin}/v1/${mount.replace(/\/$/, "")}/login`, {
    method: "POST", headers,
    body: JSON.stringify({ role, jwt }), signal: AbortSignal.timeout(8000), redirect: "error"
  });
  console.log("VAULT_LOGIN_HTTP", login.status);
  if (!login.ok) {
    try {
      const failure = await login.json();
      if (Array.isArray(failure?.errors)) for (const error of failure.errors) {
        if (typeof error === "string") console.log("VAULT_LOGIN_ERROR", error.replaceAll(jwt, "[REDACTED]").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 1024));
      }
    } catch { console.log("VAULT_LOGIN_ERROR_UNAVAILABLE"); }
    return;
  }
  const auth = await login.json();
  const token = auth?.auth?.client_token;
  if (typeof token !== "string" || !token) { console.log("VAULT_LOGIN_INVALID"); return; }
  const response = await fetch(`${origin.origin}/v1/rndml/data/team-workflow-platform/workspace`, {
    headers: { "x-vault-token": token, ...(namespace ? { "x-vault-namespace": namespace } : {}) }, signal: AbortSignal.timeout(8000), redirect: "error"
  });
  console.log("VAULT_KV_HTTP", response.status);
  if (!response.ok) { await response.body?.cancel(); return; }
  const result = await response.json();
  const fields = result?.data?.data;
  const version = result?.data?.metadata?.version;
  if (!fields || typeof fields !== "object" || Array.isArray(fields) || !Number.isSafeInteger(version) || version < 1) {
    console.log("VAULT_KV_INVALID"); return;
  }
  console.log("VAULT_KV_VERSION", version);
  for (const field of Object.keys(fields).sort()) {
    if (/^[A-Za-z0-9_-]{1,128}$/.test(field)) console.log("VAULT_KV_FIELD", field);
  }
  async function checkJira() {
  const jiraToken = fields.JIRA_TOKEN;
  if (typeof jiraToken !== "string" || !jiraToken) {
    console.log("JIRA_TOKEN_UNAVAILABLE"); return;
  }
  console.log("JIRA_TOKEN_LENGTH", jiraToken.length);
  console.log("JIRA_TOKEN_HAS_COLON", jiraToken.includes(":"));
  console.log("JIRA_TOKEN_EDGE_WHITESPACE", /^\s|\s$/.test(jiraToken));
  const permissions = ["BROWSE_PROJECTS", "CREATE_ISSUES", "EDIT_ISSUES", "TRANSITION_ISSUES", "ADD_COMMENTS"];
  const jiraHeaders = { authorization: `Bearer ${jiraToken}` };
  const showAuthHeaders = (response, label) => {
    if (response.status !== 401) return;
    for (const name of ["X-Seraph-LoginReason", "X-AUSERNAME"]) {
      const value = response.headers.get(name);
      console.log(label, name, typeof value === "string" && /^[A-Za-z0-9._@-]{1,128}$/.test(value) &&
        !value.includes(jiraToken) && !value.includes(token) && !value.includes(jwt) ? value : "UNAVAILABLE");
    }
  };
  if (!/[\r\n]/.test(jiraToken)) {
    const myself = await fetch("https://tasks.sberdevices.ru/rest/api/2/myself", {
      headers: jiraHeaders, signal: AbortSignal.timeout(8000), redirect: "error"
    });
    console.log("JIRA_MYSELF_HTTP", myself.status);
    if (myself.status === 401) console.log("JIRA_MYSELF_UNAUTHORIZED_401");
    showAuthHeaders(myself, "JIRA_MYSELF_HEADER");
    if (myself.ok) {
      const user = await myself.json();
      if (typeof user?.name === "string" && /^[A-Za-z0-9._@-]{1,128}$/.test(user.name) &&
          !user.name.includes(jiraToken) && !user.name.includes(token)) console.log("JIRA_MYSELF_NAME", user.name);
      else console.log("JIRA_MYSELF_NAME_UNAVAILABLE");
    } else await myself.body?.cancel();
  } else console.log("JIRA_BEARER_INVALID_HEADER");
  if (jiraToken.includes(":")) {
    try {
      const basic = await fetch("https://tasks.sberdevices.ru/rest/api/2/myself", {
        headers: { authorization: `Basic ${Buffer.from(jiraToken, "utf8").toString("base64")}` },
        signal: AbortSignal.timeout(8000), redirect: "error"
      });
      console.log("JIRA_BASIC_HTTP", basic.status);
      await basic.body?.cancel();
    } catch { console.log("JIRA_BASIC_UNAVAILABLE"); }
  }
  if (/[\r\n]/.test(jiraToken)) return;
  const query = new URLSearchParams({ projectKey: "RNDB2C", permissions: permissions.join(",") });
  const access = await fetch(`https://tasks.sberdevices.ru/rest/api/2/mypermissions?${query}`, {
    headers: jiraHeaders, signal: AbortSignal.timeout(8000), redirect: "error"
  });
  console.log("JIRA_PERMISSIONS_HTTP", access.status);
  if (access.status === 401) console.log("JIRA_PERMISSIONS_UNAUTHORIZED_401");
  showAuthHeaders(access, "JIRA_PERMISSIONS_HEADER");
  if (access.ok) {
    const data = await access.json();
    for (const permission of permissions) {
      const allowed = data?.permissions?.[permission]?.havePermission;
      console.log("JIRA_PERMISSION", permission, typeof allowed === "boolean" ? String(allowed) : "UNKNOWN");
    }
  } else await access.body?.cancel();
  }
  try { await checkJira(); } catch { console.log("JIRA_DIAGNOSTIC_UNAVAILABLE"); }
  async function checkMattermost() {
  const mattermostToken = fields.MATTERMOST_BOT_TOKEN;
  if (typeof mattermostToken !== "string" || !mattermostToken) {
    console.log("MATTERMOST_BOT_TOKEN_UNAVAILABLE"); return;
  }
  console.log("MATTERMOST_BOT_TOKEN_LENGTH", mattermostToken.length);
  console.log("MATTERMOST_BOT_TOKEN_EDGE_WHITESPACE", /^\s|\s$/.test(mattermostToken));
  if (/[\r\n]/.test(mattermostToken)) { console.log("MATTERMOST_BEARER_INVALID_HEADER"); return; }
  const mattermostHeaders = { authorization: `Bearer ${mattermostToken}` };
  try {
    const userResponse = await fetch("https://mm.sberdevices.ru/api/v4/users/me", {
      headers: mattermostHeaders, signal: AbortSignal.timeout(8000), redirect: "error"
    });
    console.log("MATTERMOST_ME_HTTP", userResponse.status);
    if (userResponse.status === 200) {
      const user = await userResponse.json();
      const username = user?.username;
      const jiraToken = fields.JIRA_TOKEN;
      console.log("MATTERMOST_USERNAME", typeof username === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(username) &&
        !username.includes(mattermostToken) && !username.includes(token) && !username.includes(jwt) &&
        !(typeof jiraToken === "string" && jiraToken && username.includes(jiraToken)) ? username : "UNAVAILABLE");
      console.log("MATTERMOST_IS_BOT", typeof user?.is_bot === "boolean" ? String(user.is_bot) : "UNAVAILABLE");
    } else await userResponse.body?.cancel();
  } catch { console.log("MATTERMOST_ME_UNAVAILABLE"); }
  try {
    const membership = await fetch("https://mm.sberdevices.ru/api/v4/channels/knqa7tsun7fht8stxzh6zifa9o/members/me", {
      headers: mattermostHeaders, signal: AbortSignal.timeout(8000), redirect: "error"
    });
    console.log("MATTERMOST_MEMBERSHIP_HTTP", membership.status);
    await membership.body?.cancel();
  } catch { console.log("MATTERMOST_MEMBERSHIP_UNAVAILABLE"); }
  }
  await checkMattermost();
  const gitlabToken = fields.GITLAB_TOKEN;
  if (typeof gitlabToken !== "string" || !gitlabToken) {
    console.log("GITLAB_TOKEN_UNAVAILABLE"); return;
  }
  console.log("GITLAB_TOKEN_LENGTH", gitlabToken.length);
  console.log("GITLAB_TOKEN_EDGE_WHITESPACE", /^\s|\s$/.test(gitlabToken));
  if (/[\r\n]/.test(gitlabToken)) { console.log("GITLAB_TOKEN_INVALID_HEADER"); return; }
  const gitlabHeaders = { "PRIVATE-TOKEN": gitlabToken };
  const secrets = [gitlabToken, token, jwt, fields.JIRA_TOKEN, fields.MATTERMOST_BOT_TOKEN].filter(value => typeof value === "string" && value);
  const safe = (value, pattern) => typeof value === "string" && pattern.test(value) &&
    secrets.every(secret => !value.includes(secret)) ? value : "UNAVAILABLE";
  async function gitlabGet(label, path, consume) {
    try {
      const response = await fetch(`https://git.sberdevices.ru${path}`, {
        headers: gitlabHeaders, signal: AbortSignal.timeout(8000), redirect: "error"
      });
      console.log(`GITLAB_${label}_HTTP`, response.status);
      if (response.ok) consume(await response.json());
      else await response.body?.cancel();
    } catch { console.log(`GITLAB_${label}_UNAVAILABLE`); }
  }
  await gitlabGet("VERSION", "/api/v4/version", data => {
    console.log("GITLAB_VERSION", safe(data?.version, /^[A-Za-z0-9._+-]{1,128}$/));
  });
  await gitlabGet("USER", "/api/v4/user", data => {
    console.log("GITLAB_USERNAME", safe(data?.username, /^[A-Za-z0-9._-]{1,128}$/));
    console.log("GITLAB_USER_BOT", typeof data?.bot === "boolean" ? String(data.bot) : "UNAVAILABLE");
  });
  await gitlabGet("TOKEN_SELF", "/api/v4/personal_access_tokens/self", data => {
    const scopes = Array.isArray(data?.scopes) && data.scopes.length <= 100 ?
      data.scopes.map(scope => safe(scope, /^[A-Za-z0-9_:-]{1,128}$/)).join(",") : "UNAVAILABLE";
    console.log("GITLAB_TOKEN_SCOPES", scopes);
    console.log("GITLAB_TOKEN_ACTIVE", typeof data?.active === "boolean" ? String(data.active) : "UNAVAILABLE");
    console.log("GITLAB_TOKEN_EXPIRES_AT", data?.expires_at === null ? "null" : safe(data?.expires_at, /^\d{4}-\d{2}-\d{2}$/));
  });
  await gitlabGet("PROJECTS", "/api/v4/projects?membership=true&simple=true&per_page=100", data => {
    if (!Array.isArray(data)) { console.log("GITLAB_PROJECTS_INVALID"); return; }
    console.log("GITLAB_PROJECTS_COUNT", data.length);
    for (const project of data) {
      const id = Number.isSafeInteger(project?.id) && project.id > 0 ? String(project.id) : "UNAVAILABLE";
      console.log("GITLAB_PROJECT", id, safe(project?.path_with_namespace, /^[A-Za-z0-9._/-]{1,512}$/));
    }
  });
}
main().catch(() => console.log("VAULT_DIAGNOSTIC_FAILED"));
' 2>/dev/null || echo 'VAULT_DIAGNOSTIC_UNAVAILABLE'
else
  echo 'VAULT_DIAGNOSTIC_UNAVAILABLE'
fi

node_diagnostics='
const dns = require("node:dns/promises");
const fs = require("node:fs");
const hosts = (process.argv[1] || "").split(",");
async function main() {
  for (const raw of hosts) {
    const host = raw.trim();
    if (!/^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host)) {
      console.log("INVALID_HOST"); continue;
    }
    try {
      const addresses = await dns.lookup(host, { all: true });
      console.log("DNS", host, addresses.map(item => item.address).join(","));
    } catch (error) { console.log("DNS", host, /^[A-Z0-9_]+$/.test(error.code || "") ? error.code : "ERROR"); }
    try {
      const response = await fetch(`https://${host}/`, { signal: AbortSignal.timeout(8000), redirect: "manual" });
      console.log("FETCH", host, response.status);
      await response.body?.cancel();
    } catch (error) {
      const code = error.cause?.code || error.code;
      console.log("FETCH", host, typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "ERROR");
    }
  }
  if (process.argv[2] === "config") {
    const path = ["/etc/awp/hermes/config.json", "/vault/secrets/config"].find(item => fs.existsSync(item));
    if (!path) { console.log("CONFIG_UNAVAILABLE"); return; }
    try {
      const config = JSON.parse(fs.readFileSync(path, "utf8"));
      const mode = ["deterministic", "openai-compatible"].includes(config.mode) ? config.mode : "UNKNOWN";
      const ref = config.network?.ref;
      const safeRef = ref?.id === "hermes-model-network" && Number.isSafeInteger(ref.version)
        && /^sha256:[a-f0-9]{64}$/.test(ref.contentHash || "")
        ? { id: ref.id, version: ref.version, contentHash: ref.contentHash } : null;
      const endpoint = config.endpoint === "https://llm-router-dev.apps.advosd.sberdevices.ru/v1/chat/completions" ? config.endpoint : undefined;
      const model = config.model === "ihub/deepseek-v4.1-flash" ? config.model : undefined;
      console.log("CONFIG_SOURCE", path === "/etc/awp/hermes/config.json" ? "CONFIGMAP_PATH" : "VAULT_PATH");
      console.log("CONFIG_SAFE_PREVIEW", JSON.stringify({ mode, endpoint, model, network: { ref: safeRef } }).slice(0, 300));
    } catch { console.log("CONFIG_INVALID_OR_UNREADABLE"); }
  }
}
main().catch(() => console.log("DIAGNOSTIC_ERROR"));
'

echo '=== DNS and HTTPS ==='
if [ -n "$hermes_pod" ] && oc -n "$namespace" exec "$hermes_pod" -- node -e "$node_diagnostics" "$hosts" config 2>/dev/null; then
  :
elif [ -n "$workspace_pod" ]; then
  echo 'Hermes exec недоступен; пробуем workspace (CONFIG Hermes недоступен).'
  oc -n "$namespace" exec "$workspace_pod" -- node -e "$node_diagnostics" "$hosts" 2>/dev/null || echo 'Exec workspace недоступен или Node.js не запустился.'
else
  echo 'Exec Hermes недоступен; pod workspace не найден.'
fi
