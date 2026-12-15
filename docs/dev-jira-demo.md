# Jira dev demo

## Ограничения демо

Для проекта 014a1180-bd9d-4904-9b77-91e917967aaa при `AWP_ENVIRONMENT=NON_PROD` и `AWP_SUPERADMIN_ENVIRONMENT=dev` bootstrap публикует от SERVICE identity и с аудитом демо-ревизии JQL, пустой схемы входа перехода, safety evidence и risk acceptance, а также connection, mapping, профиль и binding фиксированного проекта. Подтверждение человеком для этих демо-объектов обходится; запись risk acceptance не означает принятия риска человеком. Safety evidence ограничена утверждением о конфигурации create-only и не подтверждает работу Jira. Переходы и другие операции изменения отключены.

Демо QA context, risk review policy и их минимальные target/scope/checklist-политики также публикуются SERVICE identity с аудитом только для указанного проекта и двух dev-флагов. Подписи человека и принятие риска человеком не подразумеваются; эти политики служат исключительно демонстрации.
