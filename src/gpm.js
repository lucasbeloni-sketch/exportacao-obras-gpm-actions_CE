// Automacao do GPM CE via Playwright (headless).
// Replica os passos da Skill "baixar-exportacao-obras-gpm":
//   login -> Obras Eletricas > Relatorios > Exportacao Dados Obras
//   -> Data Servico inicial = dia 1 do mes / final = ontem (D-1)
//   -> Contrato (TODOS, multi-selecao, numa busca so) -> Pesquisar
//   -> botao verde "Detalhado" baixa o .zip -> devolve os bytes do CSV.
//
// O GPM e uma SPA tema Falcon: cada tela carrega DENTRO de um iframe
// (#frameTelasGPM). Login opera em `page`; o formulario opera no `frame`
// (contentFrame do iframe). Downloads disparam no nivel de `page`/contexto.
//
// Difere da irma Consulta Servicos: duas datas (inicial+final), contrato
// multi-selecao numa unica busca, export por clique no "Detalhado" (download
// normal, nao form-submit em popup), e UM unico arquivo mm.aaaa.csv (sem prefixo).
//
// Seletores de dentro da tela usam override de config.json -> selectors quando
// presente, senao heuristica por texto/papel. Em falha gravamos screenshot+HTML.

const fs = require("fs");
const path = require("path");
const AdmZip = require("adm-zip");
const crypto = require("crypto");
const { intervaloObras, fmtBR, contarLinhasDados } = require("./util");

