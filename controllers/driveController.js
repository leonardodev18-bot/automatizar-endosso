const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pdfParse = require("pdf-parse");
const { GoogleGenAI, Type } = require("@google/genai");

const CREDENTIALS_PATH = path.join(__dirname, "..", "credentials.json");
const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.readonly";

const TTL_PASTAS_MS = 3 * 60 * 1000;
const MAX_PDFS_ANALISAR = 10;
const MAX_BYTES_PDF = 25 * 1024 * 1024;
const MAX_BYTES_PDF_OCR = 12 * 1024 * 1024;
const MAX_CACHE_DRIVE = 50;

const cacheTokens = new Map();
const cacheArvorePastas = new Map();
const cacheExtracaoDrive = new Map();
const modelosIndisponiveisDrive = new Set();
const modelosSemThinkingDrive = new Set();

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input)
    ? input
    : Buffer.from(String(input), "utf-8");
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function limparAspas(valor) {
  return String(valor || "")
    .trim()
    .replace(/^["']|["']$/g, "")
    .trim();
}

function extrairFolderId(valor) {
  const str = limparAspas(valor);
  if (!str) return "";

  const matchFolders = str.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (matchFolders) return matchFolders[1];

  const matchQueryId = str.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (matchQueryId) return matchQueryId[1];

  if (/^[a-zA-Z0-9_-]{10,}$/.test(str)) {
    return str;
  }

  return "";
}

function obterRootFolderId(overrideTela) {
  return (
    extrairFolderId(overrideTela) ||
    extrairFolderId(process.env.GOOGLE_DRIVE_FOLDER_ID)
  );
}

function tentarParseJsonServiceAccount(textoBruto) {
  const texto = limparAspas(textoBruto);
  if (!texto) return null;

  try {
    const obj = JSON.parse(texto);
    if (obj?.client_email && obj?.private_key) return obj;
  } catch (_) {
    try {
      const decodificado = Buffer.from(texto, "base64").toString("utf-8");
      const obj = JSON.parse(decodificado);
      if (obj?.client_email && obj?.private_key) return obj;
    } catch (_2) {
      return null;
    }
  }
  return null;
}

function obterCredenciaisServiceAccount(overrideJson) {
  if (overrideJson) {
    const parsedOverride = tentarParseJsonServiceAccount(overrideJson);
    if (parsedOverride) {
      return {
        clientEmail: String(parsedOverride.client_email).trim(),
        privateKey: String(parsedOverride.private_key).replace(/\\n/g, "\n"),
      };
    }
  }

  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    const parsedEnvJson = tentarParseJsonServiceAccount(
      process.env.GOOGLE_SERVICE_ACCOUNT_JSON
    );
    if (parsedEnvJson) {
      return {
        clientEmail: String(parsedEnvJson.client_email).trim(),
        privateKey: String(parsedEnvJson.private_key).replace(/\\n/g, "\n"),
      };
    }
  }

  const clientEmailEnv = limparAspas(process.env.GOOGLE_CLIENT_EMAIL);
  const privateKeyEnv = limparAspas(process.env.GOOGLE_PRIVATE_KEY).replace(
    /\\n/g,
    "\n"
  );

  if (clientEmailEnv && privateKeyEnv.includes("PRIVATE KEY")) {
    return {
      clientEmail: clientEmailEnv,
      privateKey: privateKeyEnv,
    };
  }

  if (fs.existsSync(CREDENTIALS_PATH)) {
    try {
      const parsedFile = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, "utf-8"));
      if (parsedFile?.client_email && parsedFile?.private_key) {
        return {
          clientEmail: String(parsedFile.client_email).trim(),
          privateKey: String(parsedFile.private_key).replace(/\\n/g, "\n"),
        };
      }
    } catch (err) {
      console.warn("Aviso ao ler credentials.json:", err.message);
    }
  }

  return null;
}

async function obterAccessTokenDrive(credenciais) {
  const agoraMs = Date.now();
  const emCache = cacheTokens.get(credenciais.clientEmail);
  if (emCache && emCache.expiraEmMs - agoraMs > 5 * 60 * 1000) {
    return emCache.token;
  }

  const agoraSeg = Math.floor(agoraMs / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iss: credenciais.clientEmail,
    scope: DRIVE_SCOPE,
    aud: OAUTH_TOKEN_URL,
    iat: agoraSeg,
    exp: agoraSeg + 3600,
  };

  const unsignedJwt = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(
    JSON.stringify(payload)
  )}`;

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsignedJwt);
  signer.end();
  const signature = signer.sign(credenciais.privateKey);
  const assertion = `${unsignedJwt}.${base64UrlEncode(signature)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const resp = await fetch(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
      signal: controller.signal,
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.access_token) {
      const detalhe =
        data.error_description || data.error || `HTTP ${resp.status}`;
      throw new Error(
        `Falha ao autenticar Conta de Serviço no Google (${detalhe}). Verifique GOOGLE_CLIENT_EMAIL e GOOGLE_PRIVATE_KEY.`
      );
    }

    const expiresInSeg = Number(data.expires_in) || 3600;
    cacheTokens.set(credenciais.clientEmail, {
      token: data.access_token,
      expiraEmMs: agoraMs + expiresInSeg * 1000,
    });

    return data.access_token;
  } finally {
    clearTimeout(timer);
  }
}

