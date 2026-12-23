# Vortex feedback intake v2

**Publicado e verificado em 2026-11-07** ([evidência](deployment-status.md)). Mantém `/webhook/vortex-feedback` e a credencial
pública `X-Vortex-Feedback-Token`. O Vortex não precisa de URL pública nem de
credenciais do Plane. O único destino funcional continua a ser Plane,
workspace `novaforensic`, projeto `VORTEX`.

## Ficheiros

- `../../workflows/vortex-intake.workflow.json`: workflow importável.
- `build-workflow.mjs`, `normalize.js`, `response.js`, `notify.js`: configuração e fontes dos Code nodes.
- `triagelio-{event,sign,result}.js`: fontes do [aviso ao Triagelio](#aviso-ao-triagelio).
- `adapter/{server,contract,ledger,plane,intake,logstore}.mjs`: adaptador HTTP síncrono,
  validação, SQLite, entrega/recuperação no Plane e armazenamento privado dos logs.
- `adapter/{links,download}.mjs`: links de utilização única para os logs (opcional).
- `deploy-lxc/`: instalação nativa systemd no LXC de produção (ver [runbook](deploy-lxc/README.md)).
- `../../plane/compose.yml`, `../../plane/.env.example`: alternativa para instalações Docker.
- `tests/`: testes offline, incluindo HTTP apenas em loopback e Plane/storage falsos.
- `fixtures/`: JSON legacy/v2, quatro ficheiros reais, corpos multipart e respostas.
- `verify-vortex-fixtures.mjs`: verifica os bytes exportados pelo serviço PHP real.

A alteração preexistente `user.username` foi preservada na nova normalização;
`version` passa também a constar do pedido. Nenhum ficheiro Vortex é alterado aqui.

## Contrato público

### Entrada

- HTTPS POST, header de autenticação público existente.
- `application/json`: payload atual; legacy continua aceite sem campos novos.
- JSON v2, com ou sem anexo: `schema_version` inteiro `2`, `request_id` UUID.
  UUID v1–v8 são aceites (inclui v4/v5); a resposta conserva a capitalização recebida.
- Com ficheiros: `multipart/form-data`; exatamente uma parte textual **payload** com
  o JSON completo, mais **attachment** (0..1) e/ou **logs** (0..1), pelo menos um.
  Não usar base64, URL de download ou JSON dentro de uma parte de ficheiro.
- `type`: `bug` ou `feature`; `title`: 1–160 caracteres Unicode após trim;
  `description`: 1–4000 após trim. `website` vazio.
- Conserva `version`, `instance.{name,url}`, `user.{name,username}` e `reported_at`.
  O antigo `user.email` serve apenas de fallback quando `username` não existe.
- Um ficheiro não vazio, no máximo **5242880 bytes**, inclusivo. Nome até **255
  bytes UTF-8**, sem `/`, `\`, caracteres Unicode Cc/Cf nem nome vazio.
  Extensões/MIME: `png` → `image/png`; `jpg|jpeg` → `image/jpeg`;
  `pdf` → `application/pdf`; `txt` → `text/plain`.
- Verifica os bytes reais: assinatura PNG/IHDR, JPEG, PDF; TXT UTF-8 válido sem
  controlos binários. Isto identifica o formato, não é antivírus nem descodificação
  integral do documento. Nomes e texto são escapados ao construir HTML.
- Limites auxiliares: JSON 64 KiB; corpo multipart 5 MiB + 2 MiB + 64 KiB;
  instance.name/user.name/user.username 512 caracteres, URL 2048, version 128,
  reported_at 80. São amplos para os valores normais enviados pelo Vortex.

### Logs de 48 h (só `type: bug`)

- Parte **logs**: nome exato `vortex-logs-48h.txt`, `text/plain` (charset, se existir,
  `utf-8`), 1–**2097152 bytes** inclusivo, UTF-8 estrito, sem controlos C0/DEL além de
  `\t\n\r` (o Vortex remove-os, incluindo ANSI). Senão 413/415/422 `*_logs*`.
- `payload.logs`: `{"included": false}` ou `{"included": true, "hours": 48,
  "bytes": <tamanho exato da parte>, "truncated": <bool>}`. Sem a chave = `included:false`
  (NUCs v2 antigos). `included` tem de coincidir com a presença da parte (`logs_mismatch`).
- O sha256 dos logs entra no fingerprint: o Vortex congela o snapshot por rascunho.
  Bytes diferentes com o mesmo UUID → 409 `request_id_conflict`.
- **Os logs nunca vão para o Plane.** Ordem: cria o ticket → grava
  `<data-dir>/logs/<IDENT>-<seq>_<request_id>.txt` (0600, diretório 0700, write+fsync+rename+
  fsync do diretório; mesmo nome com bytes diferentes nunca é sobrescrito) → PATCH da
  descrição do ticket com a nota "O utilizador enviou logs das últimas 48 horas.
  N bytes, truncado: sim/não; guardados no
  n8n: `VORTEX-14_<uuid>.txt`" (substituição completa, repetível) → anexo do utilizador,
  se existir → `completed`. A ledger guarda só a etapa e o nome, nunca o conteúdo.
- **Assinatura técnica** (opcional): ao montar a nota, `adapter/signature.mjs` extrai dos
  bytes exatos do ficheiro guardado até 3 assinaturas de exceções (níveis ERROR, CRITICAL,
  ALERT e EMERGENCY do Laravel, e os campos `exception_type`/`exception_file`/
  `exception_line` do diagnóstico do grafo) e acrescenta-as depois do parágrafo dos logs e
  antes do link: `sig:0123456789ab` `Some\Class` em `app/Foo/Bar.php:123` ×3.
  - Só entram a classe da exceção, um caminho relativo à raiz do projeto com linha (primeira
    frame da aplicação — `app/`, `resources/`, `routes/`, `database/`, `config/`,
    `bootstrap/` —, senão a origem da exceção, senão `vendor/...`) e a contagem. **Nunca
    mensagens nem dados do utilizador**; classes ou caminhos com caracteres fora de
    identificadores/caminhos simples são ignorados.
  - `sig` = 12 primeiros hex do sha256 de `classe|caminho` (sem linha, para sobreviver a
    mudanças de versão): serve ao agente de triagem para encontrar duplicados.
  - Agrupa por `sig`, ordena pela ocorrência mais recente e mostra as 3 primeiras. É
    determinística (os mesmos bytes dão a mesma nota, por isso o replay mantém a descrição
    idêntica) e uma falha na extração nunca afeta o intake: fica só a nota sem assinatura.
- Resposta: `logs_ref` com o nome do ficheiro (ou `null`); opcional para o Vortex,
  mas o gate n8n exige-o, com o mesmo request_id, quando houve logs.
- Retenção (ver também [links](#links-de-utilização-única)):
  - Ficheiros **com link** (criados com links ligados): apagados logo após a entrega,
    ou ao fim de **15 dias** sem uso (`VORTEX_INTAKE_LOGS_LINK_TTL_DAYS`, 1–15).
  - Ficheiros **sem link** (todos os existentes antes desta versão, ou com links
    desligados): mantêm **90 dias** por mtime (`VORTEX_INTAKE_LOGS_RETENTION_DAYS`).
    Esta versão **não apaga mais cedo** nenhum ficheiro já existente; reduzir esse
    prazo é uma decisão explícita do Gustavo (editar o valor e reiniciar).
  - Limpeza no arranque e a cada hora. A nota no Plane fica; o ficheiro desaparece.
    Temporários de escritas interrompidas são removidos após 1 h.

#### Logs guardados no Citty (`diagnostic`)

O Citty pode ficar com a parte **logs** e enviar o relatório sem ela e sem `payload.logs`.
Em vez disso junta `payload.diagnostic`:

```json
"diagnostic": {
  "hours": 48, "bytes": 48213, "truncated": false,
  "sha256": "<64 hex minúsculos, dos bytes exatos da parte>",
  "expires_at": "2027-01-07T10:00:00Z",
  "signatures": [{"sig": "0123456789ab", "cls": "App\\Foo", "frame": "app/Foo.php:12", "count": 3}]
}
```

- `application/json` sem anexo; `multipart/form-data` com **payload** e **attachment** se o houver.
- Só com `schema_version: 2` e `type: bug`, e nunca com `payload.logs` ou a parte **logs**.
  `bytes` 1–2097152; `expires_at` em UTC, exatamente `AAAA-MM-DDTHH:MM:SSZ` (sem frações nem
  `+00:00`); 0–3 assinaturas com a classe e o caminho no formato de `adapter/signature.mjs`
  (o `sig` não é recalculado). Campos desconhecidos são ignorados; qualquer outro
  desvio → 422 `invalid_diagnostic`, antes de contactar o Plane.
- **Aqui não fica nenhum ficheiro nem link de utilização única.** A nota do ticket diz o tamanho,
  até quando o Citty guarda os logs, as assinaturas e o link
  `VORTEX_INTAKE_CITTY_URL` + `/bug-reports/<request_id em minúsculas>` (só abre a
  administradores do Citty, pela VPN).
- O link é sempre construído aqui. Um URL no pedido é ignorado: os NUCs antigos têm o mesmo
  token do webhook e podiam pôr um link falso no ticket.
- O `sha256` e o `truncated` contam para o fingerprint tal como os da parte **logs**. Um pedido
  que falhou com **logs** pode ser repetido com `diagnostic`: continua o mesmo ticket e apaga a
  cópia local que tenha ficado. Se a nota anterior já estava no ticket, fica essa nota e o seu ficheiro.
- `logs_ref` mantém o nome habitual (`VORTEX-14_<uuid>.txt`), embora o ficheiro não exista: o
  Telegram tira daí o número do ticket.
- NUCs que enviam diretamente para aqui, e um Citty por atualizar, continuam a usar a parte **logs**.

| O quê | Onde fica |
| --- | --- |
| Percurso e logs | Citty, cifrados, até `expires_at` |
| Tamanho, data, assinaturas e link | Nota do ticket no Plane |
| Etapa e hash do pedido | Ledger do adaptador |

#### Links de utilização única

Desligados por omissão (`VORTEX_INTAKE_LOGS_LINK_BASE` vazio). Quando ligados, cada
novo pedido com logs acrescenta à nota existente (que se mantém igual) um link
`<base>#t=<token>`:

- Token: 32 bytes de `crypto.randomBytes` (256 bits), base64url. A BD guarda só o
  SHA-256, o nome exato do ficheiro, tamanho, sha256 do conteúdo e expiração. O
  ficheiro é escolhido pela linha da BD, nunca pelo URL nem pelo número do ticket
  (VRTX vs VORTEX é irrelevante; não há path traversal possível).
- O token vai no **fragmento** (`#`): browsers não o enviam ao servidor, por isso não
  aparece em access logs do NPM/Cloudflare, nem em `Referer`; a página remove-o da
  barra de endereço antes de outros scripts. O token nunca passa pelo n8n (o
  adaptador escreve a nota diretamente no Plane) nem pela resposta ao Vortex.
- `GET`/`HEAD` da página **nunca consomem** (pré-visualizadores, scanners, crawlers).
  A página consulta `POST <base>status` (não consome) e só com o clique em
  «Descarregar» faz `POST <base>redeem`, verifica tamanho + sha256 e grava o ficheiro.
- Concorrência: claim atómico em SQLite (`active → delivering`); pedidos paralelos
  recebem 409 `link_in_use`; só um recebe 200.
- Interrupção: se o socket recusar bytes antes do fim (cliente desligou), o link volta
  a `active`. Se todos os bytes foram entregues ao kernel/proxy, fica `used` e o
  ficheiro é apagado. **HTTP não comprova que o cliente gravou o ficheiro**: o NPM pode
  ter recebido tudo e o cliente falhar depois. Para evitar perda nesse caso existe
  `VORTEX_INTAKE_LOGS_DELIVERED_GRACE_HOURS` (0–72, por omissão 0): mantém o ficheiro
  usado no LXC durante esse prazo, só para recuperação pela shell, nunca por HTTP.
  Após um crash a meio de uma entrega o link é rearmado no arranque.
- Estados devolvidos sem dados: 404 `link_not_found`, 410 `link_used` /
  `link_expired` / `link_unavailable` (ficheiro em falta ou alterado), 409
  `link_in_use`. Respostas `no-store`, `no-transform`, `Referrer-Policy: no-referrer`,
  CSP com hash do script, `noindex`.
- Instruções para humanos e agentes estão na própria página e no
  [runbook](deploy-lxc/README.md#links-de-utilização-única-para-os-logs).

#### Ir buscar os logs de um ticket

Pelo link no ticket (se ligado) ou pela shell: em produção os snapshots ficam no LXC em
`/var/lib/vortex-intake/logs/`, acessíveis ao utilizador do serviço e a root.
O [runbook LXC](deploy-lxc/README.md#ir-buscar-logs) explica como listar/copiar um
ficheiro exato via `server03` / `pct exec 110`. Na alternativa Docker, o diretório
é `/data/logs` no volume `vortex_intake_data`.

### Saída v2

Só **HTTP 200**, após confirmação do pedido e, se existir, do anexo:

```json
{
  "schema_version": 2,
  "request_id": "4b258dc1-9fa4-468d-8aac-107142d6fb11",
  "status": "completed",
  "work_item_id": "8f4c2b1e-0d3a-4f7b-9c21-6e5a8b7d4f13",
  "attachment_id": null,
  "logs_ref": null
}
```

Com anexo, `attachment_id` é o UUID confirmado no Plane. Replays completos
recebem a mesma confirmação. Não há 201, 202 ou `accepted` no ramo v2. A resposta
pública passa por uma segunda verificação no n8n: status HTTP, versão inteira,
request_id exato, `completed` e IDs válidos; um ACK antigo/incompleto vira 502.

Erros usam HTTP não-2xx e `{schema_version:2, request_id, status:"error", code}`
quando o payload v2 é legível. Erros de autenticação/parser/proxy podem não ter
esse envelope: o Vortex deve tratá-los todos como falha e preservar o rascunho.

| HTTP | Exemplos de code | Comportamento |
| --- | --- | --- |
| 400 | invalid_json, invalid_multipart | Corrigir o transporte |
| 409 | request_id_conflict | Mesmo UUID com conteúdo diferente; corrigir cliente |
| 409 | request_in_progress | Primeira tentativa ainda em curso; repetir depois |
| 413 | attachment_too_large | Reduzir ficheiro |
| 415 | unsupported_attachment, attachment_content_mismatch | Corrigir formato/MIME |
| 422 | invalid_title, invalid_description, invalid_filename, empty_attachment, invalid_diagnostic | Corrigir entrada |
| 429 | rate_limited | Novos pedidos: burst 5, reposição 5/h por nome de instância |
| 502 | plane_unavailable, storage_unavailable | Repetir mesmo UUID e bytes |
| 503 | issue_outcome_unknown, attachment_outcome_unknown | Reconciliação; ver abaixo |
| 504 | delivery_timeout | Repetir mesmo UUID e bytes |

Retries/replays não consomem novamente o bucket. `Retry-After` é 720s para429,
2s para conflitos/transientes (não é autorização para retry ilimitado).

**Legacy JSON:** conserva o ACK202 antecipado do workflow antigo, antes da chamada
síncrona ao adaptador, para não quebrar NUCs com timeout5s. Esse ACK **não garante
entrega**. Só pedidos sem `schema_version` **e** sem `request_id` passam por esse
ramo; anexos legacy são rejeitados. Não confundir este ramo com a confirmação v2.
O adaptador interno responde200 quando conclui, mas a resposta pública legacy já
foi enviada. Erros posteriores são registados sem payload/segredos nos logs.

## Entrega e idempotência

O workflow recebe/autentica, normaliza, encaminha JSON ou binário para
`http://vortex-intake:8086/intake`, valida a confirmação, responde e, **depois** de
responder, avisa no Telegram ([Notificação Telegram](#notificação-telegram)) e, se ligado, o
Triagelio ([Aviso ao Triagelio](#aviso-ao-triagelio)). O email
continua a ser o template anterior, desativado **e desligado do grafo**; ligá-lo exige o
mesmo cuidado (depois da conclusão, com falha independente); não basta clicar Enable.

O adaptador é um processo Node24 sem dependências npm. SQLite nativo (`node:sqlite`)
em armazenamento persistente mantém fingerprint, etapa, IDs e, temporariamente, formulário
assinado de upload. Não guarda texto do pedido nem bytes do anexo. Não há fila,
worker, poller, aceitação em background ou dependência do histórico n8n.

- Chave v2: UUID; fingerprint: type/title/description trimmed + nome/SHA256 do
  ficheiro. Exclui reported_at e metadata mutável, alinhado com o Vortex.
- Legacy: chave derivada do payload normalizado incluindo reported_at; sem UUID
  estável não se pode garantir deduplicação entre reenvios alterados de NUCs antigos.
- Commit síncrono FULL/WAL da intenção **antes** de cada criação remota.
- Conflito409 para concorrência do mesmo UUID. Um segundo processo no mesmo volume
  não arranca: uma base SQLite separada mantém um lock exclusivo durante a vida do
  processo; o kernel liberta-o após crash. Não escalar para réplicas/volumes separados.
- Cria pedido na API v2 com `external_source=vortex-intake`,
  `external_id=vortex-<request_id>`. Conserva o ID antes de iniciar o anexo.
- Inicia `/work-items/{id}/attachments/`, guarda `asset_id` + `upload_data`, envia
  multipart para `upload_data.url`, PATCH `is_uploaded:true`, GET de verificação.
- API key apenas para Plane; nunca acompanha o POST de storage. Redirects proibidos.
  Origins do storage explicitamente permitidos; credenciais ficam fora do workflow.
- Falha de upload retoma o anexo existente. Credenciais expiradas substituem só a
  alocação incompleta, após confirmar que não está carregada e eliminá-la.
- Se criação/confirm/upload devolver erro ambíguo, não faz POST de criação cego.
  Consulta correlation ID, incluindo issues arquivadas, e retoma a etapa conhecida.
  Upsert Plane não foi usado: a documentação avisa que dois upserts simultâneos
  podem criar duplicados.

Orçamento: 20s no adaptador, 22s no HTTP Request n8n, 30s no Vortex v2 (JSON e `diagnostic` também).
Com logs: 45s no adaptador, 50s no n8n, 60s no Vortex; NPM >=65s.
O upload NUC→n8n consome parte dos30s; ligações lentas podem falhar e exigir retry.
O Vortex conserva ficheiro e UUID até receber a confirmação. O registo SQLite
não permite recuperar os bytes se o utilizador abandonar/perder o rascunho.

## Notificação Telegram

Cada intake **confirmado** (v2 `completed`, ou legacy concluído) gera uma mensagem no Telegram.

- **Ordem:** `Respond to Vortex` → `Build Telegram message` → `Telegram`; no ramo legacy,
  `V2 response?` (saída falsa) → `Build Telegram message`. A mensagem só é montada depois de
  a resposta ao Vortex ter saído: nunca a atrasa nem a altera.
- **Falha isolada:** os dois nós têm `onError: continueRegularOutput` e não repetem. Um erro
  do Telegram não afeta o Vortex nem o ticket. Como o workflow não guarda execuções
  (privacidade), **uma falha do Telegram não deixa rasto**: validar com o teste abaixo.
- **Conteúdo** (`notify.js`): tipo, instância, título, descrição (até 500 caracteres),
  utilizador, versão, URL da instância, se houve anexo/logs (só a indicação e o tamanho) e,
  quando há logs (aqui ou no Citty), o número do ticket (vem de `logs_ref`). Nunca inclui logs, anexos nem emails.
- **HTML explícito:** o nó Telegram do n8n aplica Markdown quando não há `parse_mode`, e um
  `_`, `*` ou `[` desemparelhado no texto de um utilizador faria o Telegram recusar a
  mensagem inteira. Por isso envia `parse_mode: HTML` e escapa `& < >` em todo o texto do
  utilizador. Sem pré-visualização de links e sem o rodapé «sent automatically with n8n».
- **Silencioso até estar configurado:** com o placeholder `CHANGE-ME-chat-id` (ou qualquer
  valor que não seja um id numérico ou `@canal`) não envia nada.
- **Replay:** um pedido repetido com o mesmo `request_id` (resposta perdida) volta a
  notificar; não há deduplicação.

### Configurar (fora do git)

1. Bot dedicado: `@BotFather` → `/newbot`. O token é um segredo: só entra na credencial do
   n8n, nunca no repo, em tickets ou em chats.
2. Abrir o bot e carregar em **Start** (um bot não pode iniciar a conversa); num grupo,
   adicioná-lo e mencioná-lo.
3. Obter o chat id (privado: positivo; grupo: negativo, `-100…`) sem deixar o token no
   histórico da shell:
   ```sh
   read -rs BOT_TOKEN   # cola o token e Enter
   curl -s "https://api.telegram.org/bot${BOT_TOKEN}/getUpdates" \
     | jq '.result[] | (.message // .my_chat_member).chat | {id, type, title, username}'
   ```
4. n8n: Credentials → **Telegram API** (Access Token = o token) e escolhê-la no nó `Telegram`.
5. Nó `Config` → `telegramChatId` = o id. Fica só no n8n: o repo mantém o placeholder.
6. Atualizar o workflow existente `ILGYB3HmUcG5Fz4g` por operações nos nós (nunca importar um
   segundo com o mesmo path). Importar o JSON do repo por cima apagaria o chat id e as ligações
   de credenciais.

### Verificar

Executar o workflow com um pedido v2 sintético (título «[TESTE] …», `request_id` fixo: as
repetições são replays e não criam outro ticket; o primeiro cria um ticket de teste no Plane).
O nó `Telegram` deve devolver `ok: true` e o texto entregue deve coincidir com o do nó
`Build Telegram message`. Pelo MCP: `execute_workflow` em modo `manual` com `webhookData`; como
as execuções manuais não são gravadas, ligar temporariamente `saveManualExecutions` no **draft**
para ler a saída do nó e repor depois. Usar `_ * [ ] < > &` na descrição para provar o escape.

## Aviso ao Triagelio

Desligado por omissão. Com `TRIAGE_DESTINATION=triagelio`, cada intake **confirmado** gera um
evento `vortex.request.created` para a rotina do Triagelio no OpenBot. As variáveis e o formato
do OpenBot estão no [README dos eventos de tickets](../hermes-webhooks/README.md#destino-hermes-ou-triagelio).
Com o destino vazio ou `hermes`, o workflow faz o mesmo que antes.

- **Ordem:** `Respond to Vortex` → `Build Triagelio event` → `Read Vortex work item` →
  `Sign Triagelio event` → `Deliver to Triagelio` → `Record Triagelio delivery` →
  `Keep trying for a day`, só em caso de falha; no ramo legacy,
  `V2 response?` (saída falsa) → `Build Triagelio event`. Como o Telegram, corre depois da
  resposta ao Vortex. Está por baixo do Telegram no canvas, por isso o n8n corre-o a seguir.
- **Referência:** o adaptador responde só com o UUID do work item. `Read Vortex work item` lê-o
  pela API v1 do Plane, com `fields=id,sequence_id,project&expand=project` e a chave
  `VORTEX_INTAKE_PLANE_API_KEY` que o n8n já tem. A referência junta o identificador atual do
  projeto e o número, por exemplo `VRTX-123`. O `logs_ref` não serve: só existe com logs e usa o
  identificador configurado no adaptador (`VORTEX`).
- **Config:** `planeUrl`, `planeWorkspace` e `planeProject` têm de ser iguais a
  `VORTEX_INTAKE_PLANE_URL`, `VORTEX_INTAKE_PLANE_WORKSPACE` e `VORTEX_INTAKE_PLANE_PROJECT` do
  adaptador. Antes de publicar, confirme-os em `/etc/vortex-intake/adapter.env`, sem imprimir a
  chave. O evento só sai se o work item lido tiver o UUID confirmado e for desse projeto.
- **Evento:** o `data` tem `event_type`, `event_id` igual a `vortex.request.created:<referência>`,
  `ticket_reference`, `plane_work_item_id` e, nos pedidos v2, `request_id` em minúsculas. Nunca
  leva título, descrição, nomes, instância, logs nem anexos. O Triagelio lê o resto pelo Executor.
- **Repetições:** a leitura do Plane faz até 2 tentativas, com 2 s de intervalo, e a entrega ao
  OpenBot até 3, com 5 s. Ao contrário das chamadas ao adaptador, repetir aqui é seguro: o
  OpenBot responde `200` a um `X-OpenBot-Delivery-Id` que já tem, durante 7 dias. Um replay do
  Vortex dá o mesmo `event_id` e não arranca outra execução do Triagelio. Se as três falharem,
  `Keep trying for a day` passa o evento, só com referências, ao workflow
  [`TriagelioDeliveryV1`](../triagelio-events/README.md#entrega-que-insiste), que repete durante um dia.
- **Falhas:** nunca afetam a resposta, o ticket nem o Telegram, porque todos os nós continuam
  em caso de erro. Como o workflow não guarda execuções, cada falha escreve uma linha JSON no
  journal do n8n, depois do prefixo `[Workflow "…"][Node "…"]`:

  ```text
  {"event":"triagelio_delivery_failed","reason":"triagelio_unavailable","event_id":"vortex.request.created:VRTX-123","http_status":503}
  ```

| `reason` | Causa |
| --- | --- |
| `destination_invalid` | `TRIAGE_DESTINATION` com um valor desconhecido |
| `triagelio_unconfigured` | Falta ou é inválido `TRIAGELIO_WEBHOOK_URL`, `TRIAGELIO_WEBHOOK_SECRET`, `VORTEX_INTAKE_PLANE_API_KEY` ou um campo do `Config` |
| `plane_unavailable` | A leitura do Plane falhou. Leva `plane_work_item_id` e `http_status` |
| `plane_unexpected` | O work item lido não é o confirmado ou não é do projeto configurado. Leva `plane_work_item_id` |
| `triagelio_unavailable` | O OpenBot respondeu `429` ou `503`, ou não respondeu: o anfitrião estava ocupado ou desligado e o relay não guardou nada |
| `triagelio_rejected` | Outra resposta do OpenBot. Leva `http_status` |
| `triagelio_event_failed` | Erro inesperado ao montar ou assinar o evento |

A linha nunca leva o URL, os cabeçalhos, o corpo nem a resposta. Para as linhas chegarem ao
journal, `/opt/n8n.env` precisa de `CODE_ENABLE_STDOUT=true`. Sem esta opção, as falhas não deixam
rasto. É uma opção global do n8n: antes de a ligar, confirme que nenhum Code node de outros
workflows escreve dados pessoais com `console.log`. Procure as falhas com
`journalctl -u n8n | grep triagelio_delivery_failed`.

### Publicar e verificar

Na janela de publicação, atualize o workflow existente `ILGYB3HmUcG5Fz4g` por operações nos nós,
como no [Telegram](#configurar-fora-do-git). Não importe o JSON por cima: apagaria o chat id e a
credencial do Telegram. Acrescente ao `Config` os três campos do Plane e os seis nós do
Triagelio, com as ligações do JSON do repo. Com `TRIAGE_DESTINATION` vazio, a publicação não muda
nada.

Depois do corte, envie um pedido v2 sintético, como em [Verificar](#verificar), e confirme no
histórico da rotina um evento com a referência do ticket de teste. Repetir o mesmo pedido não cria
outro ticket nem outra execução do Triagelio.

## Recuperação operacional

`issue_outcome_unknown` ou `attachment_outcome_unknown` sem correspondência não
volta a criar automaticamente: a operação remota pode ainda concluir. Repetir a
mesma submissão volta a consultar. Se a correspondência surgir, recupera sozinho.
Se nunca surgir, requer verificação humana, não mudar UUID nem apagar o volume
para "resolver". Um erro antes de o POST chegar ao Plane também pode cair neste
estado: a escolha é evitar duplicados em vez de adivinhar o resultado remoto.

Para intervenção: parar apenas `vortex-intake`, fazer backup consistente do volume,
verificar no Plane que a operação terminou e se existe exatamente um objeto com o
correlation ID. Se existir, manter o registo e repetir para o localizar. Só depois
de provar que **não** existe operação em curso nem objeto, um operador pode repor
`stage` para `new` (issue) ou `issue_created` (attachment), conservando fingerprint,
issueId e restante registo; não remover o registo nem reiniciar os contadores de
forma arbitrária. Este procedimento é manual e não foi executado aqui.

O ledger retém chaves completas para evitar replay tardio; não tem TTL automático.
Backup inclui SQLite/WAL; parar serviço antes de copiar ficheiros, ou usar backup
SQLite online. Os formulários assinados são removidos do estado após conclusão;
o diretório tem modo0700 e o processo usa umask0077. Não imprimir o campo `state`
inteiro em logs/relatórios. Logs de falha contêm apenas código/status/request_id.

## Rollout

**Produção: LXC Proxmox + systemd**, sem Docker. Seguir o
[runbook nativo](deploy-lxc/README.md), que inclui preflight, instalação, verificação,
publicação e rollback. O adaptador usa loopback por omissão; não expor a porta8086
no NPM nem na rede. Ver `deployment-status.md` para a evidência do rollout.

### Alternativa Docker

Os passos seguintes aplicam-se apenas a instalações Docker:

1. Rever este diff e a compatibilidade Vortex. Exportar/backupar a versão atualmente
   publicada em n8n, incluindo bindings de credenciais. Não importar por cima sem
   preservar a credencial pública existente. Desligar a execução do candidato até
   concluir o preflight de staging; não enviar fixtures para o webhook de produção.
2. Copiar a pasta `files/vortex-intake/adapter` juntamente com `plane/compose.yml`
   (o bind é `../files/vortex-intake/adapter`). Preencher as variáveis novas da
   `.env.example`: token interno diferente do token público, token Plane de serviço
   com leitura/criação/atualização (PATCH da descrição) de work-items e leitura/criação/confirmação/eliminação de
   anexos, projeto/labels atuais e origins reais do storage. Nenhum secret está no
   repositório. Escolher/pinar a imagem Node24 aprovada na instalação.
3. Rever NPM **na rota de feedback**: `client_max_body_size 8m` e timeout>=65s.
   Verificar limites efetivos n8n (`N8N_PAYLOAD_SIZE_MAX`,
   `N8N_FORMDATA_FILE_SIZE_MAX`) e Plane/MinIO. Não reduzir globalmente limites usados
   por outros workflows. O limite funcional de5MiB é aplicado pelo adaptador.
4. Subir apenas o serviço privado `vortex-intake` no compose existente; não tem
   porta publicada. Preservar o volume `vortex_intake_data`. A healthcheck verifica
   o processo/configuração/abertura SQLite, não credenciais remotas ou storage.
5. Pôr o mesmo `VORTEX_INTAKE_TOKEN` no ambiente do `n8n-plane` (recriar o contentor:
   breve indisponibilidade de todos os workflows) e do `vortex-intake`. Os nós
   `Deliver *` enviam `X-Vortex-Intake-Token: {{ $env.VORTEX_INTAKE_TOKEN }}`, o mesmo
   padrão de `$env.VORTEX_INTAKE_PLANE_API_KEY` na v1; não há credencial n8n extra.
   Atualizar o workflow existente `ILGYB3HmUcG5Fz4g` (nunca importar um segundo com o
   mesmo path) mantendo a credencial pública `Vortex Shared Secret` no Webhook.
6. Em staging isolado e autorizado, verificar o parser multipart/nomes binários,
   APIs e permissões do Plane/storage reais, schemas HTTP4.2/Respond1.5/Webhook2.1,
   reinício e timeout. A leitura de schemas remota não executa nem testa esses APIs.
7. Só após aprovação, publicar o workflow e depois distribuir o Vortex v2. O cliente
   v2 recusará o202 antigo: publicar primeiro o cliente causa erros visíveis, não
   falso sucesso. A revisão de compatibilidade/publicação pertence à thread Vortex.

### Rollback Docker

Reverter a publicação n8n usando o backup, mantendo caminho/token, e reverter ou
indisponibilizar o formulário v2 coordenadamente: v2 não aceitará ACK202 do antigo.
Não remover `vortex_intake_data`, nem mudar request_id nos rascunhos pendentes.
Deixar as chamadas em curso terminar antes de parar o adaptador (grace 55s).
Na retoma, reusar o mesmo volume/ledger e credenciais. Nunca `docker compose down -v`.

## Verificação local reproduzível

A partir da raiz do repositório, Node24:

```sh
node files/vortex-intake/build-workflow.mjs --check
node --test files/vortex-intake/tests/*.test.mjs
docker compose --env-file plane/.env.example -f plane/compose.yml config --quiet
git diff --check
node files/vortex-intake/verify-vortex-fixtures.mjs /path/to/vortex/storage/framework/testing/feedback-contract
```

O último comando requer as fixtures geradas pelo exporter PHP do Vortex. Não altera
esse repositório. `fixtures/responses.json` contém11 cenários para os testes do
cliente. Cada entrada de `multipart-manifest.json` corresponde a teste independente:
reutilizar o mesmo UUID com ficheiros diferentes na mesma base gera409 corretamente.
Os ficheiros binários estão incluídos; executar testes não requer Pillow/Python.

Testes cobrem validação, limite exato, HTML, contrato real HTTP (loopback), pipeline
Plane/storage com mocks, schema de resposta, crash/restart, resultado ambíguo,
concorrência, replay, expiração e perda de confirmação; e links de logs (`tests/links.test.mjs`: scanners GET/HEAD, concorrência, interrupção, crash, expiry, replay, adulteração, headers/CSP, configuração); e os logs guardados no Citty (`tests/diagnostic.test.mjs`: JSON e multipart por HTTP, resposta perdida, passagem de `logs` para `diagnostic`, pedidos inválidos, link falso); e a notificação Telegram (`tests/notify.test.mjs`: só após confirmação, chat id em falta, escape HTML, truncagem, ordem no grafo, sem segredos no JSON); e o aviso ao Triagelio (`tests/triagelio.test.mjs`: desligado por omissão, só após confirmação, leitura do Plane, assinatura OpenBot, replay, registo de falhas sem dados, grafo e retries, sem segredos no JSON). Estes testes são offline; a evidência de validação no LXC e na instância real
fica separada em `deployment-status.md`.

## Fontes de compatibilidade

- [Plane: criação de upload](https://developers.plane.so/api-reference/v2/work-item-attachments/create-attachment-upload): envelope `upload_data`, `asset_id`, `attachment`.
- [Plane: confirmação](https://developers.plane.so/api-reference/v2/work-item-attachments/confirm-attachment-upload).
- [Plane: filtros e paginação](https://developers.plane.so/api-reference/v2/work-items/list-work-items): external_id/external_source, archived=true e envelope data/next.
- [Plane: concorrência de upsert](https://developers.plane.so/api-reference/v2/work-items/upsert-work-item).
- [n8n parser multipart](https://github.com/n8n-io/n8n/blob/master/packages/cli/src/webhooks/webhook-form-data.ts) normaliza arrays unitários.
- [n8n Webhook handleFormData](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/nodes/Webhook/utils.ts): um campo `attachment` torna-se binary.attachment sem prefixo configurado; múltiplos viram attachment0/1 e são rejeitados. `binaryPropertyName` configurado acrescentaria0. Deixar options sem esse prefixo e sem binaryData=true (raw).
