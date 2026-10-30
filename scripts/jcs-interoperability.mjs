import assert from "node:assert/strict";
import canonicalize from "canonicalize";
import { getPublicKeyAsync, verifyAsync } from "@noble/ed25519";

const seed = new Uint8Array(32).fill(7);
const expectedPublicKey =
  "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c";
const expectedSignature =
  "l+Jp6yUioN4xvcbahSPAW/+EXVhM4CVeBw0k54r/AyBHvH3h3FcRKVDod2hbssk2NdGhfibpreNWYKOmwLMNBw==";
const payload = {
  schemaVersion: 1,
  product: "com.fablelauncher.app",
  channel: "beta",
  version: "0.1.11",
  platform: "windows",
  architecture: "x86_64",
  installer: {
    url: "https://updates.example.test/FableLauncher-Setup.exe",
    size: 1234,
    sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  },
};
const expectedCanonical =
  '{"architecture":"x86_64","channel":"beta","installer":{"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size":1234,"url":"https://updates.example.test/FableLauncher-Setup.exe"},"platform":"windows","product":"com.fablelauncher.app","schemaVersion":1,"version":"0.1.11"}';

const canonical = canonicalize(payload);
assert.equal(canonical, expectedCanonical);
const canonicalBytes = new TextEncoder().encode(canonical);
const publicKey = await getPublicKeyAsync(seed);
assert.equal(Buffer.from(publicKey).toString("hex"), expectedPublicKey);

const signature = Uint8Array.from(Buffer.from(expectedSignature, "base64"));
assert.equal(await verifyAsync(signature, canonicalBytes, publicKey), true);

const alteredPayload = new TextEncoder().encode(
  canonical.replace('"0.1.11"', '"0.1.12"'),
);
assert.equal(await verifyAsync(signature, alteredPayload, publicKey), false);

const alteredSignature = new Uint8Array(signature);
alteredSignature[0] ^= 1;
assert.equal(await verifyAsync(alteredSignature, canonicalBytes, publicKey), false);

const mismatchedPublicKey = await getPublicKeyAsync(new Uint8Array(32).fill(8));
assert.equal(await verifyAsync(signature, canonicalBytes, mismatchedPublicKey), false);

console.log("Reverse JCS interoperability checks passed.");