async function driveApiJson(accessToken, endpointPath, queryParams = {}) {
  const url = new URL(`${DRIVE_API_BASE}${endpointPath}`);
  url.searchParams.set("supportsAllDrives", "true");
  url.searchParams.set("includeItemsFromAllDrives", "true");
  if (endpointPath === "/files") {
    url.searchParams.set("corpora", "allDrives");
  }

  for (const [chave, valor] of Object.entries(queryParams)) {
    if (valor !== undefined && valor !== null && valor !== "") {
      url.searchParams.set(chave, String(valor));
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);

  try {
    const resp = await fetch(url.toString(), {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });

    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msgGoogle =
        payload?.error?.message || `Erro HTTP ${resp.status} na Google Drive API`;
      if (resp.status === 404) {
        throw new Error(
          `Pasta não encontrada no Google Drive (${msgGoogle}). Confirme o ID e compartilhe a pasta principal com o e-mail da Conta de Serviço como Leitor.`
        );
      }
      if (resp.status === 403) {
        throw new Error(
          `Acesso negado pela Google Drive API (${msgGoogle}). Confirme se a Google Drive API está ativada no Google Cloud e se a pasta está compartilhada com a Conta de Serviço.`
        );
      }
      throw new Error(msgGoogle);
    }

    return payload;
  } finally {
    clearTimeout(timer);
  }
}

async function driveDownloadBuffer(accessToken, fileId) {
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(
    fileId
  )}?alt=media&supportsAllDrives=true`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35000);

  try {
    const resp = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });

    if (!resp.ok) {
      throw new Error(`Falha ao baixar PDF do Drive (HTTP ${resp.status}).`);
    }

    return Buffer.from(await resp.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

function escaparQueryDrive(str) {
  return String(str || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function listarArquivosPaginado(accessToken, q, fields, maxPaginas = 4) {
  const acumulado = [];
  let pageToken = "";

  for (let pagina = 0; pagina < maxPaginas; pagina++) {
    const data = await driveApiJson(accessToken, "/files", {
      q,
      fields: `nextPageToken,files(${fields})`,
      pageSize: 200,
      pageToken,
    });

    if (Array.isArray(data.files)) {
      acumulado.push(...data.files);
    }
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }

  return acumulado;
}

async function mapearArvoreSegurados(
  accessToken,
  rootFolderId,
  forcarAtualizacao = false
) {
  const agora = Date.now();
  const emCache = cacheArvorePastas.get(rootFolderId);
  if (!forcarAtualizacao && emCache && agora - emCache.criadoEm < TTL_PASTAS_MS) {
    return emCache;
  }

  const infoRaiz = await driveApiJson(
    accessToken,
    `/files/${encodeURIComponent(rootFolderId)}`,
    { fields: "id,name,mimeType" }
  );

  const qDiretas = `'${escaparQueryDrive(
    rootFolderId
  )}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;

  const subpastasDiretas = await listarArquivosPaginado(
    accessToken,
    qDiretas,
    "id,name,parents,modifiedTime",
    5
  );

  subpastasDiretas.sort((a, b) =>
    String(a.name || "").localeCompare(String(b.name || ""), "pt-BR", {
      sensitivity: "base",
    })
  );

  const pastaParaSegurado = new Map();
  const subpastasPorSegurado = new Map();

  pastaParaSegurado.set(rootFolderId, {
    seguradoId: rootFolderId,
    seguradoNome: infoRaiz?.name || "Pasta Principal",
    caminho: infoRaiz?.name || "Pasta Principal",
  });

  for (const pasta of subpastasDiretas) {
    pastaParaSegurado.set(pasta.id, {
      seguradoId: pasta.id,
      seguradoNome: pasta.name,
      caminho: pasta.name,
    });
    subpastasPorSegurado.set(pasta.id, new Set([pasta.id]));
  }

  // Mapeia subpastas internas (ex: Segurado / Vigência 2026 / Endossos)
  if (subpastasDiretas.length > 0) {
    try {
      const todasPastasVisiveis = await listarArquivosPaginado(
        accessToken,
        "mimeType = 'application/vnd.google-apps.folder' and trashed = false",
        "id,name,parents",
        5
      );

      const indicePastas = new Map();
      for (const p of todasPastasVisiveis) {
        indicePastas.set(p.id, p);
      }

      for (const p of todasPastasVisiveis) {
        if (pastaParaSegurado.has(p.id)) continue;

        const trilhaNomes = [p.name];
        let cursor = p;
        let seguradoAncestral = null;

        for (let nivel = 0; nivel < 6; nivel++) {
          const paiId = Array.isArray(cursor?.parents) ? cursor.parents[0] : null;
          if (!paiId) break;

          if (pastaParaSegurado.has(paiId) && paiId !== rootFolderId) {
            seguradoAncestral = pastaParaSegurado.get(paiId);
            break;
          }

          const pastaPai = indicePastas.get(paiId);
          if (!pastaPai) break;
          trilhaNomes.unshift(pastaPai.name);
          cursor = pastaPai;
        }

        if (seguradoAncestral) {
          pastaParaSegurado.set(p.id, {
            seguradoId: seguradoAncestral.seguradoId,
            seguradoNome: seguradoAncestral.seguradoNome,
            caminho: `${seguradoAncestral.seguradoNome} / ${trilhaNomes.join(" / ")}`,
          });
          const conj = subpastasPorSegurado.get(seguradoAncestral.seguradoId);
          if (conj) conj.add(p.id);
        }
      }
    } catch (err) {
      console.warn("Aviso ao mapear subpastas internas:", err.message);
    }
  }

  const arvore = {
    criadoEm: agora,
    rootFolderId,
    rootFolderName: infoRaiz?.name || "Apólices",
    segurados: subpastasDiretas.map((p) => ({ id: p.id, nome: p.name })),
    pastaParaSegurado,
    subpastasPorSegurado,
  };

  cacheArvorePastas.set(rootFolderId, arvore);
  return arvore;
}

