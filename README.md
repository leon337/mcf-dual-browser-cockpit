# MCF Multi-Chat Cockpit

## Multi-Chat MVP 0.8.0-alpha.1 (base 0.7.6)

**Este é o repositório próprio do aplicativo.** O Multi-Chat Cockpit mantém **até 16 painéis** nativos Electron em arquitetura de **Painel Lateral Fixo + Palco Dinâmico** (`1x`, `2x`, `2x2`, `3x2`, `3x3`); a arquitetura, os limites e os procedimentos de QA estão em [`docs/MULTI-CHAT-MVP.md`](docs/MULTI-CHAT-MVP.md). O inventário canônico de **controles UI, IPC e HTTP** permanece em [`capabilities/control-catalog.v1.json`](capabilities/control-catalog.v1.json), com explicação em [`docs/CONTROL-CATALOG-V1.md`](docs/CONTROL-CATALOG-V1.md).

```bash
# Estado atual + inventário resumido (sem exibir bearer token)
node bin/mcf-cockpit-discover.mjs --instance=notebook --summary
# Contrato completo em JSON, mesmo sem a aplicação em execução
node bin/mcf-cockpit-discover.mjs --offline
```

Com a Bridge ativa, um cliente local autenticado pode fazer `GET /v1/control-catalog` (somente leitura, inclusive em PAUSE); a interface oferece **CONTROLE → Mecanismos** e cópia de JSON sanitizado. O catálogo **não executa** ações nem permite IPC arbitrário: comandos nativos continuam restritos à janela confiável e as rotas POST aplicam seus gates. Use `GET /v1/discovery` para o estado operacional das identidades e missões; não confunda existência de rota com permissão de execução.

**Teste/validação:** `npm.cmd run check` e `npm.cmd test`; o smoke Electron deve usar um perfil isolado. O MVP multi-chat permanece em branch de desenvolvimento até revisão, qualificação e decisão separada de release. Faça backup de perfil e launcher, com rollback dedicado, antes de substituir a versão funcional.


Aplicação desktop para manter **até 16 painéis simultâneos** (ChatGPT, Gemini e Web) na mesma janela Electron:

- **chat** e **workspace** são os painéis canônicos MCF, com perfis e sessões legados preservados;
- até 14 painéis adicionais podem ser criados e organizados na mesma janela;
- layout **Painel Fixo + Palco Dinâmico** com barra de abas, modos `1x`, `2x`, `2x2`, `3x2` e `3x3`, pin e maximização por painel; painéis suspensos ocupam só o chip, não uma célula da grade;
- **janela frameless** (flag `framelessWindow`, padrão ligada; mudar exige reiniciar): sem barra de título do sistema, botões minimizar/maximizar/fechar na barra fina, arrasto pela barra e resize pelas bordas;
- **divisórias arrastáveis** entre as células da grade (e entre painel fixo e palco), com proporções salvas por grade e duplo clique para restaurar;
- **zoom por painel** (`Ctrl++`/`Ctrl+-`/`Ctrl+0` ou menu ⋯), persistido por perfil;
- histórico, voltar/avançar, recarregar, DevTools e abertura externa por painel;
- downloads separados;
- captura da área operacional;
- **Agent Bridge local**, **ativa por padrão** ao abrir (desativável em *CONTROLE → Configurações*), para um runtime autorizado controlar qualquer painel registrado, respeitando autenticação, pausa e gates.

## Por que esta arquitetura

O app usa **Electron 44.2.0 + Chromium 152 + `WebContentsView`**. Não usa `BrowserView` (obsoleto) nem a tag `<webview>` antiga. A casca do cockpit é HTML/CSS/JavaScript nativo para reduzir dependências e tempo de inicialização.

Não tentamos encaixar o executável inteiro do Brave ou Firefox dentro da janela. Electron já entrega um Chromium embutido e controlável por processo. Isso permite isolamento de sessão e automação de forma muito mais previsível.

## MVP implementado

```text
BrowserWindow (casca do cockpit)
│
├── PaneRegistry (máximo de quatro painéis)
│   ├── chat → persist:mcf-chatgpt (identidade MCF canônica)
│   ├── workspace → persist:mcf-workspace (identidade MCF canônica)
│   └── pane-* → persist:mcf-profile-<profileId> (conversa genérica)
│
├── WebContentsView por chatId
│   ├── ChatGPT
│   └── Gemini
│
├── IPC tipado e restrito ao renderer confiável
│   ├── layout e navegação
│   ├── pane:create / pane:close
│   └── Agent Bridge
│
└── LocalAgentBridge [OFF por padrão]
    ├── 127.0.0.1 somente
    ├── token aleatório por execução
    ├── fila, pausa e gates existentes
    └── sem endpoint de JavaScript arbitrário
```

