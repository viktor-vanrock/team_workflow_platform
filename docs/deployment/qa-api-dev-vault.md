# Dev: Vault для qa-api

## Важно до заполнения

Эти значения — шаблоны, не действующие секреты и не подтверждение готовности стенда.
`<ЗАПОЛНИТЬ: ...>` заменяется согласованным значением; где ожидается число,
массив или объект, замените всю строку placeholder значением нужного типа.
Не добавляйте значения токенов и приватные ключи в git или логи. Один JSON-файл
ниже означает **текст JSON в одном поле KV**, а не вложенный объект в Vault.
`AWP_RUNTIME_IMAGE_DIGEST` — обычная строка, не JSON; в dev его передаёт CI через Helm, не Vault.

## Порядок выкатки с dev bootstrap

1. Подготовьте из текущего `WORKSPACE_CONFIG` файл с каноническим identity ref:
   `pnpm deploy:workspace:configure /secure/current-workspace.json /secure/new-workspace.json --valid-until 2028-12-31T23:59:59Z`.
   Дата здесь пример: согласуйте срок с владельцем стенда. Параметр необязателен;
   команда пересчитывает refs и не изменяет входной файл. Выходной файл должен
   отсутствовать. Если hash network изменился, его версия увеличится на 1;
   identity ref изменится только при изменении identity-документа.
   Файлы держите вне репозитория. DevOps обновляет в Vault `WORKSPACE_CONFIG`
   содержимым нового файла и задаёт `AWP_DEV_BOOTSTRAP_SSO_CIDRS` в том же KV:
   список разрешённых CIDR для `sso.sberdevices.ru` через запятую, без пробелов
   внутри CIDR. Digest образа `build_workspace` передаётся через Helm;
   пустое или некорректное значение останавливает deploy.
   Нужны также существующий `DATABASE_URL`, применённые миграции и созданные
   workspace/project.
2. Задеплойте workspace с обновлённым `WORKSPACE_CONFIG`, затем запустите
   `deploy_dev_qa_api`. Его отдельный Helm pre-install/pre-upgrade Job получает
   из Vault `DATABASE_URL`, `WORKSPACE_CONFIG`, CIDR и из Helm digest; публикует policy,
   deployment и SERVICE grants. Он не записывает значения в Vault.
3. Попросите DevOps получить лог **Kubernetes Job**, а не рассчитывать, что он
   целиком попадёт в лог GitLab. Имя Job оканчивается на `-qa-runtime-bootstrap`;
   успешный Job сохраняется до следующего запуска hook. Например:

   ```bash
   kubectl -n d-rndml-infra get jobs | grep qa-runtime-bootstrap
   JOB='УКАЗАТЬ_ИМЯ_JOB_ИЗ_СПИСКА'
   kubectl -n d-rndml-infra logs "job/$JOB" -c qa-runtime-bootstrap | grep -E '^(AWP_DEPLOYMENT_CONFIG|CORPORATE_QA_CONFIG|CORPORATE_AGENT_CONFIG|deploymentPolicyHash)='
   ```

   Эти значения информационные; в Vault их вставлять не нужно.
   Вывод также содержит `DEV_RUNTIME_BOOTSTRAP_VALIDITY` с датой истечения и
   остатком в секундах. Не передавайте в лог содержимое других файлов Vault.
4. Проверьте digest из `build_workspace` (формат `sha256:` и 64 строчных
   шестнадцатеричных символа) и его совпадение с выведенным deployment.
   Bootstrap не выбирает значение по умолчанию. Новый digest создаёт следующую
   версию deployment; остальные policy и grants не меняются. Повторный запуск с
   тем же digest не создаёт новую версию. Другие изменения конфигурации по-прежнему
   могут привести к конфликту. Сразу после публикации новая версия становится
   текущей: старый qa-api может потерять readiness до rollout.
5. После deploy проверьте `/health/ready` и строки статусов провайдеров и
   `source=DB digest=... deploymentId=... version=...` в логе qa-api.

