# Eventos do GitLab para o Triagelio, e a entrega que insiste

Dois workflows para os eventos que o emissor envia uma só vez. O Abílio e o Plane repetem os deles e ficam nos [workflows próprios](../hermes-webhooks/README.md). Cada JSON é gerado por `build-workflows.mjs`, vem inativo e tem um ID fixo.

| Workflow | ID | O que faz |
| --- | --- | --- |
| [triagelio-releases](../../workflows/triagelio-releases.workflow.json) | `TriagelioReleasesV1` | Quando sai uma versão estável do Abílio ou do Vortex, avisa o Triagelio de cada ticket cuja correção saiu nela |
| [triagelio-delivery](../../workflows/triagelio-delivery.workflow.json) | `TriagelioDeliveryV1` | Entrega um evento ao Triagelio. Se o OpenBot não o guardar, repete de 10 em 10 minutos durante um dia |

As variáveis e o formato do OpenBot estão no [README dos eventos de tickets](../hermes-webhooks/README.md#destino-hermes-ou-triagelio). Só trabalham com `TRIAGE_DESTINATION=triagelio`.

## Versão publicada

1. O GitLab envia o evento `release` para `https://nodemation.nforensic.site/webhook/tickets/gitlab-release`, com `X-Gitlab-Token` igual a `WEBHOOK_SECRET`, o segredo da [ponte GitLab ↔ Plane](../gitlab-plane-bridge/README.md).
2. O n8n aceita só `action: create`, os projetos `novaforensic/abilio` e `novaforensic/vortex` e tags `vX.Y.Z`. Responde `202`, `200 ignored` ao resto, `401` a um token errado e `503` sem configuração. As notas da versão não seguem.
3. Espera 30 minutos. O servidor do Abílio procura imagens novas de 5 em 5 minutos, por isso a versão já está em uso quando o requerente for avisado.
4. Lê no GitLab, com `GITLAB_API_TOKEN`, os MR dos últimos 90 dias que entraram a partir de um ramo `openbot/<referência>`. Conta os que têm o commit do merge nesta tag e não na versão estável anterior.
5. Envia um evento por ticket:

   ```json
   {"event_type":"ticket.fix.published","event_id":"ticket.fix.published:TKT-261223-AB12:v3.2.0","ticket_reference":"TKT-261223-AB12","app":"Abílio","confirmed_version":"v3.2.0"}
   ```

Os ramos `openbot/…` são os que os agentes abrem no T3. Um ramo com outro nome não avisa ninguém.

## Entrega que insiste

Recebe `{event}` de outro workflow e aceita só `ticket.fix.published` e `vortex.request.created`. Assina de novo a cada tentativa, porque o OpenBot recusa um timestamp com mais de 5 minutos. O `event_id` é o ID de entrega, por isso uma repetição não arranca outra execução. Acaba com `200` ou `202`.

As esperas ficam na base de dados do n8n e sobrevivem a um reinício. Uma falha escreve no máximo duas linhas no journal: `triagelio_delivery_delayed`, na primeira tentativa, e `triagelio_delivery_failed`, ao fim de 144.

## Publicar

Depois do merge humano, numa cópia de segurança recente:

1. Importe os dois ficheiros com `n8n import:workflow --input=…` e publique-os com `n8n publish:workflow --id=…`, primeiro o `TriagelioDeliveryV1`. Reinicie o n8n.
2. Em cada um dos dois projetos do GitLab, crie um webhook com o URL acima, o segredo de `WEBHOOK_SECRET` e só **Releases events**.
3. Em **Settings → Webhooks**, use **Test → Releases events** e confirme a resposta `202`. O teste usa a versão mais recente.

O GitLab envia cada aviso uma só vez. Se o n8n estava desligado nesse momento, use **Edit → Recent events → View details → Resend request** no webhook.

```sh
node files/triagelio-events/build-workflows.mjs --check
node --test files/triagelio-events/tests/*.test.mjs
```
