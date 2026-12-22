import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../src/main/services/cliLogin/terminalQrQrcodeTerminal.js", import.meta.url), "utf8");
const calls = [];
let decoded = null;
const decode = runInNewContext(source.replace(/export \{[^}]+\};/, "tryDecodeQrPayloadFromNativeImage;"), {
  require(name) {
    if (name !== "jsqr") return {};
    return (data, width, height) => {
      calls.push({ data, width, height });
      return decoded && (decoded === "direct" || width === 640) ? { data: "fixture-only" } : null;
    };
  },
  process,
});
const bitmap = Buffer.alloc(140 * 140 * 4, 255);
bitmap.set([40, 40, 40, 255, 0, 0, 0, 0]);
const image = { getSize: () => ({ width: 140, height: 140 }), toBitmap: () => bitmap };
assert.equal(decode(image), null);
assert.equal(calls.length, 1);
console.log("PASS shared default keeps the original single attempt");

calls.length = 0;
decoded = "direct";
assert.equal(decode(image, { retryBinarized: true }), "fixture-only");
assert.equal(calls.length, 1);
console.log("PASS successful direct decode skips preprocessing");

calls.length = 0;
decoded = "retry";
assert.equal(decode(image, { retryBinarized: true }), "fixture-only");
assert.equal(calls.length, 2);
const { data, width, height } = calls[1];
assert.deepEqual([width, height], [640, 640]);
const pixel = (x, y) => Array.from(data.slice((y * width + x) * 4, (y * width + x) * 4 + 4));
assert.deepEqual(pixel(39, 40), [255, 255, 255, 255]);
assert.deepEqual(pixel(43, 43), [0, 0, 0, 255]);
assert.deepEqual(pixel(44, 40), [255, 255, 255, 255]);
assert.deepEqual(pixel(600, 599), [255, 255, 255, 255]);
console.log("PASS opt-in retries with an opaque white border and 4x binary pixels");