Порядок CI: `build_workspace` → `deploy_dev_hermes` → `deploy_dev_workspace` →
`deploy_dev_qa_api` → `deploy_dev_worker`. Worker читает deployment и опубликованные
ревизии из БД по тому же digest; если они ещё не опубликованы или binding неверен,
запуск завершается ошибкой. Из Vault передаётся `DATABASE_URL`; конфигурации
`AWP_DEPLOYMENT_CONFIG`, `RUNTIME_BOOTSTRAP_CONFIG` и `CORPORATE_VAULT_CONFIG`
оттуда не читаются. Jira credential resolver использует только `JIRA_TOKEN`.

Workspace нужно деплоить раньше qa-api: его bootstrap hook применяет миграции.
В production перед включением нового пути создания Jira-задач остановите все
worker старой версии, чтобы они не обходили блокировку по черновику.
Откат миграции удаляет записи блокировок; не включайте создание Jira-задач
после отката без разбирательства незавершённых операций.

Jira может самостоятельно превращать голые адреса из пользовательского текста
описания в кликабельные ссылки. Проверьте отображение адресов на стенде при
создании первой задачи.

Изменение identity ref приводит к отказу старых сессий: после обновления
`WORKSPACE_CONFIG` пользователям может понадобиться повторный вход.

Для qa-api доступен режим без провайдеров только при одновременно заданных
`AWP_QA_WITHOUT_PROVIDERS_DEV=true` и `AWP_SUPERADMIN_ENVIRONMENT=dev`. Он не
распространяется на worker и не создаёт фиктивные подключения. При наличии
опубликованного binding требуется обычная конфигурация соответствующего
провайдера. Без обоих флагов действуют обычные строгие требования.

Нужны также существующие `DATABASE_URL`, `WORKSPACE_CONFIG`, `SESSION_KEYS`,
`OIDC_CLIENT_SECRET`, `AWP_IDENTITY_ISSUER`, `AWP_IDENTITY_AUDIENCE`, миграции,
актуальные опубликованные policy/binding в БД, полномочия, сеть и TLS. Issuer,
audience, browser/callback и identity policy должны совпадать с workspace config.
Для signing нужен защищённый постоянный writable volume для публичной истории
ключей; в текущем `envs/qa-api-advosd-dev.yaml` он не смонтирован. Vault Transit,
Kubernetes auth, политики Vault и SERVICE grants подготавливаются отдельно.

## Ключи для запуска без провайдеров

Обязательны в KV `rndml/team-workflow-platform/workspace`:

- `DATABASE_URL`, `WORKSPACE_CONFIG`, `SESSION_KEYS`,
  `AWP_IDENTITY_ISSUER`, `AWP_IDENTITY_AUDIENCE` — конфигурация БД и входа.
- `OIDC_CLIENT_SECRET` — нужен для входа, если OIDC client использует secret;
  host читает его при запросе токена, а не при старте.
- `AWP_DEV_BOOTSTRAP_SSO_CIDRS` — список CIDR для SSO, необходимый hook.

`AWP_DEPLOYMENT_CONFIG`, `CORPORATE_QA_CONFIG` и `CORPORATE_AGENT_CONFIG`
в этом режиме из Vault не читаются: deployment выбирается из БД по scope и
digest, QA/agent config строятся в памяти. При отсутствии или неоднозначности
deployment запуск завершается ошибкой, fallback на Vault отсутствует.

Обязательны также **не как отдельные ключи Vault**:

- Опубликованная в БД AWP `TELEMETRY_POLICY` для проектов deployment; её
  `id`, `version` и `contentHash` должны совпадать с `telemetryPolicyRef` в
  `AWP_DEPLOYMENT_CONFIG`. Документ policy должен иметь `mode: "CORPORATE"`;
  если endpoint задан, `collectorOrigin` должен совпадать с его `allowedOrigin`.
  Отсутствие endpoint допускается только с `export: "DISABLED_DEV"` и без путей mTLS.
- Опубликованная `NETWORK_POLICY` должна разрешать endpoint из deployment;
  его URL и origin согласуются с владельцем стенда и указываются в
  `AWP_DEPLOYMENT_CONFIG`. Соответствующие policy и deployment должны быть
  опубликованы в БД до старта, одного заполнения Vault недостаточно.

