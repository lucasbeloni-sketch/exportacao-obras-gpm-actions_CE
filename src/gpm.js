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

async function login(page, cfg) {
  const { baseUrl, selectors: s } = cfg;
  const user = process.env.GPM_USER;
  const pass = process.env.GPM_PASS;

  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await sleep(1500);

  if (await estaLogado(page)) {
    console.log("[login] sessao ja ativa.");
    return;
  }
  if (!user || !pass) {
    await dump(page, "login-sem-credenciais");
    throw new Error("Tela de login detectada mas faltam GPM_USER/GPM_PASS no ambiente.");
  }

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

// Abre a Exportacao Dados Obras e devolve o Frame do iframe onde a tela vive.
async function abrirExportacao(page, cfg) {
  await page.goto(cfg.obrasUrl, { waitUntil: "domcontentloaded" });
  const iframeEl = await page.waitForSelector(FRAME_SEL, { timeout: 20000 });
  const frame = await iframeEl.contentFrame();
  if (!frame) throw new Error("iframe #frameTelasGPM nao tem contentFrame.");
  await frame.waitForLoadState("domcontentloaded").catch(() => {});
  // Confirma que a tela certa carregou (botao Pesquisar / titulo / campo Data Servico).
  await primeiroVisivel(frame, [
    cfg.selectors.pesquisar,
    (f) => f.getByRole("button", { name: /Pesquisar/i }),
    "text=/Exporta[cç][aã]o\\s+Dados\\s+Obras/i",
    "text=/Data\\s+Servi[cç]o/i",
  ], { timeout: 20000 });
  console.log("[gpm] Exportacao Dados Obras aberta (dentro do iframe).");
  return frame;
}

// Garante que o calendario flatpickr aberto mostra ano/mes alvo (mes 1-12).
async function ajustarMesAnoCalendario(cal, ano, mes) {
  for (let i = 0; i < 24; i++) {
    const atual = await cal.evaluate((el) => {
      const sel = el.querySelector(".flatpickr-monthDropdown-months");
      const yr = el.querySelector(".numInput.cur-year");
      return { m: sel ? sel.selectedIndex + 1 : null, y: yr ? Number(yr.value) : null };
    }).catch(() => ({ m: null, y: null }));
    if (atual.m == null || atual.y == null) return;
    const diff = (ano - atual.y) * 12 + (mes - atual.m);
    if (diff === 0) return;
    const btn = diff > 0 ? ".flatpickr-next-month" : ".flatpickr-prev-month";
    await cal.locator(btn).click();
    await sleep(150);
  }
}

// Seta um campo de Data Servico (qual = "inicial" | "final") para a parte
// {ano,mes,dia}. Caminho preferido: API do flatpickr no input correto; fallback:
// abre o calendario e clica no dia. Diferencia inicial/final por classe
// (data_inicial/data_final) e placeholder (inicio / ate|fim|final).
async function setData(frame, cfg, qual, parte) {
  const { ano, mes, dia } = parte;
  const ehFinal = qual === "final";
  const overrideSel = ehFinal ? cfg.selectors.dataServicoFinal : cfg.selectors.dataServicoInicio;

  // Espera flatpickr inicializar (no CI a JS pode demorar mais que a tela aparecer).
  await frame.waitForFunction(() =>
    [...document.querySelectorAll("input")].some((i) => i._flatpickr),
    { timeout: 25000 }
  ).catch(() => {});

  // 1) API do flatpickr. Acha o input do campo certo e seta a data.
  const r = await frame.evaluate(({ ano, mes, dia, ehFinal }) => {
    const inputs = [...document.querySelectorAll("input")];
    const comFp = inputs.filter((i) => i._flatpickr);
    const cls = (i) => (i.className || "").toLowerCase();
    const ph = (i) => (i.placeholder || "").toLowerCase();
    const ehInicio = (i) => /data_inicial/.test(cls(i)) || /in[ií]cio|inicial/.test(ph(i));
    const ehFinalFn = (i) => /data_final/.test(cls(i)) || /\bat[eé]\b|final|fim/.test(ph(i));
    let el;
    if (ehFinal) {
      el = comFp.find(ehFinalFn) || (comFp.length > 1 ? comFp[1] : null);
    } else {
      el = comFp.find(ehInicio) || comFp[0];
    }
    if (!el) {
      return {
        ok: false, total: inputs.length, comFp: comFp.length,
        amostra: comFp.map((i) => ({ cls: cls(i).slice(0, 50), ph: ph(i), type: i.type })),
      };
    }
    el._flatpickr.setDate(new Date(ano, mes - 1, dia), true);
    return { ok: true, valor: el.value, cls: cls(el).slice(0, 50), instancias: comFp.length };
  }, { ano, mes, dia, ehFinal });

  if (r.ok) {
    await sleep(350);
    console.log(`[gpm] Data Servico ${qual} = ${fmtBR(parte)} via API (valor: ${r.valor}; ${r.instancias} flatpickrs).`);
    return;
  }

  // 2) Fallback: calendario (UI).
  console.warn(`[gpm] flatpickr API indisponivel p/ ${qual} (inputs=${r.total}, comFp=${r.comFp}). Diag: ${JSON.stringify(r.amostra)}. Tentando calendario...`);
  const phRe = ehFinal ? /at[eé]|final|fim/i : /in[ií]cio|inicial/i;
  const campo = await primeiroVisivel(frame, [
    overrideSel,
    ehFinal ? "input.flatpickr-input[placeholder*='té' i]" : "input.flatpickr-input[placeholder*='ício' i]",
    (f) => f.getByPlaceholder(phRe),
    `input.red-border-data_${ehFinal ? "final" : "inicial"}`,
  ]);
  await campo.scrollIntoViewIfNeeded().catch(() => {});
  await campo.click();
  const cal = frame.locator(".flatpickr-calendar.open").first();
  try {
    await cal.waitFor({ state: "visible", timeout: 8000 });
  } catch (e) {
    await dump(frame.page(), `data-${qual}-falha`);
    throw new Error(`Data Servico ${qual}: nem API nem calendario disponiveis (${e.message})`);
  }
  await ajustarMesAnoCalendario(cal, ano, mes);
  const diaLoc = cal
    .locator('.flatpickr-day:not(.prevMonthDay):not(.nextMonthDay):not(.flatpickr-disabled)', { hasText: new RegExp(`^${dia}$`) })
    .first();
  await diaLoc.click();
  await frame.locator("body").click({ position: { x: 4, y: 4 } }).catch(() => {});
  await sleep(350);
  const valor = await campo.inputValue().catch(() => "");
  console.log(`[gpm] Data Servico ${qual} = ${fmtBR(parte)} via calendario (valor: ${valor}).`);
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

// Seleciona UM contrato no widget Choices.js (#contrato), multi-selecao.
// Abre, filtra por token curto (a busca fuzzy descarta a string completa),
// Enter, e confirma pelo <select> nativo. Mesmo padrao da irma, mas aqui o
// widget acumula chips (multi) — chamamos uma vez por contrato.
async function selecionarUmContrato(frame, contrato) {
  const wrap = frame.locator('div.choices:has(#contrato)').first();
  const inner = wrap.locator(".choices__inner").first();
  const busca = wrap.locator("input.choices__input--cloned").first();
  const token = contrato.search
    || (contrato.dropdown.match(/\d{5,}/) || [])[0]
    || contrato.dropdown.slice(0, 6);
  const alvo = contrato.dropdown.slice(0, 10);

  await inner.waitFor({ state: "visible", timeout: 20000 }).catch(() => {});
  await wrap.scrollIntoViewIfNeeded().catch(() => {});

  for (let i = 0; i < 3; i++) {
    const aberto = await wrap.evaluate((el) => el.classList.contains("is-open")).catch(() => false);
    if (aberto) break;
    await inner.click({ force: true }).catch(() => {});
    await sleep(400);
  }

  if (await busca.isVisible().catch(() => false)) {
    await busca.fill(token);
    await sleep(900);
    await busca.press("Enter").catch(() => {});
    await sleep(400);
  }

  let selecionados = await lerContratosSelecionados(frame);
  let achou = selecionados.some((o) => o.text.includes(alvo));

  // Fallback: clica direto na opcao do dropdown.
  if (!achou) {
    const opcao = frame
      .locator("#contrato")
      .locator("xpath=ancestor::div[contains(@class,'choices')][1]")
      .locator('.choices__list[role="listbox"] .choices__item--choice', { hasText: contrato.dropdown })
      .first();
    await opcao.click({ timeout: 8000 }).catch(() => {});
    await sleep(400);
    selecionados = await lerContratosSelecionados(frame);
    achou = selecionados.some((o) => o.text.includes(alvo));
  }

  if (!achou) {
    await dump(frame.page(), `contrato-falha-${(contrato.dropdown || "x").replace(/\W+/g, "_")}`);
    throw new Error(`Contrato "${contrato.dropdown}" nao selecionado. Selecionados: ${JSON.stringify(selecionados)}`);
  }
  console.log(`[gpm] contrato selecionado: ${contrato.dropdown} (total na tela: ${selecionados.length}).`);
}

// Seleciona TODOS os contratos da config numa unica rodada.
async function selecionarContratos(frame, cfg) {
  for (const contrato of cfg.contratos) {
    await selecionarUmContrato(frame, contrato);
  }
  const selecionados = await lerContratosSelecionados(frame);
  if (selecionados.length < cfg.contratos.length) {
    await dump(frame.page(), "contratos-incompletos");
    throw new Error(`Selecionei ${selecionados.length} de ${cfg.contratos.length} contratos esperados.`);
  }
  console.log(`[gpm] ${selecionados.length} contrato(s) selecionado(s) no total.`);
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

// Dispara o export clicando no botao verde "Detalhado" e captura o download.
// O Skill descreve um download normal pra pasta Downloads; aqui armamos o
// listener de download (na page e em eventual popup) ANTES do clique e damos
// race. Se algum dia virar form-submit p/ endpoint, basta setar exportAction/
// exportFormId no config (caminho alternativo abaixo). Salva em ./debug.
async function exportarDetalhado(page, frame, cfg) {
  const ctx = page.context();
  let onPage;
  const viaPopup = new Promise((resolve) => {
    onPage = (p) => p.waitForEvent("download", { timeout: 30000 }).then(resolve).catch(() => {});
    ctx.on("page", onPage);
  });
  const viaPage = page.waitForEvent("download", { timeout: 32000 });

  // Caminho alternativo: submit de form (se calibrado no config).
  if (cfg.exportAction && cfg.exportFormId) {
    const sub = await frame.evaluate(({ action, formId }) => {
      const form = document.getElementById(formId) || document.forms[formId];
      if (!form) return { ok: false, reason: `form "${formId}" nao encontrado` };
      form.action = action;
      form.target = "_self";
      form.submit();
      return { ok: true };
    }, { action: cfg.exportAction, formId: cfg.exportFormId });
    if (!sub.ok) {
      ctx.off("page", onPage);
      await dumpFrame(frame, "export-sem-form");
      throw new Error(`Export (form-submit): ${sub.reason}`);
    }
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
      ctx.off("page", onPage);
      await dumpFrame(frame, "export-sem-botao");
      throw new Error(`Botao "${texto}" nao encontrado na tela de resultados: ${e.message}`);
    }
    await botao.scrollIntoViewIfNeeded().catch(() => {});
    await botao.click({ force: true }).catch(() => {});
  }

  let download;
  try {
    download = await Promise.race([viaPage, viaPopup]);
  } catch (e) {
    await dumpFrame(frame, "export-sem-download");
    await dump(page, "export-sem-download-shell");
    throw new Error(`Acionei o export mas nenhum download veio em 30s. ${e.message}`);
  } finally {
    ctx.off("page", onPage);
  }
  if (!download) throw new Error("Export sem objeto de download (popup pode ter fechado).");

  const sug = download.suggestedFilename();
  fs.mkdirSync(DEBUG_DIR, { recursive: true });
  const destino = path.join(DEBUG_DIR, `ultimo-download-${sug || "arquivo"}`);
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
async function baixarObras(page, cfg, mesAno) {
  const { inicial, final } = intervaloObras(cfg.timezone);
  console.log(`\n=== Exportacao Dados Obras | Data Servico ${fmtBR(inicial)} a ${fmtBR(final)} | ${cfg.contratos.length} contrato(s) ===`);
  const frame = await abrirExportacao(page, cfg);
  await setData(frame, cfg, "inicial", inicial);
  await setData(frame, cfg, "final", final);
  await selecionarContratos(frame, cfg);
  await pesquisar(frame, cfg);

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
