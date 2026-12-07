# Dev: Vault для qa-api

## Важно до заполнения

Эти значения — шаблоны, не действующие секреты и не подтверждение готовности стенда.
`<ЗАПОЛНИТЬ: ...>` заменяется согласованным значением; где ожидается число,
массив или объект, замените всю строку placeholder значением нужного типа.
Не добавляйте значения токенов и приватные ключи в git или логи. Один JSON-файл
ниже означает **текст JSON в одном поле KV**, а не вложенный объект в Vault.
`AWP_RUNTIME_IMAGE_DIGEST` — обычная строка, не JSON.

**Без Jira/Mattermost текущий qa-api не стартует как работающий корпоративный
QA host.** Composition `qa-jira-gitlab-mattermost-test` требует три binding и
три grant на каждый проект: Jira, GitLab, Mattermost; валидируются публикации,
service identity, network policy и mappings. Пустые или выдуманные bindings не
обходят проверки. Для запуска без провайдеров нужен отдельный реализованный и
безопасно ограниченный режим; переключателя в этом host нет. Существующий
`start:workspace` — другой host, не замена корпоративному QA API. Только
девять указанных полей также недостаточны для запуска.

Нужны также существующие `DATABASE_URL`, `WORKSPACE_CONFIG`, `SESSION_KEYS`,
`OIDC_CLIENT_SECRET`, `AWP_IDENTITY_ISSUER`, `AWP_IDENTITY_AUDIENCE`, миграции,
актуальные опубликованные policy/binding в БД, полномочия, сеть и TLS. Issuer,
audience, browser/callback и identity policy должны совпадать с workspace config.
Нужен защищённый постоянный writable volume для публичной истории ключей;
в текущем `envs/qa-api-advosd-dev.yaml` он не смонтирован. Vault Transit,
Kubernetes auth, политики Vault и SERVICE grants подготавливаются отдельно.
Конкретные публикации и режим без провайдеров требуют работы команды приложения.

## 1. Deployment policy и digest

В защищённой рабочей директории **вне репозитория** создайте шаблоны из примеров
текущей ревизии. Исходные файлы — часть этой инструкции: команда выдаёт полный
JSON, а не сокращённую схему. Для всех placeholder значений, включая `null` и
пустой `projectIds`, запросите согласованные данные у команды приложения.

```bash
export REPO="$(pwd)"  # выполнить из корня репозитория
umask 077
mkdir -p /tmp/qa-api-vault-dev
cd /tmp/qa-api-vault-dev
cp "$REPO/docs/deployment/worker-vault-values/deployment-policy.example.json" deployment.json
cp "$REPO/docs/deployment/worker-vault-values/corporate-vault-config.example.json" vault.json
cp "$REPO/infra/deploy/corporate-qa.config.example.json" qa.json
```

`deployment.json` → `AWP_DEPLOYMENT_CONFIG`:

- `<ЗАПОЛНИТЬ: deploymentId, workspaceId и projectIds из утверждённого deployment AWP>`.
- `<ЗАПОЛНИТЬ: imageDigest по manifest digest опубликованного образа CI/registry>`;
  он же должен быть реально установленным digest pod и значением
  `AWP_RUNTIME_IMAGE_DIGEST` вида `sha256:<64 строчных hex>`, например получить
  через `crane digest <repository>:<tag>` и сверить с `imageID` pod; учитывайте
  index/manifest multi-arch. Commit SHA или digest Dockerfile не подходят.
- `<ЗАПОЛНИТЬ: refs всех трёх connectorBindings и девяти *Ref из текущих публикаций AWP>`:
  `id`, числовой `version`, `contentHash` должны точно соответствовать БД.
- `<ЗАПОЛНИТЬ: URL и allowedOrigin каждого endpoint у владельца стенда>`; HTTPS,
  origin без пути, он должен совпадать с origin URL.
- `integration`, `non-local`, `NON_PROD`, `qa-jira-gitlab-mattermost-test`,
  `GITLAB_ONLY` — значения примера для текущего dev manifest. Изменять только
  вместе с командой приложения и публикациями. Порядок массивов значим.

## 2. Один deploymentPolicyHash

После окончательного заполнения `deployment.json`, из корня репозитория с
установленными зависимостями и зафиксированными Node/pnpm:

```bash
cd "$REPO"
pnpm exec tsx --tsconfig tsconfig.base.json -e 'import {readFileSync} from "node:fs"; import {pilotContentHash} from "./packages/platform-core/src/index.ts"; console.log(pilotContentHash(JSON.parse(readFileSync(process.argv[1], "utf8"))))' /tmp/qa-api-vault-dev/deployment.json
```

Вставьте результат точно в `deploymentPolicyHash` файлов `vault.json`,
`qa.json`, `agent.json`, `signing.json`, `report-locators.json`. В
`report-policy.json` и inventory этого поля **нет**. Это hash разобранного
объекта по реализации проекта, а не `sha256sum` текстового файла; изменение
policy требует пересчёта и обновления всех файлов и согласованных публикаций.
Для каждого Vault credential отдельно считается `approvedMappingHash` той же
функцией от объекта `credential.mapping`, а не от deployment.

## 3. CORPORATE_VAULT_CONFIG

`vault.json` → `CORPORATE_VAULT_CONFIG`. Шаблон содержит полный набор полей для
трёх провайдеров одного проекта. Для каждого проекта deployment повторите все
три записи. Все `<...>` в исходном шаблоне означают:
`<ЗАПОЛНИТЬ: соответствующий параметр у Vault owner, владельца интеграции или команды AWP>`.
`vaultOrigin`, namespace, Kubernetes auth mount, role и файл service-account JWT
согласовать с Vault owner; origin должен совпадать с endpoint `vault` в policy.
`grant` содержит опубликованные binding/profile/connection и SERVICE identity,
permissions и минимальный allowlist routes. Пример routes неполон — согласуйте
все реальные операции. Для GitLab `numericProjectId` — положительное число.
Credentials содержат только ссылки: mount/path/field/version и `secretRef`
согласуются с Vault owner; реальные токены хранятся в отдельных KV путях.
Read/write/webhook требуют подходящих назначений и отдельных секретов. Выдать
доступ Kubernetes service account к этим путям и к Transit, а не помещать
значения в `vault.json`. Подробные ограничения: `docs/deployment/worker-vault-values/README.md`.

## 4. CORPORATE_QA_CONFIG

`qa.json` → `CORPORATE_QA_CONFIG`. Это полный пример из
`infra/deploy/corporate-qa.config.example.json`; каждый `REPLACE_*` означает
`<ЗАПОЛНИТЬ: соответствующий согласованный pin, ID или hash из публикации AWP/владельца Jira>`.
В каждом из четырёх массивов pins нужна ровно одна запись на каждый проект
deployment; refs и authority должны соответствовать опубликованным ревизиям.
`maximumProjectionAgeMs` и права `stepUpPermissions` согласовать с QA/Security.
Не помещать токены в этот файл.

## 5. CORPORATE_AGENT_CONFIG

`agent.json` → `CORPORATE_AGENT_CONFIG`; по записи на проект, `actions` должен
содержать хотя бы одно согласованное сопоставление: пустой массив отклоняет host.

```json
{
  "schemaVersion": 1,
  "deploymentPolicyHash": "<ЗАПОЛНИТЬ: hash из раздела 2>",
  "projects": [{
    "workspaceId": "<ЗАПОЛНИТЬ: workspaceId из deployment>",
    "projectId": "<ЗАПОЛНИТЬ: projectId из deployment>",
    "servicePrincipalId": "<ЗАПОЛНИТЬ: SERVICE principal ID из IAM AWP>",
    "serviceIdentity": {
      "issuer": "<ЗАПОЛНИТЬ: issuer SERVICE identity у IAM>",
      "subject": "<ЗАПОЛНИТЬ: subject SERVICE identity у IAM>",
      "serviceKey": "<ЗАПОЛНИТЬ: serviceKey SERVICE identity у IAM>"
    },
    "actions": [{"action":"<ЗАПОЛНИТЬ: утверждённое действие skill>","humanPermission":"<ЗАПОЛНИТЬ: право человека из IAM>","servicePermission":"<ЗАПОЛНИТЬ: право SERVICE из IAM>"}]
  }]
}
```

При включении действий каждый элемент — `{"action":"...","humanPermission":"...",
"servicePermission":"..."}` по утверждённой карте прав. JSON не выдаёт права IAM.