Манифест `envs/qa-api-advosd-dev.yaml` получает digest из Helm; отдельно
telemetry policy и endpoint в нём не задаются. Опциональные пути mTLS задаются переменными окружения при включении
экспорта, а не в самой policy.

```json
{"schemaVersion":1,"deploymentPolicyHash":"<ЗАПОЛНИТЬ: hash из раздела 2>","readinessPins":[],"dodPins":[],"defectPins":[],"completionPins":[],"stepUpPermissions":[]}
```

Не нужны до подключения провайдеров или signing: `CORPORATE_VAULT_CONFIG`,
`CORPORATE_SIGNING_CONFIG`, `CORPORATE_REPORT_LOCATORS`,
`CORPORATE_REPORT_POLICY`, `QA_ACCOUNT_INVENTORY`, provider credentials и
Transit. Для отчётов и account pools понадобятся соответствующие реальные policy,
locators и inventory. Пути `AWP_CORPORATE_REPORT_LOCATORS_PATH` и
`AWP_CORPORATE_REPORT_POLICY_PATH` должны оставаться заданными в manifest даже
при отсутствии значений: host проверяет пути при старте, а данные использует при
операциях. Отсутствующий Vault Agent template может создать файл `<no value>`;
проверьте настройки агента на стенде. Непустые Vault/signing config валидируются
строго; включение signing требует также действующий Vault config и Transit.

Потребуются применённые миграции и действующие публикации девяти policy и
deployment для всех проектов, network/telemetry, IAM и доступ к БД. Пустой
список bindings не отменяет эти условия. Telemetry policy остаётся обязательной;
endpoint обязателен, если экспорт не отключён указанным выше способом. Если оба пути `AWP_TELEMETRY_CLIENT_CERT_PATH` и
`AWP_TELEMETRY_CLIENT_KEY_PATH` отсутствуют или пусты, в этом режиме экспорт
отключён, а после запуска появляется `telemetry=DISABLED_DEV`: метрики и трейсы
коллектору не отправляются. Если задан хотя бы один путь, применяется обычная
проверка обоих непустых mTLS-файлов; частичная или неверная конфигурация
завершает запуск ошибкой. Без обоих флагов mTLS по-прежнему обязателен.
Текущий dev manifest не задаёт эти пути и не монтирует сертификат с ключом;
для включения экспорта DevOps должен подготовить защищённое монтирование.
`/health/ready` в этом режиме проверяет
БД; поле `providers` сообщает конфигурацию отдельно и не является проверкой
доступности провайдера. При старте строка `AWP_QA_WITHOUT_PROVIDERS_DEV active`
показывает статусы без секретов.

### Срок действия SERVICE grants

При генерации dev-bootstrap выдаёт SERVICE identity только `work-item.read`
для указанного проекта; срок membership, роли и entitlement равен
`WORKSPACE_CONFIG.network.validUntil`. После истечения права не действуют.
Bootstrap следует перезапустить после подготовки обновлённой network policy,
но **в текущей реализации одного перезапуска недостаточно**: существующие
версии policy и grants с изменённым сроком вызывают конфликт, автоматическое
продление пока не реализовано. Не удаляйте и не восстанавливайте записи вручную;
до истечения срока согласуйте безопасное версионированное продление.

Без signing операции создания подписанной коррекции evidence и экспорта,
которым требуется signer, возвращают `EVIDENCE_SIGNER_NOT_CONFIGURED`; проверка
подписи не превращается в успешную. Поэтому в QA недоступны соответствующие
действия коррекции и экспорта evidence; прочие экраны не гарантируют готовность
функций, зависящих от Jira, GitLab или Mattermost.

## 1. Deployment policy и digest

Следующие шаблоны до раздела 5 относятся к файловому пути вне dev-режима без
провайдеров. Для автоматического dev bootstrap их не заполняют и в Vault не передают.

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
- `<ЗАПОЛНИТЬ: девять *Ref из текущих публикаций AWP>`; для режима без
  провайдеров задайте `connectorBindings: []`, иначе заполните refs bindings:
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