async function garantirSubpastasDoSegurado(accessToken, arvore, seguradoId) {
  if (!seguradoId || !arvore.subpastasPorSegurado.has(seguradoId)) return;

  const conjunto = arvore.subpastasPorSegurado.get(seguradoId);
  const infoSegurado = arvore.pastaParaSegurado.get(seguradoId);

  const qFilhas = `'${escaparQueryDrive(
    seguradoId
  )}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;

  const filhas = await listarArquivosPaginado(
    accessToken,
    qFilhas,
    "id,name,parents",
    2
  );

  for (const f of filhas) {
    conjunto.add(f.id);
    if (!arvore.pastaParaSegurado.has(f.id) && infoSegurado) {
      arvore.pastaParaSegurado.set(f.id, {
        seguradoId,
        seguradoNome: infoSegurado.seguradoNome,
        caminho: `${infoSegurado.seguradoNome} / ${f.name}`,
      });
    }
  }
}

function limparCodigoVeiculo(valor) {
  return String(valor || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .trim();
}

function identificarTipoCodigo(codigoLimpo) {
  if (/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(codigoLimpo)) return "placa";
  if (/^[A-Z0-9]{17}$/.test(codigoLimpo)) return "chassi";
  return null;
}

function converterPlacaEquivalente(placaLimpa) {
  if (!/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(placaLimpa)) return null;
  const mapa = "ABCDEFGHIJ";
  const quinto = placaLimpa[4];

  if (/\d/.test(quinto)) {
    return `${placaLimpa.slice(0, 4)}${mapa[Number(quinto)]}${placaLimpa.slice(5)}`;
  }

  const idx = mapa.indexOf(quinto);
  return idx !== -1
    ? `${placaLimpa.slice(0, 4)}${idx}${placaLimpa.slice(5)}`
    : null;
}

function gerarVariantesBuscaDrive(codigoLimpo, tipoEntrada) {
  if (tipoEntrada === "placa") {
    const comHifen = `${codigoLimpo.slice(0, 3)}-${codigoLimpo.slice(3)}`;
    const equiv = converterPlacaEquivalente(codigoLimpo);
    const lista = [codigoLimpo, comHifen];
    if (equiv && equiv !== codigoLimpo) {
      lista.push(equiv, `${equiv.slice(0, 3)}-${equiv.slice(3)}`);
    }
    return [...new Set(lista)];
  }
  return [codigoLimpo];
}

function criarRegexVeiculoNoTexto(codigoLimpo, tipoEntrada) {
  if (tipoEntrada === "placa") {
    const p1 = `${codigoLimpo.slice(0, 3)}[\\s\\-./]*${codigoLimpo.slice(3)}`;
    const equiv = converterPlacaEquivalente(codigoLimpo);
    const padrao =
      equiv && equiv !== codigoLimpo
        ? `(?:${p1}|${equiv.slice(0, 3)}[\\s\\-./]*${equiv.slice(3)})`
        : p1;
    return new RegExp(`(?<![A-Z0-9])${padrao}(?![A-Z0-9])`, "gi");
  }

  const chars = codigoLimpo.split("").join("[\\s\\-]*");
  return new RegExp(`(?<![A-Z0-9])${chars}(?![A-Z0-9])`, "gi");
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

function formatarValorMonetarioOpcional(valor) {
  const num = parseNumeroBR(valor);
  return num > 0 ? formatarMoedaBR(num) : "-";
}

function formatarFranquiaMonetaria(valor) {
  const str = String(valor || "").trim();
  if (!str || str === "-") return "-";

  const matchComCifrao = str.match(
    /R\$\s*([\d.]+(?:,\d{1,2})?|\d+(?:\.\d{1,2})?)/i
  );
  const semPercentual = str.replace(/\d+(?:[.,]\d+)?\s*%/g, " ");
  const matchNumero =
    matchComCifrao ||
    semPercentual.match(/(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+,\d{1,2}|\d+)/);

  if (!matchNumero) return "-";
  const num = parseNumeroBR(matchNumero[1]);
  return num > 0 ? formatarMoedaBR(num) : "-";
}

function formatarMarcaPadrao(valor) {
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
  if (!dataUTC) return "-";
  const dia = String(dataUTC.getUTCDate()).padStart(2, "0");
  const mes = String(dataUTC.getUTCMonth() + 1).padStart(2, "0");
  const ano = dataUTC.getUTCFullYear();
  return `${dia}/${mes}/${ano}`;
}

function salvarCacheDrive(chave, valor) {
  if (cacheExtracaoDrive.size >= MAX_CACHE_DRIVE) {
    const primeira = cacheExtracaoDrive.keys().next().value;
    cacheExtracaoDrive.delete(primeira);
  }
  cacheExtracaoDrive.set(chave, JSON.parse(JSON.stringify(valor)));
}

function montarContextoPdfVeiculo(textoBruto, regexVeiculo) {
  const limpo = String(textoBruto || "")
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();

  if (limpo.length <= 28000) return limpo;

  const cabecalho = limpo.slice(0, 5800);
  const janelas = [];
  const cloneRegex = new RegExp(regexVeiculo.source, "gi");
  let match;

  while ((match = cloneRegex.exec(limpo)) !== null) {
    const inicio = Math.max(5800, match.index - 2400);
    const fim = Math.min(limpo.length, match.index + 4800);

    if (janelas.length > 0 && inicio <= janelas[janelas.length - 1].fim + 300) {
      janelas[janelas.length - 1].fim = Math.max(
        janelas[janelas.length - 1].fim,
        fim
      );
    } else {
      janelas.push({ inicio, fim });
    }
    if (janelas.length >= 6) break;
  }

  let trechosVeiculo = "";
  for (const jan of janelas) {
    const pedaco = limpo.slice(jan.inicio, jan.fim);
    if ((trechosVeiculo + pedaco).length > 24000) break;
    trechosVeiculo += `\n\n--- [TRECHO DO VEÍCULO NO DOCUMENTO] ---\n${pedaco}`;
  }

  return `${cabecalho}${trechosVeiculo}`;
}

function montarConfigGeminiDrive(modelo, schema, abortSignal) {
  const config = {
    responseMimeType: "application/json",
    responseSchema: schema,
    abortSignal,
  };

  if (!modelosSemThinkingDrive.has(modelo)) {
    if (/^gemini-2\.5-flash/i.test(modelo)) {
      config.thinkingConfig = { thinkingBudget: 0 };
    } else if (/^gemini-3/i.test(modelo)) {
      config.thinkingConfig = { thinkingLevel: "LOW" };
    }
  }

  return config;
}

async function gerarComTentativasDrive(ai, contents, schema) {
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
    if (modelosIndisponiveisDrive.has(modelo)) continue;

    for (let tentativa = 0; tentativa <= atrasosMs.length; tentativa++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 32000);

      try {
        const resposta = await ai.models.generateContent({
          model: modelo,
          contents,
          config: montarConfigGeminiDrive(modelo, schema, controller.signal),
        });
        clearTimeout(timer);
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

        if (erroThinking && !modelosSemThinkingDrive.has(modelo)) {
          modelosSemThinkingDrive.add(modelo);
          tentativa--;
          continue;
        }

        const indisponivel =
          err?.status === 404 ||
          msg.includes("404") ||
          msg.includes("NOT_FOUND") ||
          msg.includes("no longer available");

        if (indisponivel) {
          modelosIndisponiveisDrive.add(modelo);
          break;
        }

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

        if (!temporario) throw err;

        if (tentativa < atrasosMs.length) {
          await new Promise((r) => setTimeout(r, atrasosMs[tentativa]));
        }
      }
    }
  }

  throw (
    ultimoErro ||
    new Error("Nenhum modelo Gemini disponível para analisar a apólice.")
  );
}

const SCHEMA_PREMIO_APOLICE = {
  type: Type.OBJECT,
  properties: {
    VEICULO_ENCONTRADO: { type: Type.BOOLEAN },
    TIPO_DOCUMENTO: {
      type: Type.STRING,
      description:
        "Apólice, Endosso de Inclusão, Endosso de Substituição, Endosso de Exclusão, Cotação/Proposta ou Outro",
    },
    PAPEL_DO_VEICULO: {
      type: Type.STRING,
      description: "Ativo/Segurado, Entrando ou Saindo/Excluído",
    },
    SEGURADO: { type: Type.STRING },
    COMPANHIA: { type: Type.STRING },
    NUMERO_APOLICE: { type: Type.STRING },
    NUMERO_ENDOSSO: { type: Type.STRING },
    DATA_INICIO_VIGENCIA: { type: Type.STRING },
    DATA_FIM_VIGENCIA: { type: Type.STRING },
    DATA_EMISSAO: { type: Type.STRING },
    ITEM: { type: Type.STRING },
    PLACA: { type: Type.STRING },
    CHASSI: { type: Type.STRING },
    MARCA: { type: Type.STRING },
    MODELO: { type: Type.STRING },
    ANO_MODELO: { type: Type.STRING },
    VALOR_FIPE: { type: Type.STRING },
    FRANQUIA_CASCO: { type: Type.STRING },
    PREMIO_CASCO: { type: Type.STRING },
    PREMIO_RCF: { type: Type.STRING },
    PREMIO_OUTROS: { type: Type.STRING },
    PREMIO_LIQUIDO_ITEM: { type: Type.STRING },
    PREMIO_TOTAL_COM_IOF_ITEM: { type: Type.STRING },
    PERIODO_PREMIO: {
      type: Type.STRING,
      description: "Anual ou Pró-rata",
    },
    OBSERVACAO: { type: Type.STRING },
  },
  required: [
    "VEICULO_ENCONTRADO",
    "TIPO_DOCUMENTO",
    "PAPEL_DO_VEICULO",
    "SEGURADO",
    "COMPANHIA",
    "NUMERO_APOLICE",
    "NUMERO_ENDOSSO",
    "DATA_INICIO_VIGENCIA",
    "DATA_FIM_VIGENCIA",
    "DATA_EMISSAO",
    "ITEM",
    "PLACA",
    "CHASSI",
    "MARCA",
    "MODELO",
    "ANO_MODELO",
    "VALOR_FIPE",
    "FRANQUIA_CASCO",
    "PREMIO_CASCO",
    "PREMIO_RCF",
    "PREMIO_OUTROS",
    "PREMIO_LIQUIDO_ITEM",
    "PREMIO_TOTAL_COM_IOF_ITEM",
    "PERIODO_PREMIO",
    "OBSERVACAO",
  ],
};

function montarPromptExtracaoPremio(
  codigoLimpo,
  tipoEntrada,
  variantes,
  nomeArquivo,
  nomeSubpastaSegurado
) {
  return `
Analise este PDF de seguro automóvel/frota da subpasta do segurado "${nomeSubpastaSegurado}" (arquivo: "${nomeArquivo}").
Localize especificamente o veículo consultado por ${tipoEntrada.toUpperCase()}: "${codigoLimpo}" (variantes aceitas: ${variantes.join(", ")}).

Regras obrigatórias:
1. Se o veículo consultado NÃO constar neste documento, retorne VEICULO_ENCONTRADO = false e "-" nos campos textuais.
2. Classifique TIPO_DOCUMENTO como: "Apólice", "Endosso de Inclusão", "Endosso de Substituição", "Endosso de Exclusão", "Cotação/Proposta" ou "Outro".
3. Em PAPEL_DO_VEICULO: retorne "Saindo/Excluído" se o documento excluir este veículo ou se ele for o item saindo em substituição; "Entrando" se estiver sendo incluído; "Ativo/Segurado" se for item regular da apólice.
4. PRÊMIO DO ITEM (formato brasileiro com centavos e SEM "R$", ex: "5.420,18"):
   - Em apólice de frota com vários veículos, extraia SOMENTE os prêmios referentes ao item do veículo consultado (não use o prêmio total da frota inteira).
   - Preencha PREMIO_CASCO (Casco do item), PREMIO_RCF (DM + DC + DMO do item), PREMIO_OUTROS (APP, Assistência, Vidros, Carro Reserva, Blindagem/Carroceria/Equipamento do item) e PREMIO_LIQUIDO_ITEM (prêmio líquido total sem IOF deste item).
5. MARCA: use "VW" para Volkswagen e "M.B" para Mercedes-Benz.
6. FRANQUIA_CASCO: somente o valor monetário sem "R$" e sem palavras como "Reduzida" ou "Obrigatória".
7. DATAS (DD/MM/AAAA): DATA_INICIO_VIGENCIA e DATA_FIM_VIGENCIA da apólice/endosso (ignore data de validade de cotação).
`;
}

async function buscarArquivosCandidatosDrive(
  accessToken,
  arvore,
  variantes,
  seguradoId
) {
  if (seguradoId) {
    await garantirSubpastasDoSegurado(accessToken, arvore, seguradoId);
  }

  const pastasPermitidas = seguradoId
    ? arvore.subpastasPorSegurado.get(seguradoId) || new Set([seguradoId])
    : new Set(arvore.pastaParaSegurado.keys());

  const clausulasTexto = [];
  for (const v of variantes) {
    const esc = escaparQueryDrive(v);
    clausulasTexto.push(`fullText contains '${esc}'`);
    clausulasTexto.push(`name contains '${esc}'`);
  }

  const qFullText = `mimeType = 'application/pdf' and trashed = false and (${clausulasTexto.join(
    " or "
  )})`;

  const encontradosGlobal = await listarArquivosPaginado(
    accessToken,
    qFullText,
    "id,name,parents,modifiedTime,size,webViewLink",
    3
  );

  const candidatosMap = new Map();
  for (const arq of encontradosGlobal) {
    const pais = Array.isArray(arq.parents) ? arq.parents : [];
    if (pais.some((p) => pastasPermitidas.has(p))) {
      candidatosMap.set(arq.id, arq);
    }
  }

  // Fallback: varredura direta na subpasta quando o PDF é novo ou escaneado
  if (candidatosMap.size === 0) {
    const pastasParaVarrer =
      seguradoId || arvore.segurados.length <= 15
        ? Array.from(pastasPermitidas)
        : [];

    for (let i = 0; i < pastasParaVarrer.length; i += 18) {
      const lote = pastasParaVarrer.slice(i, i + 18);
      const parentsOr = lote
        .map((id) => `'${escaparQueryDrive(id)}' in parents`)
        .join(" or ");
      const qDireta = `mimeType = 'application/pdf' and trashed = false and (${parentsOr})`;

      const data = await driveApiJson(accessToken, "/files", {
        q: qDireta,
        fields: "files(id,name,parents,modifiedTime,size,webViewLink)",
        orderBy: "modifiedTime desc",
        pageSize: seguradoId ? 16 : 12,
      });

      for (const arq of data.files || []) {
        candidatosMap.set(arq.id, arq);
      }
    }
  }

  const lista = Array.from(candidatosMap.values());
  lista.sort((a, b) =>
    String(b.modifiedTime || "").localeCompare(String(a.modifiedTime || ""))
  );

  return lista.slice(0, MAX_PDFS_ANALISAR);
}

function enriquecerResultadoApolice(extraido, arquivo, infoPasta) {
  const hoje = dataHojeBrasilUTC();
  const dtInicio = parseDataBR(extraido.DATA_INICIO_VIGENCIA);
  const dtFim = parseDataBR(extraido.DATA_FIM_VIGENCIA);
  const dtEmissao = parseDataBR(extraido.DATA_EMISSAO);

  const tipoDoc = String(extraido.TIPO_DOCUMENTO || "Apólice").trim();
  const papel = String(extraido.PAPEL_DO_VEICULO || "Ativo/Segurado").trim();

  const ehExclusao =
    /exclus|cancel/i.test(tipoDoc) || /saindo|exclu/i.test(papel);
  const ehCotacao = /cota[çc][ãa]o|proposta|or[çc]amento/i.test(tipoDoc);

  let statusVigencia = "Vigência a confirmar";
  let codigoStatus = "indefinida";

  if (ehExclusao) {
    statusVigencia = "Excluído / Substituído";
    codigoStatus = "excluido";
  } else if (ehCotacao) {
    statusVigencia = "Cotação / Proposta";
    codigoStatus = "cotacao";
  } else if (dtFim) {
    if (hoje.getTime() > dtFim.getTime()) {
      statusVigencia = "Vencida";
      codigoStatus = "vencida";
    } else if (dtInicio && hoje.getTime() < dtInicio.getTime()) {
      statusVigencia = "Vigência Futura";
      codigoStatus = "futura";
    } else {
      statusVigencia = "Vigente";
      codigoStatus = "vigente";
    }
  }

  const msDia = 1000 * 60 * 60 * 24;
  const diasVigenciaDocumento =
    dtInicio && dtFim && dtFim >= dtInicio
      ? Math.max(1, Math.round((dtFim.getTime() - dtInicio.getTime()) / msDia))
      : null;

  const diasRestantesHoje =
    dtFim && dtFim >= hoje
      ? Math.max(0, Math.round((dtFim.getTime() - hoje.getTime()) / msDia))
      : 0;

  const cascoNum = parseNumeroBR(extraido.PREMIO_CASCO);
  const rcfNum = parseNumeroBR(extraido.PREMIO_RCF);
  const outrosNum = parseNumeroBR(extraido.PREMIO_OUTROS);
  let liquidoNum = parseNumeroBR(extraido.PREMIO_LIQUIDO_ITEM);
  const brutoIofNum = parseNumeroBR(extraido.PREMIO_TOTAL_COM_IOF_ITEM);

  if (liquidoNum <= 0 && (cascoNum > 0 || rcfNum > 0 || outrosNum > 0)) {
    liquidoNum = cascoNum + rcfNum + outrosNum;
  }

  const ehProRata =
    /pr[óo][\s-]*rata/i.test(String(extraido.PERIODO_PREMIO || "")) ||
    (diasVigenciaDocumento !== null &&
      diasVigenciaDocumento > 0 &&
      diasVigenciaDocumento < 350);

  let premioCascoAnualizado = "-";
  let premioLiquidoAnualizado = "-";

  if (ehProRata && diasVigenciaDocumento && diasVigenciaDocumento > 0) {
    if (cascoNum > 0) {
      premioCascoAnualizado = formatarMoedaBR(
        (cascoNum / diasVigenciaDocumento) * 365
      );
    }
    if (liquidoNum > 0) {
      premioLiquidoAnualizado = formatarMoedaBR(
        (liquidoNum / diasVigenciaDocumento) * 365
      );
    }
  }

  let valorSugeridoSubstituicao = "-";
  let rotuloSugeridoSubstituicao = "";
  if (cascoNum > 0) {
    valorSugeridoSubstituicao =
      ehProRata && premioCascoAnualizado !== "-"
        ? premioCascoAnualizado
        : formatarMoedaBR(cascoNum);
    rotuloSugeridoSubstituicao =
      ehProRata && premioCascoAnualizado !== "-"
        ? "Casco Anualizado (365d)"
        : "Prêmio Casco";
  } else if (liquidoNum > 0) {
    valorSugeridoSubstituicao =
      ehProRata && premioLiquidoAnualizado !== "-"
        ? premioLiquidoAnualizado
        : formatarMoedaBR(liquidoNum);
    rotuloSugeridoSubstituicao =
      ehProRata && premioLiquidoAnualizado !== "-"
        ? "Líquido Anualizado (365d)"
        : "Prêmio Líquido";
  } else if (brutoIofNum > 0) {
    valorSugeridoSubstituicao = formatarMoedaBR(brutoIofNum);
    rotuloSugeridoSubstituicao = "Prêmio Total (c/ IOF)";
  }

  return {
    arquivoId: arquivo.id,
    arquivoNome: arquivo.name,
    arquivoLink:
      arquivo.webViewLink ||
      `https://drive.google.com/file/d/${arquivo.id}/view`,
    arquivoModificadoEm: arquivo.modifiedTime || "",
    subpastaSegurado: infoPasta?.seguradoNome || "Pasta Principal",
    caminhoPasta: infoPasta?.caminho || infoPasta?.seguradoNome || "-",

    statusVigencia,
    codigoStatus,
    tipoDocumento: tipoDoc,
    papelVeiculo: papel,
    segurado: String(extraido.SEGURADO || infoPasta?.seguradoNome || "-").trim(),
    companhia: String(extraido.COMPANHIA || "-").trim(),
    numeroApolice: String(extraido.NUMERO_APOLICE || "-").trim(),
    numeroEndosso: String(extraido.NUMERO_ENDOSSO || "-").trim(),
    dataInicioVigencia: dtInicio
      ? formatarDataBR(dtInicio)
      : String(extraido.DATA_INICIO_VIGENCIA || "-"),
    dataFimVigencia: dtFim
      ? formatarDataBR(dtFim)
      : String(extraido.DATA_FIM_VIGENCIA || "-"),
    dataEmissao: dtEmissao
      ? formatarDataBR(dtEmissao)
      : String(extraido.DATA_EMISSAO || "-"),
    dtInicioMs: dtInicio ? dtInicio.getTime() : 0,
    dtFimMs: dtFim ? dtFim.getTime() : 0,
    diasVigenciaDocumento,
    diasRestantesHoje,

    item: String(extraido.ITEM || "-").trim(),
    placa: String(extraido.PLACA || "-").trim().toUpperCase(),
    chassi: String(extraido.CHASSI || "-").trim().toUpperCase(),
    marca: formatarMarcaPadrao(extraido.MARCA),
    modelo: String(extraido.MODELO || "-").trim(),
    anoModelo: String(extraido.ANO_MODELO || "-").trim(),
    valorFipe: formatarValorMonetarioOpcional(extraido.VALOR_FIPE),
    franquiaCasco: formatarFranquiaMonetaria(extraido.FRANQUIA_CASCO),

    premioCasco: cascoNum > 0 ? formatarMoedaBR(cascoNum) : "-",
    premioRcf: rcfNum > 0 ? formatarMoedaBR(rcfNum) : "-",
    premioOutros: outrosNum > 0 ? formatarMoedaBR(outrosNum) : "-",
    premioLiquidoItem: liquidoNum > 0 ? formatarMoedaBR(liquidoNum) : "-",
    premioTotalComIofItem:
      brutoIofNum > 0 ? formatarMoedaBR(brutoIofNum) : "-",
    periodoPremio: ehProRata ? "Pró-rata" : "Anual",
    ehProRata,
    premioCascoAnualizado,
    premioLiquidoAnualizado,

    valorSugeridoSubstituicao,
    rotuloSugeridoSubstituicao,
    observacao: String(extraido.OBSERVACAO || "").trim(),
    alertaExclusaoPosterior: null,
  };
}

