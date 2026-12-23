const express = require("express");
const multer = require("multer");
const endossoController = require("../controllers/endossoController");
const veiculoController = require("../controllers/veiculoController");
const driveController = require("../controllers/driveController");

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

// Consulta de subpastas de segurados e prêmio na apólice vigente via Google Drive
router.get("/api/drive/segurados", driveController.listarSegurados);
router.post("/api/drive/buscar-premio", driveController.buscarPremioVeiculo);

module.exports = router;