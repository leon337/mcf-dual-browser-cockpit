# Broker `mcf-agent-session`

Broker local de sessões de agentes canônicos do MCF, consumido pelo
runtime de identidade do cockpit (`src/main/main.mjs`,
`runAgentSessionTool`). Recriado em 2026-12-13: a ferramenta original
não estava instalada no notebook nem versionada em repositório algum,
e o bootstrap de identidade falhava com
`mcf_agent_session_tool_missing`.

## Instalação

```bash
cp tools/mcf-agent-session ~/.local/bin/mcf-agent-session
chmod +x ~/.local/bin/mcf-agent-session
```

O cockpit procura a ferramenta em `MCF_AGENT_SESSION_TOOL` ou, por
padrão, em `~/.local/bin/mcf-agent-session`.

## Registro canônico

Os agentes vêm da tabela de composição em
`<MCF_REPO_PATH>/docs/agentes/README.md` (29 agentes). O digest de
cada contrato é o SHA-256 dos bytes de `docs/agentes/<AGENTE>.md`,
calculado ao vivo a cada chamada.

- `MCF_REPO_PATH` — repositório canônico do MCF. Padrão:
  `~/Projetos/multiagent-collaboration-framework`.
- Sem registro ou sem contrato, o broker falha fechado
  (`mcf_agent_registry_missing` / `mcf_agent_contract_missing:*`).
  Não criar cópias divergentes do registro para contornar caminho
  ausente.

## Comandos

Todos retornam um único objeto JSON em stdout.

| Comando | Efeito |
|---|---|
| `list` | Lista agentes canônicos com papel, `contractRef` e digest |
| `create --agent <nome> --surface <superfície> [--mission <id>] [--objective <texto>]` | Cria e persiste uma sessão com `sessionId`, `traceId` e bootstrap |
| `show --session <id>` | Retorna a sessão persistida |
| `mark-open --session <id> [--chat-url <url>]` | Marca `surfaceState=OPEN` |
| `mark-failed --session <id> --error <mensagem>` | Marca `surfaceState=FAILED` |
| `list-sessions [--limit <n>]` | Sessões persistidas, mais recentes primeiro |

Estado em `~/.local/state/mcf-agent-session/sessions.json`
(sobrescrevível com `MCF_AGENT_SESSION_STATE`, usado pelos testes).

## Aviso operacional

Com o broker instalado, o próximo bootstrap de identidade (na
abertura do cockpit ou via `POST /v1/agents/bootstrap`) passa da
etapa `list` e tenta o handshake no pane vinculado: navega o pane
para uma conversa nova e envia a mensagem de bootstrap de
identidade. Isso é mutante para a conversa aberta no pane
`workspace` — disparar somente em janela de manutenção ou com
decisão explícita de Leandro/MESTRE.