## 6. Ключ evidence и CORPORATE_SIGNING_CONFIG

Подпись корпоративного evidence идёт через Vault Transit Ed25519; закрытый ключ
генерируется **внутри Transit**, не экспортируется и в репозиторий не попадает.
Отчётные ключи раздела 7 — отдельные ключи исполнителей отчётов.
Следующий скрипт выполняет оператор Vault с правами создания ключа и чтения его
публичной части. Не запускайте повторно с другим ключом под тем же именем без
согласованной процедуры ротации. Укажите настоящий mount и уникальное имя:

```bash
export TRANSIT_MOUNT='<ЗАПОЛНИТЬ: Transit mount у Vault owner>'
export KEY_NAME='<ЗАПОЛНИТЬ: уникальное имя ключа для проекта>'
vault write "$TRANSIT_MOUNT/keys/$KEY_NAME" type=ed25519 exportable=false allow_plaintext_backup=false
vault read -format=json "$TRANSIT_MOUNT/keys/$KEY_NAME" \
  | jq -er '.data.keys["1"].public_key' > /tmp/qa-api-vault-dev/public-key.txt
```

Если Transit уже настроен или версия ключа не `1`, согласуйте текущую версию и
замените `1` в скрипте и конфигурации. Публичный ключ нужно преобразовать в JWK,
опубликовать через реализацию архива и получить точный `publicKeyRef`. Запустите
следующую команду там, где доступен тот же постоянный volume, что и в pod:

```bash
export WORKSPACE_ID='<ЗАПОЛНИТЬ: workspaceId из deployment>'
export PROJECT_ID='<ЗАПОЛНИТЬ: projectId из deployment>'
export KEY_VERSION=1
export KEY_ARCHIVE='<ЗАПОЛНИТЬ: абсолютный путь к постоянному volume>'
cd "$REPO"
pnpm exec tsx --tsconfig tsconfig.base.json -e '
import {readFileSync} from "node:fs";
import {createPublicKey} from "node:crypto";
import {FilePublicKeyHistory} from "./packages/runtime-composition/src/security/public-key-history.ts";
const {WORKSPACE_ID, PROJECT_ID, KEY_NAME, KEY_VERSION, KEY_ARCHIVE} = process.env;
if (!WORKSPACE_ID || !PROJECT_ID || !KEY_NAME || !KEY_ARCHIVE || !/^[1-9][0-9]*$/.test(KEY_VERSION ?? "")) throw Error("missing input");
const version = Number(KEY_VERSION);
const publicKey = readFileSync("/tmp/qa-api-vault-dev/public-key.txt", "utf8").trim();
const raw = publicKey.startsWith("-----BEGIN") ? undefined : Buffer.from(publicKey, "base64");
if (raw && (raw.length !== 32 || raw.toString("base64") !== publicKey)) throw Error("invalid Ed25519 public key");
const jwk = raw ? {kty:"OKP", crv:"Ed25519", x:raw.toString("base64url")} : createPublicKey(publicKey).export({format:"jwk"});
console.log(JSON.stringify(new FilePublicKeyHistory(KEY_ARCHIVE, {workspaceId:WORKSPACE_ID, projectId:PROJECT_ID}).publish(`${KEY_NAME}:${version}`, version, jwk)));
'
```

Проверьте права владельца каталога, backup/retention и постоянное монтирование в
pod по тому же пути. Имя `kid` имеет вид `keyName:version`; сохраните выведенный
public-only ref. Нужны права Vault на `transit/sign/<keyName>` и права AWP для
SERVICE identity; сам config их не выдаёт. Для каждого проекта повторите запись:

