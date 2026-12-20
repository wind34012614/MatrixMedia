const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const jsQR = require("jsqr");
const QRCode = require("qrcode-terminal/vendor/QRCode");
const qr = new QRCode(-1, require("qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel").L);
const expected = "matrix-fixture";
qr.addData(expected);
qr.make();
let calls = [];
const source = fs.readFileSync(process.argv[2], "utf8");
const decode = vm.runInNewContext(source.replace(/export \{[^}]+\};/, "tryDecodeQrPayloadFromNativeImage;"), {
  process,
  require(name) {
    if (name === "electron") return {};
    if (name !== "jsqr") return require(name);
    return (...args) => {
      const result = jsQR(...args);
      calls.push(result?.data);
      return result;
    };
  },
});
function image(size, margin, light, dark) {
  const buf = Buffer.alloc(size * size * 4, 255);
  const span = qr.getModuleCount() + 2 * margin;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const row = Math.floor(y * span / size) - margin;
      const col = Math.floor(x * span / size) - margin;
      const pos = (y * size + x) * 4;
      buf.fill(qr.modules[row]?.[col] ? dark : light, pos, pos + 3);
    }
  }
  return { getSize: () => ({ width: size, height: size }), toBitmap: () => buf };
}
assert.equal(decode(image(145, 4, 255, 0)), expected);
assert.deepEqual(calls, [expected]);
console.log("PASS actual jsQR decodes ordinary QR in one attempt");
let recovered = false;
for (const size of [140, 137, 53, 43, 36, 32]) {
  for (const [light, dark] of [[255, 0], [145, 110], [131, 126], [129, 128]]) {
    calls = [];
    if (decode(image(size, 0, light, dark), { retryBinarized: true }) === expected && calls.length === 2) {
      assert.deepEqual(calls, [undefined, expected]);
      console.log("PASS actual jsQR recovers zero-margin QR on retry", { size, light, dark });
      recovered = true;
      break;
    }
  }
  if (recovered) break;
}
assert.ok(recovered, "No zero-margin fixture succeeded on actual retry");
