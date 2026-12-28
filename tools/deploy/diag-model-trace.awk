BEGIN { matched = 0 }
index($0, trace) {
  matched++
  line = $0
  lower = tolower(line)
  if (lower ~ /bearer|token|password|secret|authorization|cookie|api.?key|private.?key|prompt|messages|request.body|response.body|content|headers|credential/ || line ~ /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/ || line ~ /[[:alnum:]_.%+-]+@[[:alnum:].-]+/) {
    print "DEV_MODEL_TRACE_LINE source=" source " value=[REDACTED_SENSITIVE_LINE]"
    next
  }
  gsub(/https?:\/\/[^[:space:]"<>]+/, "[URL_REDACTED]", line)
  gsub(/[[:cntrl:]]/, " ", line)
  print "DEV_MODEL_TRACE_LINE source=" source " value=" substr(line, 1, 1000)
}
END { printf "DEV_MODEL_TRACE_RESULT source=%s matched=%d\n", source, matched }
