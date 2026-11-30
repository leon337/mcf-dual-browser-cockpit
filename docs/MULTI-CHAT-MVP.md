# MCF Multi-Chat Cockpit — MVP técnico

## Objetivo

Evoluir a superfície desktop do Dual Browser para manter até quatro conversas simultâneas dentro da mesma janela Electron, preservando o runtime e a governança MCF existentes.

## Capacidades deste MVP

- Grade responsiva de até quatro WebContentsView na mesma janela Electron.
- Provedores suportados nesta etapa: ChatGPT e Gemini.
- Um chatId por painel/conversa.
- profileId identifica o perfil de autenticação do navegador.
- Um perfil pode ser compartilhado por mais de uma conversa somente dentro do mesmo provedor.
- Perfis adicionais são criados isoladamente por padrão.
- Navegação, recarregamento, histórico, endereço e abertura externa por painel.
- Criação e fechamento de painéis adicionais.
- Persistência da lista de painéis e URLs, sem exportar cookies, tokens ou credenciais.
- Bridge com descoberta de todos os painéis, roteamento individual e broadcast para alvos selecionados.
- Catálogo de controles/IPC atualizado; nenhuma API de execução genérica foi adicionada.

## Identidades: não confundir

| Campo | Significado |
|---|---|
| chatId | Identificador estável do painel dentro da instância |
| profileId | Perfil persistente de cookies/storage do Chromium |
| conversationId | Identificador da conversa no provedor, quando exposto pela URL |
| agentId | Identidade canônica de agente MCF, independente do painel |

Um painel não é automaticamente um agente MCF. Um perfil de autenticação não é uma conversa. Uma conversa não é uma missão.

## Compatibilidade com a base existente

Os painéis canônicos chat e workspace continuam permanentes e preservam as partições antigas:

- chat → persist:mcf-chatgpt
- workspace → persist:mcf-workspace

Os aliases Emily/Emilly e Sofia/Sophia continuam resolvendo para os painéis canônicos.

Os painéis adicionais usam IDs pane-* e perfis persistentes persist:mcf-profile-<profileId>. Fechar um painel adicional remove o seu registro da grade, mas não apaga o diretório de perfil; os dados de autenticação podem ser reutilizados por um painel futuro que selecione o mesmo perfil. Por segurança, Gemini não recebe permissões de câmera/microfone automaticamente; a ativação de mídia será uma decisão explícita em uma evolução própria.

## Limite deliberado do MCF

O runtime canônico PaneAgentRuntime, o bootstrap de identidades, o roteamento de agentId, os envelopes de missão e os receipts permanecem vinculados exclusivamente aos dois painéis MCF originais (chat e workspace).

Painéis adicionais oferecem conversa e automação de navegador por painel, mas não recebem identidade de agente, missão ou autoridade MCF automaticamente. A expansão dessas identidades exige contrato próprio, manifesto canônico, validação, recuperação e testes de ciclo de vida; não é inferida a partir da criação de um chat.

## Bridge

A Bridge mantém a autenticação local já existente (loopback, bearer efêmero, instance header, pausa, fila de mutações e validações).

Rotas operacionais relevantes:

- GET /v1/discovery — inventário dinâmico de painéis; o catálogo de agentes continua separado.
- GET /v1/state?pane=<chatId>
- GET /v1/text?pane=<chatId>
- GET /v1/interactive?pane=<chatId>
- POST /v1/navigate com pane
- POST /v1/action com pane
- POST /v1/message com pane
- POST /v1/messages/broadcast com targets: [chatId, ...]

A entrega de mensagens continua exigindo evidência do turno do usuário, identidade da conversa e reconciliação. Um painel desconhecido é rejeitado; um painel conhecido, porém indisponível, retorna estado indisponível. O broadcast valida todos os alvos antes de enviar.

Os endpoints de recovery-checkpoint e missão permanecem restritos aos painéis canônicos com identidade MCF. Não há execução por JavaScript arbitrário ou IPC genérico.

## Layout e limite de recursos

A grade usa uma coluna para um painel e duas colunas para dois a quatro painéis. O limite de quatro é deliberado para limitar consumo de memória e CPU enquanto o MVP é qualificado. A classe PaneRegistry mantém o limite centralizado para que o futuro aumento seja explícito e testável.

## Persistência e recuperação

O snapshot local inclui lista de painéis, provedor, perfil, rótulo e URL. Os dados de perfil ficam sob o armazenamento persistente do Electron e não são serializados no snapshot. Painéis adicionais são restaurados após reinício se continuarem registrados no snapshot anterior.

O perfil ativo existente dos dois painéis canônicos mantém seu caminho histórico; não há migração ou limpeza de perfis no MVP.

## Verificação

Executar:

```powershell
npm.cmd run check
npm.cmd test
```

No Windows, o teste de traversal que requer symlink é marcado como skipped somente quando o sistema retorna EPERM ao criar o symlink (sem Developer Mode/privilégio elevado). Em Linux/macOS o teste continua obrigatório.

Antes de substituir qualquer instalação em uso, fazer backup do launcher e dos perfis, executar smoke Electron em instância isolada, confirmar os quatro painéis e validar rollback. Esta branch não autoriza merge, release ou atualização da instalação existente.


## Isolamento explícito para QA/smoke

O comportamento padrão preserva o diretório histórico de sessões Chromium entre versões, para não perder autenticações existentes. Para testes de interface e de executáveis empacotados, use uma raiz temporária e a flag --isolated-session-data:

    MCF.exe --instance=qa-smoke --user-data-root=C:\Temp\mcf-qa --isolated-session-data

Isso direciona o estado da instância para C:\Temp\mcf-qa\instances\qa-smoke e as partições Chromium para session-data dentro dessa instância. Não use apenas --instance para presumir que cookies e partições do Chromium estão isolados.
