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

### 18 — lista agregada do Atlas Live: 14 reais + 4 superfícies virtuais

Correção da auditoria da Emily (2026-12-20), verificada no código e ao
vivo: `GET http://127.0.0.1:8910/api/multichat/panes` retorna **18**
itens = os 14 painéis reais do cockpit + 4 superfícies virtuais que o
Atlas Live acrescenta em `list_panes()` (`multichat.py:233-236`):

| Virtual | Construtor | Superfície |
|---|---|---|
| `antigravity` | `antigravity_virtual_pane()` (`multichat.py:125`) | app/CLI fora do cockpit; só entra se não houver painel real dele |
| `mestre` | `mestre_virtual_pane()` (`multichat.py:161`) | Vision Lab 127.0.0.1:8905; coexiste com os 2 painéis reais `mestre-mcf` |
| `dsh` | `dsh_virtual_pane()` (`multichat.py:139`) | serviço web DSH |
| `nim` | `nim_virtual_pane()` (`multichat.py:150`) | NIM Studio |

As virtuais não são painéis do cockpit: não consomem slot, não estão
sob o teto de 16 e não têm perfil isolado de navegador. A versão
anterior deste documento atribuía o 18 a soma de instâncias paradas ou
erro de relay — **errado**, retirado. As instâncias paradas em disco
(`principal`, testes de 2026-12-15) existem, mas não explicam o 18.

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
curl -s http://127.0.0.1:8910/api/multichat/panes | python3 -c "import json,sys; print(len(json.load(sys.stdin)['panes']))"
grep -n 'virtual_pane' /home/leo/Aplicativos/atlas-live/multichat.py
```

Live/shadow/enforce, merge, push, produção e restart seguem gate do
Leandro. Sem divergência residual: 16 é o teto por instância, 14 são
os painéis vivos do cockpit e 18 é a lista agregada do Atlas Live
(14 reais + 4 virtuais). Para o enforce, a fonte da verdade de painéis
é o registry da instância viva; superfícies virtuais precisam de
adaptador com binding e ack próprios, fora do teto de painéis.
