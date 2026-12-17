require("dotenv").config();
const express = require("express");
const path = require("path");
const endossoRoutes = require("./routes/endossoRoutes");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

// Reconhece cabeçalhos HTTPS e IP real atrás do proxy reverso do Render
app.set("trust proxy", 1);

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use(express.urlencoded({ extended: true, limit: "25mb" }));
app.use(express.json({ limit: "25mb" }));

// Rota leve para verificação de status (Health Check) no Render
app.get("/healthz", (req, res) => {
  res.status(200).json({ status: "ok" });
});

app.use("/", endossoRoutes);

// Tratamento global de erros (uploads acima do limite ou falhas inesperadas)
app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  console.error("Erro na aplicação:", err);

  const status = err.status || err.statusCode || 500;
  const mensagem =
    err.type === "entity.too.large" || err.code === "LIMIT_FILE_SIZE"
      ? "O arquivo ou formulário enviado excede o limite permitido (25 MB)."
      : err.message || "Erro interno no servidor.";

  if (req.path.startsWith("/api/") || req.accepts(["html", "json"]) === "json") {
    return res.status(status).json({ erro: mensagem });
  }

  return res.status(status).render("index", {
    dados: null,
    tipoSelecionado: "inclusao",
    erro: mensagem,
  });
});

const server = app.listen(PORT, HOST, () => {
  const urlExibicao =
    process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
  console.log(`Servidor ativo na porta ${PORT} (${urlExibicao})`);
});

// Encerramento limpo quando o Render reinicia ou atualiza o container
process.on("SIGTERM", () => {
  console.log("Sinal SIGTERM recebido. Encerrando servidor...");
  server.close(() => {
    process.exit(0);
  });
});