## Requisitos

- Windows 10/11 x64 ou Linux x64;
- Node.js 22.12+ para desenvolvimento;
- conexão com a internet para baixar Electron na primeira instalação e para navegar.

## Executar em desenvolvimento

```bash
npm install
npm start
```

## Validar sintaxe

```bash
npm run check
```

## Gerar executável Windows

```bash
npm install
npm run dist:win
```

Os artefatos serão criados em `dist/` (instalador NSIS x64 e diretório `win-unpacked`).

## Gerar AppImage Linux

```bash
npm install
npm run dist:linux
```

## Sessões e dados

O Electron mantém partições persistentes separadas por perfil de navegador:

```text
persist:mcf-chatgpt
persist:mcf-workspace
persist:mcf-profile-<profileId>
```

Cookies, cache e storage são isolados por profileId. Conversas do mesmo provedor podem compartilhar explicitamente o mesmo profileId; provedores diferentes nunca compartilham uma partição.

Downloads:

```text
Downloads/MCF-ChatGPT/
Downloads/MCF-Gemini/
Downloads/MCF-Workspace/ (painel canônico legado)
```

Capturas:

```text
Pictures/MCF-Cockpit-Captures/
```

## Agent Bridge local

O botão `AGENT BRIDGE OFF` liga uma API HTTP **somente em `127.0.0.1`**. Se a porta padrão `47831` estiver ocupada, o app escolhe outra porta local.

Ao ativar, um token aleatório é criado para a execução. Use o botão `⧉` para copiá-lo.

Header obrigatório nas chamadas de controle:

```text
Authorization: Bearer <TOKEN>
```

Endpoints:

| Método | Endpoint | Função |
|---|---|---|
| GET | `/health` | saúde da bridge; sem controle |
| GET | `/v1/state` | URL, título, loading e histórico |
| GET | `/v1/text` | texto visível da página |
| GET | `/v1/interactive` | elementos clicáveis/editáveis + seletores |
| POST | `/v1/navigate` | abre uma URL HTTP(S) |
| POST | `/v1/action` | back, forward, reload ou stop |
| POST | `/v1/click` | clica por seletor CSS |
| POST | `/v1/type` | preenche input/textarea/contenteditable |
| POST | `/v1/pointer` | clique por coordenada no Workspace |
| POST | `/v1/capture` | salva screenshot do Workspace |

Exemplo de navegação:

```bash
curl -X POST http://127.0.0.1:47831/v1/navigate \
  -H "Authorization: Bearer SEU_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com"}'
```

O bridge rejeita requisições que tragam um header `Origin`, reduzindo a possibilidade de uma página web tentar usar a API local.

## Segurança implementada

- `contextIsolation: true`;
- `sandbox: true`;
- `nodeIntegration: false`;
- `webviewTag: false`;
- `webSecurity: true`;
- CSP rígida na casca do cockpit;
- protocolos fora de HTTP(S) saem para o sistema operacional;
- permissões de mídia (`media`, `audioCapture`, `clipboard-sanitized-write`, `fullscreen`) restritas a origens HTTPS confiáveis (`*.google.com`, `chatgpt.com`, `*.openai.com`, `claude.ai`, `muse.ai`);
- Agent Bridge presa ao loopback (`127.0.0.1`), protegida por token efêmero por execução, ligada por padrão e desativável nas Configurações;
- nenhum endpoint de avaliação arbitrária de código.

## Limitações atuais

1. **MESTRE ainda precisa de um runtime/connector para chamar a Agent Bridge.** O app cria a superfície e o contrato local, mas uma sessão normal do ChatGPT não ganha acesso mágico ao `127.0.0.1` do computador.
2. Alguns provedores OAuth podem bloquear login em navegadores embutidos. O app permite janelas HTTPS de autenticação, mas políticas externas podem variar.
3. O Multi-Chat MVP suporta até quatro painéis por instância; ampliar para seis ou nove exige nova qualificação de consumo e concorrência.
4. Iframes cross-origin não podem ser inspecionados pelo endpoint DOM do bridge; clique por coordenadas e captura continuam disponíveis.

## Roadmap futuro

### Próximas evoluções

- ampliar de quatro para seis ou nove painéis após benchmark de memória/CPU;
- perfis de provedores adicionais, com adaptadores e allowlists específicos;
- filtros, grupos e layouts personalizáveis por missão;
- Human Gate visual e receipts de ações por chat;
- associação explícita de novos painéis a agentes canônicos, somente após contrato e qualificação MCF próprios;
- integração com Voice Hub e checkpoints de continuidade.

## Estrutura