```json
{
  "schemaVersion": 1,
  "deploymentPolicyHash": "<ЗАПОЛНИТЬ: hash из раздела 2>",
  "publicKeyHistoryDirectory": "<ЗАПОЛНИТЬ: абсолютный путь смонтированного архива>",
  "projects": [{
    "grant": {
      "configuration": {
        "workspaceId": "<ЗАПОЛНИТЬ: workspaceId из deployment>",
        "projectId": "<ЗАПОЛНИТЬ: projectId из deployment>",
        "servicePrincipalId": "<ЗАПОЛНИТЬ: ID signer SERVICE из IAM>",
        "mount": "<ЗАПОЛНИТЬ: Transit mount>",
        "keyName": "<ЗАПОЛНИТЬ: имя ключа Transit>",
        "keyVersion": 1,
        "kid": "<ЗАПОЛНИТЬ: keyName:version>",
        "publicKeyRef": {"id":"<ЗАПОЛНИТЬ: id из команды publish>","version":1,"contentHash":"<ЗАПОЛНИТЬ: contentHash из команды publish>"},
        "signingPolicyRef": {"id":"<ЗАПОЛНИТЬ: id signingPolicyRef из deployment>","version":1,"contentHash":"<ЗАПОЛНИТЬ: hash signingPolicyRef из deployment>"}
      },
      "serviceIdentity": {"issuer":"<ЗАПОЛНИТЬ: issuer из IAM>","subject":"<ЗАПОЛНИТЬ: subject из IAM>","serviceKey":"<ЗАПОЛНИТЬ: serviceKey из IAM>"},
      "permission": "<ЗАПОЛНИТЬ: согласованное право signer в IAM>"
    },
    "redactionPolicyRef": {"id":"<ЗАПОЛНИТЬ: id из публикации AWP>","version":1,"contentHash":"<ЗАПОЛНИТЬ: hash из публикации AWP>"},
    "exportPolicyRef": {"id":"<ЗАПОЛНИТЬ: id из публикации AWP>","version":1,"contentHash":"<ЗАПОЛНИТЬ: hash из публикации AWP>"},
    "trustedPublicKeys": [{"id":"<ЗАПОЛНИТЬ: id из команды publish>","version":1,"contentHash":"<ЗАПОЛНИТЬ: hash из команды publish>"}]
  }]
}
```

`signing.json` → `CORPORATE_SIGNING_CONFIG`; версии refs взять реальные, не
обязательно `1`. Текущий ключ должен входить в `trustedPublicKeys`; при ротации
сохраните предыдущие доверенные публичные ключи и архив для старых подписей.

## 7. CORPORATE_REPORT_POLICY и CORPORATE_REPORT_LOCATORS

`report-policy.json` → `CORPORATE_REPORT_POLICY`. Это не signing config evidence:
содержит публичные JWK исполнителей отчётов. Не добавлять `deploymentPolicyHash`.
Пример формы — `tests/unit/008/published-report-policy.spec.ts`; реальные значения
согласовывают QA/Security и команда приложения:

```json
{
  "schemaVersion": 1,
  "policies": [{
    "workspaceId": "<ЗАПОЛНИТЬ: workspaceId из deployment>",
    "projectId": "<ЗАПОЛНИТЬ: projectId из deployment>",
    "policyRef": {"id":"<ЗАПОЛНИТЬ: id policy>","version":1,"contentHash":"<ЗАПОЛНИТЬ: hash тела policy без policyRef>"},
    "subjectRef": {"id":"<ЗАПОЛНИТЬ: id субъекта отчёта>","version":1,"contentHash":"<ЗАПОЛНИТЬ: hash субъекта из AWP>"},
    "fingerprints": "<ЗАПОЛНИТЬ: объект fingerprints из утверждённой policy>",
    "deploymentProfiles": ["integration"],
    "executionGates": "<ЗАПОЛНИТЬ: объект отображения исполнителей на gate из утверждённой policy>",
    "maximumAgeMs": "<ЗАПОЛНИТЬ: положительное число миллисекунд по политике QA>",
    "keys": [{"executorId":"<ЗАПОЛНИТЬ: ID исполнителя>","keyRef":{"id":"<ЗАПОЛНИТЬ: id ключа>","version":1,"contentHash":"<ЗАПОЛНИТЬ: hash публичного JWK>"},"publicKey":"<ЗАПОЛНИТЬ: публичный JWK исполнителя без приватного d>"}]
  }]
}
```

`policyRef.contentHash` равен `pilotContentHash` объекта policy **без** `policyRef`
и утверждённому `IN-07.metadata.verificationPolicyRef` опубликованного input package.
Проверка использует реальные gate, fingerprints и ключи; пустой пример из unit-теста
не является разрешением на принятие отчётов. Повторить policy для каждого scope.

`report-locators.json` → `CORPORATE_REPORT_LOCATORS`:

