// ==UserScript==
// @name         IDS - Quantidade automática ao bipar
// @namespace    ids-bariri-quantidade
// @version      2.5
// @description  Preenche a quantidade ao bipar o código de barras no IDS Saúde (caixa e avulso) + calculadora na transferência + telefone no comprovante + contador de atendimentos. Tabelas lidas do tabelas.json no GitHub.
// @match        https://bariri-saude.ids.inf.br/*
// @grant        none
// @updateURL    https://raw.githubusercontent.com/almoxarifarbariri-a11y/ids_quantidade.user.js/main/ids_quantidade.user.js
// @downloadURL  https://raw.githubusercontent.com/almoxarifarbariri-a11y/ids_quantidade.user.js/main/ids_quantidade.user.js
// @require      https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js
// ==/UserScript==

(function () {
  // ===== Tabelas (C.B. -> quantidade) vêm do tabelas.json no GitHub =====
  // Para adicionar/alterar um C.B., edite só o tabelas.json: não precisa mexer neste script nem na versão.
  const TABELAS_URL = "https://raw.githubusercontent.com/almoxarifarbariri-a11y/ids_quantidade.user.js/main/tabelas.json";
  const TABELAS_RECARREGAR_MIN = 5;                 // releitura periódica com a página aberta (0 = só ao carregar)
  const TABELAS_CACHE_KEY = "ids-qtd-tabelas-v1";    // cópia local, usada se o GitHub estiver fora do ar

  const TABELA = {};   // etiqueta de caixa: C.B. -> quantidade por embalagem  (chave "caixa" do JSON)
  const AVULSO = {};   // etiqueta avulsa (envelope/cartela) quando NÃO for 1  (chave "avulso" do JSON)
  const CONTROLADOS = {};   // CÓDIGOS DE INSUMO controlados (o número antes do "-" no campo Insumo)  chave "controlados" do JSON
  let listaControladosDefinida = false;   // false = o JSON ainda não tem a chave "controlados"
  const PREVISAO_DIAS = {}; // CÓDIGOS DE INSUMO -> dias p/ próxima retirada (xaropes/gotas etc.)  chave "previsao_dias" do JSON
  let listaPrevisaoDefinida = false;      // false = o JSON ainda não tem a chave "previsao_dias"
  const NUMERO_RECEITA = {};// CÓDIGOS DE INSUMO -> número da receita padrão (ex.: "1")  chave "numero_receita" do JSON
  let listaNumeroReceitaDefinida = false; // false = o JSON ainda não tem a chave "numero_receita"
  let tabelasOrigem = "nenhuma";

  function aplicarTabelas(d) {
    for (const k of Object.keys(TABELA)) delete TABELA[k];
    for (const k of Object.keys(AVULSO)) delete AVULSO[k];
    for (const k of Object.keys(CONTROLADOS)) delete CONTROLADOS[k];
    for (const k of Object.keys(PREVISAO_DIAS)) delete PREVISAO_DIAS[k];
    for (const k of Object.keys(NUMERO_RECEITA)) delete NUMERO_RECEITA[k];
    Object.assign(TABELA, d.caixa);
    Object.assign(AVULSO, d.avulso);
    Object.assign(CONTROLADOS, d.controlados || {});
    Object.assign(PREVISAO_DIAS, d.previsao || {});
    Object.assign(NUMERO_RECEITA, d.numeroReceita || {});
    listaControladosDefinida = !!d.temLista;
    listaPrevisaoDefinida = !!d.temPrevisao;
    listaNumeroReceitaDefinida = !!d.temNumeroReceita;
  }

  // confere o formato; devolve {caixa, avulso} limpo ou null se o conteúdo não servir
  function validarTabelas(obj) {
    if (!obj || typeof obj !== "object" || !obj.caixa || typeof obj.caixa !== "object") return null;
    const limpar = (o, nome) => {
      const r = {};
      for (const [k, v] of Object.entries(o || {})) {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) r[String(k).trim()] = n;
        else console.warn("[IDS-qtd] tabelas.json: valor inválido ignorado em", nome, k, "=", v);
      }
      return r;
    };
    const caixa = limpar(obj.caixa, "caixa");
    const avulso = limpar(obj.avulso, "avulso");
    if (Object.keys(caixa).length < 10) return null;   // arquivo vazio/quebrado: não troca a tabela atual
    let ctrl = obj.controlados;                         // aceita {"861": 1} ou [861]
    if (Array.isArray(ctrl)) ctrl = Object.fromEntries(ctrl.map(c => [String(c).trim(), 1]));
    const temLista = typeof obj.temLista === "boolean" ? obj.temLista     // cópia local já traz a resposta
                                                       : (!!ctrl && typeof ctrl === "object");
    const controlados = limpar(ctrl, "controlados");
    // previsao_dias: aceita [110, 1174] (todos 15 dias) ou {"110": 15, "373": 30}
    // (do JSON vem como "previsao_dias"; da cópia local/cache vem já validado como "previsao")
    let pv = obj.previsao_dias !== undefined ? obj.previsao_dias : obj.previsao;
    if (Array.isArray(pv)) pv = Object.fromEntries(pv.map(c => [String(c).trim(), 15]));
    const temPrevisao = typeof obj.temPrevisao === "boolean" ? obj.temPrevisao
                                                             : (!!pv && typeof pv === "object");
    const previsao = limpar(pv, "previsao_dias");       // dias positivos (ex.: 15)
    // numero_receita: aceita [1234, 5678] (todos "1") ou {"1234": "1", "5678": "2"}
    // (do JSON vem como "numero_receita"; da cópia local/cache vem já validado como "numeroReceita")
    let nr = obj.numero_receita !== undefined ? obj.numero_receita : obj.numeroReceita;
    if (Array.isArray(nr)) nr = Object.fromEntries(nr.map(c => [String(c).trim(), "1"]));
    const temNumeroReceita = typeof obj.temNumeroReceita === "boolean" ? obj.temNumeroReceita
                                                                       : (!!nr && typeof nr === "object");
    const numeroReceita = {};
    if (nr && typeof nr === "object") {
      for (const [k, v] of Object.entries(nr)) {
        const val = String(v).trim();
        if (val) numeroReceita[String(k).trim()] = val;   // texto (o campo aceita qualquer coisa; padrão "1")
      }
    }
    return { caixa, avulso, controlados, temLista, previsao, temPrevisao, numeroReceita, temNumeroReceita };
  }

  // aceita comentários (// ...) e vírgula sobrando antes de } ou ]
  function lerJsonTolerante(texto) {
    const limpo = texto
      .replace(/^\uFEFF/, "")
      .replace(/\/\/.*$/gm, "")
      .replace(/,(\s*[}\]])/g, "$1");
    return JSON.parse(limpo);
  }

  function lerCache() {
    try {
      const s = localStorage.getItem(TABELAS_CACHE_KEY);
      return s ? validarTabelas(JSON.parse(s)) : null;
    } catch (e) { return null; }
  }
  function gravarCache(d) {
    try { localStorage.setItem(TABELAS_CACHE_KEY, JSON.stringify(d)); } catch (e) { /* sem cache, segue */ }
  }

  async function carregarTabelas() {
    try {
      // o parâmetro muda a cada minuto: evita o cache de ~5 min do GitHub
      const url = TABELAS_URL + "?v=" + Math.floor(Date.now() / 60000);
      const r = await fetch(url, { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = validarTabelas(lerJsonTolerante(await r.text()));
      if (!d) throw new Error("conteúdo inválido");
      aplicarTabelas(d);
      gravarCache(d);
      tabelasOrigem = "GitHub";
      console.log("[IDS-qtd] tabelas atualizadas do GitHub | caixa:", Object.keys(TABELA).length,
                  "| avulsos especiais:", Object.keys(AVULSO).length,
                  "| controlados:", listaControladosDefinida ? Object.keys(CONTROLADOS).length : "sem lista (data para todos)",
                  "| previsão (xaropes/gotas):", listaPrevisaoDefinida ? Object.keys(PREVISAO_DIAS).length : "sem lista",
                  "| nº receita:", listaNumeroReceitaDefinida ? Object.keys(NUMERO_RECEITA).length : "sem lista");
    } catch (e) {
      console.warn("[IDS-qtd] não consegui ler o tabelas.json (" + (e && e.message ? e.message : e) +
                   "). Mantendo as tabelas de:", tabelasOrigem, "| caixa:", Object.keys(TABELA).length);
    }
  }

  // 1) cópia local (instantânea)  2) busca no GitHub  3) repete de tempos em tempos
  const cacheInicial = lerCache();
  if (cacheInicial) { aplicarTabelas(cacheInicial); tabelasOrigem = "cópia local"; }
  carregarTabelas();
  if (TABELAS_RECARREGAR_MIN > 0) setInterval(carregarTabelas, TABELAS_RECARREGAR_MIN * 60000);

  const INTERVALO_MS = 30;          // frequência de checagem
  const MIN_MESMO_ITEM_MS = 250;    // espera mínima ao bipar o mesmo item de novo
  const LIMITE_MS = 8000;           // desiste depois disso (aumentado: PCs lentos demoravam mais que 3s p/ carregar o item)
  const CONFERE_MS = 400;           // reconfere se o IDS não sobrescreveu

  // ===== Rede de segurança: recupera sozinho quando o item carrega mas a quantidade não entra =====
  // (resolve o "bipa, puxa a info, mas não preenche; só F5 resolve" sem precisar de F5 nem F12)
  const AUTO_RECUPERAR = true;
  const RECUPERAR_APOS_MS = 2500;   // tempo com item carregado + quantidade vazia antes de preencher sozinho
  let ultimoCodigoBipado = { codigo: "", t: 0 };   // último código visto no campo ao dar Enter (p/ acertar caixa/avulso)
  let travadoDesde = 0;             // desde quando está "item carregado + quantidade vazia"
  let loteRecuperado = "";          // último lote já recuperado (não repete no mesmo item)
  const VOLTAR_AO_CODIGO_NA_SAIDA = false;  // true = também volta ao código na saída
  const EXIGIR_CAMPO_LIMPO = true;  // ao bipar o MESMO item de novo, só soma depois que o IDS limpar o campo do código

  // Etiqueta avulsa: começa com 0 (gerada pelo IDS, mesmo C.B. da caixa) ou 999 (sistema antigo)
  const QTD_AVULSO = 1;             // quantidade por bipada de etiqueta avulsa que não esteja na AVULSO
  const ehEtiquetaAvulsa = (codigo) => /^(0|999)\d+$/.test(codigo);

  console.log("[IDS-qtd] script carregado v1.9.11 |", (window === window.top ? "JANELA PRINCIPAL" : "IFRAME"), location.pathname,
              "| tabelas:", tabelasOrigem, "| caixa:", Object.keys(TABELA).length,
              "| avulsos especiais:", Object.keys(AVULSO).length);

  // aviso rápido no canto da tela com o que o script entendeu da última bipada (AVULSO/CAIXA/soma)
  const MOSTRAR_AVISO = false;   // false = não mostra o aviso no canto; o preenchimento continua igual
  const aviso = document.createElement("div");
  aviso.style.cssText = "position:fixed;top:6px;right:150px;z-index:2147483000;padding:4px 10px;" +
    "border-radius:6px;font:bold 13px Arial;color:#fff;pointer-events:none;display:none;" +
    "box-shadow:0 1px 4px rgba(0,0,0,.4)";
  document.body.appendChild(aviso);
  let tAviso = null;
  function mostrarAviso(texto, avulso) {
    if (!MOSTRAR_AVISO) { aviso.style.display = "none"; return; }
    aviso.textContent = texto;
    aviso.style.background = avulso ? "#e67e00" : "#2e7d32";
    aviso.style.display = "block";
    clearTimeout(tAviso);
    tAviso = setTimeout(() => { aviso.style.display = "none"; }, 3000);
  }

  function campoPorRotulo(regex) {
    const rotulo = [...document.querySelectorAll("label")]
      .filter(l => l.offsetParent !== null)
      .find(l => regex.test(l.textContent.trim().replace(/\s+/g, " ")));
    return rotulo ? document.getElementById(rotulo.getAttribute("for")) : null;
  }

  // igual ao campoPorRotulo, mas procura SÓ dentro da janela do item (onde está a Quantidade).
  // Necessário quando o mesmo rótulo existe no formulário de fora e no do item (ex.: "Número da Receita:").
  function campoPorRotuloNoItem(regex) {
    const q = campoPorRotulo(RE_QTD);
    const janela = q ? q.closest(".x-window") : null;
    const raiz = janela || document;
    const rotulo = [...raiz.querySelectorAll("label")]
      .filter(l => l.offsetParent !== null)
      .find(l => regex.test(l.textContent.trim().replace(/\s+/g, " ")));
    return rotulo ? document.getElementById(rotulo.getAttribute("for")) : null;
  }

  const RE_COD     = /^C.d\. Barras do Lote:$/;
  const RE_LOTE    = /^Lote do Fabricante:$/;
  const RE_QTD     = /^Quantidade:$/;
  const RE_QTD_REQ = /^Quantidade Requerida:$/;   // só existe na transferência

  function lerQtd() {
    const q = campoPorRotulo(RE_QTD);
    return q ? parseFloat((q.value || "").replace(",", ".")) || 0 : 0;
  }

  function preencher(campo, valor) {
    const cmp = window.Ext && Ext.getCmp(campo.dataset.componentid);
    if (cmp && cmp.setValue) {
      cmp.setValue(valor);
      if (cmp.checkChange) cmp.checkChange();
    } else {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(campo, valor);
      campo.dispatchEvent(new Event("input", { bubbles: true }));
      campo.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  function voltarAoCodigo(qtdCampo) {
    const transferencia = !!campoPorRotulo(RE_QTD_REQ);
    if (!transferencia && !VOLTAR_AO_CODIGO_NA_SAIDA) return;
    const cod = campoPorRotulo(RE_COD);
    const ativo = document.activeElement;
    if (cod && (ativo === qtdCampo || ativo === document.body)) cod.focus();
  }

  // procura a quantidade na tabela usando várias chaves, na ordem; devolve undefined se não achar
  function buscar(tabela, chaves) {
    for (const k of chaves) {
      if (k && tabela[k] !== undefined) return tabela[k];
    }
    return undefined;
  }

  // ===== Calculadora (SÓ na transferência) =====
  const CALC_ATIVA = true;                 // false desliga a calculadora
  const CALC_FOCAR = true;                 // true = o cursor já cai no campo da calculadora
  const CALC_PARA_DESCONHECIDOS = true;    // true = abre também quando o código não está na tabela (você digita a quantidade)
  let calcUnidade = 0;

  const GRAVAR_AUTOMATICO = true;   // true = clica em "Gravar e Incluir" ao dar Enter na calculadora
  const GRAVAR_ESPERA_MS = 150;     // espera o IDS registrar a quantidade antes de clicar
  const RE_BTN_GRAVAR = /^\s*Gravar e Incluir\s*$/i;

  function clicarGravarEIncluir(janela) {
    const acha = (raiz) => [...raiz.querySelectorAll(".x-btn")]
      .find(b => b.offsetParent !== null && RE_BTN_GRAVAR.test(b.textContent));
    const btn = (janela && acha(janela)) || acha(document);
    if (!btn) { console.warn("[IDS-qtd] botão Gravar e Incluir não encontrado"); return false; }
    console.log("[IDS-qtd] clicando em Gravar e Incluir");
    const cmp = window.Ext && Ext.getCmp(btn.id);
    if (cmp && cmp.fireHandler) cmp.fireHandler(); else btn.click();
    return true;
  }

  const calc = document.createElement("div");
  calc.style.cssText = "position:fixed;top:60px;left:60px;z-index:2147483000;padding:8px 10px;" +
    "border-radius:8px;background:#1f2937;color:#fff;font:bold 14px Arial;" +
    "box-shadow:0 2px 8px rgba(0,0,0,.5);display:none;align-items:center;gap:8px";
  calc.innerHTML = '<span class="calc-rot">Caixas:</span>' +
    '<input type="text" inputmode="numeric" maxlength="4" style="width:55px;font:bold 14px Arial;text-align:center">' +
    '<span class="calc-res"></span>';
  document.body.appendChild(calc);
  const calcInput = calc.querySelector("input");
  const calcRes = calc.querySelector(".calc-res");
  const calcRot = calc.querySelector(".calc-rot");

  function fecharCalculadora() { calc.style.display = "none"; calcInput.value = ""; calcUnidade = 0; }

  // posiciona logo abaixo da janela do item (ou perto do campo Quantidade, se não achar a janela)
  function posicionarCalculadora() {
    const q = campoPorRotulo(RE_QTD);
    if (!q) return;
    const janela = q.closest(".x-window");
    const r = (janela || q).getBoundingClientRect();
    calc.style.left = Math.max(8, r.left) + "px";
    calc.style.top = (janela ? r.bottom + 8 : r.bottom + 6) + "px";
  }

  // unidade = quanto vale 1 (caixa, cartela, envelope ou unidade); avulso = true quando a etiqueta é avulsa
  function mostrarCalculadora(unidade, avulso) {
    if (!CALC_ATIVA) return;
    if (!campoPorRotulo(RE_QTD_REQ)) return;       // só existe na transferência
    calcUnidade = unidade;
    calcInput.value = "";
    calcRot.textContent = avulso ? "Avulsos:" : (unidade === 1 ? "Qtd:" : "Caixas:");
    calcRes.textContent = "× " + unidade;
    posicionarCalculadora();
    calc.style.display = "flex";
    if (CALC_FOCAR) calcInput.focus();
  }

  calcInput.addEventListener("input", () => {
    calcInput.value = calcInput.value.replace(/\D/g, "");
    const n = parseInt(calcInput.value, 10);
    calcRes.textContent = "× " + calcUnidade + (n ? " = " + (n * calcUnidade) : "");
  });

  calcInput.addEventListener("keydown", (e) => {
    e.stopPropagation();                            // o Ext não deve reagir a Enter/Esc daqui
    if (e.key === "Escape") { fecharCalculadora(); focarCodigo(); return; }
    if (e.key !== "Enter") return;
    e.preventDefault();
    const n = parseInt(calcInput.value, 10);
    const qtdCampo = campoPorRotulo(RE_QTD);
    const janela = qtdCampo ? qtdCampo.closest(".x-window") : null;
    let gravar = false;
    if (n > 0 && qtdCampo) {
      const total = n * calcUnidade;
      preencher(qtdCampo, total);
      mostrarAviso(n + " × " + calcUnidade + " = " + total, false);
      gravar = GRAVAR_AUTOMATICO;
    }
    fecharCalculadora();
    if (gravar) {
      setTimeout(() => {
        clicarGravarEIncluir(janela);
        setTimeout(focarCodigo, 200);               // devolve o foco ao código para a próxima bipada
      }, GRAVAR_ESPERA_MS);
    } else {
      focarCodigo();
    }
  });

  // some sozinha se a janela do item for fechada; acompanha a janela se ela se mexer
  setInterval(() => {
    if (calc.style.display === "none") return;
    if (!campoPorRotulo(RE_QTD)) fecharCalculadora(); else posicionarCalculadora();
  }, 500);

  // se o IDS recriar o <body> e soltar o aviso/calculadora da tela, coloca de volta
  setInterval(() => {
    try {
      if (document.body && !aviso.isConnected) document.body.appendChild(aviso);
      if (document.body && !calc.isConnected) document.body.appendChild(calc);
      manterDestaqueDataReceita();
    } catch (e) { /* ignora */ }
  }, 2000);

  // ===== Confirmação do IDS: "medicamento controlado ... prazo mínimo recomendado de N dias" =====
  // Aparece ao bipar de novo o MESMO item (soma): o IDS calcula a suficiência com a quantidade já somada
  // (Dose Diária vazia = 1 por dia) e acha que "ainda há quantidade suficiente". Responder "Sim" abre a
  // janela "Justificativa", e ela pode repetir várias vezes; "Não" apaga o item da linha.
  //
  // SOMAR_REBIPADA_SEM_IDS = true  -> na SAÍDA, quando você bipa de novo o MESMO código do item que já está
  //                                   na tela (quantidade já preenchida), o script soma a quantidade sozinho e
  //                                   NÃO deixa o Enter chegar ao IDS. Assim a pergunta nem aparece.
  //                                   A primeira bipada de cada item continua passando normalmente pelo IDS.
  //                                   Não vale na transferência. false = volta ao comportamento anterior.
  const SOMAR_REBIPADA_SEM_IDS = true;
  // AUTO_CONFIRMAR_SOMA = true -> clica em "Sim" sozinho (NÃO recomendado: abre a Justificativa).
  const AUTO_CONFIRMAR_SOMA = false;
  const RE_JANELA_CONFIRM = /Confirma..o/i;
  const RE_TEXTO_PRAZO = /medicamento controlado[\s\S]*prazo m.nimo/i;
  let ultimaBipada = { codigo: "", t: 0, soma: false };

  function janelaConfirmacaoPrazo() {
    return [...document.querySelectorAll(".x-window")].find(w =>
      w.offsetParent !== null &&
      RE_JANELA_CONFIRM.test((w.querySelector(".x-window-header, .x-header, .x-title")?.textContent || "")) &&
      RE_TEXTO_PRAZO.test(w.textContent || ""));
  }

  let confirmTratada = false;
  setInterval(() => {
    try {
      const w = janelaConfirmacaoPrazo();
      if (!w) { confirmTratada = false; return; }
      if (confirmTratada) return;
      confirmTratada = true;                          // trata cada janela uma única vez
      const ehSoma = ultimaBipada.soma && (Date.now() - ultimaBipada.t) < 4000;
      if (!AUTO_CONFIRMAR_SOMA || !ehSoma) {
        console.log("[IDS-qtd] confirmação de prazo mínimo: aguardando você responder (soma:", ehSoma, ")");
        return;
      }
      const btn = [...w.querySelectorAll(".x-btn")].find(b => /^\s*Sim\s*$/i.test(b.textContent));
      if (!btn) { confirmTratada = false; return; }   // botão ainda não apareceu: tenta de novo
      console.log("[IDS-qtd] confirmação de prazo mínimo na soma do mesmo item: clicando em Sim");
      const cmp = window.Ext && Ext.getCmp(btn.id);
      if (cmp && cmp.fireHandler) cmp.fireHandler(); else btn.click();
      mostrarAviso("Confirmação: Sim (soma)", false);
    } catch (e) { console.error("[IDS-qtd] erro confirmação:", e); }
  }, 100);

  // quantidade de uma bipada: caixa = TABELA; avulso = AVULSO (ou QTD_AVULSO); etiqueta 999 só preenche se o código estiver listado
  function unidadeDoCodigo(codigoLido, cbLote) {
    const avulso = ehEtiquetaAvulsa(codigoLido);
    const semZeros = codigoLido.replace(/^0+/, "");
    const etiquetaAntiga = codigoLido.startsWith("999");   // etiqueta do sistema antigo
    return avulso
      ? (etiquetaAntiga
          ? (buscar(AVULSO, [codigoLido, cbLote]) ?? buscar(TABELA, [codigoLido]))
          : (buscar(AVULSO, [cbLote, semZeros]) || QTD_AVULSO))
      : buscar(TABELA, [codigoLido, cbLote]);
  }

  // ===== Data da Receita (só existe na saída): preenche com a data de HOJE se estiver vazia =====
  // Nunca sobrescreve uma data já preenchida. Se a receita for de outro dia, é só trocar a data na tela.
  const PREENCHER_DATA_RECEITA = true;   // false desliga
  // true = só preenche para insumos listados em "controlados" no tabelas.json (pelo código do insumo).
  // Enquanto o JSON não tiver a chave "controlados", continua preenchendo para todos.
  const SOMENTE_CONTROLADOS = true;
  // Destaca o campo Data da Receita quando o script preenche a data (para lembrar de conferir/trocar à mão).
  const DESTACAR_DATA_RECEITA = true;    // false desliga o destaque
  const COR_DESTAQUE_DATA = "#fff3b0";   // amarelo claro
  const RE_DATA_RECEITA = /^Data da Receita:$/;
  const RE_INSUMO = /^Insumo:$/;

  // ===== Número da Receita: preenche com "1" (padrão) só para os insumos listados em "numero_receita" =====
  // Para medicamentos cuja receita não traz número (ex.: TRAMADOL, PARACETAMOL+CODEÍNA) e o IDS exige o campo.
  // Nunca sobrescreve um número já digitado.
  const PREENCHER_NUMERO_RECEITA = true;      // false desliga
  const NUMERO_RECEITA_PADRAO = "1";          // valor quando a lista vem como [codigos]
  const RE_NUM_RECEITA = /^N.mero da Receita:$/i;

  // ===== Previsão de próxima retirada (xaropes, gotas etc.): preenche com HOJE + N dias =====
  // Só para os insumos listados em "previsao_dias" no tabelas.json (padrão 15 dias).
  const PREENCHER_PREVISAO = true;       // false desliga
  const FORCAR_PREVISAO = true;          // true = sempre põe hoje+N (sobrescreve) | false = só se estiver vazio
  const PREVISAO_DIAS_PADRAO = 15;
  const RE_PREVISAO = /^Previs.o:?$/i;   // campo "Previsão:" no formulário do item
  // MODO: como garantir os 15 dias.
  //  true  = preenche a DOSE DIÁRIA com (Quantidade / dias). O IDS então calcula sozinho a Suficiência (=dias)
  //          e a Previsão. Mostra a Suficiência, sem piscar. (depende do campo aceitar casas decimais)
  //  false = escreve a data direto na PREVISÃO (Suficiência fica vazia/0).
  // DESLIGADO: o modo Dose Diária (foca/desfoca o campo) estava TRAVANDO a janela do item
  // (botão Fechar parava de responder). Modo Previsão direta é estável.
  const USAR_DOSE_DIARIA = false;
  const RE_DOSE_DIARIA = /^Dose Di.ria:?$/i;
  let ultimaDose = { ins: null, qtd: null };   // controla pra não reaplicar a dose em loop
  // OBS: o IDS calcula a Suficiência sozinho pela Dose Diária e força 0 quando ela está vazia.
  // Se o script escrever 15 aqui, o IDS zera na hora -> fica "piscando". Por isso vem DESLIGADO.
  const PREENCHER_SUFICIENCIA = false;   // true tenta preencher a Suficiência (causa piscar; o IDS reseta pra 0)
  const RE_SUFICIENCIA = /^Sufici.ncia(\s*\(.*\))?:?$/i;   // "Suficiência:" ou "Suficiência (Dias):"

  // código do insumo na tela: "861 - CLORIDRATO DE FLUOXETINA 20MG" -> "861"
  function codigoInsumoDaTela() {
    const campo = campoPorRotulo(RE_INSUMO);
    const m = campo && (campo.value || "").match(/^\s*(\d+)\s*-/);
    return m ? m[1] : null;
  }

  function dataHojeBR() {
    const d = new Date();
    return String(d.getDate()).padStart(2, "0") + "/" + String(d.getMonth() + 1).padStart(2, "0") + "/" + d.getFullYear();
  }

  // data de hoje + N dias, no formato dd/mm/aaaa
  function dataMaisDiasBR(dias) {
    const d = new Date();
    d.setDate(d.getDate() + (Number(dias) || 0));
    return String(d.getDate()).padStart(2, "0") + "/" + String(d.getMonth() + 1).padStart(2, "0") + "/" + d.getFullYear();
  }

  // Garante os N dias de previsão, só para insumos listados em "previsao_dias" (xaropes/gotas).
  function preencherPrevisao() {
    if (!PREENCHER_PREVISAO || !listaPrevisaoDefinida) return;
    const ins = codigoInsumoDaTela();
    if (!ins || PREVISAO_DIAS[ins] === undefined) return;      // item não está na lista
    const dias = PREVISAO_DIAS[ins] || PREVISAO_DIAS_PADRAO;

    // MODO DOSE DIÁRIA: escreve Dose = Quantidade / dias e deixa o IDS calcular Suficiência e Previsão.
    if (USAR_DOSE_DIARIA) {
      const campoDose = campoPorRotulo(RE_DOSE_DIARIA);
      if (!campoDose) { console.warn("[IDS-qtd] Dose Diária: campo não encontrado na tela (confira o rótulo do campo)"); return; }
      const q = lerQtd();
      if (!q) return;                                          // sem quantidade ainda: espera a próxima passada
      const dose = q / dias;                                   // Suficiência = Qtd / Dose = dias
      const atualDose = parseFloat(String(campoDose.value || "").replace(",", ".")) || 0;
      // só aplica uma vez por (item + quantidade); se o campo já tem valor e nada mudou, não repete (evita loop)
      if (ultimaDose.ins === ins && ultimaDose.qtd === q && atualDose > 0) return;
      const cmpD = window.Ext && Ext.getCmp(campoDose.dataset.componentid);
      if (cmpD && cmpD.setValue) { cmpD.setValue(dose); if (cmpD.checkChange) cmpD.checkChange(); }
      else preencher(campoDose, dose);
      // o IDS só recalcula Suficiência/Previsão quando se SAI do campo: simula "clicar dentro e fora"
      try {
        campoDose.focus();
        campoDose.dispatchEvent(new Event("input", { bubbles: true }));
        campoDose.dispatchEvent(new Event("change", { bubbles: true }));
        if (cmpD && cmpD.fireEvent) { cmpD.fireEvent("change", cmpD, dose); cmpD.fireEvent("blur", cmpD); }
        campoDose.blur();
        campoDose.dispatchEvent(new Event("blur", { bubbles: true }));
        campoDose.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      } catch (e) { /* ignora */ }
      ultimaDose = { ins: ins, qtd: q };
      setTimeout(focarCodigo, 50);                             // devolve o foco ao campo do código
      console.log("[IDS-qtd] Dose Diária preenchida:", dose, "(p/", dias, "dias) | qtd", q, "| insumo", ins,
                  "-> o IDS deve calcular Suficiência =", dias);
      return;
    }

    // MODO PREVISÃO DIRETA: escreve a data em Previsão.
    const campo = campoPorRotulo(RE_PREVISAO);
    if (!campo) { console.warn("[IDS-qtd] Previsão: campo não encontrado na tela (confira o rótulo do campo)"); return; }
    const alvo = dataMaisDiasBR(dias);
    const atual = (campo.value || "").trim();
    if (!FORCAR_PREVISAO && atual) return;                     // já tem data e não é pra sobrescrever
    if (atual === alvo) return;                                // já está certo: não mexe
    const cmp = window.Ext && Ext.getCmp(campo.dataset.componentid);
    if (cmp && cmp.setValue) {
      const d = new Date(); d.setDate(d.getDate() + dias);
      cmp.setValue(cmp.format ? d : alvo);                     // datefield do Ext aceita Date; senão texto dd/mm/aaaa
      if (cmp.checkChange) cmp.checkChange();
    } else {
      preencher(campo, alvo);
    }
    console.log("[IDS-qtd] Previsão preenchida:", alvo, "(", dias, "dias) | insumo", ins);

    // Suficiência (Dias): preenche com o número de dias, pra aparecer a informação (o IDS deixa vazio sem Dose Diária)
    if (PREENCHER_SUFICIENCIA) {
      const campoSuf = campoPorRotulo(RE_SUFICIENCIA);
      if (!campoSuf) {
        console.warn("[IDS-qtd] Suficiência: campo não encontrado na tela (confira o rótulo do campo)");
      } else if (String(campoSuf.value || "").trim() !== String(dias)) {
        preencher(campoSuf, dias);
        console.log("[IDS-qtd] Suficiência preenchida:", dias, "dias | insumo", ins);
      }
    }
  }

  function preencherDataReceita() {
    if (!PREENCHER_DATA_RECEITA) return;
    const campo = campoPorRotulo(RE_DATA_RECEITA);
    if (!campo || campo.value) return;              // não existe (transferência) ou já tem data: não mexe
    if (SOMENTE_CONTROLADOS && listaControladosDefinida) {
      const ins = codigoInsumoDaTela();
      if (!ins || !CONTROLADOS[ins]) {
        console.log("[IDS-qtd] Data da Receita: insumo", ins, "não está em controlados: não preenche");
        return;
      }
    }
    const cmp = window.Ext && Ext.getCmp(campo.dataset.componentid);
    if (cmp && cmp.setValue) {
      cmp.setValue(cmp.format ? new Date() : dataHojeBR());   // datefield do Ext aceita Date; senão texto dd/mm/aaaa
      if (cmp.checkChange) cmp.checkChange();
    } else {
      preencher(campo, dataHojeBR());
    }
    destacarDataReceita(campo);
    console.log("[IDS-qtd] Data da Receita preenchida:", campo.value || dataHojeBR());
  }

  // Preenche o Número da Receita com "1" (padrão), só para os insumos listados em "numero_receita".
  function preencherNumeroReceita() {
    if (!PREENCHER_NUMERO_RECEITA || !listaNumeroReceitaDefinida) return;
    const ins = codigoInsumoDaTela();
    if (!ins || NUMERO_RECEITA[ins] === undefined) return;      // item não está na lista
    // procura DENTRO da janela do item: existe outro "Número da Receita" no formulário de fora
    const campo = campoPorRotuloNoItem(RE_NUM_RECEITA);
    if (!campo || (campo.value || "").trim()) return;           // não existe ou já tem número: não mexe
    const valor = NUMERO_RECEITA[ins] || NUMERO_RECEITA_PADRAO;
    const cmp = window.Ext && Ext.getCmp(campo.dataset.componentid);
    if (cmp && cmp.setValue) { cmp.setValue(valor); if (cmp.checkChange) cmp.checkChange(); }
    else preencher(campo, valor);
    console.log("[IDS-qtd] Número da Receita preenchido:", valor, "| insumo", ins);
  }

  // pinta o campo de amarelo para lembrar que a data foi posta pelo script (confira se a receita é de hoje)
  function destacarDataReceita(campo) {
    if (!DESTACAR_DATA_RECEITA || !campo) return;
    try {
      campo.style.setProperty("background-color", COR_DESTAQUE_DATA, "important");
      campo.style.setProperty("background-image", "none", "important");  // Ext usa imagem de fundo no input
      // marca para o loop reaplicar e para limpar quando o usuário editar à mão
      campo.dataset.idsDataDestacada = "1";
    } catch (e) {}
  }

  // reaplica o amarelo se o Ext repintar o campo, e tira o destaque assim que o usuário mexe na data
  function manterDestaqueDataReceita() {
    if (!DESTACAR_DATA_RECEITA) return;
    const campo = campoPorRotulo(RE_DATA_RECEITA);
    if (!campo || campo.dataset.idsDataDestacada !== "1") return;
    if (campo === document.activeElement) {
      // usuário clicou no campo para trocar a data: tira o destaque
      campo.style.removeProperty("background-color");
      campo.style.removeProperty("background-image");
      delete campo.dataset.idsDataDestacada;
      return;
    }
    if (campo.style.backgroundColor === "" ) {
      campo.style.setProperty("background-color", COR_DESTAQUE_DATA, "important");
      campo.style.setProperty("background-image", "none", "important");
    }
  }

  // depois de uma soma direta, o Enter (keypress/keyup) também não deve chegar ao IDS
  let engolirEnter = false;
  ["keypress", "keyup"].forEach((tipo) => document.addEventListener(tipo, (e) => {
    if (e.key !== "Enter" || !engolirEnter) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (tipo === "keyup") engolirEnter = false;
  }, true));

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const cod = campoPorRotulo(RE_COD);
    // registra o código SEMPRE que houver Enter com o campo do código preenchido,
    // mesmo que o resto do handler não rode: a rede de segurança usa isso p/ acertar caixa/avulso
    if (cod && (cod.value || "").trim()) ultimoCodigoBipado = { codigo: cod.value.trim(), t: Date.now() };
    if (!cod || e.target !== cod || !cod.value) {
      // diagnóstico: Enter num campo com cara de código de barras, mas o script não achou o campo do código
      const alvo = e.target;
      if (alvo && alvo.tagName === "INPUT" && (alvo.value || "").length >= 8 && !calc.contains(alvo)) {
        console.warn("[IDS-qtd] Enter em campo com código, mas o script não reconheceu o campo do código | campo achado:",
                     !!cod, "| é o mesmo campo:", cod === alvo, "| valor:", alvo.value, "| id:", alvo.id);
      }
      return;
    }

    fecharCalculadora();   // nova bipada: fecha a calculadora anterior

    const codigoLido = cod.value.trim();
    const avulso = ehEtiquetaAvulsa(codigoLido);   // começa com 0 ou 999 = etiqueta avulsa
    console.log("[IDS-qtd] código bipado:", codigoLido, "|", avulso ? "AVULSO" : "CAIXA");

    const loteAntes = campoPorRotulo(RE_LOTE);
    const antes = { lote: loteAntes ? loteAntes.value : "", qtd: lerQtd() };
    ultimaBipada = { codigo: codigoLido, t: Date.now(),
                     soma: antes.qtd > 0 && antes.lote !== "" && codigoLido === ultimaBipada.codigo };

    // Soma direta (só na SAÍDA): mesmo código do item que já está na tela e com quantidade preenchida.
    // O IDS não recebe esse Enter, então não recalcula a suficiência nem pergunta nada.
    if (SOMAR_REBIPADA_SEM_IDS && ultimaBipada.soma && !campoPorRotulo(RE_QTD_REQ)) {
      const mCb = antes.lote.match(/C\.B\.:\s*(\S+)/);
      const cbTela = mCb ? mCb[1] : null;
      const confere = cbTela && (cbTela === codigoLido || cbTela === codigoLido.replace(/^0+/, ""));
      const unid = confere ? unidadeDoCodigo(codigoLido, cbTela) : undefined;
      const qtdCampoDireto = campoPorRotulo(RE_QTD);
      if (unid !== undefined && qtdCampoDireto) {
        e.preventDefault();
        e.stopImmediatePropagation();
        engolirEnter = true;
        setTimeout(() => { engolirEnter = false; }, 500);   // garantia: nunca fica preso
        preencher(cod, "");                                 // limpa o código, como o IDS faria
        const alvoDireto = antes.qtd + unid;
        preencher(qtdCampoDireto, alvoDireto);
        console.log("[IDS-qtd] soma direta (sem passar pelo IDS):", antes.qtd, "+", unid, "=", alvoDireto);
        preencherPrevisao();                                   // xaropes/gotas: Previsão = hoje + N dias
        preencherNumeroReceita();                              // nº da receita "1" p/ os listados
        mostrarAviso((avulso ? "AVULSO" : "CAIXA") + ": +" + unid, avulso);
        setTimeout(() => {
          const q2 = campoPorRotulo(RE_QTD);
          if (q2 && lerQtd() !== alvoDireto) preencher(q2, alvoDireto);   // reaplica se foi sobrescrito
          preencherPrevisao();                                 // reaplica se o IDS recalculou a previsão
          focarCodigo();
        }, CONFERE_MS);
        return;
      }
    }
    let inicio = Date.now();
    let esperaDesde = 0;

    const t = setInterval(() => {
      try {
        // IDS perguntando (confirmação de prazo mínimo): não conta o tempo enquanto a janela estiver aberta,
        // para a soma acontecer depois da resposta (no máx. 60 s de espera)
        if (janelaConfirmacaoPrazo()) {
          if (!esperaDesde) esperaDesde = Date.now();
          if (Date.now() - esperaDesde < 60000) { inicio = Date.now(); return; }
        }
        const decorrido = Date.now() - inicio;
        const lote = campoPorRotulo(RE_LOTE);
        if (decorrido > LIMITE_MS) {
          clearInterval(t);
          console.warn("[IDS-qtd] tempo esgotado. Lote do Fabricante:", lote ? lote.value : "(campo não encontrado)",
                       "| campo do código ainda tem:", (campoPorRotulo(RE_COD) || {}).value);
          return;
        }

        const qtdCampo = campoPorRotulo(RE_QTD);
        if (!lote || !qtdCampo) return;
        const textoLote = lote.value || "";
        if (!textoLote) return;                       // o IDS ainda não trouxe o item

        const mudou = textoLote !== antes.lote;
        if (!mudou) {                                  // mesmo item bipado de novo
          if (decorrido < MIN_MESMO_ITEM_MS) return;
          const codAtual = campoPorRotulo(RE_COD);
          if (EXIGIR_CAMPO_LIMPO && codAtual && codAtual.value) return;  // IDS ainda não processou o código
        }
        clearInterval(t);
        preencherDataReceita();                              // saída: data de hoje se estiver vazia
        setTimeout(preencherDataReceita, CONFERE_MS);        // reaplica se o IDS limpou o campo
        preencherNumeroReceita();                            // nº da receita "1" p/ os listados (TRAMADOL etc.)
        setTimeout(preencherNumeroReceita, CONFERE_MS);

        const m = textoLote.match(/C\.B\.:\s*(\S+)/);
        const cbLote = m ? m[1] : null;                // C.B. do lote mostrado pelo IDS
        const unidade = unidadeDoCodigo(codigoLido, cbLote);   // regra de caixa/avulso na função acima
        console.log("[IDS-qtd] item pronto em", decorrido, "ms | bipado:", codigoLido, "| C.B. do lote:", cbLote,
                    "| quantidade da tabela:", unidade, "| antes:", antes);

        if (unidade === undefined) {
          console.log("[IDS-qtd] nem o código bipado nem o C.B. do lote estão na tabela: não preenche");
          if (CALC_PARA_DESCONHECIDOS) setTimeout(() => mostrarCalculadora(1, false), CONFERE_MS + 60);
          return;
        }

        let alvo = null;
        if (!mudou && antes.qtd > 0) alvo = antes.qtd + unidade;   // soma
        else if (!lerQtd()) alvo = unidade;                        // primeira bipada
        if (alvo === null) {
          console.log("[IDS-qtd] quantidade já preenchida (", lerQtd(), "): não mexe");
          return;
        }

        preencher(qtdCampo, alvo);
        console.log("[IDS-qtd] preenchido:", alvo);
        preencherPrevisao();                                     // xaropes/gotas: Previsão = hoje + N dias
        mostrarAviso((avulso ? "AVULSO" : "CAIXA") + ": +" + unidade, avulso);
        setTimeout(() => mostrarCalculadora(unidade, avulso), CONFERE_MS + 60);   // calculadora (só abre na transferência)
        setTimeout(() => voltarAoCodigo(qtdCampo), 60);
        setTimeout(() => {
          if (lerQtd() !== alvo) preencher(qtdCampo, alvo);        // reaplica se foi sobrescrito
          preencherPrevisao();                                    // reaplica se o IDS recalculou a previsão
          voltarAoCodigo(qtdCampo);
        }, CONFERE_MS);
      } catch (erro) {
        clearInterval(t);
        console.error("[IDS-qtd] erro:", erro);
      }
    }, INTERVALO_MS);
  }, true);

  // ===== Janela "Histórico de Saídas de Insumos" =====
  // Essa janela abre em dois momentos, com o MESMO título:
  //   1) ao escolher o paciente (Usuário): vem com o campo Insumo VAZIO e lista tudo -> atrapalha.
  //   2) depois de colocar o medicamento: vem com o campo Insumo PREENCHIDO (ex.: "1140 - DIPIRONA 500 MG")
  //      e mostra só aquele item (previsão de retirada) -> ESSENCIAL, deixa aberta.
  const FECHAR_HISTORICO_GERAL = true;   // true = elimina a janela geral (Insumo vazio) | false = não mexe em nenhuma
  const AUTO_FECHAR_HISTORICO  = false;  // true = fecha QUALQUER histórico (inclusive a do item) | tem prioridade
  // true = esconde a janela no instante em que ela surge, então a geral nem chega a aparecer (fecha "por trás").
  // false = deixa a geral aparecer e só então fecha (fica visível por HIST_ESPERA_MS antes de sumir).
  // DESLIGADO: esconder máscaras de forma ampla estava interferindo em outras máscaras do IDS
  // (ex.: o "Aguarde" que travava até dar F5). Com false, o script NÃO mexe em máscara nenhuma
  // (o Ext fecha a janela e remove a máscara dela sozinho). A geral só dá uma piscadinha antes de sumir.
  const EVITAR_ABRIR_HISTORICO = false;
  // tempo (ms) de segurança com o Insumo vazio antes de concluir que é a geral e fechar.
  // Com EVITAR_ABRIR ligado a janela já está escondida nesse meio-tempo, então isso é invisível.
  // Serve de margem pra NUNCA fechar a do item (que preenche o Insumo em ~150ms).
  const HIST_ESPERA_MS = 600;
  // Ancorado no início: casa SÓ a janela de histórico de verdade ("Histórico de Saídas de Insumos"),
  // e NÃO a de impressão ("Imprimir Pesquisa - Histórico...") nem "Detalhe - Histórico...", que o script
  // fechava por engano ao clicar em Imprimir dentro do histórico.
  const RE_JANELA_HIST = /^\s*Hist.rico de Sa.das de Insumos/i;

  function ehJanelaHist(w) {
    return !!w && w.nodeType === 1 && w.matches && w.matches(".x-window") &&
      RE_JANELA_HIST.test((w.querySelector(".x-window-header, .x-header, .x-title")?.textContent || ""));
  }

  function janelaHistorico() {
    // acha a janela mesmo que esteja escondida com visibility:hidden (offsetParent continua != null)
    // IGNORA a janela aberta pelo botão (idsManual): essa é intocável, o IDS cuida dela.
    return [...document.querySelectorAll(".x-window")].find(w =>
      w.offsetParent !== null && ehJanelaHist(w) && w.dataset.idsManual !== "1");
  }

  // lê o valor do campo "Insumo:" DENTRO da janela de histórico (string vazia = janela geral / ainda carregando)
  function insumoDoHistorico(w) {
    const rotulo = [...w.querySelectorAll("label")]
      .find(l => /^Insumo:?$/i.test((l.textContent || "").trim().replace(/\s+/g, " ")));
    if (!rotulo) return "";
    const campo = document.getElementById(rotulo.getAttribute("for"));
    return campo ? (campo.value || "").trim() : "";
  }

  function fecharHistorico(w) {
    // 1) fecha pelo componente Ext da própria janela: funciona mesmo antes do botão "Sair" renderizar,
    //    e remove junto a máscara escura que o Ext coloca atrás da janela (sem deixar "tela preta").
    try {
      const cmpJanela = window.Ext && w.id && Ext.getCmp(w.id);
      if (cmpJanela) {
        if (typeof cmpJanela.close === "function") { cmpJanela.close(); return true; }
        if (typeof cmpJanela.destroy === "function") { cmpJanela.destroy(); return true; }
        if (typeof cmpJanela.hide === "function") { cmpJanela.hide(); return true; }
      }
    } catch (e) { /* cai no fallback abaixo */ }
    // 2) fallback: clica no botão "Sair" (só existe depois que a janela termina de carregar)
    const btn = [...w.querySelectorAll(".x-btn")].find(b => /^\s*Sair\s*$/i.test(b.textContent));
    if (!btn) return false;
    const cmp = window.Ext && Ext.getCmp(btn.id);
    if (cmp && cmp.fireHandler) cmp.fireHandler(); else btn.click();
    return true;
  }

  // Esconde a janela E a máscara escura do Ext (pra não ficar aquele fundo preto enquanto decide o que fazer).
  function esconderHistEmascara(w) {
    try {
      w.style.setProperty("visibility", "hidden", "important");
      // a máscara é um div do Ext (classe com "mask") visível cobrindo a tela; marca e esconde
      [...document.querySelectorAll(".x-mask, .ext-el-mask, [class*='mask']")].forEach((m) => {
        if (m === w || w.contains(m)) return;
        if (m.offsetParent === null) return;                 // já invisível
        if (m.offsetWidth < 200 || m.offsetHeight < 200) return; // máscara cobre área grande; ignora ícones
        if (!m.dataset.idsHistMask) {
          m.dataset.idsHistMask = "1";
          m.style.setProperty("visibility", "hidden", "important");
        }
      });
    } catch (e) { /* ignora */ }
  }

  // Mostra de volta a janela e a máscara que tinham sido escondidas (caso seja a janela do item).
  function revelarHistEmascara(w) {
    try {
      if (w) w.style.removeProperty("visibility");
      restaurarMascaras();
    } catch (e) { /* ignora */ }
  }

  function restaurarMascaras() {
    document.querySelectorAll('[data-ids-hist-mask="1"]').forEach((m) => {
      m.style.removeProperty("visibility");
      delete m.dataset.idsHistMask;
    });
  }

  function focarCodigo() {
    const cod = campoPorRotulo(RE_COD);
    if (cod) { cod.focus(); cod.select && cod.select(); }
  }

  let histAberta = false;
  let histClicada = false;        // já decidimos o que fazer com a janela atual
  let histVazioDesde = 0;         // horário em que a janela começou a aparecer com Insumo vazio
  let histPedidaManual = 0;       // horário do clique no botão "Histórico" (abre a consulta de propósito)

  // Se VOCÊ clicar no botão "Histórico" da barra, a próxima janela é mantida aberta (consulta proposital).
  const RE_BTN_HIST = /^\s*Hist.rico\s*$/i;
  const JANELA_MANUAL_MS = 6000;  // por quanto tempo (ms) depois do clique a janela conta como "pedida por você"
  document.addEventListener("click", (e) => {
    try {
      const btn = e.target.closest && e.target.closest(".x-btn, button, a");
      if (btn && RE_BTN_HIST.test((btn.textContent || "").trim().replace(/\s+/g, " "))) {
        histPedidaManual = Date.now();
        // LIMPEZA: fecha qualquer histórico automático que esteja escondido/pendente e restaura máscaras.
        // É isso que evita a máscara presa (= sistema travado) quando o automático e o manual se cruzam.
        [...document.querySelectorAll(".x-window")].forEach((w) => {
          if (ehJanelaHist(w) && w.dataset.idsManual !== "1") {
            w.style.removeProperty("visibility");
            fecharHistorico(w);
          }
        });
        restaurarMascaras();
        histClicada = false; histVazioDesde = 0; histAberta = false;
        console.log("[IDS-qtd] botão Histórico clicado: limpei o automático e vou manter a janela manual aberta");
      }
    } catch (e2) { /* ignora */ }
  }, true);

  // decide o destino da janela de histórico: geral -> fecha (escondida); item -> mostra e deixa aberta
  function tratarJanelaHist(w) {
    if (!w || histClicada) return;
    if (w.dataset.idsManual === "1") return;   // janela de consulta manual: intocável (o IDS cuida dela)
    histAberta = true;
    const insumo = insumoDoHistorico(w);
    const vazio = insumo === "";

    // Você abriu pelo botão "Histórico": marca como MANUAL e nunca mais mexe (o IDS cuida da máscara/Sair).
    if ((Date.now() - histPedidaManual) < JANELA_MANUAL_MS) {
      w.dataset.idsManual = "1";
      revelarHistEmascara(w);
      histClicada = false;    // não prende o estado global na janela manual (ela é independente)
      histVazioDesde = 0;
      histAberta = false;
      histPedidaManual = 0;   // consome: não vale para uma próxima janela
      console.log("[IDS-qtd] histórico aberto pelo botão: marcado como manual (intocável)");
      return;
    }

    if (AUTO_FECHAR_HISTORICO) {
      if (fecharHistorico(w)) { histClicada = true; restaurarMascaras(); console.log("[IDS-qtd] histórico: fechando (modo fechar tudo)"); }
      return;
    }
    if (!FECHAR_HISTORICO_GERAL) return;   // não mexe em nenhuma

    if (!vazio) {
      // é a janela do item (essencial): garante que fique visível (e a máscara também) e não mexe mais
      revelarHistEmascara(w);
      histClicada = true;
      console.log("[IDS-qtd] histórico do item (Insumo:", insumo, "): deixando aberto");
      return;
    }

    // Insumo vazio: pode ser a geral OU a do item ainda carregando -> esconde janela+máscara e espera confirmar
    if (EVITAR_ABRIR_HISTORICO) esconderHistEmascara(w);
    if (!histVazioDesde) histVazioDesde = Date.now();
    if (Date.now() - histVazioDesde >= HIST_ESPERA_MS) {
      if (fecharHistorico(w)) {
        histClicada = true;
        restaurarMascaras();   // o Ext já remove a máscara ao fechar; isso é só garantia
        console.log("[IDS-qtd] histórico GERAL (Insumo vazio): fechado" + (EVITAR_ABRIR_HISTORICO ? " sem aparecer" : ""));
      }
    }
  }

  // Observer: pega a janela no exato momento em que o IDS a insere, antes de pintar na tela.
  try {
    const obsHist = new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          let w = ehJanelaHist(n) ? n : (n.querySelector ? [...n.querySelectorAll(".x-window")].find(ehJanelaHist) : null);
          if (!w) continue;
          if (w.dataset.idsManual === "1") continue;   // janela manual: não encosta
          // esconde JÁ (janela + máscara escura) se o Insumo ainda estiver vazio, pra geral não chegar a aparecer
          // (mas NÃO esconde se você acabou de clicar no botão Histórico: aí é consulta proposital)
          const pedidaManual = (Date.now() - histPedidaManual) < JANELA_MANUAL_MS;
          if (!pedidaManual && EVITAR_ABRIR_HISTORICO && FECHAR_HISTORICO_GERAL && !AUTO_FECHAR_HISTORICO && insumoDoHistorico(w) === "") {
            esconderHistEmascara(w);
          }
          tratarJanelaHist(w);
        }
      }
    });
    obsHist.observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) { console.error("[IDS-qtd] observer histórico falhou:", e); }

  // Loop de apoio: confirma a decisão ao longo do tempo e devolve o foco quando a janela fecha.
  setInterval(() => {
    try {
      const w = janelaHistorico();
      if (w) {
        histAberta = true;
        tratarJanelaHist(w);
      } else if (histAberta) {                       // a janela acabou de fechar
        histAberta = false;
        histClicada = false;
        histVazioDesde = 0;
        restaurarMascaras();                         // garante que nenhuma máscara fique escondida/presa
        console.log("[IDS-qtd] histórico fechado: voltando ao campo do código");
        setTimeout(focarCodigo, 80);
        setTimeout(focarCodigo, 300);                // reforço caso o IDS mexa no foco depois
      }
    } catch (e) { console.error("[IDS-qtd] erro histórico:", e); }
  }, 120);

  // ===== Rede de segurança: item carregado + quantidade vazia por um tempo -> preenche sozinho =====
  // Só age quando o fluxo normal NÃO preencheu (evita o F5). Usa o código realmente bipado,
  // então acerta caixa/avulso igual ao normal. Nunca mexe em item já com quantidade (não atrapalha a soma).
  setInterval(() => {
    if (!AUTO_RECUPERAR) return;
    try {
      if (campoPorRotulo(RE_QTD_REQ)) { travadoDesde = 0; return; }   // transferência: tem a calculadora, não mexe
      const qtdCampo = campoPorRotulo(RE_QTD);
      const lote = campoPorRotulo(RE_LOTE);
      const cod = campoPorRotulo(RE_COD);
      if (!qtdCampo || !lote) { travadoDesde = 0; return; }
      const textoLote = lote.value || "";
      const codVal = cod ? (cod.value || "").trim() : "";
      const qtd = lerQtd();

      if (!textoLote) loteRecuperado = "";   // formulário sem item: libera recuperar o próximo

      // "travado" = item carregado (Lote preenchido), quantidade vazia, campo do código já limpo,
      // e ainda não recuperamos esse mesmo lote
      const travado = textoLote && !qtd && !codVal && textoLote !== loteRecuperado;
      if (!travado) { travadoDesde = 0; return; }

      if (!travadoDesde) { travadoDesde = Date.now(); return; }
      if (Date.now() - travadoDesde < RECUPERAR_APOS_MS) return;

      // só recupera com o código realmente bipado há pouco (acerta caixa/avulso; sem isso, não arrisca)
      const recente = ultimoCodigoBipado.codigo && (Date.now() - ultimoCodigoBipado.t) < 20000;
      if (!recente) { travadoDesde = 0; return; }

      const m = textoLote.match(/C\.B\.:\s*(\S+)/);
      const cbLote = m ? m[1] : null;
      const unidade = unidadeDoCodigo(ultimoCodigoBipado.codigo, cbLote);
      if (unidade === undefined) { travadoDesde = 0; return; }   // não está na tabela: não preenche

      preencher(qtdCampo, unidade);
      loteRecuperado = textoLote;
      travadoDesde = 0;
      preencherPrevisao();   // xaropes/gotas: mantém a previsão também na recuperação
      preencherNumeroReceita();   // nº da receita "1" p/ os listados, também na recuperação
      console.log("[IDS-qtd] RECUPERAÇÃO automática: quantidade preenchida sem F5 | código:", ultimoCodigoBipado.codigo,
                  "| C.B. do lote:", cbLote, "| quantidade:", unidade);
      setTimeout(() => { if (lerQtd() !== unidade) preencher(qtdCampo, unidade); }, CONFERE_MS);
    } catch (e) { /* ignora */ }
  }, 500);

  // ===== Avisos "igrowl" (notificações verdes de sucesso) que empilham no canto e cobrem os ícones =====
  // Pega QUALQUER elemento com "igrowl" na classe e remove a caixa inteira (o invólucro mais externo).
  // NÃO toca em janelas .x-window de verdade.
  const SUPRIMIR_AVISOS = true;
  const AVISO_VIDA_MS = 700;      // tempo na tela antes do script tirar (piscadinha p/ você ver o "sucesso")

  // dado um elemento com "igrowl" na classe, sobe até o invólucro mais externo que ainda tem "igrowl"
  function caixaIgrowl(el) {
    let top = el, p = el.parentElement;
    while (p && typeof p.className === "string" && /igrowl/i.test(p.className)) { top = p; p = p.parentElement; }
    return top;
  }

  setInterval(() => {
    if (!SUPRIMIR_AVISOS) return;
    try {
      const encontrados = [...document.querySelectorAll('[class*="igrowl"]')].filter(a => a.offsetParent !== null);
      if (!encontrados.length) return;
      const caixas = [...new Set(encontrados.map(caixaIgrowl))];   // dedup: uma entrada por notificação
      const agora = Date.now();
      caixas.forEach(a => { if (!a.dataset.idsVisto) a.dataset.idsVisto = String(agora); });
      const maisNovo = caixas[caixas.length - 1];
      caixas.forEach(a => {
        const idade = agora - Number(a.dataset.idsVisto);
        // tira os antigos quando empilham (mantém só o mais novo) e qualquer um após a vida curta
        if ((caixas.length > 1 && a !== maisNovo) || idade >= AVISO_VIDA_MS) {
          try { a.remove(); } catch (e) { /* ignora */ }
        }
      });
    } catch (e) { /* ignora */ }
  }, 250);

  // ===================================================================================
  // ===== TELEFONE NO COMPROVANTE (bloco ISOLADO — não toca em bip/soma/calc/histórico) =====
  // Carimba um telefone no topo do comprovante (PDF) antes de imprimir.
  // TUDO protegido: se a biblioteca (pdf-lib do @require) não carregar, este bloco é
  // simplesmente PULADO e todo o resto do script continua 100%.
  try {
    // --------- AJUSTE AQUI ---------
    const TEL_TEXTO = "Farmácia: (14) 3662-8442";   // <-- troque pelo número real
    const TEL_TOPO  = 18;   // distância do topo (pts); se a térmica cortar, aumente (24, 30...)
    const TEL_FONTE = 10;
    const TEL_LARG_MAX = 300;  // só carimba páginas MAIS ESTREITAS que isso (o comprovante tem ~224).
                               // As ETIQUETAS são bem mais largas -> não recebem o telefone.
    // -------------------------------
    const TEL_RE_PDF = /\/Relatorios\/[^"']*\.pdf/i;
    const telBlobs = [];

    // Carimba SÓ se o PDF for o comprovante (recibo estreito e em pé). Senão devolve null (não mexe).
    async function telCarimbarSeComprovante(bytes) {
      const { PDFDocument, StandardFonts, rgb } = PDFLib;
      const doc = await PDFDocument.load(bytes);
      const page = doc.getPages()[0];
      const { width, height } = page.getSize();
      // comprovante = estreito (largura < TEL_LARG_MAX) e em pé (altura > largura).
      // etiquetas e outros relatórios são largos -> não carimba.
      if (!(width < TEL_LARG_MAX && height > width)) return null;
      const font = await doc.embedFont(StandardFonts.HelveticaBold);
      const larg = font.widthOfTextAtSize(TEL_TEXTO, TEL_FONTE);
      page.drawText(TEL_TEXTO, { x: (width - larg) / 2, y: height - TEL_TOPO, size: TEL_FONTE, font: font, color: rgb(0, 0, 0) });
      return await doc.save();
    }
    async function telTratar(f, src) {
      try {
        const resp = await fetch(src, { credentials: "include", cache: "no-store" });
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        const novo = await telCarimbarSeComprovante(await resp.arrayBuffer());
        if (!novo) { console.log("[IDS-tel] não é comprovante (ex.: etiquetas) — não carimba"); return; }
        const url = URL.createObjectURL(new Blob([novo], { type: "application/pdf" }));
        f.src = url; telBlobs.push({ url: url, f: f });
        console.log("[IDS-tel] telefone carimbado no comprovante");
      } catch (e) {
        console.warn("[IDS-tel] não carimbou (comprovante segue normal):", e && e.message ? e.message : e);
      }
    }

    if (typeof PDFLib !== "undefined") {
      console.log("[IDS-tel] ativo (pdf-lib carregado)");
      setInterval(function () {
        try {
          const frames = document.querySelectorAll("iframe");
          for (let k = 0; k < frames.length; k++) {
            const f = frames[k], src = f.src || "";
            if (!TEL_RE_PDF.test(src)) continue;      // só PDF de relatório (blob já carimbado não casa)
            if (f.dataset.telSrc === src) continue;   // esse PDF já foi decidido nesse iframe (carimbado OU pulado)
            f.dataset.telSrc = src;
            telTratar(f, src);
          }
          // libera da memória os PDFs que já saíram da tela
          for (let i = telBlobs.length - 1; i >= 0; i--) {
            const b = telBlobs[i];
            if (!b.f.isConnected || b.f.src !== b.url) {
              try { URL.revokeObjectURL(b.url); } catch (e) { /* ignora */ }
              telBlobs.splice(i, 1);
            }
          }
        } catch (e) { /* ignora */ }
      }, 400);
    } else {
      console.warn("[IDS-tel] pdf-lib não carregou — telefone desativado (o resto do script segue normal)");
    }
  } catch (e) { console.warn("[IDS-tel] bloco do telefone falhou (o resto segue normal):", e); }

  // ===================================================================================
  // ===== CONTADOR DE ATENDIMENTOS (bloco ISOLADO — não toca em bip/soma/calc/histórico) =====
  // Botão que aparece SÓ na tela "Saídas de Insumos" e conta quantas linhas têm paciente
  // (ignora as linhas sem "Nome do Usuário", ex.: movimentos do almoxarifado), em TODAS as
  // páginas de uma vez — sem precisar virar página. Tudo protegido em try/catch: se algo
  // falhar, o botão só avisa e o resto do script continua 100%.
  try {
    const CT_RE_USUARIO = /Nome do Usu.rio/i;   // coluna do paciente
    const CT_RE_DATA     = /Data da Sa.da/i;     // confirma que é a grade certa

    // acha a grade de resultados de "Saídas de Insumos" (a que tem as colunas acima)
    function ctAcharGrid() {
      if (!window.Ext || !Ext.ComponentQuery) return null;
      let grids;
      try { grids = Ext.ComponentQuery.query("gridpanel"); } catch (e) { return null; }
      let visivel = null, qualquer = null;
      for (const g of grids) {
        let cols = [];
        try { cols = g.getColumns ? g.getColumns() : []; } catch (e) { continue; }
        const temUsuario = cols.some(c => CT_RE_USUARIO.test(c.text || ""));
        const temData    = cols.some(c => CT_RE_DATA.test(c.text || ""));
        if (!temUsuario || !temData) continue;
        qualquer = qualquer || g;
        let vis = false;
        try { vis = g.isVisible ? g.isVisible(true) : false; } catch (e) {}
        if (vis && !visivel) visivel = g;
      }
      return visivel || qualquer;
    }

    // true = a aba "Saídas de Insumos" é a ativa | false = existe mas não é a ativa (ou foi fechada)
    // null = não deu para saber pelas abas (aí cai no detector pela grade)
    const CT_RE_TELA = /Sa.das de Insumos/i;
    function ctTelaSaidasAtiva() {
      try {
        if (!(window.Ext && Ext.ComponentQuery)) return null;
        const tps = Ext.ComponentQuery.query("tabpanel");
        for (const tp of tps) {
          const tabs = (tp.items && tp.items.items) ? tp.items.items : [];
          const temSaidas = tabs.some(t => CT_RE_TELA.test(t.title || ""));
          if (!temSaidas) continue;                 // esse tabpanel não é o das telas abertas
          let ativa = null;
          try { ativa = tp.getActiveTab ? tp.getActiveTab() : null; } catch (e) {}
          return !!(ativa && CT_RE_TELA.test(ativa.title || ""));
        }
        return false;   // nenhuma aba "Saídas de Insumos" aberta
      } catch (e) { return null; }
    }

    function ctDataIndex(grid, regex) {
      let cols = [];
      try { cols = grid.getColumns ? grid.getColumns() : []; } catch (e) {}
      const c = cols.find(c => regex.test(c.text || ""));
      return c ? c.dataIndex : null;
    }

    // conta uma lista de registros: total, quantas têm paciente e quantos pacientes distintos
    function ctContarRegistros(records, di, totalInformado) {
      let com = 0; const nomes = {};
      records.forEach(function (r) {
        let v = null;
        try { v = di ? r.get(di) : null; } catch (e) {}
        const s = (v == null ? "" : String(v)).trim();
        if (s) { com++; nomes[s.toUpperCase()] = 1; }
      });
      return {
        total: totalInformado || records.length,
        linhas: records.length,
        comPaciente: com,
        distintos: Object.keys(nomes).length,
        di: di
      };
    }

    // obtém TODOS os registros (todas as páginas) e devolve a contagem via callback(err, res)
    function ctContarTudo(grid, cb) {
      let store;
      try { store = grid.getStore(); } catch (e) { return cb(new Error("sem store")); }
      if (!store) return cb(new Error("sem store"));
      const di = ctDataIndex(grid, CT_RE_USUARIO);
      let total = 0;
      try { total = store.getTotalCount ? store.getTotalCount() : store.getCount(); } catch (e) {}
      let carregados = 0;
      try { carregados = store.getCount(); } catch (e) {}
      console.log("[IDS-cont] grade achada | total informado:", total, "| carregados no store:", carregados, "| coluna paciente:", di);

      // CASO 1: o store já tem tudo (paginação em memória) -> conta direto
      if (total > 0 && carregados >= total) {
        let regs = [];
        try { regs = store.getRange(); } catch (e) {}
        return cb(null, ctContarRegistros(regs, di, total));
      }

      // CASO 2: paginação no servidor -> carrega tudo num store CLONE (não mexe no grid visível)
      try {
        const proxyOrig = store.getProxy();
        const clone = Ext.create("Ext.data.Store", {
          model: store.getModel(),
          proxy: Ext.create(proxyOrig.$className, Ext.apply({}, proxyOrig.getInitialConfig()))
        });
        const pc = clone.getProxy();
        try { if (proxyOrig.getUrl && pc.setUrl) pc.setUrl(proxyOrig.getUrl()); } catch (e) {}
        try { if (proxyOrig.getExtraParams && pc.setExtraParams) pc.setExtraParams(Ext.apply({}, proxyOrig.getExtraParams())); } catch (e) {}
        try { clone.getSorters().add(store.getSorters().getRange()); } catch (e) {}
        try { clone.getFilters().add(store.getFilters().getRange()); } catch (e) {}
        const limite = total > 0 ? total : 100000;
        console.log("[IDS-cont] store paginado no servidor: carregando todas as páginas num clone (limite", limite + ")");
        clone.load({
          start: 0,
          limit: limite,
          params: { start: 0, limit: limite },
          callback: function (records, op, success) {
            if (!success) {
              console.warn("[IDS-cont] falha ao carregar todas as páginas pelo clone");
              try { clone.destroy(); } catch (e) {}
              return cb(new Error("não consegui carregar todas as páginas"));
            }
            const regs = (records && records.length) ? records : (function () { try { return clone.getRange(); } catch (e) { return []; } })();
            const res = ctContarRegistros(regs, di, regs.length);
            try { clone.destroy(); } catch (e) {}
            cb(null, res);
          }
        });
      } catch (e) {
        cb(e);
      }
    }

    // CONTA EM SEGUNDO PLANO: carrega os dados de hoje numa cópia (clone) e conta,
    // SEM rodar a pesquisa na tela, SEM mexer na grade/seleção/Manutenção. cb(err, res).
    // Tenta vários formatos de data até um retornar registros (o servidor pode esperar
    // dd/mm/aaaa, aaaa-mm-dd, objeto Data, com ou sem operador).
    function ctContarHojeBackground(grid, cb) {
      let store;
      try { store = grid.getStore(); } catch (e) { return cb(new Error("sem store")); }
      if (!store || !window.Ext) return cb(new Error("sem store/Ext"));
      const di = ctDataIndex(grid, CT_RE_USUARIO);
      const diData = ctDataIndex(grid, CT_RE_DATA);
      const hoje = dataHojeBR();
      const d = new Date();
      const pad = n => String(n).padStart(2, "0");
      const iso = d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());

      // cria um clone novo (store isolado) a cada tentativa
      function criarClone() {
        const proxyOrig = store.getProxy();
        const c = Ext.create("Ext.data.Store", {
          model: store.getModel(),
          proxy: Ext.create(proxyOrig.$className, Ext.apply({}, proxyOrig.getInitialConfig()))
        });
        const pc = c.getProxy();
        try { if (proxyOrig.getUrl && pc.setUrl) pc.setUrl(proxyOrig.getUrl()); } catch (e) {}
        try { if (proxyOrig.getExtraParams && pc.setExtraParams) pc.setExtraParams(Ext.apply({}, proxyOrig.getExtraParams())); } catch (e) {}
        try { c.getSorters().add(store.getSorters().getRange()); } catch (e) {}
        return c;
      }

      // monta a lista de filtros a tentar (cada item é um array de Ext.util.Filter + um rótulo p/ log)
      const candidatos = [];
      // (a) copiar o filtro de data que já está no store real (melhor, formato exato do IDS)
      try {
        const fs = store.getFilters ? store.getFilters().getRange() : [];
        let temData = false;
        const copia = fs.map(function (f) {
          const prop = f.getProperty ? f.getProperty() : f.property;
          const op   = f.getOperator ? f.getOperator() : f.operator;
          let v = f.getValue ? f.getValue() : f.value;
          const ehData = (v instanceof Date) || /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(String(v == null ? "" : v).trim());
          if (ehData) { v = (v instanceof Date) ? new Date() : hoje; temData = true; }
          return new Ext.util.Filter({ property: prop, operator: op, value: v });
        });
        if (temData) candidatos.push({ rotulo: "copia do store (data->hoje)", filtros: copia });
      } catch (e) { console.warn("[IDS-cont] (bg) copiar filtros falhou:", e); }
      // (b) construir pela coluna "Data da Saída", em vários formatos
      if (diData) {
        candidatos.push({ rotulo: "coluna eq dd/mm/aaaa", filtros: [new Ext.util.Filter({ property: diData, operator: "eq", value: hoje })] });
        candidatos.push({ rotulo: "coluna eq aaaa-mm-dd", filtros: [new Ext.util.Filter({ property: diData, operator: "eq", value: iso })] });
        candidatos.push({ rotulo: "coluna eq Date",        filtros: [new Ext.util.Filter({ property: diData, operator: "eq", value: d })] });
        candidatos.push({ rotulo: "coluna sem-op dd/mm/aaaa", filtros: [new Ext.util.Filter({ property: diData, value: hoje })] });
        candidatos.push({ rotulo: "coluna sem-op aaaa-mm-dd", filtros: [new Ext.util.Filter({ property: diData, value: iso })] });
      }
      console.log("[IDS-cont] (bg) di paciente:", di, "| di data:", diData, "| tentativas:", candidatos.length);
      if (!candidatos.length) return cb(new Error("sem como filtrar em segundo plano"));

      tentar(0, null);
      function tentar(i, ultimoRes) {
        if (i >= candidatos.length) {
          // nenhum retornou registros: devolve o último (provavelmente 0) p/ a UI, mas sem erro
          return cb(null, ultimoRes || { total: 0, linhas: 0, comPaciente: 0, distintos: 0, di: di });
        }
        const clone = criarClone();
        try { clone.getFilters().add(candidatos[i].filtros); } catch (e) {}
        let acabou = false;
        clone.load({
          start: 0, limit: 100000, params: { start: 0, limit: 100000 },
          callback: function (records, op, success) {
            if (acabou) return; acabou = true;
            const n = (records && records.length) || 0;
            console.log("[IDS-cont] (bg) tentativa", i, "[" + candidatos[i].rotulo + "] -> registros:", n, success ? "" : "(falhou)");
            if (success && n > 0) {
              const res = ctContarRegistros(records, di, records.length);
              try { clone.destroy(); } catch (e) {}
              return cb(null, res);
            }
            const resVazio = success ? { total: 0, linhas: 0, comPaciente: 0, distintos: 0, di: di } : ultimoRes;
            try { clone.destroy(); } catch (e) {}
            tentar(i + 1, resVazio);
          }
        });
      }
    }

    // acha o campo "Filtro:" da barra de pesquisa (onde se digita a data)
    function ctCampoFiltro() {
      const lbl = [...document.querySelectorAll("label")]
        .filter(l => l.offsetParent !== null)
        .find(l => /^Filtro:?$/i.test((l.textContent || "").trim().replace(/\s+/g, " ")));
      if (lbl && lbl.getAttribute("for")) {
        const c = document.getElementById(lbl.getAttribute("for"));
        if (c) return c;
      }
      return null;
    }

    // clica no botão de pesquisa (lupa) da barra do Filtro. NUNCA clica no "+".
    function ctClicarPesquisar(campoRef) {
      if (!(window.Ext && Ext.ComponentQuery)) return false;
      let tb = null;
      try {
        const cmp = campoRef && campoRef.dataset ? Ext.getCmp(campoRef.dataset.componentid) : null;
        if (cmp && cmp.up) tb = cmp.up("toolbar") || cmp.up("fieldcontainer") || cmp.up("panel");
      } catch (e) {}
      let btns = [];
      try { btns = (tb && tb.query) ? tb.query("button") : []; } catch (e) {}
      if (!btns.length) { try { btns = Ext.ComponentQuery.query("button"); } catch (e) { return false; } }

      const texto = b => ((b.iconCls || "") + " " + (b.tooltip || "") + " " + (b.text || "") + " " + (b.glyph || "")).toString();
      try { console.log("[IDS-cont] botões no escopo da pesquisa:", btns.slice(0, 12).map(texto)); } catch (e) {}

      const ehAdd   = b => /add|plus|incluir|novo|mais|\+/i.test(texto(b));
      const ehBusca = b => /search|find|magnif|lupa|pesquis|filtr/i.test(texto(b));

      let alvo = btns.find(ehBusca);
      if (!alvo) alvo = btns.find(b => !ehAdd(b));   // qualquer botão que não seja o "+"
      if (!alvo) return false;

      try { console.log("[IDS-cont] clicando botão de pesquisa:", texto(alvo).trim()); } catch (e) {}
      try { if (typeof alvo.fireHandler === "function") { alvo.fireHandler(); return true; } } catch (e) {}
      try { if (typeof alvo.handler === "function") { alvo.handler.call(alvo.scope || alvo, alvo); return true; } } catch (e) {}
      try { if (alvo.el && alvo.el.dom) { alvo.el.dom.click(); return true; } } catch (e) {}
      return false;
    }

    // ativa a aba "Pesquisa" (para não recarregar a lista estando na "Manutenção" de alguém)
    function ctAtivarAbaPesquisa() {
      try {
        if (window.Ext && Ext.ComponentQuery) {
          const tps = Ext.ComponentQuery.query("tabpanel");
          for (const tp of tps) {
            const tabs = (tp.items && tp.items.items) ? tp.items.items : [];
            const alvo = tabs.find(t => /^\s*Pesquisa\s*$/i.test((t.title || "")));
            if (alvo) {
              try { if (tp.getActiveTab && tp.getActiveTab() === alvo) return true; } catch (e) {}
              try { tp.setActiveTab(alvo); return true; } catch (e) {}
            }
          }
        }
      } catch (e) {}
      // plano B: clica no rótulo da aba "Pesquisa"
      try {
        const tab = [...document.querySelectorAll(".x-tab, .x-tab-inner, span")]
          .find(el => el.offsetParent !== null && /^\s*Pesquisa\s*$/i.test((el.textContent || "").trim()));
        if (tab) { (tab.closest(".x-tab") || tab).click(); return true; }
      } catch (e) {}
      return false;
    }

    // ---- ajuste do "Campos" para Data da Saída ----
    function ctCombosPesquisa() {
      let combos = [];
      try { combos = Ext.ComponentQuery.query("combobox"); } catch (e) {}
      return combos;
    }
    // acha, entre os combos, aquele cuja lista de opções contém um texto (ex.: "Data da Saída" = combo Campos)
    function ctComboComOpcao(combos, regex) {
      for (const c of combos) {
        try {
          const store = c.getStore && c.getStore();
          const df = c.displayField || "text";
          let tem = false;
          if (store && store.each) store.each(function (r) { if (!tem && regex.test(String(r.get(df) == null ? "" : r.get(df)))) tem = true; });
          if (tem) return c;
        } catch (e) {}
      }
      return null;
    }
    // seleciona no combo a opção cujo texto bate com regex; dispara 'select' p/ o IDS reconfigurar o Filtro
    function ctSetCombo(combo, regex) {
      try {
        const store = combo.getStore && combo.getStore();
        const df = combo.displayField || "text";
        const vf = combo.valueField || "value";
        let rec = null;
        if (store && store.each) store.each(function (r) { if (!rec && regex.test(String(r.get(df) == null ? "" : r.get(df)))) rec = r; });
        if (!rec) return false;
        try { if (combo.getValue && combo.getValue() === rec.get(vf)) return true; } catch (e) {}   // já selecionado
        combo.setValue(rec.get(vf));
        try { if (combo.fireEvent) combo.fireEvent("select", combo, [rec]); } catch (e) {}
        try { if (combo.checkChange) combo.checkChange(); } catch (e) {}
        return true;
      } catch (e) { return false; }
    }
    // garante Campos = "Data da Saída". Devolve true se achou o combo de Campos.
    function ctPrepararCamposData() {
      const combos = ctCombosPesquisa();
      console.log("[IDS-cont] combos encontrados:", combos.length);
      const campos = ctComboComOpcao(combos, /Data da Sa.da/i);
      console.log("[IDS-cont] combo Campos achado:", !!campos,
                  campos ? ("| valor atual: " + (campos.getValue ? campos.getValue() : "?")) : "");
      if (campos) {
        const ok = ctSetCombo(campos, /^\s*Data da Sa.da\s*$/i);
        console.log("[IDS-cont] Campos -> Data da Saída:", ok, "| valor agora:", campos.getValue ? campos.getValue() : "?");
      }
      return !!campos;
    }

    // depois de mudar o Campos (que pode recriar operador/Filtro): garante operador = Igual, escreve hoje e pesquisa
    function ctFinalizarPesquisaData(hoje) {
      try {
        const combos = ctCombosPesquisa();
        const oper = ctComboComOpcao(combos, /^\s*Igual\s*$/i);
        if (oper) { ctSetCombo(oper, /^\s*Igual\s*$/i); console.log("[IDS-cont] operador ajustado para Igual"); }
        else console.log("[IDS-cont] combo de operador (Igual) não encontrado");
      } catch (e) { console.warn("[IDS-cont] ajuste do operador falhou:", e); }
      ctPreencherFiltroEPesquisar(hoje);
    }

    // escreve a data (hoje) no campo "Filtro:"
    function ctSetValorFiltro(campo, hoje) {
      const cmp = window.Ext && campo.dataset ? Ext.getCmp(campo.dataset.componentid) : null;
      if (cmp && cmp.setValue) {
        const ehData = /date/i.test(cmp.xtype || "") || !!cmp.format;
        cmp.setValue(ehData ? new Date() : hoje);
        if (cmp.checkChange) cmp.checkChange();
      } else {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(campo, hoje);
        campo.dispatchEvent(new Event("input", { bubbles: true }));
        campo.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
    // preenche o Filtro com hoje e dispara a pesquisa (lupa + Enter)
    function ctPreencherFiltroEPesquisar(hoje) {
      const campo = ctCampoFiltro();
      if (!campo) { console.warn("[IDS-cont] campo Filtro não encontrado"); return false; }
      ctSetValorFiltro(campo, hoje);
      ctClicarPesquisar(campo);
      campo.focus();
      ["keydown", "keypress", "keyup"].forEach(t =>
        campo.dispatchEvent(new KeyboardEvent(t, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true })));
      console.log("[IDS-cont] Filtro preenchido com", hoje, "e pesquisa disparada");
      return true;
    }

    // dispara a pesquisa por DATA DA SAÍDA = hoje (ajustando o Campos se preciso). true se disparou algo.
    function ctDispararPesquisaHoje(grid) {
      const hoje = dataHojeBR();   // data atual (reaproveitada do bip)

      // CAMINHO PRINCIPAL: ajusta Campos -> Data da Saída e operador -> Igual, escreve hoje no Filtro e pesquisa.
      try {
        if (ctPrepararCamposData()) {
          // mudar o Campos pode recriar o operador/Filtro: espera um tico e então ajusta Igual, preenche e pesquisa
          setTimeout(function () { try { ctFinalizarPesquisaData(hoje); } catch (e) { console.warn("[IDS-cont] erro ao pesquisar:", e); } }, 350);
          return true;
        }
      } catch (e) { console.warn("[IDS-cont] caminho principal (ajustar Campos) falhou:", e); }

      // FALLBACK 1: atualizar o filtro de data que já está no store e recarregar.
      try {
        const store = grid.getStore();
        const fs = store && store.getFilters ? store.getFilters() : null;
        let achou = false;
        if (fs && fs.each) {
          fs.each(function (f) {
            let v = f.getValue ? f.getValue() : f.value;
            const ehData = (v instanceof Date) || /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(String(v == null ? "" : v).trim());
            if (ehData) {
              const novo = (v instanceof Date) ? new Date() : hoje;
              try { if (f.setValue) f.setValue(novo); else f.value = novo; } catch (e) { try { f.value = novo; } catch (e2) {} }
              achou = true;
              console.log("[IDS-cont] (fallback) filtro de data do store atualizado para hoje:", hoje);
            }
          });
        }
        if (achou) { try { store.reload(); } catch (e) { try { store.load(); } catch (e2) {} } return true; }
      } catch (e) { console.warn("[IDS-cont] fallback 1 (store) falhou:", e); }

      // FALLBACK 2: só escreve no Filtro e pesquisa (sem mexer no Campos).
      try { if (ctPreencherFiltroEPesquisar(hoje)) return true; } catch (e) { console.warn("[IDS-cont] fallback 2 falhou:", e); }

      return false;
    }

    // pesquisa HOJE, ESPERA a lista realmente carregar (poll) e então conta
    function ctPesquisarHojeEContar(grid, cb) {
      // garante que estamos na aba "Pesquisa" antes de recarregar a lista;
      // sem isso, recarregar estando na "Manutenção" reabre a saída da 1ª pessoa.
      ctAtivarAbaPesquisa();

      // BLOQUEIA a seleção da 1ª linha durante a pesquisa: é essa seleção que carrega
      // a ficha da pessoa na Manutenção. Enquanto o veto está ativo, nada é selecionado.
      let sm = null, veto = null, vetoLiberado = false;
      try {
        sm = grid.getSelectionModel ? grid.getSelectionModel() : null;
        if (sm && sm.on) { veto = function () { return false; }; sm.on("beforeselect", veto); }
      } catch (e) {}
      function liberarSelecao() {
        if (vetoLiberado) return; vetoLiberado = true;
        try { if (sm && veto && sm.un) sm.un("beforeselect", veto); } catch (e) {}
      }
      setTimeout(liberarSelecao, 12000);   // trava de segurança: nunca deixa a seleção bloqueada demais

      setTimeout(function () {
        const disparou = ctDispararPesquisaHoje(grid);
        console.log("[IDS-cont] disparo da pesquisa de hoje:", disparou);

        let store = null;
        try { store = grid.getStore(); } catch (e) {}
        const t0 = Date.now();
        let contou = false;
        function contarUmaVez() {
          if (contou) return;
          contou = true;
          ctContarTudo(grid, function (err, res) {
            cb(err, res);
            // DIAGNÓSTICO (uma vez): mostra como a seleção/lista estão, p/ entender o que carrega a Manutenção
            try {
              const smD = grid.getSelectionModel ? grid.getSelectionModel() : null;
              const selAntes = smD && smD.getSelection ? smD.getSelection().length : "?";
              const st = grid.getStore ? grid.getStore() : null;
              const diU = ctDataIndex(grid, CT_RE_USUARIO);
              const r0 = st && st.getAt ? st.getAt(0) : null;
              console.log("[IDS-cont] DIAG selModel:", smD && smD.$className, "| deselectAll?", !!(smD && smD.deselectAll),
                          "| selecionados:", selAntes, "| store getAt(0):", (r0 && diU ? r0.get(diU) : "(vazio)"));
              // formato EXATO do filtro que a pesquisa da tela usou (p/ reproduzir no segundo plano)
              const fs = st && st.getFilters ? st.getFilters().getRange() : [];
              console.log("[IDS-cont] DIAG filtros do store:", fs.map(function (f) {
                const v = f.getValue ? f.getValue() : f.value;
                return { prop: f.getProperty ? f.getProperty() : f.property,
                         op: f.getOperator ? f.getOperator() : f.operator,
                         val: v, tipo: (v instanceof Date ? "Date" : typeof v) };
              }));
              const px = st && st.getProxy ? st.getProxy() : null;
              let epStr = "?";
              try { epStr = JSON.stringify(px && px.getExtraParams ? px.getExtraParams() : {}); } catch (e) { epStr = "(não serializou)"; }
              console.log("[IDS-cont] DIAG proxy url:", px && px.getUrl ? px.getUrl() : "?",
                          "| filterParam:", px && px.getFilterParam ? px.getFilterParam() : "?");
              console.log("[IDS-cont] DIAG extraParams:", epStr);
            } catch (e) { console.warn("[IDS-cont] DIAG falhou:", e); }

            // limpa qualquer seleção e mantém você na aba Pesquisa; depois libera a seleção normal
            function limpar() {
              try {
                if (sm) {
                  if (sm.deselectAll) sm.deselectAll();
                  if (sm.clearSelections) sm.clearSelections();
                  if (sm.setSelection) sm.setSelection([]);
                }
                const v = grid.getView ? grid.getView() : null;
                if (v && v.getSelectionModel && v.getSelectionModel().deselectAll) v.getSelectionModel().deselectAll();
              } catch (e) {}
              ctAtivarAbaPesquisa();
            }
            limpar();
            setTimeout(limpar, 500);
            setTimeout(function () {
              limpar();
              try {
                const smD = grid.getSelectionModel ? grid.getSelectionModel() : null;
                console.log("[IDS-cont] DIAG após limpar, selecionados:", smD && smD.getSelection ? smD.getSelection().length : "?");
              } catch (e) {}
              liberarSelecao();
            }, 1300);
          });
        }

        // espera até a lista parar de carregar E ter resultado (ou estourar o tempo)
        const iv = setInterval(function () {
          let carregando = false, total = 0;
          try { carregando = store && store.isLoading ? store.isLoading() : false; } catch (e) {}
          try { total = store ? (store.getTotalCount ? store.getTotalCount() : store.getCount()) : 0; } catch (e) {}
          const tempo = Date.now() - t0;
          if (!carregando && total > 0) { clearInterval(iv); contarUmaVez(); return; }   // carregou com resultado
          if (tempo > 7000) { clearInterval(iv); contarUmaVez(); return; }                // desiste: conta o que houver (pode ser 0)
        }, 300);
      }, 300);   // tempo p/ a aba Pesquisa aparecer antes de pesquisar
    }

    // ---- interface: botão + caixinha de resultado ----
    const ctBtn = document.createElement("button");
    ctBtn.type = "button";
    ctBtn.textContent = "Atendimentos de hoje";
    ctBtn.style.cssText = "position:fixed;bottom:34px;right:14px;z-index:2147483000;display:none;" +
      "padding:8px 14px;border:0;border-radius:8px;background:#2e7d32;color:#fff;" +
      "font:bold 13px Arial;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.4)";
    document.body.appendChild(ctBtn);

    const ctCaixa = document.createElement("div");
    ctCaixa.style.cssText = "position:fixed;bottom:74px;right:14px;z-index:2147483000;display:none;" +
      "padding:10px 14px;border-radius:8px;background:#1f2937;color:#fff;font:14px Arial;" +
      "box-shadow:0 2px 10px rgba(0,0,0,.5);min-width:200px;max-width:280px;line-height:1.5";
    document.body.appendChild(ctCaixa);

    function ctMostrarCaixa(html) {
      ctCaixa.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:4px">' +
          '<b>Atendimentos</b>' +
          '<span style="cursor:pointer;font-weight:bold;opacity:.7" data-ct-fechar="1">&times;</span>' +
        '</div>' + html;
      ctCaixa.style.display = "block";
      const x = ctCaixa.querySelector('[data-ct-fechar="1"]');
      if (x) x.onclick = function () { ctCaixa.style.display = "none"; };
    }

    let ctOcupado = false;
    ctBtn.addEventListener("click", function () {
      if (ctOcupado) return;
      const grid = ctAcharGrid();
      if (!grid) { ctMostrarCaixa('<span style="color:#ffcf99">Abra a tela de Saídas de Insumos primeiro.</span>'); return; }
      ctOcupado = true;
      ctBtn.textContent = "Contando...";
      ctBtn.style.background = "#555";

      function mostrar(err, res) {
        ctOcupado = false;
        ctBtn.textContent = "Atendimentos de hoje";
        ctBtn.style.background = "#2e7d32";
        if (err) {
          console.warn("[IDS-cont] erro ao contar:", err && err.message ? err.message : err);
          ctMostrarCaixa('<span style="color:#ff9b9b">Não consegui ler a lista.</span><br>' +
            '<span style="font-size:12px;opacity:.85">Tente de novo. (detalhe no console: F12)</span>');
          return;
        }
        console.log("[IDS-cont] resultado:", res);
        if (!res.di) {
          ctMostrarCaixa('<div style="font-size:30px;font-weight:bold;margin:2px 0">' + res.linhas + '</div>' +
            '<span style="font-size:12px;opacity:.85">linhas (não achei a coluna "Nome do Usuário")</span>');
          return;
        }
        ctMostrarCaixa(
          '<div style="font-size:34px;font-weight:bold;margin:2px 0;color:#7ee787">' + res.comPaciente + '</div>' +
          '<div style="font-size:12px;opacity:.9">atendimentos</div>'
        );
      }

      // pesquisa na tela (enche a data, mostra a lista) e conta
      ctPesquisarHojeEContar(grid, mostrar);
    });

    // mostra o botão só quando a grade de Saídas está na tela; esconde no resto (ex.: tela de bip)
    function ctDeveMostrar() {
      const ativa = ctTelaSaidasAtiva();
      if (ativa === true) return true;
      if (ativa === false) return false;
      return !!ctAcharGrid();   // não deu p/ saber pelas abas: usa o detector pela grade
    }
    setInterval(function () {
      try {
        const mostrar = ctDeveMostrar();
        ctBtn.style.display = mostrar ? "block" : "none";
        if (!mostrar) ctCaixa.style.display = "none";
        if (document.body && !ctBtn.isConnected) document.body.appendChild(ctBtn);
        if (document.body && !ctCaixa.isConnected) document.body.appendChild(ctCaixa);
      } catch (e) { /* ignora */ }
    }, 1000);

    console.log("[IDS-cont] contador de atendimentos ativo");
  } catch (e) { console.warn("[IDS-cont] bloco do contador falhou (o resto segue normal):", e); }

})();
