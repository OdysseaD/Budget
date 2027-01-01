// Publishes an order agreed in the project chat (a month's budget…) for the app to apply, encrypted with the key that
// only the owner's data holds (settings.chanKey, read from the sealed copy). The order itself never goes in this repo:
// only its ciphertext, appended to reglages.json, which the app reads next to index.html.
//   node tools/reglage.mjs <copie.json> <private key .pem> <ordre.json>
// ordre.json = {"id":"2027-01-budget","msg":"…","budgets":{"2027-01":{"Restaurants":[460,500]}},"proj":{"2027-01":{"<id>":[150,0]}}}
//   each value = [value seen in the copy, new value]: the app changes it only if it still holds the first one.
import { readFileSync, writeFileSync } from "node:fs";
import { privateDecrypt, createDecipheriv, createCipheriv, randomBytes, constants } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const [file, keyFile, orderFile] = process.argv.slice(2);
if (!orderFile) { console.error("usage: node tools/reglage.mjs <copie.json> <cle.pem> <ordre.json>"); process.exit(2); }
let sealed = JSON.parse(readFileSync(file, "utf8")); if (sealed.copie) sealed = sealed.copie;
const k = privateDecrypt({ key: readFileSync(keyFile, "utf8"), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(sealed.key, "base64"));
const box = Buffer.from(sealed.data, "base64"), d = createDecipheriv("aes-256-gcm", k, Buffer.from(sealed.iv, "base64"));
d.setAuthTag(box.subarray(box.length - 16));
const copy = JSON.parse(gunzipSync(Buffer.concat([d.update(box.subarray(0, box.length - 16)), d.final()])).toString("utf8"));
const chan = copy.data && copy.data.settings && copy.data.settings.chanKey;
if (!chan) { console.error("Pas encore de clé dans les données : l'appli doit être ouverte une fois avec la nouvelle version."); process.exit(1); }
const order = JSON.parse(readFileSync(orderFile, "utf8"));
if (!order.id) { console.error("ordre sans id"); process.exit(2); }
const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", Buffer.from(chan, "base64"), iv);
const data = Buffer.concat([c.update(JSON.stringify(order), "utf8"), c.final(), c.getAuthTag()]);
const path = join(dirname(fileURLToPath(import.meta.url)), "..", "reglages.json");
const all = JSON.parse(readFileSync(path, "utf8"));
all.orders = (all.orders || []).filter((o) => o.id !== order.id).concat([{ id: order.id, at: new Date().toISOString().slice(0, 10), iv: iv.toString("base64"), data: data.toString("base64") }]);
writeFileSync(path, JSON.stringify(all, null, 1) + "\n");
console.log(`Ordre « ${order.id} » chiffré dans reglages.json (${all.orders.length} au total). Déjà appliqués par l'appli : ${Object.keys(copy.data.settings.chanDone || {}).join(", ") || "aucun"}.`);
