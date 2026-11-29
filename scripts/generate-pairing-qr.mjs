import QRCode from "qrcode";

const [content, outputPath] = process.argv.slice(2);
if (!content || !outputPath) {
  throw new Error("Usage: node generate-pairing-qr.mjs <content> <output-path>");
}

await QRCode.toFile(outputPath, content, {
  type: "png",
  width: 360,
  margin: 2,
  errorCorrectionLevel: "M",
  color: { dark: "#17181C", light: "#FFFFFF" },
});
