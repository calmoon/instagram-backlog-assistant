# Instagram DM Backlog Assistant

Userscript para quem acumula compartilhamentos numa DM do Instagram (reels, posts, stories, fotos, vídeos, links…) e quer ver e responder cada um **em ordem cronológica**, sem se perder.

Ele monta uma fila com o que a outra pessoa mandou, do mais antigo pro mais novo, e pula **instantaneamente** pra cada item, destacado na própria conversa. Você reage e responde normalmente. O script **só lê e rola a página**: nunca envia, reage ou clica em nada do Instagram.

## Instalação

1. Instale o **[Violentmonkey](https://violentmonkey.github.io/)** (ou o Tampermonkey).
2. Abra este link: **[instagram-backlog-assistant.user.js](https://raw.githubusercontent.com/calmoon/instagram-backlog-assistant/main/instagram-backlog-assistant.user.js)**. A extensão abre a tela de instalação; clique em **Instalar**.
3. Abra uma conversa em `instagram.com/direct`.

**Atualizações automáticas:** o script aponta pra este repositório (`@updateURL`), então a extensão baixa as versões novas sozinha. Pra forçar, abra o painel do Violentmonkey e clique em **Verificar atualizações**.

No Tampermonkey em Chrome recente, também é preciso ligar **Permitir scripts do usuário** nos detalhes da extensão (`chrome://extensions`).

## Como usar

**Primeira vez numa conversa:** clique na pílula **📥 Backlog** e escolha o início do backlog:
- por **data**;
- **🖱️ clicando numa mensagem** (o clique é interceptado, nada abre);
- por **✨ sugestão**: começa logo depois do último item em que você reagiu ou respondeu.

O início aparece destacado em **verde** pra você conferir antes de confirmar.

**No dia a dia:** o item atual fica com contorno **amarelo**, e textos ou áudios que acompanham o item ficam com contorno **tracejado**.

| Botão | Atalho | O que faz |
|---|---|---|
| ✓ Feito | `F` | marca como feito e pula pro próximo pendente |
| Pular ▶ | `N` | vai pro próximo pendente sem marcar |
| ◀ | `P` | item anterior da fila (feito ou não) |
| ↶ Desfazer | `U` | desfaz a última marcação e volta pro item |
| ◎ Ir ao item | `C` | volta a mostrar o item atual |
| – | `H` | recolhe ou expande o painel |

Os atalhos ficam desligados enquanto você digita na caixa de mensagem. Depois de responder, clique num espaço vazio da conversa pra usá-los de novo. O painel pode ser arrastado pelo título.

- **Marcação automática:** itens em que você já reagiu ou respondeu contam como feitos (dá pra desligar em Opções). Quando você reage ao item atual, o botão **Feito** pisca.
- **Filtros por tipo:** cada filtro mostra `restantes/total` daquele tipo. Somando os tipos ligados, os números batem com o topo do painel. Textos e áudios vêm desligados porque já aparecem junto do item que acompanham; ligar esses filtros só acrescenta os isolados.
- **Indisponíveis:** posts apagados ou de conta privada aparecem com ⚠️ e podem ser marcados como feitos direto. Stories expirados ficam ocultos por padrão.
- **Agrupamento:** texto ou áudio até 5 min depois de um compartilhamento da mesma pessoa, sem mensagem sua no meio, entra no mesmo item (`CONFIG.GROUP_WINDOW_MS`).
- **Progresso:** fica no `localStorage` do instagram.com, no seu navegador. Em Opções dá pra copiar e restaurar um backup.
- **Ao abrir a página**, o script rola a conversa até o item atual pra carregar o histórico (~12 mensagens/s), com barra de progresso e `Esc` pra cancelar.

## Como funciona

O Instagram Web virtualiza a conversa: só as mensagens perto da tela têm conteúdo no DOM. O script lê os dados que o próprio site já carregou, no store **Relay** acessado pelas props do React. Cada mensagem traz ID estável, horário, remetente, tipo, URL do conteúdo, reações e respostas. O script não faz nenhuma requisição própria.

Pra pular até um item fora da tela, ele rola até a `div` de lugar correspondente, espera renderizar e confere pelo ID.

Se o Instagram mudar o site, os pontos de ajuste ficam no topo do arquivo (`SEL` e `RELAY`). Pra investigar, abra o console (F12) e filtre por `[Backlog]`; o estado fica em `window.__IBA`.

## Desenvolvimento

Fluxo com recarga automática pelo Violentmonkey (Chrome):

1. Em `chrome://extensions` → **Violentmonkey** → **Detalhes**, ligue **Permitir acesso aos URLs de arquivo**.
2. Arraste o `instagram-backlog-assistant.user.js` local pra uma aba do Chrome (ou abra o `file:///…` dele).
3. Na tela de instalação do Violentmonkey, marque **Acompanhar arquivo local antes que esta janela seja fechada** e clique em **Instalar**.
4. **Deixe essa aba aberta.** A cada vez que o arquivo for salvo, o Violentmonkey reinstala o script. Recarregue a aba do Instagram (F5) pra rodar a versão nova.

Pra publicar: aumente o `@version` no cabeçalho, faça commit e push na `main`. As instalações pelo link acima recebem a atualização na próxima verificação.
