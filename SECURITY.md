# Security

## Boundary

O MCF Dual Browser Cockpit é uma superfície local de execução.

- não publique o Agent Bridge em interfaces externas;
- não versione o diretório de dados do Electron;
- não versione cookies, tokens, dumps de sessão ou capturas contendo segredos;
- trate qualquer operação externa de escrita conforme os gates do MCF;
- o botão de cópia de token na UI coloca o segredo efêmero no clipboard do sistema; evite usá-lo quando houver gerenciadores de histórico de clipboard não confiáveis;
- a Agent Bridge inicia ativa por padrão em `127.0.0.1` (configurável em *CONTROLE → Configurações*); qualquer processo local com permissão de leitura em `agent-bridge.json` (`0o600`) pode autenticar-se nela;
- reporte vulnerabilidades sem incluir segredos reais em Issues públicas.
