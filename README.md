# PERFIL Online — Plataforma de Decks & Salas em Tempo Real

Plataforma web em tempo real inspirada no clássico jogo **PERFIL**, para armazenar, criar, gerar decks personalizados e jogar com amigos online ou presencialmente.

## O que já vem pronto

- **Deck Completo Pré-Gerado (370 cartas inovadoras • 7.400 dicas reais em português):**
  - **Perfil Inovador — Edição Completa (370 Cartas):** 95 *Pessoas*, 95 *Lugares*, 90 *Coisas* e 90 *Anos* — cada carta com 20 dicas factuais e criativas em primeira pessoa.
- **Visual limpo 60% / 30% / 10% + Carta Física Real:**
  - Paleta editorial natural (60% papel algodão, 30% verde-carvão de mesa/pedra quente, 10% terracota) e carta impressa com monte empilhado, moldura interna, 20 linhas numeradas direto na carta e verso clicável em 3D.
- **Salas Online em Tempo Real (SSE + REST):**
  - Crie uma sala com código de 5 letras e link de convite (`/?sala=CODIGO`).
  - **Anti-spoiler real no servidor:** somente o **Mediador** recebe a resposta secreta; os jogadores veem apenas a categoria e as dicas reveladas.
  - Tabuleiro interativo de **1 a 20**, sorteio de dica aleatória, palpites ao vivo com detecção automática de acerto (ignorando acentos/maiúsculas) e validação manual pelo mediador.
  - Pontuação clássica do PERFIL: **Acertador ganha `20 - dicas abertas`**, **Mediador ganha `dicas abertas`**.
- **Mesa Rápida (1 Tela / Presencial / Call):**
  - Puxe cartas imediatamente, filtre por categoria (`Pessoa`, `Lugar`, `Coisa`, `Ano`), oculte/mostre a resposta com um clique e controle o placar local.
- **Biblioteca, Editor & Gerador de Decks:**
  - Crie ou edite decks e cartas manualmente (com opção de colar 20 dicas de uma vez).
  - Gere novos decks temáticos automaticamente via **Gemini API** (opcional) ou copie o **Prompt Pronto** e cole o JSON gerado direto no importador.
  - Exporte e importe arquivos `.json` para compartilhar decks.

## Como rodar localmente

### No Windows (sem precisar instalar nada!)
```powershell
powershell -ExecutionPolicy Bypass -File .\start.ps1
```
Acesse: **http://localhost:3456**

### Com Node.js (local ou servidor/nuvem)
```bash
node server.js
```
(Opcionalmente defina a porta com a variável de ambiente `PORT`.)

## Estrutura do projeto

- `data/decks.json` — Banco persistente de decks armazenados.
- `public/index.html`, `public/styles.css`, `public/app.js` — Interface web completa.
- `server.js` — Servidor Node.js zero-dependências (REST + SSE em tempo real).
- `start.ps1` — Launcher Windows (usa Node.js se instalado, ou servidor nativo .NET automaticamente).
