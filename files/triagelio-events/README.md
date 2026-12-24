# Eventos do GitLab para o Triagelio, e a entrega que insiste

Dois workflows para os eventos que o emissor envia uma só vez. O Abílio e o Plane repetem os deles e ficam nos [workflows próprios](../hermes-webhooks/README.md). Cada JSON é gerado por `build-workflows.mjs`, vem inativo e tem um ID fixo.

| Workflow | ID | O que faz |
| --- | --- | --- |
| [triagelio-releases](../../workflows/triagelio-releases.workflow.json) | `TriagelioReleasesV1` | Avisa o Triagelio quando a correção de um ticket entra em `dev` ou `nightly`, e outra vez quando sai numa versão estável do Abílio ou do Vortex |
| [triagelio-delivery](../../workflows/triagelio-delivery.workflow.json) | `TriagelioDeliveryV1` | Entrega um evento ao Triagelio. Se o OpenBot não o guardar, repete de 10 em 10 minutos durante um dia |

As variáveis e o formato do OpenBot estão no [README dos eventos de tickets](../hermes-webhooks/README.md#destino-hermes-ou-triagelio). Só trabalham com `TRIAGE_DESTINATION=triagelio`.

Os dois avisos chegam a `https://nodemation.nforensic.site/webhook/tickets/gitlab-release`, com `X-Gitlab-Token` igual a `WEBHOOK_SECRET`, o segredo da [ponte GitLab ↔ Plane](../gitlab-plane-bridge/README.md). O n8n aceita só os projetos `novaforensic/abilio` e `novaforensic/vortex`. Responde `202`, `200 ignored` ao que não interessa, `401` a um token errado e `503` sem configuração. Títulos, descrições e notas não seguem.

Os ramos `openbot/<referência>` são os que os agentes abrem no T3. Uma segunda tentativa junta um sufixo, como `openbot/tkt-261223-ab12-2`. Um ramo com outro nome não avisa ninguém.

## Correção integrada

Quando um MR de um ramo `openbot/<referência>` entra no ramo principal (`dev` no Abílio, `nightly` no Vortex), o n8n envia logo:

```json
{"event_type":"ticket.fix.merged","event_id":"ticket.fix.merged:TKT-261223-AB12:474","ticket_reference":"TKT-261223-AB12","app":"Abílio"}
```

O número no `event_id` é o do MR. Vale para os merges dos agentes e para os que faz uma pessoa.

## Versão publicada

1. O GitLab envia o evento `release`.
2. O n8n aceita só `action: create` e tags `vX.Y.Z`.
3. Espera até a versão estar em uso, porque é isso que o requerente vai ler. De 10 em 10 minutos, durante um dia, compara a data de `https://ab.sv.nforensic.com/build/manifest.json` com a do commit da tag. Esse ficheiro público é criado em cada compilação, por isso a data dele é a da imagem que está a correr. O servidor procura imagens novas de 5 em 5 minutos, mas a v3.1.0 demorou uma hora. Ao fim de um dia desiste, não avisa ninguém e escreve `triagelio_release_not_running` no journal. O Vortex não tem um endereço a quem perguntar: as versões dele esperam 30 minutos.
4. Lê no GitLab, com `GITLAB_API_TOKEN`, os MR dos últimos 90 dias que entraram a partir de um ramo `openbot/<referência>`. Conta os que têm o commit do merge nesta tag e não na versão estável anterior.
5. Envia um evento por ticket. O `fix_merged_at` é a hora do merge da última correção que saiu na versão. O `other_fixes_pending` é `true` quando o mesmo ticket tem outro MR ainda aberto, ou integrado depois desta versão. Com os dois, o Triagelio não fecha um ticket que ainda tem trabalho em curso:

   ```json
   {"event_type":"ticket.fix.published","event_id":"ticket.fix.published:TKT-261223-AB12:v3.2.0","ticket_reference":"TKT-261223-AB12","app":"Abílio","confirmed_version":"v3.2.0","fix_merged_at":"2026-12-23T14:43:18.000Z","other_fixes_pending":false}
   ```

## Entrega que insiste

Recebe `{event}` de outro workflow e aceita só `ticket.fix.merged`, `ticket.fix.published` e `vortex.request.created`. Assina de novo a cada tentativa, porque o OpenBot recusa um timestamp com mais de 5 minutos. O `event_id` é o ID de entrega, por isso uma repetição não arranca outra execução. Acaba com `200` ou `202`.

As esperas ficam na base de dados do n8n e sobrevivem a um reinício. Uma falha escreve no máximo duas linhas no journal: `triagelio_delivery_delayed`, na primeira tentativa, e `triagelio_delivery_failed`, ao fim de 144.

## Publicar

Depois do merge humano, numa cópia de segurança recente:

1. Importe os dois ficheiros com `n8n import:workflow --input=…` e publique-os com `n8n publish:workflow --id=…`, primeiro o `TriagelioDeliveryV1`. Não é preciso reiniciar: o n8n aplica-os em segundos.
2. Em cada um dos dois projetos do GitLab, crie um webhook com o URL acima, o segredo de `WEBHOOK_SECRET` e só **Merge request events** e **Releases events**.
3. Em **Settings → Webhooks**, use **Test → Releases events** e confirme a resposta `202`. O teste usa a versão mais recente.

O GitLab envia cada aviso uma só vez. Se o n8n estava desligado nesse momento, use **Edit → Recent events → View details → Resend request** no webhook.

```sh
node files/triagelio-events/build-workflows.mjs --check
node --test files/triagelio-events/tests/*.test.mjs
```
