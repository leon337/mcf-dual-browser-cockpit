# Evidência shadow ledger — 2026-12-20 (parcial, gate terceiro restart)

Base `0efbbcf`, branch `feat/message-ledger-v01-20261220`, worktree
`/home/leo/Aplicativos/mcf-cockpit-ledger-v01-wt`.
Commits: v0.1 `3836539`, v0.2 `dc770bf`, v0.3 `67fe51e`, dry-run `b52deb3`,
preflight `c6395dc`+`891bc77`, shadow `3028a63`, hook convergente `f1cc333`,
regressão rota `c8cc95b`, dispatcher `de5e711` (não aplicado ao vivo).
Sem merge/push/produção/enforce. Aplicação ao vivo: cópia de arquivos com
backup `.atlas-backups/shadow-20261220/` e `...-restart2/`, sem commit no
checkout vivo.

## Autorizações diretas de Leandro
- 15:04 shadow + restart coordenado (toque em card).
- 15:15 correção do hook + segundo restart (toque em card).
- 15:24 confirmação ao Mestre (chat Atlas + direto no painel do Mestre).
- Terceiro restart: NÃO autorizado (gate aberto, card apresentado).

## Restarts e painéis
- Restart 1: 15:09:49–15:09:53. Restart 2: 15:17:29–15:17:34.
- 14 painéis preservados, IDs/perfis idênticos (diff vazio), triângulo ativo,
  zero painel novo. Alguns não-triângulo voltaram suspensos (light-boot).

## PSS (soma Pss smaps_rollup, processos mcf-dual-browser-cockpit)
- Baseline 15:01 2104,2 MB/22; pré-restart1 2447,8/24; pós 1385,4/15.
- Baseline2 15:16:48 1232,5/15; pós-restart2 15:18:11 1331,3/14 (+98,8);
  amostra +5min 15:21:56 1197,5/14. Sem alerta (>300) nem reprovação.

## Testes
- Ledger+shadow 21/21; alvo com catálogo 26/26; regressão rota oficial
  POST /v1/message 1/1; suíte completa 320/320; dispatcher 23/23 no alvo.
- Emily reexecutou ledger+shadow+rota 22/22 + check (relato dela).

## E2E vivo (parcial)
- a1 atlas→mestre: delivered_unacked → accepted (ack do Mestre no painel,
  registrado por reconciliação com payload_hash do ledger) → completed.
- m1 mestre→emily: accepted (ack da Emily registrado na rota, D4).
- -23 emily→atlas (inform): delivered_unacked → accepted → completed.
- Negativo: envelope-exemplo m<N> em painel errado → failed_closed.
- Payload ausente: `strings` no sqlite sem corpo das mensagens (0 ocorrências).
- Rollback por flag exercitado 2x sem restart: enabled false→true, fluxo intacto.

## Divergências (não mascaradas)
1. Hook inicial no sendMessage público bypassado pela rota oficial
   (corrigido f1cc333 + regressão c8cc95b).
2. Dispatcher ausente: a2, m2, e1 ficaram `queued` atrás da anterior da
   conversa; ack recusado `invalid_transition`. Correção de5e711 testada,
   exige terceiro restart (gate). Após restart, queued antigos não têm
   pendingQueued em memória: reenvio vira duplicate_suppressed; concluir
   exige ids novos (a2b/m2b/e1b) ou reconciliação explícita.
3. Canonização: body = texto integral do envelope sem prefixo de transporte;
   hash calculado sobre corpo só ou com prefixo diverge (Mestre, a1/a2).
4. E2E 9/9 NÃO concluído: 2/9 do triângulo accepted/completed (a1, m1),
   a2/m2/e1 queued, a3/m3/e2/e3 não enviados.

## Pacote gate enforce (pré-requisitos)
Terceiro restart com dispatcher + E2E 9/9 nos limiares (delivered ≤15s,
accepted ≤90s, ack p95 ≤60s, deadline 120s), duplicada suprimida ao vivo,
suspenso+wake, expirado, identidade trocada, cadeia/stateHash, payload
ausente, PSS pico/+5min, rollback flag, auditoria independente Emily.
Enforce/merge/push/produção seguem gate de Leandro.

## Atualização 15:33 — terceiro restart e 9/9 com ressalva de latência
Leandro autorizou direto o terceiro restart às 15:29 ("Autorizo").
Restart 15:29:38–15:29:39, 14 painéis idênticos, dispatcher de5e711 aplicado
(hash idêntico ao worktree), backup `.atlas-backups/shadow-20261220-restart3/`.
PSS baseline3 1244,2 MB/14; pós 15:33:32 1205,5/14.
Triângulo fechado 9/9 completed contando substitutos: a1, a2b, a3, m1, m2b,
m3, e1b, e2, e3. Antigos a2/m2/e1 fechados `superseded`. Negativos: painel
errado failed_closed, ack duplicado e ack_hash errado recusados
`invalid_transition`. Rollback flag exercitado de novo sem restart.
Ressalva honesta de limiar: latências de ack registradas pós-restart3
(máx a3 95,4s; m2b 51,0s; e2 40,7s; a2b 39,6s) — a3 acima de accepted ≤90s
e p95 acima de 60s no registro, porque o Atlas registrou por reconciliação
depois do ack do Mestre no painel. 9/9 de estados, limiar de latência NÃO
cumprido no registro. Enforce segue gate de Leandro com auditoria Emily.

## Rerun2 (2026-12-20, restarts 5 e 6)

- Emily aprovou head `7d108d6` (28/28); Leandro decidiu direto manter p95≤60s e autorizou quinto restart 16:02; head aplicado, 14 painéis idênticos, sweep expirou fila antiga.
- a1 28,2s, a2 31,8s, a3 30,6s, e1 29,8s, e2 29,0s, e3 30,6s completed; duplicata ao vivo suprimida (total 2).
- m1 entregue ao painel Emily 16:25 mas ausente do ledger: Agent Cards expiraram TTL 15min sem renovação (`agent_card_expired`). Correção isolada `c4a7614` (29/29), auditoria Emily aprovada, Leandro autorizou direto sexto restart 16:35:42, executado 16:35:49, 14 painéis idênticos.
- m1 32,1s, m2 37,3s, m3 70,2s completed. **Rerun2 9/9 completed, mas p95/max 70,2s > 60s: limiar p95 NÃO cumprido, sem waiver.** Accepted ≤90s cumprido nas 9.
- Rollback flag false→true provado; payload ausente no sqlite (strings 0); PSS baseline5 1285,4MB/15, amostra 16:39 1198,8MB/14.
- Events 184, stateHash `62dc9b7c8fe08913d5d5c164f3b976f1496f3c154bd2fa1cfd9deca4a130ba4b`.
- Enforce segue gate do Leandro após auditoria Emily; ressalvas pré-enforce: replay não chamado na carga, latência replay desde enqueued, duplicateSuppressed fora do replay, renovação card sob demanda sem heartbeat.
