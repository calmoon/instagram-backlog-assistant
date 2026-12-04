# Instagram DM Backlog Assistant

Userscript para quem acumula compartilhamentos numa DM do Instagram (reels, posts, stories, fotos, vídeos, links…) e quer ver e responder cada um **em ordem cronológica**, sem se perder.

Ele monta uma fila com o que a outra pessoa mandou, do mais antigo pro mais novo, e pula **instantaneamente** pra cada item, destacado na própria conversa. Por padrão o script **só lê e rola a página**. Ele só clica em algo do Instagram (Responder, reagir, abrir o visualizador, enviar uma resposta que você digitou) quando você aciona um botão ou atalho do painel. Nada é automático.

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

**No dia a dia:** o item atual fica com contorno **amarelo**, que vira **verde** quando ele está marcado como feito. Textos ou áudios que acompanham o item ficam com contorno **tracejado**, na mesma cor. O botão do meio do painel também indica o estado:
- **azul "Feito ▶"**: o item está pendente; clicar marca como feito e vai pro próximo;
- **verde "✓ Feito"**: o item já está feito. Com o mouse em cima, ele vira **âmbar "↶ Desmarcar"**, e clicar desmarca (o `U` desfaz). A tecla `F` num item feito vai pro próximo pendente.

O cartão do item mostra os comentários dela (💬), as **suas respostas** (↩, com o texto) e a sua reação.

| Botão | Atalho | O que faz |
|---|---|---|
| ✓ Feito | `F` | marca como feito e pula pro próximo pendente |
| Pular ▶ | `N` | vai pro próximo pendente sem marcar |
| ◀ | `P` | item anterior da fila (feito ou não) |
| ↶ Desfazer | `U` | desfaz a última marcação e volta pro item |
| ◎ Ir ao item | `C` | volta a mostrar o item atual |
| — | `R` | "Responder sem pular" no item atual (veja abaixo) |
| — | `O` | abre o item atual no visualizador do Instagram (o mesmo que clicar na mídia) |
| ☰ | `L` | alterna entre o item atual e a lista de todos os itens |
| – | `H` | recolhe o painel numa pílula no canto inferior direito (com animação); expandir volta pra posição onde estava |

**Modo lista (☰):** mostra todos os itens da fila numa lista compacta, agrupada por dia:
- cada linha tem status, tipo, hora, @autor, 💬/🎤 se vieram comentários, ❤/↩ se você já reagiu ou respondeu, e o número na fila;
- **clicar na linha** pula pro item na conversa, e ele vira o item atual;
- **clicar no círculo** marca ou desmarca como feito sem sair do lugar;
- passar o mouse mostra os comentários completos;
- **Todos / Pendentes** esconde os já feitos.

Os atalhos ficam desligados enquanto você digita na caixa de mensagem. Também ignoram digitação fora de um campo de texto: uma tecla só vale como atalho se vier sozinha, sem outra tecla logo antes ou logo depois. Assim, digitar uma frase com o foco no vídeo não marca, pula nem reage a nada. Depois de responder, clique num espaço vazio da conversa pra usá-los de novo. O painel pode ser arrastado pelo título. Ao soltar, ele fica preso pelo lado mais próximo, comparando o topo da página com o **topo da caixa de mensagem**. Se estiver mais perto do topo, lista, filtros e opções abrem pra baixo, sem passar da caixa de mensagem. Se estiver mais perto da caixa, abrem pra cima. Em qualquer caso, a lista encolhe se faltar espaço. Por padrão, o painel fica no canto inferior direito, logo acima da caixa de mensagem.

**Responder sem pular:** o "Responder" nativo do Instagram joga a conversa pro fim. No hover de cada mensagem, ao lado dos botões Reagir/Responder/Mais, aparece um segundo Responder com um **ponto amarelo**. Ele abre a mesma resposta, mantém a conversa na mensagem e deixa o cursor na caixa. Depois de enviar com Enter, a conversa volta pra mensagem e a caixa perde o foco, então `F` já funciona. Funciona em qualquer mensagem e em qualquer DM. Se a mensagem for um item da fila, ela vira o item atual. A tecla `R` faz o mesmo no item atual.

