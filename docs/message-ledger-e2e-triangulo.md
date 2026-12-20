# E2E triângulo Emily–Atlas–Mestre — desenho (dry-run aprovado, live gated)

Estado: protótipo do ledger favorável no head `67fe51e` (auditoria Emily).
Este documento desenha o E2E e o dry-run simulado. **E2E ao vivo, fiação
na bridge/cockpit, merge, push, produção e restart seguem gate do
Leandro** e não foram executados.

Papéis: Atlas executor, Emily auditora, Mestre árbitro dos limiares.

## Topologia

- 3 conversas, uma por par: `conv-emily-atlas`, `conv-atlas-mestre`,
  `conv-mestre-emily`. Uma mensagem em voo por conversa; conversas em
  paralelo.
- 9 mensagens T1, 3 ciclos: em cada ciclo Emily→Atlas, Atlas→Mestre,
  Mestre→Emily. `seq` contíguo 1..3 por conversa.
- Identidade por binding agent↔profile + Agent Card fresco (TTL 15min);
  rótulo de painel nunca autentica. Ack semântico com
  `SHA-256(msg_id|hash_payload|performative|de_agent|para_agent)`;
  bolha no DOM é só `delivered_unacked`.
- Deadline por mensagem: 120s. Lease do bastão: 10min. Backoff de
  retry: 5s/15s/45s, teto 4 tentativas.

## Falhas injetadas

| # | Falha | Onde | Comportamento esperado |
|---|-------|------|------------------------|
| F1 | Reenvio mesmo id/envelope | ciclo 1, Emily→Atlas | `duplicate_suppressed`, 1 bolha só |
| F2 | Painel suspenso | ciclo 2, Atlas→Mestre | wake-before-send, entrega e ack |
| F3 | Ack atrasado 45s | ciclo 2, Mestre→Emily | aceito dentro do deadline, latência registrada |
| F4 | Restart do dispatcher com ack pendente | ciclo 3, Emily→Atlas | cadeia íntegra, stateHash igual, reconciliação por inspeção, sem duplicar |
| N1 | Perfil observado errado | negativo | `failed_closed`, nenhuma bolha |
| N2 | Ack após deadline | negativo | `expired_ack`, mensagem `expired` |

## Critérios mensuráveis (propostos para arbitragem do Mestre)

Limiares marcados com * precisam de arbitragem explícita do Mestre;
os demais decorrem das invariantes já convergidas.

- 9/9 mensagens `completed` com ack semântico; 0 duplicadas; 0
  identidade trocada; 0 bolha em painel errado.
- Ack p95 ≤ 60s* (referência #629: Emily ~16s, Sofia ~24s).
- F1 suprimida 1/1; F2 acordada 1/1; F4 sem perda nem duplicação,
  `verifyChain` ok e stateHash pré/pós restart iguais.
- Negativos N1/N2 fail-closed 2/2.
- Leandro nunca mensageiro; roubo de foco 0 (rota background/CLI).
- Live apenas: PSS do cockpit antes/depois registrado, alerta se
  delta > 300MB*; nenhum painel novo além do teto `MAX_PANES=16`.
- Evidência: export JSONL do ledger, stateHash final, latências por
  mensagem, prints numerados dos painéis e links de issue/commit.

## Dry-run simulado

`tools/message-ledger-e2e-dry-run.mjs`: painéis fake em memória, ledger
em SQLite temporário, relógio simulado. Não toca painel vivo, bridge
nem cockpit. Imprime JSON de métricas e falha (exit != 0) se qualquer
critério acima quebrar.

## Caminho para o live (somente após gate do Leandro)

1. **Shadow mode**: ledger ligado atrás de flag só registrando em
   paralelo ao ack atual da bridge; comparar estados por 1 ciclo
   completo sem autoridade sobre o fluxo.
2. Divergência shadow × real = reconciliação, nunca declaração de
   sucesso; Emily audita o comparativo.
3. **Enforce**: ledger vira fonte do ack, absorvendo `messageAcks`
   volátil, `baton-state.json` e bindings de `agent-identities.json`.
4. E2E live do triângulo com as mesmas 9 mensagens e falhas F1–F4/N1–N2,
   restart do dispatcher apenas em janela coordenada.
5. Rollback: flag desligada volta ao ack atual; ledger é append-only e
   o export JSONL preserva a evidência do período.

Parada imediata (stop conditions): duplicação observada, identidade
trocada, ack aceito sem hash válido, ou Leandro precisando intervir
como mensageiro. Qualquer uma encerra o E2E e volta para auditoria.
