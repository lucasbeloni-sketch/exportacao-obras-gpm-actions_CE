# Pipeline Exportacao + Precificacao GPM (GitHub Actions)

Dois robôs unidos num único workflow encadeado, tudo em Node. Numa rodada, na ordem:

```
GPM ──[exportacao]──> CSV mm.aaaa.csv na pasta Exporta_Obras (Drive)
                          │
                          ▼
     ──[precificacao stage1]──> BD_Precificacao + BANCO.csv
                          │
                          ▼
     ──[precificacao stage2]──> planilha(s) por unidade (1 alvo hoje)
```

A ligação entre os robôs é a pasta `Exporta_Obras` do Drive
(`1sRQT_dhvbL5bl4yHvJazsD5GTeqFQoRD`): a exportação **escreve** o CSV do mês lá e
o stage1 do precificação **lê** dessa mesma pasta. Cada etapa só roda se a
anterior passar (é um único job com passos sequenciais).

## Etapas

- **exportacao** (`npm start` → `src/baixar.js`) — Playwright headless faz login no
  GPM CE, baixa o relatório **Exportacao Dados Obras** (uma busca, todos os
  contratos), extrai o CSV do `.zip` e sobe `mm.aaaa.csv` na pasta `Exporta_Obras`,
  sobrescrevendo o arquivo do mês.
- **precificacao stage1** (`npm run stage1` → `stage1-gpm/compilar-gpm.js`) — lê os
  CSVs de `Exporta_Obras`, consolida (mantém AD/B/AK/AL/AN, descarta `cod_pep_obra`
  vazio, agrupa e soma), cola em `BD_Precificacao!A3:E` e grava/atualiza `BANCO.csv`.
- **precificacao stage2** (`npm run stage2` → `stage2-unidades/compile.js`) — lê
  `BD_Precificacao`, compila por unidade (filtros da coluna A) e cola nas planilhas
  destino. Cada unidade é um item de `alvos` em `stage2-unidades/config.json`
  (`{ nome, destinoSpreadsheetId, filtros }`); hoje há **1 alvo** configurado
  (`JuazeiroDoNorte`). Pra adicionar unidades, é só incluir novos itens nesse array.

## Estrutura

```
config.json                    exportacao: obrasUrl, contratos, pasta-destino, timezone, seletores
shared-config.json             precificacao: id da BD, aba, startRow, timezone (comum aos 2 stages)
src/baixar.js                  exportacao: orquestrador (login -> baixar 1x -> retry + guard + enviar)
src/gpm.js                     exportacao: Playwright (login, navegacao, 2 datas, multi-contrato, export, extracao)
src/drive.js                   exportacao: upload/update na pasta do Drive (service account) + auto-dedup
src/util.js                    exportacao: funcoes puras (mes/ano, intervalo D-1, contagem de linhas)
stage1-gpm/compilar-gpm.js     precificacao stage1: CSVs do Drive -> BD_Precificacao + BANCO.csv
stage2-unidades/compile.js     precificacao stage2: BD_Precificacao -> planilhas por unidade
stage2-unidades/config.json    precificacao: abaDestino + alvos (unidade -> spreadsheet + filtros)
lib/google.js                  auth da service account + helpers (stampBR, toNumber, withRetry)
test/                          testes unitarios (node --test) dos dois robôs
tools/                         helpers de calibracao/ops da exportacao (inspect, check-drive)
.github/workflows/pipeline.yml testes + cron a cada 6h + botao manual + notificacao de falha
```

## Secrets (GitHub → Settings → Secrets and variables → Actions)

- `GOOGLE_CREDENTIALS` — JSON **inteiro** da key da service account. A mesma SA
  (`robo-api-python-google-drive@angelic-edition-484319-p0.iam.gserviceaccount.com`)
  precisa de:
  | Recurso | Acesso |
  |---|---|
  | Pasta `Exporta_Obras` (CSVs) | **Editor** (exportacao escreve, stage1 lê) |
  | Pasta do `BANCO.csv` (`17Jyopo6qV7RDbD9QKEQSjx0TrjI5J-7b`) | Editor |
  | Planilha `BD_Precificacao` | **Editor** (stage1 escreve, stage2 lê) |
  | Planilhas destino por unidade | Editor |
- `GPM_USER` — usuário do GPM CE.
- `GPM_PASS` — senha do GPM CE.

## Rodar local (teste / calibracao)

```powershell
cd C:\Users\sirte\Documents\GitHub\exportacao-obras-gpm-actions_CE
npm install
npx playwright install chromium
$env:GOOGLE_CREDENTIALS = Get-Content credentials.json -Raw
$env:GPM_USER = "..."; $env:GPM_PASS = "..."

npm run pipeline      # exportacao -> stage1 -> stage2 (na ordem)
# ou passo a passo:
npm start             # so exportacao
npm run stage1        # so precificacao stage1
npm run stage2        # so precificacao stage2

# Teste da exportacao sem mexer no Drive:
$env:DRY_RUN = "1"; $env:HEADED = "1"; npm start
# Calibrar seletores contra o site real:
$env:HEADED = "1"; npm run inspect
```

`credentials.json` está no `.gitignore` — nunca commitar.

## Guards

- **exportacao**: `minLinhasDados` impede sobrescrever o arquivo do mês com CSV
  só-cabeçalho (glitch do GPM); busca vazia é skip OK; a rodada é retentada 2x
  (GPM é flaky); `drive.js` faz auto-dedup.
- **stage1** aborta (falha o run, não toca na BD) se: pasta sem CSV; algum CSV
  falhar download/parse (`allowPartial=false`); nenhum registro válido; consolidado
  abaixo de `minRows`; ou queda suspeita (linhas novas < 50% das atuais, com a BD
  já ≥ `dropGuardFloor`). Queda legítima? Rode `FORCE=1 npm run stage1`.

## Retry

- **exportacao**: retenta a rodada 2x (`src/baixar.js`).
- **stage1/stage2**: chamadas a Drive/Sheets passam por `withRetry` (`lib/google.js`) —
  backoff exponencial + jitter em erro transiente (429/5xx, reset/timeout), 5 tentativas.

## Cron

`0 */6 * * *` = a cada 6h (UTC). Edite em `.github/workflows/pipeline.yml`. Cada
rodada baixa **2 arquivos** (decisão de 11/12/2026): o mês anterior fechado
(`01` ao último dia) e o mês vigente (`inicial = dia 1`, `final = ontem`), e já
reprocessa a precificação em seguida. Refazer o mês anterior fecha o último dia
do mês (que o D-1 nunca pegava) e pega o que muda depois da virada.
`config.json -> incluirMesAnterior: false` volta ao só-vigente. Teste: Run
workflow com `dry_run` (baixa, não envia, não roda a precificação).

## Limitacoes conhecidas

- **Captcha / 2FA no login** do GPM: o login automático não passa.
- **DOM muda**: se a UI do GPM mudar, recalibre os seletores da exportação
  (`HEADED=1 npm run inspect`, ajuste `config.json`/`src/gpm.js`).
- **Virada de mês**: no dia 1, o mês vigente usa `inicial == final == 01`; o mês
  anterior sai inteiro no mesmo run.