```text
mcf-dual-browser-cockpit/
├── package.json
├── README.md
├── LICENSE
└── src/
    ├── main/
    │   ├── main.mjs
    │   └── bridge.mjs
    ├── preload/
    │   └── preload.cjs
    └── renderer/
        ├── index.html
        ├── styles.css
        └── renderer.js
```

## Observação MCF

Este projeto é um **cockpit/Execution Surface**, não uma nova fonte de verdade do MCF. Os painéis adicionais são conversas genéricas; identidades, missões e receipts canônicos continuam vinculados a chat/workspace.


## Streaming de eventos em tempo real

A Agent Bridge oferece um canal Server-Sent Events (SSE) autenticado e mantido aberto, com replay por cursor e heartbeat:

- `GET /v1/live/stream` (alias: `/v1/events`): conexão SSE persistente; exige `Authorization: Bearer <token>`, `X-MCF-Instance: <instanceId>` e `Accept: text/event-stream`.
- `GET /v1/live/snapshot?after=<bootId:sequence>` (alias: `/v1/events/snapshot`): recupera eventos perdidos usando cursor.
- Eventos de navegação: `NAVIGATION_STARTED`, `NAVIGATION_FINISHED`, `NAVIGATED`, `IN_PAGE_NAVIGATION`, `PAGE_TITLE_UPDATED`, `NAVIGATION_FAILED` e `RENDERER_CRASHED`, além dos eventos de estado e do runtime de agentes.
- A URL publicada nos novos eventos remove query strings e fragmentos para reduzir exposição acidental de parâmetros sensíveis.
- O canal é limitado a loopback e requer token efêmero; não exponha a porta à rede pública.

## Estado operacional observado — reconciliação 0.7.4 (12/10/2026)

A interface observada na instalação do usuário inclui o painel **CONTROLE**, com **Visão geral**, **Observabilidade** e **Configurações**. Os controles de navegação e o painel de controle evoluíram além do MVP descrito em partes deste README; leia também o [Guia de operação e configurações 0.7.4](docs/CONFIGURACOES-E-OPERACAO-0.7.4.md).

Preferências persistidas confirmadas no snapshot de código inspecionado:
- iniciar a Agent Bridge ao abrir;
- porta preferencial;
- layout padrão (`balanced`, `leandro`, `mestre`);
- intervalo de atualização da observabilidade (2, 3, 5 ou 10 segundos);
- limite de histórico visível (25, 50 ou 100 registros).

Controles operacionais que não são preferências persistidas:
- ativar/desativar a bridge;
- pausar/retomar automação;
- navegação e captura do Workspace;
- visualização de estado, eventos, agentes, missões e receipts.

**Nota de integridade da release:** o usuário identifica o binário em execução como 0.7.4, mas o snapshot local extraído em `active-app-inspection/package.json` indica 0.7.1 e a pasta de instalação não possui metadados Git. A correspondência exata entre binário, tag, fonte e build precisa ser demonstrada antes de declarar a documentação ou a release totalmente reconciliadas. Não trate este README como prova de que os testes/build da 0.7.4 foram executados.

A tarefa de reconciliação está em [Issue #23](https://github.com/leon337/mcf-dual-browser-cockpit/issues/23); o registro MCF está em [Issue #439](https://github.com/leon337/multiagent-collaboration-framework/issues/439).


## Controle da automação nas Configurações (0.7.5)

Abra **CONTROLE → Configurações → Controle da automação** para ver o estado atual da Agent Bridge e usar **Pausar automação** ou **Retomar automação**. Os estados distinguem bridge desligada, automação pausada, ação em curso e automação liberada. A pausa bloqueia novas ações recebidas pela bridge, mas não cancela a ação que já está em curso. O botão usa o IPC confiável já existente e fica desativado quando a bridge está desligada.


## Evolução Multi-Chat — branch de desenvolvimento

O Multi-Chat MVP 0.8.0-alpha.1 substitui a grade fixa por uma grade dinâmica de até quatro WebContentsView, com provedor ChatGPT/Gemini, profileId por partição persistente, navegação individual e descoberta Bridge por chatId. Para smoke/QA, use --user-data-root e --isolated-session-data; não presuma isolamento Chromium usando apenas --instance. A pasta de dados de produção permanece compatível com o caminho histórico.

Os painéis canônicos chat/workspace preservam os perfis e as identidades MCF atuais. Painéis adicionais são conversas genéricas; não são convertidos automaticamente em agentes ou missões MCF.

Consulte [docs/MULTI-CHAT-MVP.md](docs/MULTI-CHAT-MVP.md) para arquitetura, limites, persistência, endpoints e validação. Esta evolução não atualiza a instalação existente, não faz merge em main e não autoriza release.
