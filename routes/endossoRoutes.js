const express = require("express");
const multer = require("multer");
const endossoController = require("../controllers/endossoController");
const veiculoController = require("../controllers/veiculoController");

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });

router.get("/", endossoController.exibirTelaInicial);

router.post(
  "/analisar",
  upload.single("pdf"),
  endossoController.analisarPdf
);

router.post("/gerar-pptx", endossoController.gerarPowerPoint);

router.post("/api/decodificar-item", veiculoController.decodificarItem);

module.exports = router;