```json
{"schemaVersion":1,"deploymentPolicyHash":"<ЗАПОЛНИТЬ: hash из раздела 2>","reports":[]}
```

Пустой массив не содержит отчётов. Для каждого отчёта добавить `workspaceId`,
`projectId`, `reportRef` (id/version/contentHash), `numericProjectId`, `jobId`,
`path` и `signature` с `executorId`, `keyRef`, `subjectRef`, `value` — данные от
утверждённого GitLab job и подписавшего исполнителя. Locator не заменяет проверку
подписи и policy; формат пути должен соответствовать правилам отчётов 008.

## 8. QA_ACCOUNT_INVENTORY

`inventory.json` → `QA_ACCOUNT_INVENTORY`. Только opaque refs, не пароли:

```json
[{"id":"<ЗАПОЛНИТЬ: id inventory из account-pool resolverRef>","version":1,"workspaceId":"<ЗАПОЛНИТЬ: workspaceId из deployment>","projectId":"<ЗАПОЛНИТЬ: projectId из deployment>","opaqueAccountRefs":["<ЗАПОЛНИТЬ: accountref://... у владельца тестовых учётных записей>"]}]
```

`resolverRef.key` должен быть `file-account-inventory`; `resourceRef` должен
содержать ID, версию и hash полного объекта inventory. Refs уникальны и имеют
формат `accountref://[a-z0-9/._-]+`; число не меньше maximumConcurrentLeases.
`[]` допустим как пустой inventory без рабочих account pools; операции, которым
нужны учётные записи, откажут.

## 9. Передача и диагностика

Передать оператору Vault заполненные файлы как JSON-текст в перечисленные поля
KV `rndml/team-workflow-platform/workspace` и digest как обычную строку. Например,
после согласования backup и прав, используя KV v2 CLI с поддержкой patch:

```bash
vault kv patch rndml/team-workflow-platform/workspace \
  AWP_DEPLOYMENT_CONFIG=@/tmp/qa-api-vault-dev/deployment.json \
  CORPORATE_VAULT_CONFIG=@/tmp/qa-api-vault-dev/vault.json \
  CORPORATE_QA_CONFIG=@/tmp/qa-api-vault-dev/qa.json \
  CORPORATE_AGENT_CONFIG=@/tmp/qa-api-vault-dev/agent.json \
  CORPORATE_SIGNING_CONFIG=@/tmp/qa-api-vault-dev/signing.json \
  CORPORATE_REPORT_POLICY=@/tmp/qa-api-vault-dev/report-policy.json \
  CORPORATE_REPORT_LOCATORS=@/tmp/qa-api-vault-dev/report-locators.json \
  QA_ACCOUNT_INVENTORY=@/tmp/qa-api-vault-dev/inventory.json \
  AWP_RUNTIME_IMAGE_DIGEST='<ЗАПОЛНИТЬ: подтверждённый sha256 digest образа>'
```

Patch сохраняет остальные поля; сначала согласуйте mount/path и CAS/version с
Vault owner. Не включайте shell tracing и не выводите значения в CI. Удалите
временные файлы после защищённой передачи по процедуре организации.

При `AWP_SUPERADMIN_ENVIRONMENT=dev` host до валидации выводит для каждого файла
`/vault/secrets` строку `CORPORATE_QA_VAULT_DIAGNOSTIC file=... status=...`.
`OK` — файл непустой и JSON синтаксически корректен (для известных текстовых
файлов — только непустой); `EMPTY` — пустой/пробельный; `NO_VALUE` — буквальный
`<no value>` из Vault template; `INVALID_JSON` — некорректный JSON; `UNREADABLE`
— ошибка чтения. `OK` не означает корректность схемы, публикаций или полномочий.
Неизвестные имена файлов проверяются как JSON. Пути и содержимое не выводятся.
Если каталог недоступен — отдельная строка `directory=UNREADABLE`; отсутствующие
файлы в перечислении не видны. Shell в манифесте читает несколько файлов через
`cat` до старта Node: при отсутствии самого файла shell может завершиться раньше
диагностики. При других значениях dev-флага диагностик нет.

Проверки из корня репозитория (запускает разработчик):

```bash
pnpm exec vitest run tests/unit/008/corporate-startup-diagnostics.spec.ts --maxWorkers=1
pnpm typecheck
```
