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

1. Na conversa, clique na pílula **📥 Backlog**, na barra do topo, ao lado dos ícones de ligação.
2. Escolha onde o backlog começa: por **data**, **clicando numa mensagem** ou pela **sugestão**, que começa logo depois do último item em que você reagiu ou respondeu. Confira o início destacado em verde e confirme.
3. O item atual fica destacado em amarelo na conversa. Veja, reaja ou responda e clique em **Feito ▶** pra ir pro próximo.

| Atalho | O que faz |
|---|---|
| `F` | marca como feito e vai pro próximo |
| `N` | pula sem marcar |
| `P` | volta pro item anterior |
| `U` | desfaz a última marcação |
| `C` | volta a mostrar o item atual |
| `O` | abre o item no visualizador do Instagram |
| `R` | responde ao item sem a conversa pular pro fim |
| `L` | mostra a lista de todos os itens |
| `H` | recolhe o painel numa pílula na barra do topo (com tudo feito, ela mostra **Em dia ✓**) |

Os atalhos não funcionam enquanto você digita na caixa de mensagem.

Também vale saber:
- **Não pular para o fim da conversa depois de enviar mensagem** (ligado por padrão, em Opções): enviar uma mensagem comum, sem responder ninguém, deixa a conversa onde estava. Nas respostas, quem decide é o botão: o Responder do Instagram pula pro fim ao enviar; o **Responder sem pular**, não.
- **Responder sem pular:** no hover de qualquer mensagem, o Responder com **ponto amarelo** abre a barra "Respondendo a…" sem a conversa sair do lugar. O X (ou `Esc`) fecha a barra. A resposta sai em menos de um segundo e a conversa continua onde estava, mesmo em conversas longas. Foto, áudio ou GIF com a barra aberta também saem como resposta.
- **Avançar sozinho na conversa** (ligado por padrão, em Opções): respondeu ou reagiu ao item atual na conversa, ele vira feito e a fila vai pro próximo pendente. O visualizador tem a opção dele, **Avançar sozinho**. Num item já feito, o **Pular** vira **Próximo**.
- **Visualizador:** com um post ou reel aberto (clicando na mídia ou com `O`), um painel ao lado deixa reagir, responder e ir pro próximo item sem voltar pra DM. Reagir e responder ali não fecham o visualizador. Vídeos ganham barra de progresso (clique ou arraste; `←`/`→` pulam 5 s) e velocidade de 0,5× a 2×, que fica salva pros próximos.
- **Grupos:** a fila é uma só, com a foto e o nome de quem mandou cada item. O **Filtro por pessoa** tira da fila os itens de quem você desligar. Textos e áudios só acompanham itens da mesma pessoa, e só as suas respostas e reações contam como feito.
- **Filtros e Opções**, no painel, escolhem os tipos de item da fila e ajustam o comportamento.
- **No celular** (tela de até 600 px de largura): o painel vira uma barra na largura toda, logo acima da caixa de mensagem. Ela some enquanto você digita, tem um botão **↩ Responder** e guarda Filtros e Opções no **⚙**. O item atual fica centralizado na parte visível acima dela. Reels abrem num player de tela cheia por cima da conversa. Nele a fila aparece como uma pílula no cabeçalho, que abre uma mini-barra (◀ / Feito ▶ / Pular ▶ / ↶, recolhível no **–**). Ela troca de item e já reabre o player no próximo reel. O player também ganha barra de progresso e velocidade do vídeo. Reagir ou responder pelo próprio player conta como feito. Com **Avançar sozinho** ligado, o próximo item abre sozinho. Posts abrem numa página separada, com a mesma pílula e mini-barra. Feito, Pular e ◀ ali voltam pra conversa e já abrem o item escolhido (reel no player, post na página dele). O **‹** do Instagram volta pra conversa com o post destacado.
- Ao abrir uma conversa com fila, nada sai do lugar: clique em **▶ Retomar de onde parou**, no painel, pra carregar o histórico e ir pro primeiro item pendente. Em backlogs longos isso leva alguns segundos (`Esc` cancela). Por isso, depois de retomar, sair pra outra página ou abrir outra conversa da lista pede confirmação.
- O progresso fica salvo no seu navegador. Em Opções dá pra fazer backup.
- **Sincronizar entre aparelhos (grátis):** em Opções → Sincronizar entre aparelhos (ou, num aparelho novo, em **Trazer fila**, na tela de configurar), clique em **Criar token** (no GitHub, um token só com permissão de *gist*), cole e conecte, uma vez em cada aparelho. O progresso passa a ficar num Gist secreto seu e sincroniza sozinho: ao abrir a conversa, ao voltar pra aba e logo depois de cada marcação. Sobem só IDs de mensagem e horários, nada do conteúdo. Se os dois aparelhos mexerem no mesmo item, vale a mudança mais recente. Se os dois mudarem o início da fila de uma conversa, o script mostra os dois lados e pergunta qual manter.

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