const DEBUG_DIR = path.join(process.cwd(), "debug");
const FRAME_SEL = "#frameTelasGPM";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Acha um locator visivel por uma lista de candidatos (string CSS/seletor ou
// funcao (root)=>Locator). `root` pode ser Page ou Frame.
async function primeiroVisivel(root, candidatos, { timeout = 8000 } = {}) {
  const deadline = Date.now() + timeout;
  let ultimoErro;
  while (Date.now() < deadline) {
    for (const c of candidatos) {
      if (!c) continue;
      try {
        const loc = typeof c === "function" ? c(root) : root.locator(c);
        const first = loc.first();
        if (await first.isVisible().catch(() => false)) return first;
      } catch (e) {
        ultimoErro = e;
      }
    }
    await sleep(250);
  }
  throw new Error("Nenhum candidato visivel encontrado." + (ultimoErro ? ` Ultimo erro: ${ultimoErro.message}` : ""));
}

async function dump(page, tag) {
  try {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    await page.screenshot({ path: path.join(DEBUG_DIR, `${tag}.png`), fullPage: true }).catch(() => {});
    const html = await page.content().catch(() => "");
    fs.writeFileSync(path.join(DEBUG_DIR, `${tag}.html`), html);
    console.warn(`[debug] artefatos salvos: debug/${tag}.png e debug/${tag}.html`);
  } catch (_) {}
}

async function dumpFrame(frame, tag) {
  try {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    fs.writeFileSync(path.join(DEBUG_DIR, `${tag}.html`), await frame.content());
    console.warn(`[debug] HTML do iframe salvo: debug/${tag}.html`);
  } catch (_) {}
}

// Sessao ativa = campo de senha do login NAO esta mais visivel.
async function estaLogado(page) {
  const senhaVisivel = await page.locator("#idSenha, input[type=password]").first()
    .isVisible().catch(() => false);
  return !senhaVisivel;
}

// Mostra a credencial no log sem vazar: 1o caractere + tamanho. Serve pra
// diagnosticar secret vazio ou com espaco em volta — o GPM recusa os dois com a
// mesma mensagem de senha errada ("Usuario e/ou senha invalida!").
function mascararCred(v) {
  if (!v) return "(vazio)";
  return `${v[0]}${"*".repeat(Math.max(0, v.length - 1))} (len=${v.length})`;
}

async function login(page, cfg) {
  const { baseUrl, selectors: s } = cfg;
  const user = (process.env.GPM_USER || "").trim();
  const pass = (process.env.GPM_PASS || "").trim();

  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await sleep(1500);

  if (await estaLogado(page)) {
    console.log("[login] sessao ja ativa.");
    return;
  }
  if (!user || !pass) {
    // Sem creds: em modo visivel (HEADED), espera login manual (debug local).
    // Em headless/CI, falha — la o login tem que ser automatico.
    if (process.env.HEADED) {
      console.log("[login] sem GPM_USER/GPM_PASS — FACA O LOGIN MANUAL na janela (ate 120s)...");
      try {
        await page.waitForFunction(
          () => !document.querySelector("#idSenha, input[type=password]") ||
                !document.querySelector("#idSenha, input[type=password]").offsetParent,
          { timeout: 120000 }
        );
      } catch (_) {}
      if (await estaLogado(page)) {
        console.log("[login] login manual detectado.");
        return;
      }
    }
    await dump(page, "login-sem-credenciais");
    throw new Error("Tela de login detectada mas faltam GPM_USER/GPM_PASS no ambiente.");
  }
  console.log(`[login] usuario=${mascararCred(user)} em ${baseUrl}`);

  try {
    const campoUser = await primeiroVisivel(page, [
      s.loginUser, "#idLogin", 'input[name="login"]', 'input[type="text"]',
    ]);
    await campoUser.fill(user);

    const campoPass = await primeiroVisivel(page, [
      s.loginPass, "#idSenha", 'input[name="password"]', 'input[type="password"]',
    ]);
    await campoPass.fill(pass);

    const botao = await primeiroVisivel(page, [
      s.loginSubmit, "button:has-text('Entrar')",
      (p) => p.getByRole("button", { name: /entrar|acessar|login/i }),
    ]);
    await Promise.all([
      page.waitForLoadState("networkidle").catch(() => {}),
      botao.click(),
    ]);
    await sleep(2000);
  } catch (e) {
    await dump(page, "login-falha");
    throw new Error(`Falha ao preencher/enviar o login: ${e.message}`);
  }

  if (!(await estaLogado(page))) {
    await dump(page, "login-pos-submit");
    throw new Error("Login enviado mas a area interna nao apareceu (credenciais invalidas, captcha ou seletor errado?).");
  }
  console.log("[login] autenticado com sucesso.");
}

// Abre a Exportacao Dados Obras e devolve o "root" onde a tela vive: o Frame do
// iframe (#frameTelasGPM) se houver, ou a propria Page (a .php pode vir crua,
// sem o shell). Ambos suportam locator/evaluate/getByRole/waitForFunction.
async function abrirExportacao(page, cfg) {
  await page.goto(cfg.obrasUrl, { waitUntil: "domcontentloaded" });
  let root = page;
  const iframeEl = await page.waitForSelector(FRAME_SEL, { timeout: 8000 }).catch(() => null);
  if (iframeEl) {
    const frame = await iframeEl.contentFrame();
    if (frame) {
      await frame.waitForLoadState("domcontentloaded").catch(() => {});
      root = frame;
      console.log("[gpm] tela carregada DENTRO do iframe #frameTelasGPM.");
    }
  } else {
    console.log("[gpm] sem iframe — operando na propria pagina (.php crua).");
  }
  // Confirma que a tela certa carregou (botao Pesquisar / titulo / campo Data Servico).
  await primeiroVisivel(root, [
    cfg.selectors.pesquisar,
    (r) => r.getByRole("button", { name: /Pesquisar/i }),
    "text=/Exporta[cç][aã]o\\s+Dados\\s+Obras/i",
    "text=/Data\\s+Servi[cç]o/i",
  ], { timeout: 20000 });
  console.log("[gpm] Exportacao Dados Obras aberta.");
  return root;
}

// Page subjacente de um root (Frame tem .page(); Page e ela mesma).
function paginaDe(root) {
  return typeof root.page === "function" ? root.page() : root;
}

// Seta um campo de Data Servico (qual = "inicial" | "final") para a parte
// {ano,mes,dia}. Os campos sao inputs de texto MASCARADOS (classe "data", id
// data_inicial / data_final) — NAO flatpickr. Preenchemos a string dd/mm/aaaa;
// se a mascara nao aceitar o fill, setamos o value via JS e disparamos eventos.
async function setData(frame, cfg, qual, parte) {
  const ehFinal = qual === "final";
  const id = ehFinal ? "data_final" : "data_inicial";
  const sel = (ehFinal ? cfg.selectors.dataServicoFinal : cfg.selectors.dataServicoInicio) || `#${id}`;
  const valor = fmtBR(parte); // dd/mm/aaaa

  const campo = frame.locator(sel).first();
  try {
    await campo.waitFor({ state: "visible", timeout: 20000 });
  } catch (e) {
    await dump(paginaDe(frame), `data-${qual}-falha`);
    throw new Error(`Data Servico ${qual}: campo ${sel} nao apareceu (${e.message})`);
  }
  await campo.scrollIntoViewIfNeeded().catch(() => {});

  // 1) fill (a mascara normalmente aceita a string ja formatada).
  await campo.click().catch(() => {});
  await campo.fill("").catch(() => {});
  await campo.fill(valor).catch(() => {});
  let lido = await campo.inputValue().catch(() => "");

  // 2) fallback: seta value via JS e dispara eventos que a mascara escuta.
  if (lido !== valor) {
    lido = await campo.evaluate((el, v) => {
      el.value = v;
      for (const t of ["input", "keyup", "change", "blur"]) {
        el.dispatchEvent(new Event(t, { bubbles: true }));
      }
      return el.value;
    }, valor).catch(() => lido);
  }
  await sleep(250);
  lido = await campo.inputValue().catch(() => lido);

  if (lido !== valor) {
    await dump(paginaDe(frame), `data-${qual}-falha`);
    throw new Error(`Data Servico ${qual}: esperava "${valor}" mas o campo #${id} ficou "${lido}".`);
  }
  console.log(`[gpm] Data Servico ${qual} = ${valor} (campo #${id}).`);
}

// Le os contratos selecionados do <select> nativo (#contrato), que e o que o
// submit usa. Em multi-selecao retorna a lista de {value,text}.
async function lerContratosSelecionados(frame) {
  return frame.evaluate(() => {
    const s = document.querySelector("#contrato");
    if (!s) return [];
    return [...s.selectedOptions].map((o) => ({ value: o.value, text: o.text.trim() }));
  });
}

// Seleciona TODOS os contratos da config no <select multiple> nativo (#contrato).
// O select nativo fica ESCONDIDO atras de um widget visual (tipo Chosen), entao
// selectOption do Playwright nao funciona (element not visible). Mas o SUBMIT usa
// o select nativo — entao marcamos as opcoes direto via JS (por substring) e
// disparamos change pra o widget e a logica dependente (ex.: carregar obras[]).
async function selecionarContratos(frame, cfg) {
  const sel = cfg.selectors.contratoDropdown || "#contrato";
  await frame.locator(sel).first().waitFor({ state: "attached", timeout: 20000 });
  const labels = cfg.contratos.map((c) => c.dropdown);

  await frame.evaluate(({ sel, labels }) => {
    const el = document.querySelector(sel);
    if (!el) return;
    for (const opt of el.options) {
      if (labels.some((l) => opt.text.includes(l) || opt.value === l)) opt.selected = true;
    }
    for (const t of ["input", "change"]) el.dispatchEvent(new Event(t, { bubbles: true }));
  }, { sel, labels });
  await sleep(500);

  const selecionados = await lerContratosSelecionados(frame);
  const faltando = labels.filter((l) => !selecionados.some((o) => o.text.includes(l) || o.value === l));
  if (faltando.length) {
    await dump(paginaDe(frame), "contratos-incompletos");
    throw new Error(`Contratos nao selecionados: ${faltando.join(", ")}. Selecionados: ${JSON.stringify(selecionados)}`);
  }
  console.log(`[gpm] ${selecionados.length} contrato(s) selecionado(s): ${selecionados.map((o) => o.text).join("; ")}`);
}

async function pesquisar(frame, cfg) {
  const { selectors: s } = cfg;
  const botao = await primeiroVisivel(frame, [
    s.pesquisar, (f) => f.getByRole("button", { name: /Pesquisar/i }),
  ]);
  await botao.click();
  await primeiroVisivel(frame, [
    "text=/Mostrando de .* registros/i", "text=/registros/i",
  ], { timeout: 30000 }).catch(() => {});
  await sleep(1500);
  console.log("[gpm] Pesquisa concluida.");
}

// Detecta busca sem resultados. O GPM injeta, so quando zero registros, um
// script inline `geraAlert('warning', 'Nenhum registro encontrado!')` no HTML
// do resultado. Sem resultados nao ha tabela nem botao "Detalhado" — exportar
// seria impossivel. Dia sem obras (ex.: 1o do mes) e condicao normal, nao erro.
async function buscaVazia(frame) {
  const html = await frame.content().catch(() => "");
  return /Nenhum registro encontrado/i.test(html);
}

// Dispara o export clicando no botao verde "Detalhado" e captura o download.
// O Skill descreve um download normal pra pasta Downloads; aqui armamos o
// listener de download (na page e em eventual popup) ANTES do clique e damos
// race. Se algum dia virar form-submit p/ endpoint, basta setar exportAction/
// exportFormId no config (caminho alternativo abaixo). Salva em ./debug.
async function exportarDetalhado(page, frame, cfg) {
  const ctx = page.context();

  // Preparamos o disparo (lookup do botao ou submit de form) ANTES de armar os
  // listeners de download. Se o botao nao existir (ex.: busca sem resultados),
  // o erro sobe limpo sem deixar um page.waitForEvent("download") orfao
  // rejeitando 32s depois — isso virava unhandledRejection e derrubava o
  // processo inteiro (exit 1) no meio da tentativa de retry.
  let dispararExport;
  if (cfg.exportAction && cfg.exportFormId) {
    // Caminho alternativo: submit de form (se calibrado no config).
    dispararExport = async () => {
      const sub = await frame.evaluate(({ action, formId }) => {
        const form = document.getElementById(formId) || document.forms[formId];
        if (!form) return { ok: false, reason: `form "${formId}" nao encontrado` };
        form.action = action;
        form.target = "_self";
        form.submit();
        return { ok: true };
      }, { action: cfg.exportAction, formId: cfg.exportFormId });
      if (!sub.ok) {
        await dumpFrame(frame, "export-sem-form");
        throw new Error(`Export (form-submit): ${sub.reason}`);
      }
    };
  } else {
    // Caminho padrao: clica no botao "Detalhado".
    const texto = cfg.exportButtonText || "Detalhado";
    let botao;
    try {
      botao = await primeiroVisivel(frame, [
        cfg.selectors.exportarDetalhado,
        (f) => f.getByRole("button", { name: new RegExp(`^\\s*${texto}\\s*$`, "i") }),
        (f) => f.getByRole("link", { name: new RegExp(texto, "i") }),
        `button:has-text('${texto}')`,
        `a:has-text('${texto}')`,
        `input[type=button][value*='${texto}' i]`,
      ], { timeout: 15000 });
    } catch (e) {
      await dumpFrame(frame, "export-sem-botao");
      throw new Error(`Botao "${texto}" nao encontrado na tela de resultados: ${e.message}`);
    }
    dispararExport = async () => {
      await botao.scrollIntoViewIfNeeded().catch(() => {});
      await botao.click({ force: true }).catch(() => {});
    };
  }

  // Arma os listeners ANTES de disparar (o clique pode abrir um popup).
  let onPage;
  const viaPopup = new Promise((resolve) => {
    onPage = (p) => p.waitForEvent("download", { timeout: 30000 }).then(resolve).catch(() => {});
    ctx.on("page", onPage);
  });
  const viaPage = page.waitForEvent("download", { timeout: 32000 });

  let download;
  try {
    await dispararExport();
    download = await Promise.race([viaPage, viaPopup]);
  } catch (e) {
    await dumpFrame(frame, "export-sem-download");
    await dump(page, "export-sem-download-shell");
    throw new Error(`Acionei o export mas nenhum download veio em 30s. ${e.message}`);
  } finally {
    ctx.off("page", onPage);
    viaPage.catch(() => {}); // se o race resolveu pelo popup, evita rejeicao orfa
  }
  if (!download) throw new Error("Export sem objeto de download (popup pode ter fechado).");

  const sug = download.suggestedFilename();
  // Fora de debug/: debug/ sobe como artefato do run e o repo e publico.
  const dlDir = path.join(process.cwd(), "downloads");
  fs.mkdirSync(dlDir, { recursive: true });
  const destino = path.join(dlDir, `ultimo-download-${sug || "arquivo"}`);
  await download.saveAs(destino);
  console.log(`[gpm] download recebido: "${sug}" -> ${destino}`);
  return destino;
}

// Extrai os bytes do CSV do arquivo baixado, detectando o tipo:
//  - ZIP ("PK"): pega o .csv de dentro; se for xlsx, erro claro.
//  - texto: usa como CSV direto.
function extrairCsv(arqPath) {
  const raw = fs.readFileSync(arqPath);
  const ehZip = raw.length >= 2 && raw[0] === 0x50 && raw[1] === 0x4b; // "PK"

  let buffer;
  if (ehZip) {
    const zip = new AdmZip(raw);
    const nomes = zip.getEntries().map((e) => e.entryName);
    const entry = zip.getEntries().find((e) => e.entryName.toLowerCase().endsWith(".csv"));
    if (!entry) {
      const ehXlsx = nomes.some((n) => /^xl\//i.test(n));
      throw new Error(ehXlsx
        ? `O download foi um XLSX (Excel), nao o .zip com CSV. Clicamos no controle errado. Conteudo: ${nomes.join(", ")}`
        : `Zip sem .csv. Conteudo: ${nomes.join(", ")}`);
    }
    buffer = entry.getData();
  } else {
    const inicio = raw.slice(0, 64).toString("utf8").toLowerCase();
    if (inicio.includes("<!doctype") || inicio.includes("<html")) {
      throw new Error("O download veio como HTML (provavel pagina de erro/sessao), nao CSV/zip.");
    }
    buffer = raw;
  }

  const md5 = crypto.createHash("md5").update(buffer).digest("hex");
  return { buffer, md5, bytes: buffer.length, linhas: contarLinhasDados(buffer), origem: ehZip ? "zip" : "csv-direto" };
}

// Rotina completa: abre a tela, seta as duas datas, seleciona TODOS os
// contratos, pesquisa, exporta o "Detalhado" e extrai. UM unico arquivo.
// periodo = { inicial, final, mesAno } (util.periodosObras).
async function baixarObras(page, cfg, periodo) {
  const { inicial, final, mesAno } = periodo;
  console.log(`\n=== Exportacao Dados Obras | Data Servico ${fmtBR(inicial)} a ${fmtBR(final)} | ${cfg.contratos.length} contrato(s) ===`);
  const frame = await abrirExportacao(page, cfg);
  await setData(frame, cfg, "inicial", inicial);
  await setData(frame, cfg, "final", final);
  await selecionarContratos(frame, cfg);
  await pesquisar(frame, cfg);

  if (await buscaVazia(frame)) {
    console.log("[gpm] Nenhum registro encontrado para o periodo — nada a exportar.");
    return { vazio: true };
  }

  let zipPath;
  try {
    zipPath = await exportarDetalhado(page, frame, cfg);
  } catch (e) {
    await dump(page, "export-falha");
    throw new Error(`Falha ao exportar (Detalhado): ${e.message}`);
  }

  const { buffer, md5, bytes, linhas } = extrairCsv(zipPath);
  const nomeFinal = `${mesAno}.csv`; // ex.: 06.2026.csv (sem prefixo)
  console.log(`[gpm] ${nomeFinal} extraido: ${bytes} bytes, ${linhas} linhas de dados, md5=${md5}`);
  return { buffer, md5, bytes, linhas, nomeFinal };
}

module.exports = { login, baixarObras, extrairCsv, dump };
