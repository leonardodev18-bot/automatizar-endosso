const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const pdfParse = require("pdf-parse");
const PizZip = require("pizzip");
const Docxtemplater = require("docxtemplater");
const { GoogleGenAI, Type } = require("@google/genai");

const TEMPLATES_DIR = path.join(__dirname, "..", "templates");

const MAPA_TEMPLATES = {
  inclusao: {
    rotulo: "Inclusão",
    arquivos: ["inclusao.pptx", "PCOM_ENDOSSO_TEMPLATE.pptx"],
  },
  substituicao: {
    rotulo: "Substituição",
    arquivos: ["substituicao.pptx", "PCOM_ENDOSSO_-SUBS_TEMPLATE.pptx"],
  },
  exclusao: {
    rotulo: "Exclusão",
    arquivos: ["exclusao.pptx", "PCOM_ENDOSSO_-EXCLUSÃO_TEMPLATE.pptx"],
  },
};

const CAMPOS_COBERTURAS = [
  "DANOS_MATERIAIS",
  "DANOS_CORPORAIS",
  "DANOS_MORAIS",
  "APP_MORTE",
  "APP_INVALIDEZ",
  "GARANTIA_0KM",
  "ASSISTENCIA_24H",
  "VIDROS",
  "CARRO_RESERVA",
  "BLINDAGEM",
  "FRANQUIA_BLINDAGEM",
];

// Cache em memória (últimos 30 PDFs) e controle de modelos em runtime
const MAX_CACHE_PDF = 30;
const MAX_CACHE_PPTX = 20;
const cacheExtracao = new Map();
const cacheNomePorSegurado = new Map();
const cachePptxGerados = new Map();
const modelosIndisponiveis = new Set();
const modelosSemThinkingConfig = new Set();

function isRequisicaoLocal(req) {
  if (process.env.RENDER) return false;
  const host = String(req?.hostname || "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function salvarPptxGeradoEmMemoria(buffer, nomeBasePptx) {
  const id = crypto.randomBytes(12).toString("hex");
  if (cachePptxGerados.size >= MAX_CACHE_PPTX) {
    const primeira = cachePptxGerados.keys().next().value;
    cachePptxGerados.delete(primeira);
  }
  cachePptxGerados.set(id, {
    buffer,
    nomeBasePptx: sanitizarTrechoNomeArquivo(nomeBasePptx) || "PCOM_ENDOSSO",
    criadoEm: Date.now(),
  });
  return id;
}

function construirBufferPowerPoint(dadosPcom, tipoNormalizado) {
  const tipoAdicionalNormalizado = normalizarTipoAdicional(
    dadosPcom.TIPO_ADICIONAL
  );
  const camposRender = { ...dadosPcom };
  camposRender.CASCO = formatarCasco(camposRender.CASCO);
  const semCasco = isSemCascoRCF(camposRender.CASCO);
  aplicarFormatacaoCoberturas(camposRender);

  const listaBruta = Array.isArray(camposRender.itens)
    ? camposRender.itens
    : camposRender.itens && typeof camposRender.itens === "object"
      ? Object.values(camposRender.itens)
      : [criarItemVazio()];

  const listaItens = listaBruta.map((item) =>
    normalizarItem(item, item.MOTIVO, semCasco)
  );

  if (possuiItemZeroKm(listaItens)) {
    camposRender.GARANTIA_0KM = "90 dias";
  }

  const pptxBuffer = carregarTemplateBuffer(tipoNormalizado);
  const zip = new PizZip(pptxBuffer);

  garantirLoopItensNoSlide(zip);
  atualizarCabecalhoAdicionalNoSlide(zip, tipoAdicionalNormalizado);
  const metricasAntes = obterMetricasTabelaDadosItem(zip);

  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    delimiters: { start: "{{", end: "}}" },
    nullGetter() {
      return "";
    },
  });

  doc.render({
    ...camposRender,
    itens: listaItens,
  });

  const zipRenderizado = doc.getZip();
  ajustarPosicaoElementosAbaixo(zipRenderizado, metricasAntes);

  return zipRenderizado.generate({
    type: "nodebuffer",
    compression: "DEFLATE",
  });
}

function salvarArquivoLocalDisponivel(pastaDestino, nomeBaseSemExt) {
  const baseLimpa =
    sanitizarTrechoNomeArquivo(nomeBaseSemExt) || "PCOM_ENDOSSO";
  for (let tentativa = 1; tentativa <= 30; tentativa++) {
    const sufixo = tentativa === 1 ? "" : ` (${tentativa})`;
    const candidato = path.join(pastaDestino, `${baseLimpa}${sufixo}.pptx`);
    if (!fs.existsSync(candidato)) {
      return candidato;
    }
    try {
      // Testa se o arquivo existente não está bloqueado pelo PowerPoint
      const fd = fs.openSync(candidato, "r+");
      fs.closeSync(fd);
      return candidato;
    } catch (_) {
      // Arquivo aberto/bloqueado no Windows -> tenta próximo sufixo
    }
  }
  return path.join(pastaDestino, `${baseLimpa}_${Date.now()}.pptx`);
}

function abrirArquivoNoSistemaOperacional(caminhoArquivo) {
  return new Promise((resolve, reject) => {
    if (process.platform === "win32") {
      execFile(
        "cmd.exe",
        ["/c", "start", "", caminhoArquivo],
        { windowsHide: true },
        (err) => (err ? reject(err) : resolve())
      );
    } else if (process.platform === "darwin") {
      execFile("open", [caminhoArquivo], (err) =>
        err ? reject(err) : resolve()
      );
    } else {
      execFile("xdg-open", [caminhoArquivo], (err) =>
        err ? reject(err) : resolve()
      );
    }
  });
}

function calcularHashBuffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function salvarNoCache(chave, dados) {
  if (cacheExtracao.size >= MAX_CACHE_PDF) {
    const primeiraChave = cacheExtracao.keys().next().value;
    cacheExtracao.delete(primeiraChave);
  }
  cacheExtracao.set(chave, JSON.parse(JSON.stringify(dados)));
}

function salvarNomeCacheSegurado(segurado, metadadosNome) {
  const chave = String(segurado || "").trim().toUpperCase();
  if (!chave || chave === "-") return;
  if (cacheNomePorSegurado.size >= MAX_CACHE_PDF) {
    const primeira = cacheNomePorSegurado.keys().next().value;
    cacheNomePorSegurado.delete(primeira);
  }
  cacheNomePorSegurado.set(chave, { ...metadadosNome });
}

function decodificarNomeOriginalMulter(nomeBruto) {
  const str = String(nomeBruto || "").trim();
  if (!str) return "";
  if (/Ã[\x80-\xBF]|Â[\x80-\xBF]/.test(str)) {
    try {
      const convertido = Buffer.from(str, "latin1").toString("utf8");
      if (!convertido.includes("\uFFFD")) {
        return convertido;
      }
    } catch (_) {}
  }
  return str;
}

function sanitizarTrechoNomeArquivo(texto) {
  return String(texto || "")
    .replace(/\.pptx$/i, "")
    .replace(/\.pdf$/i, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "");
}

function extrairMetadadosNomeCalculo(
  nomeArquivoPdf,
  seguradoFallback,
  tipoNormalizado
) {
  const limpo = String(nomeArquivoPdf || "")
    .trim()
    .replace(/\.pdf$/i, "")
    .trim();

  let seguradoArquivo = "";
  let movArquivo = "";

  // Padrão esperado do PDF: NOME DO SEGURADO_CALCULO_MOV (aceita CÁLCULO, _ ou -)
  let match = limpo.match(
    /^(.*?)\s*[_\-]\s*C[AÁÀÂÃ]LCULO\s*[_\-]\s*(.+)$/i
  );
  if (!match) {
    match = limpo.match(/^(.*?)\s+C[AÁÀÂÃ]LCULO\s+(.+)$/i);
  }

  if (match) {
    seguradoArquivo = sanitizarTrechoNomeArquivo(match[1]).toUpperCase();
    movArquivo = sanitizarTrechoNomeArquivo(match[2]).toUpperCase();
  } else {
    const matchSoSegurado = limpo.match(/^(.*?)\s*[_\-]\s*C[AÁÀÂÃ]LCULO$/i);
    const matchSoMov = limpo.match(/^C[AÁÀÂÃ]LCULO\s*[_\-]\s*(.+)$/i);

    if (matchSoSegurado) {
      seguradoArquivo = sanitizarTrechoNomeArquivo(
        matchSoSegurado[1]
      ).toUpperCase();
    } else if (matchSoMov) {
      movArquivo = sanitizarTrechoNomeArquivo(matchSoMov[1]).toUpperCase();
    }
  }

  const seguradoPdfLimpo =
    seguradoFallback && String(seguradoFallback).trim() !== "-"
      ? sanitizarTrechoNomeArquivo(seguradoFallback).toUpperCase()
      : "";

  const seguradoFinal = seguradoArquivo || seguradoPdfLimpo || "SEGURADO";
  const movFinal =
    movArquivo || String(tipoNormalizado || "inclusao").toUpperCase();

  return {
    ARQUIVO_CALCULO_ORIGEM: limpo,
    SEGURADO_ARQUIVO: seguradoArquivo,
    MOV_ARQUIVO: movArquivo,
    NOME_ARQUIVO_PPTX: `PCOM_ENDOSSO_${seguradoFinal}_${movFinal}`,
  };
}

