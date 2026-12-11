// Orquestrador: por periodo (mes anterior fechado + mes vigente ate ontem):
// login -> baixar Exportacao Dados Obras (1 busca, todos os contratos) ->
// extrair -> enviar o arquivo mm.aaaa.csv do mes ao Drive.
// Roda igual local e no GitHub Actions. Headless por padrao; HEADED=1 abre o
// browser visivel (debug local). DRY_RUN=1 baixa mas nao envia ao Drive.

const { chromium } = require("playwright");
const cfg = require("../config.json");
const { login, baixarObras, dump } = require("./gpm");
const { uploadCsv } = require("./drive");
const { periodosObras, fmtBR } = require("./util");

// Retenta fn ate `tentativas` vezes (GPM e flaky). Loga cada tentativa.
async function comRetry(fn, label, tentativas = 2) {
  let err;
  for (let i = 1; i <= tentativas; i++) {
    try {
      return await fn();
    } catch (e) {
      err = e;
      if (i < tentativas) console.warn(`[run] ${label}: tentativa ${i}/${tentativas} falhou (${e.message}); tentando de novo...`);
    }
  }
  throw err;
}

(async () => {
  const headless = !process.env.HEADED;
  const dryRun = !!process.env.DRY_RUN;
  const periodos = periodosObras(cfg.timezone, cfg.incluirMesAnterior !== false);
  console.log(`[run] periodos=${periodos.map((p) => `${p.mesAno} (${fmtBR(p.inicial)}-${fmtBR(p.final)})`).join(", ")} | headless=${headless} | dryRun=${dryRun} | contratos=${cfg.contratos.length}`);

  const browser = await chromium.launch({ headless });
  const resultados = [];
  let falhou = false;
  const minLinhas = cfg.minLinhasDados ?? 1;
  try {
    for (const periodo of periodos) {
      // Sessao NOVA (contexto + login) por periodo: no robo irmao (Consulta
      // Servicos) a 2a pesquisa na mesma sessao voltava com a tela quebrada.
      const context = await browser.newContext({ acceptDownloads: true });
      const page = await context.newPage();
      page.setDefaultTimeout(20000);
      try {
        await login(page, cfg);
        const r0 = await comRetry(() => baixarObras(page, cfg, periodo), `exportacao obras ${periodo.mesAno}`);

        // Busca sem resultados (ex.: 1o do mes sem obras lancadas) e condicao
        // normal, nao falha. Nada a enviar; arquivo do mes preservado.
        if (r0.vazio) {
          console.log(`[run] ${periodo.mesAno}: nada a exportar (busca vazia). Arquivo do mes preservado.`);
          resultados.push({ nomeFinal: `${periodo.mesAno}.csv`, acao: "vazio-skip", bytes: 0, linhas: 0, md5: "-" });
          continue;
        }
        const { buffer, md5, bytes, linhas, nomeFinal } = r0;

        // Guard anti-clobber: nao sobrescrever o arquivo do mes com um CSV vazio
        // (so cabecalho) — provavel glitch/filtro errado do GPM.
        if (linhas < minLinhas) {
          throw new Error(`CSV com ${linhas} linha(s) de dados (< minimo ${minLinhas}). NAO sobrescrevo o arquivo do mes (provavel glitch do GPM).`);
        }

        if (dryRun) {
          console.log(`[run] DRY_RUN: ${nomeFinal} (${bytes} bytes, ${linhas} linhas) NAO enviado ao Drive.`);
          resultados.push({ nomeFinal, md5, bytes, linhas, acao: "dry-run" });
        } else {
          const r = await uploadCsv(buffer, nomeFinal, cfg);
          resultados.push({ nomeFinal, md5, bytes, linhas, acao: r.acao });
        }
      } catch (e) {
        falhou = true;
        console.error(`[run] ERRO em ${periodo.mesAno}: ${e.message}`);
        await dump(page, `erro-${periodo.mesAno}`);
      } finally {
        await context.close().catch(() => {});
      }
    }
  } finally {
    await browser.close();
  }

  console.log("\n=== Resumo ===");
  for (const r of resultados) console.log(`  ${r.nomeFinal}: ${r.acao} (${r.bytes} bytes, ${r.linhas} linhas, md5=${r.md5})`);
  if (falhou || resultados.length < periodos.length) {
    console.error("[run] terminou COM falhas.");
    process.exit(1);
  }
  console.log("[run] terminou OK.");
})();
