# Exportacao Dados Obras GPM — download automatico (GitHub Actions)

Versao headless e autonoma da Skill `baixar-exportacao-obras-gpm`. Baixa o
relatorio **Exportacao Dados Obras** do GPM CE (`https://sirtecce.gpm.srv.br/`,
Obras Eletricas > Relatorios > Exportacao Dados Obras) e envia o CSV — renomeado
`mm.aaaa.csv` — para a pasta `Exporta_Obras` no Google Drive, sobrescrevendo o
arquivo do mes. Irmao do repo `consulta-servico-gpm-actions` (mesma stack).

## O que mudou em relacao a Skill

| Skill (Claude Desktop) | Aqui (Actions) |
|---|---|
| Login **manual** no Chrome | Login automatico via `GPM_USER`/`GPM_PASS` (secrets) |
| **Claude in Chrome** clicando na UI | **Playwright headless** replicando os cliques |
| Grava no **Drive Desktop** (G:) via ferramenta Write | Sobe pela **Drive API** (service account) na mesma pasta |
| BOM + Write verbatim + md5 | Sobe os **bytes crus** extraidos do `.zip` (BOM intacto) |
| Pergunta na virada de mes | Regra fixa: no dia 1, `inicial == final == 01` |

Pasta-destino: `1sRQT_dhvbL5bl4yHvJazsD5GTeqFQoRD` (Exporta_Obras).

## Diferencas vs o repo irmao (Consulta Servicos)

- **Duas datas**: `inicial = dia 1 do mes`, `final = ontem (D-1)`. (Consulta so seta inicial.)
- **Contrato multi-selecao**: todos numa unica busca -> **um** arquivo com todos dentro.
- **Export**: clique no botao verde **"Detalhado"** (download normal), nao form-submit em popup.
- **Nome**: `mm.aaaa.csv` (sem prefixo, um por mes). (Consulta: `PREFIXO - mm.aaaa.csv` por contrato.)

## Estrutura

```
config.json              obrasUrl, contratos, pasta-destino, timezone, minLinhasDados, seletores
src/baixar.js            orquestrador (login -> baixar 1x -> retry + guard + enviar)
src/gpm.js               Playwright: login, navegacao, 2 datas, multi-contrato, export "Detalhado", extracao
src/drive.js             upload/update na pasta do Drive (service account) + auto-dedup
src/util.js              funcoes puras (mes/ano, intervalo de datas D-1, contagem de linhas) — testadas
lib/google.js            auth da service account + withRetry
test/                    testes unitarios (node --test) das funcoes puras + extrairCsv
tools/                   helpers (inspect, check-drive) — calibracao/ops
.github/workflows/baixar.yml   testes + cron diario + botao manual + notificacao de falha
```

Guards: `minLinhasDados` impede sobrescrever o arquivo do mes com CSV so-cabecalho
(glitch do GPM). `drive.js` faz auto-dedup (manda copias extras do mesmo nome pra
lixeira). `baixar.js` retenta a rodada 2x (GPM e flaky).

## Secrets (GitHub -> Settings -> Secrets and variables -> Actions)

- `GOOGLE_CREDENTIALS` — JSON **inteiro** da key da service account. A SA precisa
  de acesso **Editor** na pasta `Exporta_Obras` do Shared Drive
  (`robo-api-python-google-drive@angelic-edition-484319-p0.iam.gserviceaccount.com`).
- `GPM_USER` — usuario do GPM CE.
- `GPM_PASS` — senha do GPM CE.

## Rodar local (teste / calibracao)

```powershell
cd C:\Users\sirte\Documents\GitHub\exportacao-obras-gpm-actions
npm install
npx playwright install chromium
$env:GOOGLE_CREDENTIALS = Get-Content credentials.json -Raw
$env:GPM_USER = "..."; $env:GPM_PASS = "..."

# 1) Calibrar seletores contra o site real (abre o browser; logue na janela e
#    clique Pesquisar pra ver o botao "Detalhado"):
$env:HEADED = "1"; npm run inspect    # gera ./debug/*.html e *.png

# 2) Teste sem mexer no Drive (baixa e extrai, NAO envia):
$env:DRY_RUN = "1"; $env:HEADED = "1"; npm start

# 3) Rodada real:
Remove-Item Env:DRY_RUN, Env:HEADED -ErrorAction SilentlyContinue; npm start
```

`credentials.json` esta no `.gitignore` — nunca commitar.

## ⚠️ Calibracao dos seletores (faca antes do primeiro run de verdade)

Os seletores de dentro da tela em `src/gpm.js`/`config.json` sao a melhor
aproximacao a partir da Skill + repo irmao — **a tela Exportacao Dados Obras nao
foi validada contra o DOM real**. Itens a confirmar:

1. **`obrasUrl`** em `config.json` — a URL direta da tela (ou se precisa navegar
   pelo menu). Rode `HEADED=1 npm run inspect` e veja se o iframe carrega a tela certa.
2. **Botao "Detalhado"** (`selectors.exportarDetalhado`) — o inspect lista os
   botoes de export (`exportLike`); confirme o seletor do verde "Detalhado".
3. **Datas inicial/final** — o codigo acha os flatpickr por classe/placeholder;
   se errar, preencha `selectors.dataServicoInicio`/`dataServicoFinal`.
4. Rode `DRY_RUN=1 HEADED=1 npm start` e ajuste ate baixar o `.zip` certo (md5/linhas no log).

Em falha, o codigo grava screenshot + HTML em `./debug` (o workflow sobe esses
artefatos). Use-os pra calibrar.

## Contratos

Edite `config.json -> contratos`. Cada item: `{ "dropdown": "<texto exato no GPM>" }`
(opcional `"search"` p/ forcar o token de filtro do Choices.js). Todos vao numa
busca so -> um unico `mm.aaaa.csv`.

## Cron

`0 9 * * *` = diario 09:00 UTC (06:00 BRT). Ajuste em `.github/workflows/baixar.yml`.
Rotina diaria: `inicial = dia 1 do mes`, `final = ontem`; o `mm.aaaa.csv` vai sendo
sobrescrito ate virar o mes.

## Limitacoes conhecidas

- **Captcha / 2FA no login**: se o GPM exigir, o login automatico nao passa.
- **DOM muda**: se a UI do GPM mudar, recalibre os seletores (passo acima).
- **Virada de mes**: no dia 1, usa `inicial == final == 01` (intervalo de 1 dia).