function montarContentDispositionPptx(nomeBaseSemExtensao) {
  const baseLimpa =
    sanitizarTrechoNomeArquivo(nomeBaseSemExtensao) || "PCOM_ENDOSSO";
  const nomeFinal = `${baseLimpa}.pptx`;

  const asciiFallback =
    baseLimpa
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\x20-\x7E]/g, "")
      .replace(/["\\]/g, "")
      .trim() || "PCOM_ENDOSSO";

  const utf8Encoded = encodeURIComponent(nomeFinal)
    .replace(
      /['()]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    )
    .replace(/\*/g, "%2A");

  return `attachment; filename="${asciiFallback}.pptx"; filename*=UTF-8''${utf8Encoded}`;
}

function normalizarTipo(tipo) {
  const limpo = String(tipo || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

  if (limpo.includes("exclus") || limpo.includes("cancel")) return "exclusao";
  if (limpo.includes("subs")) return "substituicao";
  return "inclusao";
}

function normalizarTipoAdicional(tipo) {
  const limpo = String(tipo || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

  if (limpo.includes("carroceria")) return "Carroceria";
  if (limpo.includes("equipamento")) return "Equipamento";
  return "Blindagem";
}

function compactarTextoPdf(texto) {
  let limpo = String(texto || "")
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();

  // Remove seções finais longas que não entram no PCOM
  const marcadoresFim = [
    /\n\s*(CONDIÇÕES GERAIS|CLÁUSULAS GERAIS|GLOSSÁRIO|OUVIDORIA)\b/i,
  ];
  for (const regex of marcadoresFim) {
    const match = limpo.match(regex);
    if (match && match.index > 3000) {
      limpo = limpo.slice(0, match.index);
    }
  }

  return limpo.slice(0, 35000);
}

function parseNumeroBR(valor) {
  let str = String(valor || "")
    .replace(/R\$\s*/gi, "")
    .replace(/%/g, "")
    .replace(/\s+/g, "")
    .trim();

  if (!str || str === "-") return 0;

  const temVirgula = str.includes(",");
  const temPonto = str.includes(".");

  if (temVirgula && temPonto) {
    str =
      str.lastIndexOf(",") > str.lastIndexOf(".")
        ? str.replace(/\./g, "").replace(",", ".")
        : str.replace(/,/g, "");
  } else if (temVirgula) {
    str = str.replace(",", ".");
  } else if (temPonto) {
    const qtdPontos = (str.match(/\./g) || []).length;
    if (qtdPontos > 1 || /^-?[1-9]\d{0,2}\.\d{3}$/.test(str)) {
      str = str.replace(/\./g, "");
    }
  }

  const num = Number(str);
  return Number.isFinite(num) ? num : 0;
}

function formatarMoedaBR(numero) {
  const n = Number.isFinite(numero) ? numero : 0;
  return n.toLocaleString("pt-BR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function selecionarMelhorCarneSemJuros(
  opcoesCarne,
  premioAVistaStr,
  parcelasFallback,
  valorFallback
) {
  const premioAVista = parseNumeroBR(premioAVistaStr);

  if (Array.isArray(opcoesCarne) && opcoesCarne.length > 0) {
    const validas = opcoesCarne
      .map((op) => {
        const parcelas = Math.trunc(Number(op?.parcelas || 0));
        const valorNum = parseNumeroBR(op?.valorParcela);
        const marcadoSemJuros = op?.semJuros === true;
        if (!Number.isFinite(parcelas) || parcelas < 1 || valorNum <= 0) {
          return null;
        }

        // Confirmação matemática: rejeita juros mesmo se o texto estiver ambíguo
        if (premioAVista > 0) {
          const totalParcelado = parcelas * valorNum;
          const toleranciaArredondamento = Math.max(0.25, parcelas * 0.05);
          const semJurosPeloValor =
            Math.abs(totalParcelado - premioAVista) <= toleranciaArredondamento;
          if (!semJurosPeloValor) return null;
        } else if (!marcadoSemJuros) {
          return null;
        }

        return {
          parcelas,
          valorParcela: formatarMoedaBR(valorNum),
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.parcelas - a.parcelas);

    if (validas.length > 0) {
      return {
        PARCELAS: String(validas[0].parcelas),
        VALOR_PARCELA: validas[0].valorParcela,
      };
    }
  }

  const qtdFallback = Math.trunc(parseNumeroBR(parcelasFallback));
  const valFallback = parseNumeroBR(valorFallback);

  if (qtdFallback >= 1 && valFallback > 0) {
    if (premioAVista > 0) {
      const tolerancia = Math.max(0.25, qtdFallback * 0.05);
      if (Math.abs(qtdFallback * valFallback - premioAVista) <= tolerancia) {
        return {
          PARCELAS: String(qtdFallback),
          VALOR_PARCELA: formatarMoedaBR(valFallback),
        };
      }
    } else {
      return {
        PARCELAS: String(qtdFallback),
        VALOR_PARCELA: formatarMoedaBR(valFallback),
      };
    }
  }

  return {
    PARCELAS: "1",
    VALOR_PARCELA:
      premioAVista > 0
        ? formatarMoedaBR(premioAVista)
        : String(premioAVistaStr || ""),
  };
}

function formatarCasco(valor) {
  const str = String(valor || "").trim();
  if (
    !str ||
    str === "-" ||
    /^(?:n[ãa]o(?:\s+(?:contratad[oa]|possui|consta|informad[oa]|aplic[áa]vel|se\s+aplica))?|sem\s+(?:casco|cobertura)|nenhum[a]?|n\/?a|isento|(?:somente|apenas|s[óo])\s*rcf(?:-?v)?|rcf(?:-?v)?|responsabilidade\s+civil.*|0+(?:[.,]0+)?\s*%?)$/i.test(
      str
    )
  ) {
    return "RCF";
  }

  const matchPercentual = str.match(/(\d+(?:[.,]\d+)?)\s*%/);
  if (matchPercentual) {
    if (parseNumeroBR(matchPercentual[1]) <= 0) {
      return "RCF";
    }
    return `${matchPercentual[1]}%`;
  }

  return str.replace(/\bFIPE\b/gi, "").replace(/\s+/g, " ").trim() || "RCF";
}

function isSemCascoRCF(casco) {
  return formatarCasco(casco) === "RCF";
}

function formatarValorCobertura(valor) {
  const str = String(valor || "").trim();
  if (!str || str === "-") return "-";

  return (
    str
      .replace(/R\$\s*/gi, "")
      .replace(/,00(?!\d)/g, "")
      .replace(/\s+/g, " ")
      .trim() || "-"
  );
}

function formatarTipoAssistencia(valor) {
  const str = String(valor || "").trim();
  if (
    !str ||
    str === "-" ||
    /^(?:n[ãa]o(?:\s+(?:contratad[oa]|possui|consta|informad[oa]|inclus[oa]|aplic[áa]vel))?|sem\s+(?:assist[êe]ncia|cobertura|servi[çc]o|vidros|carro\s*reserva)|nenhum[a]?|n\/?a|0+(?:[.,]0+)?)$/i.test(
      str
    )
  ) {
    return "-";
  }

  const limpo = str
    .replace(/^(?:sim|contratad[oa]|inclus[oa])\s*[-–:|,]\s*/i, "")
    .replace(/^assist[êe]ncia\s*(?:24\s*(?:h|hs|horas)?)?\s*[-–:|]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();

  return limpo || "-";
}

function formatarFranquia(
  valor,
  removerCentavosZerados = false,
  permitirZero = false
) {
  const str = String(valor || "").trim();
  if (!str || str === "-") return permitirZero ? (removerCentavosZerados ? "0" : "0,00") : "-";

  if (/^(?:R\$\s*)?0+(?:[.,]0{1,2})?$/i.test(str)) {
    return removerCentavosZerados ? "0" : "0,00";
  }

  const matchComCifrao = str.match(
    /R\$\s*([\d.]+(?:,\d{1,2})?|\d+(?:\.\d{1,2})?)/i
  );
  const semPercentual = str.replace(/\d+(?:[.,]\d+)?\s*%/g, " ");
  const matchNumero =
    matchComCifrao ||
    semPercentual.match(/(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+,\d{1,2}|\d+)/);

  if (!matchNumero) {
    return permitirZero ? (removerCentavosZerados ? "0" : "0,00") : "-";
  }

  const num = parseNumeroBR(matchNumero[1]);
  if (num < 0) return "-";
  if (num === 0) {
    return permitirZero ? (removerCentavosZerados ? "0" : "0,00") : "-";
  }

  const formatado = formatarMoedaBR(num);
  return removerCentavosZerados ? formatado.replace(/,00$/, "") : formatado;
}

const CAMPOS_ASSISTENCIA = new Set([
  "ASSISTENCIA_24H",
  "VIDROS",
  "CARRO_RESERVA",
]);

function aplicarFormatacaoCoberturas(alvo) {
  for (const campo of CAMPOS_COBERTURAS) {
    if (Object.prototype.hasOwnProperty.call(alvo, campo)) {
      if (campo === "FRANQUIA_BLINDAGEM") {
        alvo[campo] = formatarFranquia(alvo[campo], true, false);
      } else if (CAMPOS_ASSISTENCIA.has(campo)) {
        alvo[campo] = formatarTipoAssistencia(alvo[campo]);
      } else {
        alvo[campo] = formatarValorCobertura(alvo[campo]);
      }
    }
  }
}

function formatarValorFipe(valor) {
  const str = String(valor || "").trim();
  if (!str || str === "-") return "-";
  return str.replace(/R\$\s*/gi, "").trim() || "-";
}

function formatarMarca(valor) {
  const str = String(valor || "").trim();
  if (!str || str === "-") return "-";
  if (/volkswagen/i.test(str)) return "VW";
  if (
    /mercede[sz](?:[\s-]*benz)?|\bm\.?\s*-?\s*benz\b|^m\.?b\.?$/i.test(str)
  ) {
    return "M.B";
  }
  return str;
}

function formatarPlaca(valor) {
  const str = String(valor || "").trim();
  if (
    !str ||
    str === "-" ||
    /^(n\/?a|n[ãa]o\s*(informad[ao]|consta|possui)|sem\s*placa|a\s*definir|0+)$/i.test(
      str
    )
  ) {
    return "A/C";
  }
  return str.toUpperCase();
}

function formatarZeroKm(valor) {
  const str = String(valor || "").trim();
  if (!str || str === "-") return "-";
  if (/^(s|sim|yes|true|zero\s*km|0\s*km)$/i.test(str)) return "Sim";
  if (/^(n|n[ãa]o|no|false)$/i.test(str)) return "Não";
  return str;
}

function isZeroKmSim(valor) {
  return formatarZeroKm(valor) === "Sim";
}

function possuiItemZeroKm(itens) {
  if (!Array.isArray(itens)) return false;
  return itens.some(
    (item) => item && item.MOTIVO !== "Subs.Sai" && isZeroKmSim(item.ZERO_KM)
  );
}

function normalizarItem(item, motivoPadrao, semCasco = false) {
  const base = {
    ...criarItemVazio(motivoPadrao),
    ...item,
  };
  base.MOTIVO = motivoPadrao || base.MOTIVO || "-";
  base.MARCA = formatarMarca(base.MARCA);
  base.PLACA = formatarPlaca(base.PLACA);
  base.ZERO_KM = formatarZeroKm(base.ZERO_KM);
  if (semCasco) {
    base.FRANQUIA_CASCO = "0,00";
    base.VALOR_FIPE = "0,00";
  } else {
    base.FRANQUIA_CASCO = formatarFranquia(base.FRANQUIA_CASCO, false, false);
    base.VALOR_FIPE = formatarValorFipe(base.VALOR_FIPE);
  }
  return base;
}

function carregarTemplateBuffer(tipoNormalizado) {
  const config = MAPA_TEMPLATES[tipoNormalizado] || MAPA_TEMPLATES.inclusao;

  for (const nomeArquivo of config.arquivos) {
    const caminho = path.join(TEMPLATES_DIR, nomeArquivo);
    if (fs.existsSync(caminho)) {
      return fs.readFileSync(caminho);
    }
  }

  throw new Error(
    `Template não encontrado na pasta "templates/". Salve o arquivo como "templates/${config.arquivos[0]}".`
  );
}

function listarArquivosSlide(zip) {
  return Object.keys(zip.files || {})
    .filter(
      (nome) =>
        /^ppt\/slides\/slide\d+\.xml$/i.test(nome) && !zip.files[nome].dir
    )
    .sort((a, b) => {
      const na = Number((a.match(/slide(\d+)\.xml/i) || [])[1] || 0);
      const nb = Number((b.match(/slide(\d+)\.xml/i) || [])[1] || 0);
      return na - nb;
    });
}

function extrairTextoLimpoXml(xmlFragment) {
  return String(xmlFragment || "")
    .replace(/<a:br\b[^>]*\/?>/gi, "\n")
    .replace(/<\/a:(?:p|tc|tr)>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function garantirLoopItensNoSlide(zip) {
  for (const caminhoSlide of listarArquivosSlide(zip)) {
    const slideFile = zip.file(caminhoSlide);
    if (!slideFile) continue;

    const xml = slideFile.asText();
    const textoSemTags = xml.replace(/<[^>]+>/g, "");

    if (/\{\{\s*#itens\s*\}\}/.test(textoSemTags)) continue;

    const trRegex = /<a:tr\b[\s\S]*?<\/a:tr>/g;
    const novoXml = xml.replace(trRegex, (trBloco) => {
      const trTexto = trBloco.replace(/<[^>]+>/g, "");
      if (!/\{\{\s*MARCA\s*\}\}/.test(trTexto)) {
        return trBloco;
      }

      const tcMatches = [...trBloco.matchAll(/<a:tc\b[\s\S]*?<\/a:tc>/g)];
      if (tcMatches.length < 2) return trBloco;

      let atualizado = trBloco;
      const primeiraCelula = tcMatches[0][0];
      const ultimaCelula = tcMatches[tcMatches.length - 1][0];

      const primeiraComTag = primeiraCelula.replace(
        /(<a:t\b[^>]*>)/,
        "$1{{#itens}}"
      );
      atualizado = atualizado.replace(primeiraCelula, primeiraComTag);

      const ultimaComTag = ultimaCelula.replace(
        /(<\/a:t>)(?![\s\S]*<\/a:t>)/,
        "{{/itens}}$1"
      );
      atualizado = atualizado.replace(ultimaCelula, ultimaComTag);

      return atualizado;
    });

    if (novoXml !== xml) {
      zip.file(caminhoSlide, novoXml);
    }
  }
}

function atualizarCabecalhoAdicionalNoSlide(zip, tipoAdicional) {
  const rotulo = normalizarTipoAdicional(tipoAdicional);
  if (rotulo === "Blindagem") return;

  for (const caminhoSlide of listarArquivosSlide(zip)) {
    const slideFile = zip.file(caminhoSlide);
    if (!slideFile) continue;

    const xml = slideFile.asText();

    const novoXml = xml.replace(/<a:tc\b[\s\S]*?<\/a:tc>/g, (tcBloco) => {
      const textoLimpo = extrairTextoLimpoXml(tcBloco);

      const ehBlindagem = /^blindagem$/i.test(textoLimpo);
      const ehFranquiaBlindagem = /^franquia\s+blindagem$/i.test(textoLimpo);

      if (!ehBlindagem && !ehFranquiaBlindagem) {
        return tcBloco;
      }

      if (/Blindagem/i.test(tcBloco.replace(/<[^>]+>/g, ""))) {
        const substituidoDireto = tcBloco.replace(
          /(<a:t\b[^>]*>[^<]*?)Blindagem([^<]*?<\/a:t>)/gi,
          `$1${rotulo}$2`
        );
        if (substituidoDireto !== tcBloco) {
          return substituidoDireto;
        }
      }

      let primeiroRun = true;
      const textoFinal = ehFranquiaBlindagem ? `Franquia ${rotulo}` : rotulo;
      return tcBloco.replace(/(<a:t\b[^>]*>)[\s\S]*?(<\/a:t>)/g, (m, p1, p2) => {
        if (primeiroRun) {
          primeiroRun = false;
          return `${p1}${textoFinal}${p2}`;
        }
        return `${p1}${p2}`;
      });
    });

    if (novoXml !== xml) {
      zip.file(caminhoSlide, novoXml);
    }
  }
}

// --- Ajuste dinâmico de posição vertical e compactação no XML do PowerPoint ---

const TAGS_BLOCOS_SLIDE = new Set([
  "p:sp",
  "p:cxnSp",
  "p:graphicFrame",
  "p:pic",
  "p:grpSp",
  "mc:AlternateContent",
]);

function extrairBlocosTopLevelSpTree(containerInterno) {
  const tagRegex = /<\/?([a-zA-Z0-9_:-]+)\b[^>]*?\/?>/g;
  const blocos = [];
  const pilha = [];
  let match;

  while ((match = tagRegex.exec(containerInterno)) !== null) {
    const token = match[0];
    const nomeTag = match[1];
    const isClosing = token.startsWith("</");
    const isSelfClosing = !isClosing && token.endsWith("/>");

    if (isClosing) {
      if (pilha.length > 0 && pilha[pilha.length - 1].nome === nomeTag) {
        const aberto = pilha.pop();
        if (pilha.length === 0 && TAGS_BLOCOS_SLIDE.has(nomeTag)) {
          blocos.push({
            nome: nomeTag,
            start: aberto.start,
            end: match.index + token.length,
            xml: containerInterno.slice(
              aberto.start,
              match.index + token.length
            ),
          });
        }
      }
    } else if (!isSelfClosing) {
      pilha.push({ nome: nomeTag, start: match.index });
    } else if (pilha.length === 0 && TAGS_BLOCOS_SLIDE.has(nomeTag)) {
      blocos.push({
        nome: nomeTag,
        start: match.index,
        end: match.index + token.length,
        xml: token,
      });
    }
  }

  return blocos;
}

function obterRamoPrincipalXml(bloco) {
  if (!bloco || !bloco.xml) return "";
  if (bloco.nome === "mc:AlternateContent") {
    const choiceMatch = bloco.xml.match(
      /<mc:Choice\b[^>]*>([\s\S]*?)<\/mc:Choice>/
    );
    if (choiceMatch) return choiceMatch[1];
    const fallbackMatch = bloco.xml.match(
      /<mc:Fallback\b[^>]*>([\s\S]*?)<\/mc:Fallback>/
    );
    if (fallbackMatch) return fallbackMatch[1];
  }
  return bloco.xml;
}

function obterIdElementoBloco(bloco) {
  const ramo = obterRamoPrincipalXml(bloco);
  const m = ramo.match(/<p:cNvPr\b[^>]*?\bid="(\d+)"/);
  return m ? m[1] : null;
}

function isTabelaDadosItem(bloco, idAlvo = null) {
  const ramo = obterRamoPrincipalXml(bloco);
  if (
    /^\s*<p:grpSp\b/.test(ramo) ||
    !/<p:graphicFrame\b/.test(ramo) ||
    !/<a:tbl\b/.test(ramo)
  ) {
    return false;
  }

  if (idAlvo && obterIdElementoBloco(bloco) === String(idAlvo)) {
    return true;
  }

  const texto = extrairTextoLimpoXml(ramo);
  return (
    (/Chassi/i.test(texto) && /Placa/i.test(texto)) ||
    /\{\{\s*#?itens\s*\}\}/i.test(texto) ||
    (/Motivo/i.test(texto) && /Modelo/i.test(texto) && /Fipe/i.test(texto))
  );
}

function contarLinhasQuebraPalavras(texto, charsPorLinha) {
  const str = String(texto || "").trim();
  if (!str) return 1;
  const limite = Math.max(3, charsPorLinha);

  let linhas = 0;
  for (const segmento of str.split(/\n+/)) {
    const palavras = segmento.trim().split(/\s+/).filter(Boolean);
    if (palavras.length === 0) {
      linhas += 1;
      continue;
    }

    let linhaAtual = 0;
    let linhasSeg = 1;

    for (const palavra of palavras) {
      const len = palavra.length;
      if (linhaAtual === 0) {
        if (len <= limite) {
          linhaAtual = len;
        } else {
          const extras = Math.ceil(len / limite) - 1;
          linhasSeg += extras;
          linhaAtual = len % limite || limite;
        }
      } else if (linhaAtual + 1 + len <= limite) {
        linhaAtual += 1 + len;
      } else {
        linhasSeg += 1;
        if (len <= limite) {
          linhaAtual = len;
        } else {
          const extras = Math.ceil(len / limite) - 1;
          linhasSeg += extras;
          linhaAtual = len % limite || limite;
        }
      }
    }

    linhas += linhasSeg;
  }

  return Math.max(1, linhas);
}

function calcularMetricasLinhasTabela(tblXml, opcoes = {}) {
  const {
    ignorarPlaceholdersTemplate = false,
    usarAlturaCompacta = false,
  } = opcoes;

  const gridMatch = tblXml.match(/<a:tblGrid\b[^>]*>([\s\S]*?)<\/a:tblGrid>/);
  const colWidths = gridMatch
    ? [...gridMatch[1].matchAll(/<a:gridCol\b[^>]*?\bw="(\d+)"/g)].map((m) =>
        Number(m[1])
      )
    : [];

  const trMatches = [
    ...tblXml.matchAll(/<a:tr\b([^>]*?)>([\s\S]*?)<\/a:tr>/g),
  ];

  const alturasLinhas = [];
  let alturaTotal = 0;

  trMatches.forEach((trMatch, rowIdx) => {
    const trAttrs = trMatch[1];
    const trBody = trMatch[2];
    const hMatch = trAttrs.match(/\bh="(\d+)"/);
    const hAttr = hMatch ? Number(hMatch[1]) : 0;

    const tcMatches = [
      ...trBody.matchAll(/<a:tc\b([^>]*?)>([\s\S]*?)<\/a:tc>/g),
    ];

    let maxAlturaReqCelula = 0;

    tcMatches.forEach((tcMatch, colIdx) => {
      const tcAttrs = tcMatch[1];
      const tcBody = tcMatch[2];

      if (/\b(?:hMerge|vMerge)="(?:1|true)"/i.test(tcAttrs)) {
        return;
      }

      const spanMatch = tcAttrs.match(/\bgridSpan="(\d+)"/);
      const gridSpan = spanMatch ? Math.max(1, Number(spanMatch[1])) : 1;

      let larguraCelulaEmu = 0;
      for (let k = 0; k < gridSpan; k++) {
        larguraCelulaEmu += colWidths[colIdx + k] || 850000;
      }

      const tcPrMatch = tcBody.match(/<a:tcPr\b([^>]*?)>/);
      const tcPrAttrs = tcPrMatch ? tcPrMatch[1] : "";

      const lerMargem = (nomeAttr, padrao) => {
        const m = tcPrAttrs.match(new RegExp(`\\b${nomeAttr}="(\\d+)"`));
        return m ? Number(m[1]) : padrao;
      };

      const marT = lerMargem("marT", 45720);
      const marB = lerMargem("marB", 45720);
      const marL = lerMargem("marL", 91440);
      const marR = lerMargem("marR", 91440);

      const szMatches = [
        ...tcBody.matchAll(
          /<a:(?:rPr|defRPr|endParaRPr)\b[^>]*?\bsz="(\d+)"/g
        ),
      ].map((m) => Number(m[1]));
      const sz = szMatches.length > 0 ? Math.max(...szMatches) : 1050;
      const fontPt = sz / 100;

      const paragrafos = [...tcBody.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)];
      let totalLinhas = 0;

      if (paragrafos.length === 0) {
        totalLinhas = 1;
      } else if (ignorarPlaceholdersTemplate && rowIdx > 0) {
        totalLinhas = Math.max(1, paragrafos.length);
      } else {
        const larguraUtilPt = Math.max(
          16,
          (larguraCelulaEmu - marL - marR) / 12700
        );
        const charsPorLinha = Math.max(
          3,
          Math.floor(larguraUtilPt / (fontPt * 0.56))
        );

        for (const pMatch of paragrafos) {
          const txtP = extrairTextoLimpoXml(pMatch[1]);
          totalLinhas += contarLinhasQuebraPalavras(txtP, charsPorLinha);
        }
      }

      totalLinhas = Math.max(1, totalLinhas);
      const alturaLinhaTextoEmu = Math.round(fontPt * 1.38 * 12700);
      const alturaReq =
        marT + marB + totalLinhas * alturaLinhaTextoEmu + 18000;

      if (alturaReq > maxAlturaReqCelula) {
        maxAlturaReqCelula = alturaReq;
      }
    });

    const alturaLinha =
      usarAlturaCompacta && rowIdx > 0
        ? Math.max(175000, maxAlturaReqCelula)
        : Math.max(hAttr, maxAlturaReqCelula);

    alturasLinhas.push(alturaLinha);
    alturaTotal += alturaLinha;
  });

  return {
    alturaTotal,
    alturasLinhas,
    qtdLinhasDados: Math.max(0, trMatches.length - 1),
  };
}

function sincronizarAlturasLinhasTabelaXml(tblXml, opcoes = {}) {
  const metricas = calcularMetricasLinhasTabela(tblXml, opcoes);
  let idx = 0;

  const xmlAtualizado = tblXml.replace(
    /<a:tr\b([^>]*?)>/g,
    (full, attrs) => {
      const novaAltura = Math.round(
        metricas.alturasLinhas[idx++] || 240000
      );
      if (/\bh="\d+"/.test(attrs)) {
        return `<a:tr${attrs.replace(/\bh="\d+"/, `h="${novaAltura}"`)}>`;
      }
      return `<a:tr h="${novaAltura}"${attrs}>`;
    }
  );

  return {
    tblXml: xmlAtualizado,
    alturaTotal: metricas.alturaTotal,
    qtdLinhasDados: metricas.qtdLinhasDados,
  };
}

function compactarUmaTabelaDadosXml(tblXml, configCompactacao) {
  const { novoSz, marV, marH } = configCompactacao;
  let rowIdx = 0;

  const tblEditada = tblXml.replace(
    /<a:tr\b([^>]*?)>([\s\S]*?)<\/a:tr>/g,
    (trFull, trAttrs, trBody) => {
      const idx = rowIdx++;
      if (idx === 0) return trFull;

      const novoBody = trBody.replace(
        /<a:tc\b([^>]*?)>([\s\S]*?)<\/a:tc>/g,
        (tcFull, tcAttrs, tcInner) => {
          let inner = tcInner;

          if (/<a:tcPr\b/.test(inner)) {
            inner = inner.replace(
              /<a:tcPr\b([^>]*?)(\/?)>/,
              (_, attrs, selfClose) => {
                const limpo = attrs.replace(/\s*\bmar[TBLR]="[^"]*"/g, "");
                return `<a:tcPr${limpo} marT="${marV}" marB="${marV}" marL="${marH}" marR="${marH}"${selfClose}>`;
              }
            );
          } else if (/<\/a:txBody>/.test(inner)) {
            inner = inner.replace(
              /<\/a:txBody>/,
              `</a:txBody><a:tcPr marT="${marV}" marB="${marV}" marL="${marH}" marR="${marH}"/>`
            );
          }

          inner = inner.replace(
            /<a:(rPr|endParaRPr|defRPr)\b([^>]*?)(\/?)>/g,
            (_, tag, attrs, selfClose) => {
              const limpo = attrs.replace(/\s*\bsz="\d+"/g, "");
              return `<a:${tag}${limpo} sz="${novoSz}"${selfClose}>`;
            }
          );

          inner = inner.replace(
            /<a:r(\b[^>]*?)>(\s*)<a:t\b/g,
            (_, rAttrs, ws) => `<a:r${rAttrs}>${ws}<a:rPr sz="${novoSz}"/><a:t`
          );

          return `<a:tc${tcAttrs}>${inner}</a:tc>`;
        }
      );

      return `<a:tr${trAttrs}>${novoBody}</a:tr>`;
    }
  );

  return sincronizarAlturasLinhasTabelaXml(tblEditada, {
    usarAlturaCompacta: true,
  });
}

function lerDimensoesBloco(bloco, opcoesTabela = {}) {
  const ramo = obterRamoPrincipalXml(bloco);
  let escopoXfrm = "";

  if (/^\s*<p:grpSp\b/.test(ramo)) {
    const grpPr = ramo.match(/<p:grpSpPr\b[^>]*>([\s\S]*?)<\/p:grpSpPr>/);
    escopoXfrm = grpPr ? grpPr[1] : "";
  } else if (/<p:graphicFrame\b/.test(ramo)) {
    const xfrm = ramo.match(/<(?:p|a):xfrm\b[^>]*>([\s\S]*?)<\/(?:p|a):xfrm>/);
    escopoXfrm = xfrm ? xfrm[0] : "";
  } else {
    const spPr = ramo.match(/<p:spPr\b[^>]*>([\s\S]*?)<\/p:spPr>/);
    escopoXfrm = spPr ? spPr[1] : "";
  }

  const xfrmMatch = escopoXfrm.match(
    /<(?:p|a):xfrm\b[^>]*>([\s\S]*?)<\/(?:p|a):xfrm>/
  );
  const alvo = xfrmMatch ? xfrmMatch[1] : escopoXfrm;

  const offMatch = alvo.match(/<a:off\b([^>]*?)>/);
  const extMatch = alvo.match(/<a:ext\b([^>]*?)>/);

  const yMatch = offMatch ? offMatch[1].match(/\by="(-?\d+)"/) : null;
  const cyMatch = extMatch ? extMatch[1].match(/\bcy="(-?\d+)"/) : null;

  let cy = cyMatch ? Number(cyMatch[1]) : 0;
  let alturaTabela = 0;

  if (/<a:tbl\b/.test(ramo) && !/^\s*<p:grpSp\b/.test(ramo)) {
    const tblMatch = ramo.match(/<a:tbl\b[\s\S]*?<\/a:tbl>/);
    if (tblMatch) {
      alturaTabela = calcularMetricasLinhasTabela(
        tblMatch[0],
        opcoesTabela
      ).alturaTotal;
      cy = Math.max(cy, alturaTabela);
    }
  }

  return {
    y: yMatch ? Number(yMatch[1]) : null,
    cy,
    alturaTabela,
  };
}

function atualizarCyElementoUnicoXml(xmlElemento, novoCy) {
  const cyArred = Math.round(novoCy);

  if (/^\s*<p:grpSp\b/.test(xmlElemento)) {
    return xmlElemento.replace(
      /<p:grpSpPr\b[^>]*>[\s\S]*?<\/p:grpSpPr>/,
      (grpPr) =>
        grpPr.replace(
          /<a:xfrm\b[^>]*>[\s\S]*?<\/a:xfrm>/,
          (xfrm) =>
            xfrm.replace(
              /(<a:ext\b[^>]*?\bcy=")(-?\d+)(")/,
              `$1${cyArred}$3`
            )
        )
    );
  }

  if (/<p:graphicFrame\b/.test(xmlElemento)) {
    return xmlElemento.replace(
      /<(?:p|a):xfrm\b[^>]*>[\s\S]*?<\/(?:p|a):xfrm>/,
      (xfrm) =>
        xfrm.replace(
          /(<a:ext\b[^>]*?\bcy=")(-?\d+)(")/,
          `$1${cyArred}$3`
        )
    );
  }

  return xmlElemento.replace(
    /<p:spPr\b[^>]*>[\s\S]*?<\/p:spPr>/,
    (spPr) =>
      spPr.replace(
        /<a:xfrm\b[^>]*>[\s\S]*?<\/a:xfrm>/,
        (xfrm) =>
          xfrm.replace(
            /(<a:ext\b[^>]*?\bcy=")(-?\d+)(")/,
            `$1${cyArred}$3`
          )
      )
  );
}

function atualizarCyNoBloco(bloco, novoCy) {
  if (bloco.nome === "mc:AlternateContent") {
    return bloco.xml.replace(
      /(<mc:(?:Choice|Fallback)\b[^>]*>\s*)([\s\S]*?)(\s*<\/mc:(?:Choice|Fallback)>)/g,
      (_, openTag, innerXml, closeTag) =>
        `${openTag}${atualizarCyElementoUnicoXml(innerXml, novoCy)}${closeTag}`
    );
  }
  return atualizarCyElementoUnicoXml(bloco.xml, novoCy);
}

function deslocarElementoUnicoXml(xmlElemento, deltaY) {
  const delta = Math.round(deltaY);
  if (delta === 0) return xmlElemento;

  if (/^\s*<p:grpSp\b/.test(xmlElemento)) {
    return xmlElemento.replace(
      /<p:grpSpPr\b[^>]*>[\s\S]*?<\/p:grpSpPr>/,
      (grpPr) =>
        grpPr.replace(
          /<a:xfrm\b[^>]*>[\s\S]*?<\/a:xfrm>/,
          (xfrm) =>
            xfrm.replace(
              /(<a:off\b[^>]*?\by=")(-?\d+)(")/,
              (_, p1, yStr, p3) => `${p1}${Number(yStr) + delta}${p3}`
            )
        )
    );
  }

  if (/<p:graphicFrame\b/.test(xmlElemento)) {
    return xmlElemento.replace(
      /<(?:p|a):xfrm\b[^>]*>[\s\S]*?<\/(?:p|a):xfrm>/,
      (xfrm) =>
        xfrm.replace(
          /(<a:off\b[^>]*?\by=")(-?\d+)(")/,
          (_, p1, yStr, p3) => `${p1}${Number(yStr) + delta}${p3}`
        )
    );
  }

  return xmlElemento.replace(
    /<p:spPr\b[^>]*>[\s\S]*?<\/p:spPr>/,
    (spPr) =>
      spPr.replace(
        /<a:xfrm\b[^>]*>[\s\S]*?<\/a:xfrm>/,
        (xfrm) =>
          xfrm.replace(
            /(<a:off\b[^>]*?\by=")(-?\d+)(")/,
            (_, p1, yStr, p3) => `${p1}${Number(yStr) + delta}${p3}`
          )
      )
  );
}

function deslocarBlocoVerticalmente(bloco, deltaY) {
  const delta = Math.round(deltaY);
  if (delta === 0) return bloco.xml;

  if (bloco.nome === "mc:AlternateContent") {
    return bloco.xml.replace(
      /(<mc:(?:Choice|Fallback)\b[^>]*>\s*)([\s\S]*?)(\s*<\/mc:(?:Choice|Fallback)>)/g,
      (_, openTag, innerXml, closeTag) =>
        `${openTag}${deslocarElementoUnicoXml(innerXml, delta)}${closeTag}`
    );
  }

  return deslocarElementoUnicoXml(bloco.xml, delta);
}

function aplicarTransformacaoTabelasNoBloco(bloco, transformadorTbl) {
  let ultimaAltura = 0;
  let qtdLinhasDados = 0;

  const novoXml = bloco.xml.replace(
    /<a:tbl\b[\s\S]*?<\/a:tbl>/g,
    (tblXml) => {
      const res = transformadorTbl(tblXml);
      ultimaAltura = res.alturaTotal;
      qtdLinhasDados = res.qtdLinhasDados;
      return res.tblXml;
    }
  );

  const blocoComTbl = { ...bloco, xml: novoXml };
  const xmlComCy =
    ultimaAltura > 0
      ? atualizarCyNoBloco(blocoComTbl, ultimaAltura)
      : novoXml;

  return {
    xml: xmlComCy,
    alturaTotal: ultimaAltura,
    qtdLinhasDados,
  };
}

function expandirAlturaSlidePresentationXml(zip, novoSlideCy) {
  const presFile = zip.file("ppt/presentation.xml");
  if (!presFile) return;

  const cyClamped = Math.min(51206400, Math.max(6858000, Math.round(novoSlideCy)));
  const presXml = presFile.asText();

  const novoPresXml = presXml.replace(
    /<p:sldSz\b([^>]*?)(\/?)>/,
    (full, attrs, selfClose) => {
      let novosAttrs = attrs.replace(/\bcy="\d+"/, `cy="${cyClamped}"`);
      if (/\btype="[^"]*"/.test(novosAttrs)) {
        novosAttrs = novosAttrs.replace(/\btype="[^"]*"/, 'type="custom"');
      }
      return `<p:sldSz${novosAttrs}${selfClose}>`;
    }
  );

  if (novoPresXml !== presXml) {
    zip.file("ppt/presentation.xml", novoPresXml);
  }
}

function obterMetricasContainerAntes(containerInterno) {
  const blocos = extrairBlocosTopLevelSpTree(containerInterno);
  const tabelaItens = blocos.find((b) => isTabelaDadosItem(b));

  if (tabelaItens) {
    const dim = lerDimensoesBloco(tabelaItens, {
      ignorarPlaceholdersTemplate: true,
    });
    return {
      idTabela: obterIdElementoBloco(tabelaItens),
      tableY: dim.y,
      alturaAntes: dim.alturaTabela || dim.cy,
      dentroDeGrupo: false,
    };
  }

  for (const b of blocos) {
    const ramo = obterRamoPrincipalXml(b);
    if (/^\s*<p:grpSp\b/.test(ramo)) {
      const mGrp = ramo.match(/^(\s*<p:grpSp\b[^>]*>)([\s\S]*?)(<\/p:grpSp>\s*)$/);
      if (mGrp) {
        const sub = obterMetricasContainerAntes(mGrp[2]);
        if (sub) {
          return { ...sub, dentroDeGrupo: true };
        }
      }
    }
  }

  return null;
}

function obterMetricasTabelaDadosItem(zip) {
  let slideCy = 6858000;
  const presFile = zip.file("ppt/presentation.xml");
  if (presFile) {
    const sldSzMatch = presFile.asText().match(/<p:sldSz\b[^>]*\bcy="(\d+)"/);
    if (sldSzMatch) {
      slideCy = Number(sldSzMatch[1]);
    }
  }

  const porSlide = {};

  for (const caminhoSlide of listarArquivosSlide(zip)) {
    const slideFile = zip.file(caminhoSlide);
    if (!slideFile) continue;

    const xml = slideFile.asText();
    const spTreeMatch = xml.match(/<p:spTree\b[^>]*>([\s\S]*?)<\/p:spTree>/);
    if (!spTreeMatch) continue;

    const info = obterMetricasContainerAntes(spTreeMatch[1]);
    if (info && info.tableY !== null) {
      porSlide[caminhoSlide] = info;
    }
  }

  return Object.keys(porSlide).length > 0 ? { slideCy, porSlide } : null;
}

function reajustarContainerComTabela(containerInterno, infoAntes, slideCy) {
  const blocos = extrairBlocosTopLevelSpTree(containerInterno);
  const blocoTabela =
    blocos.find((b) => isTabelaDadosItem(b, infoAntes.idTabela)) ||
    blocos.find((b) => isTabelaDadosItem(b));

  if (!blocoTabela) {
    for (const b of blocos) {
      if (b.nome !== "p:grpSp") continue;
      const mGrp = b.xml.match(/^(\s*<p:grpSp\b[^>]*>)([\s\S]*?)(<\/p:grpSp>\s*)$/);
      if (!mGrp) continue;

      const subRes = reajustarContainerComTabela(mGrp[2], infoAntes, slideCy);
      if (!subRes || !subRes.alterado) continue;

      let novoGrupoXml = `${mGrp[1]}${subRes.xmlInterno}${mGrp[3]}`;
      const cresc = Math.max(0, subRes.crescimentoLiquido || 0);
      if (cresc > 0) {
        novoGrupoXml = novoGrupoXml.replace(
          /<p:grpSpPr\b[^>]*>[\s\S]*?<\/p:grpSpPr>/,
          (grpPr) =>
            grpPr
              .replace(
                /(<a:ext\b[^>]*?\bcy=")(\d+)(")/,
                (_, p1, cyStr, p3) => `${p1}${Number(cyStr) + cresc}${p3}`
              )
              .replace(
                /(<a:chExt\b[^>]*?\bcy=")(\d+)(")/,
                (_, p1, cyStr, p3) => `${p1}${Number(cyStr) + cresc}${p3}`
              )
        );
      }

      const dimGrupo = lerDimensoesBloco(b);
      let out = "";
      let cur = 0;
      for (const outro of blocos) {
        out += containerInterno.slice(cur, outro.start);
        if (outro === b) {
          out += novoGrupoXml;
        } else {
          const d = lerDimensoesBloco(outro);
          if (
            cresc > 0 &&
            dimGrupo.y !== null &&
            d.y !== null &&
            d.y > dimGrupo.y + 50000
          ) {
            out += deslocarBlocoVerticalmente(outro, cresc);
          } else {
            out += outro.xml;
          }
        }
        cur = outro.end;
      }
      out += containerInterno.slice(cur);

      return {
        alterado: true,
        xmlInterno: out,
        movidos: subRes.movidos,
        maxBottomFinal: subRes.maxBottomFinal,
        crescimentoLiquido: cresc,
      };
    }
    return null;
  }

  const dimTabela = lerDimensoesBloco(blocoTabela);
  const tableY = dimTabela.y !== null ? dimTabela.y : infoAntes.tableY;
  const alturaAntes = infoAntes.alturaAntes || 800000;

  let estadoTabela = aplicarTransformacaoTabelasNoBloco(blocoTabela, (tbl) =>
    sincronizarAlturasLinhasTabelaXml(tbl, { usarAlturaCompacta: false })
  );

  let alturaDepois = estadoTabela.alturaTotal;
  const qtdLinhasDados = estadoTabela.qtdLinhasDados;

  const limiarYAbaixo = tableY + Math.min(180000, Math.floor(alturaAntes * 0.35));
  const elementosAbaixo = [];

  for (const b of blocos) {
    if (b === blocoTabela) continue;
    const dim = lerDimensoesBloco(b);
    if (dim.y !== null && dim.y > limiarYAbaixo) {
      elementosAbaixo.push({
        bloco: b,
        y: dim.y,
        cy: dim.cy,
      });
    }
  }

  if (elementosAbaixo.length === 0) {
    if (alturaDepois <= alturaAntes) return null;
    const xmlSemAbaixo =
      containerInterno.slice(0, blocoTabela.start) +
      estadoTabela.xml +
      containerInterno.slice(blocoTabela.end);
    return {
      alterado: true,
      xmlInterno: xmlSemAbaixo,
      movidos: 0,
      maxBottomFinal: tableY + alturaDepois,
      crescimentoLiquido: Math.max(0, alturaDepois - alturaAntes),
    };
  }

  const minYAbaixo = Math.min(...elementosAbaixo.map((e) => e.y));
  const maxBottomAbaixo = Math.max(...elementosAbaixo.map((e) => e.y + e.cy));

  if (qtdLinhasDados <= 1 && tableY + alturaDepois + 120000 <= minYAbaixo) {
    return null;
  }

  const gapOriginalTopo = minYAbaixo - (tableY + alturaAntes);
  const gapPadrao = Math.min(480000, Math.max(160000, gapOriginalTopo));
  const limiteInferior = slideCy - 90000;

  let novoBottomTabela = tableY + alturaDepois;
  let gapTopo = gapPadrao;
  let deslocamentoBase = novoBottomTabela + gapTopo - minYAbaixo;

  if (maxBottomAbaixo + deslocamentoBase > limiteInferior && gapTopo > 135000) {
    const excesso = maxBottomAbaixo + deslocamentoBase - limiteInferior;
    gapTopo = Math.max(135000, gapTopo - excesso);
    deslocamentoBase = novoBottomTabela + gapTopo - minYAbaixo;
  }

  if (maxBottomAbaixo + deslocamentoBase > limiteInferior && qtdLinhasDados >= 2) {
    const excessoAntesCompactar =
      maxBottomAbaixo + deslocamentoBase - limiteInferior;

    const nivelModerado = { novoSz: 900, marV: 20000, marH: 57150 };
    const nivelForte = { novoSz: 800, marV: 14000, marH: 45720 };

    const primeiroNivel =
      excessoAntesCompactar <= 450000 && qtdLinhasDados <= 4
        ? nivelModerado
        : nivelForte;

    estadoTabela = aplicarTransformacaoTabelasNoBloco(blocoTabela, (tbl) =>
      compactarUmaTabelaDadosXml(tbl, primeiroNivel)
    );
    alturaDepois = estadoTabela.alturaTotal;
    novoBottomTabela = tableY + alturaDepois;
    gapTopo = 135000;
    deslocamentoBase = novoBottomTabela + gapTopo - minYAbaixo;

    if (
      primeiroNivel === nivelModerado &&
      maxBottomAbaixo + deslocamentoBase > limiteInferior
    ) {
      estadoTabela = aplicarTransformacaoTabelasNoBloco(blocoTabela, (tbl) =>
        compactarUmaTabelaDadosXml(tbl, nivelForte)
      );
      alturaDepois = estadoTabela.alturaTotal;
      novoBottomTabela = tableY + alturaDepois;
      deslocamentoBase = novoBottomTabela + gapTopo - minYAbaixo;
    }
  }

  const deltaPorBloco = new Map();
  let excessoRestante = Math.max(
    0,
    maxBottomAbaixo + deslocamentoBase - limiteInferior
  );

  const ordenados = [...elementosAbaixo].sort((a, b) => a.y - b.y);
  const bandas = [];

  for (const el of ordenados) {
    const ultimaBanda = bandas[bandas.length - 1];
    if (ultimaBanda && el.y <= ultimaBanda.maxBottom + 35000) {
      ultimaBanda.itens.push(el);
      ultimaBanda.maxBottom = Math.max(ultimaBanda.maxBottom, el.y + el.cy);
    } else {
      bandas.push({
        minY: el.y,
        maxBottom: el.y + el.cy,
        itens: [el],
      });
    }
  }

  let reducaoAcumulada = 0;
  bandas.forEach((banda, idxBanda) => {
    if (idxBanda > 0 && excessoRestante > 0) {
      const gapEntreBandas = banda.minY - bandas[idxBanda - 1].maxBottom;
      if (gapEntreBandas > 140000) {
        const economia = Math.min(excessoRestante, gapEntreBandas - 140000);
        reducaoAcumulada += economia;
        excessoRestante -= economia;
      }
    }

    const deltaFinalBanda = Math.round(deslocamentoBase - reducaoAcumulada);
    for (const item of banda.itens) {
      deltaPorBloco.set(item.bloco, deltaFinalBanda);
    }
  });

  let maxBottomFinal = novoBottomTabela;
  for (const el of elementosAbaixo) {
    const d = deltaPorBloco.get(el.bloco) || 0;
    maxBottomFinal = Math.max(maxBottomFinal, el.y + el.cy + d);
  }

  const novoSlideCy =
    maxBottomFinal + 90000 > slideCy
      ? Math.min(51206400, Math.round(maxBottomFinal + 180000))
      : slideCy;

  let resultadoInterno = "";
  let cursor = 0;
  let movidos = 0;

  for (const b of blocos) {
    resultadoInterno += containerInterno.slice(cursor, b.start);

    if (b === blocoTabela) {
      resultadoInterno += estadoTabela.xml;
    } else if (deltaPorBloco.has(b)) {
      const delta = deltaPorBloco.get(b);
      resultadoInterno += deslocarBlocoVerticalmente(b, delta);
      if (delta !== 0) movidos++;
    } else {
      const dim = lerDimensoesBloco(b);
      if (
        novoSlideCy > slideCy &&
        dim.y !== null &&
        dim.y <= 80000 &&
        dim.cy >= slideCy * 0.9
      ) {
        resultadoInterno += atualizarCyNoBloco(b, novoSlideCy - dim.y);
      } else {
        resultadoInterno += b.xml;
      }
    }

    cursor = b.end;
  }

  resultadoInterno += containerInterno.slice(cursor);

  return {
    alterado: true,
    xmlInterno: resultadoInterno,
    movidos,
    maxBottomFinal,
    novoSlideCy,
    crescimentoLiquido: Math.max(0, maxBottomFinal - maxBottomAbaixo),
  };
}

function ajustarPosicaoElementosAbaixo(zip, metricasAntes) {
  if (!metricasAntes || !metricasAntes.porSlide) return;

  let maiorSlideCyNecessario = metricasAntes.slideCy;

  for (const [caminhoSlide, infoAntes] of Object.entries(
    metricasAntes.porSlide
  )) {
    const slideFile = zip.file(caminhoSlide);
    if (!slideFile) continue;

    const xml = slideFile.asText();
    const spTreeMatch = xml.match(
      /(<p:spTree\b[^>]*>)([\s\S]*?)(<\/p:spTree>)/
    );
    if (!spTreeMatch) continue;

    const res = reajustarContainerComTabela(
      spTreeMatch[2],
      infoAntes,
      metricasAntes.slideCy
    );
    if (!res || !res.alterado) continue;

    const novoXml = xml.replace(
      spTreeMatch[0],
      `${spTreeMatch[1]}${res.xmlInterno}${spTreeMatch[3]}`
    );
    zip.file(caminhoSlide, novoXml);

    if (res.novoSlideCy && res.novoSlideCy > maiorSlideCyNecessario) {
      maiorSlideCyNecessario = res.novoSlideCy;
    }

    console.log(
      `Layout PPTX ajustado em ${caminhoSlide}: ${res.movidos} elemento(s) reposicionado(s) sem sobreposição.`
    );
  }

  if (maiorSlideCyNecessario > metricasAntes.slideCy) {
    expandirAlturaSlidePresentationXml(zip, maiorSlideCyNecessario);
    console.log(
      `Altura do slide expandida automaticamente para ${maiorSlideCyNecessario} EMUs para comportar todos os itens.`
    );
  }
}

function parseDataBR(texto) {
  if (!texto) return null;
  const str = String(texto).trim();

  const matchISO = str.match(/(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})/);
  if (matchISO) {
    const ano = Number(matchISO[1]);
    const mes = Number(matchISO[2]);
    const dia = Number(matchISO[3]);
    if (mes >= 1 && mes <= 12 && dia >= 1 && dia <= 31) {
      return new Date(Date.UTC(ano, mes - 1, dia));
    }
  }

  const matchBR = str.match(/(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})/);
  if (matchBR) {
    const dia = Number(matchBR[1]);
    const mes = Number(matchBR[2]);
    let ano = Number(matchBR[3]);
    if (ano < 100) ano += 2000;
    if (mes >= 1 && mes <= 12 && dia >= 1 && dia <= 31) {
      return new Date(Date.UTC(ano, mes - 1, dia));
    }
  }

  return null;
}

function dataHojeBrasilUTC() {
  const hojeStr = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(new Date());

  return parseDataBR(hojeStr);
}

function formatarDataBR(dataUTC) {
  const dia = String(dataUTC.getUTCDate()).padStart(2, "0");
  const mes = String(dataUTC.getUTCMonth() + 1).padStart(2, "0");
  const ano = dataUTC.getUTCFullYear();
  return `${dia}/${mes}/${ano}`;
}

function calcularDiasEntreDatas(dtInicio, dtFim) {
  const msPorDia = 1000 * 60 * 60 * 24;
  return Math.max(
    0,
    Math.round((dtFim.getTime() - dtInicio.getTime()) / msPorDia)
  );
}

function deduzirInicioAnual(dtFimApolice) {
  if (!dtFimApolice) return null;
  return new Date(
    Date.UTC(
      dtFimApolice.getUTCFullYear() - 1,
      dtFimApolice.getUTCMonth(),
      dtFimApolice.getUTCDate()
    )
  );
}

function criarItemVazio(motivo = "-") {
  return {
    MOTIVO: motivo,
    ITEM: "-",
    MARCA: "-",
    MODELO: "-",
    ANO_FABRICACAO: "-",
    ANO_MODELO: "-",
    CHASSI: "-",
    PLACA: "A/C",
    FRANQUIA_CASCO: "-",
    ZERO_KM: "-",
    COD_FIPE: "-",
    VALOR_FIPE: "-",
  };
}

function montarDadosCalculos(dados, tipoNormalizado, diasRestantes) {
  const itensEntrando =
    tipoNormalizado === "substituicao"
      ? dados.itens.filter((it) => it.MOTIVO !== "Subs.Sai")
      : dados.itens;

  const itemBase = itensEntrando[0] || dados.itens[0] || criarItemVazio();
  const fipeNum = parseNumeroBR(itemBase.VALOR_FIPE);

  const premioAvistaNum = parseNumeroBR(dados.PREMIO_A_VISTA);
  const premioLiquidoNum = parseNumeroBR(dados.PREMIO_LIQUIDO);
  const premioItemSaindoNum = parseNumeroBR(dados.PREMIO_ITEM_SAINDO);

  // Prioriza sempre o valor "À Vista (sem R$)" exibido na tela de formatação do PCOM
  let premioEndossoBase = 0;
  let origemPremio = "Prêmio à vista (sem R$) do PCOM";

  if (premioAvistaNum > 0) {
    premioEndossoBase = premioAvistaNum;
  } else if (premioLiquidoNum > 0) {
    premioEndossoBase = premioLiquidoNum;
    origemPremio = "Prêmio líquido do PDF (À Vista não encontrado)";
  }

  const premioBaseFormatado = formatarMoedaBR(premioEndossoBase);
  const origemItemSaindo =
    premioItemSaindoNum > 0
      ? "Extraído do PDF"
      : "Informe se não constar no PDF";

  return {
    diasRestantes: diasRestantes > 0 ? diasRestantes : 0,
    diasAno: 365,
    qtdVeiculos: Math.max(1, itensEntrando.length || dados.itens.length || 1),
    fipeBase: fipeNum > 0 ? formatarMoedaBR(fipeNum) : "0,00",
    premioCascoBase: premioBaseFormatado,
    origemPremioCasco: origemPremio,
    premioRcfBase: premioBaseFormatado,
    origemPremioRcf: origemPremio,
    premioItemSaindoBase: formatarMoedaBR(premioItemSaindoNum),
    origemItemSaindo,
  };
}

function aplicarRegrasPorTipo(dados, tipoNormalizado) {
  let dtInicioApolice = parseDataBR(dados.DATA_INICIO_APOLICE);
  const dtFimApolice = parseDataBR(dados.DATA_FIM_APOLICE);
  const dtCotacao = parseDataBR(dados.DATA_COTACAO) || dataHojeBrasilUTC();

  const listaItens =
    Array.isArray(dados.ITENS) && dados.ITENS.length > 0
      ? dados.ITENS
      : [criarItemVazio()];

  dados.CASCO = formatarCasco(dados.CASCO);
  const semCasco = isSemCascoRCF(dados.CASCO);
  dados.TIPO_ADICIONAL = normalizarTipoAdicional(dados.TIPO_ADICIONAL);
  dados.PREMIO_A_VISTA = formatarValorFipe(dados.PREMIO_A_VISTA);
  dados.PREMIO_LIQUIDO = formatarValorFipe(dados.PREMIO_LIQUIDO);
  dados.PREMIO_CASCO = formatarValorFipe(dados.PREMIO_CASCO);
  dados.PREMIO_RCF = formatarValorFipe(dados.PREMIO_RCF);
  dados.PREMIO_ITEM_SAINDO = formatarValorFipe(dados.PREMIO_ITEM_SAINDO);

  let diasRestantes = 0;

  if (tipoNormalizado === "exclusao") {
    dados.MOTIVO_ENDOSSO = "Exclusão";
    dados.itens = listaItens.map((item) =>
      normalizarItem(item, "Exclusão", semCasco)
    );

    if (
      (!dtInicioApolice || dtInicioApolice.getTime() >= dtCotacao.getTime()) &&
      dtFimApolice
    ) {
      const inicioDeduzido = deduzirInicioAnual(dtFimApolice);
      if (inicioDeduzido && inicioDeduzido.getTime() < dtCotacao.getTime()) {
        dtInicioApolice = inicioDeduzido;
      }
    }

    if (dtInicioApolice && dtCotacao) {
      const diasSegurado = calcularDiasEntreDatas(dtInicioApolice, dtCotacao);
      dados.VIGENCIA = `${formatarDataBR(dtInicioApolice)} – ${formatarDataBR(dtCotacao)} – ${diasSegurado} DIAS`;
    }
    if (dtCotacao && dtFimApolice) {
      diasRestantes = calcularDiasEntreDatas(dtCotacao, dtFimApolice);
    }
  } else if (tipoNormalizado === "substituicao") {
    dados.MOTIVO_ENDOSSO = "Substituição";
    dados.itens = listaItens.map((item, idx) => {
      const m = String(item.MOTIVO || "").toLowerCase();
      const motivoNormalizado = m.includes("sai")
        ? "Subs.Sai"
        : m.includes("entra")
          ? "Subs.Entra"
          : idx % 2 === 0
            ? "Subs.Entra"
            : "Subs.Sai";
      return normalizarItem(item, motivoNormalizado, semCasco);
    });

    if (dtCotacao && dtFimApolice) {
      diasRestantes = calcularDiasEntreDatas(dtCotacao, dtFimApolice);
      dados.VIGENCIA = `${formatarDataBR(dtCotacao)} – ${formatarDataBR(dtFimApolice)} – ${diasRestantes} DIAS`;
    }
  } else {
    dados.MOTIVO_ENDOSSO = "Inclusão";
    dados.itens = listaItens.map((item) =>
      normalizarItem(item, "Inclusão", semCasco)
    );

    if (dtCotacao && dtFimApolice) {
      diasRestantes = calcularDiasEntreDatas(dtCotacao, dtFimApolice);
      dados.VIGENCIA = `${formatarDataBR(dtCotacao)} – ${formatarDataBR(dtFimApolice)} – ${diasRestantes} DIAS`;
    }
  }

  aplicarFormatacaoCoberturas(dados);

  if (possuiItemZeroKm(dados.itens)) {
    dados.GARANTIA_0KM = "90 dias";
  }

  dados.DATA_INICIO_APOLICE = dtInicioApolice
    ? formatarDataBR(dtInicioApolice)
    : "";
  dados.DATA_COTACAO = dtCotacao ? formatarDataBR(dtCotacao) : "";
  dados.DATA_FIM_APOLICE = dtFimApolice ? formatarDataBR(dtFimApolice) : "";

  dados.calculos = montarDadosCalculos(dados, tipoNormalizado, diasRestantes);

  return dados;
}

function montarConfigGemini(modelo, schema, abortSignal) {
  const config = {
    responseMimeType: "application/json",
    responseSchema: schema,
    abortSignal,
  };

  if (!modelosSemThinkingConfig.has(modelo)) {
    if (/^gemini-2\.5-flash/i.test(modelo)) {
      config.thinkingConfig = { thinkingBudget: 0 };
    } else if (/^gemini-3/i.test(modelo)) {
      config.thinkingConfig = { thinkingLevel: "LOW" };
    }
  }

  return config;
}

async function gerarComTentativas(ai, prompt, schema) {
  const modeloEnv = String(process.env.GEMINI_MODEL || "").trim();
  const modelos = [
    ...(modeloEnv ? [modeloEnv] : []),
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash",
    "gemini-3.6-flash",
    "gemini-3.7-flash",
    "gemini-2.5-flash-lite",
    "gemini-2.5-flash",
  ].filter((m, idx, arr) => arr.indexOf(m) === idx);

  const atrasosMs = [600];
  let ultimoErro;

  for (const modelo of modelos) {
    if (modelosIndisponiveis.has(modelo)) continue;

    for (let tentativa = 0; tentativa <= atrasosMs.length; tentativa++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);

      try {
        const resposta = await ai.models.generateContent({
          model: modelo,
          contents: prompt,
          config: montarConfigGemini(modelo, schema, controller.signal),
        });
        clearTimeout(timer);
        console.log(`Extração concluída com o modelo: ${modelo}`);
        return resposta;
      } catch (err) {
        clearTimeout(timer);
        ultimoErro = err;

        const msg = String(err?.message || "");
        const causa = String(err?.cause?.code || err?.cause?.message || "");

        const erroThinking =
          (err?.status === 400 ||
            msg.includes("400") ||
            msg.includes("INVALID_ARGUMENT")) &&
          /thinking/i.test(msg);

        if (erroThinking && !modelosSemThinkingConfig.has(modelo)) {
          modelosSemThinkingConfig.add(modelo);
          console.warn(
            `Modelo ${modelo} rejeitou thinkingConfig. Repetindo chamada sem thinkingConfig...`
          );
          tentativa--;
          continue;
        }

        const modeloIndisponivel =
          err?.status === 404 ||
          msg.includes("404") ||
          msg.includes("NOT_FOUND") ||
          msg.includes("no longer available");

        const temporario =
          err?.name === "AbortError" ||
          err?.status === 503 ||
          err?.status === 429 ||
          msg.includes("503") ||
          msg.includes("429") ||
          msg.includes("UNAVAILABLE") ||
          msg.includes("high demand") ||
          msg.includes("fetch failed") ||
          msg.includes("aborted") ||
          causa.includes("TIMEOUT") ||
          causa.includes("ECONNRESET") ||
          causa.includes("ETIMEDOUT");

        if (modeloIndisponivel) {
          modelosIndisponiveis.add(modelo);
          console.warn(
            `Modelo ${modelo} indisponível nesta conta (ignorado nas próximas chamadas).`
          );
          break;
        }

        if (!temporario) {
          throw err;
        }

        if (tentativa < atrasosMs.length) {
          console.warn(
            `Falha temporária em ${modelo} (${err?.status || causa || "rede"}). Nova tentativa em ${atrasosMs[tentativa]}ms...`
          );
          await new Promise((resolve) =>
            setTimeout(resolve, atrasosMs[tentativa])
          );
        } else {
          console.warn(
            `Modelo ${modelo} congestionado. Alternando para o próximo modelo...`
          );
        }
      }
    }
  }

  throw (
    ultimoErro ||
    new Error("Nenhum modelo Gemini disponível para processar o documento.")
  );
}

exports.exibirTelaInicial = (req, res) => {
  res.render("index", {
    dados: null,
    tipoSelecionado: "inclusao",
    erro: null,
    ehLocal: isRequisicaoLocal(req),
  });
};

exports.analisarPdf = async (req, res) => {
  const tTotal = performance.now();
  const tipoSelecionado = normalizarTipo(req.body.tipoEndosso);
  const rotuloTipo = MAPA_TEMPLATES[tipoSelecionado].rotulo;

  try {
    const pdfFile = req.file;
    const chaveTela = (req.body.apiKey || "").replace(/^["']|["']$/g, "").trim();
    const chaveEnv = (process.env.GEMINI_API_KEY || "")
      .replace(/^["']|["']$/g, "")
      .trim();
    const apiKey = chaveTela || chaveEnv;

    if (!pdfFile) {
      return res.render("index", {
        dados: null,
        tipoSelecionado,
        erro: "Selecione o arquivo PDF da cotação/apólice antes de analisar.",
        ehLocal: isRequisicaoLocal(req),
      });
    }

    if (!apiKey) {
      return res.render("index", {
        dados: null,
        tipoSelecionado,
        erro: "Informe a GEMINI_API_KEY no arquivo .env ou no campo da tela.",
        ehLocal: isRequisicaoLocal(req),
      });
    }

    const nomeArquivoOriginal =
      String(req.body.nomeArquivoPdf || "").trim() ||
      decodificarNomeOriginalMulter(pdfFile.originalname);

    carregarTemplateBuffer(tipoSelecionado);

    const chaveCache = `${calcularHashBuffer(pdfFile.buffer)}_${tipoSelecionado}`;
    if (cacheExtracao.has(chaveCache)) {
      const dadosCache = JSON.parse(JSON.stringify(cacheExtracao.get(chaveCache)));
      const metaNomeCache = extrairMetadadosNomeCalculo(
        nomeArquivoOriginal,
        dadosCache.SEGURADO,
        tipoSelecionado
      );
      Object.assign(dadosCache, metaNomeCache);
      salvarNomeCacheSegurado(dadosCache.SEGURADO, metaNomeCache);

      const bufferPptxCache = construirBufferPowerPoint(
        dadosCache,
        tipoSelecionado
      );
      const pptxIdCache = salvarPptxGeradoEmMemoria(
        bufferPptxCache,
        metaNomeCache.NOME_ARQUIVO_PPTX
      );
      dadosCache.PPTX_ID = pptxIdCache;
      dadosCache.PPTX_DOWNLOAD_URL = `/baixar-pptx/${pptxIdCache}`;
      dadosCache.PPTX_OPEN_LOCAL_URL = `/api/abrir-pptx/${pptxIdCache}`;

      console.log(
        `[CACHE] PDF + PPTX prontos instantaneamente em ${Math.round(performance.now() - tTotal)} ms (${metaNomeCache.NOME_ARQUIVO_PPTX}.pptx).`
      );
      return res.render("index", {
        dados: dadosCache,
        tipoSelecionado,
        erro: null,
        ehLocal: isRequisicaoLocal(req),
      });
    }

    const tPdf = performance.now();
    const pdfData = await pdfParse(pdfFile.buffer);
    const textoPdf = compactarTextoPdf(pdfData.text);
    console.log(
      `[TEMPO] pdf-parse: ${Math.round(performance.now() - tPdf)} ms | chars: ${pdfData.text.length} -> ${textoPdf.length}`
    );

    const ai = new GoogleGenAI({ apiKey });

    const prompt = `
      Extraia os dados exatos da cotação/endosso de seguro automóvel/frota abaixo.
      Tipo de endosso selecionado: "${rotuloTipo}".

      Regras obrigatórias:
- Use EXCLUSIVAMENTE dados do documento (exceto deduzir a marca oficial quando constar apenas o modelo, como "HR 2.5" -> "HYUNDAI").
- Marca VOLKSWAGEN -> retorne exatamente "VW".
- Marca MERCEDES-BENZ (ou variações como Mercedes, Mercedez-Benz, M.Benz) -> retorne exatamente "M.B".
- FRANQUIA_CASCO e FRANQUIA_BLINDAGEM: retorne EXCLUSIVAMENTE o valor monetário sem "R$" (ex: "4.500,00" em FRANQUIA_CASCO e "5.000" em FRANQUIA_BLINDAGEM). NUNCA retorne palavras descritivas como "Reduzida", "Normal", "Obrigatória", "Majorada" ou porcentagens.
- PLACA ausente, em branco, "A definir" ou "Sem placa" -> retorne exatamente "A/C".
- Demais campos ausentes ou não aplicáveis -> retorne "-".
- Valores monetários fora de coberturas (VALOR_FIPE, PREMIO_A_VISTA, VALOR_PARCELA, TOTAL_RESTITUICAO, PREMIO_LIQUIDO, PREMIO_CASCO, PREMIO_RCF, PREMIO_ITEM_SAINDO): formato brasileiro com centavos e SEM "R$" (ex: "108.803,00").
- Valores monetários de COBERTURAS (DANOS_MATERIAIS, DANOS_CORPORAIS, DANOS_MORAIS, APP_MORTE, APP_INVALIDEZ, BLINDAGEM, FRANQUIA_BLINDAGEM): SEM "R$" e SEM ",00" (ex: "100.000").
- CASCO: se houver cobertura de casco/compreensiva contratada, retorne apenas a porcentagem FIPE SEM a palavra "FIPE" (ex: "100%"). Nunca retorne prêmio nem franquia.
- REGRA SOMENTE RCF (SEM CASCO): se o PDF NÃO tiver cobertura de Casco contratada (ou não encontrar cobertura de casco / seguro apenas terceiros/RCF), retorne obrigatoriamente CASCO = "RCF", FRANQUIA_CASCO = "0,00" e VALOR_FIPE = "0,00" em todos os itens.
- ASSISTENCIA_24H: NUNCA retorne apenas "Sim" ou "Não". Procure em todo o documento (coberturas, serviços, cláusulas e observações) e retorne o TIPO, PLANO ou LIMITE DE KM exato da assistência 24h (ex: "Completa", "Básica", "Km Livre", "400 km", "500 km", "1.000 km", "Guincho 300 km", "Plano VIP", "Essencial", "Plus"). Se não houver assistência contratada, retorne "-".
- VIDROS e CARRO_RESERVA: quando o PDF informar a modalidade/plano ou quantidade de dias (ex: "Completo", "Básico", "7 dias", "15 dias", "30 dias"), retorne esse tipo/descrição objetiva em vez de apenas "Sim". Se não contratado, retorne "-".
- GARANTIA_0KM: se o veículo que entra for Zero Km (ZERO_KM = "Sim"), preencha obrigatoriamente "90 dias".
- TIPO_ADICIONAL / BLINDAGEM / FRANQUIA_BLINDAGEM: se houver "Carroceria" ou "Equipamento" contratado, defina TIPO_ADICIONAL correspondente e preencha valor/franquia nesses campos; caso contrário, use "Blindagem".
- PREMIO_LIQUIDO (sem IOF), PREMIO_CASCO, PREMIO_RCF (DM+DC+DMO) e PREMIO_ITEM_SAINDO: preencha apenas se discriminados no PDF; senão "-".
- ITENS: extraia TODOS os veículos sem confundir CHASSI (17 chars), PLACA (7 chars ou "A/C") e COD_FIPE (ex: 515173-2).
  - Inclusão -> MOTIVO = "Inclusão"; Exclusão -> "Exclusão"; Substituição -> "Subs.Entra" (entra) / "Subs.Sai" (sai).
- DATAS (DD/MM/AAAA): DATA_INICIO_APOLICE e DATA_FIM_APOLICE da vigência original (ignore "Cálculo válido até"); DATA_COTACAO da data da cotação / 1º cálculo / emissão.
- PARCELAMENTO (PRIORIDADE PARA CARNÊ SEM JUROS):
  - Procure opções em "CARNÊ" / "Boleto" / "Ficha de compensação" e IGNORE "Cartão de Crédito" (e "Débito em conta" quando houver Carnê).
  - Liste todas em OPCOES_CARNE (parcelas inteiro, valorParcela sem R$, semJuros booleano). Se não houver ou for exclusão, retorne [].
  - Em PARCELAS e VALOR_PARCELA, escolha o MAIOR número de parcelas sem juros (taxa 0% ou quantidade x valor igual ao prêmio à vista). Se não houver sem juros ou for exclusão, retorne PARCELAS="1" e VALOR_PARCELA igual a PREMIO_A_VISTA.

      DOCUMENTO:
      ${textoPdf}
    `;

    const schema = {
      type: Type.OBJECT,
      properties: {
        SEGURADO: { type: Type.STRING },
        COMPANHIA: { type: Type.STRING },
        DATA_INICIO_APOLICE: { type: Type.STRING },
        DATA_FIM_APOLICE: { type: Type.STRING },
        DATA_COTACAO: { type: Type.STRING },
        VIGENCIA: { type: Type.STRING },
        MOTIVO_ENDOSSO: { type: Type.STRING },

        ITENS: {
          type: Type.ARRAY,
          description: "Lista completa de todos os veículos/itens do endosso",
          items: {
            type: Type.OBJECT,
            properties: {
              MOTIVO: {
                type: Type.STRING,
                description: "Inclusão, Exclusão, Subs.Entra ou Subs.Sai",
              },
              ITEM: {
                type: Type.STRING,
                description: "Número sequencial do item na apólice/frota",
              },
              MARCA: {
                type: Type.STRING,
                description:
                  "Fabricante/marca do veículo (usar VW para Volkswagen e M.B para Mercedes-Benz)",
              },
              MODELO: {
                type: Type.STRING,
                description: "Modelo e versão do veículo",
              },
              ANO_FABRICACAO: {
                type: Type.STRING,
                description: "Ano de fabricação (4 dígitos)",
              },
              ANO_MODELO: {
                type: Type.STRING,
                description: "Ano do modelo (4 dígitos)",
              },
              CHASSI: {
                type: Type.STRING,
                description: "Número do chassi do veículo (17 caracteres alfanuméricos)",
              },
              PLACA: {
                type: Type.STRING,
                description:
                  "Placa do veículo (7 caracteres, ex: SCS2B27). Caso não encontre a placa no PDF, retorne exatamente A/C",
              },
              FRANQUIA_CASCO: {
                type: Type.STRING,
                description:
                  "Apenas o valor monetário da franquia de casco sem R$ e sem tipo/descrição como Reduzida ou Obrigatória (ex: 4.500,00). Se não houver cobertura de casco (CASCO = RCF), retorne exatamente 0,00. Caso haja casco sem franquia informada, retorne -",
              },
              ZERO_KM: { type: Type.STRING, description: "Sim ou Não" },
              COD_FIPE: {
                type: Type.STRING,
                description: "Código da tabela FIPE (ex: 515173-2)",
              },
              VALOR_FIPE: {
                type: Type.STRING,
                description: "Valor do veículo na tabela FIPE sem R$ (ex: 108.803,00). Se não houver cobertura de casco contratada (CASCO = RCF), retorne exatamente 0,00",
              },
            },
            required: [
              "MOTIVO",
              "ITEM",
              "MARCA",
              "MODELO",
              "ANO_FABRICACAO",
              "ANO_MODELO",
              "CHASSI",
              "PLACA",
              "FRANQUIA_CASCO",
              "ZERO_KM",
              "COD_FIPE",
              "VALOR_FIPE",
            ],
          },
        },

        CASCO: {
          type: Type.STRING,
          description: "Porcentagem FIPE do casco sem a palavra FIPE (ex: 100%). Se não houver cobertura de casco contratada ou não encontrar casco no PDF (somente RCF), retorne exatamente RCF",
        },
        DANOS_MATERIAIS: {
          type: Type.STRING,
          description: "Valor sem R$ e sem ,00 (ex: 100.000)",
        },
        DANOS_CORPORAIS: {
          type: Type.STRING,
          description: "Valor sem R$ e sem ,00 (ex: 100.000)",
        },
        DANOS_MORAIS: {
          type: Type.STRING,
          description: "Valor sem R$ e sem ,00 (ex: 10.000)",
        },
        APP_MORTE: {
          type: Type.STRING,
          description: "Valor sem R$ e sem ,00 (ex: 10.000)",
        },
        APP_INVALIDEZ: {
          type: Type.STRING,
          description: "Valor sem R$ e sem ,00 (ex: 10.000)",
        },
        GARANTIA_0KM: {
          type: Type.STRING,
          description:
            "Sempre 90 dias quando o veículo for Zero Km (ZERO_KM = Sim), ou - se não se aplicar",
        },
        ASSISTENCIA_24H: {
          type: Type.STRING,
          description:
            "Tipo, plano ou limite de quilometragem da assistência 24h contratada (ex: Completa, Básica, Km Livre, 400 km, 500 km, Plano VIP, Guincho 300 km). Nunca retorne apenas Sim ou Não; retorne - se não contratada",
        },
        VIDROS: {
          type: Type.STRING,
          description:
            "Tipo ou plano de cobertura de vidros contratado (ex: Completo, Básico, Vidros + Retrovisores/Faróis) ou - se não contratado",
        },
        CARRO_RESERVA: {
          type: Type.STRING,
          description:
            "Modalidade ou prazo do carro reserva contratado (ex: 7 dias, 15 dias, 30 dias, Básico 7 dias) ou - se não contratado",
        },
        TIPO_ADICIONAL: {
          type: Type.STRING,
          description:
            "Identifica se a cobertura adicional é Blindagem, Carroceria ou Equipamento. Padrão: Blindagem",
        },
        BLINDAGEM: {
          type: Type.STRING,
          description:
            "Valor/limite contratado sem R$ e sem ,00 para Blindagem, Carroceria ou Equipamento (ou - se não houver)",
        },
        FRANQUIA_BLINDAGEM: {
          type: Type.STRING,
          description:
            "Apenas o valor monetário da franquia contratada sem R$, sem ,00 e sem palavras descritivas para Blindagem, Carroceria ou Equipamento (ou - se não houver)",
        },

        OPCOES_CARNE: {
          type: Type.ARRAY,
          description:
            "Todas as opções de parcelamento em Carnê/Boleto/Ficha de compensação (ignore Cartão de Crédito). Lista vazia se não houver tabela de carnê ou se for exclusão.",
          items: {
            type: Type.OBJECT,
            properties: {
              parcelas: {
                type: Type.INTEGER,
                description: "Número inteiro de parcelas (ex: 1, 2, 4, 6, 10)",
              },
              valorParcela: {
                type: Type.STRING,
                description: "Valor da parcela individual sem R$ (ex: 1.234,56)",
              },
              semJuros: {
                type: Type.BOOLEAN,
                description:
                  "true se for sem juros (0% / 0,00% ou total igual ao prêmio à vista), false se houver juros",
              },
            },
            required: ["parcelas", "valorParcela", "semJuros"],
          },
        },

        PREMIO_A_VISTA: { type: Type.STRING },
        PARCELAS: { type: Type.STRING },
        VALOR_PARCELA: { type: Type.STRING },
        TOTAL_RESTITUICAO: { type: Type.STRING },

        PREMIO_LIQUIDO: {
          type: Type.STRING,
          description:
            "Prêmio líquido total do endosso sem IOF e sem R$ (ou - se não informado)",
        },
        PREMIO_CASCO: {
          type: Type.STRING,
          description:
            "Prêmio específico de Casco sem R$, apenas se separado por cobertura no PDF (ou -)",
        },
        PREMIO_RCF: {
          type: Type.STRING,
          description:
            "Prêmio de RCF (DM + DC + DMO) sem R$, apenas se separado por cobertura no PDF (ou -)",
        },
        PREMIO_ITEM_SAINDO: {
          type: Type.STRING,
          description:
            "Prêmio anual do veículo saindo na substituição sem R$, se constar no PDF (ou -)",
        },
      },
      required: [
        "SEGURADO",
        "COMPANHIA",
        "DATA_INICIO_APOLICE",
        "DATA_FIM_APOLICE",
        "DATA_COTACAO",
        "VIGENCIA",
        "MOTIVO_ENDOSSO",
        "ITENS",
        "CASCO",
        "DANOS_MATERIAIS",
        "DANOS_CORPORAIS",
        "DANOS_MORAIS",
        "APP_MORTE",
        "APP_INVALIDEZ",
        "GARANTIA_0KM",
        "ASSISTENCIA_24H",
        "VIDROS",
        "CARRO_RESERVA",
        "TIPO_ADICIONAL",
        "BLINDAGEM",
        "FRANQUIA_BLINDAGEM",
        "OPCOES_CARNE",
        "PREMIO_A_VISTA",
        "PARCELAS",
        "VALOR_PARCELA",
        "TOTAL_RESTITUICAO",
        "PREMIO_LIQUIDO",
        "PREMIO_CASCO",
        "PREMIO_RCF",
        "PREMIO_ITEM_SAINDO",
      ],
    };

    const tApi = performance.now();
    const response = await gerarComTentativas(ai, prompt, schema);
    console.log(`[TEMPO] Gemini API: ${Math.round(performance.now() - tApi)} ms`);

    const dadosExtraidos = JSON.parse(String(response.text || "").trim());
    const dados = aplicarRegrasPorTipo(dadosExtraidos, tipoSelecionado);

    if (tipoSelecionado !== "exclusao") {
      const melhorCarne = selecionarMelhorCarneSemJuros(
        dados.OPCOES_CARNE,
        dados.PREMIO_A_VISTA,
        dados.PARCELAS,
        dados.VALOR_PARCELA
      );
      dados.PARCELAS = melhorCarne.PARCELAS;
      dados.VALOR_PARCELA = melhorCarne.VALOR_PARCELA;
      console.log(
        `Carnê sem juros selecionado: ${melhorCarne.PARCELAS}x de R$ ${melhorCarne.VALOR_PARCELA} (opções lidas: ${Array.isArray(dados.OPCOES_CARNE) ? dados.OPCOES_CARNE.length : 0})`
      );
    }

    const metaNome = extrairMetadadosNomeCalculo(
      nomeArquivoOriginal,
      dados.SEGURADO,
      tipoSelecionado
    );
    Object.assign(dados, metaNome);
    salvarNomeCacheSegurado(dados.SEGURADO, metaNome);

    salvarNoCache(chaveCache, dados);

    const bufferPptx = construirBufferPowerPoint(dados, tipoSelecionado);
    const pptxId = salvarPptxGeradoEmMemoria(
      bufferPptx,
      dados.NOME_ARQUIVO_PPTX
    );
    dados.PPTX_ID = pptxId;
    dados.PPTX_DOWNLOAD_URL = `/baixar-pptx/${pptxId}`;
    dados.PPTX_OPEN_LOCAL_URL = `/api/abrir-pptx/${pptxId}`;

    console.log(
      `[TEMPO] Total analisarPdf + PPTX: ${Math.round(performance.now() - tTotal)} ms | PPTX: ${dados.NOME_ARQUIVO_PPTX}.pptx`
    );

    return res.render("index", {
      dados,
      tipoSelecionado,
      erro: null,
      ehLocal: isRequisicaoLocal(req),
    });
  } catch (err) {
    console.error("Erro ao analisar PDF:", err);
    return res.render("index", {
      dados: null,
      tipoSelecionado,
      erro: `Falha ao processar o documento: ${err.message}`,
      ehLocal: isRequisicaoLocal(req),
    });
  }
};

exports.gerarPowerPoint = (req, res) => {
  const tipoSelecionado = normalizarTipo(req.body.tipoEndosso);

  try {
    const {
      tipoEndosso,
      DATA_INICIO_APOLICE,
      DATA_FIM_APOLICE,
      DATA_COTACAO,
      TIPO_ADICIONAL,
      ARQUIVO_CALCULO_ORIGEM,
      SEGURADO_ARQUIVO,
      MOV_ARQUIVO,
      NOME_ARQUIVO_PPTX,
      itens: rawItens,
      ...camposEditados
    } = req.body;

    const tipoAdicionalNormalizado = normalizarTipoAdicional(TIPO_ADICIONAL);
    camposEditados.CASCO = formatarCasco(camposEditados.CASCO);
    const semCasco = isSemCascoRCF(camposEditados.CASCO);
    aplicarFormatacaoCoberturas(camposEditados);

    const listaBruta = Array.isArray(rawItens)
      ? rawItens
      : rawItens && typeof rawItens === "object"
        ? Object.values(rawItens)
        : [criarItemVazio()];

    const listaItens = listaBruta.map((item) =>
      normalizarItem(item, item.MOTIVO, semCasco)
    );

    if (possuiItemZeroKm(listaItens)) {
      camposEditados.GARANTIA_0KM = "90 dias";
    }

    const pptxBuffer = carregarTemplateBuffer(tipoSelecionado);
    const zip = new PizZip(pptxBuffer);

    garantirLoopItensNoSlide(zip);
    atualizarCabecalhoAdicionalNoSlide(zip, tipoAdicionalNormalizado);
    const metricasAntes = obterMetricasTabelaDadosItem(zip);

    const doc = new Docxtemplater(zip, {
      paragraphLoop: true,
      linebreaks: true,
      delimiters: { start: "{{", end: "}}" },
      nullGetter() {
        return "";
      },
    });

    doc.render({
      ...camposEditados,
      itens: listaItens,
    });

    const zipRenderizado = doc.getZip();
    ajustarPosicaoElementosAbaixo(zipRenderizado, metricasAntes);

    const outBuffer = zipRenderizado.generate({
      type: "nodebuffer",
      compression: "DEFLATE",
    });

    // Define o nome do arquivo: PCOM_ENDOSSO_NOME DO SEGURADO_MOV.pptx
    let nomeBasePptx = sanitizarTrechoNomeArquivo(NOME_ARQUIVO_PPTX);

    if (!nomeBasePptx) {
      if (SEGURADO_ARQUIVO || MOV_ARQUIVO || ARQUIVO_CALCULO_ORIGEM) {
        const metaForm = extrairMetadadosNomeCalculo(
          ARQUIVO_CALCULO_ORIGEM,
          SEGURADO_ARQUIVO || camposEditados.SEGURADO,
          MOV_ARQUIVO || tipoSelecionado
        );
        nomeBasePptx = metaForm.NOME_ARQUIVO_PPTX;
      } else {
        const chaveSeg = String(camposEditados.SEGURADO || "")
          .trim()
          .toUpperCase();
        const cacheMeta = cacheNomePorSegurado.get(chaveSeg);
        if (cacheMeta && cacheMeta.NOME_ARQUIVO_PPTX) {
          nomeBasePptx = cacheMeta.NOME_ARQUIVO_PPTX;
        } else {
          const segFallback =
            sanitizarTrechoNomeArquivo(
              camposEditados.SEGURADO && camposEditados.SEGURADO !== "-"
                ? camposEditados.SEGURADO
                : "SEGURADO"
            ).toUpperCase() || "SEGURADO";
          nomeBasePptx = `PCOM_ENDOSSO_${segFallback}_${tipoSelecionado.toUpperCase()}`;
        }
      }
    }

    res.setHeader(
      "Content-Disposition",
      montarContentDispositionPptx(nomeBasePptx)
    );
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    );

    return res.send(outBuffer);
  } catch (err) {
    console.error("Erro ao gerar PPTX:", err);
    return res.render("index", {
      dados: null,
      tipoSelecionado,
      erro: `Erro ao preencher o template PowerPoint: ${err.message}`,
    });
  }
};

exports.baixarPowerPointGerado = (req, res) => {
  const id = String(req.params.id || "").trim();
  const item = cachePptxGerados.get(id);

  if (!item || !item.buffer) {
    return res
      .status(404)
      .send("Arquivo PCOM expirado na memória do servidor. Analise o PDF novamente.");
  }

  res.setHeader(
    "Content-Disposition",
    montarContentDispositionPptx(item.nomeBasePptx)
  );
  res.setHeader(
    "Content-Type",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  );

  return res.send(item.buffer);
};

exports.abrirPowerPointLocal = async (req, res) => {
  try {
    if (!isRequisicaoLocal(req)) {
      return res.status(403).json({
        ok: false,
        erro: "A abertura direta do PowerPoint só está disponível quando o sistema roda localmente no computador.",
      });
    }

    const id = String(req.params.id || "").trim();
    const item = cachePptxGerados.get(id);

    if (!item || !item.buffer) {
      return res.status(404).json({
        ok: false,
        erro: "Arquivo PCOM expirado. Analise o PDF novamente.",
      });
    }

    const pastaDownloads = path.join(os.homedir(), "Downloads");
    const pastaDestino = fs.existsSync(pastaDownloads)
      ? pastaDownloads
      : os.tmpdir();

    const caminhoFinal = salvarArquivoLocalDisponivel(
      pastaDestino,
      item.nomeBasePptx
    );
    fs.writeFileSync(caminhoFinal, item.buffer);

    await abrirArquivoNoSistemaOperacional(caminhoFinal);

    return res.json({
      ok: true,
      caminho: caminhoFinal,
      nomeArquivo: path.basename(caminhoFinal),
    });
  } catch (err) {
    console.error("Erro ao abrir PowerPoint localmente:", err);
    return res.status(500).json({
      ok: false,
      erro: `Não foi possível abrir o PowerPoint automaticamente: ${err.message}`,
    });
  }
};