function cruzarExclusoesNaMesmaVigencia(resultados) {
  const exclusoes = resultados.filter((r) => r.codigoStatus === "excluido");
  if (exclusoes.length === 0) return;

  for (const item of resultados) {
    if (item.codigoStatus !== "vigente" && item.codigoStatus !== "indefinida") {
      continue;
    }

    const exclusaoRelacionada = exclusoes.find((exc) => {
      const mesmaApolice =
        item.numeroApolice !== "-" &&
        exc.numeroApolice !== "-" &&
        item.numeroApolice === exc.numeroApolice;
      const mesmoFimVigencia =
        item.dtFimMs > 0 && exc.dtFimMs > 0 && item.dtFimMs === exc.dtFimMs;
      const mesmoSegurado =
        item.subpastaSegurado === exc.subpastaSegurado &&
        exc.dtInicioMs >= item.dtInicioMs;
      return mesmaApolice || mesmoFimVigencia || mesmoSegurado;
    });

    if (exclusaoRelacionada) {
      item.alertaExclusaoPosterior = `Atenção: consta um documento de exclusão/saída deste veículo na mesma pasta (${exclusaoRelacionada.arquivoNome}${
        exclusaoRelacionada.dataInicioVigencia !== "-"
          ? ` em ${exclusaoRelacionada.dataInicioVigencia}`
          : ""
      }). Confirme se o item permanece ativo.`;
    }
  }
}

