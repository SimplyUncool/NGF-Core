"use strict";

const crypto = require("crypto");

// The security password is never stored in plain text and never committed. Two environment
// variables hold it:
//   SECURITY_PASSWORD_CIPHERTEXT  base64( salt[16] | iv[12] | authTag[16] | ciphertext ), AES-256-GCM
//   SECURITY_PASSPHRASE           the passphrase the ciphertext was encrypted with
// The key is derived with scrypt. The plain text is decrypted once, immediately turned into an
// HMAC under a random per-process key, and discarded. Input is compared in constant time.

const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

function decryptSecret(blob, passphrase) {
    const raw = Buffer.from(String(blob).trim(), "base64");
    if (raw.length <= SALT_LENGTH + IV_LENGTH + TAG_LENGTH) throw new Error("Ciphertext is too short.");
    const salt = raw.subarray(0, SALT_LENGTH);
    const iv = raw.subarray(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
    const tag = raw.subarray(SALT_LENGTH + IV_LENGTH, SALT_LENGTH + IV_LENGTH + TAG_LENGTH);
    const ciphertext = raw.subarray(SALT_LENGTH + IV_LENGTH + TAG_LENGTH);
    const key = crypto.scryptSync(String(passphrase), salt, 32);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function encryptSecret(plain, passphrase) {
    const salt = crypto.randomBytes(SALT_LENGTH);
    const iv = crypto.randomBytes(IV_LENGTH);
    const key = crypto.scryptSync(String(passphrase), salt, 32);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
    return Buffer.concat([salt, iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

const processKey = crypto.randomBytes(32);
let expected; // undefined = not loaded yet, null = unavailable

function digest(value) {
    return crypto.createHmac("sha256", processKey).update(String(value), "utf8").digest();
}

function loadExpected() {
    if (expected !== undefined) return expected;
    expected = null;
    const blob = process.env.SECURITY_PASSWORD_CIPHERTEXT;
    const passphrase = process.env.SECURITY_PASSPHRASE;
    if (!blob || !passphrase) return expected;
    try {
        expected = digest(decryptSecret(blob, passphrase));
    } catch {
        console.error("SECURITY_PASSWORD_CIPHERTEXT could not be decrypted with SECURITY_PASSPHRASE; /security lockdown and restore are disabled.");
    }
    return expected;
}

function isConfigured() {
    return loadExpected() !== null;
}

function verifyPassword(input) {
    const target = loadExpected();
    if (!target || typeof input !== "string" || input.length === 0 || input.length > 256) return false;
    return crypto.timingSafeEqual(digest(input), target);
}

module.exports = { decryptSecret, encryptSecret, isConfigured, verifyPassword };