Вставьте результат точно в `deploymentPolicyHash` обязательных `qa.json` и
`agent.json`, а также в `vault.json`, `signing.json`, `report-locators.json`
при их использовании. В
`report-policy.json` и inventory этого поля **нет**. Это hash разобранного
объекта по реализации проекта, а не `sha256sum` текстового файла; изменение
policy требует пересчёта и обновления всех файлов и согласованных публикаций.
Для каждого Vault credential отдельно считается `approvedMappingHash` той же
функцией от объекта `credential.mapping`, а не от deployment.

## 3. CORPORATE_VAULT_CONFIG

Для фиксированного Jira demo bootstrap выводит `CORPORATE_VAULT_CONFIG` на
основе опубликованного deployment и текущих ревизий из БД. При запуске qa-api
строит и проверяет тот же JSON непосредственно из БД; вручную передавать его
в Vault для этого demo не нужно. В output bootstrap нет значений токенов.
Конфигурация использует Vault Kubernetes auth `advosd`, роль `d-rndml` и
KV `rndml/team-workflow-platform/workspace`, поле `JIRA_TOKEN` с Bearer PAT.
Версия KV не фиксируется: в dev читается последняя версия. Общий credential
для чтения и создания разрешён только при dev-флагах. Доступ остаётся
ограничен опубликованной network policy, TLS и правами SERVICE identity.
GitLab и Mattermost пока не имеют опубликованных bindings; их поля
`GITLAB_TOKEN` и `MATTERMOST_BOT_TOKEN` не создают разрешений или подключения.
После развёртывания человек вручную вызывает validate для демо-binding с
`probeKeys: ["jira-qa-request-authority"]`; worker обрабатывает запрос и
пишет evidence. До получения evidence подтверждение черновика закрыто с
понятным кодом ошибки. Подробности и обходы: `docs/dev-jira-demo.md`.

Для полного режима вне demo: `vault.json` → `CORPORATE_VAULT_CONFIG`. Шаблон содержит полный набор полей для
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

`qa.json` → `CORPORATE_QA_CONFIG`. Для режима без Jira используйте пустые pins
из раздела «Ключи для запуска без провайдеров». При подключённой Jira это полный пример из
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

### Ограничения create-only demo

Hook qa-api в dev публикует подготовленную network policy `qa-jira-network` от SERVICE identity `dev-runtime-configuration` с аудитом, без человеческого согласования. Публикация ограничена demo workspace и проектом; при несовпадении существующей ревизии hook завершается с ошибкой. Пока provisioning Jira не завершён, policy опубликована отдельно и не подключена к действующему deployment.

Ограничения демо и описание публикаций от SERVICE identity приведены в [разделе «Ограничения демо»](../dev-jira-demo.md#ограничения-демо).

При `AWP_ENVIRONMENT=NON_PROD` и `AWP_SUPERADMIN_ENVIRONMENT=dev` hook workspace после миграций регистрирует определение QA 1.6.0 и включает его для всего workspace. Действующие LABEL-подключения используют только создание задачи; переходы и завершение в Jira не настроены. Публикация binding с `CUSTOM_FIELD` в таком workspace запрещена. Неподтверждённые черновики со старым определением не переносятся: нужно создать новый черновик.

Когда у ТУЗа появятся права на переходы, для возврата полного режима нужно отключить активацию demo в hook, опубликовать и проверить полный профиль с реальными transition ID и полным набором требований, а затем штатно активировать полное определение workspace и опубликовать binding. Пока hook включает 1.6.0, ручное переключение на полное определение переживёт только период до следующего деплоя workspace.

Создание Jira выполняет worker; один qa-api не обрабатывает очередь создания. Readiness для GitLab и Mattermost, прямой импорт Jira и другие Cloud-only пути в demo не подключаются.
Для demo binding нужны две роли Jira: QA_REQUEST_AUTHORITY и SOURCE_CONTEXT с одной и той же версией подключения; отдельный DEFECT_DESTINATION и публикация дефектов не поддерживаются.

Для dev-режима без провайдеров три JSON и digest в Vault не передаются.

Предполагается, что обязательные ключи подключения к БД и входа из списка выше
уже созданы оператором. Следующая команда — **только для полного режима** после
подключения провайдеров и signing. Передать заполненные файлы как JSON-текст в перечисленные поля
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