exports.listarSegurados = async (req, res) => {
  try {
    const credenciais = obterCredenciaisServiceAccount(null);
    const rootFolderId = obterRootFolderId(req.query?.folderId);

    if (!credenciais || !rootFolderId) {
      const faltando = [];
      if (!credenciais) faltando.push("Conta de Serviço do Google");
      if (!rootFolderId) faltando.push("GOOGLE_DRIVE_FOLDER_ID");

      return res.json({
        ok: false,
        configurado: false,
        clientEmail: credenciais?.clientEmail || null,
        rootFolderId: rootFolderId || null,
        segurados: [],
        mensagem: `Configuração pendente: informe ${faltando.join(" e ")}.`,
      });
    }

    const forcar = req.query?.refresh === "1" || req.query?.refresh === "true";
    const accessToken = await obterAccessTokenDrive(credenciais);
    const arvore = await mapearArvoreSegurados(
      accessToken,
      rootFolderId,
      forcar
    );

    return res.json({
      ok: true,
      configurado: true,
      clientEmail: credenciais.clientEmail,
      rootFolderId,
      rootFolderName: arvore.rootFolderName,
      totalSegurados: arvore.segurados.length,
      segurados: arvore.segurados,
    });
  } catch (err) {
    console.error("Erro ao listar subpastas do Drive:", err);
    const cred = obterCredenciaisServiceAccount(null);
    return res.status(500).json({
      ok: false,
      configurado: false,
      clientEmail: cred?.clientEmail || null,
      segurados: [],
      erro: err.message || "Falha ao consultar subpastas no Google Drive.",
    });
  }
};

