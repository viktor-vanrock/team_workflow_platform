NF {
  line = tolower($0)
  lines++
  if (line ~ /sglang/) counts["SGLANG"]++
  if (line ~ /deepseek/) counts["DEEPSEEK"]++
  if (line ~ /upstream.provider.temporarily.unavailable|upstream_error/) counts["UPSTREAM_UNAVAILABLE"]++
  if (line ~ /(^|[^0-9])502([^0-9]|$)|bad.gateway/) counts["HTTP_502"]++
  if (line ~ /(^|[^0-9])503([^0-9]|$)|service.unavailable/) counts["HTTP_503"]++
  if (line ~ /(^|[^0-9])504([^0-9]|$)|gateway.timeout/) counts["HTTP_504"]++
  if (line ~ /no healthy upstream|no (available |healthy )?(deployments?|models?|backends?)|no deployments? available/) counts["NO_HEALTHY_BACKEND"]++
  if (line ~ /connection refused|econnrefused/) counts["CONNECTION_REFUSED"]++
  if (line ~ /connection reset|econnreset|disconnect\/reset/) counts["CONNECTION_RESET"]++
  if (line ~ /dns|name resolution|name or service not known|enotfound|nodename nor servname/) counts["DNS"]++
  if (line ~ /timeout|timed out|deadline.exceeded/) counts["TIMEOUT"]++
  if (line ~ /tls|ssl|certificate|handshake/) counts["TLS"]++
  if (line ~ /unauthorized|forbidden|authentication|permission.denied|invalid.api.key/) counts["AUTH"]++
  if (line ~ /rate.?limit|too many requests|quota|capacity/) counts["RATE_LIMIT_OR_CAPACITY"]++
  if (line ~ /out.of.memory|cuda.*memory|oomkilled|gpu.*memory/) counts["OUT_OF_MEMORY"]++
  if (line ~ /model.{0,30}(not found|unknown|invalid)|model_not_found|no route/) counts["MODEL_OR_ROUTE"]++
  if (line ~ /invalid.{0,25}(parameter|argument|request)|unsupported.{0,25}(parameter|field|format)|bad.request/) counts["REQUEST_FORMAT"]++
  if (line ~ /traceback|exception|(^|[^a-z])error([^a-z]|$)/) counts["ERROR_OR_EXCEPTION"]++
}
END {
  printf "DEV_MODEL_LOG_SUMMARY source=%s state=OK lines=%d\n", source, lines
  for (category in counts) printf "DEV_MODEL_LOG_DETAIL source=%s category=%s lines=%d\n", source, category, counts[category]
}
