const APIBRASIL_URL =
  "https://gateway.apibrasil.io/api/v2/consulta/veiculos/credits";

function limparCodigo(valor) {
  return String(valor || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .trim();
}

function identificarTipoEntrada(codigoLimpo) {
  // Placa antiga (ABC1234) ou Mercosul (ABC1D23)
  if (/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(codigoLimpo)) {
    return "placa";
  }
  // Chassi / VIN (17 caracteres alfanuméricos)
  if (/^[A-Z0-9]{17}$/.test(codigoLimpo)) {
    return "chassi";
  }
  return null;
}

function formatarMarca(valor) {
  const str = String(valor || "").trim();
  if (!str) return "-";
  if (/volkswagen/i.test(str)) return "VW";
  return str.toUpperCase();
}

function formatarValorBR(valor) {
  if (typeof valor === "number" && Number.isFinite(valor)) {
    return valor.toLocaleString("pt-BR", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  let str = String(valor || "")
    .replace(/R\$\s*/gi, "")
    .replace(/\s+/g, "")
    .trim();

  if (!str || str === "-") return "-";

  if (str.includes(",") && str.includes(".")) {
    str =
      str.lastIndexOf(",") > str.lastIndexOf(".")
        ? str.replace(/\./g, "").replace(",", ".")
        : str.replace(/,/g, "");
  } else if (str.includes(",")) {
    str = str.replace(",", ".");
  } else if (
    (str.match(/\./g) || []).length > 1 ||
    /^-?[1-9]\d{0,2}\.\d{3}$/.test(str)
  ) {
    str = str.replace(/\./g, "");
  }

  const num = Number(str);
  if (!Number.isFinite(num)) return String(valor).trim();

  return num.toLocaleString("pt-BR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function extrairListaCandidatos(payload) {
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.response?.data)) return payload.response.data;
  if (Array.isArray(payload?.resultado)) return payload.resultado;

  const objetoCandidato = payload?.data || payload?.response || payload;
  if (
    objetoCandidato &&
    typeof objetoCandidato === "object" &&
    !Array.isArray(objetoCandidato) &&
    (objetoCandidato.marca ||
      objetoCandidato.modelo ||
      objetoCandidato.codigoFipe)
  ) {
    return [objetoCandidato];
  }

  return [];
}

function normalizarCandidato(item, codigoConsultado, tipoEntrada) {
  const placaRaw =
    item?.placa ||
    (tipoEntrada === "placa" ? codigoConsultado : "-");
  const chassiRaw =
    item?.chassi ||
    (tipoEntrada === "chassi" ? codigoConsultado : "-");

  return {
    placa: String(placaRaw || "-").toUpperCase(),
    chassi: String(chassiRaw || "-").toUpperCase(),
    marca: formatarMarca(item?.marca),
    modelo: String(item?.modelo || "-").trim(),
    codigoFipe: String(item?.codigoFipe || item?.codigo_fipe || "-").trim(),
    anoFabricacao: String(
      item?.anoFabricacao || item?.ano_fabricacao || "-"
    ).trim(),
    anoModelo: String(item?.anoModelo || item?.ano_modelo || "-").trim(),
    valorFipe: formatarValorBR(item?.valor || item?.valorFipe || item?.preco),
    confianca: item?.confianca || null,
    mesReferencia: item?.mesReferencia || item?.mes_referencia || null,
  };
}

exports.decodificarItem = async (req, res) => {
  try {
    const codigoLimpo = limparCodigo(req.body?.codigo);
    const tipoEntrada = identificarTipoEntrada(codigoLimpo);

    if (!tipoEntrada) {
      return res.status(400).json({
        ok: false,
        erro: "Informe uma placa válida (7 caracteres, ex: ABC1D23) ou um chassi válido (17 caracteres).",
      });
    }

    const tokenTela = String(req.body?.apiToken || "")
      .replace(/^["']|["']$/g, "")
      .trim();
    const tokenEnv = String(process.env.APIBRASIL_TOKEN || "")
      .replace(/^["']|["']$/g, "")
      .trim();
    const apiToken = tokenTela || tokenEnv;

    if (!apiToken) {
      return res.status(400).json({
        ok: false,
        erro: "Configure APIBRASIL_TOKEN no .env ou informe o token no campo da tela.",
      });
    }

    const tipoPlaca = (process.env.APIBRASIL_TIPO_PLACA || "fipe-chassi").trim();
    const tipoChassi = (process.env.APIBRASIL_TIPO_CHASSI || "").trim();

    if (tipoEntrada === "chassi" && !tipoChassi) {
      return res.status(400).json({
        ok: false,
        erro: "Para consultar por chassi, preencha APIBRASIL_TIPO_CHASSI no .env com o código do campo 'tipo' listado no painel da APIBrasil.",
      });
    }

    const homolog =
      typeof req.body?.homolog === "boolean"
        ? req.body.homolog
        : String(process.env.APIBRASIL_HOMOLOG || "false").toLowerCase() ===
          "true";

    const bodyEnvio =
      tipoEntrada === "placa"
        ? { tipo: tipoPlaca, placa: codigoLimpo, homolog }
        : { tipo: tipoChassi, chassi: codigoLimpo, homolog };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);

    let resposta;
    try {
      resposta = await fetch(APIBRASIL_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + apiToken,
        },
        body: JSON.stringify(bodyEnvio),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const payload = await resposta.json().catch(() => null);

    if (!resposta.ok || payload?.error === true) {
      const mensagem =
        payload?.message ||
        payload?.mensagem ||
        "Falha na consulta (HTTP " + resposta.status + ").";
      return res.status(resposta.status >= 400 ? resposta.status : 502).json({
        ok: false,
        erro: mensagem,
      });
    }

    const candidatosBrutos = extrairListaCandidatos(payload);
    if (candidatosBrutos.length === 0) {
      console.warn(
        "Decodificador: resposta recebida sem lista esperada. Chaves:",
        Object.keys(payload || {})
      );
      return res.status(404).json({
        ok: false,
        erro: "Nenhum veículo encontrado para " + codigoLimpo + ".",
      });
    }

    const itens = candidatosBrutos.map((it) =>
      normalizarCandidato(it, codigoLimpo, tipoEntrada)
    );

    return res.json({
      ok: true,
      tipoEntrada,
      codigoConsultado: codigoLimpo,
      homolog,
      itens,
    });
  } catch (err) {
    console.error("Erro no decodificador de item:", err);
    const msg =
      err?.name === "AbortError"
        ? "Tempo limite excedido ao consultar a API."
        : "Erro ao consultar o veículo: " + err.message;
    return res.status(500).json({ ok: false, erro: msg });
  }
};