exports.buscarPremioVeiculo = async (req, res) => {
  const tInicio = performance.now();

  try {
    const codigoLimpo = limparCodigoVeiculo(req.body?.codigo);
    const tipoEntrada = identificarTipoCodigo(codigoLimpo);

    if (!tipoEntrada) {
      return res.status(400).json({
        ok: false,
        erro: "Informe uma placa válida (7 caracteres, ex: ABC1D23) ou um chassi válido (17 caracteres).",
      });
    }

    const seguradoId = String(req.body?.seguradoId || "").trim();
    const incluirVencidas = Boolean(req.body?.incluirVencidas);
    const rootFolderId = obterRootFolderId(req.body?.folderId);
    const credenciais = obterCredenciaisServiceAccount(
      req.body?.serviceAccountJson
    );

    if (!credenciais) {
      return res.status(400).json({
        ok: false,
        erro: "Credenciais do Google Drive ausentes. Configure GOOGLE_SERVICE_ACCOUNT_JSON (ou GOOGLE_CLIENT_EMAIL + GOOGLE_PRIVATE_KEY) no .env/Render, ou salve credentials.json na raiz.",
      });
    }

    if (!rootFolderId) {
      return res.status(400).json({
        ok: false,
        erro: "Informe o link ou ID da pasta principal das apólices em GOOGLE_DRIVE_FOLDER_ID (no .env/Render ou em Configurar Pasta).",
      });
    }

    const apiKey =
      limparAspas(req.body?.apiKey) || limparAspas(process.env.GEMINI_API_KEY);
    if (!apiKey) {
      return res.status(400).json({
        ok: false,
        erro: "Configure GEMINI_API_KEY no .env/Render para extrair os valores dos PDFs.",
      });
    }

    const accessToken = await obterAccessTokenDrive(credenciais);
    const arvore = await mapearArvoreSegurados(accessToken, rootFolderId, false);
    const variantes = gerarVariantesBuscaDrive(codigoLimpo, tipoEntrada);
    const regexVeiculo = criarRegexVeiculoNoTexto(codigoLimpo, tipoEntrada);

    const candidatos = await buscarArquivosCandidatosDrive(
      accessToken,
      arvore,
      variantes,
      seguradoId
    );

    if (candidatos.length === 0) {
      const escopoMsg = seguradoId
        ? `na subpasta "${
            arvore.pastaParaSegurado.get(seguradoId)?.seguradoNome ||
            "selecionada"
          }"`
        : `nas ${arvore.segurados.length} subpastas de segurados`;
      const dicaEscaneado = !seguradoId
        ? " Se o PDF for digitalizado como imagem, selecione a subpasta do segurado acima e tente novamente."
        : "";

      return res.json({
        ok: true,
        codigoConsultado: codigoLimpo,
        tipoEntrada,
        arquivosVerificados: 0,
        resultados: [],
        historicoOculto: [],
        mensagemVazio: `Nenhum PDF contendo ${codigoLimpo} foi localizado ${escopoMsg}.${dicaEscaneado}`,
      });
    }

    const ai = new GoogleGenAI({ apiKey });
    const resultadosBrutos = [];
    let arquivosAnalisados = 0;
    let ocrUsados = 0;

    for (const arq of candidatos) {
      if (Number(arq.size || 0) > MAX_BYTES_PDF) continue;

      const paiId = Array.isArray(arq.parents) ? arq.parents[0] : rootFolderId;
      const infoPasta = arvore.pastaParaSegurado.get(paiId) || {
        seguradoId: paiId,
        seguradoNome: arvore.rootFolderName,
        caminho: arvore.rootFolderName,
      };

      const chaveCache = `${arq.id}_${arq.modifiedTime || ""}_${codigoLimpo}`;
      if (cacheExtracaoDrive.has(chaveCache)) {
        arquivosAnalisados++;
        const cached = cacheExtracaoDrive.get(chaveCache);
        if (cached.encontrado) {
          resultadosBrutos.push(
            enriquecerResultadoApolice(cached.extraido, arq, infoPasta)
          );
        }
        continue;
      }

      let bufferPdf = null;
      try {
        bufferPdf = await driveDownloadBuffer(accessToken, arq.id);
        arquivosAnalisados++;

        const pdfLido = await pdfParse(bufferPdf);
        const textoPdf = String(pdfLido?.text || "");
        const textoCompacto = textoPdf.replace(/\s+/g, "");

        regexVeiculo.lastIndex = 0;
        const achouNoTexto = regexVeiculo.test(textoPdf);
        const nomeContemCodigo = variantes.some((v) =>
          String(arq.name || "")
            .toUpperCase()
            .includes(v.toUpperCase())
        );

        let contentsGemini = null;

        if (achouNoTexto) {
          const contextoFocado = montarContextoPdfVeiculo(
            textoPdf,
            regexVeiculo
          );
          bufferPdf = null;
          const prompt = montarPromptExtracaoPremio(
            codigoLimpo,
            tipoEntrada,
            variantes,
            arq.name,
            infoPasta.seguradoNome
          );
          contentsGemini = `${prompt}\n\nCONTEÚDO DO PDF:\n${contextoFocado}`;
        } else if (
          textoCompacto.length < 80 &&
          (Boolean(seguradoId) || nomeContemCodigo) &&
          bufferPdf.length <= MAX_BYTES_PDF_OCR &&
          ocrUsados < 3
        ) {
          ocrUsados++;
          const base64Pdf = bufferPdf.toString("base64");
          bufferPdf = null;
          const prompt = montarPromptExtracaoPremio(
            codigoLimpo,
            tipoEntrada,
            variantes,
            arq.name,
            infoPasta.seguradoNome
          );
          contentsGemini = [
            { text: prompt },
            { inlineData: { mimeType: "application/pdf", data: base64Pdf } },
          ];
        } else {
          bufferPdf = null;
          salvarCacheDrive(chaveCache, { encontrado: false, extraido: null });
          continue;
        }

        const respGemini = await gerarComTentativasDrive(
          ai,
          contentsGemini,
          SCHEMA_PREMIO_APOLICE
        );
        const extraido = JSON.parse(String(respGemini.text || "{}").trim());

        if (extraido && extraido.VEICULO_ENCONTRADO === true) {
          salvarCacheDrive(chaveCache, { encontrado: true, extraido });
          resultadosBrutos.push(
            enriquecerResultadoApolice(extraido, arq, infoPasta)
          );
        } else {
          salvarCacheDrive(chaveCache, { encontrado: false, extraido: null });
        }
      } catch (errArq) {
        bufferPdf = null;
        console.warn(`[Drive] Aviso em "${arq.name}":`, errArq.message);
      }
    }

    cruzarExclusoesNaMesmaVigencia(resultadosBrutos);

    const pesoStatus = {
      vigente: 1,
      indefinida: 2,
      futura: 3,
      excluido: 4,
      vencida: 5,
      cotacao: 6,
    };

    resultadosBrutos.sort((a, b) => {
      const pa = pesoStatus[a.codigoStatus] || 9;
      const pb = pesoStatus[b.codigoStatus] || 9;
      if (pa !== pb) return pa - pb;
      if (b.dtInicioMs !== a.dtInicioMs) return b.dtInicioMs - a.dtInicioMs;
      return String(b.arquivoModificadoEm).localeCompare(
        String(a.arquivoModificadoEm)
      );
    });

    const ativosOuRelevantes = resultadosBrutos.filter(
      (r) => r.codigoStatus !== "vencida" && r.codigoStatus !== "cotacao"
    );
    const historicoVencidas = resultadosBrutos.filter(
      (r) => r.codigoStatus === "vencida" || r.codigoStatus === "cotacao"
    );

    const exibidos = incluirVencidas ? resultadosBrutos : ativosOuRelevantes;
    const ocultos = incluirVencidas ? [] : historicoVencidas;

    let mensagemVazio = null;
    if (exibidos.length === 0) {
      mensagemVazio =
        ocultos.length > 0
          ? `Nenhuma apólice atualmente vigente encontrada para ${codigoLimpo}, mas há ${ocultos.length} documento(s) vencido(s) ou cotação na pasta.`
          : `Verificamos ${arquivosAnalisados} PDF(s) candidato(s), mas nenhuma apólice vigente continha o item ${codigoLimpo}.`;
    }

    return res.json({
      ok: true,
      codigoConsultado: codigoLimpo,
      tipoEntrada,
      arquivosVerificados: arquivosAnalisados,
      tempoMs: Math.round(performance.now() - tInicio),
      resultados: exibidos,
      historicoOculto: ocultos,
      mensagemVazio,
    });
  } catch (err) {
    console.error("Erro na busca de prêmio no Google Drive:", err);
    return res.status(500).json({
      ok: false,
      erro:
        err.message ||
        "Não foi possível consultar as apólices no Google Drive.",
    });
  }
};