**Visualizador com resposta rápida (clicando na mídia, ou `O`):** com o post/reel aberto no visualizador do Instagram, um painel ao lado permite:
- **reagir** na DM com ❤️ 😂 😮 😢 😡 👍 (teclas `1`–`6`). A sua reação atual fica destacada na barra: clicar nela de novo **remove**; clicar em outra **troca**;
- **responder** na DM digitando no campo do painel. O campo aceita **várias linhas**: Enter envia, Shift+Enter quebra linha, e `R` foca o campo. É uma resposta à mensagem na DM, **não** um comentário no post;
- navegar: `F` feito e próximo, `N` pular, `P` anterior, `U` desfazer, `Esc` fecha. Se houver texto no campo de resposta, o botão vira **"Enviar + Feito ▶"**: envia a resposta, marca como feito e abre o próximo. Se o envio falhar, não avança;
- **Avançar sozinho:** depois de reagir ou responder, marca como feito e abre o próximo, como num feed. Remover uma reação não avança.

Pra agir na DM, o painel fecha o visualizador, reage ou responde e reabre (~1 s). Isso acontece escondido: o script põe por cima uma cópia estática da tela como estava (um "print" feito com o próprio HTML da página, com o vídeo congelado no quadro atual). Só o cartão do visualizador ganha uma sombra leve com um indicador de progresso no centro, e o fundo continua igual. O véu também cobre a navegação entre itens. Antes de enviar, o script confere se a caixa de mensagem tem exatamente o texto digitado; se não tiver, não envia. Se já houver um rascunho seu na caixa, ele também não envia.

- **Voltar ao item depois de enviar** (Opções, ligado por padrão): ao enviar qualquer mensagem com o item atual na tela, a conversa volta pro item.
- **Marcação automática:** itens em que você já reagiu ou respondeu contam como feitos (dá pra desligar em Opções). Quando você reage ao item atual, o botão **Feito** pisca.
- **Filtros por tipo:** cada filtro mostra `restantes/total` daquele tipo. Somando os tipos ligados, os números batem com o topo do painel. Textos e áudios vêm desligados porque já aparecem junto do item que acompanham; ligar esses filtros só acrescenta os isolados.
- **Indisponíveis:** posts apagados ou de conta privada aparecem com ⚠️ e podem ser marcados como feitos direto. Stories expirados ficam ocultos por padrão.
- **Agrupamento:** texto ou áudio até 5 min depois de um compartilhamento da mesma pessoa, sem mensagem sua no meio, entra no mesmo item (`CONFIG.GROUP_WINDOW_MS`).
- **Proteção contra sair da conversa:** numa conversa com backlog configurado, clicar num link que leva pra fora das DMs mostra um aviso antes, com o destino. Isso vale pra barra lateral, perfis e links dentro do visualizador, e evita ter que carregar o histórico de novo. "Ficar na conversa" é o padrão (Enter, Esc ou clique fora). Passam direto: outras conversas, caixa de entrada e pedidos, o visualizador de post/reel, links em nova aba (Ctrl/Shift/clique do meio) e links externos. O botão Voltar do navegador e o F5 não são interceptados.
- **Progresso:** fica no `localStorage` do instagram.com, no seu navegador. Em Opções dá pra copiar e restaurar um backup.
- **Opções** sempre começa recolhida no painel; clique no título pra abrir.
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

### Modo de teste

Pra testar sem esperar o histórico inteiro carregar e sem mexer no progresso de verdade, abra a conversa com **`?iba_test=15`** no fim da URL (ex.: `instagram.com/direct/t/<id>/?iba_test=15`):

- a fila começa sozinha nos **últimos 15 compartilhamentos** (troque o número à vontade) e fica pronta em segundos;
- o progresso de teste fica numa chave separada (`igBacklog:v1:test:…`); o progresso normal não é lido nem alterado;
- vale **só naquela aba**, porque fica no `sessionStorage`, e continua ativo ao recarregar. Fechar a aba ou abrir com `?iba_test=off` desliga;
- o painel mostra um selo **TESTE** laranja;
- **enviar e reagir viram ensaio:** o script abre a resposta, escreve, confere e abre o seletor de reações, mas não faz o clique final, e desfaz tudo em seguida. Nada chega à outra pessoa.

**Teste ao vivo** (envio de verdade): acrescente **`&iba_mine=1`** (ex.: `?iba_test=10&iba_mine=1`) numa conversa com uma conta sua:
- as **suas** mensagens também entram na fila;
- enviar e reagir passam a ser **de verdade**, mas **só** se a conversa não tiver nenhuma mensagem da outra pessoa;
- o selo vira **TESTE AO VIVO** (vermelho);
- em conversas com mensagens da outra pessoa, continua sendo ensaio.

Pra zerar o progresso de teste, use **Opções → Zerar progresso** dentro do modo de teste.

### Publicar

Aumente o `@version` no cabeçalho, faça commit e push na `main`. As instalações pelo link acima recebem a atualização na próxima verificação.
