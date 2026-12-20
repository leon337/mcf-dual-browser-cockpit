# Pré-voo E2E triângulo — inventário de painéis 16 vs 18 vs 14

Somente leitura, 2026-12-20 ~14:43 America/Recife. Nenhum painel aberto,
nenhuma escrita em bridge/cockpit vivo. Arbitragem do Mestre registrada:
ack p95 ≤ 60s, delivered ≤ 15s, accepted ≤ 90s (p95 e máximo reportados;
máximo > 90s reprova); PSS baseline/pico/+5min, alerta > 300MB, reprova
> 300MB após 5min ou pico > 600MB, sem baseline não conta; reconciliar
MAX_PANES antes do live é bloqueante; deadline 120s é configuração
efetiva registrada em evento antes da 1ª mensagem (default fora do E2E
10min; vencer pré-accepted = `expired`, pós-accepted/working =
`uncertain` + alerta).

## As três contagens

### 16 — teto por instância no código, não contagem de painéis

- `src/main/pane-registry.mjs:5`: `MAX_PANES_PER_INSTANCE = 16`.
- `pane-registry.mjs:46`: `register()` lança
  `RangeError('pane_limit_reached')` quando o registry já tem 16.
- `src/main/main.mjs:2516-2517`: `createAdditionalPane()` recusa com
  `{ ok: false, error: 'pane_limit_reached', maxPanes: 16 }`.
- `src/main/mission-sessions.mjs:49,457-478`: sessão de missão com teto
  cheio só abre evictando painel de missão suspenso (LRU, com guardas);
  sem evictável, bloqueia com `pane_limit_reached`. Suspensão não
  libera slot.
- Consequência: **uma instância não consegue ter 18 painéis** por
  nenhum caminho de abertura; exceder falha fechado, sem painel novo.

### 14 — painéis vivos da instância `notebook` (fonte da verdade)

`node tools/mcf-msg.mjs list` (que lê `GET /v1/panes` da Agent Bridge,
`tools/mcf-msg.mjs:140-143`) e `runtime-state.json` da instância
`notebook` concordam id a id: **14 painéis, 10 ativos, 4 suspensos**,
incluindo os core `chat` (ChatGPT) e `workspace` (Gemini). Processo
único: Electron `--instance=notebook`, CDP 9334. Slots: 14/16, 2 livres.

| Painel | Perfil | Estado |
|---|---|---|
| chat | chat-main | ativo |
| workspace | gemini-main | ativo |
| pane-f613b2af89 | muse-leonardo-paulo (Sofia) | ativo |
| pane-631fb87ee5 | leo-mcf | suspenso |
| pane-caa5f7a62c | leonardo-mcf | ativo |
| pane-dc7a08be98 | carlos-mcf | ativo |
| pane-81726e2674 | rafael-mcf | suspenso |
| pane-303a62335b | vision-lab-web (Atlas #627) | suspenso |
| pane-1572180fa5 | vision-lab-web (Atlas #629) | suspenso |
| pane-78f572bc9f | mestre-mcf | ativo |
| pane-6ed2e84e3d | muse-leonardo-paulo (Sofia #629) | ativo |
| pane-a5648a4c98 | muse-emily (Emily #629) | ativo |
| pane-a3662b9a4a | vision-lab-web (Atlas live) | ativo |
| pane-3f26ea1186 | mestre-mcf (Mestre) | ativo |

Perfis distintos: 10 (Atlas 3 painéis, Sofia 2, Mestre 2). Sessões de
missão registradas: 6 (2 fechadas, 2 suspensas, 2 ativas) — registro
histórico, não painel vivo. `stagePaneOrder` tem 13 (o painel live do
Atlas está fora do palco) — ordem de palco, não contagem de painéis.

### 18 — nenhuma fonte viva produz esse número

Verificado e **não** encontrado em: registry/`GET /v1/panes` (14),
`runtime-state.json` do `notebook` (14), sessões de missão (6),
perfis distintos (10), palco (13). Somas que chegam a 18 só misturando
instâncias paradas em disco: `notebook` 14 + `principal` 2 (salvo
2026-12-18) + uma das instâncias de teste de 2026-12-15
(`mestre-atrio-glb-001`/`mestre-conversas-teste-001`, 2 cada) = 18;
somando as quatro instâncias em disco dá 20. Nenhuma dessas instâncias
está rodando (só `notebook` no `ps`). Conclusão: 18 não é contagem de
painéis vivos de nenhuma instância; é soma entre instâncias paradas ou
erro de relay. Como o teto de 16 é imposto no registry, 18 numa
instância é impossível pelo código atual.

## Triângulo reusa painéis existentes, zero novo

Emily `pane-a5648a4c98`/`muse-emily`, Atlas
`pane-a3662b9a4a`/`vision-lab-web` e Mestre
`pane-3f26ea1186`/`mestre-mcf` já existem e estão ativos. O E2E não
abre painel, não consome slot (segue 14/16) e endereça por
agent+profile+conversa com falha fechada se o perfil observado divergir
— os painéis extras de Atlas/Mestre no mesmo perfil exigem conversa
explícita, nunca rótulo.

## Comandos de reprodução (somente leitura)

```bash
grep -rn 'MAX_PANES' src/ tools/ test/
node tools/mcf-msg.mjs list
python3 -c "import json,pathlib; d=json.loads((pathlib.Path.home()/'.config/mcf-dual-browser-cockpit/instances/notebook/runtime-state.json').read_text()); print(len(d['panes']), d['savedAt'])"
ps -eo pid,args | grep 'instance=notebook'
```

Live/shadow/enforce, merge, push, produção e restart seguem gate do
Leandro. Divergência residual: origem exata do 18 relatado (soma de
instâncias paradas vs erro de relay) só a fonte do relato confirma;
para o enforce, a fonte da verdade é o registry da instância viva.
